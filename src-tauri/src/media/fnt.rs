//! Pure-Rust Command & Conquer `.fnt` font parser, glyph query engine, and visual diff engine.
//!
//! Supports:
//! - WWFont v3 (4bpp indexed, low-nibble-first, Tiberian Dawn / Red Alert 1)
//! - WWFont v4 (8bpp indexed, relative offsets, Tiberian Sun / Firestorm)
//! - BitFont Unicode (`fonT`, 1bpp MSB-first, deduplicated blocks, Red Alert 2 / Yuri's Revenge)

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};

const WWFONT_HEADER_LEN: usize = 0x14;
const WWFONT_SIZE_WARN_THRESHOLD: usize = 60_000;
const BITFONT_HEADER_LEN: usize = 0x1C;
const BITFONT_INDEX_ENTRIES: usize = 65_536;
const BITFONT_INDEX_BYTES: usize = BITFONT_INDEX_ENTRIES * 2;
const BITFONT_DATA_OFFSET: usize = BITFONT_HEADER_LEN + BITFONT_INDEX_BYTES;
const MAX_BITFONT_STRIDE: u32 = 32;
const MAX_BITFONT_HEIGHT: u32 = 256;

/// Supported Command & Conquer font container format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FntFormat {
    WwFontV3,
    WwFontV4,
    BitFontUnicode,
}

impl FntFormat {
    pub fn format_id(self) -> &'static str {
        match self {
            FntFormat::WwFontV3 => "wwfontV3",
            FntFormat::WwFontV4 => "wwfontV4",
            FntFormat::BitFontUnicode => "bitfontUnicode",
        }
    }

    pub fn format_label(self) -> &'static str {
        match self {
            FntFormat::WwFontV3 => "WWFont v3 (TD / RA1)",
            FntFormat::WwFontV4 => "WWFont v4 (TS / FS)",
            FntFormat::BitFontUnicode => "BitFont Unicode (RA2 / YR)",
        }
    }

    pub fn bpp(self) -> u8 {
        match self {
            FntFormat::WwFontV3 => 4,
            FntFormat::WwFontV4 => 8,
            FntFormat::BitFontUnicode => 1,
        }
    }

    pub fn is_unicode(self) -> bool {
        matches!(self, FntFormat::BitFontUnicode)
    }

    pub fn from_id(raw: &str) -> AmeResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "wwfontv3" | "wwfont_v3" | "v3" => Ok(FntFormat::WwFontV3),
            "wwfontv4" | "wwfont_v4" | "v4" => Ok(FntFormat::WwFontV4),
            "bitfontunicode" | "bitfont_unicode" | "bitfont" | "unicode" | "font" => {
                Ok(FntFormat::BitFontUnicode)
            }
            other => Err(AmeError::DecodeError(format!(
                "Unsupported font format '{other}'."
            ))),
        }
    }
}

/// Diagnostic warning or notice emitted during font parsing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntDiagnosticDto {
    pub severity: String,
    pub code: String,
    pub message: String,
}

/// Non-empty contiguous Unicode block summary returned with a parsed font session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntUnicodeBlockDto {
    pub id: String,
    pub name: String,
    pub start: u32,
    pub end: u32,
    pub glyph_count: usize,
    pub shared_count: usize,
}

/// Compact decoded bitmap block shared by one or more code points.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FntBitmapBlock {
    pub width: u32,
    pub height: u32,
    pub y_offset: u32,
    /// Row-major palette/bit index per pixel (`width * height` bytes).
    pub pixels: Vec<u8>,
}

/// Automatically derived horizontal reference guide lines for glyph editing.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntAutoGuidesDto {
    pub cap_top: Option<u32>,
    pub x_top: Option<u32>,
    pub baseline: Option<u32>,
    pub descender_bottom: Option<u32>,
}

/// Parsed in-memory font document storing copy-on-write deduplicated bitmap blocks
/// plus code point mappings.
#[derive(Debug, Clone)]
pub struct FntDocument {
    pub format: FntFormat,
    pub file_size: u64,
    pub font_width: u32,
    pub font_height: u32,
    pub font_data_height: u32,
    pub stride: u32,
    pub ideograph_width: u32,
    pub symbol_count: usize,
    pub defined_glyph_count: usize,
    pub unique_glyph_count: usize,
    pub shared_glyph_count: usize,
    /// 1-based index into `blocks` (`0` = unmapped / empty slot).
    /// Length is `symbol_count` (`1..=256`) for WWFont v3/v4, or `65_536` for BitFont Unicode.
    pub index_table: Vec<u16>,
    /// Copy-on-write bitmap blocks referenced by `index_table`.
    pub blocks: Vec<Arc<FntBitmapBlock>>,
    /// Active code point reference count for each block in `blocks`.
    pub block_usage_counts: Vec<u32>,
    pub diagnostics: Vec<FntDiagnosticDto>,
    pub unicode_blocks: Vec<FntUnicodeBlockDto>,
}

/// Serialized glyph payload returned by `get_fnt_glyphs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntGlyphDto {
    pub code: u32,
    pub width: u32,
    pub height: u32,
    pub y_offset: u32,
    pub block_index: u32,
    pub shared_count: u32,
    pub pixels_b64: String,
}

/// Paginated glyph batch response returned by `get_fnt_glyphs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntGlyphBatchResponse {
    pub session_id: String,
    pub total_matching: usize,
    pub offset: usize,
    pub glyphs: Vec<FntGlyphDto>,
}

/// Single non-unchanged glyph diff record returned by `compare_fnt_sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntDiffEntryDto {
    pub code: u32,
    pub status: String,
    pub left_width: u32,
    pub left_height: u32,
    pub left_y_offset: u32,
    pub right_width: u32,
    pub right_height: u32,
    pub right_y_offset: u32,
    pub changed_pixels: usize,
}

/// Full visual comparison summary between two opened font sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntDiffResponse {
    pub left_session_id: String,
    pub right_session_id: String,
    pub left_format_id: String,
    pub right_format_id: String,
    pub left_font_width: u32,
    pub left_font_height: u32,
    pub right_font_width: u32,
    pub right_font_height: u32,
    pub left_defined_count: usize,
    pub right_defined_count: usize,
    pub changed_count: usize,
    pub added_count: usize,
    pub removed_count: usize,
    pub unchanged_count: usize,
    pub entries: Vec<FntDiffEntryDto>,
}

/// Read-only view of one glyph's metrics and pixel slice.
#[derive(Debug, Clone, Copy)]
pub struct FntGlyphView<'a> {
    pub width: u32,
    pub height: u32,
    pub y_offset: u32,
    pub block_index: u32,
    pub shared_count: u32,
    pub pixels: &'a [u8],
}

#[inline]
fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

#[inline]
fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([
        bytes[off],
        bytes[off + 1],
        bytes[off + 2],
        bytes[off + 3],
    ])
}

/// Standard RFC 4648 Base64 encoder for raw glyph pixel buffers.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0usize;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
        i += 3;
    }
    match input.len() - i {
        1 => {
            let n = (input[i] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

/// Standard RFC 4648 Base64 decoder ignoring ASCII whitespace, optional data-URI prefix,
/// and enforcing a maximum decoded byte cap.
pub fn decode_base64_bounded(input: &str, max_bytes: usize) -> AmeResult<Vec<u8>> {
    let trimmed = input.trim();
    let payload = match trimmed.find(',') {
        Some(pos) if trimmed[..pos].contains(";base64") => &trimmed[pos + 1..],
        _ => trimmed,
    };

    let mut clean: Vec<u8> = Vec::with_capacity(payload.len());
    for b in payload.bytes() {
        if !b.is_ascii_whitespace() {
            clean.push(b);
        }
    }
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 != 0 {
        return Err(AmeError::DecodeError(
            "Invalid Base64 length (must be a multiple of 4).".to_string(),
        ));
    }

    let est_len = (clean.len() / 4) * 3;
    let pad = clean.iter().rev().take(2).filter(|&&b| b == b'=').count();
    let exact_len = est_len.saturating_sub(pad);
    if exact_len > max_bytes {
        return Err(AmeError::DecodeError(format!(
            "Decoded Base64 payload ({exact_len} bytes) exceeds safety limit ({max_bytes} bytes)."
        )));
    }

    let decode_val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };

    let mut out = Vec::with_capacity(exact_len);
    let last_chunk = clean.len() - 4;
    for (idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = idx * 4 == last_chunk;
        let a = decode_val(chunk[0])
            .ok_or_else(|| AmeError::DecodeError("Invalid Base64 character.".to_string()))?;
        let b = decode_val(chunk[1])
            .ok_or_else(|| AmeError::DecodeError("Invalid Base64 character.".to_string()))?;

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err(AmeError::DecodeError("Malformed Base64 padding.".to_string()));
            }
            out.push((a << 2) | (b >> 4));
            break;
        }
        let c = decode_val(chunk[2])
            .ok_or_else(|| AmeError::DecodeError("Invalid Base64 character.".to_string()))?;
        if chunk[3] == b'=' {
            if !is_last {
                return Err(AmeError::DecodeError("Malformed Base64 padding.".to_string()));
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
            break;
        }
        let d = decode_val(chunk[3])
            .ok_or_else(|| AmeError::DecodeError("Invalid Base64 character.".to_string()))?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }

    Ok(out)
}

/// Parses a Command & Conquer `.fnt` file (WWFont v3, WWFont v4, or BitFont Unicode `fonT`).
pub fn parse_fnt(bytes: &[u8]) -> AmeResult<FntDocument> {
    if bytes.len() < 4 {
        return Err(AmeError::DecodeError(
            "Font file is too small to contain a valid header.".to_string(),
        ));
    }

    let magic = &bytes[0..4];
    if magic == b"fonT" {
        return parse_bitfont_unicode(bytes);
    }
    if magic == b"FoNt" {
        return Err(AmeError::DecodeError(
            "ANSI BitFont (FoNt) format is not supported; only Command & Conquer WWFont v3/v4 and Unicode BitFont (fonT) fonts are supported."
                .to_string(),
        ));
    }
    if magic == b"tNoF" {
        return Err(AmeError::DecodeError(
            "NoX font (tNoF) format is not supported; only Command & Conquer WWFont v3/v4 and Unicode BitFont (fonT) fonts are supported."
                .to_string(),
        ));
    }

    parse_wwfont_v3_v4(bytes)
}

fn parse_wwfont_v3_v4(bytes: &[u8]) -> AmeResult<FntDocument> {
    if bytes.len() < WWFONT_HEADER_LEN {
        return Err(AmeError::DecodeError(format!(
            "Unsupported or truncated font file ({} bytes; minimum WWFont v3/v4 header is {WWFONT_HEADER_LEN} bytes).",
            bytes.len()
        )));
    }

    let file_len = read_u16_le(bytes, 0) as usize;
    if file_len != bytes.len() {
        return Err(AmeError::DecodeError(format!(
            "Unsupported font format: header length ({file_len}) does not match file size ({} bytes).",
            bytes.len()
        )));
    }

    let compress = bytes[2];
    let format = match compress {
        0x00 => FntFormat::WwFontV3,
        0x02 => FntFormat::WwFontV4,
        other => {
            return Err(AmeError::DecodeError(format!(
                "Unsupported WWFont compression/version byte 0x{other:02X} (expected 0x00 for v3 or 0x02 for v4)."
            )));
        }
    };

    // WWFont v1/v2 headers use 4 data blocks and omit the v3/v4 height table.
    let data_blocks = bytes[3];
    if data_blocks == 0x04 {
        return Err(AmeError::DecodeError(
            "WWFont v1/v2 fonts are not supported; only WWFont v3 (TD / RA1) and v4 (TS / FS) are supported."
                .to_string(),
        ));
    }

    let offset_block = read_u16_le(bytes, 6) as usize;
    let width_block = read_u16_le(bytes, 8) as usize;
    let data_block = read_u16_le(bytes, 10) as usize;
    let height_block = read_u16_le(bytes, 12) as usize;

    if offset_block < WWFONT_HEADER_LEN
        || width_block < WWFONT_HEADER_LEN
        || data_block < WWFONT_HEADER_LEN
        || height_block < WWFONT_HEADER_LEN
    {
        return Err(AmeError::DecodeError(
            "Unsupported or malformed WWFont table pointers (tables must follow the 20-byte header)."
                .to_string(),
        ));
    }

    let symbol_count = match format {
        FntFormat::WwFontV3 => (bytes[0x11] as usize) + 1,
        FntFormat::WwFontV4 => {
            let mut sorted = [offset_block, width_block, data_block, height_block];
            sorted.sort_unstable();
            let b0 = sorted[0];
            let b1 = sorted[1];
            if b1 <= b0 {
                return Err(AmeError::DecodeError(
                    "Invalid WWFont v4 table layout: unable to infer symbol count.".to_string(),
                ));
            }
            let stride_bytes = if b0 == offset_block || b0 == height_block {
                2
            } else {
                1
            };
            let inferred = (b1 - b0) / stride_bytes;
            if inferred == 0 || inferred > 256 {
                return Err(AmeError::DecodeError(format!(
                    "Inferred WWFont v4 symbol count ({inferred}) is out of valid range 1..=256."
                )));
            }
            inferred
        }
        FntFormat::BitFontUnicode => unreachable!(),
    };

    let mut max_height = bytes[0x12];
    let mut max_width = bytes[0x13];

    if offset_block.saturating_add(symbol_count * 2) > bytes.len()
        || width_block.saturating_add(symbol_count) > bytes.len()
        || height_block.saturating_add(symbol_count * 2) > bytes.len()
    {
        return Err(AmeError::DecodeError(
            "WWFont header tables extend past the end of the file.".to_string(),
        ));
    }

    let mut diagnostics = Vec::new();
    if bytes.len() >= WWFONT_SIZE_WARN_THRESHOLD {
        diagnostics.push(FntDiagnosticDto {
            severity: "warn".to_string(),
            code: "FNT_SIZE_LIMIT".to_string(),
            message: format!(
                "Font file is {} bytes, close to the 65,535-byte WWFont container ceiling.",
                bytes.len()
            ),
        });
    }

    let mut width_exceeded_count = 0usize;
    let mut width_exceeded_max = max_width;
    let mut has_v4_high_index = false;

    // Deduplicate glyph blocks by exact (width, height, y_offset, pixel bytes).
    let mut block_dedup: HashMap<(u32, u32, u32, Vec<u8>), u16> = HashMap::new();
    let mut blocks: Vec<Arc<FntBitmapBlock>> = Vec::new();
    let mut block_usage_counts: Vec<u32> = Vec::new();
    let mut index_table = vec![0u16; symbol_count];
    let mut defined_glyph_count = 0usize;

    for code in 0..symbol_count {
        let raw_off = read_u16_le(bytes, offset_block + code * 2) as usize;
        let abs_off = match format {
            FntFormat::WwFontV3 => raw_off,
            FntFormat::WwFontV4 => data_block.saturating_add(raw_off),
            FntFormat::BitFontUnicode => unreachable!(),
        };
        let width = bytes[width_block + code];
        if width > max_width {
            width_exceeded_count += 1;
            width_exceeded_max = width_exceeded_max.max(width);
        }
        let y_offset = bytes[height_block + code * 2];
        let height = bytes[height_block + code * 2 + 1];
        if height > max_height {
            return Err(AmeError::DecodeError(format!(
                "Glyph 0x{code:02X} height ({height}) exceeds header max height ({max_height})."
            )));
        }

        let w = width as usize;
        let h = height as usize;
        if w > 0 || h > 0 {
            defined_glyph_count += 1;
        }

        let pixels = if w == 0 || h == 0 {
            Vec::new()
        } else {
            match format {
                FntFormat::WwFontV3 => {
                    let row_stride = w.div_ceil(2);
                    let needed = row_stride.saturating_mul(h);
                    let end = abs_off.checked_add(needed).ok_or_else(|| {
                        AmeError::DecodeError(format!("Glyph 0x{code:02X} data offset overflow."))
                    })?;
                    if end > bytes.len() {
                        return Err(AmeError::DecodeError(format!(
                            "Glyph 0x{code:02X} bitmap data ({abs_off}..{end}) extends past file end ({} bytes).",
                            bytes.len()
                        )));
                    }
                    let mut px = Vec::with_capacity(w * h);
                    for row in 0..h {
                        let row_base = abs_off + row * row_stride;
                        for x in 0..w {
                            let b = bytes[row_base + (x >> 1)];
                            let nib = if (x & 1) == 0 { b & 0x0F } else { (b >> 4) & 0x0F };
                            px.push(nib);
                        }
                    }
                    px
                }
                FntFormat::WwFontV4 => {
                    let needed = w.saturating_mul(h);
                    let end = abs_off.checked_add(needed).ok_or_else(|| {
                        AmeError::DecodeError(format!("Glyph 0x{code:02X} data offset overflow."))
                    })?;
                    if end > bytes.len() {
                        return Err(AmeError::DecodeError(format!(
                            "Glyph 0x{code:02X} bitmap data ({abs_off}..{end}) extends past file end ({} bytes).",
                            bytes.len()
                        )));
                    }
                    let slice = &bytes[abs_off..end];
                    if !has_v4_high_index && slice.iter().any(|&v| v > 15) {
                        has_v4_high_index = true;
                    }
                    slice.to_vec()
                }
                FntFormat::BitFontUnicode => unreachable!(),
            }
        };

        // Keep blank slots unmapped only when completely empty (width == 0 && height == 0);
        // space glyphs (width > 0, height == 0) remain mapped so text preview preserves advance width.
        if w == 0 && h == 0 {
            index_table[code] = 0;
            continue;
        }

        let key = (width as u32, height as u32, y_offset as u32, pixels);
        if let Some(&existing_1based) = block_dedup.get(&key) {
            index_table[code] = existing_1based;
            block_usage_counts[(existing_1based - 1) as usize] += 1;
        } else {
            let new_1based = (blocks.len() + 1) as u16;
            let (kw, kh, ky, kpx) = key;
            block_dedup.insert((kw, kh, ky, kpx.clone()), new_1based);
            blocks.push(Arc::new(FntBitmapBlock {
                width: kw,
                height: kh,
                y_offset: ky,
                pixels: kpx,
            }));
            block_usage_counts.push(1);
            index_table[code] = new_1based;
        }
    }

    if width_exceeded_count > 0 {
        diagnostics.push(FntDiagnosticDto {
            severity: "warn".to_string(),
            code: "FNT_WIDTH_EXCEEDED".to_string(),
            message: format!(
                "{width_exceeded_count} glyph(s) exceeded header max width ({max_width}); widened cell width to {width_exceeded_max}."
            ),
        });
        max_width = width_exceeded_max;
    }

    if has_v4_high_index {
        diagnostics.push(FntDiagnosticDto {
            severity: "info".to_string(),
            code: "FNT_V4_HIGH_INDEX".to_string(),
            message: "Font uses 8-bit palette indices above 15.".to_string(),
        });
    }

    // Ensure max_height covers any glyph height cleanly (already validated <= max_height).
    if max_height == 0 {
        max_height = blocks
            .iter()
            .map(|b| (b.height.min(255)) as u8)
            .max()
            .unwrap_or(0);
    }

    let unique_glyph_count = blocks.len();
    let shared_glyph_count = index_table
        .iter()
        .filter(|&&idx| idx > 0 && block_usage_counts[(idx - 1) as usize] > 1)
        .count();

    Ok(FntDocument {
        format,
        file_size: bytes.len() as u64,
        font_width: max_width as u32,
        font_height: max_height as u32,
        font_data_height: max_height as u32,
        stride: 0,
        ideograph_width: 0,
        symbol_count,
        defined_glyph_count,
        unique_glyph_count,
        shared_glyph_count,
        index_table,
        blocks,
        block_usage_counts,
        diagnostics,
        unicode_blocks: Vec::new(),
    })
}

fn parse_bitfont_unicode(bytes: &[u8]) -> AmeResult<FntDocument> {
    if bytes.len() < BITFONT_DATA_OFFSET {
        return Err(AmeError::DecodeError(format!(
            "Truncated BitFont Unicode file ({} bytes; expected at least {BITFONT_DATA_OFFSET} bytes).",
            bytes.len()
        )));
    }

    let ideograph_width = read_u32_le(bytes, 0x04);
    let stride = read_u32_le(bytes, 0x08);
    let font_data_height = read_u32_le(bytes, 0x0C);
    let font_height = read_u32_le(bytes, 0x10);
    let unique_count = read_u32_le(bytes, 0x14);
    let symbol_data_size = read_u32_le(bytes, 0x18);

    if stride == 0 || font_data_height == 0 || font_height == 0 {
        return Err(AmeError::DecodeError(
            "Invalid BitFont Unicode header: stride, data height, and font height must be positive."
                .to_string(),
        ));
    }
    if stride > MAX_BITFONT_STRIDE
        || font_data_height > MAX_BITFONT_HEIGHT
        || font_height > MAX_BITFONT_HEIGHT
    {
        return Err(AmeError::DecodeError(format!(
            "BitFont Unicode dimensions exceed safety limits (stride={stride}, data_height={font_data_height}, height={font_height})."
        )));
    }
    let expected_sds = 1u64.saturating_add((stride as u64).saturating_mul(font_data_height as u64));
    if symbol_data_size as u64 != expected_sds {
        return Err(AmeError::DecodeError(format!(
            "BitFont Unicode symbol_data_size ({symbol_data_size}) does not match 1 + stride * font_data_height ({expected_sds})."
        )));
    }
    if unique_count as usize > BITFONT_INDEX_ENTRIES {
        return Err(AmeError::DecodeError(format!(
            "BitFont Unicode unique glyph count ({unique_count}) exceeds 65,536."
        )));
    }

    let data_bytes = (unique_count as u64).saturating_mul(symbol_data_size as u64);
    let required_bytes = (BITFONT_DATA_OFFSET as u64).saturating_add(data_bytes);
    if (bytes.len() as u64) < required_bytes {
        return Err(AmeError::DecodeError(format!(
            "Truncated BitFont Unicode symbol data ({} bytes; expected at least {required_bytes} bytes).",
            bytes.len()
        )));
    }

    let mut index_table = vec![0u16; BITFONT_INDEX_ENTRIES];
    let mut usage_counts = vec![0u32; unique_count as usize];
    let mut defined_glyph_count = 0usize;

    for cp in 0..BITFONT_INDEX_ENTRIES {
        let entry = read_u16_le(bytes, BITFONT_HEADER_LEN + cp * 2);
        if entry == 0 {
            continue;
        }
        let block_idx = (entry - 1) as usize;
        if block_idx >= unique_count as usize {
            return Err(AmeError::DecodeError(format!(
                "Unicode code point U+{cp:04X} references out-of-range block {block_idx} (unique_count={unique_count})."
            )));
        }
        index_table[cp] = entry;
        usage_counts[block_idx] = usage_counts[block_idx].saturating_add(1);
        defined_glyph_count += 1;
    }

    let display_h = font_height.max(font_data_height);
    let max_stride_w = stride.saturating_mul(8);
    let mut blocks = Vec::with_capacity(unique_count as usize);

    for bi in 0..(unique_count as usize) {
        let block_off = BITFONT_DATA_OFFSET + bi * (symbol_data_size as usize);
        let raw_width = bytes[block_off] as u32;
        let width = raw_width.min(max_stride_w);
        let mut pixels = vec![0u8; (width as usize) * (display_h as usize)];
        for y in 0..(font_data_height as usize) {
            let row_off = block_off + 1 + y * (stride as usize);
            let dst_row = y * (width as usize);
            for x in 0..(width as usize) {
                let b = bytes[row_off + (x >> 3)];
                pixels[dst_row + x] = (b >> (7 - (x & 7))) & 1;
            }
        }
        blocks.push(Arc::new(FntBitmapBlock {
            width,
            height: display_h,
            y_offset: 0,
            pixels,
        }));
    }

    let mut font_width = 0u32;
    for (bi, b) in blocks.iter().enumerate() {
        if usage_counts[bi] > 0 {
            font_width = font_width.max(b.width);
        }
    }
    if font_width == 0 {
        font_width = ideograph_width.min(max_stride_w);
    }

    let diagnostics = Vec::new();

    let shared_glyph_count = index_table
        .iter()
        .filter(|&&idx| idx > 0 && usage_counts[(idx - 1) as usize] > 1)
        .count();

    let unicode_blocks = build_unicode_blocks(&index_table, &usage_counts);

    Ok(FntDocument {
        format: FntFormat::BitFontUnicode,
        file_size: bytes.len() as u64,
        font_width,
        font_height,
        font_data_height,
        stride,
        ideograph_width,
        symbol_count: BITFONT_INDEX_ENTRIES,
        defined_glyph_count,
        unique_glyph_count: unique_count as usize,
        shared_glyph_count,
        index_table,
        blocks,
        block_usage_counts: usage_counts,
        diagnostics,
        unicode_blocks,
    })
}

/// Partition `0x0000..=0xFFFF` into disjoint contiguous named Unicode blocks and gap buckets
/// so each returned block maps 1:1 to a `get_fnt_glyphs(start, end)` range without overlap.
fn build_unicode_blocks(index_table: &[u16], usage_counts: &[u32]) -> Vec<FntUnicodeBlockDto> {
    const NAMED: &[(&str, &str, u32, u32)] = &[
        ("basic_latin", "Basic Latin", 0x0000, 0x007F),
        ("latin1_supplement", "Latin-1 Supplement", 0x0080, 0x00FF),
        ("latin_ext_a", "Latin Extended-A", 0x0100, 0x017F),
        ("latin_ext_b", "Latin Extended-B", 0x0180, 0x024F),
        ("greek_coptic", "Greek and Coptic", 0x0370, 0x03FF),
        ("cyrillic", "Cyrillic", 0x0400, 0x04FF),
        ("general_punct", "General Punctuation", 0x2000, 0x206F),
        ("currency_symbols", "Currency / Symbols", 0x2070, 0x218F),
        ("arrows_math_box", "Arrows / Math / Box", 0x2190, 0x25FF),
        ("cjk_punct", "CJK Symbols & Punctuation", 0x3000, 0x303F),
        ("hiragana", "Hiragana", 0x3040, 0x309F),
        ("katakana", "Katakana", 0x30A0, 0x30FF),
        ("cjk_unified", "CJK Unified Ideographs", 0x4E00, 0x9FFF),
        ("hangul", "Hangul", 0xAC00, 0xD7AF),
        ("half_full_width", "Halfwidth & Fullwidth Forms", 0xFF00, 0xFFEF),
    ];

    let mut out = Vec::new();
    let count_range = |start: u32, end: u32| -> (usize, usize) {
        let mut total = 0usize;
        let mut shared = 0usize;
        for cp in start..=end {
            let Some(&idx) = index_table.get(cp as usize) else {
                break;
            };
            if idx != 0 {
                total += 1;
                if usage_counts.get((idx - 1) as usize).copied().unwrap_or(0) > 1 {
                    shared += 1;
                }
            }
        }
        (total, shared)
    };

    let mut cursor = 0u32;
    for &(id, name, start, end) in NAMED {
        if cursor < start {
            let gap_end = start - 1;
            let (glyph_count, shared_count) = count_range(cursor, gap_end);
            if glyph_count > 0 {
                out.push(FntUnicodeBlockDto {
                    id: format!("other_{cursor:04x}_{gap_end:04x}"),
                    name: format!("Other Unicode (U+{cursor:04X}–U+{gap_end:04X})"),
                    start: cursor,
                    end: gap_end,
                    glyph_count,
                    shared_count,
                });
            }
        }
        let (glyph_count, shared_count) = count_range(start, end);
        if glyph_count > 0 {
            out.push(FntUnicodeBlockDto {
                id: id.to_string(),
                name: name.to_string(),
                start,
                end,
                glyph_count,
                shared_count,
            });
        }
        cursor = end.saturating_add(1);
    }

    if cursor <= 0xFFFF {
        let (glyph_count, shared_count) = count_range(cursor, 0xFFFF);
        if glyph_count > 0 {
            out.push(FntUnicodeBlockDto {
                id: format!("other_{cursor:04x}_ffff"),
                name: format!("Other Unicode (U+{cursor:04X}–U+FFFF)"),
                start: cursor,
                end: 0xFFFF,
                glyph_count,
                shared_count,
            });
        }
    }

    out
}

impl FntDocument {
    /// Looks up a mapped glyph by code point (`None` if unmapped or out of range).
    pub fn glyph_view(&self, code: u32) -> Option<FntGlyphView<'_>> {
        let idx = *self.index_table.get(code as usize)?;
        if idx == 0 {
            return None;
        }
        let block_idx = (idx - 1) as usize;
        let block = self.blocks.get(block_idx)?;
        let shared_count = self
            .block_usage_counts
            .get(block_idx)
            .copied()
            .unwrap_or(1);
        Some(FntGlyphView {
            width: block.width,
            height: block.height,
            y_offset: block.y_offset,
            block_index: block_idx as u32,
            shared_count,
            pixels: &block.pixels,
        })
    }

    pub fn glyph_dto(&self, code: u32) -> Option<FntGlyphDto> {
        let view = self.glyph_view(code)?;
        Some(FntGlyphDto {
            code,
            width: view.width,
            height: view.height,
            y_offset: view.y_offset,
            block_index: view.block_index,
            shared_count: view.shared_count,
            pixels_b64: encode_base64(view.pixels),
        })
    }

    /// Queries glyphs by explicit code list or paginated inclusive `[start..=end]` range.
    pub fn query_glyphs(
        &self,
        session_id: &str,
        start: Option<u32>,
        end: Option<u32>,
        codes: Option<&[u32]>,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> FntGlyphBatchResponse {
        if let Some(req_codes) = codes {
            let mut seen = HashSet::with_capacity(req_codes.len());
            let mut glyphs = Vec::new();
            for &cp in req_codes {
                if !seen.insert(cp) {
                    continue;
                }
                if let Some(dto) = self.glyph_dto(cp) {
                    glyphs.push(dto);
                }
            }
            let total_matching = glyphs.len();
            return FntGlyphBatchResponse {
                session_id: session_id.to_string(),
                total_matching,
                offset: 0,
                glyphs,
            };
        }

        let max_code = self.index_table.len().saturating_sub(1) as u32;
        let lo = start.unwrap_or(0);
        let hi = end.unwrap_or(0xFFFF).min(max_code);
        let skip = offset.unwrap_or(0);
        let take = limit.unwrap_or(2048).min(4096);

        let mut total_matching = 0usize;
        let mut glyphs = Vec::new();

        if lo <= hi && !self.index_table.is_empty() {
            for cp in lo..=hi {
                if self.index_table[cp as usize] == 0 {
                    continue;
                }
                if total_matching >= skip && glyphs.len() < take {
                    if let Some(dto) = self.glyph_dto(cp) {
                        glyphs.push(dto);
                    }
                }
                total_matching += 1;
            }
        }

        FntGlyphBatchResponse {
            session_id: session_id.to_string(),
            total_matching,
            offset: skip,
            glyphs,
        }
    }
}

/// Counts differing pixels between two glyphs normalized onto `(max_w, max_total_h)` using `y_offset`.
fn count_changed_pixels(left: Option<FntGlyphView<'_>>, right: Option<FntGlyphView<'_>>) -> usize {
    let lw = left.map_or(0, |g| g.width as usize);
    let lh = left.map_or(0, |g| g.height as usize);
    let ly = left.map_or(0, |g| g.y_offset as usize);
    let rw = right.map_or(0, |g| g.width as usize);
    let rh = right.map_or(0, |g| g.height as usize);
    let ry = right.map_or(0, |g| g.y_offset as usize);

    let max_w = lw.max(rw);
    let max_h = (ly + lh).max(ry + rh);
    if max_w == 0 || max_h == 0 {
        return 0;
    }

    let sample = |view: Option<FntGlyphView<'_>>, x: usize, y: usize| -> u8 {
        let Some(g) = view else {
            return 0;
        };
        let gw = g.width as usize;
        let gh = g.height as usize;
        let gy = g.y_offset as usize;
        if x < gw && y >= gy && y < gy + gh {
            g.pixels
                .get((y - gy) * gw + x)
                .copied()
                .unwrap_or(0)
        } else {
            0
        }
    };

    let mut diff = 0usize;
    for y in 0..max_h {
        for x in 0..max_w {
            if sample(left, x, y) != sample(right, x, y) {
                diff += 1;
            }
        }
    }
    diff
}

/// Compares all mapped code points across two parsed fonts and returns all non-unchanged entries.
pub fn compare_fnt_documents(
    left_session_id: &str,
    left: &FntDocument,
    right_session_id: &str,
    right: &FntDocument,
) -> FntDiffResponse {
    let mut codes = BTreeSet::new();
    for (cp, &idx) in left.index_table.iter().enumerate() {
        if idx != 0 {
            codes.insert(cp as u32);
        }
    }
    for (cp, &idx) in right.index_table.iter().enumerate() {
        if idx != 0 {
            codes.insert(cp as u32);
        }
    }

    let mut changed_count = 0usize;
    let mut added_count = 0usize;
    let mut removed_count = 0usize;
    let mut unchanged_count = 0usize;
    let mut entries = Vec::new();

    for code in codes {
        let lv = left.glyph_view(code);
        let rv = right.glyph_view(code);
        match (lv, rv) {
            (Some(l), Some(r)) => {
                let changed_pixels = count_changed_pixels(Some(l), Some(r));
                let same_metrics =
                    l.width == r.width && l.height == r.height && l.y_offset == r.y_offset;
                if changed_pixels == 0 && same_metrics {
                    unchanged_count += 1;
                } else {
                    changed_count += 1;
                    entries.push(FntDiffEntryDto {
                        code,
                        status: "changed".to_string(),
                        left_width: l.width,
                        left_height: l.height,
                        left_y_offset: l.y_offset,
                        right_width: r.width,
                        right_height: r.height,
                        right_y_offset: r.y_offset,
                        changed_pixels,
                    });
                }
            }
            (None, Some(r)) => {
                added_count += 1;
                let changed_pixels = count_changed_pixels(None, Some(r));
                entries.push(FntDiffEntryDto {
                    code,
                    status: "added".to_string(),
                    left_width: 0,
                    left_height: 0,
                    left_y_offset: 0,
                    right_width: r.width,
                    right_height: r.height,
                    right_y_offset: r.y_offset,
                    changed_pixels,
                });
            }
            (Some(l), None) => {
                removed_count += 1;
                let changed_pixels = count_changed_pixels(Some(l), None);
                entries.push(FntDiffEntryDto {
                    code,
                    status: "removed".to_string(),
                    left_width: l.width,
                    left_height: l.height,
                    left_y_offset: l.y_offset,
                    right_width: 0,
                    right_height: 0,
                    right_y_offset: 0,
                    changed_pixels,
                });
            }
            (None, None) => {}
        }
    }

    FntDiffResponse {
        left_session_id: left_session_id.to_string(),
        right_session_id: right_session_id.to_string(),
        left_format_id: left.format.format_id().to_string(),
        right_format_id: right.format.format_id().to_string(),
        left_font_width: left.font_width,
        left_font_height: left.font_height,
        right_font_width: right.font_width,
        right_font_height: right.font_height,
        left_defined_count: left.defined_glyph_count,
        right_defined_count: right.defined_glyph_count,
        changed_count,
        added_count,
        removed_count,
        unchanged_count,
        entries,
    }
}

/// Coverage check summary listing missing and shared-placeholder code points.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntCoverageReport {
    pub total_unique: usize,
    pub present_count: usize,
    pub missing: Vec<u32>,
    pub placeholder: Vec<u32>,
    pub available_in_compare: Vec<u32>,
}

/// Goal-oriented batch actions applied to a set of glyphs in one undoable step.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FntBatchAction {
    EqualizeDigits,
    SetFixedWidth {
        width: u32,
        center: bool,
    },
    CenterHorizontal,
    Shift {
        dx: i32,
        dy: i32,
        expand: bool,
    },
    AutoFitWidth {
        padding: u32,
    },
    ReplaceColor {
        from_index: u8,
        to_index: u8,
    },
    ClearPixels,
}

/// One pre-rasterized glyph imported from a system font or external TrueType/OpenType face.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntRasterizedGlyphInput {
    pub code: u32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub y_offset: u32,
    pub pixels_b64: String,
}

/// Summary statistics produced when converting a font between container formats.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FntConvertStats {
    pub converted_glyphs: usize,
    pub omitted_glyphs: usize,
    pub clamped_pixels: usize,
}

/// Tagged edit operations accepted by the font editing session.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FntEditOp {
    SetGlyphPixels {
        code: u32,
        width: u32,
        height: u32,
        #[serde(default)]
        y_offset: u32,
        pixels_b64: String,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    SetGlyphMetrics {
        code: u32,
        width: u32,
        height: u32,
        #[serde(default)]
        y_offset: u32,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    ShiftGlyph {
        code: u32,
        dx: i32,
        dy: i32,
        #[serde(default)]
        expand: bool,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    AutoFitWidth {
        codes: Vec<u32>,
        #[serde(default = "default_one")]
        padding: u32,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    CloneGlyph {
        target_code: u32,
        source_code: u32,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    UnlinkShared {
        code: u32,
    },
    RestoreGlyphOriginal {
        code: u32,
    },
    AddGlyphs {
        codes: Vec<u32>,
        #[serde(default)]
        prefill_base: bool,
        default_width: Option<u32>,
        #[serde(default)]
        overwrite_existing: bool,
    },
    DeleteGlyphs {
        codes: Vec<u32>,
    },
    BatchOp {
        codes: Vec<u32>,
        #[serde(flatten)]
        batch: FntBatchAction,
        #[serde(default = "default_true")]
        auto_unlink: bool,
    },
    ApplyDiffFromSession {
        source_session_id: String,
        codes: Vec<u32>,
        #[serde(default = "default_true")]
        allow_delete: bool,
    },
    ImportRasterizedGlyphs {
        glyphs: Vec<FntRasterizedGlyphInput>,
        #[serde(default)]
        overwrite_existing: bool,
    },
}

fn default_true() -> bool {
    true
}

fn default_one() -> u32 {
    1
}

/// Maps common accented Latin Unicode code points back to their ASCII base character
/// so newly added glyphs can be pre-populated with matching stem proportions.
pub fn latin_base_char(cp: u32) -> Option<u32> {
    let base = match cp {
        0x00C0..=0x00C5 | 0x0100 | 0x0102 | 0x0104 => 'A',
        0x00C7 | 0x0106 | 0x0108 | 0x010A | 0x010C => 'C',
        0x00D0 | 0x010E | 0x0110 => 'D',
        0x00C8..=0x00CB | 0x0112 | 0x0114 | 0x0116 | 0x0118 | 0x011A => 'E',
        0x011C | 0x011E | 0x0120 | 0x0122 => 'G',
        0x0124 | 0x0126 => 'H',
        0x00CC..=0x00CF | 0x0128 | 0x012A | 0x012C | 0x012E | 0x0130 => 'I',
        0x0134 => 'J',
        0x0136 => 'K',
        0x0139 | 0x013B | 0x013D | 0x013F | 0x0141 => 'L',
        0x00D1 | 0x0143 | 0x0145 | 0x0147 => 'N',
        0x00D2..=0x00D6 | 0x00D8 | 0x014C | 0x014E | 0x0150 => 'O',
        0x0154 | 0x0156 | 0x0158 => 'R',
        0x015A | 0x015C | 0x015E | 0x0160 => 'S',
        0x0162 | 0x0164 | 0x0166 => 'T',
        0x00D9..=0x00DC | 0x0168 | 0x016A | 0x016C | 0x016E | 0x0170 | 0x0172 => 'U',
        0x0174 => 'W',
        0x00DD | 0x0176 | 0x0178 => 'Y',
        0x0179 | 0x017B | 0x017D => 'Z',
        0x00E0..=0x00E5 | 0x0101 | 0x0103 | 0x0105 => 'a',
        0x00E7 | 0x0107 | 0x0109 | 0x010B | 0x010D => 'c',
        0x00F0 | 0x010F | 0x0111 => 'd',
        0x00E8..=0x00EB | 0x0113 | 0x0115 | 0x0117 | 0x0119 | 0x011B => 'e',
        0x011D | 0x011F | 0x0121 | 0x0123 => 'g',
        0x0125 | 0x0127 => 'h',
        0x00EC..=0x00EF | 0x0129 | 0x012B | 0x012D | 0x012F | 0x0131 => 'i',
        0x0135 => 'j',
        0x0137 => 'k',
        0x013A | 0x013C | 0x013E | 0x0140 | 0x0142 => 'l',
        0x00F1 | 0x0144 | 0x0146 | 0x0148 => 'n',
        0x00F2..=0x00F6 | 0x00F8 | 0x014D | 0x014F | 0x0151 => 'o',
        0x0155 | 0x0157 | 0x0159 => 'r',
        0x015B | 0x015D | 0x015F | 0x0161 => 's',
        0x0163 | 0x0165 | 0x0167 => 't',
        0x00F9..=0x00FC | 0x0169 | 0x016B | 0x016D | 0x016F | 0x0171 | 0x0173 => 'u',
        0x0175 => 'w',
        0x00FD | 0x00FF | 0x0177 => 'y',
        0x017A | 0x017C | 0x017E => 'z',
        0x00A1 => '!',
        0x00BF => '?',
        _ => return None,
    };
    Some(base as u32)
}

/// Returns the canonical list of code points for built-in coverage presets.
pub fn coverage_preset_codes(preset_id: &str) -> AmeResult<Vec<u32>> {
    let ascii_core: Vec<u32> = (0x21u32..=0x7Eu32).collect();
    let mut out: Vec<u32> = Vec::new();
    let push_str = |buf: &mut Vec<u32>, s: &str| {
        for ch in s.chars() {
            let cp = ch as u32;
            if cp <= 0xFFFF {
                buf.push(cp);
            }
        }
    };
    match preset_id {
        "es" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ÁÉÍÓÚÜÑáéíóúüñ¡¿ºª€«»");
        }
        "fr" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ÀÂÄÆÇÈÉÊËÎÏÔÖŒÙÛÜŸàâäæçèéêëîïôöœùûüÿ€«»");
        }
        "de" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ÄÖÜäöüß€„“");
        }
        "pt" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ÁÂÃÀÇÉÊÍÓÔÕÚáâãàçéêíóôõúºª€");
        }
        "it" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ÀÈÉÌÍÎÒÓÙÚàèéìíîòóùú€");
        }
        "pl" => {
            out.extend_from_slice(&ascii_core);
            push_str(&mut out, "ĄĆĘŁŃÓŚŹŻąćęłńóśźż");
        }
        "ru" => {
            out.extend_from_slice(&ascii_core);
            for cp in 0x0410u32..=0x044Fu32 {
                out.push(cp);
            }
            push_str(&mut out, "Ёё№«»");
        }
        "digits_ui" => {
            push_str(&mut out, "0123456789$%+-:/.!,?()");
        }
        other => {
            return Err(AmeError::DecodeError(format!(
                "Unknown font coverage preset '{other}'."
            )));
        }
    }
    Ok(out)
}

/// Extracts unique BMP (`U+0000..=U+FFFF`) printable code points from a text string.
pub fn extract_unique_codes_from_text(text: &str) -> Vec<u32> {
    let mut set = BTreeSet::new();
    for ch in text.chars() {
        let cp = ch as u32;
        if cp <= 0x20 || cp == 0x7F || cp > 0xFFFF {
            continue;
        }
        set.insert(cp);
    }
    set.into_iter().collect()
}

fn glyph_ink_vertical_bounds(view: FntGlyphView<'_>) -> Option<(u32, u32)> {
    let w = view.width as usize;
    let h = view.height as usize;
    if w == 0 || h == 0 || view.pixels.len() < w * h {
        return None;
    }
    let mut top: Option<usize> = None;
    let mut bottom: usize = 0;
    for y in 0..h {
        let row = &view.pixels[y * w..(y + 1) * w];
        if row.iter().any(|&p| p != 0) {
            if top.is_none() {
                top = Some(y);
            }
            bottom = y;
        }
    }
    top.map(|t| (view.y_offset + t as u32, view.y_offset + bottom as u32 + 1))
}

fn glyph_ink_horizontal_bounds(block: &FntBitmapBlock) -> Option<(usize, usize)> {
    let w = block.width as usize;
    let h = block.height as usize;
    if w == 0 || h == 0 || block.pixels.len() < w * h {
        return None;
    }
    let mut min_x = w;
    let mut max_x = 0usize;
    let mut found = false;
    for y in 0..h {
        let row = &block.pixels[y * w..(y + 1) * w];
        for (x, &p) in row.iter().enumerate() {
            if p != 0 {
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                found = true;
            }
        }
    }
    if found {
        Some((min_x, max_x))
    } else {
        None
    }
}

fn clamp_pixel_for_format(format: FntFormat, v: u8) -> u8 {
    match format {
        FntFormat::BitFontUnicode => u8::from(v != 0),
        FntFormat::WwFontV3 => v & 0x0F,
        FntFormat::WwFontV4 => v,
    }
}

fn resize_block_pixels(
    src: &FntBitmapBlock,
    new_w: u32,
    new_h: u32,
    new_y_offset: u32,
    format: FntFormat,
) -> FntBitmapBlock {
    let nw = new_w as usize;
    let nh = new_h as usize;
    let sw = src.width as usize;
    let sh = src.height as usize;
    let mut pixels = vec![0u8; nw * nh];
    let copy_w = nw.min(sw);
    let copy_h = nh.min(sh);
    for y in 0..copy_h {
        for x in 0..copy_w {
            if let Some(&v) = src.pixels.get(y * sw + x) {
                pixels[y * nw + x] = clamp_pixel_for_format(format, v);
            }
        }
    }
    FntBitmapBlock {
        width: new_w,
        height: new_h,
        y_offset: new_y_offset,
        pixels,
    }
}

fn shift_block_pixels(
    src: &FntBitmapBlock,
    dx: i32,
    dy: i32,
    expand: bool,
    format: FntFormat,
    max_font_h: u32,
) -> FntBitmapBlock {
    let sw = src.width as i32;
    let sh = src.height as i32;
    if sw <= 0 || sh <= 0 {
        return src.clone();
    }

    if format.is_unicode() {
        let target_h = max_font_h.max(src.height).max(1) as i32;
        let new_w = if expand && dx > 0 {
            (sw + dx).clamp(1, (MAX_BITFONT_STRIDE * 8) as i32)
        } else {
            sw
        };
        let mut pixels = vec![0u8; (new_w as usize) * (target_h as usize)];
        for y in 0..sh {
            let ny = y + dy;
            if ny < 0 || ny >= target_h {
                continue;
            }
            for x in 0..sw {
                let nx = x + dx;
                if nx < 0 || nx >= new_w {
                    continue;
                }
                let v = src.pixels[(y as usize) * (sw as usize) + (x as usize)];
                if v != 0 {
                    pixels[(ny as usize) * (new_w as usize) + (nx as usize)] = 1;
                }
            }
        }
        return FntBitmapBlock {
            width: new_w as u32,
            height: target_h as u32,
            y_offset: 0,
            pixels,
        };
    }

    // WWFont v3/v4: vertical shift adjusts y_offset when possible, or shifts pixel rows.
    let mut new_y_off = src.y_offset as i32 + dy;
    let mut row_shift = 0i32;
    if new_y_off < 0 {
        row_shift = new_y_off;
        new_y_off = 0;
    }
    let max_y_off = max_font_h.saturating_sub(1).min(255) as i32;
    if new_y_off > max_y_off {
        row_shift += new_y_off - max_y_off;
        new_y_off = max_y_off;
    }
    let new_w = if expand && dx > 0 {
        (sw + dx).clamp(1, 255)
    } else {
        sw
    };
    let new_h = if expand && row_shift > 0 {
        (sh + row_shift).clamp(1, max_font_h.max(sh as u32).min(255) as i32)
    } else {
        sh
    };
    let mut pixels = vec![0u8; (new_w as usize) * (new_h as usize)];
    for y in 0..sh {
        let ny = y + row_shift;
        if ny < 0 || ny >= new_h {
            continue;
        }
        for x in 0..sw {
            let nx = x + dx;
            if nx < 0 || nx >= new_w {
                continue;
            }
            let v = src.pixels[(y as usize) * (sw as usize) + (x as usize)];
            pixels[(ny as usize) * (new_w as usize) + (nx as usize)] =
                clamp_pixel_for_format(format, v);
        }
    }
    FntBitmapBlock {
        width: new_w as u32,
        height: new_h as u32,
        y_offset: new_y_off as u32,
        pixels,
    }
}

fn center_block_horizontally(src: &FntBitmapBlock, target_w: u32, format: FntFormat) -> FntBitmapBlock {
    let Some((min_x, max_x)) = glyph_ink_horizontal_bounds(src) else {
        return resize_block_pixels(src, target_w, src.height, src.y_offset, format);
    };
    let ink_w = max_x - min_x + 1;
    let tw = target_w.max(ink_w as u32).min(255) as usize;
    let sh = src.height as usize;
    let sw = src.width as usize;
    let dst_left = (tw.saturating_sub(ink_w)) / 2;
    let mut pixels = vec![0u8; tw * sh];
    for y in 0..sh {
        for x in min_x..=max_x {
            let v = src.pixels[y * sw + x];
            if v != 0 {
                pixels[y * tw + dst_left + (x - min_x)] = clamp_pixel_for_format(format, v);
            }
        }
    }
    FntBitmapBlock {
        width: tw as u32,
        height: src.height,
        y_offset: src.y_offset,
        pixels,
    }
}

fn auto_fit_block_width(src: &FntBitmapBlock, padding: u32, format: FntFormat) -> FntBitmapBlock {
    let Some((min_x, max_x)) = glyph_ink_horizontal_bounds(src) else {
        return src.clone();
    };
    let ink_w = max_x - min_x + 1;
    let pad = padding.min(8) as usize;
    let new_w = (ink_w + pad).clamp(1, 255);
    let sw = src.width as usize;
    let sh = src.height as usize;
    let mut pixels = vec![0u8; new_w * sh];
    for y in 0..sh {
        for x in min_x..=max_x {
            let v = src.pixels[y * sw + x];
            if v != 0 {
                pixels[y * new_w + (x - min_x)] = clamp_pixel_for_format(format, v);
            }
        }
    }
    FntBitmapBlock {
        width: new_w as u32,
        height: src.height,
        y_offset: src.y_offset,
        pixels,
    }
}

fn adapt_glyph_to_target(
    view: FntGlyphView<'_>,
    src_format: FntFormat,
    dst_format: FntFormat,
    dst_display_h: u32,
) -> FntBitmapBlock {
    let sw = view.width as usize;
    let sh = view.height as usize;
    let map_val = |v: u8| -> u8 {
        if v == 0 {
            return 0;
        }
        match (src_format, dst_format) {
            (_, FntFormat::BitFontUnicode) => 1,
            (FntFormat::BitFontUnicode, FntFormat::WwFontV3 | FntFormat::WwFontV4) => 15,
            (FntFormat::WwFontV4, FntFormat::WwFontV3) => (v & 0x0F).max(1),
            (_, FntFormat::WwFontV3) => v & 0x0F,
            (_, FntFormat::WwFontV4) => v,
        }
    };

    if dst_format.is_unicode() {
        let tw = view.width.min(MAX_BITFONT_STRIDE * 8) as usize;
        let th = dst_display_h.max(1).min(MAX_BITFONT_HEIGHT) as usize;
        let mut pixels = vec![0u8; tw * th];
        let y_off = view.y_offset as usize;
        for y in 0..sh {
            let ty = y_off + y;
            if ty >= th {
                break;
            }
            for x in 0..sw.min(tw) {
                let v = view.pixels.get(y * sw + x).copied().unwrap_or(0);
                if v != 0 {
                    pixels[ty * tw + x] = 1;
                }
            }
        }
        return FntBitmapBlock {
            width: tw as u32,
            height: th as u32,
            y_offset: 0,
            pixels,
        };
    }

    let tw = view.width.min(255) as usize;
    let th = view.height.min(dst_display_h.max(view.height).min(255)) as usize;
    let mut pixels = vec![0u8; tw * th];
    for y in 0..th.min(sh) {
        for x in 0..tw.min(sw) {
            let v = view.pixels.get(y * sw + x).copied().unwrap_or(0);
            pixels[y * tw + x] = map_val(v);
        }
    }
    FntBitmapBlock {
        width: tw as u32,
        height: th as u32,
        y_offset: view.y_offset.min(255),
        pixels,
    }
}

impl FntDocument {
    /// Derives horizontal reference lines (cap height, x-height, baseline, descender bottom)
    /// directly from representative Latin glyphs already present in the font.
    pub fn compute_auto_guides(&self) -> FntAutoGuidesDto {
        let mut cap_tops = Vec::new();
        let mut baselines = Vec::new();
        for ch in ['H', 'M', 'E', 'T', 'I'] {
            if let Some(v) = self.glyph_view(ch as u32) {
                if let Some((top, bot)) = glyph_ink_vertical_bounds(v) {
                    cap_tops.push(top);
                    baselines.push(bot);
                }
            }
        }
        let mut x_tops = Vec::new();
        for ch in ['x', 'a', 'e', 'm', 'n'] {
            if let Some(v) = self.glyph_view(ch as u32) {
                if let Some((top, bot)) = glyph_ink_vertical_bounds(v) {
                    x_tops.push(top);
                    if baselines.is_empty() {
                        baselines.push(bot);
                    }
                }
            }
        }
        let mut desc_bots = Vec::new();
        for ch in ['p', 'g', 'q', 'y'] {
            if let Some(v) = self.glyph_view(ch as u32) {
                if let Some((_top, bot)) = glyph_ink_vertical_bounds(v) {
                    desc_bots.push(bot);
                }
            }
        }

        let median = |mut vals: Vec<u32>| -> Option<u32> {
            if vals.is_empty() {
                return None;
            }
            vals.sort_unstable();
            Some(vals[vals.len() / 2])
        };

        let cap_top = median(cap_tops);
        let x_top = median(x_tops);
        let baseline = median(baselines);
        let descender_bottom = median(desc_bots).filter(|&d| baseline.map_or(true, |b| d > b));

        FntAutoGuidesDto {
            cap_top,
            x_top,
            baseline,
            descender_bottom,
        }
    }

    /// Recomputes block usage counts, summary counters, Unicode block counts, and diagnostics
    /// after one or more in-memory glyph mutations.
    pub fn recompute_stats(&mut self) {
        self.block_usage_counts.clear();
        self.block_usage_counts.resize(self.blocks.len(), 0);
        let mut defined = 0usize;
        for &idx in &self.index_table {
            if idx != 0 {
                let bi = (idx - 1) as usize;
                if bi < self.block_usage_counts.len() {
                    self.block_usage_counts[bi] = self.block_usage_counts[bi].saturating_add(1);
                    defined += 1;
                }
            }
        }
        self.symbol_count = self.index_table.len();
        self.defined_glyph_count = defined;
        self.unique_glyph_count = self
            .block_usage_counts
            .iter()
            .filter(|&&c| c > 0)
            .count();
        self.shared_glyph_count = self
            .index_table
            .iter()
            .filter(|&&idx| {
                idx > 0
                    && self
                        .block_usage_counts
                        .get((idx - 1) as usize)
                        .copied()
                        .unwrap_or(0)
                        > 1
            })
            .count();

        let mut max_w = 0u32;
        let mut max_h = 0u32;
        let mut max_data_row = 0u32;
        let mut has_v4_high_index = false;
        for (bi, blk) in self.blocks.iter().enumerate() {
            if self.block_usage_counts[bi] == 0 {
                continue;
            }
            max_w = max_w.max(blk.width);
            if self.format.is_unicode() {
                max_h = max_h.max(blk.height);
                let bw = blk.width as usize;
                let bh = blk.height as usize;
                if bw > 0 && bh > 0 && blk.pixels.len() >= bw * bh {
                    for y in (0..bh).rev() {
                        if blk.pixels[y * bw..(y + 1) * bw].iter().any(|&p| p != 0) {
                            max_data_row = max_data_row.max((y + 1) as u32);
                            break;
                        }
                    }
                }
            } else {
                max_h = max_h.max(blk.y_offset.saturating_add(blk.height));
                if self.format == FntFormat::WwFontV4
                    && !has_v4_high_index
                    && blk.pixels.iter().any(|&v| v > 15)
                {
                    has_v4_high_index = true;
                }
            }
        }

        if max_w > 0 {
            self.font_width = max_w;
        }
        if self.format.is_unicode() {
            self.font_height = self.font_height.max(max_h).max(1);
            self.font_data_height = self
                .font_data_height
                .max(max_data_row)
                .min(self.font_height)
                .max(1);
            let needed_stride = self.font_width.div_ceil(8).max(1);
            self.stride = self.stride.max(needed_stride).min(MAX_BITFONT_STRIDE);
            self.unicode_blocks = build_unicode_blocks(&self.index_table, &self.block_usage_counts);
            self.diagnostics.clear();
        } else {
            self.font_height = self.font_height.max(max_h).max(1).min(255);
            self.font_data_height = self.font_height;
            self.diagnostics.clear();
            if has_v4_high_index {
                self.diagnostics.push(FntDiagnosticDto {
                    severity: "info".to_string(),
                    code: "FNT_V4_HIGH_INDEX".to_string(),
                    message: "Font uses 8-bit palette indices above 15.".to_string(),
                });
            }
        }
    }

    fn alloc_unique_block(&mut self, block: FntBitmapBlock) -> AmeResult<u16> {
        // Reuse any orphaned zero-usage slot before appending so block indices never overflow u16.
        if let Some(free_bi) = self.block_usage_counts.iter().position(|&c| c == 0) {
            self.blocks[free_bi] = Arc::new(block);
            self.block_usage_counts[free_bi] = 1;
            return Ok((free_bi + 1) as u16);
        }
        if self.blocks.len() >= 65_535 {
            return Err(AmeError::DecodeError(
                "Font reached the maximum capacity of 65,535 unique glyph blocks.".to_string(),
            ));
        }
        self.blocks.push(Arc::new(block));
        self.block_usage_counts.push(1);
        Ok(self.blocks.len() as u16)
    }

    fn ensure_code_slot(&mut self, code: u32) -> AmeResult<usize> {
        let max_allowed = if self.format.is_unicode() { 0xFFFF } else { 255 };
        if code > max_allowed {
            return Err(AmeError::DecodeError(format!(
                "Code point U+{code:04X} exceeds the valid range for {} (0..={max_allowed}).",
                self.format.format_label()
            )));
        }
        let idx = code as usize;
        if idx >= self.index_table.len() {
            self.index_table.resize(idx + 1, 0);
        }
        Ok(idx)
    }

    fn collect_codes_for_block(&self, block_1based: u16, affected: &mut BTreeSet<u32>) {
        if block_1based == 0 {
            return;
        }
        // Cap sibling collection slightly above the inline refresh limit so large shared
        // placeholder pools escalate cleanly to a full refresh without blowing up payloads.
        const MAX_COLLECTED: usize = 300;
        for (cp, &idx) in self.index_table.iter().enumerate() {
            if idx == block_1based {
                affected.insert(cp as u32);
                if affected.len() >= MAX_COLLECTED {
                    break;
                }
            }
        }
    }

    fn write_block_for_code(
        &mut self,
        code: u32,
        new_block: FntBitmapBlock,
        auto_unlink: bool,
        affected: &mut BTreeSet<u32>,
    ) -> AmeResult<()> {
        let slot = self.ensure_code_slot(code)?;
        let cur = self.index_table[slot];
        affected.insert(code);
        if cur == 0 {
            let new_1based = self.alloc_unique_block(new_block)?;
            self.index_table[slot] = new_1based;
            return Ok(());
        }
        let bi = (cur - 1) as usize;
        let usage = self.block_usage_counts.get(bi).copied().unwrap_or(1);
        if usage > 1 && auto_unlink {
            if usage == 2 {
                self.collect_codes_for_block(cur, affected);
            }
            self.block_usage_counts[bi] = usage.saturating_sub(1);
            let new_1based = self.alloc_unique_block(new_block)?;
            self.index_table[slot] = new_1based;
        } else {
            if usage > 1 {
                self.collect_codes_for_block(cur, affected);
            }
            self.blocks[bi] = Arc::new(new_block);
        }
        Ok(())
    }

    /// Evaluates coverage of `codes` against this font and an optional comparison font.
    pub fn check_coverage(
        &self,
        codes: &[u32],
        compare_doc: Option<&FntDocument>,
    ) -> FntCoverageReport {
        let max_code = self.index_table.len().saturating_sub(1) as u32;
        let mut unique = BTreeSet::new();
        for &cp in codes {
            if cp > 0x20 && cp != 0x7F && cp <= max_code {
                unique.insert(cp);
            }
        }

        // In Unicode fonts, blocks reused by many code points (e.g. missing-glyph box) are placeholders.
        let placeholder_threshold = if self.format.is_unicode() { 6 } else { u32::MAX };

        let mut present_count = 0usize;
        let mut missing = Vec::new();
        let mut placeholder = Vec::new();
        let mut available_in_compare = Vec::new();

        let compare_has_real = |cp: u32| -> bool {
            let Some(other) = compare_doc else {
                return false;
            };
            let Some(v) = other.glyph_view(cp) else {
                return false;
            };
            if v.width == 0 || v.height == 0 {
                return false;
            }
            if other.format.is_unicode() && v.shared_count >= 6 {
                return false;
            }
            true
        };

        for cp in &unique {
            match self.glyph_view(*cp) {
                None => {
                    missing.push(*cp);
                    if compare_has_real(*cp) {
                        available_in_compare.push(*cp);
                    }
                }
                Some(v) if v.width == 0 && v.height == 0 => {
                    missing.push(*cp);
                    if compare_has_real(*cp) {
                        available_in_compare.push(*cp);
                    }
                }
                Some(v) if v.shared_count >= placeholder_threshold => {
                    placeholder.push(*cp);
                    if compare_has_real(*cp) {
                        available_in_compare.push(*cp);
                    }
                }
                Some(_) => {
                    present_count += 1;
                }
            }
        }

        FntCoverageReport {
            total_unique: unique.len(),
            present_count,
            missing,
            placeholder,
            available_in_compare,
        }
    }

    /// Applies one atomic `FntEditOp` to the document and returns sorted unique affected code points.
    pub fn apply_edit_op(
        &mut self,
        op: &FntEditOp,
        original_doc: &FntDocument,
        compare_doc: Option<&FntDocument>,
    ) -> AmeResult<Vec<u32>> {
        let mut affected = BTreeSet::new();
        let display_h = self.font_height.max(self.font_data_height).max(1);

        match op {
            FntEditOp::SetGlyphPixels {
                code,
                width,
                height,
                y_offset,
                pixels_b64,
                auto_unlink,
            } => {
                let max_w = if self.format.is_unicode() {
                    MAX_BITFONT_STRIDE * 8
                } else {
                    255
                };
                if *width > max_w || *height > MAX_BITFONT_HEIGHT {
                    return Err(AmeError::DecodeError(format!(
                        "Glyph dimensions ({width}x{height}) exceed format bounds."
                    )));
                }
                let expected = (*width as usize).saturating_mul(*height as usize);
                let mut px = decode_base64_bounded(pixels_b64, expected.max(65_536))?;
                if px.len() != expected {
                    return Err(AmeError::DecodeError(format!(
                        "Pixel buffer length ({}) does not match {}x{} ({expected}).",
                        px.len(),
                        width,
                        height
                    )));
                }
                for v in &mut px {
                    *v = clamp_pixel_for_format(self.format, *v);
                }
                let final_block = if self.format.is_unicode() {
                    let raw = FntBitmapBlock {
                        width: *width,
                        height: *height,
                        y_offset: 0,
                        pixels: px,
                    };
                    if *height == display_h {
                        raw
                    } else {
                        resize_block_pixels(&raw, *width, display_h, 0, self.format)
                    }
                } else {
                    FntBitmapBlock {
                        width: *width,
                        height: (*height).min(255),
                        y_offset: (*y_offset).min(255),
                        pixels: px,
                    }
                };
                self.write_block_for_code(*code, final_block, *auto_unlink, &mut affected)?;
            }

            FntEditOp::SetGlyphMetrics {
                code,
                width,
                height,
                y_offset,
                auto_unlink,
            } => {
                let max_w = if self.format.is_unicode() {
                    MAX_BITFONT_STRIDE * 8
                } else {
                    255
                };
                let nw = (*width).min(max_w);
                let (nh, ny) = if self.format.is_unicode() {
                    (display_h, 0u32)
                } else {
                    ((*height).min(255), (*y_offset).min(255))
                };
                let base = match self.glyph_view(*code) {
                    Some(v) => FntBitmapBlock {
                        width: v.width,
                        height: v.height,
                        y_offset: v.y_offset,
                        pixels: v.pixels.to_vec(),
                    },
                    None => FntBitmapBlock {
                        width: 0,
                        height: 0,
                        y_offset: 0,
                        pixels: Vec::new(),
                    },
                };
                let resized = resize_block_pixels(&base, nw, nh, ny, self.format);
                self.write_block_for_code(*code, resized, *auto_unlink, &mut affected)?;
            }

            FntEditOp::ShiftGlyph {
                code,
                dx,
                dy,
                expand,
                auto_unlink,
            } => {
                if let Some(v) = self.glyph_view(*code) {
                    let src = FntBitmapBlock {
                        width: v.width,
                        height: v.height,
                        y_offset: v.y_offset,
                        pixels: v.pixels.to_vec(),
                    };
                    let shifted =
                        shift_block_pixels(&src, *dx, *dy, *expand, self.format, display_h);
                    self.write_block_for_code(*code, shifted, *auto_unlink, &mut affected)?;
                }
            }

            FntEditOp::AutoFitWidth {
                codes,
                padding,
                auto_unlink,
            } => {
                for &code in codes {
                    if code == 0x20 {
                        continue;
                    }
                    if let Some(v) = self.glyph_view(code) {
                        let src = FntBitmapBlock {
                            width: v.width,
                            height: v.height,
                            y_offset: v.y_offset,
                            pixels: v.pixels.to_vec(),
                        };
                        let fitted = auto_fit_block_width(&src, *padding, self.format);
                        self.write_block_for_code(code, fitted, *auto_unlink, &mut affected)?;
                    }
                }
            }

            FntEditOp::CloneGlyph {
                target_code,
                source_code,
                auto_unlink,
            } => {
                let src = self.glyph_view(*source_code).ok_or_else(|| {
                    AmeError::NotFound(format!(
                        "Source glyph U+{source_code:04X} does not exist in this font."
                    ))
                })?;
                let cloned = FntBitmapBlock {
                    width: src.width,
                    height: src.height,
                    y_offset: src.y_offset,
                    pixels: src.pixels.to_vec(),
                };
                self.write_block_for_code(*target_code, cloned, *auto_unlink, &mut affected)?;
            }

            FntEditOp::UnlinkShared { code } => {
                let slot = self.ensure_code_slot(*code)?;
                let cur = self.index_table[slot];
                if cur != 0 {
                    let bi = (cur - 1) as usize;
                    let usage = self.block_usage_counts.get(bi).copied().unwrap_or(0);
                    if usage > 1 {
                        if usage == 2 {
                            self.collect_codes_for_block(cur, &mut affected);
                        }
                        let cloned = (*self.blocks[bi]).clone();
                        self.block_usage_counts[bi] = usage.saturating_sub(1);
                        let new_1based = self.alloc_unique_block(cloned)?;
                        self.index_table[slot] = new_1based;
                        affected.insert(*code);
                    }
                }
            }

            FntEditOp::RestoreGlyphOriginal { code } => {
                let slot = self.ensure_code_slot(*code)?;
                if let Some(orig) = original_doc.glyph_view(*code) {
                    let restored = FntBitmapBlock {
                        width: orig.width,
                        height: orig.height,
                        y_offset: orig.y_offset,
                        pixels: orig.pixels.to_vec(),
                    };
                    self.write_block_for_code(*code, restored, true, &mut affected)?;
                } else {
                    self.index_table[slot] = 0;
                    affected.insert(*code);
                }
            }

            FntEditOp::AddGlyphs {
                codes,
                prefill_base,
                default_width,
                overwrite_existing,
            } => {
                let def_w = default_width
                    .unwrap_or_else(|| self.font_width.clamp(4, 16))
                    .clamp(1, if self.format.is_unicode() { MAX_BITFONT_STRIDE * 8 } else { 255 });
                let def_h = if self.format.is_unicode() {
                    display_h
                } else {
                    self.font_height.clamp(4, 255)
                };

                for &code in codes {
                    let slot = self.ensure_code_slot(code)?;
                    let cur = self.index_table[slot];
                    let is_placeholder = cur != 0
                        && self.format.is_unicode()
                        && self
                            .block_usage_counts
                            .get((cur - 1) as usize)
                            .copied()
                            .unwrap_or(0)
                            >= 6;
                    if cur != 0 && !*overwrite_existing && !is_placeholder {
                        continue;
                    }

                    let mut created: Option<FntBitmapBlock> = None;
                    if *prefill_base {
                        if let Some(base_cp) = latin_base_char(code) {
                            if let Some(base_v) = self.glyph_view(base_cp) {
                                created = Some(FntBitmapBlock {
                                    width: base_v.width,
                                    height: base_v.height,
                                    y_offset: base_v.y_offset,
                                    pixels: base_v.pixels.to_vec(),
                                });
                            }
                        }
                    }
                    let blk = created.unwrap_or_else(|| FntBitmapBlock {
                        width: def_w,
                        height: def_h,
                        y_offset: 0,
                        pixels: vec![0u8; (def_w as usize) * (def_h as usize)],
                    });
                    self.write_block_for_code(code, blk, true, &mut affected)?;
                }
            }

            FntEditOp::DeleteGlyphs { codes } => {
                for &code in codes {
                    if (code as usize) < self.index_table.len() && self.index_table[code as usize] != 0 {
                        self.index_table[code as usize] = 0;
                        affected.insert(code);
                    }
                }
            }

            FntEditOp::BatchOp {
                codes,
                batch,
                auto_unlink,
            } => {
                match batch {
                    FntBatchAction::EqualizeDigits => {
                        let digit_codes: Vec<u32> = (b'0'..=b'9').map(u32::from).collect();
                        let mut max_ink_w = 0usize;
                        for &dc in &digit_codes {
                            if let Some(v) = self.glyph_view(dc) {
                                let tmp = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: v.pixels.to_vec(),
                                };
                                if let Some((lo, hi)) = glyph_ink_horizontal_bounds(&tmp) {
                                    max_ink_w = max_ink_w.max(hi - lo + 1);
                                } else {
                                    max_ink_w = max_ink_w.max(v.width as usize);
                                }
                            }
                        }
                        if max_ink_w > 0 {
                            let target_w = (max_ink_w as u32 + 1).min(255);
                            for &dc in &digit_codes {
                                if let Some(v) = self.glyph_view(dc) {
                                    let src = FntBitmapBlock {
                                        width: v.width,
                                        height: v.height,
                                        y_offset: v.y_offset,
                                        pixels: v.pixels.to_vec(),
                                    };
                                    let centered =
                                        center_block_horizontally(&src, target_w, self.format);
                                    self.write_block_for_code(dc, centered, *auto_unlink, &mut affected)?;
                                }
                            }
                        }
                    }
                    FntBatchAction::SetFixedWidth { width, center } => {
                        let max_w = if self.format.is_unicode() {
                            MAX_BITFONT_STRIDE * 8
                        } else {
                            255
                        };
                        let tw = (*width).clamp(1, max_w);
                        for &code in codes {
                            if let Some(v) = self.glyph_view(code) {
                                let src = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: v.pixels.to_vec(),
                                };
                                let updated = if *center {
                                    center_block_horizontally(&src, tw, self.format)
                                } else {
                                    resize_block_pixels(&src, tw, src.height, src.y_offset, self.format)
                                };
                                self.write_block_for_code(code, updated, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                    FntBatchAction::CenterHorizontal => {
                        for &code in codes {
                            if let Some(v) = self.glyph_view(code) {
                                let src = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: v.pixels.to_vec(),
                                };
                                let centered =
                                    center_block_horizontally(&src, src.width, self.format);
                                self.write_block_for_code(code, centered, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                    FntBatchAction::Shift { dx, dy, expand } => {
                        for &code in codes {
                            if let Some(v) = self.glyph_view(code) {
                                let src = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: v.pixels.to_vec(),
                                };
                                let shifted = shift_block_pixels(
                                    &src,
                                    *dx,
                                    *dy,
                                    *expand,
                                    self.format,
                                    display_h,
                                );
                                self.write_block_for_code(code, shifted, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                    FntBatchAction::AutoFitWidth { padding } => {
                        for &code in codes {
                            if code == 0x20 {
                                continue;
                            }
                            if let Some(v) = self.glyph_view(code) {
                                let src = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: v.pixels.to_vec(),
                                };
                                let fitted = auto_fit_block_width(&src, *padding, self.format);
                                self.write_block_for_code(code, fitted, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                    FntBatchAction::ReplaceColor {
                        from_index,
                        to_index,
                    } => {
                        let dst_val = clamp_pixel_for_format(self.format, *to_index);
                        for &code in codes {
                            if let Some(v) = self.glyph_view(code) {
                                if !v.pixels.contains(from_index) {
                                    continue;
                                }
                                let mut px = v.pixels.to_vec();
                                for p in &mut px {
                                    if *p == *from_index {
                                        *p = dst_val;
                                    }
                                }
                                let updated = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: px,
                                };
                                self.write_block_for_code(code, updated, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                    FntBatchAction::ClearPixels => {
                        for &code in codes {
                            if let Some(v) = self.glyph_view(code) {
                                let cleared = FntBitmapBlock {
                                    width: v.width,
                                    height: v.height,
                                    y_offset: v.y_offset,
                                    pixels: vec![0u8; v.pixels.len()],
                                };
                                self.write_block_for_code(code, cleared, *auto_unlink, &mut affected)?;
                            }
                        }
                    }
                }
            }

            FntEditOp::ApplyDiffFromSession {
                source_session_id: _,
                codes,
                allow_delete,
            } => {
                let src_doc = compare_doc.ok_or_else(|| {
                    AmeError::NotFound("Comparison font session not found or closed.".to_string())
                })?;
                for &code in codes {
                    if let Some(src_v) = src_doc.glyph_view(code) {
                        let adapted =
                            adapt_glyph_to_target(src_v, src_doc.format, self.format, display_h);
                        self.write_block_for_code(code, adapted, true, &mut affected)?;
                    } else if *allow_delete
                        && (code as usize) < self.index_table.len()
                        && self.index_table[code as usize] != 0
                    {
                        self.index_table[code as usize] = 0;
                        affected.insert(code);
                    }
                }
            }

            FntEditOp::ImportRasterizedGlyphs {
                glyphs,
                overwrite_existing,
            } => {
                const MAX_IMPORT_GLYPHS: usize = 4096;
                if glyphs.len() > MAX_IMPORT_GLYPHS {
                    return Err(AmeError::DecodeError(format!(
                        "Import batch of {} glyphs exceeds the {MAX_IMPORT_GLYPHS}-glyph limit.",
                        glyphs.len()
                    )));
                }
                let max_w = if self.format.is_unicode() {
                    MAX_BITFONT_STRIDE * 8
                } else {
                    255
                };
                let max_h = if self.format.is_unicode() {
                    MAX_BITFONT_HEIGHT
                } else {
                    255
                };

                for item in glyphs {
                    if item.width > max_w || item.height > max_h {
                        return Err(AmeError::DecodeError(format!(
                            "Imported glyph U+{:04X} dimensions ({}x{}) exceed format bounds.",
                            item.code, item.width, item.height
                        )));
                    }
                    let slot = self.ensure_code_slot(item.code)?;
                    let cur = self.index_table[slot];
                    let is_placeholder = cur != 0
                        && self.format.is_unicode()
                        && self
                            .block_usage_counts
                            .get((cur - 1) as usize)
                            .copied()
                            .unwrap_or(0)
                            >= 6;
                    if cur != 0 && !*overwrite_existing && !is_placeholder {
                        continue;
                    }

                    let expected = (item.width as usize).saturating_mul(item.height as usize);
                    let mut px = decode_base64_bounded(&item.pixels_b64, expected.max(65_536))?;
                    if px.len() != expected {
                        return Err(AmeError::DecodeError(format!(
                            "Imported glyph U+{:04X} pixel length ({}) does not match {}x{} ({expected}).",
                            item.code,
                            px.len(),
                            item.width,
                            item.height
                        )));
                    }
                    for v in &mut px {
                        *v = clamp_pixel_for_format(self.format, *v);
                    }

                    let blk = if self.format.is_unicode() {
                        let target_h = display_h.max(item.height).min(MAX_BITFONT_HEIGHT);
                        let raw = FntBitmapBlock {
                            width: item.width,
                            height: item.height,
                            y_offset: 0,
                            pixels: px,
                        };
                        if item.height == target_h {
                            raw
                        } else {
                            resize_block_pixels(&raw, item.width, target_h, 0, self.format)
                        }
                    } else {
                        FntBitmapBlock {
                            width: item.width.min(255),
                            height: item.height.min(255),
                            y_offset: item.y_offset.min(255),
                            pixels: px,
                        }
                    };
                    self.write_block_for_code(item.code, blk, true, &mut affected)?;
                }
            }
        }

        self.recompute_stats();
        Ok(affected.into_iter().collect())
    }
}

const CP437_HIGH: [u16; 128] = [
    0x00C7, 0x00FC, 0x00E9, 0x00E2, 0x00E4, 0x00E0, 0x00E5, 0x00E7,
    0x00EA, 0x00EB, 0x00E8, 0x00EF, 0x00EE, 0x00EC, 0x00C4, 0x00C5,
    0x00C9, 0x00E6, 0x00C6, 0x00F4, 0x00F6, 0x00F2, 0x00FB, 0x00F9,
    0x00FF, 0x00D6, 0x00DC, 0x00A2, 0x00A3, 0x00A5, 0x20A7, 0x0192,
    0x00E1, 0x00ED, 0x00F3, 0x00FA, 0x00F1, 0x00D1, 0x00AA, 0x00BA,
    0x00BF, 0x2310, 0x00AC, 0x00BD, 0x00BC, 0x00A1, 0x00AB, 0x00BB,
    0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556,
    0x2555, 0x2563, 0x2551, 0x2557, 0x255D, 0x255C, 0x255B, 0x2510,
    0x2514, 0x2534, 0x252C, 0x251C, 0x2500, 0x253C, 0x255E, 0x255F,
    0x255A, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256C, 0x2567,
    0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256B,
    0x256A, 0x2518, 0x250C, 0x2588, 0x2584, 0x258C, 0x2590, 0x2580,
    0x03B1, 0x00DF, 0x0393, 0x03C0, 0x03A3, 0x03C3, 0x00B5, 0x03C4,
    0x03A6, 0x0398, 0x03A9, 0x03B4, 0x221E, 0x03C6, 0x03B5, 0x2229,
    0x2261, 0x00B1, 0x2265, 0x2264, 0x2320, 0x2321, 0x00F7, 0x2248,
    0x00B0, 0x2219, 0x00B7, 0x221A, 0x207F, 0x00B2, 0x25A0, 0x00A0,
];

const WIN1252_HIGH: [u16; 128] = [
    0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
    0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
    0x00A0, 0x00A1, 0x00A2, 0x00A3, 0x00A4, 0x00A5, 0x00A6, 0x00A7,
    0x00A8, 0x00A9, 0x00AA, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x00AF,
    0x00B0, 0x00B1, 0x00B2, 0x00B3, 0x00B4, 0x00B5, 0x00B6, 0x00B7,
    0x00B8, 0x00B9, 0x00BA, 0x00BB, 0x00BC, 0x00BD, 0x00BE, 0x00BF,
    0x00C0, 0x00C1, 0x00C2, 0x00C3, 0x00C4, 0x00C5, 0x00C6, 0x00C7,
    0x00C8, 0x00C9, 0x00CA, 0x00CB, 0x00CC, 0x00CD, 0x00CE, 0x00CF,
    0x00D0, 0x00D1, 0x00D2, 0x00D3, 0x00D4, 0x00D5, 0x00D6, 0x00D7,
    0x00D8, 0x00D9, 0x00DA, 0x00DB, 0x00DC, 0x00DD, 0x00DE, 0x00DF,
    0x00E0, 0x00E1, 0x00E2, 0x00E3, 0x00E4, 0x00E5, 0x00E6, 0x00E7,
    0x00E8, 0x00E9, 0x00EA, 0x00EB, 0x00EC, 0x00ED, 0x00EE, 0x00EF,
    0x00F0, 0x00F1, 0x00F2, 0x00F3, 0x00F4, 0x00F5, 0x00F6, 0x00F7,
    0x00F8, 0x00F9, 0x00FA, 0x00FB, 0x00FC, 0x00FD, 0x00FE, 0x00FF,
];

const WIN1251_HIGH: [u16; 128] = [
    0x0402, 0x0403, 0x201A, 0x0453, 0x201E, 0x2026, 0x2020, 0x2021,
    0x20AC, 0x2030, 0x0409, 0x2039, 0x040A, 0x040C, 0x040B, 0x040F,
    0x0452, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x0098, 0x2122, 0x0459, 0x203A, 0x045A, 0x045C, 0x045B, 0x045F,
    0x00A0, 0x040E, 0x045E, 0x0408, 0x00A4, 0x0490, 0x00A6, 0x00A7,
    0x0401, 0x00A9, 0x0404, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x0407,
    0x00B0, 0x00B1, 0x0406, 0x0456, 0x0491, 0x00B5, 0x00B6, 0x00B7,
    0x0451, 0x2116, 0x0454, 0x00BB, 0x0458, 0x0405, 0x0455, 0x0457,
    0x0410, 0x0411, 0x0412, 0x0413, 0x0414, 0x0415, 0x0416, 0x0417,
    0x0418, 0x0419, 0x041A, 0x041B, 0x041C, 0x041D, 0x041E, 0x041F,
    0x0420, 0x0421, 0x0422, 0x0423, 0x0424, 0x0425, 0x0426, 0x0427,
    0x0428, 0x0429, 0x042A, 0x042B, 0x042C, 0x042D, 0x042E, 0x042F,
    0x0430, 0x0431, 0x0432, 0x0433, 0x0434, 0x0435, 0x0436, 0x0437,
    0x0438, 0x0439, 0x043A, 0x043B, 0x043C, 0x043D, 0x043E, 0x043F,
    0x0440, 0x0441, 0x0442, 0x0443, 0x0444, 0x0445, 0x0446, 0x0447,
    0x0448, 0x0449, 0x044A, 0x044B, 0x044C, 0x044D, 0x044E, 0x044F,
];

const WIN1250_HIGH: [u16; 128] = [
    0x20AC, 0x0081, 0x201A, 0x0083, 0x201E, 0x2026, 0x2020, 0x2021,
    0x0088, 0x2030, 0x0160, 0x2039, 0x015A, 0x0164, 0x017D, 0x0179,
    0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
    0x0098, 0x2122, 0x0161, 0x203A, 0x015B, 0x0165, 0x017E, 0x017A,
    0x00A0, 0x02C7, 0x02D8, 0x0141, 0x00A4, 0x0104, 0x00A6, 0x00A7,
    0x00A8, 0x00A9, 0x015E, 0x00AB, 0x00AC, 0x00AD, 0x00AE, 0x017B,
    0x00B0, 0x00B1, 0x02DB, 0x0142, 0x00B4, 0x00B5, 0x00B6, 0x00B7,
    0x00B8, 0x0105, 0x015F, 0x00BB, 0x013D, 0x02DD, 0x013E, 0x017C,
    0x0154, 0x00C1, 0x00C2, 0x0102, 0x00C4, 0x0139, 0x0106, 0x00C7,
    0x010C, 0x00C9, 0x0118, 0x00CB, 0x011A, 0x00CD, 0x00CE, 0x010E,
    0x0110, 0x0143, 0x0147, 0x00D3, 0x00D4, 0x0150, 0x00D6, 0x00D7,
    0x0158, 0x016E, 0x00DA, 0x0170, 0x00DC, 0x00DD, 0x0162, 0x00DF,
    0x0155, 0x00E1, 0x00E2, 0x0103, 0x00E4, 0x013A, 0x0107, 0x00E7,
    0x010D, 0x00E9, 0x0119, 0x00EB, 0x011B, 0x00ED, 0x00EE, 0x010F,
    0x0111, 0x0144, 0x0148, 0x00F3, 0x00F4, 0x0151, 0x00F6, 0x00F7,
    0x0159, 0x016F, 0x00FA, 0x0171, 0x00FC, 0x00FD, 0x0163, 0x02D9,
];

fn high_codepage_table(encoding: &str) -> &'static [u16; 128] {
    match encoding.trim().to_ascii_lowercase().as_str() {
        "cp437" | "dos" => &CP437_HIGH,
        "win1251" | "cp1251" | "windows-1251" => &WIN1251_HIGH,
        "win1250" | "cp1250" | "windows-1250" => &WIN1250_HIGH,
        _ => &WIN1252_HIGH,
    }
}

/// Maps an 8-bit ANSI/DOS glyph code (`0..=255`) to its Unicode BMP code point under `encoding`.
pub fn ansi_byte_to_unicode(encoding: &str, byte: u8) -> u32 {
    if byte < 0x80 {
        u32::from(byte)
    } else {
        u32::from(high_codepage_table(encoding)[(byte - 0x80) as usize])
    }
}

/// Maps a Unicode BMP code point back into an 8-bit ANSI/DOS glyph slot under `encoding`.
pub fn unicode_to_ansi_byte(encoding: &str, cp: u32) -> Option<u8> {
    if cp < 0x80 {
        return Some(cp as u8);
    }
    let table = high_codepage_table(encoding);
    for (i, &mapped) in table.iter().enumerate() {
        if u32::from(mapped) == cp {
            return Some((0x80 + i) as u8);
        }
    }
    None
}

/// Creates a clean blank `FntDocument` with the requested format and cell metrics.
pub fn create_blank_fnt_document(
    format: FntFormat,
    font_width: u32,
    font_height: u32,
    include_ascii_slots: bool,
) -> AmeResult<FntDocument> {
    let max_w = if format.is_unicode() { 64 } else { 128 };
    let max_h = if format.is_unicode() { 64 } else { 128 };
    if font_width == 0 || font_width > max_w || font_height == 0 || font_height > max_h {
        return Err(AmeError::DecodeError(format!(
            "Blank font cell size ({font_width}x{font_height}) must be within 1..={max_w} x 1..={max_h}."
        )));
    }

    let space_w = (font_width / 2).clamp(2, font_width);
    let (index_table, blocks, block_usage_counts, stride, ideograph_width) = match format {
        FntFormat::BitFontUnicode => {
            let mut idx_tbl = vec![0u16; BITFONT_INDEX_ENTRIES];
            let space_blk = FntBitmapBlock {
                width: space_w,
                height: font_height,
                y_offset: 0,
                pixels: vec![0u8; (space_w as usize) * (font_height as usize)],
            };
            let cell_blk = FntBitmapBlock {
                width: font_width,
                height: font_height,
                y_offset: 0,
                pixels: vec![0u8; (font_width as usize) * (font_height as usize)],
            };
            let mut blocks = vec![Arc::new(space_blk)];
            let mut usage_vec = vec![1u32];
            idx_tbl[0x20] = 1;
            if include_ascii_slots {
                blocks.push(Arc::new(cell_blk));
                let mut cell_usage = 0u32;
                for cp in 0x21usize..=0x7Eusize {
                    idx_tbl[cp] = 2;
                    cell_usage += 1;
                }
                usage_vec.push(cell_usage);
            } else {
                blocks[0] = Arc::new(cell_blk);
            }
            let st = font_width.div_ceil(8).clamp(1, MAX_BITFONT_STRIDE);
            (idx_tbl, blocks, usage_vec, st, font_width)
        }
        FntFormat::WwFontV3 | FntFormat::WwFontV4 => {
            let mut idx_tbl = vec![0u16; 256];
            let space_blk = FntBitmapBlock {
                width: space_w,
                height: 0,
                y_offset: 0,
                pixels: Vec::new(),
            };
            let blocks = vec![Arc::new(space_blk)];
            let mut usage = 0u32;
            if include_ascii_slots {
                for cp in 0x20usize..=0x7Eusize {
                    idx_tbl[cp] = 1;
                    usage += 1;
                }
            } else {
                idx_tbl[0x20] = 1;
                usage = 1;
            }
            (idx_tbl, blocks, vec![usage], 0, 0)
        }
    };

    let mut doc = FntDocument {
        format,
        file_size: 0,
        font_width,
        font_height,
        font_data_height: font_height,
        stride,
        ideograph_width,
        symbol_count: index_table.len(),
        defined_glyph_count: 0,
        unique_glyph_count: 0,
        shared_glyph_count: 0,
        index_table,
        blocks,
        block_usage_counts,
        diagnostics: Vec::new(),
        unicode_blocks: Vec::new(),
    };
    doc.recompute_stats();
    doc.font_width = doc.font_width.max(font_width);
    doc.font_height = doc.font_height.max(font_height);
    if format.is_unicode() {
        doc.font_data_height = doc.font_data_height.max(font_height);
        doc.stride = doc.stride.max(font_width.div_ceil(8)).min(MAX_BITFONT_STRIDE);
    }
    Ok(doc)
}

/// Converts an existing `FntDocument` to `target_format`, mapping ANSI/Unicode code points
/// through `encoding` and remapping/clamping pixel depth as needed.
pub fn convert_fnt_document(
    doc: &FntDocument,
    target_format: FntFormat,
    encoding: &str,
    fg_index: u8,
    scale_4bit: bool,
) -> AmeResult<(FntDocument, FntConvertStats)> {
    let target_h = doc.font_height.max(doc.font_data_height).clamp(1, 255);
    let target_w = doc.font_width.clamp(1, 255);
    let fg_val = match target_format {
        FntFormat::BitFontUnicode => 1u8,
        FntFormat::WwFontV3 => fg_index.clamp(1, 15),
        FntFormat::WwFontV4 => fg_index.max(1),
    };

    let mut out = FntDocument {
        format: target_format,
        file_size: 0,
        font_width: target_w,
        font_height: target_h,
        font_data_height: target_h,
        stride: if target_format.is_unicode() {
            target_w.div_ceil(8).clamp(1, MAX_BITFONT_STRIDE)
        } else {
            0
        },
        ideograph_width: if target_format.is_unicode() {
            doc.ideograph_width.max(target_w)
        } else {
            0
        },
        symbol_count: if target_format.is_unicode() {
            BITFONT_INDEX_ENTRIES
        } else {
            256
        },
        defined_glyph_count: 0,
        unique_glyph_count: 0,
        shared_glyph_count: 0,
        index_table: vec![
            0u16;
            if target_format.is_unicode() {
                BITFONT_INDEX_ENTRIES
            } else {
                256
            }
        ],
        blocks: Vec::new(),
        block_usage_counts: Vec::new(),
        diagnostics: Vec::new(),
        unicode_blocks: Vec::new(),
    };

    let mut converted_glyphs = 0usize;
    let mut omitted_glyphs = 0usize;
    let mut clamped_pixels = 0usize;
    let mut dummy_affected = BTreeSet::new();

    for (src_cp, &idx) in doc.index_table.iter().enumerate() {
        if idx == 0 {
            continue;
        }
        let Some(src_v) = doc.glyph_view(src_cp as u32) else {
            continue;
        };

        let dst_cp: u32 = match (doc.format.is_unicode(), target_format.is_unicode()) {
            (true, true) | (false, false) => src_cp as u32,
            (false, true) => ansi_byte_to_unicode(encoding, src_cp as u8),
            (true, false) => {
                if let Some(b) = unicode_to_ansi_byte(encoding, src_cp as u32) {
                    u32::from(b)
                } else {
                    omitted_glyphs += 1;
                    continue;
                }
            }
        };

        let new_block = match (doc.format, target_format) {
            (FntFormat::WwFontV3, FntFormat::WwFontV4) => {
                let mut px = Vec::with_capacity(src_v.pixels.len());
                for &p in src_v.pixels {
                    let nib = p & 0x0F;
                    px.push(if scale_4bit { nib.saturating_mul(17) } else { nib });
                }
                FntBitmapBlock {
                    width: src_v.width.min(255),
                    height: src_v.height.min(255),
                    y_offset: src_v.y_offset.min(255),
                    pixels: px,
                }
            }
            (FntFormat::WwFontV4, FntFormat::WwFontV3) => {
                let mut px = Vec::with_capacity(src_v.pixels.len());
                for &p in src_v.pixels {
                    if p == 0 {
                        px.push(0);
                    } else if scale_4bit {
                        let q = (((p as u16) * 15 + 127) / 255).clamp(1, 15) as u8;
                        px.push(q);
                    } else {
                        if p > 15 {
                            clamped_pixels += 1;
                        }
                        px.push(p.min(15));
                    }
                }
                FntBitmapBlock {
                    width: src_v.width.min(255),
                    height: src_v.height.min(255),
                    y_offset: src_v.y_offset.min(255),
                    pixels: px,
                }
            }
            (FntFormat::WwFontV3 | FntFormat::WwFontV4, FntFormat::BitFontUnicode) => {
                let w = src_v.width.min(MAX_BITFONT_STRIDE * 8) as usize;
                let h = target_h as usize;
                let mut px = vec![0u8; w * h];
                let sw = src_v.width as usize;
                let sh = src_v.height as usize;
                let y0 = src_v.y_offset as usize;
                if w > 0 && sw > 0 && sh > 0 {
                    for y in 0..sh {
                        let ty = y0 + y;
                        if ty >= h {
                            break;
                        }
                        for x in 0..w.min(sw) {
                            if let Some(&v) = src_v.pixels.get(y * sw + x) {
                                if v != 0 {
                                    px[ty * w + x] = 1;
                                }
                            }
                        }
                    }
                }
                FntBitmapBlock {
                    width: w as u32,
                    height: target_h,
                    y_offset: 0,
                    pixels: px,
                }
            }
            (FntFormat::BitFontUnicode, FntFormat::WwFontV3 | FntFormat::WwFontV4) => {
                let w = src_v.width.min(255) as usize;
                let h = src_v.height.min(255) as usize;
                let sw = src_v.width as usize;
                let mut first_row: Option<usize> = None;
                let mut last_row: usize = 0;
                if w > 0 && h > 0 && sw > 0 {
                    for y in 0..h {
                        let base = y * sw;
                        if base + w <= src_v.pixels.len()
                            && src_v.pixels[base..base + w].iter().any(|&p| p != 0)
                        {
                            if first_row.is_none() {
                                first_row = Some(y);
                            }
                            last_row = y;
                        }
                    }
                }
                if let Some(top) = first_row {
                    let trim_h = last_row - top + 1;
                    let mut px = vec![0u8; w * trim_h];
                    for y in 0..trim_h {
                        for x in 0..w {
                            if src_v.pixels[(top + y) * sw + x] != 0 {
                                px[y * w + x] = fg_val;
                            }
                        }
                    }
                    FntBitmapBlock {
                        width: w as u32,
                        height: trim_h as u32,
                        y_offset: top as u32,
                        pixels: px,
                    }
                } else {
                    FntBitmapBlock {
                        width: w as u32,
                        height: 0,
                        y_offset: 0,
                        pixels: Vec::new(),
                    }
                }
            }
            _ => FntBitmapBlock {
                width: src_v.width,
                height: src_v.height,
                y_offset: src_v.y_offset,
                pixels: src_v.pixels.to_vec(),
            },
        };

        out.write_block_for_code(dst_cp, new_block, true, &mut dummy_affected)?;
        converted_glyphs += 1;
    }

    out.recompute_stats();
    out.font_width = out.font_width.max(target_w);
    out.font_height = out.font_height.max(target_h);
    if target_format.is_unicode() {
        out.font_data_height = out.font_data_height.max(target_h);
    }

    Ok((
        out,
        FntConvertStats {
            converted_glyphs,
            omitted_glyphs,
            clamped_pixels,
        },
    ))
}

/// Serializes an in-memory `FntDocument` back into its native Command & Conquer binary container
/// (`WWFont v3`, `WWFont v4`, or `BitFont Unicode fonT`) with O(N) hash-table deduplication.
pub fn serialize_fnt(doc: &FntDocument) -> AmeResult<Vec<u8>> {
    match doc.format {
        FntFormat::BitFontUnicode => serialize_bitfont_unicode(doc),
        FntFormat::WwFontV3 | FntFormat::WwFontV4 => serialize_wwfont_v3_v4(doc),
    }
}

fn serialize_bitfont_unicode(doc: &FntDocument) -> AmeResult<Vec<u8>> {
    let mut max_w = 0u32;
    let mut active_data_h = 0u32;
    let mut max_h = doc.font_height.max(doc.font_data_height).max(1);

    for &idx in &doc.index_table {
        if idx == 0 {
            continue;
        }
        let Some(blk) = doc.blocks.get((idx - 1) as usize) else {
            continue;
        };
        max_w = max_w.max(blk.width);
        max_h = max_h.max(blk.height);
        let bw = blk.width as usize;
        let bh = blk.height as usize;
        if bw > 0 && bh > 0 && blk.pixels.len() >= bw * bh {
            for y in (0..bh).rev() {
                if blk.pixels[y * bw..(y + 1) * bw].iter().any(|&p| p != 0) {
                    active_data_h = active_data_h.max((y + 1) as u32);
                    break;
                }
            }
        }
    }

    let font_height = max_h.clamp(1, MAX_BITFONT_HEIGHT);
    let font_data_height = doc
        .font_data_height
        .max(active_data_h)
        .min(font_height)
        .max(1);
    let stride = doc.stride.max(max_w.div_ceil(8)).max(1);
    if stride > MAX_BITFONT_STRIDE {
        return Err(AmeError::DecodeError(format!(
            "BitFont Unicode stride ({stride} bytes) exceeds safety limit ({MAX_BITFONT_STRIDE} bytes)."
        )));
    }
    let symbol_data_size = 1u32
        .checked_add(stride.saturating_mul(font_data_height))
        .ok_or_else(|| AmeError::DecodeError("BitFont symbol_data_size overflow.".to_string()))?;
    let ideograph_width = if doc.ideograph_width > 0 {
        doc.ideograph_width
    } else {
        max_w.max(1)
    };

    let mut dedup: HashMap<Vec<u8>, u16> = HashMap::new();
    let mut raw_blocks: Vec<u8> = Vec::new();
    let mut out_index = vec![0u16; BITFONT_INDEX_ENTRIES];
    let mut unique_count: u32 = 0;

    let max_stride_w = (stride * 8) as usize;
    let sds_usize = symbol_data_size as usize;

    for (cp, &idx) in doc.index_table.iter().enumerate().take(BITFONT_INDEX_ENTRIES) {
        if idx == 0 {
            continue;
        }
        let Some(blk) = doc.blocks.get((idx - 1) as usize) else {
            continue;
        };
        let w = (blk.width as usize).min(max_stride_w).min(255);
        let h = (blk.height as usize).min(font_data_height as usize);
        let mut encoded = vec![0u8; sds_usize];
        encoded[0] = w as u8;
        let src_w = blk.width as usize;
        if w > 0 && h > 0 && src_w > 0 {
            for y in 0..h {
                let row_off = 1 + y * (stride as usize);
                let src_row = y * src_w;
                if src_row >= blk.pixels.len() {
                    break;
                }
                let avail_w = w.min(blk.pixels.len() - src_row);
                for x in 0..avail_w {
                    if blk.pixels[src_row + x] != 0 {
                        encoded[row_off + (x >> 3)] |= 1u8 << (7 - (x & 7));
                    }
                }
            }
        }

        if let Some(&existing) = dedup.get(&encoded) {
            out_index[cp] = existing;
        } else {
            if unique_count >= 65_535 {
                return Err(AmeError::DecodeError(
                    "BitFont Unicode cannot store more than 65,535 unique glyph blocks.".to_string(),
                ));
            }
            unique_count += 1;
            let idx_1based = unique_count as u16;
            raw_blocks.extend_from_slice(&encoded);
            dedup.insert(encoded, idx_1based);
            out_index[cp] = idx_1based;
        }
    }

    let mut out = Vec::with_capacity(BITFONT_DATA_OFFSET + raw_blocks.len());
    out.extend_from_slice(b"fonT");
    out.extend_from_slice(&ideograph_width.to_le_bytes());
    out.extend_from_slice(&stride.to_le_bytes());
    out.extend_from_slice(&font_data_height.to_le_bytes());
    out.extend_from_slice(&font_height.to_le_bytes());
    out.extend_from_slice(&unique_count.to_le_bytes());
    out.extend_from_slice(&symbol_data_size.to_le_bytes());
    for entry in out_index {
        out.extend_from_slice(&entry.to_le_bytes());
    }
    out.extend_from_slice(&raw_blocks);
    Ok(out)
}

fn serialize_wwfont_v3_v4(doc: &FntDocument) -> AmeResult<Vec<u8>> {
    let symbol_count = doc.index_table.len().clamp(1, 256);
    let is_v4 = doc.format == FntFormat::WwFontV4;

    let mut max_w = 0u32;
    let mut max_h = doc.font_height.clamp(1, 255);
    let mut widths = vec![0u8; symbol_count];
    let mut y_offsets = vec![0u8; symbol_count];
    let mut heights = vec![0u8; symbol_count];
    let mut rel_offsets = vec![0u16; symbol_count];
    let mut data_dedup: HashMap<Vec<u8>, u16> = HashMap::new();
    let mut data_bytes: Vec<u8> = Vec::new();

    for code in 0..symbol_count {
        let idx = doc.index_table[code];
        if idx == 0 {
            continue;
        }
        let Some(blk) = doc.blocks.get((idx - 1) as usize) else {
            continue;
        };
        let w = blk.width.min(255) as usize;
        let h = blk.height.min(255) as usize;
        widths[code] = w as u8;
        max_w = max_w.max(w as u32);
        if w == 0 || h == 0 || blk.pixels.len() < w * h {
            continue;
        }

        // Trim empty top and bottom rows automatically (Y-optimization).
        let mut first_row: Option<usize> = None;
        let mut last_row: usize = 0;
        for y in 0..h {
            if blk.pixels[y * w..(y + 1) * w].iter().any(|&p| p != 0) {
                if first_row.is_none() {
                    first_row = Some(y);
                }
                last_row = y;
            }
        }
        let Some(top) = first_row else {
            // Blank glyph (e.g. space): keep advance width with zero bitmap payload.
            continue;
        };
        let trim_h = last_row - top + 1;
        let y_off = blk.y_offset.saturating_add(top as u32).min(255);
        y_offsets[code] = y_off as u8;
        heights[code] = trim_h as u8;
        max_h = max_h.max(y_off.saturating_add(trim_h as u32).min(255));

        let encoded = if is_v4 {
            blk.pixels[top * w..(last_row + 1) * w].to_vec()
        } else {
            let row_stride = w.div_ceil(2);
            let mut packed = Vec::with_capacity(row_stride * trim_h);
            for y in top..=last_row {
                let row = &blk.pixels[y * w..(y + 1) * w];
                for bx in 0..row_stride {
                    let x0 = bx * 2;
                    let x1 = x0 + 1;
                    let p0 = row[x0] & 0x0F;
                    let p1 = if x1 < w { row[x1] & 0x0F } else { 0 };
                    packed.push(p0 | (p1 << 4));
                }
            }
            packed
        };

        if let Some(&existing_rel) = data_dedup.get(&encoded) {
            rel_offsets[code] = existing_rel;
        } else {
            if data_bytes.len() > u16::MAX as usize {
                return Err(AmeError::DecodeError(
                    "Font bitmap payload exceeds the 65,535-byte WWFont container ceiling."
                        .to_string(),
                ));
            }
            let rel = data_bytes.len() as u16;
            data_bytes.extend_from_slice(&encoded);
            data_dedup.insert(encoded, rel);
            rel_offsets[code] = rel;
        }
    }

    let offset_block = WWFONT_HEADER_LEN;
    let width_block = offset_block + symbol_count * 2;
    let (data_block, height_block, total_len) = if is_v4 {
        let hb = width_block + symbol_count;
        let db = hb + symbol_count * 2;
        (db, hb, db + data_bytes.len())
    } else {
        let db = width_block + symbol_count;
        let hb = db + data_bytes.len();
        (db, hb, hb + symbol_count * 2)
    };

    if total_len > u16::MAX as usize {
        return Err(AmeError::DecodeError(format!(
            "Serialized font is {total_len} bytes, exceeding the 65,535-byte WWFont format ceiling."
        )));
    }

    let max_width_byte = max_w.max(doc.font_width).clamp(1, 255) as u8;
    let max_height_byte = max_h.clamp(1, 255) as u8;

    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&(total_len as u16).to_le_bytes());
    out.push(if is_v4 { 0x02 } else { 0x00 });
    out.push(0x05);
    out.extend_from_slice(&0x000Eu16.to_le_bytes());
    out.extend_from_slice(&(offset_block as u16).to_le_bytes());
    out.extend_from_slice(&(width_block as u16).to_le_bytes());
    out.extend_from_slice(&(data_block as u16).to_le_bytes());
    out.extend_from_slice(&(height_block as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.push(0x00);
    out.push(if is_v4 { 0x00 } else { (symbol_count - 1) as u8 });
    out.push(max_height_byte);
    out.push(max_width_byte);

    for code in 0..symbol_count {
        let off = if heights[code] == 0 {
            if is_v4 { 0u16 } else { data_block as u16 }
        } else if is_v4 {
            rel_offsets[code]
        } else {
            (data_block + rel_offsets[code] as usize) as u16
        };
        out.extend_from_slice(&off.to_le_bytes());
    }
    out.extend_from_slice(&widths);
    if is_v4 {
        for code in 0..symbol_count {
            out.push(y_offsets[code]);
            out.push(heights[code]);
        }
        out.extend_from_slice(&data_bytes);
    } else {
        out.extend_from_slice(&data_bytes);
        for code in 0..symbol_count {
            out.push(y_offsets[code]);
            out.push(heights[code]);
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_wwfont_v3(
        glyphs: &[(u8, u8, u8, Vec<u8>)],
        max_w: u8,
        max_h: u8,
    ) -> Vec<u8> {
        let count = glyphs.len();
        let offset_block = WWFONT_HEADER_LEN;
        let width_block = offset_block + count * 2;
        let height_block = width_block + count;
        let data_block = height_block + count * 2;

        let mut offsets = Vec::with_capacity(count);
        let mut data = Vec::new();
        for (w, h, _y, px) in glyphs {
            let stride = (*w as usize).div_ceil(2);
            if *w == 0 || *h == 0 {
                offsets.push(data_block as u16);
                continue;
            }
            offsets.push((data_block + data.len()) as u16);
            for row in 0..(*h as usize) {
                for bx in 0..stride {
                    let x0 = bx * 2;
                    let x1 = x0 + 1;
                    let p0 = px[row * (*w as usize) + x0] & 0x0F;
                    let p1 = if x1 < *w as usize {
                        px[row * (*w as usize) + x1] & 0x0F
                    } else {
                        0
                    };
                    data.push(p0 | (p1 << 4));
                }
            }
        }

        let total_len = data_block + data.len();
        let mut out = vec![0u8; WWFONT_HEADER_LEN];
        out[0..2].copy_from_slice(&(total_len as u16).to_le_bytes());
        out[2] = 0x00;
        out[3] = 0x05;
        out[4..6].copy_from_slice(&0x000Eu16.to_le_bytes());
        out[6..8].copy_from_slice(&(offset_block as u16).to_le_bytes());
        out[8..10].copy_from_slice(&(width_block as u16).to_le_bytes());
        out[10..12].copy_from_slice(&(data_block as u16).to_le_bytes());
        out[12..14].copy_from_slice(&(height_block as u16).to_le_bytes());
        out[0x11] = (count - 1) as u8;
        out[0x12] = max_h;
        out[0x13] = max_w;

        for off in offsets {
            out.extend_from_slice(&off.to_le_bytes());
        }
        for (w, _, _, _) in glyphs {
            out.push(*w);
        }
        for (_, h, y, _) in glyphs {
            out.push(*y);
            out.push(*h);
        }
        out.extend_from_slice(&data);
        out
    }

    fn build_synthetic_wwfont_v4(
        glyphs: &[(u8, u8, u8, Vec<u8>)],
        max_w: u8,
        max_h: u8,
    ) -> Vec<u8> {
        let count = glyphs.len();
        let offset_block = WWFONT_HEADER_LEN;
        let width_block = offset_block + count * 2;
        let height_block = width_block + count;
        let data_block = height_block + count * 2;

        let mut rel_offsets = Vec::with_capacity(count);
        let mut data = Vec::new();
        for (w, h, _y, px) in glyphs {
            if *w == 0 || *h == 0 {
                rel_offsets.push(0u16);
                continue;
            }
            rel_offsets.push(data.len() as u16);
            data.extend_from_slice(px);
        }

        let total_len = data_block + data.len();
        let mut out = vec![0u8; WWFONT_HEADER_LEN];
        out[0..2].copy_from_slice(&(total_len as u16).to_le_bytes());
        out[2] = 0x02;
        out[3] = 0x05;
        out[4..6].copy_from_slice(&0x000Eu16.to_le_bytes());
        out[6..8].copy_from_slice(&(offset_block as u16).to_le_bytes());
        out[8..10].copy_from_slice(&(width_block as u16).to_le_bytes());
        out[10..12].copy_from_slice(&(data_block as u16).to_le_bytes());
        out[12..14].copy_from_slice(&(height_block as u16).to_le_bytes());
        // Byte 0x11 is intentionally 0 in WWFont v4; symbol count is inferred from table gaps.
        out[0x11] = 0;
        out[0x12] = max_h;
        out[0x13] = max_w;

        for off in rel_offsets {
            out.extend_from_slice(&off.to_le_bytes());
        }
        for (w, _, _, _) in glyphs {
            out.push(*w);
        }
        for (_, h, y, _) in glyphs {
            out.push(*y);
            out.push(*h);
        }
        out.extend_from_slice(&data);
        out
    }

    fn build_synthetic_bitfont_unicode(
        stride: u32,
        data_h: u32,
        font_h: u32,
        blocks: &[(u8, Vec<u8>)],
        mappings: &[(u16, u16)],
    ) -> Vec<u8> {
        let sds = 1 + stride * data_h;
        let mut out = Vec::with_capacity(BITFONT_DATA_OFFSET + blocks.len() * sds as usize);
        out.extend_from_slice(b"fonT");
        out.extend_from_slice(&12u32.to_le_bytes());
        out.extend_from_slice(&stride.to_le_bytes());
        out.extend_from_slice(&data_h.to_le_bytes());
        out.extend_from_slice(&font_h.to_le_bytes());
        out.extend_from_slice(&(blocks.len() as u32).to_le_bytes());
        out.extend_from_slice(&sds.to_le_bytes());

        let mut table = vec![0u16; BITFONT_INDEX_ENTRIES];
        for &(cp, idx_1based) in mappings {
            table[cp as usize] = idx_1based;
        }
        for entry in table {
            out.extend_from_slice(&entry.to_le_bytes());
        }
        for (w, raw_bits) in blocks {
            out.push(*w);
            assert_eq!(raw_bits.len(), (stride * data_h) as usize);
            out.extend_from_slice(raw_bits);
        }
        out
    }

    #[test]
    fn wwfont_v3_parses_4bpp_low_nibble_first_y_offset_and_dedup() {
        let g_a = vec![1, 2, 3, 4, 5, 6]; // 3x2
        let bytes = build_synthetic_wwfont_v3(
            &[
                (0, 0, 0, Vec::new()),
                (3, 2, 1, g_a.clone()),
                (3, 2, 1, g_a.clone()), // duplicate block
                (4, 1, 2, vec![15, 0, 9, 1]),
            ],
            3, // glyph #3 has width 4 -> widens and emits FNT_WIDTH_EXCEEDED
            4,
        );

        let doc = parse_fnt(&bytes).expect("parse v3");
        assert_eq!(doc.format, FntFormat::WwFontV3);
        assert_eq!(doc.symbol_count, 4);
        assert_eq!(doc.defined_glyph_count, 3);
        assert_eq!(doc.unique_glyph_count, 2);
        assert_eq!(doc.shared_glyph_count, 2);
        assert_eq!(doc.font_width, 4);
        assert!(doc.diagnostics.iter().any(|d| d.code == "FNT_WIDTH_EXCEEDED"));

        let v1 = doc.glyph_view(1).expect("glyph 1");
        assert_eq!((v1.width, v1.height, v1.y_offset), (3, 2, 1));
        assert_eq!(v1.pixels, g_a.as_slice());
        assert_eq!(v1.shared_count, 2);
        let v2 = doc.glyph_view(2).expect("glyph 2");
        assert_eq!(v1.block_index, v2.block_index);
    }

    #[test]
    fn wwfont_v4_parses_8bpp_relative_offsets_and_infers_symbol_count() {
        let bytes = build_synthetic_wwfont_v4(
            &[
                (2, 2, 0, vec![1, 2, 3, 200]),
                (1, 2, 1, vec![4, 5]),
                (0, 0, 0, Vec::new()),
            ],
            4,
            4,
        );

        let doc = parse_fnt(&bytes).expect("parse v4");
        assert_eq!(doc.format, FntFormat::WwFontV4);
        assert_eq!(doc.symbol_count, 3);
        assert_eq!(doc.defined_glyph_count, 2);
        assert!(doc.diagnostics.iter().any(|d| d.code == "FNT_V4_HIGH_INDEX"));
        let g0 = doc.glyph_view(0).expect("glyph 0");
        assert_eq!(g0.pixels, &[1, 2, 3, 200]);
        let g1 = doc.glyph_view(1).expect("glyph 1");
        assert_eq!((g1.width, g1.height, g1.y_offset), (1, 2, 1));
        assert_eq!(g1.pixels, &[4, 5]);
    }

    #[test]
    fn bitfont_unicode_parses_1bpp_msb_first_shared_blocks_and_large_digit_warning() {
        // 3 bytes stride (24px max), data_h=2, font_h=18 (>16 -> oversized + large digit warning).
        // Row 0: 0b1010_0000 => pixels 0,2 set; Row 1: 0b0100_0000 => pixel 1 set.
        let b0 = (17u8, vec![0b1010_0000, 0, 0, 0b0100_0000, 0, 0]);
        let b1 = (4u8, vec![0b1111_0000, 0, 0, 0b0000_0000, 0, 0]);
        let bytes = build_synthetic_bitfont_unicode(
            3,
            2,
            18,
            &[b0, b1],
            &[
                (b'0' as u16, 1), // ASCII digit with width 17
                (b'O' as u16, 1), // shares block 0 with '0'
                (0x4E2D, 2),      // CJK Unified Ideographs
            ],
        );

        let doc = parse_fnt(&bytes).expect("parse unicode");
        assert_eq!(doc.format, FntFormat::BitFontUnicode);
        assert_eq!(doc.defined_glyph_count, 3);
        assert_eq!(doc.unique_glyph_count, 2);
        assert_eq!(doc.shared_glyph_count, 2);
        assert!(doc.diagnostics.is_empty());
        assert_eq!(doc.unicode_blocks.len(), 2);
        assert_eq!(doc.unicode_blocks[0].id, "basic_latin");
        assert_eq!(doc.unicode_blocks[1].id, "cjk_unified");

        let g0 = doc.glyph_view(b'0' as u32).expect("digit 0");
        assert_eq!((g0.width, g0.height), (17, 18));
        assert_eq!(&g0.pixels[0..4], &[1, 0, 1, 0]);
        assert_eq!(&g0.pixels[17..21], &[0, 1, 0, 0]);
        // Padded bottom rows are blank zeros.
        assert!(g0.pixels[34..].iter().all(|&p| p == 0));
    }

    #[test]
    fn rejects_unsupported_headers() {
        assert!(parse_fnt(b"FoNt12345678901234567890").is_err());
        assert!(parse_fnt(b"tNoF12345678901234567890").is_err());
        assert!(parse_fnt(b"garbage").is_err());
        assert!(parse_fnt(&[0x14, 0x00, 0x01, 0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 8]).is_err());
    }

    #[test]
    fn diff_engine_detects_changed_added_removed_unchanged_and_pixel_deltas() {
        let left_bytes = build_synthetic_wwfont_v4(
            &[
                (2, 2, 0, vec![1, 0, 0, 1]), // code 0: unchanged
                (2, 2, 0, vec![1, 1, 0, 0]), // code 1: changed (1 pixel diff)
                (2, 1, 0, vec![5, 5]),       // code 2: removed
                (0, 0, 0, Vec::new()),       // code 3: added in right
            ],
            4,
            4,
        );
        let right_bytes = build_synthetic_wwfont_v4(
            &[
                (2, 2, 0, vec![1, 0, 0, 1]), // code 0: unchanged
                (2, 2, 0, vec![1, 2, 0, 0]), // code 1: changed
                (0, 0, 0, Vec::new()),       // code 2: removed
                (2, 1, 1, vec![7, 0]),       // code 3: added (1 non-zero pixel)
            ],
            4,
            4,
        );
        let left = parse_fnt(&left_bytes).expect("left");
        let right = parse_fnt(&right_bytes).expect("right");
        let diff = compare_fnt_documents("fnt_1", &left, "fnt_2", &right);

        assert_eq!(diff.unchanged_count, 1);
        assert_eq!(diff.changed_count, 1);
        assert_eq!(diff.removed_count, 1);
        assert_eq!(diff.added_count, 1);
        assert_eq!(diff.entries.len(), 3);

        assert_eq!(diff.entries[0].code, 1);
        assert_eq!(diff.entries[0].status, "changed");
        assert_eq!(diff.entries[0].changed_pixels, 1);

        assert_eq!(diff.entries[1].code, 2);
        assert_eq!(diff.entries[1].status, "removed");
        assert_eq!(diff.entries[1].changed_pixels, 2);

        assert_eq!(diff.entries[2].code, 3);
        assert_eq!(diff.entries[2].status, "added");
        assert_eq!(diff.entries[2].changed_pixels, 1);
    }

    #[test]
    fn base64_encode_decode_round_trip() {
        for len in [0usize, 1, 2, 3, 4, 5, 17, 255] {
            let src: Vec<u8> = (0..len).map(|i| ((i * 37 + 11) & 0xFF) as u8).collect();
            let enc = encode_base64(&src);
            let dec = decode_base64_bounded(&enc, 1024).expect("decode");
            assert_eq!(dec, src);
        }
        assert!(decode_base64_bounded("data:image/png;base64,AQID", 16).unwrap() == vec![1, 2, 3]);
        assert!(decode_base64_bounded("AAAA", 2).is_err());
        assert!(decode_base64_bounded("ABC", 16).is_err());
    }

    #[test]
    fn serialize_round_trip_preserves_wwfont_v3_v4_and_bitfont_unicode() {
        // WWFont v3 (4bpp + Y-optimization + dedup)
        let v3_raw = build_synthetic_wwfont_v3(
            &[
                (4, 0, 0, Vec::new()), // space-like advance-only glyph
                (3, 3, 0, vec![0, 0, 0, 1, 15, 2, 0, 0, 0]), // top & bottom blank rows trimmed on save
                (3, 1, 1, vec![1, 15, 2]), // deduplicates with trimmed glyph #1
            ],
            4,
            4,
        );
        let v3_doc = parse_fnt(&v3_raw).expect("parse v3");
        let v3_saved = serialize_fnt(&v3_doc).expect("serialize v3");
        let v3_re = parse_fnt(&v3_saved).expect("reparse v3");
        assert_eq!(v3_re.format, FntFormat::WwFontV3);
        assert_eq!(v3_re.symbol_count, 3);
        assert_eq!(v3_re.glyph_view(0).unwrap().width, 4);
        assert_eq!(v3_re.glyph_view(0).unwrap().height, 0);
        let g1 = v3_re.glyph_view(1).unwrap();
        assert_eq!((g1.width, g1.height, g1.y_offset), (3, 1, 1));
        assert_eq!(g1.pixels, &[1, 15, 2]);
        assert_eq!(g1.block_index, v3_re.glyph_view(2).unwrap().block_index);

        // WWFont v4 (8bpp + relative offsets + high indices > 15)
        let v4_raw = build_synthetic_wwfont_v4(
            &[
                (2, 2, 0, vec![1, 200, 3, 250]),
                (2, 2, 1, vec![0, 5, 9, 0]),
                (0, 0, 0, Vec::new()),
            ],
            4,
            4,
        );
        let v4_doc = parse_fnt(&v4_raw).expect("parse v4");
        let v4_saved = serialize_fnt(&v4_doc).expect("serialize v4");
        let v4_re = parse_fnt(&v4_saved).expect("reparse v4");
        assert_eq!(v4_re.format, FntFormat::WwFontV4);
        assert_eq!(v4_re.symbol_count, 3);
        assert_eq!(v4_re.glyph_view(0).unwrap().pixels, &[1, 200, 3, 250]);
        assert_eq!(v4_re.glyph_view(1).unwrap().y_offset, 1);

        // BitFont Unicode (1bpp + O(N) dedup + bottom-row data_height expansion)
        let b0 = (6u8, vec![0b1010_0000, 0b0101_0000]);
        let bf_raw = build_synthetic_bitfont_unicode(
            1,
            2,
            4,
            &[b0],
            &[(b'A' as u16, 1), (b'B' as u16, 1)],
        );
        let mut bf_doc = parse_fnt(&bf_raw).expect("parse bf");
        let orig = bf_doc.clone();
        // Paint pixel in bottom row (y=3, past original data_h=2) and widen to 10px (> stride 1).
        let mut wide_px = vec![0u8; 10 * 4];
        wide_px[0] = 1;
        wide_px[3 * 10 + 9] = 1;
        bf_doc
            .apply_edit_op(
                &FntEditOp::SetGlyphPixels {
                    code: b'A' as u32,
                    width: 10,
                    height: 4,
                    y_offset: 0,
                    pixels_b64: encode_base64(&wide_px),
                    auto_unlink: true,
                },
                &orig,
                None,
            )
            .expect("edit A");
        let bf_saved = serialize_fnt(&bf_doc).expect("serialize bf");
        let bf_re = parse_fnt(&bf_saved).expect("reparse bf");
        assert_eq!(bf_re.stride, 2);
        assert_eq!(bf_re.font_data_height, 4);
        let ga = bf_re.glyph_view(b'A' as u32).unwrap();
        assert_eq!(ga.width, 10);
        assert_eq!(ga.pixels[0], 1);
        assert_eq!(ga.pixels[3 * 10 + 9], 1);
        // 'B' remained untouched due to auto_unlink = true
        let gb = bf_re.glyph_view(b'B' as u32).unwrap();
        assert_eq!(gb.width, 6);
        assert_eq!(&gb.pixels[0..4], &[1, 0, 1, 0]);
    }

    #[test]
    fn edit_ops_base_prefill_equalize_digits_diff_merge_and_coverage() {
        let b_a = (4u8, vec![0b1111_0000, 0b1001_0000, 0b1111_0000, 0b1001_0000]);
        let b_1 = (3u8, vec![0b0100_0000, 0b0100_0000, 0b0100_0000, 0b0100_0000]);
        let b_8 = (5u8, vec![0b1111_1000, 0b1000_1000, 0b1111_1000, 0b1111_1000]);
        let b_ph = (4u8, vec![0b1111_0000, 0b1001_0000, 0b1001_0000, 0b1111_0000]);
        let mut mappings = vec![
            (b'A' as u16, 1),
            (b'H' as u16, 1),
            (b'1' as u16, 2),
            (b'8' as u16, 3),
        ];
        // Map 8 code points to placeholder block #4 so it exceeds placeholder threshold
        for cp in 0x00C0u16..0x00C8u16 {
            mappings.push((cp, 4));
        }
        let raw_a = build_synthetic_bitfont_unicode(1, 4, 4, &[b_a.clone(), b_1, b_8, b_ph], &mappings);
        let mut doc_a = parse_fnt(&raw_a).expect("parse A");
        let orig_a = doc_a.clone();

        // Auto guides derived from 'H'
        let guides = doc_a.compute_auto_guides();
        assert_eq!(guides.cap_top, Some(0));
        assert_eq!(guides.baseline, Some(4));

        // Second font B provides U+00D1 and U+00C1
        let raw_b = build_synthetic_bitfont_unicode(
            1,
            4,
            4,
            &[b_a],
            &[(0x00D1, 1), (0x00C1, 1)],
        );
        let doc_b = parse_fnt(&raw_b).expect("parse B");

        // Coverage check against ASCII 'A' plus accented Latin code points U+00C1 and U+00D1
        let cov = doc_a.check_coverage(&extract_unique_codes_from_text("A\u{00C1}\u{00D1}"), Some(&doc_b));
        assert_eq!(cov.present_count, 1); // 'A'
        assert_eq!(cov.placeholder, vec![0x00C1]); // U+00C1 is placeholder
        assert_eq!(cov.missing, vec![0x00D1]); // U+00D1 missing
        assert_eq!(cov.available_in_compare, vec![0x00C1, 0x00D1]);

        // Add U+00C1 with prefill_base = true (replaces placeholder using 'A')
        doc_a
            .apply_edit_op(
                &FntEditOp::AddGlyphs {
                    codes: vec![0x00C1],
                    prefill_base: true,
                    default_width: None,
                    overwrite_existing: false,
                },
                &orig_a,
                None,
            )
            .expect("add prefill");
        assert_eq!(doc_a.glyph_view(0x00C1).unwrap().pixels, doc_a.glyph_view(b'A' as u32).unwrap().pixels);
        assert_eq!(doc_a.glyph_view(0x00C1).unwrap().shared_count, 1);

        // Equalize digits 0..9 -> both '1' and '8' get width 6 (5 + 1 padding)
        doc_a
            .apply_edit_op(
                &FntEditOp::BatchOp {
                    codes: Vec::new(),
                    batch: FntBatchAction::EqualizeDigits,
                    auto_unlink: true,
                },
                &orig_a,
                None,
            )
            .expect("equalize digits");
        assert_eq!(doc_a.glyph_view(b'1' as u32).unwrap().width, 6);
        assert_eq!(doc_a.glyph_view(b'8' as u32).unwrap().width, 6);

        // Diff merge B -> A adds U+00D1
        doc_a
            .apply_edit_op(
                &FntEditOp::ApplyDiffFromSession {
                    source_session_id: "b".to_string(),
                    codes: vec![0x00D1],
                    allow_delete: true,
                },
                &orig_a,
                Some(&doc_b),
            )
            .expect("merge B->A");
        assert!(doc_a.glyph_view(0x00D1).is_some());

        // Restore original reverts U+00D1 back to absent
        doc_a
            .apply_edit_op(
                &FntEditOp::RestoreGlyphOriginal { code: 0x00D1 },
                &orig_a,
                None,
            )
            .expect("restore");
        assert!(doc_a.glyph_view(0x00D1).is_none());
    }

    #[test]
    fn create_blank_fnt_roundtrips_all_three_formats() {
        for fmt in [
            FntFormat::WwFontV3,
            FntFormat::WwFontV4,
            FntFormat::BitFontUnicode,
        ] {
            let doc = create_blank_fnt_document(fmt, 12, 16, true).expect("blank fnt");
            let bytes = serialize_fnt(&doc).expect("serialize blank");
            let reparsed = parse_fnt(&bytes).expect("reparse blank");
            assert_eq!(reparsed.format, fmt);
            assert_eq!(reparsed.font_width, 12);
            assert_eq!(reparsed.font_height, 16);
            assert!(reparsed.glyph_view(b'A' as u32).is_some());
        }
    }

    #[test]
    fn convert_fnt_all_format_pairs_and_import_rasterized_glyphs() {
        let mut v4_doc = create_blank_fnt_document(FntFormat::WwFontV4, 8, 12, false).unwrap();
        let orig = v4_doc.clone();
        let px_a = vec![
            0, 200, 0, //
            200, 200, 200, //
            200, 0, 200, //
        ];
        let px_ntilde = vec![
            15, 15, 15, //
            0, 0, 0, //
            15, 0, 15, //
        ];
        let affected = v4_doc
            .apply_edit_op(
                &FntEditOp::ImportRasterizedGlyphs {
                    glyphs: vec![
                        FntRasterizedGlyphInput {
                            code: b'A' as u32,
                            width: 3,
                            height: 3,
                            y_offset: 2,
                            pixels_b64: encode_base64(&px_a),
                        },
                        FntRasterizedGlyphInput {
                            code: 0xD1,
                            width: 3,
                            height: 3,
                            y_offset: 1,
                            pixels_b64: encode_base64(&px_ntilde),
                        },
                    ],
                    overwrite_existing: true,
                },
                &orig,
                None,
            )
            .expect("import rasterized");
        assert_eq!(affected, vec![0x41, 0xD1]);

        // v4 -> v3 clamps values > 15 and counts clamped pixels
        let (v3_doc, v3_stats) =
            convert_fnt_document(&v4_doc, FntFormat::WwFontV3, "win1252", 15, false)
                .expect("v4->v3");
        assert_eq!(v3_doc.format, FntFormat::WwFontV3);
        assert_eq!(v3_stats.clamped_pixels, 6);
        assert_eq!(v3_doc.glyph_view(b'A' as u32).unwrap().pixels[1], 15);

        // v4 (win1252) -> BitFont Unicode maps 0xD1 -> U+00D1 and preserves y_offset
        let (uni_doc, _uni_stats) =
            convert_fnt_document(&v4_doc, FntFormat::BitFontUnicode, "win1252", 1, false)
                .expect("v4->unicode");
        assert_eq!(uni_doc.format, FntFormat::BitFontUnicode);
        let uni_a = uni_doc.glyph_view(b'A' as u32).unwrap();
        assert_eq!(uni_a.width, 3);
        assert_eq!(uni_a.height, 12);
        assert_eq!(uni_a.pixels[2 * 3 + 1], 1);
        let uni_bytes = serialize_fnt(&uni_doc).expect("serialize converted unicode");
        let uni_reparsed = parse_fnt(&uni_bytes).expect("reparse converted unicode");
        assert!(uni_reparsed.glyph_view(0x00D1).is_some());

        // Add a CJK glyph to Unicode font, then convert Unicode -> v3 (cp437): CJK omitted, U+00D1 -> 0xA5
        let mut uni_plus = uni_reparsed.clone();
        let orig_uni = uni_plus.clone();
        uni_plus
            .apply_edit_op(
                &FntEditOp::ImportRasterizedGlyphs {
                    glyphs: vec![FntRasterizedGlyphInput {
                        code: 0x4E2D,
                        width: 2,
                        height: 2,
                        y_offset: 0,
                        pixels_b64: encode_base64(&[1, 1, 1, 1]),
                    }],
                    overwrite_existing: true,
                },
                &orig_uni,
                None,
            )
            .expect("add cjk");
        let (back_v3, back_stats) =
            convert_fnt_document(&uni_plus, FntFormat::WwFontV3, "cp437", 12, false)
                .expect("unicode->v3");
        assert_eq!(back_stats.omitted_glyphs, 1);
        assert!(back_v3.glyph_view(0xA5).is_some());
        assert_eq!(back_v3.glyph_view(b'A' as u32).unwrap().y_offset, 2);
        assert_eq!(back_v3.glyph_view(b'A' as u32).unwrap().pixels[1], 12);

        // overwrite_existing = false keeps existing 'A' intact
        let before_a = back_v3.glyph_view(b'A' as u32).unwrap().pixels.to_vec();
        let mut back_mut = back_v3.clone();
        let affected_skip = back_mut
            .apply_edit_op(
                &FntEditOp::ImportRasterizedGlyphs {
                    glyphs: vec![FntRasterizedGlyphInput {
                        code: b'A' as u32,
                        width: 2,
                        height: 2,
                        y_offset: 0,
                        pixels_b64: encode_base64(&[1, 1, 1, 1]),
                    }],
                    overwrite_existing: false,
                },
                &back_v3,
                None,
            )
            .expect("skip existing");
        assert!(affected_skip.is_empty());
        assert_eq!(back_mut.glyph_view(b'A' as u32).unwrap().pixels, before_a.as_slice());
    }
}
