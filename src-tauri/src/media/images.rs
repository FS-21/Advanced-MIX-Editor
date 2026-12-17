use std::collections::HashSet;
use std::io::Cursor;

use regex::Regex;

use crate::error::{AmeError, AmeResult};
use crate::media::{cps, dds, pcx, ImageInfo, OutputImageFormat};

#[allow(unused_imports)]
pub use crate::media::DecodedImage;

const MAX_IMAGE_DIM: u32 = 16_384;
const MAX_IMAGE_PIXELS: u64 = 64_000_000;
const UNIQUE_COLOR_CAP: usize = 65_537;

/// Count exact unique colors in an RGBA8 buffer up to `UNIQUE_COLOR_CAP`.
/// Counts distinct opaque RGB triplets (`a > 0`), plus 1 if any transparent (`a == 0`) pixel exists.
pub(crate) fn count_unique_colors(rgba: &[u8]) -> usize {
    let mut seen: HashSet<u32> = HashSet::with_capacity(512);
    let mut has_transparent = false;

    for px in rgba.chunks_exact(4) {
        if px[3] == 0 {
            has_transparent = true;
            continue;
        }
        let key = ((px[0] as u32) << 16) | ((px[1] as u32) << 8) | (px[2] as u32);
        seen.insert(key);
        if seen.len() + usize::from(has_transparent) >= UNIQUE_COLOR_CAP {
            return UNIQUE_COLOR_CAP;
        }
    }

    seen.len() + usize::from(has_transparent)
}

/// Inspect image metadata without requiring callers to keep the full pixel buffer.
pub fn inspect_image(name: &str, bytes: &[u8]) -> AmeResult<ImageInfo> {
    let fmt = detect_image_format(name, bytes).ok_or_else(|| {
        AmeError::UnsupportedFormat(format!("Unsupported or unrecognized image format: '{name}'"))
    })?;

    if fmt == "SVG" {
        return parse_svg_info(bytes);
    }

    let decoded = decode_image_rgba(name, bytes, false)?;
    Ok(decoded.info)
}

/// Decode a raster image into `DecodedImage` (preserving exact 8-bit indices and embedded palettes
/// for PCX, CPS, indexed PNG, and 8-bit indexed BMP).
pub fn decode_image_rgba(
    name: &str,
    bytes: &[u8],
    treat_index0_transparent: bool,
) -> AmeResult<DecodedImage> {
    if bytes.is_empty() {
        return Err(AmeError::DecodeError("Image file is empty".to_string()));
    }

    let fmt = detect_image_format(name, bytes).ok_or_else(|| {
        AmeError::UnsupportedFormat(format!("Unsupported or unrecognized image format: '{name}'"))
    })?;

    match fmt {
        "PCX" => pcx::decode_pcx(bytes, treat_index0_transparent),
        "DDS" => dds::decode_dds(bytes),
        "CPS" => cps::decode_cps(bytes, treat_index0_transparent),
        "PNG" => decode_png(bytes, treat_index0_transparent),
        "BMP" => decode_bmp(bytes, treat_index0_transparent),
        "JPG" => decode_via_image_crate("JPG", image::ImageFormat::Jpeg, bytes),
        "TGA" => decode_via_image_crate("TGA", image::ImageFormat::Tga, bytes),
        "GIF" => decode_via_image_crate("GIF", image::ImageFormat::Gif, bytes),
        "WEBP" => decode_via_image_crate("WEBP", image::ImageFormat::WebP, bytes),
        "ICO" => decode_via_image_crate("ICO", image::ImageFormat::Ico, bytes),
        "SVG" => Err(AmeError::UnsupportedFormat(
            "SVG is a vector format; use inspect_image for SVG preview".to_string(),
        )),
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported image format: '{other}'"
        ))),
    }
}

/// Pack a decoded RGBA image into the 16-byte LE binary IPC response wire format:
/// `[width: u32, height: u32, flags: u32, unique_colors: u32]` + raw RGBA8 pixels.
pub fn pack_rgba_response(decoded: &DecodedImage) -> Vec<u8> {
    pack_rgba_parts(
        decoded.info.width,
        decoded.info.height,
        decoded.info.is_indexed,
        decoded.info.has_alpha,
        decoded.info.has_embedded_palette,
        decoded.info.unique_colors,
        &decoded.rgba,
    )
}

/// Pack explicit RGBA image components into the 16-byte LE binary IPC wire format.
pub fn pack_rgba_parts(
    width: u32,
    height: u32,
    is_indexed: bool,
    has_alpha: bool,
    has_embedded_palette: bool,
    unique_colors: Option<usize>,
    rgba: &[u8],
) -> Vec<u8> {
    let mut flags: u32 = 0;
    if is_indexed {
        flags |= 1 << 0;
    }
    if has_alpha {
        flags |= 1 << 1;
    }
    if has_embedded_palette {
        flags |= 1 << 2;
    }

    let unique_u32: u32 = match unique_colors {
        Some(n) if n <= 65_536 => n as u32,
        _ => 0xFFFF_FFFF,
    };

    let mut out = Vec::with_capacity(16 + rgba.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&unique_u32.to_le_bytes());
    out.extend_from_slice(rgba);
    out
}

/// Encode an 8-bit indexed image (`indices` + 256-entry RGB8 `palette`) into PNG, PCX, or BMP.
pub fn encode_indexed_image(
    width: u32,
    height: u32,
    indices: &[u8],
    palette: &[[u8; 3]; 256],
    format: OutputImageFormat,
    transparent_index0: bool,
) -> AmeResult<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(AmeError::DecodeError(
            "Cannot encode zero-sized image".to_string(),
        ));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| AmeError::DecodeError("Image dimensions overflow".to_string()))?;
    if indices.len() != expected {
        return Err(AmeError::DecodeError(format!(
            "Index buffer size mismatch: expected {expected}, got {}",
            indices.len()
        )));
    }

    match format {
        OutputImageFormat::Png => {
            encode_png_8bit_indexed(width, height, indices, palette, transparent_index0)
        }
        OutputImageFormat::Pcx => pcx::encode_pcx_8bit(width, height, indices, palette),
        OutputImageFormat::Bmp => encode_bmp_8bit_indexed(width, height, indices, palette),
    }
}

fn encode_png_8bit_indexed(
    width: u32,
    height: u32,
    indices: &[u8],
    palette: &[[u8; 3]; 256],
    transparent_index0: bool,
) -> AmeResult<Vec<u8>> {
    let mut plte = [0u8; 768];
    for (i, &[r, g, b]) in palette.iter().enumerate() {
        plte[i * 3] = r;
        plte[i * 3 + 1] = g;
        plte[i * 3 + 2] = b;
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Indexed);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_palette(plte.to_vec());
        if transparent_index0 {
            encoder.set_trns(vec![0u8]);
        }
        let mut writer = encoder
            .write_header()
            .map_err(|e| AmeError::DecodeError(format!("PNG header encode failed: {e}")))?;
        writer
            .write_image_data(indices)
            .map_err(|e| AmeError::DecodeError(format!("PNG pixel encode failed: {e}")))?;
        writer
            .finish()
            .map_err(|e| AmeError::DecodeError(format!("PNG stream finish failed: {e}")))?;
    }
    Ok(out)
}

fn encode_bmp_8bit_indexed(
    width: u32,
    height: u32,
    indices: &[u8],
    palette: &[[u8; 3]; 256],
) -> AmeResult<Vec<u8>> {
    let w = width as usize;
    let h = height as usize;
    let row_stride = (w + 3) & !3;
    let pixel_data_size = row_stride
        .checked_mul(h)
        .ok_or_else(|| AmeError::DecodeError("BMP pixel data size overflow".to_string()))?;
    let pixel_offset: usize = 14 + 40 + 1024;
    let file_size = pixel_offset
        .checked_add(pixel_data_size)
        .ok_or_else(|| AmeError::DecodeError("BMP file size overflow".to_string()))?;

    let file_size_u32 = u32::try_from(file_size)
        .map_err(|_| AmeError::DecodeError("BMP file exceeds 4 GiB limit".to_string()))?;
    let pixel_data_u32 = u32::try_from(pixel_data_size)
        .map_err(|_| AmeError::DecodeError("BMP pixel payload exceeds 4 GiB limit".to_string()))?;
    let width_i32 = i32::try_from(width)
        .map_err(|_| AmeError::DecodeError("BMP width exceeds i32 range".to_string()))?;
    let height_i32 = i32::try_from(height)
        .map_err(|_| AmeError::DecodeError("BMP height exceeds i32 range".to_string()))?;

    let mut out = Vec::with_capacity(file_size);

    // 14-byte BITMAPFILEHEADER
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&file_size_u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.extend_from_slice(&(pixel_offset as u32).to_le_bytes());

    // 40-byte BITMAPINFOHEADER
    out.extend_from_slice(&40u32.to_le_bytes()); // biSize
    out.extend_from_slice(&width_i32.to_le_bytes()); // biWidth
    out.extend_from_slice(&height_i32.to_le_bytes()); // biHeight (positive = bottom-up)
    out.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    out.extend_from_slice(&8u16.to_le_bytes()); // biBitCount
    out.extend_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    out.extend_from_slice(&pixel_data_u32.to_le_bytes()); // biSizeImage
    out.extend_from_slice(&2835i32.to_le_bytes()); // biXPelsPerMeter (~72 DPI)
    out.extend_from_slice(&2835i32.to_le_bytes()); // biYPelsPerMeter (~72 DPI)
    out.extend_from_slice(&256u32.to_le_bytes()); // biClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    // 1024-byte BGRA color table
    for &[r, g, b] in palette.iter() {
        out.push(b);
        out.push(g);
        out.push(r);
        out.push(0);
    }

    // Bottom-up 4-byte padded scanlines
    let pad = row_stride - w;
    for y in (0..h).rev() {
        out.extend_from_slice(&indices[y * w..(y + 1) * w]);
        for _ in 0..pad {
            out.push(0);
        }
    }

    Ok(out)
}

fn detect_image_format(name: &str, bytes: &[u8]) -> Option<&'static str> {
    // High-confidence binary magic signatures
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("PNG");
    }
    if bytes.len() >= 128 && &bytes[0..4] == b"DDS " {
        return Some("DDS");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("JPG");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("GIF");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("WEBP");
    }
    if bytes.len() >= 14 && &bytes[0..2] == b"BM" {
        let reserved = u32::from_le_bytes([bytes[6], bytes[7], bytes[8], bytes[9]]);
        if reserved == 0 {
            return Some("BMP");
        }
    }
    if bytes.len() >= 6 && bytes[0] == 0 && bytes[1] == 0 && bytes[2] == 1 && bytes[3] == 0 {
        return Some("ICO");
    }

    // Extension-based routing
    if let Some(dot) = name.rfind('.') {
        let ext = name[dot + 1..].to_ascii_lowercase();
        let by_ext = match ext.as_str() {
            "png" => Some("PNG"),
            "pcx" => Some("PCX"),
            "bmp" => Some("BMP"),
            "jpg" | "jpeg" => Some("JPG"),
            "tga" => Some("TGA"),
            "dds" => Some("DDS"),
            "cps" => Some("CPS"),
            "gif" => Some("GIF"),
            "webp" => Some("WEBP"),
            "ico" => Some("ICO"),
            "svg" => Some("SVG"),
            _ => None,
        };
        if by_ext.is_some() {
            return by_ext;
        }
    }

    // Structural heuristics for unknown/extensionless MIX entries
    if looks_like_svg(bytes) {
        return Some("SVG");
    }
    if bytes.len() >= 128
        && bytes[0] == 0x0A
        && bytes[1] <= 5
        && bytes[2] <= 1
        && bytes[3] == 8
        && bytes[64] == 0
        && matches!(bytes[65], 1 | 3 | 4)
    {
        return Some("PCX");
    }
    if bytes.len() >= 12 {
        let comp = u16::from_le_bytes([bytes[2], bytes[3]]);
        let uncomp = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let pal_size = u16::from_le_bytes([bytes[8], bytes[9]]);
        if (comp == 0 || comp == 4) && uncomp == 64_000 && (pal_size == 0 || pal_size == 768) {
            return Some("CPS");
        }
    }

    None
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let trimmed = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let sample = &trimmed[..trimmed.len().min(1024)];
    let Ok(text) = std::str::from_utf8(sample) else {
        return false;
    };
    let lower = text.trim_start().to_ascii_lowercase();
    lower.starts_with("<svg") || (lower.starts_with("<?xml") && lower.contains("<svg"))
}

fn decode_png(bytes: &[u8], treat_index0_transparent: bool) -> AmeResult<DecodedImage> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::IDENTITY);

    let mut reader = decoder
        .read_info()
        .map_err(|e| AmeError::DecodeError(format!("PNG decode failed: {e}")))?;

    let info = reader.info();
    let width = info.width;
    let height = info.height;

    if width == 0
        || height == 0
        || width > MAX_IMAGE_DIM
        || height > MAX_IMAGE_DIM
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(AmeError::DecodeError(format!(
            "PNG dimensions out of supported range: {width}x{height}"
        )));
    }

    if info.color_type == png::ColorType::Indexed {
        let bit_depth = info.bit_depth;
        let bpp: u8 = match bit_depth {
            png::BitDepth::One => 1,
            png::BitDepth::Two => 2,
            png::BitDepth::Four => 4,
            png::BitDepth::Eight => 8,
            png::BitDepth::Sixteen => {
                return Err(AmeError::DecodeError(
                    "Invalid 16-bit indexed PNG".to_string(),
                ));
            }
        };

        let mut palette = [[0u8; 3]; 256];
        if let Some(plte) = info.palette.as_deref() {
            for (i, chunk) in plte.chunks_exact(3).take(256).enumerate() {
                palette[i] = [chunk[0], chunk[1], chunk[2]];
            }
        }

        let mut trns_alpha = [255u8; 256];
        if let Some(trns) = info.trns.as_deref() {
            for (i, &a) in trns.iter().take(256).enumerate() {
                trns_alpha[i] = a;
            }
        }

        let buf_len = reader.output_buffer_size();
        let mut raw = vec![0u8; buf_len];
        let out_info = reader
            .next_frame(&mut raw)
            .map_err(|e| AmeError::DecodeError(format!("PNG frame decode failed: {e}")))?;
        let frame = &raw[..out_info.buffer_size()];

        let w = width as usize;
        let h = height as usize;
        let pixel_count = w * h;
        let mut indices = Vec::with_capacity(pixel_count);

        match bit_depth {
            png::BitDepth::Eight => {
                if frame.len() < pixel_count {
                    return Err(AmeError::DecodeError(
                        "Truncated 8-bit indexed PNG frame".to_string(),
                    ));
                }
                indices.extend_from_slice(&frame[..pixel_count]);
            }
            png::BitDepth::Four => {
                let row_bytes = w.div_ceil(2);
                if frame.len() < row_bytes * h {
                    return Err(AmeError::DecodeError(
                        "Truncated 4-bit indexed PNG frame".to_string(),
                    ));
                }
                for y in 0..h {
                    let row = &frame[y * row_bytes..(y + 1) * row_bytes];
                    for x in 0..w {
                        let b = row[x >> 1];
                        let idx = if (x & 1) == 0 { (b >> 4) & 0x0F } else { b & 0x0F };
                        indices.push(idx);
                    }
                }
            }
            png::BitDepth::Two => {
                let row_bytes = w.div_ceil(4);
                if frame.len() < row_bytes * h {
                    return Err(AmeError::DecodeError(
                        "Truncated 2-bit indexed PNG frame".to_string(),
                    ));
                }
                for y in 0..h {
                    let row = &frame[y * row_bytes..(y + 1) * row_bytes];
                    for x in 0..w {
                        let shift = 6 - 2 * (x & 3);
                        indices.push((row[x >> 2] >> shift) & 0x03);
                    }
                }
            }
            png::BitDepth::One => {
                let row_bytes = w.div_ceil(8);
                if frame.len() < row_bytes * h {
                    return Err(AmeError::DecodeError(
                        "Truncated 1-bit indexed PNG frame".to_string(),
                    ));
                }
                for y in 0..h {
                    let row = &frame[y * row_bytes..(y + 1) * row_bytes];
                    for x in 0..w {
                        let shift = 7 - (x & 7);
                        indices.push((row[x >> 3] >> shift) & 0x01);
                    }
                }
            }
            png::BitDepth::Sixteen => unreachable!(),
        }

        let mut rgba = Vec::with_capacity(pixel_count * 4);
        let mut has_alpha = false;
        for &idx in &indices {
            let a = if idx == 0 && treat_index0_transparent {
                0
            } else {
                trns_alpha[idx as usize]
            };
            if a < 255 {
                has_alpha = true;
            }
            if a == 0 {
                rgba.extend_from_slice(&[0, 0, 0, 0]);
            } else {
                let [r, g, b] = palette[idx as usize];
                rgba.extend_from_slice(&[r, g, b, a]);
            }
        }

        let unique_colors = count_unique_colors(&rgba);
        return Ok(DecodedImage {
            info: ImageInfo {
                format: "PNG".to_string(),
                width,
                height,
                is_indexed: true,
                has_alpha,
                has_embedded_palette: true,
                unique_colors: Some(unique_colors),
                bpp,
                is_svg: false,
                svg_text: None,
            },
            rgba,
            indexed: Some(indices),
            palette: Some(palette),
        });
    }

    // Non-indexed PNG (RGB, RGBA, Grayscale, GrayscaleAlpha)
    decode_via_image_crate("PNG", image::ImageFormat::Png, bytes)
}

fn decode_bmp(bytes: &[u8], treat_index0_transparent: bool) -> AmeResult<DecodedImage> {
    // Check directly for 8-bit paletted BMP so exact color table and indices are preserved
    if let Some(decoded) = try_decode_bmp_8bit_indexed(bytes, treat_index0_transparent)? {
        return Ok(decoded);
    }
    decode_via_image_crate("BMP", image::ImageFormat::Bmp, bytes)
}

fn try_decode_bmp_8bit_indexed(
    bytes: &[u8],
    treat_index0_transparent: bool,
) -> AmeResult<Option<DecodedImage>> {
    if bytes.len() < 54 || &bytes[0..2] != b"BM" {
        return Ok(None);
    }

    let pixel_offset = u32::from_le_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]) as usize;
    let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]) as usize;
    if dib_size < 40 || bytes.len() < 14 + dib_size {
        return Ok(None);
    }

    let raw_w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]);
    let raw_h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]);
    let planes = u16::from_le_bytes([bytes[26], bytes[27]]);
    let bpp = u16::from_le_bytes([bytes[28], bytes[29]]);
    let compression = u32::from_le_bytes([bytes[30], bytes[31], bytes[32], bytes[33]]);
    let colors_used = u32::from_le_bytes([bytes[46], bytes[47], bytes[48], bytes[49]]);

    if planes != 1 || bpp != 8 || (compression != 0 && compression != 1) {
        return Ok(None);
    }
    if raw_w <= 0 || raw_h == 0 || raw_h == i32::MIN {
        return Err(AmeError::DecodeError(format!(
            "Invalid 8-bit BMP dimensions: {raw_w}x{raw_h}"
        )));
    }

    let width = raw_w as u32;
    let height = raw_h.unsigned_abs();
    let top_down = raw_h < 0;

    if width > MAX_IMAGE_DIM
        || height > MAX_IMAGE_DIM
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(AmeError::DecodeError(format!(
            "BMP dimensions out of supported range: {width}x{height}"
        )));
    }

    let color_table_offset = 14 + dib_size;
    let num_colors = if colors_used == 0 {
        256usize
    } else {
        (colors_used as usize).min(256)
    };
    let color_table_end = color_table_offset
        .checked_add(num_colors * 4)
        .ok_or_else(|| AmeError::DecodeError("BMP color table overflow".to_string()))?;
    if color_table_end > bytes.len() {
        return Err(AmeError::DecodeError(
            "Truncated 8-bit BMP color table".to_string(),
        ));
    }

    let mut palette = [[0u8; 3]; 256];
    for i in 0..num_colors {
        let off = color_table_offset + i * 4;
        // BMP color table entries are stored as [B, G, R, Reserved]
        palette[i] = [bytes[off + 2], bytes[off + 1], bytes[off]];
    }

    if pixel_offset > bytes.len() {
        return Err(AmeError::DecodeError(
            "BMP pixel data offset exceeds file size".to_string(),
        ));
    }

    let w = width as usize;
    let h = height as usize;
    let pixel_count = w * h;
    let mut indices = vec![0u8; pixel_count];

    if compression == 0 {
        // BI_RGB uncompressed 8-bit
        let row_stride = (w + 3) & !3;
        let min_required = (h - 1)
            .checked_mul(row_stride)
            .and_then(|v| v.checked_add(w))
            .ok_or_else(|| AmeError::DecodeError("BMP stride overflow".to_string()))?;
        let avail = bytes.len() - pixel_offset;
        if avail < min_required {
            return Err(AmeError::DecodeError(format!(
                "Truncated 8-bit BMP pixel data: need {min_required} bytes, got {avail}"
            )));
        }

        for row_idx in 0..h {
            let src_start = pixel_offset + row_idx * row_stride;
            let dst_y = if top_down { row_idx } else { h - 1 - row_idx };
            indices[dst_y * w..(dst_y + 1) * w].copy_from_slice(&bytes[src_start..src_start + w]);
        }
    } else {
        // BI_RLE8 compressed 8-bit
        let src = &bytes[pixel_offset..];
        let mut raw_rows = vec![0u8; pixel_count];
        let mut pos = 0usize;
        let mut x = 0usize;
        let mut y = 0usize;

        while pos + 1 < src.len() {
            let count = src[pos] as usize;
            let second = src[pos + 1];
            pos += 2;

            if count > 0 {
                if y < h {
                    for _ in 0..count {
                        if x < w {
                            raw_rows[y * w + x] = second;
                            x += 1;
                        }
                    }
                }
            } else {
                match second {
                    0 => {
                        // End of line
                        x = 0;
                        y += 1;
                    }
                    1 => {
                        // End of bitmap
                        break;
                    }
                    2 => {
                        // Delta offset
                        if pos + 2 > src.len() {
                            return Err(AmeError::DecodeError(
                                "Truncated BMP RLE8 delta command".to_string(),
                            ));
                        }
                        x = x.saturating_add(src[pos] as usize);
                        y = y.saturating_add(src[pos + 1] as usize);
                        pos += 2;
                    }
                    abs_len => {
                        let n = abs_len as usize;
                        if pos + n > src.len() {
                            return Err(AmeError::DecodeError(
                                "Truncated BMP RLE8 absolute run".to_string(),
                            ));
                        }
                        if y < h {
                            for i in 0..n {
                                if x < w {
                                    raw_rows[y * w + x] = src[pos + i];
                                    x += 1;
                                }
                            }
                        }
                        pos += n;
                        // Absolute runs are padded to 16-bit word boundary
                        if (n & 1) != 0 && pos < src.len() {
                            pos += 1;
                        }
                    }
                }
            }
        }

        if top_down {
            indices = raw_rows;
        } else {
            for row_idx in 0..h {
                let dst_y = h - 1 - row_idx;
                indices[dst_y * w..(dst_y + 1) * w]
                    .copy_from_slice(&raw_rows[row_idx * w..(row_idx + 1) * w]);
            }
        }
    }

    let mut rgba = Vec::with_capacity(pixel_count * 4);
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
    Ok(Some(DecodedImage {
        info: ImageInfo {
            format: "BMP".to_string(),
            width,
            height,
            is_indexed: true,
            has_alpha,
            has_embedded_palette: true,
            unique_colors: Some(unique_colors),
            bpp: 8,
            is_svg: false,
            svg_text: None,
        },
        rgba,
        indexed: Some(indices),
        palette: Some(palette),
    }))
}

fn decode_via_image_crate(
    format_label: &str,
    img_fmt: image::ImageFormat,
    bytes: &[u8],
) -> AmeResult<DecodedImage> {
    let dyn_img = image::load_from_memory_with_format(bytes, img_fmt)
        .or_else(|_| image::load_from_memory(bytes))
        .map_err(|e| AmeError::DecodeError(format!("{format_label} decode failed: {e}")))?;

    let width = dyn_img.width();
    let height = dyn_img.height();
    if width == 0
        || height == 0
        || width > MAX_IMAGE_DIM
        || height > MAX_IMAGE_DIM
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(AmeError::DecodeError(format!(
            "{format_label} dimensions out of supported range: {width}x{height}"
        )));
    }

    let bpp = dyn_img.color().bits_per_pixel().min(255) as u8;
    let rgba_img = dyn_img.to_rgba8();
    let rgba = rgba_img.into_raw();
    let has_alpha = rgba.chunks_exact(4).any(|px| px[3] < 255);
    let unique_colors = count_unique_colors(&rgba);

    Ok(DecodedImage {
        info: ImageInfo {
            format: format_label.to_string(),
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

fn parse_svg_info(bytes: &[u8]) -> AmeResult<ImageInfo> {
    let raw_bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = std::str::from_utf8(raw_bytes)
        .map_err(|_| AmeError::DecodeError("SVG file is not valid UTF-8".to_string()))?;

    let lower = text.to_ascii_lowercase();
    if !lower.contains("<svg") {
        return Err(AmeError::DecodeError(
            "SVG file does not contain an <svg> root element".to_string(),
        ));
    }

    let sanitized = sanitize_svg(text);
    let (width, height) = extract_svg_dimensions(&sanitized);

    Ok(ImageInfo {
        format: "SVG".to_string(),
        width,
        height,
        is_indexed: false,
        has_alpha: true,
        has_embedded_palette: false,
        unique_colors: None,
        bpp: 32,
        is_svg: true,
        svg_text: Some(sanitized),
    })
}

fn sanitize_svg(text: &str) -> String {
    let mut s = text.to_string();
    if let Ok(re_script) = Regex::new(r"(?is)<script\b[^>]*>.*?</script>") {
        s = re_script.replace_all(&s, "").into_owned();
    }
    if let Ok(re_script_self) = Regex::new(r"(?is)<script\b[^>]*/>") {
        s = re_script_self.replace_all(&s, "").into_owned();
    }
    if let Ok(re_foreign) = Regex::new(r"(?is)<foreignObject\b[^>]*>.*?</foreignObject>") {
        s = re_foreign.replace_all(&s, "").into_owned();
    }
    if let Ok(re_event) = Regex::new(r#"(?i)\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)"#) {
        s = re_event.replace_all(&s, "").into_owned();
    }
    if let Ok(re_js_uri) = Regex::new(r"(?i)javascript\s*:") {
        s = re_js_uri.replace_all(&s, "blocked:").into_owned();
    }
    s
}

fn extract_svg_dimensions(svg: &str) -> (u32, u32) {
    let tag = Regex::new(r"(?is)<svg\b[^>]*>")
        .ok()
        .and_then(|re| re.find(svg))
        .map(|m| m.as_str())
        .unwrap_or("");

    let parse_attr_px = |attr: &str| -> Option<u32> {
        let pat = format!(r#"(?i)\b{attr}\s*=\s*["']([^"']+)["']"#);
        let re = Regex::new(&pat).ok()?;
        let raw = re.captures(tag)?.get(1)?.as_str().trim();
        if raw.ends_with('%') {
            return None;
        }
        let num_str: String = raw
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        let val: f64 = num_str.parse().ok()?;
        if val.is_finite() && val >= 1.0 {
            Some((val.round() as u32).clamp(1, MAX_IMAGE_DIM))
        } else {
            None
        }
    };

    let mut w = parse_attr_px("width");
    let mut h = parse_attr_px("height");

    if w.is_none() || h.is_none() {
        if let Ok(re_vb) = Regex::new(r#"(?i)\bviewBox\s*=\s*["']([^"']+)["']"#) {
            if let Some(cap) = re_vb.captures(tag) {
                let nums: Vec<f64> = cap
                    .get(1)
                    .map(|m| m.as_str())
                    .unwrap_or("")
                    .split(|c: char| c.is_ascii_whitespace() || c == ',')
                    .filter(|s| !s.is_empty())
                    .filter_map(|s| s.parse::<f64>().ok())
                    .collect();
                if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
                    if w.is_none() {
                        w = Some((nums[2].round() as u32).clamp(1, MAX_IMAGE_DIM));
                    }
                    if h.is_none() {
                        h = Some((nums[3].round() as u32).clamp(1, MAX_IMAGE_DIM));
                    }
                }
            }
        }
    }

    (w.unwrap_or(256), h.unwrap_or(256))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_palette() -> [[u8; 3]; 256] {
        let mut pal = [[0u8; 3]; 256];
        for i in 0..256 {
            pal[i] = [i as u8, (255 - i) as u8, ((i * 5) % 256) as u8];
        }
        pal
    }

    #[test]
    fn png_pcx_bmp_8bit_indexed_roundtrip() {
        let w = 13u32; // odd width to exercise padding in PCX (2-byte) and BMP (4-byte)
        let h = 5u32;
        let pal = sample_palette();
        let mut indices = Vec::with_capacity((w * h) as usize);
        for i in 0..(w * h) as usize {
            indices.push((i % 256) as u8);
        }

        // PNG indexed roundtrip (opaque + transparent_index0=true)
        let png_opaque =
            encode_indexed_image(w, h, &indices, &pal, OutputImageFormat::Png, false).expect("png");
        let dec_png = decode_image_rgba("sprite.png", &png_opaque, false).expect("decode png");
        assert_eq!(dec_png.info.format, "PNG");
        assert_eq!(dec_png.info.width, w);
        assert_eq!(dec_png.info.height, h);
        assert!(dec_png.info.is_indexed);
        assert!(dec_png.info.has_embedded_palette);
        assert!(!dec_png.info.has_alpha);
        assert_eq!(dec_png.indexed.as_deref(), Some(indices.as_slice()));
        assert_eq!(dec_png.palette, Some(pal));

        let png_trns =
            encode_indexed_image(w, h, &indices, &pal, OutputImageFormat::Png, true).expect("png trns");
        let dec_png_t = decode_image_rgba("sprite.png", &png_trns, false).expect("decode png trns");
        assert!(dec_png_t.info.has_alpha);
        assert_eq!(&dec_png_t.rgba[0..4], &[0, 0, 0, 0]); // pixel 0 has index 0 -> transparent via tRNS
        assert_eq!(dec_png_t.rgba[7], 255); // pixel 1 has index 1 -> opaque

        // PCX indexed roundtrip
        let pcx_bytes =
            encode_indexed_image(w, h, &indices, &pal, OutputImageFormat::Pcx, false).expect("pcx");
        let dec_pcx = decode_image_rgba("sprite.pcx", &pcx_bytes, false).expect("decode pcx");
        assert_eq!(dec_pcx.info.format, "PCX");
        assert!(dec_pcx.info.is_indexed);
        assert_eq!(dec_pcx.indexed.as_deref(), Some(indices.as_slice()));
        assert_eq!(dec_pcx.palette, Some(pal));

        // BMP indexed roundtrip
        let bmp_bytes =
            encode_indexed_image(w, h, &indices, &pal, OutputImageFormat::Bmp, false).expect("bmp");
        let dec_bmp = decode_image_rgba("sprite.bmp", &bmp_bytes, false).expect("decode bmp");
        assert_eq!(dec_bmp.info.format, "BMP");
        assert!(dec_bmp.info.is_indexed);
        assert!(dec_bmp.info.has_embedded_palette);
        assert_eq!(dec_bmp.indexed.as_deref(), Some(indices.as_slice()));
        assert_eq!(dec_bmp.palette, Some(pal));
    }

    #[test]
    fn pack_rgba_response_wire_header_layout() {
        let pal = sample_palette();
        let bytes = encode_indexed_image(4, 2, &[0, 1, 2, 3, 4, 5, 6, 7], &pal, OutputImageFormat::Png, true)
            .expect("png");
        let decoded = decode_image_rgba("wire.png", &bytes, false).expect("decode");
        let packed = pack_rgba_response(&decoded);

        assert_eq!(packed.len(), 16 + 4 * 2 * 4);
        assert_eq!(u32::from_le_bytes(packed[0..4].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(packed[4..8].try_into().unwrap()), 2);
        let flags = u32::from_le_bytes(packed[8..12].try_into().unwrap());
        assert_eq!(flags, 0b111); // is_indexed | has_alpha | has_embedded_palette
        let unique = u32::from_le_bytes(packed[12..16].try_into().unwrap());
        assert_eq!(unique, 8);
    }

    #[test]
    fn svg_inspection_parses_dimensions_and_sanitizes() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" onclick="alert(1)"><script>evil()</script><rect width="120" height="80" fill="red"/></svg>"#;
        let info = inspect_image("icon.svg", svg).expect("inspect svg");
        assert_eq!(info.format, "SVG");
        assert!(info.is_svg);
        assert_eq!(info.width, 120);
        assert_eq!(info.height, 80);
        let clean = info.svg_text.expect("svg text");
        assert!(!clean.contains("<script"));
        assert!(!clean.contains("onclick"));
        assert!(clean.contains("<rect"));
    }
}
