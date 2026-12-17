use crate::error::{AmeError, AmeResult};
use crate::media::images::count_unique_colors;
use crate::media::{DecodedImage, ImageInfo};

const MAX_DDS_DIM: u32 = 16_384;
const MAX_DDS_PIXELS: u64 = 64_000_000;

const DDSD_PITCH: u32 = 0x0000_0008;
const DDPF_ALPHAPIXELS: u32 = 0x0000_0001;
const DDPF_FOURCC: u32 = 0x0000_0004;
const DDPF_RGB: u32 = 0x0000_0040;

#[derive(Debug, Clone, Copy)]
enum DdsPixelFormat {
    Dxt1,
    Dxt3,
    Dxt5,
    Uncompressed {
        bpp: u8,
        r_mask: u32,
        g_mask: u32,
        b_mask: u32,
        a_mask: u32,
    },
}

/// Exact bit-replication expansion from RGB565 to RGB888.
#[inline]
pub fn rgb565_to_rgb888(c: u16) -> [u8; 3] {
    let r5 = ((c >> 11) & 0x1F) as u8;
    let g6 = ((c >> 5) & 0x3F) as u8;
    let b5 = (c & 0x1F) as u8;
    let r8 = (r5 << 3) | (r5 >> 2);
    let g8 = (g6 << 2) | (g6 >> 4);
    let b8 = (b5 << 3) | (b5 >> 2);
    [r8, g8, b8]
}

#[inline]
fn extract_masked_channel(pixel: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let shifted_mask = mask >> shift;
    let bits = shifted_mask.count_ones();
    let raw = (pixel & mask) >> shift;
    if bits == 8 {
        raw as u8
    } else if bits == 0 {
        0
    } else if bits > 8 {
        (raw >> (bits - 8)) as u8
    } else {
        let max_val = (1u32 << bits) - 1;
        ((raw * 255 + (max_val / 2)) / max_val) as u8
    }
}

/// Decode a DDS texture (`DXT1`, `DXT3`, `DXT5`, or uncompressed 16/24/32-bit RGB/RGBA/BGRA/BGRX).
/// Standard alpha convention: `0 = transparent, 255 = opaque`.
pub fn decode_dds(bytes: &[u8]) -> AmeResult<DecodedImage> {
    if bytes.len() < 128 {
        return Err(AmeError::DecodeError(format!(
            "DDS header truncated: expected at least 128 bytes, got {}",
            bytes.len()
        )));
    }
    if &bytes[0..4] != b"DDS " {
        return Err(AmeError::DecodeError("Invalid DDS magic bytes".to_string()));
    }

    let header_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if header_size != 124 {
        return Err(AmeError::DecodeError(format!(
            "Invalid DDS_HEADER size: {header_size} (expected 124)"
        )));
    }

    let flags = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let height = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let width = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let pitch_or_linear = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

    if width == 0
        || height == 0
        || width > MAX_DDS_DIM
        || height > MAX_DDS_DIM
        || (width as u64) * (height as u64) > MAX_DDS_PIXELS
    {
        return Err(AmeError::DecodeError(format!(
            "DDS dimensions out of supported range: {width}x{height}"
        )));
    }

    let pf_size = u32::from_le_bytes([bytes[76], bytes[77], bytes[78], bytes[79]]);
    if pf_size != 32 {
        return Err(AmeError::DecodeError(format!(
            "Invalid DDS_PIXELFORMAT size: {pf_size} (expected 32)"
        )));
    }

    let pf_flags = u32::from_le_bytes([bytes[80], bytes[81], bytes[82], bytes[83]]);
    let fourcc = &bytes[84..88];
    let rgb_bit_count = u32::from_le_bytes([bytes[88], bytes[89], bytes[90], bytes[91]]);
    let r_mask = u32::from_le_bytes([bytes[92], bytes[93], bytes[94], bytes[95]]);
    let g_mask = u32::from_le_bytes([bytes[96], bytes[97], bytes[98], bytes[99]]);
    let b_mask = u32::from_le_bytes([bytes[100], bytes[101], bytes[102], bytes[103]]);
    let a_mask = u32::from_le_bytes([bytes[104], bytes[105], bytes[106], bytes[107]]);

    let mut data_offset = 128usize;
    let format = if (pf_flags & DDPF_FOURCC) != 0 {
        match fourcc {
            b"DXT1" => DdsPixelFormat::Dxt1,
            b"DXT3" => DdsPixelFormat::Dxt3,
            b"DXT5" => DdsPixelFormat::Dxt5,
            b"DX10" => {
                if bytes.len() < 148 {
                    return Err(AmeError::DecodeError(
                        "Truncated DDS DX10 extended header".to_string(),
                    ));
                }
                data_offset = 148;
                let dxgi_format = u32::from_le_bytes([bytes[128], bytes[129], bytes[130], bytes[131]]);
                match dxgi_format {
                    70 | 71 | 72 => DdsPixelFormat::Dxt1, // BC1
                    73 | 74 | 75 => DdsPixelFormat::Dxt3, // BC2
                    76 | 77 | 78 => DdsPixelFormat::Dxt5, // BC3
                    28 | 29 => DdsPixelFormat::Uncompressed {
                        bpp: 32,
                        r_mask: 0x0000_00FF,
                        g_mask: 0x0000_FF00,
                        b_mask: 0x00FF_0000,
                        a_mask: 0xFF00_0000,
                    },
                    87 | 91 => DdsPixelFormat::Uncompressed {
                        bpp: 32,
                        r_mask: 0x00FF_0000,
                        g_mask: 0x0000_FF00,
                        b_mask: 0x0000_00FF,
                        a_mask: 0xFF00_0000,
                    },
                    88 | 93 => DdsPixelFormat::Uncompressed {
                        bpp: 32,
                        r_mask: 0x00FF_0000,
                        g_mask: 0x0000_FF00,
                        b_mask: 0x0000_00FF,
                        a_mask: 0,
                    },
                    other => {
                        return Err(AmeError::UnsupportedFormat(format!(
                            "Unsupported DDS DX10 DXGI format: {other}"
                        )));
                    }
                }
            }
            _ => {
                let tag = String::from_utf8_lossy(fourcc);
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported DDS FourCC format: '{tag}'"
                )));
            }
        }
    } else if (pf_flags & DDPF_RGB) != 0 {
        if !matches!(rgb_bit_count, 16 | 24 | 32) {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported uncompressed DDS bit depth: {rgb_bit_count}"
            )));
        }
        let eff_a_mask = if (pf_flags & DDPF_ALPHAPIXELS) != 0 {
            a_mask
        } else {
            0
        };
        DdsPixelFormat::Uncompressed {
            bpp: rgb_bit_count as u8,
            r_mask,
            g_mask,
            b_mask,
            a_mask: eff_a_mask,
        }
    } else {
        return Err(AmeError::UnsupportedFormat(format!(
            "Unsupported DDS pixel format flags: 0x{pf_flags:08X}"
        )));
    };

    let pixel_data = &bytes[data_offset..];
    let w = width as usize;
    let h = height as usize;
    let mut rgba = vec![0u8; w * h * 4];

    let bpp = match format {
        DdsPixelFormat::Dxt1 => {
            decode_dxt_blocks(pixel_data, w, h, 8, &mut rgba, decode_dxt1_block)?;
            4
        }
        DdsPixelFormat::Dxt3 => {
            decode_dxt_blocks(pixel_data, w, h, 16, &mut rgba, decode_dxt3_block)?;
            8
        }
        DdsPixelFormat::Dxt5 => {
            decode_dxt_blocks(pixel_data, w, h, 16, &mut rgba, decode_dxt5_block)?;
            8
        }
        DdsPixelFormat::Uncompressed {
            bpp,
            r_mask,
            g_mask,
            b_mask,
            a_mask,
        } => {
            let bytes_per_pixel = (bpp / 8) as usize;
            let min_stride = w
                .checked_mul(bytes_per_pixel)
                .ok_or_else(|| AmeError::DecodeError("DDS row stride overflow".to_string()))?;
            let stride = if (flags & DDSD_PITCH) != 0
                && (pitch_or_linear as usize) >= min_stride
                && (pitch_or_linear as usize)
                    .checked_mul(h)
                    .map_or(false, |total| total <= pixel_data.len())
            {
                pitch_or_linear as usize
            } else {
                min_stride
            };
            let required = stride
                .checked_mul(h)
                .ok_or_else(|| AmeError::DecodeError("DDS pixel buffer size overflow".to_string()))?;
            if pixel_data.len() < required {
                return Err(AmeError::DecodeError(format!(
                    "Truncated uncompressed DDS pixel data: need {required} bytes, got {}",
                    pixel_data.len()
                )));
            }

            for y in 0..h {
                let row = &pixel_data[y * stride..y * stride + min_stride];
                let dst_row = &mut rgba[y * w * 4..(y + 1) * w * 4];
                for x in 0..w {
                    let off = x * bytes_per_pixel;
                    let raw = match bytes_per_pixel {
                        2 => u16::from_le_bytes([row[off], row[off + 1]]) as u32,
                        3 => {
                            (row[off] as u32)
                                | ((row[off + 1] as u32) << 8)
                                | ((row[off + 2] as u32) << 16)
                        }
                        4 => u32::from_le_bytes([row[off], row[off + 1], row[off + 2], row[off + 3]]),
                        _ => unreachable!(),
                    };
                    dst_row[x * 4] = extract_masked_channel(raw, r_mask);
                    dst_row[x * 4 + 1] = extract_masked_channel(raw, g_mask);
                    dst_row[x * 4 + 2] = extract_masked_channel(raw, b_mask);
                    dst_row[x * 4 + 3] = if a_mask == 0 {
                        255
                    } else {
                        extract_masked_channel(raw, a_mask)
                    };
                }
            }
            bpp
        }
    };

    let has_alpha = rgba.chunks_exact(4).any(|px| px[3] < 255);
    let unique_colors = count_unique_colors(&rgba);

    Ok(DecodedImage {
        info: ImageInfo {
            format: "DDS".to_string(),
            width,
            height,
            is_indexed: false,
            has_alpha,
            has_embedded_palette: false,
            unique_colors: Some(unique_colors),
            bpp,
            is_svg: false,
            svg_text: None,
        },
        rgba,
        indexed: None,
        palette: None,
    })
}

fn decode_dxt_blocks<F>(
    data: &[u8],
    width: usize,
    height: usize,
    block_bytes: usize,
    rgba: &mut [u8],
    decode_block: F,
) -> AmeResult<()>
where
    F: Fn(&[u8]) -> [[u8; 4]; 16],
{
    let blocks_x = width.div_ceil(4);
    let blocks_y = height.div_ceil(4);
    let total_blocks = blocks_x
        .checked_mul(blocks_y)
        .ok_or_else(|| AmeError::DecodeError("DDS block count overflow".to_string()))?;
    let required = total_blocks
        .checked_mul(block_bytes)
        .ok_or_else(|| AmeError::DecodeError("DDS compressed size overflow".to_string()))?;

    if data.len() < required {
        return Err(AmeError::DecodeError(format!(
            "Truncated DDS compressed data: need {required} bytes, got {}",
            data.len()
        )));
    }

    for by in 0..blocks_y {
        for bx in 0..blocks_x {
            let blk_off = (by * blocks_x + bx) * block_bytes;
            let pixels = decode_block(&data[blk_off..blk_off + block_bytes]);
            for dy in 0..4 {
                let py = by * 4 + dy;
                if py >= height {
                    continue;
                }
                for dx in 0..4 {
                    let px = bx * 4 + dx;
                    if px >= width {
                        continue;
                    }
                    let dst = (py * width + px) * 4;
                    rgba[dst..dst + 4].copy_from_slice(&pixels[dy * 4 + dx]);
                }
            }
        }
    }

    Ok(())
}

fn decode_dxt1_block(blk: &[u8]) -> [[u8; 4]; 16] {
    let c0 = u16::from_le_bytes([blk[0], blk[1]]);
    let c1 = u16::from_le_bytes([blk[2], blk[3]]);
    let lut = u32::from_le_bytes([blk[4], blk[5], blk[6], blk[7]]);

    let [r0, g0, b0] = rgb565_to_rgb888(c0);
    let [r1, g1, b1] = rgb565_to_rgb888(c1);

    let palette = if c0 > c1 {
        [
            [r0, g0, b0, 255],
            [r1, g1, b1, 255],
            [
                ((2 * r0 as u16 + r1 as u16 + 1) / 3) as u8,
                ((2 * g0 as u16 + g1 as u16 + 1) / 3) as u8,
                ((2 * b0 as u16 + b1 as u16 + 1) / 3) as u8,
                255,
            ],
            [
                ((r0 as u16 + 2 * r1 as u16 + 1) / 3) as u8,
                ((g0 as u16 + 2 * g1 as u16 + 1) / 3) as u8,
                ((b0 as u16 + 2 * b1 as u16 + 1) / 3) as u8,
                255,
            ],
        ]
    } else {
        [
            [r0, g0, b0, 255],
            [r1, g1, b1, 255],
            [
                ((r0 as u16 + r1 as u16) / 2) as u8,
                ((g0 as u16 + g1 as u16) / 2) as u8,
                ((b0 as u16 + b1 as u16) / 2) as u8,
                255,
            ],
            [0, 0, 0, 0],
        ]
    };

    let mut out = [[0u8; 4]; 16];
    for i in 0..16 {
        let code = ((lut >> (2 * i)) & 0x3) as usize;
        out[i] = palette[code];
    }
    out
}

fn decode_dxt_color_4mode(blk: &[u8]) -> [[u8; 3]; 16] {
    let c0 = u16::from_le_bytes([blk[0], blk[1]]);
    let c1 = u16::from_le_bytes([blk[2], blk[3]]);
    let lut = u32::from_le_bytes([blk[4], blk[5], blk[6], blk[7]]);

    let [r0, g0, b0] = rgb565_to_rgb888(c0);
    let [r1, g1, b1] = rgb565_to_rgb888(c1);

    let palette = [
        [r0, g0, b0],
        [r1, g1, b1],
        [
            ((2 * r0 as u16 + r1 as u16 + 1) / 3) as u8,
            ((2 * g0 as u16 + g1 as u16 + 1) / 3) as u8,
            ((2 * b0 as u16 + b1 as u16 + 1) / 3) as u8,
        ],
        [
            ((r0 as u16 + 2 * r1 as u16 + 1) / 3) as u8,
            ((g0 as u16 + 2 * g1 as u16 + 1) / 3) as u8,
            ((b0 as u16 + 2 * b1 as u16 + 1) / 3) as u8,
        ],
    ];

    let mut out = [[0u8; 3]; 16];
    for i in 0..16 {
        let code = ((lut >> (2 * i)) & 0x3) as usize;
        out[i] = palette[code];
    }
    out
}

fn decode_dxt3_block(blk: &[u8]) -> [[u8; 4]; 16] {
    let alpha_bits = u64::from_le_bytes([
        blk[0], blk[1], blk[2], blk[3], blk[4], blk[5], blk[6], blk[7],
    ]);
    let rgb = decode_dxt_color_4mode(&blk[8..16]);

    let mut out = [[0u8; 4]; 16];
    for i in 0..16 {
        let a4 = ((alpha_bits >> (4 * i)) & 0xF) as u8;
        let a8 = (a4 << 4) | a4;
        out[i] = [rgb[i][0], rgb[i][1], rgb[i][2], a8];
    }
    out
}

fn decode_dxt5_block(blk: &[u8]) -> [[u8; 4]; 16] {
    let a0 = blk[0];
    let a1 = blk[1];
    let mut alphas = [0u8; 8];
    alphas[0] = a0;
    alphas[1] = a1;
    if a0 > a1 {
        alphas[2] = ((6 * a0 as u16 + a1 as u16 + 3) / 7) as u8;
        alphas[3] = ((5 * a0 as u16 + 2 * a1 as u16 + 3) / 7) as u8;
        alphas[4] = ((4 * a0 as u16 + 3 * a1 as u16 + 3) / 7) as u8;
        alphas[5] = ((3 * a0 as u16 + 4 * a1 as u16 + 3) / 7) as u8;
        alphas[6] = ((2 * a0 as u16 + 5 * a1 as u16 + 3) / 7) as u8;
        alphas[7] = ((a0 as u16 + 6 * a1 as u16 + 3) / 7) as u8;
    } else {
        alphas[2] = ((4 * a0 as u16 + a1 as u16 + 2) / 5) as u8;
        alphas[3] = ((3 * a0 as u16 + 2 * a1 as u16 + 2) / 5) as u8;
        alphas[4] = ((2 * a0 as u16 + 3 * a1 as u16 + 2) / 5) as u8;
        alphas[5] = ((a0 as u16 + 4 * a1 as u16 + 2) / 5) as u8;
        alphas[6] = 0;
        alphas[7] = 255;
    }

    let bits: u64 = (blk[2] as u64)
        | ((blk[3] as u64) << 8)
        | ((blk[4] as u64) << 16)
        | ((blk[5] as u64) << 24)
        | ((blk[6] as u64) << 32)
        | ((blk[7] as u64) << 40);

    let rgb = decode_dxt_color_4mode(&blk[8..16]);

    let mut out = [[0u8; 4]; 16];
    for i in 0..16 {
        let a_idx = ((bits >> (3 * i)) & 0x7) as usize;
        out[i] = [rgb[i][0], rgb[i][1], rgb[i][2], alphas[a_idx]];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_dds_header(
        width: u32,
        height: u32,
        pf_flags: u32,
        fourcc: &[u8; 4],
        rgb_bits: u32,
        masks: [u32; 4],
    ) -> Vec<u8> {
        let mut hdr = vec![0u8; 128];
        hdr[0..4].copy_from_slice(b"DDS ");
        hdr[4..8].copy_from_slice(&124u32.to_le_bytes());
        hdr[12..16].copy_from_slice(&height.to_le_bytes());
        hdr[16..20].copy_from_slice(&width.to_le_bytes());
        hdr[76..80].copy_from_slice(&32u32.to_le_bytes());
        hdr[80..84].copy_from_slice(&pf_flags.to_le_bytes());
        hdr[84..88].copy_from_slice(fourcc);
        hdr[88..92].copy_from_slice(&rgb_bits.to_le_bytes());
        hdr[92..96].copy_from_slice(&masks[0].to_le_bytes());
        hdr[96..100].copy_from_slice(&masks[1].to_le_bytes());
        hdr[100..104].copy_from_slice(&masks[2].to_le_bytes());
        hdr[104..108].copy_from_slice(&masks[3].to_le_bytes());
        hdr
    }

    #[test]
    fn rgb565_bit_replication_is_exact() {
        assert_eq!(rgb565_to_rgb888(0x0000), [0, 0, 0]);
        assert_eq!(rgb565_to_rgb888(0xFFFF), [255, 255, 255]);
        assert_eq!(rgb565_to_rgb888(0xF800), [255, 0, 0]);
        assert_eq!(rgb565_to_rgb888(0x07E0), [0, 255, 0]);
        assert_eq!(rgb565_to_rgb888(0x001F), [0, 0, 255]);
    }

    #[test]
    fn decode_dxt1_non_multiple_of_4_and_transparency() {
        // 5x3 image -> 2x1 blocks (16 bytes total)
        let mut dds = make_dds_header(5, 3, DDPF_FOURCC, b"DXT1", 0, [0; 4]);

        // Block (0,0): c0 = pure red (0xF800) > c1 = pure blue (0x001F) -> 4-color opaque mode
        // lut: pixel 0 -> 0 (red), pixel 1 -> 1 (blue), pixel 2 -> 2 (2/3 red + 1/3 blue), pixel 3 -> 3 (1/3 red + 2/3 blue)
        let lut0: u32 = 0 | (1 << 2) | (2 << 4) | (3 << 6);
        dds.extend_from_slice(&0xF800u16.to_le_bytes());
        dds.extend_from_slice(&0x001Fu16.to_le_bytes());
        dds.extend_from_slice(&lut0.to_le_bytes());

        // Block (1,0): c0 = 0x0000 <= c1 = 0xFFFF -> 3-color + transparent mode
        // pixel 0 (x=4, y=0) -> code 3 (transparent [0,0,0,0])
        let lut1: u32 = 3;
        dds.extend_from_slice(&0x0000u16.to_le_bytes());
        dds.extend_from_slice(&0xFFFFu16.to_le_bytes());
        dds.extend_from_slice(&lut1.to_le_bytes());

        let img = decode_dds(&dds).expect("decode DXT1");
        assert_eq!(img.info.width, 5);
        assert_eq!(img.info.height, 3);
        assert!(img.info.has_alpha);
        assert_eq!(&img.rgba[0..4], &[255, 0, 0, 255]);
        assert_eq!(&img.rgba[4..8], &[0, 0, 255, 255]);
        assert_eq!(&img.rgba[8..12], &[170, 0, 85, 255]);
        assert_eq!(&img.rgba[12..16], &[85, 0, 170, 255]);
        assert_eq!(&img.rgba[16..20], &[0, 0, 0, 0]);
    }

    #[test]
    fn decode_dxt3_and_dxt5_blocks() {
        // DXT3 2x2: pixel 0 alpha=0x0 -> 0, pixel 1 alpha=0xF -> 255, pixel 4 (x=0,y=1) alpha=0x8 -> 0x88 (136)
        let mut dds3 = make_dds_header(2, 2, DDPF_FOURCC, b"DXT3", 0, [0; 4]);
        let alpha_bits: u64 = (0x0u64) | (0xFu64 << 4) | (0x8u64 << 16);
        dds3.extend_from_slice(&alpha_bits.to_le_bytes());
        dds3.extend_from_slice(&0x07E0u16.to_le_bytes()); // green
        dds3.extend_from_slice(&0x07E0u16.to_le_bytes());
        dds3.extend_from_slice(&0u32.to_le_bytes());

        let img3 = decode_dds(&dds3).expect("decode DXT3");
        assert!(img3.info.has_alpha);
        assert_eq!(&img3.rgba[0..4], &[0, 255, 0, 0]);
        assert_eq!(&img3.rgba[4..8], &[0, 255, 0, 255]);
        assert_eq!(&img3.rgba[8..12], &[0, 255, 0, 0x88]);

        // DXT5 2x1: a0=100 <= a1=200 -> 6-alpha + 0 (code 6) + 255 (code 7)
        let mut dds5 = make_dds_header(2, 1, DDPF_FOURCC, b"DXT5", 0, [0; 4]);
        let bits5: u64 = 6 | (7 << 3); // pixel 0 -> alpha 0, pixel 1 -> alpha 255
        dds5.push(100);
        dds5.push(200);
        dds5.extend_from_slice(&bits5.to_le_bytes()[..6]);
        dds5.extend_from_slice(&0xFFFFu16.to_le_bytes()); // white
        dds5.extend_from_slice(&0x0000u16.to_le_bytes());
        dds5.extend_from_slice(&0u32.to_le_bytes());

        let img5 = decode_dds(&dds5).expect("decode DXT5");
        assert!(img5.info.has_alpha);
        assert_eq!(&img5.rgba[0..4], &[255, 255, 255, 0]);
        assert_eq!(&img5.rgba[4..8], &[255, 255, 255, 255]);
    }

    #[test]
    fn decode_uncompressed_bgra_and_bgrx() {
        let mut dds = make_dds_header(
            2,
            1,
            DDPF_RGB | DDPF_ALPHAPIXELS,
            &[0; 4],
            32,
            [0x00FF_0000, 0x0000_FF00, 0x0000_00FF, 0xFF00_0000],
        );
        // BGRA pixel 0: (B=10, G=20, R=30, A=40), pixel 1: (B=50, G=60, R=70, A=255)
        dds.extend_from_slice(&[10, 20, 30, 40, 50, 60, 70, 255]);
        let img = decode_dds(&dds).expect("decode BGRA");
        assert!(img.info.has_alpha);
        assert_eq!(&img.rgba[0..4], &[30, 20, 10, 40]);
        assert_eq!(&img.rgba[4..8], &[70, 60, 50, 255]);

        // BGRX (no DDPF_ALPHAPIXELS) must force alpha = 255 even when X byte is 0
        let mut bgrx = make_dds_header(
            1,
            1,
            DDPF_RGB,
            &[0; 4],
            32,
            [0x00FF_0000, 0x0000_FF00, 0x0000_00FF, 0],
        );
        bgrx.extend_from_slice(&[10, 20, 30, 0]);
        let img_x = decode_dds(&bgrx).expect("decode BGRX");
        assert!(!img_x.info.has_alpha);
        assert_eq!(&img_x.rgba[0..4], &[30, 20, 10, 255]);
    }
}
