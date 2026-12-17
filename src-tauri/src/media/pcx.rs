use crate::error::{AmeError, AmeResult};
use crate::media::images::count_unique_colors;
use crate::media::{DecodedImage, ImageInfo};

const MAX_PCX_DIM: u32 = 16_384;
const MAX_PCX_PIXELS: u64 = 64_000_000;

/// Decode a PCX image (8-bit paletted with 0x0C VGA palette, 24-bit 3-plane RGB, or 32-bit 4-plane RGBA).
pub fn decode_pcx(bytes: &[u8], treat_index0_transparent: bool) -> AmeResult<DecodedImage> {
    if bytes.len() < 128 {
        return Err(AmeError::DecodeError(format!(
            "PCX header truncated: expected at least 128 bytes, got {}",
            bytes.len()
        )));
    }

    if bytes[0] != 0x0A {
        return Err(AmeError::DecodeError(format!(
            "Invalid PCX manufacturer byte: 0x{:02X} (expected 0x0A)",
            bytes[0]
        )));
    }

    let encoding = bytes[2];
    if encoding != 0 && encoding != 1 {
        return Err(AmeError::UnsupportedFormat(format!(
            "Unsupported PCX encoding mode: {encoding}"
        )));
    }

    let bpp_per_plane = bytes[3];
    let xmin = u16::from_le_bytes([bytes[4], bytes[5]]);
    let ymin = u16::from_le_bytes([bytes[6], bytes[7]]);
    let xmax = u16::from_le_bytes([bytes[8], bytes[9]]);
    let ymax = u16::from_le_bytes([bytes[10], bytes[11]]);

    if xmax < xmin || ymax < ymin {
        return Err(AmeError::DecodeError(format!(
            "Invalid PCX window bounds: ({xmin},{ymin})..({xmax},{ymax})"
        )));
    }

    let width = (xmax as u32) - (xmin as u32) + 1;
    let height = (ymax as u32) - (ymin as u32) + 1;

    if width == 0
        || height == 0
        || width > MAX_PCX_DIM
        || height > MAX_PCX_DIM
        || (width as u64) * (height as u64) > MAX_PCX_PIXELS
    {
        return Err(AmeError::DecodeError(format!(
            "PCX dimensions out of supported range: {width}x{height}"
        )));
    }

    let num_planes = bytes[65];
    let bytes_per_line = u16::from_le_bytes([bytes[66], bytes[67]]) as usize;

    if bpp_per_plane != 8 || !matches!(num_planes, 1 | 3 | 4) {
        return Err(AmeError::UnsupportedFormat(format!(
            "Unsupported PCX pixel layout: {bpp_per_plane} bpp x {num_planes} plane(s)"
        )));
    }

    if bytes_per_line < width as usize {
        return Err(AmeError::DecodeError(format!(
            "Invalid PCX bytes_per_line ({bytes_per_line}) smaller than width ({width})"
        )));
    }

    let total_line_bytes = bytes_per_line
        .checked_mul(num_planes as usize)
        .ok_or_else(|| AmeError::DecodeError("PCX scanline length overflow".to_string()))?;

    // Locate pixel data slice and optional 256-color VGA palette (0x0C + 768 bytes)
    let (pixel_data, embedded_palette, has_embedded_palette) = if num_planes == 1 {
        if bytes.len() >= 128 + 769 && bytes[bytes.len() - 769] == 0x0C {
            let pal_slice = &bytes[bytes.len() - 768..];
            let mut pal = [[0u8; 3]; 256];
            for (i, chunk) in pal_slice.chunks_exact(3).enumerate() {
                pal[i] = [chunk[0], chunk[1], chunk[2]];
            }
            (&bytes[128..bytes.len() - 769], Some(pal), true)
        } else {
            // Fallback grayscale palette if 0x0C VGA palette is absent
            let mut gray = [[0u8; 3]; 256];
            for i in 0..256 {
                gray[i] = [i as u8, i as u8, i as u8];
            }
            (&bytes[128..], Some(gray), false)
        }
    } else {
        (&bytes[128..], None, false)
    };

    let w = width as usize;
    let h = height as usize;
    let pixel_count = w * h;

    let mut scanline = vec![0u8; total_line_bytes];
    let mut pos = 0usize;

    if num_planes == 1 {
        let pal = embedded_palette.expect("1-plane PCX always has palette");
        let mut indices = Vec::with_capacity(pixel_count);
        let mut rgba = Vec::with_capacity(pixel_count * 4);
        let mut has_alpha = false;

        for y in 0..h {
            decode_pcx_scanline(
                pixel_data,
                &mut pos,
                encoding,
                &mut scanline,
                w,
                y == h - 1,
            )?;
            for &idx in &scanline[..w] {
                indices.push(idx);
                if idx == 0 && treat_index0_transparent {
                    rgba.extend_from_slice(&[0, 0, 0, 0]);
                    has_alpha = true;
                } else {
                    let [r, g, b] = pal[idx as usize];
                    rgba.extend_from_slice(&[r, g, b, 255]);
                }
            }
        }

        let unique_colors = count_unique_colors(&rgba);
        Ok(DecodedImage {
            info: ImageInfo {
                format: "PCX".to_string(),
                width,
                height,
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
            palette: Some(pal),
        })
    } else {
        let mut rgba = Vec::with_capacity(pixel_count * 4);
        let mut has_alpha = false;
        let bpl = bytes_per_line;

        for y in 0..h {
            decode_pcx_scanline(
                pixel_data,
                &mut pos,
                encoding,
                &mut scanline,
                total_line_bytes,
                y == h - 1,
            )?;
            let r_plane = &scanline[0..bpl];
            let g_plane = &scanline[bpl..2 * bpl];
            let b_plane = &scanline[2 * bpl..3 * bpl];
            if num_planes == 4 {
                let a_plane = &scanline[3 * bpl..4 * bpl];
                for x in 0..w {
                    let a = a_plane[x];
                    if a < 255 {
                        has_alpha = true;
                    }
                    rgba.extend_from_slice(&[r_plane[x], g_plane[x], b_plane[x], a]);
                }
            } else {
                for x in 0..w {
                    rgba.extend_from_slice(&[r_plane[x], g_plane[x], b_plane[x], 255]);
                }
            }
        }

        let unique_colors = count_unique_colors(&rgba);
        Ok(DecodedImage {
            info: ImageInfo {
                format: "PCX".to_string(),
                width,
                height,
                is_indexed: false,
                has_alpha,
                has_embedded_palette: false,
                unique_colors: Some(unique_colors),
                bpp: num_planes * 8,
                is_svg: false,
                svg_text: None,
            },
            rgba,
            indexed: None,
            palette: None,
        })
    }
}

fn decode_pcx_scanline(
    data: &[u8],
    pos: &mut usize,
    encoding: u8,
    scanline: &mut [u8],
    min_required_cols: usize,
    is_last_row: bool,
) -> AmeResult<()> {
    let total = scanline.len();
    if encoding == 0 {
        if *pos + total <= data.len() {
            scanline.copy_from_slice(&data[*pos..*pos + total]);
            *pos += total;
            return Ok(());
        }
        if is_last_row && *pos + min_required_cols <= data.len() {
            let avail = data.len() - *pos;
            scanline[..avail].copy_from_slice(&data[*pos..]);
            scanline[avail..].fill(0);
            *pos = data.len();
            return Ok(());
        }
        return Err(AmeError::DecodeError(
            "Unexpected end of uncompressed PCX pixel data".to_string(),
        ));
    }

    let mut col = 0usize;
    while col < total {
        if *pos >= data.len() {
            if is_last_row && col >= min_required_cols {
                scanline[col..].fill(0);
                return Ok(());
            }
            return Err(AmeError::DecodeError(
                "Unexpected end of RLE-compressed PCX pixel data".to_string(),
            ));
        }

        let b = data[*pos];
        *pos += 1;

        if (b & 0xC0) == 0xC0 {
            let run_len = (b & 0x3F) as usize;
            if *pos >= data.len() {
                return Err(AmeError::DecodeError(
                    "Truncated RLE run value in PCX data".to_string(),
                ));
            }
            let val = data[*pos];
            *pos += 1;
            let fill_len = run_len.min(total - col);
            scanline[col..col + fill_len].fill(val);
            col += fill_len;
        } else {
            scanline[col] = b;
            col += 1;
        }
    }

    Ok(())
}

/// Encode an 8-bit paletted image to standard Version 5 PCX:
/// - `header[65] = 1` (NumPlanes)
/// - Even `bytes_per_line`
/// - Per-scanline RLE compression
/// - Mandatory `0x0C` marker + 768-byte RGB8 VGA palette
pub fn encode_pcx_8bit(
    width: u32,
    height: u32,
    indices: &[u8],
    palette: &[[u8; 3]; 256],
) -> AmeResult<Vec<u8>> {
    if width == 0 || height == 0 || width > 65_535 || height > 65_535 {
        return Err(AmeError::DecodeError(format!(
            "PCX dimensions out of 16-bit header range: {width}x{height}"
        )));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| AmeError::DecodeError("PCX pixel count overflow".to_string()))?;
    if indices.len() != expected {
        return Err(AmeError::DecodeError(format!(
            "PCX index buffer length mismatch: expected {expected}, got {}",
            indices.len()
        )));
    }

    let w = width as usize;
    let h = height as usize;
    let bytes_per_line = ((width + 1) & !1) as u16;
    let bpl = bytes_per_line as usize;

    let mut header = [0u8; 128];
    header[0] = 0x0A; // ZSoft manufacturer
    header[1] = 5; // Version 5 (256-color palette)
    header[2] = 1; // RLE encoding
    header[3] = 8; // 8 bits per pixel
    header[4..6].copy_from_slice(&0u16.to_le_bytes()); // xmin
    header[6..8].copy_from_slice(&0u16.to_le_bytes()); // ymin
    header[8..10].copy_from_slice(&((width - 1) as u16).to_le_bytes()); // xmax
    header[10..12].copy_from_slice(&((height - 1) as u16).to_le_bytes()); // ymax
    header[12..14].copy_from_slice(&72u16.to_le_bytes()); // hdpi
    header[14..16].copy_from_slice(&72u16.to_le_bytes()); // vdpi
    for i in 0..16 {
        header[16 + i * 3] = palette[i][0];
        header[16 + i * 3 + 1] = palette[i][1];
        header[16 + i * 3 + 2] = palette[i][2];
    }
    header[64] = 0; // Reserved
    header[65] = 1; // NumPlanes = 1
    header[66..68].copy_from_slice(&bytes_per_line.to_le_bytes());
    header[68..70].copy_from_slice(&1u16.to_le_bytes()); // PaletteInfo = Color/BW

    let mut out = Vec::with_capacity(128 + expected + 769);
    out.extend_from_slice(&header);

    let mut row_buf = vec![0u8; bpl];
    for y in 0..h {
        let src_row = &indices[y * w..(y + 1) * w];
        row_buf[..w].copy_from_slice(src_row);
        if bpl > w {
            row_buf[w..bpl].fill(0);
        }

        let mut i = 0usize;
        while i < bpl {
            let val = row_buf[i];
            let mut run = 1usize;
            while i + run < bpl && run < 63 && row_buf[i + run] == val {
                run += 1;
            }
            if run > 1 || (val & 0xC0) == 0xC0 {
                out.push(0xC0 | (run as u8));
                out.push(val);
            } else {
                out.push(val);
            }
            i += run;
        }
    }

    // Mandatory 0x0C VGA palette marker + 768 bytes RGB8
    out.push(0x0C);
    for &[r, g, b] in palette.iter() {
        out.push(r);
        out.push(g);
        out.push(b);
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcx_8bit_odd_width_encode_decode_roundtrip() {
        // Odd width (75) tests even bytes_per_line (76), runs > 63, and values >= 0xC0
        let w = 75u32;
        let h = 4u32;
        let mut pal = [[0u8; 3]; 256];
        for i in 0..256 {
            pal[i] = [i as u8, (255 - i) as u8, ((i * 3) % 256) as u8];
        }

        let mut indices = vec![0u8; (w * h) as usize];
        // Row 0: long run of 75 identical bytes (tests splitting > 63 run)
        for x in 0..w as usize {
            indices[x] = 0xC5;
        }
        // Row 1: ascending values including >= 0xC0 literals
        for x in 0..w as usize {
            indices[w as usize + x] = (180 + x) as u8;
        }
        // Row 2: alternating 0 and 1
        for x in 0..w as usize {
            indices[2 * w as usize + x] = (x & 1) as u8;
        }
        // Row 3: boundary values 0x00, 0xBF, 0xC0, 0xFF
        indices[3 * w as usize] = 0x00;
        indices[3 * w as usize + 1] = 0xBF;
        indices[3 * w as usize + 2] = 0xC0;
        indices[3 * w as usize + 3] = 0xFF;

        let encoded = encode_pcx_8bit(w, h, &indices, &pal).expect("encode pcx");
        assert_eq!(encoded[65], 1);
        assert_eq!(u16::from_le_bytes([encoded[66], encoded[67]]), 76);
        assert_eq!(encoded[encoded.len() - 769], 0x0C);

        let decoded = decode_pcx(&encoded, false).expect("decode pcx");
        assert_eq!(decoded.info.format, "PCX");
        assert_eq!(decoded.info.width, w);
        assert_eq!(decoded.info.height, h);
        assert!(decoded.info.is_indexed);
        assert!(decoded.info.has_embedded_palette);
        assert!(!decoded.info.has_alpha);
        assert_eq!(decoded.indexed.as_deref(), Some(indices.as_slice()));
        assert_eq!(decoded.palette, Some(pal));

        // Verify treat_index0_transparent toggle
        let decoded_trans = decode_pcx(&encoded, true).expect("decode pcx transparent");
        assert!(decoded_trans.info.has_alpha);
        let p_zero = 2 * w as usize; // index 0 at (0, 2)
        assert_eq!(&decoded_trans.rgba[p_zero * 4..p_zero * 4 + 4], &[0, 0, 0, 0]);
    }

    #[test]
    fn pcx_24bit_three_plane_decode() {
        // Construct a minimal 3x2 24-bit 3-plane uncompressed PCX with non-zero xmin/ymin
        let mut raw = vec![0u8; 128];
        raw[0] = 0x0A;
        raw[1] = 5;
        raw[2] = 0; // uncompressed
        raw[3] = 8;
        // xmin=10, ymin=20, xmax=12, ymax=21 -> width=3, height=2
        raw[4..6].copy_from_slice(&10u16.to_le_bytes());
        raw[6..8].copy_from_slice(&20u16.to_le_bytes());
        raw[8..10].copy_from_slice(&12u16.to_le_bytes());
        raw[10..12].copy_from_slice(&21u16.to_le_bytes());
        raw[65] = 3; // 3 planes (RGB)
        raw[66..68].copy_from_slice(&4u16.to_le_bytes()); // even bytes_per_line = 4

        // Row 0: R=[10,20,30,0], G=[40,50,60,0], B=[70,80,90,0]
        raw.extend_from_slice(&[10, 20, 30, 0, 40, 50, 60, 0, 70, 80, 90, 0]);
        // Row 1: R=[1,2,3,0], G=[4,5,6,0], B=[7,8,9,0]
        raw.extend_from_slice(&[1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0]);

        let decoded = decode_pcx(&raw, false).expect("decode 24-bit pcx");
        assert_eq!(decoded.info.width, 3);
        assert_eq!(decoded.info.height, 2);
        assert_eq!(decoded.info.bpp, 24);
        assert!(!decoded.info.is_indexed);
        assert_eq!(&decoded.rgba[0..4], &[10, 40, 70, 255]);
        assert_eq!(&decoded.rgba[4..8], &[20, 50, 80, 255]);
        assert_eq!(&decoded.rgba[20..24], &[3, 6, 9, 255]);
    }

    #[test]
    fn pcx_rejects_corrupt_or_truncated_data() {
        assert!(decode_pcx(&[0x0A; 64], false).is_err());
        let mut bad = vec![0u8; 128];
        bad[0] = 0x0A;
        bad[2] = 1;
        bad[3] = 8;
        bad[8..10].copy_from_slice(&3u16.to_le_bytes());
        bad[10..12].copy_from_slice(&3u16.to_le_bytes());
        bad[65] = 1;
        bad[66..68].copy_from_slice(&4u16.to_le_bytes());
        assert!(decode_pcx(&bad, false).is_err());
    }
}
