use crate::error::{AmeError, AmeResult};
use crate::media::images::count_unique_colors;
use crate::media::pal::expand_6bit_to_8bit;
use crate::media::{DecodedImage, ImageInfo};

const CPS_WIDTH: u32 = 320;
const CPS_HEIGHT: u32 = 200;
const CPS_PIXEL_COUNT: usize = (CPS_WIDTH as usize) * (CPS_HEIGHT as usize);

/// Bounds-checked Westwood LCW (Format 4) decompressor.
/// Supports both standard absolute addressing and leading-`0x00` relative mode
/// for `0xC0..=0xFD` and `0xFF` commands.
pub fn decompress_lcw(src: &[u8], expected_len: usize) -> AmeResult<Vec<u8>> {
    if src.is_empty() {
        return Err(AmeError::DecodeError("Empty LCW stream".to_string()));
    }

    let mut pos = 0usize;
    let relative = src[0] == 0x00;
    if relative {
        pos = 1;
    }

    let mut dst = Vec::with_capacity(expected_len);

    while pos < src.len() {
        let cmd = src[pos];
        pos += 1;

        if cmd == 0x80 {
            // End-of-stream marker
            break;
        } else if (cmd & 0x80) == 0 {
            // 0x00..=0x7F: Short relative back-copy (3..=10 bytes)
            if pos >= src.len() {
                return Err(AmeError::DecodeError(
                    "Truncated LCW short-copy command".to_string(),
                ));
            }
            let b2 = src[pos];
            pos += 1;

            let count = ((cmd >> 4) & 0x07) as usize + 3;
            let rel_offset = (((cmd & 0x0F) as usize) << 8) | (b2 as usize);

            if rel_offset == 0 || rel_offset > dst.len() {
                return Err(AmeError::DecodeError(format!(
                    "LCW short-copy offset {rel_offset} out of bounds at output pos {}",
                    dst.len()
                )));
            }

            // Byte-by-byte copy preserves overlapping RLE pattern repetition
            for _ in 0..count {
                if dst.len() >= expected_len {
                    break;
                }
                let byte = dst[dst.len() - rel_offset];
                dst.push(byte);
            }
        } else if (cmd & 0xC0) == 0x80 {
            // 0x81..=0xBF: Literal copy from source (1..=63 bytes)
            let count = (cmd & 0x3F) as usize;
            if pos.checked_add(count).map_or(true, |end| end > src.len()) {
                return Err(AmeError::DecodeError(
                    "Truncated LCW literal copy".to_string(),
                ));
            }
            let to_copy = count.min(expected_len.saturating_sub(dst.len()));
            dst.extend_from_slice(&src[pos..pos + to_copy]);
            pos += count;
        } else if cmd == 0xFE {
            // 0xFE: Long RLE fill (u16 LE count + u8 value)
            if pos + 3 > src.len() {
                return Err(AmeError::DecodeError(
                    "Truncated LCW 0xFE fill command".to_string(),
                ));
            }
            let count = u16::from_le_bytes([src[pos], src[pos + 1]]) as usize;
            let val = src[pos + 2];
            pos += 3;

            let to_fill = count.min(expected_len.saturating_sub(dst.len()));
            dst.resize(dst.len() + to_fill, val);
        } else if cmd == 0xFF {
            // 0xFF: Long absolute or relative copy (u16 LE count + u16 LE offset)
            if pos + 4 > src.len() {
                return Err(AmeError::DecodeError(
                    "Truncated LCW 0xFF long-copy command".to_string(),
                ));
            }
            let count = u16::from_le_bytes([src[pos], src[pos + 1]]) as usize;
            let offset = u16::from_le_bytes([src[pos + 2], src[pos + 3]]) as usize;
            pos += 4;

            copy_lcw_range(&mut dst, count, offset, relative, expected_len)?;
        } else {
            // 0xC0..=0xFD: Medium absolute or relative copy (3..=64 bytes + u16 LE offset)
            if pos + 2 > src.len() {
                return Err(AmeError::DecodeError(
                    "Truncated LCW medium-copy command".to_string(),
                ));
            }
            let count = (cmd & 0x3F) as usize + 3;
            let offset = u16::from_le_bytes([src[pos], src[pos + 1]]) as usize;
            pos += 2;

            copy_lcw_range(&mut dst, count, offset, relative, expected_len)?;
        }
    }

    Ok(dst)
}

fn copy_lcw_range(
    dst: &mut Vec<u8>,
    count: usize,
    offset: usize,
    relative: bool,
    expected_len: usize,
) -> AmeResult<()> {
    if count == 0 {
        return Ok(());
    }
    if relative {
        if offset == 0 || offset > dst.len() {
            return Err(AmeError::DecodeError(format!(
                "LCW relative copy offset {offset} out of bounds at output pos {}",
                dst.len()
            )));
        }
        for _ in 0..count {
            if dst.len() >= expected_len {
                break;
            }
            let byte = dst[dst.len() - offset];
            dst.push(byte);
        }
    } else {
        if offset >= dst.len() {
            return Err(AmeError::DecodeError(format!(
                "LCW absolute copy offset {offset} out of bounds at output pos {}",
                dst.len()
            )));
        }
        let mut src_idx = offset;
        for _ in 0..count {
            if dst.len() >= expected_len {
                break;
            }
            if src_idx >= dst.len() {
                return Err(AmeError::DecodeError(
                    "LCW absolute copy source exceeded output buffer".to_string(),
                ));
            }
            let byte = dst[src_idx];
            dst.push(byte);
            src_idx += 1;
        }
    }
    Ok(())
}

/// Decode a 320x200 Westwood CPS image (Format 0 uncompressed or Format 4 LCW).
pub fn decode_cps(bytes: &[u8], treat_index0_transparent: bool) -> AmeResult<DecodedImage> {
    if bytes.len() < 10 {
        return Err(AmeError::DecodeError(format!(
            "CPS header truncated: expected at least 10 bytes, got {}",
            bytes.len()
        )));
    }

    let compression = u16::from_le_bytes([bytes[2], bytes[3]]);
    let uncompressed_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let palette_size = u16::from_le_bytes([bytes[8], bytes[9]]) as usize;

    if uncompressed_size != CPS_PIXEL_COUNT {
        return Err(AmeError::DecodeError(format!(
            "Unsupported CPS uncompressed size: {uncompressed_size} (expected {CPS_PIXEL_COUNT} for 320x200)"
        )));
    }

    let payload_offset = 10usize
        .checked_add(palette_size)
        .ok_or_else(|| AmeError::DecodeError("CPS palette size overflow".to_string()))?;
    if payload_offset > bytes.len() {
        return Err(AmeError::DecodeError(format!(
            "CPS embedded palette ({palette_size} bytes) exceeds file length ({} bytes)",
            bytes.len()
        )));
    }

    let (palette, has_embedded_palette) = if palette_size == 768 {
        let pal_bytes = &bytes[10..10 + 768];
        let is_six_bit = pal_bytes.iter().all(|&b| b <= 63);
        let mut pal = [[0u8; 3]; 256];
        for (i, chunk) in pal_bytes.chunks_exact(3).enumerate() {
            if is_six_bit {
                pal[i] = [
                    expand_6bit_to_8bit(chunk[0]),
                    expand_6bit_to_8bit(chunk[1]),
                    expand_6bit_to_8bit(chunk[2]),
                ];
            } else {
                pal[i] = [chunk[0], chunk[1], chunk[2]];
            }
        }
        (pal, true)
    } else {
        let mut gray = [[0u8; 3]; 256];
        for i in 0..256 {
            gray[i] = [i as u8, i as u8, i as u8];
        }
        (gray, false)
    };

    let payload = &bytes[payload_offset..];
    let indices = match compression {
        0 => {
            if payload.len() < CPS_PIXEL_COUNT {
                return Err(AmeError::DecodeError(format!(
                    "Truncated uncompressed CPS payload: need {CPS_PIXEL_COUNT} bytes, got {}",
                    payload.len()
                )));
            }
            payload[..CPS_PIXEL_COUNT].to_vec()
        }
        4 => {
            let decoded = decompress_lcw(payload, CPS_PIXEL_COUNT)?;
            if decoded.len() != CPS_PIXEL_COUNT {
                return Err(AmeError::DecodeError(format!(
                    "CPS LCW decoded length mismatch: expected {CPS_PIXEL_COUNT}, got {}",
                    decoded.len()
                )));
            }
            decoded
        }
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported CPS compression format: {other} (supported: 0=raw, 4=LCW)"
            )));
        }
    };

    let mut rgba = Vec::with_capacity(CPS_PIXEL_COUNT * 4);
    let mut has_alpha = false;
    for &idx in &indices {
        if idx == 0 && treat_index0_transparent {
            rgba.extend_from_slice(&[0, 0, 0, 0]);
            has_alpha = true;
        } else {
            let [r, g, b] = palette[idx as usize];
            rgba.extend_from_slice(&[r, g, b, 255]);
        }
    }

    let unique_colors = count_unique_colors(&rgba);
    Ok(DecodedImage {
        info: ImageInfo {
            format: "CPS".to_string(),
            width: CPS_WIDTH,
            height: CPS_HEIGHT,
            is_indexed: true,
            has_alpha,
            has_embedded_palette,
            unique_colors: Some(unique_colors),
            bpp: 8,
            is_svg: false,
            svg_text: None,
        },
        rgba,
        indexed: Some(indices),
        palette: Some(palette),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lcw_decompress_absolute_all_opcodes() {
        // Stream (absolute mode, first byte != 0x00):
        // - 0x84, 'A', 'B', 'C', 'D' -> dst = "ABCD" (4 bytes)
        // - Short relative copy (overlapping RLE): count=5 ((2<<4)|0 = 0x20), rel_offset=2 -> repeats "CDCDC" -> dst = "ABCDCDCDC" (9 bytes)
        // - 0xFE fill: count=3, val='Z' -> dst = "ABCDCDCDCZZZ" (12 bytes)
        // - 0xC1 (medium abs copy, count = 1+3 = 4), offset=0 -> copies "ABCD" -> 16 bytes
        // - 0xFF (long abs copy), count=3, offset=9 -> copies "ZZZ" -> 19 bytes
        // - 0x80 end
        let stream: Vec<u8> = vec![
            0x84, b'A', b'B', b'C', b'D',
            0x20, 0x02,
            0xFE, 0x03, 0x00, b'Z',
            0xC1, 0x00, 0x00,
            0xFF, 0x03, 0x00, 0x09, 0x00,
            0x80,
        ];
        let out = decompress_lcw(&stream, 64).expect("lcw absolute");
        assert_eq!(out, b"ABCDCDCDCZZZABCDZZZ");
    }

    #[test]
    fn lcw_decompress_relative_mode_medium_and_long() {
        // Leading 0x00 triggers relative mode for both 0xC0..0xFD and 0xFF!
        // - 0x00 (relative flag)
        // - 0x84, 1, 2, 3, 4 -> [1, 2, 3, 4]
        // - 0xC0 (medium relative copy, count=3), rel_offset=4 -> [1, 2, 3, 4, 1, 2, 3]
        // - 0xFF (long relative copy), count=4, rel_offset=3 -> copies [1, 2, 3, 1] (overlapping)
        // - 0x80 end
        let stream: Vec<u8> = vec![
            0x00,
            0x84, 1, 2, 3, 4,
            0xC0, 0x04, 0x00,
            0xFF, 0x04, 0x00, 0x03, 0x00,
            0x80,
        ];
        let out = decompress_lcw(&stream, 64).expect("lcw relative");
        assert_eq!(out, vec![1, 2, 3, 4, 1, 2, 3, 1, 2, 3, 1]);
    }

    #[test]
    fn cps_decode_format4_with_embedded_palette_and_format0_grayscale() {
        // Format 4 LCW with embedded 6-bit 768-byte palette:
        // Fill 64,000 pixels with index 1 using 0xFE
        let mut cps = Vec::new();
        cps.extend_from_slice(&0u16.to_le_bytes()); // file size placeholder
        cps.extend_from_slice(&4u16.to_le_bytes()); // LCW
        cps.extend_from_slice(&(CPS_PIXEL_COUNT as u32).to_le_bytes());
        cps.extend_from_slice(&768u16.to_le_bytes()); // embedded palette

        let mut pal6 = [0u8; 768];
        pal6[3] = 63; // index 1 = pure red (255, 0, 0)
        cps.extend_from_slice(&pal6);

        // LCW: 0xFE fill 64000 bytes of 1 + 0x80 end
        cps.push(0xFE);
        cps.extend_from_slice(&(CPS_PIXEL_COUNT as u16).to_le_bytes());
        cps.push(1);
        cps.push(0x80);

        let decoded = decode_cps(&cps, false).expect("decode format 4 cps");
        assert_eq!(decoded.info.format, "CPS");
        assert_eq!(decoded.info.width, 320);
        assert_eq!(decoded.info.height, 200);
        assert!(decoded.info.is_indexed);
        assert!(decoded.info.has_embedded_palette);
        assert_eq!(&decoded.rgba[0..4], &[255, 0, 0, 255]);
        assert_eq!(decoded.indexed.as_ref().unwrap().len(), 64_000);

        // Format 0 uncompressed without embedded palette -> grayscale fallback
        let mut raw_cps = Vec::new();
        raw_cps.extend_from_slice(&0u16.to_le_bytes());
        raw_cps.extend_from_slice(&0u16.to_le_bytes()); // Format 0 uncompressed
        raw_cps.extend_from_slice(&(CPS_PIXEL_COUNT as u32).to_le_bytes());
        raw_cps.extend_from_slice(&0u16.to_le_bytes()); // no palette
        let mut pixels = vec![42u8; CPS_PIXEL_COUNT];
        pixels[0] = 0;
        raw_cps.extend_from_slice(&pixels);

        let dec0 = decode_cps(&raw_cps, true).expect("decode format 0 cps");
        assert!(!dec0.info.has_embedded_palette);
        assert!(dec0.info.has_alpha);
        assert_eq!(&dec0.rgba[0..4], &[0, 0, 0, 0]);
        assert_eq!(&dec0.rgba[4..8], &[42, 42, 42, 255]);
    }

    #[test]
    fn lcw_rejects_out_of_bounds_offsets() {
        // Short copy at empty output -> error
        assert!(decompress_lcw(&[0x00, 0x01, 0x80], 16).is_err());
        // Relative mode with offset 0 -> error
        assert!(decompress_lcw(&[0x00, 0x81, 0xAA, 0xC0, 0x00, 0x00, 0x80], 16).is_err());
        // Absolute copy past current output -> error
        assert!(decompress_lcw(&[0x81, 0xAA, 0xC0, 0x05, 0x00, 0x80], 16).is_err());
    }
}
