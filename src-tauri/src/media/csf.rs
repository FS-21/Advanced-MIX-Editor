//! Westwood Compiled String Table (`.csf`) binary v2/v3 codec, multi-format
//! interchange codecs (Structured Text `.txt`, Key Structure `.txt`, RFC 4180
//! CSV/TSV, JSON structured & flat map, Engine `.str`), import preview diff,
//! and document diff engine.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};

/// Maximum CSF / interchange input size accepted when reading into memory (64 MiB).
pub const MAX_CSF_BYTES: u64 = 64 * 1024 * 1024;

/// Binary CSF file header magic (`0x43534620` LE).
pub const CSF_HEADER_MAGIC: &[u8; 4] = b" FSC";
/// Binary CSF label record magic (`0x4C424C20` LE).
pub const CSF_LABEL_MAGIC: &[u8; 4] = b" LBL";
/// Binary CSF plain string record magic (`0x53545220` LE).
pub const CSF_STRING_MAGIC: &[u8; 4] = b" RTS";
/// Binary CSF wide/extra string record magic (`0x53545257` LE, canonical on write).
pub const CSF_STRW_MAGIC: &[u8; 4] = b"WRTS";
/// Alternate binary CSF wide/extra string record magic (`0x57535452` LE, accepted on read).
pub const CSF_STRW_MAGIC_ALT: &[u8; 4] = b"RTSW";

/// Bit pattern of `-1i32` representing Language Neutral (Ares extension).
pub const CSF_LANG_NEUTRAL: u32 = 0xFFFF_FFFF;
/// Default CSF format version for newly created string tables.
pub const CSF_DEFAULT_VERSION: u32 = 3;

const CP1252_80_9F: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

/// Single string variant inside a CSF label.
///
/// `extra` being `None` or `Some("")` encodes as `" RTS"`; any non-empty value encodes as `"WRTS"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfStringEntryDto {
    pub value: String,
    #[serde(default)]
    pub extra: Option<String>,
}

/// One physical label record in a CSF string table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfLabelDto {
    pub name: String,
    pub strings: Vec<CsfStringEntryDto>,
}

/// Full parsed CSF document returned by `parse_csf`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfDocumentDto {
    pub version: u32,
    pub language_id: u32,
    pub language_name: String,
    pub label_count: usize,
    pub string_count: usize,
    pub extra_count: usize,
    pub header_label_count: u32,
    pub header_string_count: u32,
    pub warnings: Vec<String>,
    pub labels: Vec<CsfLabelDto>,
}

/// Serializable document payload accepted by save and export commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfDocumentInput {
    pub version: u32,
    pub language_id: u32,
    pub labels: Vec<CsfLabelDto>,
}

/// Supported CSF binary and text interchange formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CsfFormat {
    Csf,
    Txt,
    KeysTxt,
    Csv,
    Tsv,
    Json,
    Str,
}

/// Selective field comparison mode used during import preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CsfImportContentMode {
    #[default]
    All,
    Keys,
    Text,
    Sound,
}

/// Per-entry preview comparison item returned by [`compare_csf_import`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfImportDiffItem {
    pub key: String,
    /// One of `"new"`, `"changed"`, or `"identical"`.
    pub status: String,
    pub source_duplicate_count: usize,
    pub current_value: Option<String>,
    pub current_extra: Option<String>,
    pub imported_value: String,
    pub imported_extra: Option<String>,
    pub imported_strings: Vec<CsfStringEntryDto>,
}

/// Aggregate import preview returned by `csf_preview_import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfImportPreviewResult {
    pub detected_format: CsfFormat,
    pub source_name: String,
    pub total_parsed_labels: usize,
    pub source_duplicate_keys: Vec<String>,
    pub new_count: usize,
    pub changed_count: usize,
    pub identical_count: usize,
    pub warnings: Vec<String>,
    pub items: Vec<CsfImportDiffItem>,
}

/// Per-key diff row comparing the active CSF (`A`) against another CSF (`B`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfDiffItemDto {
    pub key: String,
    /// One of `"added"`, `"modified"`, `"removed"`, or `"unchanged"`.
    pub status: String,
    pub value_a: Option<String>,
    pub extra_a: Option<String>,
    pub value_b: Option<String>,
    pub extra_b: Option<String>,
    pub strings_b: Vec<CsfStringEntryDto>,
}

/// Full diff report returned by `csf_diff_against`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfDiffResultDto {
    pub other_name: String,
    pub other_version: u32,
    pub other_language_name: String,
    pub added_count: usize,
    pub modified_count: usize,
    pub removed_count: usize,
    pub unchanged_count: usize,
    pub items: Vec<CsfDiffItemDto>,
}

/// Returns the human-readable display name for a CSF `language_id` (`u32` bit pattern of `i32`).
pub fn csf_language_name(language_id: u32) -> String {
    match language_id {
        CSF_LANG_NEUTRAL => "Language Neutral (Ares)".to_string(),
        0 => "English (US)".to_string(),
        1 => "English (UK)".to_string(),
        2 => "German".to_string(),
        3 => "French".to_string(),
        4 => "Spanish".to_string(),
        5 => "Italian".to_string(),
        6 => "Japanese".to_string(),
        7 => "Jabberwockie".to_string(),
        8 => "Korean".to_string(),
        9 => "Chinese".to_string(),
        other => format!("Custom ({})", other as i32),
    }
}

/// Returns the canonical JSON language enum identifier for `language_id`.
pub fn csf_language_json_name(language_id: u32) -> &'static str {
    match language_id {
        CSF_LANG_NEUTRAL => "LanguageNeutral",
        0 => "EnglishUS",
        1 => "EnglishUK",
        2 => "German",
        3 => "French",
        4 => "Spanish",
        5 => "Italian",
        6 => "Japanese",
        7 => "Jabberwock",
        8 => "Korean",
        9 => "Chinese",
        _ => "Unknown",
    }
}

/// Parses a JSON language enum string (or numeric string) into a CSF `language_id`.
pub fn parse_csf_language_json_name(name: &str) -> u32 {
    let trimmed = name.trim();
    if let Ok(signed) = trimmed.parse::<i32>() {
        return signed as u32;
    }
    if let Ok(unsigned) = trimmed.parse::<u32>() {
        return unsigned;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "languageneutral" | "language neutral" | "language neutral (ares)" | "neutral" => {
            CSF_LANG_NEUTRAL
        }
        "englishus" | "english (us)" | "en-us" | "en_us" => 0,
        "englishuk" | "english (uk)" | "en-gb" | "en_gb" => 1,
        "german" | "de" => 2,
        "french" | "fr" => 3,
        "spanish" | "es" => 4,
        "italian" | "it" => 5,
        "japanese" | "ja" => 6,
        "jabberwock" | "jabberwockie" => 7,
        "korean" | "ko" => 8,
        "chinese" | "zh" => 9,
        "unknown" => 99,
        _ => 0,
    }
}

/// Decodes Windows-1252 bytes into UTF-8 `String`.
pub fn decode_cp1252(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if (0x80..=0x9F).contains(&b) {
            out.push(CP1252_80_9F[(b - 0x80) as usize]);
        } else {
            out.push(b as char);
        }
    }
    out
}

#[inline]
fn char_to_cp1252(ch: char) -> Option<u8> {
    let cp = ch as u32;
    if cp <= 0x7F || (0xA0..=0xFF).contains(&cp) {
        return Some(cp as u8);
    }
    for (idx, &mapped) in CP1252_80_9F.iter().enumerate() {
        if mapped == ch {
            return Some(0x80 + idx as u8);
        }
    }
    None
}

/// Encodes UTF-8 text into Windows-1252 bytes, replacing unmappable characters with `'?'`.
/// Returns `(encoded_bytes, replaced_count)`.
pub fn encode_cp1252_lossy(text: &str) -> (Vec<u8>, usize) {
    let mut out = Vec::with_capacity(text.len());
    let mut replaced = 0usize;
    for ch in text.chars() {
        match char_to_cp1252(ch) {
            Some(b) => out.push(b),
            None => {
                out.push(b'?');
                replaced += 1;
            }
        }
    }
    (out, replaced)
}

/// Returns `true` if every character of `text` maps losslessly to Windows-1252.
#[allow(dead_code)]
pub fn is_valid_cp1252(text: &str) -> bool {
    text.chars().all(|ch| char_to_cp1252(ch).is_some())
}

#[inline]
fn normalize_extra(extra: Option<&str>) -> Option<String> {
    match extra {
        Some(s) if !s.is_empty() => Some(s.to_string()),
        _ => None,
    }
}

#[inline]
fn normalize_entry(e: &CsfStringEntryDto) -> CsfStringEntryDto {
    CsfStringEntryDto {
        value: e.value.clone(),
        extra: normalize_extra(e.extra.as_deref()),
    }
}

#[inline]
fn first_value(label: &CsfLabelDto) -> String {
    label
        .strings
        .first()
        .map(|s| s.value.clone())
        .unwrap_or_default()
}

#[inline]
fn first_extra(label: &CsfLabelDto) -> Option<String> {
    label
        .strings
        .first()
        .and_then(|s| normalize_extra(s.extra.as_deref()))
}

fn read_u32_le(bytes: &[u8], pos: &mut usize, ctx: &str) -> AmeResult<u32> {
    let end = pos
        .checked_add(4)
        .ok_or_else(|| AmeError::DecodeError(format!("CSF offset overflow reading {ctx}")))?;
    if end > bytes.len() {
        return Err(AmeError::DecodeError(format!(
            "Unexpected end of CSF data while reading {ctx}."
        )));
    }
    let val = u32::from_le_bytes([
        bytes[*pos],
        bytes[*pos + 1],
        bytes[*pos + 2],
        bytes[*pos + 3],
    ]);
    *pos = end;
    Ok(val)
}

fn read_slice<'a>(bytes: &'a [u8], pos: &mut usize, len: usize, ctx: &str) -> AmeResult<&'a [u8]> {
    let end = pos
        .checked_add(len)
        .ok_or_else(|| AmeError::DecodeError(format!("CSF length overflow reading {ctx}")))?;
    if end > bytes.len() {
        return Err(AmeError::DecodeError(format!(
            "Unexpected end of CSF data while reading {ctx} ({len} bytes required)."
        )));
    }
    let slice = &bytes[*pos..end];
    *pos = end;
    Ok(slice)
}

/// Parses a binary Westwood CSF v2/v3 string table with strict bounds checks.
///
/// Accepts canonical `" RTS"`, `"WRTS"`, and alternate `"RTSW"` (`0x57535452` LE) string magics,
/// preserves physical label order, multi-string variants, zero-string labels, duplicate labels,
/// and signed `i32` language IDs including `0xFFFFFFFF` (`-1`, Language Neutral / Ares).
pub fn parse_csf_bytes(bytes: &[u8]) -> AmeResult<CsfDocumentDto> {
    if (bytes.len() as u64) > MAX_CSF_BYTES {
        return Err(AmeError::DecodeError(format!(
            "CSF file size ({} bytes) exceeds maximum limit ({MAX_CSF_BYTES} bytes).",
            bytes.len()
        )));
    }
    if bytes.len() < 24 {
        return Err(AmeError::DecodeError(
            "File is too small to be a valid CSF string table (minimum 24 bytes).".to_string(),
        ));
    }
    if &bytes[0..4] != CSF_HEADER_MAGIC {
        return Err(AmeError::DecodeError(
            "Invalid CSF header magic (expected ' FSC').".to_string(),
        ));
    }

    let mut pos = 4usize;
    let version = read_u32_le(bytes, &mut pos, "version")?;
    let header_label_count = read_u32_le(bytes, &mut pos, "label_count")?;
    let header_string_count = read_u32_le(bytes, &mut pos, "string_count")?;
    let reserved = read_u32_le(bytes, &mut pos, "reserved")?;
    let language_id = read_u32_le(bytes, &mut pos, "language_id")?;

    let mut warnings = Vec::new();
    if version != 2 && version != 3 {
        warnings.push(format!(
            "Non-standard CSF version {version} (expected 2 or 3); preserved verbatim."
        ));
    }
    if reserved != 0 {
        warnings.push(format!(
            "Non-zero reserved header field (0x{reserved:08X}); saving will write 0."
        ));
    }

    let label_count = header_label_count as usize;
    // Minimum label record size is 12 bytes (" LBL" + num_strings + name_len).
    if label_count.saturating_mul(12) > bytes.len().saturating_sub(pos) {
        return Err(AmeError::DecodeError(format!(
            "CSF label count ({label_count}) exceeds available file size."
        )));
    }

    let mut labels = Vec::with_capacity(label_count.min(65_536));
    let mut string_count = 0usize;
    let mut extra_count = 0usize;
    let mut alt_strw_count = 0usize;

    for lbl_idx in 0..label_count {
        let lbl_magic = read_slice(bytes, &mut pos, 4, "label magic")?;
        if lbl_magic != CSF_LABEL_MAGIC {
            return Err(AmeError::DecodeError(format!(
                "Invalid CSF label record #{lbl_idx} magic (expected ' LBL')."
            )));
        }

        let num_strings = read_u32_le(bytes, &mut pos, "label string count")? as usize;
        let name_len = read_u32_le(bytes, &mut pos, "label name length")? as usize;
        let name_bytes = read_slice(bytes, &mut pos, name_len, "label name")?;
        let name = decode_cp1252(name_bytes);

        if num_strings == 0 {
            labels.push(CsfLabelDto {
                name,
                strings: Vec::new(),
            });
            continue;
        }

        if num_strings.saturating_mul(8) > bytes.len().saturating_sub(pos) {
            return Err(AmeError::DecodeError(format!(
                "CSF string count ({num_strings}) for label '{name}' exceeds available file size."
            )));
        }

        let mut strings = Vec::with_capacity(num_strings.min(1024));
        for _ in 0..num_strings {
            let str_magic = read_slice(bytes, &mut pos, 4, "string record magic")?;
            let is_wide = if str_magic == CSF_STRING_MAGIC {
                false
            } else if str_magic == CSF_STRW_MAGIC {
                true
            } else if str_magic == CSF_STRW_MAGIC_ALT {
                alt_strw_count += 1;
                true
            } else {
                return Err(AmeError::DecodeError(format!(
                    "Invalid CSF string magic for label '{name}' (expected ' RTS', 'WRTS', or 'RTSW')."
                )));
            };

            let char_count = read_u32_le(bytes, &mut pos, "string character count")? as usize;
            let byte_len = char_count.checked_mul(2).ok_or_else(|| {
                AmeError::DecodeError("CSF UTF-16 string byte length overflow.".to_string())
            })?;
            let raw_utf16 = read_slice(bytes, &mut pos, byte_len, "string UTF-16 payload")?;

            let mut units = Vec::with_capacity(char_count);
            for pair in raw_utf16.chunks_exact(2) {
                let encoded = u16::from_le_bytes([pair[0], pair[1]]);
                units.push(!encoded);
            }
            let value = String::from_utf16_lossy(&units);

            let extra = if is_wide {
                let extra_len = read_u32_le(bytes, &mut pos, "extra string length")? as usize;
                let extra_bytes = read_slice(bytes, &mut pos, extra_len, "extra string payload")?;
                let decoded_extra = decode_cp1252(extra_bytes);
                if decoded_extra.is_empty() {
                    None
                } else {
                    extra_count += 1;
                    Some(decoded_extra)
                }
            } else {
                None
            };

            strings.push(CsfStringEntryDto { value, extra });
            string_count += 1;
        }

        labels.push(CsfLabelDto { name, strings });
    }

    if alt_strw_count > 0 {
        warnings.push(format!(
            "Read {alt_strw_count} string record(s) using alternate 'RTSW' magic (will save as canonical 'WRTS')."
        ));
    }
    if string_count != header_string_count as usize {
        warnings.push(format!(
            "Header string count ({header_string_count}) does not match parsed string count ({string_count})."
        ));
    }
    if pos < bytes.len() {
        warnings.push(format!(
            "File contains {} trailing byte(s) after the last label record.",
            bytes.len() - pos
        ));
    }

    Ok(CsfDocumentDto {
        version,
        language_id,
        language_name: csf_language_name(language_id),
        label_count: labels.len(),
        string_count,
        extra_count,
        header_label_count,
        header_string_count,
        warnings,
        labels,
    })
}

/// Encodes a [`CsfDocumentInput`] into canonical binary Westwood CSF bytes.
///
/// Writes `"WRTS"` whenever `extra` is non-empty (`Some(s)` with `!s.is_empty()`),
/// and `" RTS"` otherwise. Unmappable CP1252 characters in label names or `extra` tags
/// are replaced with `'?'`.
pub fn write_csf_bytes(doc: &CsfDocumentInput) -> AmeResult<Vec<u8>> {
    let label_count_u32 = u32::try_from(doc.labels.len())
        .map_err(|_| AmeError::DecodeError("CSF label count exceeds u32::MAX.".to_string()))?;

    let mut total_strings: usize = 0;
    let mut est_bytes: usize = 24;
    for lbl in &doc.labels {
        total_strings = total_strings
            .checked_add(lbl.strings.len())
            .ok_or_else(|| AmeError::DecodeError("CSF total string count overflow.".to_string()))?;
        est_bytes = est_bytes.saturating_add(12 + lbl.name.len());
        for s in &lbl.strings {
            est_bytes = est_bytes.saturating_add(8 + s.value.len() * 2);
            if let Some(ex) = s.extra.as_deref().filter(|e| !e.is_empty()) {
                est_bytes = est_bytes.saturating_add(4 + ex.len());
            }
        }
    }
    let total_strings_u32 = u32::try_from(total_strings)
        .map_err(|_| AmeError::DecodeError("CSF string count exceeds u32::MAX.".to_string()))?;

    let mut out = Vec::with_capacity(est_bytes.min(MAX_CSF_BYTES as usize));
    out.extend_from_slice(CSF_HEADER_MAGIC);
    out.extend_from_slice(&doc.version.to_le_bytes());
    out.extend_from_slice(&label_count_u32.to_le_bytes());
    out.extend_from_slice(&total_strings_u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // reserved
    out.extend_from_slice(&doc.language_id.to_le_bytes());

    let mut utf16_buf: Vec<u16> = Vec::with_capacity(256);

    for lbl in &doc.labels {
        let num_strings_u32 = u32::try_from(lbl.strings.len()).map_err(|_| {
            AmeError::DecodeError(format!(
                "String variant count for label '{}' exceeds u32::MAX.",
                lbl.name
            ))
        })?;
        let (name_bytes, _) = encode_cp1252_lossy(&lbl.name);
        let name_len_u32 = u32::try_from(name_bytes.len()).map_err(|_| {
            AmeError::DecodeError(format!("Label name '{}' exceeds u32::MAX bytes.", lbl.name))
        })?;

        out.extend_from_slice(CSF_LABEL_MAGIC);
        out.extend_from_slice(&num_strings_u32.to_le_bytes());
        out.extend_from_slice(&name_len_u32.to_le_bytes());
        out.extend_from_slice(&name_bytes);

        for s in &lbl.strings {
            let extra_opt = s.extra.as_deref().filter(|e| !e.is_empty());
            out.extend_from_slice(if extra_opt.is_some() {
                CSF_STRW_MAGIC
            } else {
                CSF_STRING_MAGIC
            });

            utf16_buf.clear();
            utf16_buf.extend(s.value.encode_utf16());
            let unit_count_u32 = u32::try_from(utf16_buf.len()).map_err(|_| {
                AmeError::DecodeError(format!(
                    "String value in label '{}' exceeds u32::MAX UTF-16 code units.",
                    lbl.name
                ))
            })?;
            out.extend_from_slice(&unit_count_u32.to_le_bytes());
            for &unit in &utf16_buf {
                out.extend_from_slice(&(!unit).to_le_bytes());
            }

            if let Some(extra_str) = extra_opt {
                let (extra_bytes, _) = encode_cp1252_lossy(extra_str);
                let extra_len_u32 = u32::try_from(extra_bytes.len()).map_err(|_| {
                    AmeError::DecodeError(format!(
                        "Extra/sound tag in label '{}' exceeds u32::MAX bytes.",
                        lbl.name
                    ))
                })?;
                out.extend_from_slice(&extra_len_u32.to_le_bytes());
                out.extend_from_slice(&extra_bytes);
            }
        }
    }

    Ok(out)
}

/// Decodes text bytes stripping optional UTF-8 / UTF-16 BOM, falling back to CP1252 if non-UTF-8.
fn decode_text_input(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let body = &bytes[3..];
        return match std::str::from_utf8(body) {
            Ok(s) => s.to_string(),
            Err(_) => decode_cp1252(body),
        };
    }
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let payload = &bytes[2..];
        let mut units = Vec::with_capacity(payload.len() / 2);
        for pair in payload.chunks_exact(2) {
            units.push(u16::from_le_bytes([pair[0], pair[1]]));
        }
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let payload = &bytes[2..];
        let mut units = Vec::with_capacity(payload.len() / 2);
        for pair in payload.chunks_exact(2) {
            units.push(u16::from_be_bytes([pair[0], pair[1]]));
        }
        return String::from_utf16_lossy(&units);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => decode_cp1252(bytes),
    }
}

fn sniff_txt_is_structured(text: &str) -> bool {
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.len() >= 2 && line.starts_with('[') && line.ends_with(']') {
            return true;
        }
        if line.as_bytes().len() >= 6 && line.as_bytes()[..6].eq_ignore_ascii_case(b"value=") {
            return true;
        }
    }
    false
}

/// Auto-detects the CSF binary or text interchange format from file name extension and raw bytes.
pub fn detect_csf_format(filename: &str, bytes: &[u8]) -> CsfFormat {
    if bytes.len() >= 4 && &bytes[0..4] == CSF_HEADER_MAGIC {
        return CsfFormat::Csf;
    }

    let ext = filename
        .rsplit('.')
        .next()
        .filter(|_| filename.contains('.'))
        .map(|s| s.to_ascii_lowercase());

    match ext.as_deref() {
        Some("csf") => return CsfFormat::Csf,
        Some("json") => return CsfFormat::Json,
        Some("csv") => return CsfFormat::Csv,
        Some("tsv") => return CsfFormat::Tsv,
        Some("str") => return CsfFormat::Str,
        Some("txt") => {
            let text = decode_text_input(&bytes[..bytes.len().min(65_536)]);
            return if sniff_txt_is_structured(&text) {
                CsfFormat::Txt
            } else {
                CsfFormat::KeysTxt
            };
        }
        _ => {}
    }

    let sample = decode_text_input(&bytes[..bytes.len().min(65_536)]);
    let trimmed = sample.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') && trimmed.contains("\"name\"") {
        return CsfFormat::Json;
    }
    if sniff_txt_is_structured(&sample) {
        return CsfFormat::Txt;
    }

    let mut has_quoted = false;
    let mut has_end = false;
    let mut first_line: Option<&str> = None;
    for raw in sample.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') || line.starts_with("//")
        {
            continue;
        }
        if first_line.is_none() {
            first_line = Some(line);
        }
        if line.starts_with('"') {
            has_quoted = true;
        }
        if line.eq_ignore_ascii_case("END") {
            has_end = true;
        }
    }
    if has_quoted && has_end {
        return CsfFormat::Str;
    }
    if let Some(fl) = first_line {
        let low = fl.to_ascii_lowercase();
        if low.starts_with("label\t") || (fl.contains('\t') && !fl.contains(',')) {
            return CsfFormat::Tsv;
        }
        if low.starts_with("label,") || low.starts_with("label;") {
            return CsfFormat::Csv;
        }
    }

    CsfFormat::KeysTxt
}

// ---------------------------------------------------------------------------
// Structured Text (.txt) codec: [LABEL] / Value=... / Sound=...
// ---------------------------------------------------------------------------

fn escape_structured_txt_value(value: &str) -> String {
    value
        .replace("\r\n", "\\n")
        .replace('\n', "\\n")
        .replace('\r', "\\n")
}

fn unescape_structured_txt_value(raw: &str) -> String {
    raw.replace("\\n", "\r\n")
}

/// Exports labels in Structured Text (`.txt`) format (UTF-8 without BOM).
/// Multi-string labels emit consecutive `Value=` / optional `Sound=` lines inside the same `[LABEL]` block.
pub fn export_csf_txt(labels: &[CsfLabelDto]) -> String {
    let mut out = String::with_capacity(labels.len().saturating_mul(64));
    for lbl in labels {
        let _ = writeln!(out, "[{}]", lbl.name);
        for s in &lbl.strings {
            let escaped = escape_structured_txt_value(&s.value);
            let _ = writeln!(out, "Value={escaped}");
            if let Some(ex) = s.extra.as_deref().filter(|e| !e.is_empty()) {
                let _ = writeln!(out, "Sound={ex}");
            }
        }
        out.push('\n');
    }
    out
}

/// Parses Structured Text (`.txt`) blocks (`[LABEL]`, `Value=`, `Sound=` / `Extra=` alias).
///
/// Consecutive `Value=`/`Sound=` pairs inside a single `[LABEL]` block populate `strings`
/// as multi-string variants; repeated `[LABEL]` headers remain distinct entries so source
/// duplicates are accurately surfaced.
pub fn parse_csf_txt(text: &str) -> Vec<CsfLabelDto> {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut labels: Vec<CsfLabelDto> = Vec::new();
    let mut current: Option<CsfLabelDto> = None;

    let flush = |cur: &mut Option<CsfLabelDto>, out: &mut Vec<CsfLabelDto>| {
        if let Some(mut lbl) = cur.take() {
            if lbl.strings.is_empty() {
                lbl.strings.push(CsfStringEntryDto {
                    value: String::new(),
                    extra: None,
                });
            }
            out.push(lbl);
        }
    };

    for raw_line_full in clean.split('\n') {
        let raw_line = raw_line_full.strip_suffix('\r').unwrap_or(raw_line_full);
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with(';') || trimmed.starts_with('#') {
            continue;
        }

        if trimmed.len() >= 2 && trimmed.starts_with('[') && trimmed.ends_with(']') {
            flush(&mut current, &mut labels);
            let key_name = trimmed[1..trimmed.len() - 1].trim().to_string();
            current = Some(CsfLabelDto {
                name: key_name,
                strings: Vec::new(),
            });
            continue;
        }

        if let Some(lbl) = current.as_mut() {
            if let Some(eq_idx) = raw_line.find('=') {
                let field = raw_line[..eq_idx].trim();
                let rhs = &raw_line[eq_idx + 1..];
                if field.eq_ignore_ascii_case("value") {
                    lbl.strings.push(CsfStringEntryDto {
                        value: unescape_structured_txt_value(rhs),
                        extra: None,
                    });
                } else if field.eq_ignore_ascii_case("sound") || field.eq_ignore_ascii_case("extra")
                {
                    let extra_val = normalize_extra(Some(rhs.trim()));
                    if let Some(last) = lbl.strings.last_mut() {
                        if last.extra.is_none() {
                            last.extra = extra_val;
                        } else {
                            lbl.strings.push(CsfStringEntryDto {
                                value: String::new(),
                                extra: extra_val,
                            });
                        }
                    } else {
                        lbl.strings.push(CsfStringEntryDto {
                            value: String::new(),
                            extra: extra_val,
                        });
                    }
                }
            }
        }
    }

    flush(&mut current, &mut labels);
    labels
}

// ---------------------------------------------------------------------------
// Key Structure (.txt) codec: one label name per line
// ---------------------------------------------------------------------------

/// Exports only label names, one per line.
pub fn export_csf_keys_txt(labels: &[CsfLabelDto]) -> String {
    let mut out = String::with_capacity(labels.len().saturating_mul(24));
    for lbl in labels {
        let _ = writeln!(out, "{}", lbl.name);
    }
    out
}

/// Parses a one-label-per-line key list (ignoring blank lines and `;` / `#` comments).
pub fn parse_csf_keys_txt(text: &str) -> Vec<CsfLabelDto> {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut labels = Vec::new();
    for raw in clean.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        labels.push(CsfLabelDto {
            name: line.to_string(),
            strings: vec![CsfStringEntryDto {
                value: String::new(),
                extra: None,
            }],
        });
    }
    labels
}

// ---------------------------------------------------------------------------
// Streaming RFC 4180 CSV / TSV codec
// ---------------------------------------------------------------------------

fn escape_csv_field(field: &str, delimiter: char) -> String {
    if field.is_empty() {
        return String::new();
    }
    let needs_quotes = field.contains(delimiter)
        || field.contains('"')
        || field.contains('\n')
        || field.contains('\r');
    if !needs_quotes {
        return field.to_string();
    }
    let mut out = String::with_capacity(field.len() + 4);
    out.push('"');
    for ch in field.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

/// Exports labels as RFC 4180 CSV/TSV with header `Label,Value,Sound` (using `delimiter`).
pub fn export_csf_delimited(labels: &[CsfLabelDto], delimiter: char) -> String {
    let mut out = String::with_capacity(32 + labels.len().saturating_mul(64));
    let _ = writeln!(out, "Label{delimiter}Value{delimiter}Sound");
    for lbl in labels {
        let name_esc = escape_csv_field(&lbl.name, delimiter);
        if lbl.strings.is_empty() {
            let _ = writeln!(out, "{name_esc}{delimiter}{delimiter}");
        } else {
            for s in &lbl.strings {
                let val_esc = escape_csv_field(&s.value, delimiter);
                let extra_esc =
                    escape_csv_field(s.extra.as_deref().unwrap_or(""), delimiter);
                let _ = writeln!(out, "{name_esc}{delimiter}{val_esc}{delimiter}{extra_esc}");
            }
        }
    }
    out
}

fn detect_delimited_separator(text: &str) -> char {
    let mut commas = 0usize;
    let mut semis = 0usize;
    let mut tabs = 0usize;
    let mut in_quotes = false;
    let mut first_line = String::new();

    for ch in text.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && (ch == '\n' || ch == '\r') {
            if !first_line.trim().is_empty() {
                break;
            }
            continue;
        }
        if !in_quotes {
            match ch {
                ',' => commas += 1,
                ';' => semis += 1,
                '\t' => tabs += 1,
                _ => {}
            }
        }
        if first_line.len() < 128 {
            first_line.push(ch);
        }
    }

    let low = first_line.trim_start().to_ascii_lowercase();
    if low.starts_with("label\t") {
        return '\t';
    }
    if low.starts_with("label;") {
        return ';';
    }
    if low.starts_with("label,") {
        return ',';
    }
    if tabs > commas && tabs >= semis {
        '\t'
    } else if semis > commas && semis > tabs {
        ';'
    } else {
        ','
    }
}

/// Parses RFC 4180 CSV/TSV records preserving multiline quoted cells and `""` escapes.
///
/// Consecutive rows carrying the exact same label name fold into multi-string variants of that
/// label (matching [`export_csf_delimited`]), while non-consecutive repeated keys stay separate
/// so duplicate detection reports them accurately.
pub fn parse_csf_delimited(
    text: &str,
    explicit_delimiter: Option<char>,
) -> (Vec<CsfLabelDto>, Vec<String>) {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let delimiter = explicit_delimiter.unwrap_or_else(|| detect_delimited_separator(clean));
    let mut warnings = Vec::new();

    let mut records: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut field_started = false;

    let mut chars = clean.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
        } else if ch == '"' && !field_started {
            in_quotes = true;
            field_started = true;
        } else if ch == delimiter {
            row.push(std::mem::take(&mut field));
            field_started = false;
        } else if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            records.push(std::mem::take(&mut row));
            field_started = false;
        } else if ch == '\n' {
            row.push(std::mem::take(&mut field));
            records.push(std::mem::take(&mut row));
            field_started = false;
        } else {
            field.push(ch);
            field_started = true;
        }
    }

    if in_quotes {
        warnings.push("CSV/TSV ended with an unclosed quoted field.".to_string());
    }
    if field_started || !row.is_empty() {
        row.push(field);
        records.push(row);
    }

    let mut start_idx = 0usize;
    if let Some(first) = records.first() {
        let c0 = first.first().map(|s| s.trim()).unwrap_or("");
        let c1 = first.get(1).map(|s| s.trim()).unwrap_or("");
        if c0.eq_ignore_ascii_case("label")
            || (c0.eq_ignore_ascii_case("key")
                && (c1.eq_ignore_ascii_case("value") || c1.eq_ignore_ascii_case("text")))
        {
            start_idx = 1;
        }
    }

    let mut labels: Vec<CsfLabelDto> = Vec::new();
    for cols in records.into_iter().skip(start_idx) {
        if cols.is_empty() || (cols.len() == 1 && cols[0].trim().is_empty()) {
            continue;
        }
        let name = cols[0].clone();
        let value = cols.get(1).cloned().unwrap_or_default();
        let extra = cols
            .get(2)
            .and_then(|s| normalize_extra(Some(s.as_str())));

        let entry = CsfStringEntryDto { value, extra };
        if let Some(prev) = labels.last_mut() {
            if !name.is_empty() && prev.name == name {
                prev.strings.push(entry);
                continue;
            }
        }
        labels.push(CsfLabelDto {
            name,
            strings: vec![entry],
        });
    }

    (labels, warnings)
}

// ---------------------------------------------------------------------------
// JSON codec (structured & flat map)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct CsfJsonStringOut<'a> {
    value: &'a str,
    sound: Option<&'a str>,
}

#[derive(Serialize)]
struct CsfJsonLabelOut<'a> {
    name: &'a str,
    strings: Vec<CsfJsonStringOut<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CsfJsonDocOut<'a> {
    version: u32,
    language: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    language_id: Option<u32>,
    labels: Vec<CsfJsonLabelOut<'a>>,
}

/// Exports a CSF document using the canonical JSON schema:
/// `{ "version": 3, "language": "EnglishUS", "labels": [{ "name": "...", "strings": [{ "value": "...", "sound": null }] }] }`.
/// Includes `languageId` when `language` is `"Unknown"` so custom numeric IDs round-trip losslessly.
pub fn export_csf_json(doc: &CsfDocumentInput) -> AmeResult<String> {
    let lang_name = csf_language_json_name(doc.language_id);
    let payload = CsfJsonDocOut {
        version: doc.version,
        language: lang_name,
        language_id: (lang_name == "Unknown").then_some(doc.language_id),
        labels: doc
            .labels
            .iter()
            .map(|lbl| CsfJsonLabelOut {
                name: &lbl.name,
                strings: lbl
                    .strings
                    .iter()
                    .map(|s| CsfJsonStringOut {
                        value: &s.value,
                        sound: s.extra.as_deref().filter(|e| !e.is_empty()),
                    })
                    .collect(),
            })
            .collect(),
    };
    serde_json::to_string_pretty(&payload)
        .map_err(|e| AmeError::DecodeError(format!("Failed to serialize CSF JSON: {e}")))
}

fn parse_json_language(obj: &serde_json::Map<String, serde_json::Value>) -> u32 {
    if let Some(val) = obj.get("language") {
        if let Some(s) = val.as_str() {
            let parsed = parse_csf_language_json_name(s);
            if s.eq_ignore_ascii_case("unknown") {
                if let Some(id_val) = obj.get("languageId") {
                    if let Some(i) = id_val.as_i64() {
                        return (i as i32) as u32;
                    }
                    if let Some(u) = id_val.as_u64() {
                        return u as u32;
                    }
                }
            }
            return parsed;
        }
        if let Some(i) = val.as_i64() {
            return (i as i32) as u32;
        }
        if let Some(u) = val.as_u64() {
            return u as u32;
        }
    }
    if let Some(id_val) = obj.get("languageId") {
        if let Some(i) = id_val.as_i64() {
            return (i as i32) as u32;
        }
        if let Some(u) = id_val.as_u64() {
            return u as u32;
        }
    }
    0
}

fn parse_json_label_array(
    arr: &[serde_json::Value],
    warnings: &mut Vec<String>,
) -> Vec<CsfLabelDto> {
    let mut labels = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            warnings.push(format!("Skipped non-object label entry at index {idx}."));
            continue;
        };
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let mut strings = Vec::new();
        if let Some(str_arr) = obj.get("strings").and_then(|v| v.as_array()) {
            for s_item in str_arr {
                if let Some(so) = s_item.as_object() {
                    let value = so
                        .get("value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let sound_raw = so
                        .get("sound")
                        .or_else(|| so.get("extra"))
                        .and_then(|v| v.as_str());
                    strings.push(CsfStringEntryDto {
                        value,
                        extra: normalize_extra(sound_raw),
                    });
                } else if let Some(s_str) = s_item.as_str() {
                    strings.push(CsfStringEntryDto {
                        value: s_str.to_string(),
                        extra: None,
                    });
                }
            }
        } else if let Some(single_val) = obj.get("value").and_then(|v| v.as_str()) {
            let sound_raw = obj
                .get("sound")
                .or_else(|| obj.get("extra"))
                .and_then(|v| v.as_str());
            strings.push(CsfStringEntryDto {
                value: single_val.to_string(),
                extra: normalize_extra(sound_raw),
            });
        }

        labels.push(CsfLabelDto { name, strings });
    }
    labels
}

/// Parses structured CSF JSON (`{ version, language, labels: [...] }`), a flat key-value JSON map
/// (`{ "KEY": "Value" }`), or a top-level array of label objects.
pub fn parse_csf_json(text: &str) -> AmeResult<(u32, u32, Vec<CsfLabelDto>, Vec<String>)> {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let root: serde_json::Value = serde_json::from_str(clean)
        .map_err(|e| AmeError::DecodeError(format!("Invalid CSF JSON: {e}")))?;
    let mut warnings = Vec::new();

    match root {
        serde_json::Value::Object(obj) => {
            if let Some(labels_val) = obj.get("labels").and_then(|v| v.as_array()) {
                let version = obj
                    .get("version")
                    .and_then(|v| v.as_u64())
                    .map(|v| v as u32)
                    .unwrap_or(CSF_DEFAULT_VERSION);
                let language_id = parse_json_language(&obj);
                let labels = parse_json_label_array(labels_val, &mut warnings);
                Ok((version, language_id, labels, warnings))
            } else {
                // Flat { "KEY": "Value" } (or { "KEY": { "value": "...", "sound": "..." } }) map
                let mut labels = Vec::with_capacity(obj.len());
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        labels.push(CsfLabelDto {
                            name: k,
                            strings: vec![CsfStringEntryDto {
                                value: s.to_string(),
                                extra: None,
                            }],
                        });
                    } else if let Some(entry_obj) = v.as_object() {
                        let value = entry_obj
                            .get("value")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let sound_raw = entry_obj
                            .get("sound")
                            .or_else(|| entry_obj.get("extra"))
                            .and_then(|x| x.as_str());
                        labels.push(CsfLabelDto {
                            name: k,
                            strings: vec![CsfStringEntryDto {
                                value,
                                extra: normalize_extra(sound_raw),
                            }],
                        });
                    } else if v.is_null() {
                        labels.push(CsfLabelDto {
                            name: k,
                            strings: vec![CsfStringEntryDto {
                                value: String::new(),
                                extra: None,
                            }],
                        });
                    } else {
                        warnings.push(format!(
                            "Skipped non-string JSON property '{k}' in flat map import."
                        ));
                    }
                }
                Ok((CSF_DEFAULT_VERSION, 0, labels, warnings))
            }
        }
        serde_json::Value::Array(arr) => {
            let labels = parse_json_label_array(&arr, &mut warnings);
            Ok((CSF_DEFAULT_VERSION, 0, labels, warnings))
        }
        _ => Err(AmeError::DecodeError(
            "CSF JSON root must be an object or an array of label objects.".to_string(),
        )),
    }
}

// ---------------------------------------------------------------------------
// Engine .STR codec: LABEL_NAME / "Text\nLine 2" / END
// ---------------------------------------------------------------------------

fn escape_str_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("\\n");
            }
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}

/// Exports labels in classic `LABEL_NAME` / `"Text\nLine 2"` / `END` `.str` format.
pub fn export_csf_str(labels: &[CsfLabelDto]) -> String {
    let mut out = String::with_capacity(labels.len().saturating_mul(64));
    for lbl in labels {
        let _ = writeln!(out, "{}", lbl.name);
        for s in &lbl.strings {
            let _ = writeln!(out, "\"{}\"", escape_str_literal(&s.value));
        }
        out.push_str("END\n\n");
    }
    out
}

/// Parses `LABEL_NAME` / `"Text\nLine 2"` / `END` `.str` blocks, supporting escape sequences
/// (`\"`, `\\`, `\n`, `\r`, `\t`), literal multiline quoted strings, multi-string variants,
/// and `//` / `;` / `#` comments outside quotes.
pub fn parse_csf_str(text: &str) -> (Vec<CsfLabelDto>, Vec<String>) {
    let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let mut labels: Vec<CsfLabelDto> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let mut current: Option<CsfLabelDto> = None;
    let mut chars = clean.chars().peekable();

    while let Some(&ch) = chars.peek() {
        if ch.is_whitespace() {
            chars.next();
            continue;
        }
        // Skip line comments outside quoted strings
        if ch == ';' || ch == '#' {
            for c in chars.by_ref() {
                if c == '\n' {
                    break;
                }
            }
            continue;
        }
        if ch == '/' {
            let mut look = chars.clone();
            look.next();
            if look.peek() == Some(&'/') {
                for c in chars.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
                continue;
            }
        }

        if ch == '"' {
            chars.next(); // consume opening quote
            let mut val = String::new();
            let mut closed = false;
            while let Some(c) = chars.next() {
                if c == '\\' {
                    match chars.next() {
                        Some('n') => val.push('\n'),
                        Some('r') => val.push('\r'),
                        Some('t') => val.push('\t'),
                        Some('"') => val.push('"'),
                        Some('\\') => val.push('\\'),
                        Some(other) => {
                            val.push('\\');
                            val.push(other);
                        }
                        None => break,
                    }
                } else if c == '"' {
                    closed = true;
                    break;
                } else {
                    val.push(c);
                }
            }
            if !closed {
                warnings.push("STR file ended with an unclosed quoted string.".to_string());
            }
            if let Some(lbl) = current.as_mut() {
                lbl.strings.push(CsfStringEntryDto {
                    value: val,
                    extra: None,
                });
            } else {
                warnings.push("Ignored stray quoted string outside any LABEL...END block.".to_string());
            }
            continue;
        }

        // Read unquoted line token up to newline or inline '//' comment
        let mut line = String::new();
        while let Some(c) = chars.next() {
            if c == '\n' {
                break;
            }
            if c == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                break;
            }
            line.push(c);
        }
        let without_comment = match line.find("//") {
            Some(pos) => &line[..pos],
            None => &line,
        };
        let token = without_comment.trim();
        if token.is_empty() {
            continue;
        }

        if token.eq_ignore_ascii_case("END") {
            if let Some(lbl) = current.take() {
                labels.push(lbl);
            }
        } else {
            if let Some(prev) = current.take() {
                warnings.push(format!(
                    "STR block '{}' was missing an 'END' terminator before '{}'.",
                    prev.name, token
                ));
                labels.push(prev);
            }
            current = Some(CsfLabelDto {
                name: token.to_string(),
                strings: Vec::new(),
            });
        }
    }

    if let Some(dangling) = current.take() {
        warnings.push(format!(
            "STR block '{}' reached end of file without an 'END' terminator.",
            dangling.name
        ));
        labels.push(dangling);
    }

    (labels, warnings)
}

// ---------------------------------------------------------------------------
// Unified Import / Export Dispatchers
// ---------------------------------------------------------------------------

/// Parses bytes in either `format_override` or auto-detected [`CsfFormat`].
/// Returns `(detected_format, version, language_id, labels, warnings)`.
pub fn parse_csf_import_bytes(
    filename: &str,
    bytes: &[u8],
    format_override: Option<CsfFormat>,
) -> AmeResult<(CsfFormat, u32, u32, Vec<CsfLabelDto>, Vec<String>)> {
    if (bytes.len() as u64) > MAX_CSF_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Import file size ({} bytes) exceeds maximum limit ({MAX_CSF_BYTES} bytes).",
            bytes.len()
        )));
    }
    let fmt = format_override.unwrap_or_else(|| detect_csf_format(filename, bytes));
    match fmt {
        CsfFormat::Csf => {
            let doc = parse_csf_bytes(bytes)?;
            Ok((fmt, doc.version, doc.language_id, doc.labels, doc.warnings))
        }
        CsfFormat::Txt => {
            let text = decode_text_input(bytes);
            Ok((fmt, CSF_DEFAULT_VERSION, 0, parse_csf_txt(&text), Vec::new()))
        }
        CsfFormat::KeysTxt => {
            let text = decode_text_input(bytes);
            Ok((
                fmt,
                CSF_DEFAULT_VERSION,
                0,
                parse_csf_keys_txt(&text),
                Vec::new(),
            ))
        }
        CsfFormat::Csv => {
            let text = decode_text_input(bytes);
            let (labels, warnings) = parse_csf_delimited(&text, None);
            Ok((fmt, CSF_DEFAULT_VERSION, 0, labels, warnings))
        }
        CsfFormat::Tsv => {
            let text = decode_text_input(bytes);
            let (labels, warnings) = parse_csf_delimited(&text, Some('\t'));
            Ok((fmt, CSF_DEFAULT_VERSION, 0, labels, warnings))
        }
        CsfFormat::Json => {
            let text = decode_text_input(bytes);
            let (ver, lang, labels, warnings) = parse_csf_json(&text)?;
            Ok((fmt, ver, lang, labels, warnings))
        }
        CsfFormat::Str => {
            let text = decode_text_input(bytes);
            let (labels, warnings) = parse_csf_str(&text);
            Ok((fmt, CSF_DEFAULT_VERSION, 0, labels, warnings))
        }
    }
}

/// Serializes `doc` to bytes in the requested [`CsfFormat`] (UTF-8 without BOM for text formats).
pub fn export_csf_to_bytes(
    doc: &CsfDocumentInput,
    format: CsfFormat,
    csv_delimiter: Option<char>,
) -> AmeResult<Vec<u8>> {
    match format {
        CsfFormat::Csf => write_csf_bytes(doc),
        CsfFormat::Txt => Ok(export_csf_txt(&doc.labels).into_bytes()),
        CsfFormat::KeysTxt => Ok(export_csf_keys_txt(&doc.labels).into_bytes()),
        CsfFormat::Csv => Ok(export_csf_delimited(&doc.labels, csv_delimiter.unwrap_or(',')).into_bytes()),
        CsfFormat::Tsv => Ok(export_csf_delimited(&doc.labels, '\t').into_bytes()),
        CsfFormat::Json => Ok(export_csf_json(doc)?.into_bytes()),
        CsfFormat::Str => Ok(export_csf_str(&doc.labels).into_bytes()),
    }
}

/// Builds a filtered copy of `doc` containing only the valid `selected_indices` (if provided).
#[allow(dead_code)]
pub fn filter_csf_document_indices(
    doc: &CsfDocumentInput,
    selected_indices: Option<&[usize]>,
) -> CsfDocumentInput {
    let labels = match selected_indices {
        Some(indices) => {
            let mut seen = HashSet::with_capacity(indices.len());
            let mut out = Vec::with_capacity(indices.len());
            for &idx in indices {
                if idx < doc.labels.len() && seen.insert(idx) {
                    out.push(doc.labels[idx].clone());
                }
            }
            out
        }
        None => doc.labels.clone(),
    };
    CsfDocumentInput {
        version: doc.version,
        language_id: doc.language_id,
        labels,
    }
}

// ---------------------------------------------------------------------------
// Import Diff Preview & Document Diff Engine
// ---------------------------------------------------------------------------

fn strings_values_equal(a: &[CsfStringEntryDto], b: &[CsfStringEntryDto]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(sa, sb)| sa.value == sb.value)
}

fn strings_extras_equal(a: &[CsfStringEntryDto], b: &[CsfStringEntryDto]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(sa, sb)| {
        normalize_extra(sa.extra.as_deref()) == normalize_extra(sb.extra.as_deref())
    })
}

fn strings_fully_equal(a: &[CsfStringEntryDto], b: &[CsfStringEntryDto]) -> bool {
    strings_values_equal(a, b) && strings_extras_equal(a, b)
}

/// Compares `imported` labels against `current` (case-insensitive key match), honoring
/// `content_mode` (`all`, `keys`, `text`, `sound`) and reporting internal source duplicates.
pub fn compare_csf_import(
    current: &[CsfLabelDto],
    imported: &[CsfLabelDto],
    detected_format: CsfFormat,
    source_name: String,
    warnings: Vec<String>,
    content_mode: CsfImportContentMode,
) -> CsfImportPreviewResult {
    let mut current_map: HashMap<String, &CsfLabelDto> = HashMap::with_capacity(current.len());
    for lbl in current {
        current_map
            .entry(lbl.name.to_ascii_lowercase())
            .or_insert(lbl);
    }

    let mut source_counts: HashMap<String, usize> = HashMap::with_capacity(imported.len());
    for lbl in imported {
        *source_counts
            .entry(lbl.name.to_ascii_lowercase())
            .or_insert(0) += 1;
    }

    let mut dup_seen: HashSet<String> = HashSet::new();
    let mut source_duplicate_keys: Vec<String> = Vec::new();
    for lbl in imported {
        let lower = lbl.name.to_ascii_lowercase();
        if source_counts.get(&lower).copied().unwrap_or(0) > 1 && dup_seen.insert(lower) {
            source_duplicate_keys.push(lbl.name.clone());
        }
    }

    let mut items = Vec::with_capacity(imported.len());
    let mut new_count = 0usize;
    let mut changed_count = 0usize;
    let mut identical_count = 0usize;

    for imp in imported {
        let lower = imp.name.to_ascii_lowercase();
        let dup_count = source_counts.get(&lower).copied().unwrap_or(1);
        let imp_val = first_value(imp);
        let imp_extra = first_extra(imp);
        let imp_strings: Vec<CsfStringEntryDto> = imp.strings.iter().map(normalize_entry).collect();

        if let Some(cur) = current_map.get(&lower) {
            let cur_val = first_value(cur);
            let cur_extra = first_extra(cur);
            let is_changed = match content_mode {
                CsfImportContentMode::Keys => false,
                CsfImportContentMode::Text => !strings_values_equal(&cur.strings, &imp_strings),
                CsfImportContentMode::Sound => !strings_extras_equal(&cur.strings, &imp_strings),
                CsfImportContentMode::All => !strings_fully_equal(&cur.strings, &imp_strings),
            };
            let status = if is_changed {
                changed_count += 1;
                "changed"
            } else {
                identical_count += 1;
                "identical"
            };
            items.push(CsfImportDiffItem {
                key: imp.name.clone(),
                status: status.to_string(),
                source_duplicate_count: dup_count,
                current_value: Some(cur_val),
                current_extra: cur_extra,
                imported_value: imp_val,
                imported_extra: imp_extra,
                imported_strings: imp_strings,
            });
        } else {
            new_count += 1;
            items.push(CsfImportDiffItem {
                key: imp.name.clone(),
                status: "new".to_string(),
                source_duplicate_count: dup_count,
                current_value: None,
                current_extra: None,
                imported_value: imp_val,
                imported_extra: imp_extra,
                imported_strings: imp_strings,
            });
        }
    }

    CsfImportPreviewResult {
        detected_format,
        source_name,
        total_parsed_labels: imported.len(),
        source_duplicate_keys,
        new_count,
        changed_count,
        identical_count,
        warnings,
        items,
    }
}

/// Compares `current` (`A`) against `other` (`B`) case-insensitively, preserving `A` key order
/// followed by keys newly present in `B`.
pub fn diff_csf_documents(
    current: &[CsfLabelDto],
    other: &CsfDocumentDto,
    other_name: String,
) -> CsfDiffResultDto {
    let mut map_a: HashMap<String, &CsfLabelDto> = HashMap::with_capacity(current.len());
    let mut map_b: HashMap<String, &CsfLabelDto> = HashMap::with_capacity(other.labels.len());
    let mut key_order: Vec<(String, String)> = Vec::with_capacity(current.len() + other.labels.len());
    let mut seen: HashSet<String> = HashSet::new();

    for lbl in current {
        let lower = lbl.name.to_ascii_lowercase();
        map_a.entry(lower.clone()).or_insert(lbl);
        if seen.insert(lower.clone()) {
            key_order.push((lower, lbl.name.clone()));
        }
    }
    for lbl in &other.labels {
        let lower = lbl.name.to_ascii_lowercase();
        map_b.entry(lower.clone()).or_insert(lbl);
        if seen.insert(lower.clone()) {
            key_order.push((lower, lbl.name.clone()));
        }
    }

    let mut items = Vec::with_capacity(key_order.len());
    let mut added_count = 0usize;
    let mut modified_count = 0usize;
    let mut removed_count = 0usize;
    let mut unchanged_count = 0usize;

    for (lower, display_key) in key_order {
        let a_opt = map_a.get(&lower).copied();
        let b_opt = map_b.get(&lower).copied();

        match (a_opt, b_opt) {
            (None, Some(b)) => {
                added_count += 1;
                items.push(CsfDiffItemDto {
                    key: display_key,
                    status: "added".to_string(),
                    value_a: None,
                    extra_a: None,
                    value_b: Some(first_value(b)),
                    extra_b: first_extra(b),
                    strings_b: b.strings.iter().map(normalize_entry).collect(),
                });
            }
            (Some(a), None) => {
                removed_count += 1;
                items.push(CsfDiffItemDto {
                    key: display_key,
                    status: "removed".to_string(),
                    value_a: Some(first_value(a)),
                    extra_a: first_extra(a),
                    value_b: None,
                    extra_b: None,
                    strings_b: Vec::new(),
                });
            }
            (Some(a), Some(b)) => {
                let strings_b: Vec<CsfStringEntryDto> =
                    b.strings.iter().map(normalize_entry).collect();
                let status = if strings_fully_equal(&a.strings, &strings_b) {
                    unchanged_count += 1;
                    "unchanged"
                } else {
                    modified_count += 1;
                    "modified"
                };
                items.push(CsfDiffItemDto {
                    key: display_key,
                    status: status.to_string(),
                    value_a: Some(first_value(a)),
                    extra_a: first_extra(a),
                    value_b: Some(first_value(b)),
                    extra_b: first_extra(b),
                    strings_b,
                });
            }
            (None, None) => {}
        }
    }

    CsfDiffResultDto {
        other_name,
        other_version: other.version,
        other_language_name: other.language_name.clone(),
        added_count,
        modified_count,
        removed_count,
        unchanged_count,
        items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s_entry(val: &str, extra: Option<&str>) -> CsfStringEntryDto {
        CsfStringEntryDto {
            value: val.to_string(),
            extra: extra.map(|e| e.to_string()),
        }
    }

    #[test]
    fn binary_v2_v3_neutral_rtsw_multistring_zerostring_and_duplicates() {
        let input = CsfDocumentInput {
            version: 3,
            language_id: CSF_LANG_NEUTRAL,
            labels: vec![
                CsfLabelDto {
                    name: "NAME:E1".to_string(),
                    strings: vec![s_entry("G.I. — Línea 1\r\nLínea 2 €", Some("G_SELECT"))],
                },
                CsfLabelDto {
                    name: "MULTI:VOX".to_string(),
                    strings: vec![
                        s_entry("Variant A", None),
                        s_entry("Variant B", Some("VOX_B")),
                    ],
                },
                CsfLabelDto {
                    name: "ZERO:EMPTY".to_string(),
                    strings: Vec::new(),
                },
                // Duplicate label preserved losslessly
                CsfLabelDto {
                    name: "NAME:E1".to_string(),
                    strings: vec![s_entry("Duplicate GI", Some(""))],
                },
            ],
        };

        let mut bin = write_csf_bytes(&input).expect("write csf v3");
        assert_eq!(&bin[0..4], b" FSC");

        let parsed = parse_csf_bytes(&bin).expect("parse csf v3");
        assert_eq!(parsed.version, 3);
        assert_eq!(parsed.language_id, 0xFFFF_FFFF);
        assert_eq!(parsed.language_name, "Language Neutral (Ares)");
        assert_eq!(parsed.label_count, 4);
        assert_eq!(parsed.string_count, 4);
        assert_eq!(parsed.extra_count, 2);
        assert!(parsed.warnings.is_empty());
        assert_eq!(parsed.labels[0].strings[0].value, "G.I. — Línea 1\r\nLínea 2 €");
        assert_eq!(parsed.labels[0].strings[0].extra.as_deref(), Some("G_SELECT"));
        assert_eq!(parsed.labels[1].strings.len(), 2);
        assert!(parsed.labels[2].strings.is_empty());
        // Empty extra "" was normalized to " RTS" -> None
        assert_eq!(parsed.labels[3].strings[0].extra, None);

        // Patch first "WRTS" magic to alternate "RTSW" and bump header string count to verify warning
        let wrts_pos = bin
            .windows(4)
            .position(|w| w == b"WRTS")
            .expect("WRTS present");
        bin[wrts_pos..wrts_pos + 4].copy_from_slice(b"RTSW");
        bin[12..16].copy_from_slice(&99u32.to_le_bytes());
        bin[4..8].copy_from_slice(&2u32.to_le_bytes()); // v2
        let parsed_alt = parse_csf_bytes(&bin).expect("parse csf v2 + RTSW");
        assert_eq!(parsed_alt.version, 2);
        assert_eq!(parsed_alt.header_string_count, 99);
        assert_eq!(parsed_alt.string_count, 4);
        assert_eq!(
            parsed_alt.labels[0].strings[0].extra.as_deref(),
            Some("G_SELECT")
        );
        assert_eq!(parsed_alt.warnings.len(), 2);

        // Verify canonical re-encode replaces RTSW with WRTS
        let reencoded = write_csf_bytes(&CsfDocumentInput {
            version: parsed_alt.version,
            language_id: parsed_alt.language_id,
            labels: parsed_alt.labels,
        })
        .expect("reencode");
        assert!(reencoded.windows(4).all(|w| w != b"RTSW"));
        assert!(reencoded.windows(4).any(|w| w == b"WRTS"));
    }

    #[test]
    fn cp1252_roundtrip_and_lossy_replacement() {
        let sample = "CAFÉ_€_Š_™";
        assert!(is_valid_cp1252(sample));
        let (enc, rep) = encode_cp1252_lossy(sample);
        assert_eq!(rep, 0);
        assert_eq!(decode_cp1252(&enc), sample);

        let unmappable = "TAG_日本語";
        assert!(!is_valid_cp1252(unmappable));
        let (enc2, rep2) = encode_cp1252_lossy(unmappable);
        assert_eq!(rep2, 3);
        assert_eq!(decode_cp1252(&enc2), "TAG_???");
    }

    #[test]
    fn txt_and_keys_txt_roundtrip_with_extra_alias_and_multistring() {
        let labels = vec![
            CsfLabelDto {
                name: "GUI:OK".to_string(),
                strings: vec![s_entry("Line 1\r\nLine 2 ", Some("UI_CLICK"))],
            },
            CsfLabelDto {
                name: "VOX:MULTI".to_string(),
                strings: vec![s_entry("First", None), s_entry("Second", Some("SFX2"))],
            },
        ];
        let txt = export_csf_txt(&labels);
        assert_eq!(detect_csf_format("strings.txt", txt.as_bytes()), CsfFormat::Txt);
        let parsed = parse_csf_txt(&format!("\u{FEFF}; header comment\n# hash comment\n{txt}"));
        assert_eq!(parsed, labels);

        // Accept Extra= alias and repeated [KEY] blocks
        let alias_txt = "[K1]\nValue=Hello\\nWorld\nExtra=SND1\n\n[K1]\nValue=Dup\n";
        let alias_parsed = parse_csf_txt(alias_txt);
        assert_eq!(alias_parsed.len(), 2);
        assert_eq!(alias_parsed[0].strings[0].value, "Hello\r\nWorld");
        assert_eq!(alias_parsed[0].strings[0].extra.as_deref(), Some("SND1"));

        let keys = export_csf_keys_txt(&labels);
        assert_eq!(
            detect_csf_format("skeleton.txt", keys.as_bytes()),
            CsfFormat::KeysTxt
        );
        let keys_parsed = parse_csf_keys_txt(&format!("; comment\n{keys}\n# ignore\n"));
        assert_eq!(keys_parsed.len(), 2);
        assert_eq!(keys_parsed[0].name, "GUI:OK");
        assert_eq!(keys_parsed[0].strings[0].value, "");
    }

    #[test]
    fn rfc4180_csv_tsv_multiline_and_semicolon_autodetect() {
        let labels = vec![
            CsfLabelDto {
                name: "DESC:TANK".to_string(),
                strings: vec![s_entry("Heavy \"Armored\"\nLine 2, fast", Some("TANK_SND"))],
            },
            CsfLabelDto {
                name: "MULTI:ITEM".to_string(),
                strings: vec![s_entry("One", None), s_entry("Two", Some("S2"))],
            },
        ];

        let csv = export_csf_delimited(&labels, ',');
        let (parsed_csv, w_csv) = parse_csf_delimited(&csv, None);
        assert!(w_csv.is_empty());
        assert_eq!(parsed_csv, labels);

        let tsv = export_csf_delimited(&labels, '\t');
        let (parsed_tsv, w_tsv) = parse_csf_delimited(&tsv, Some('\t'));
        assert!(w_tsv.is_empty());
        assert_eq!(parsed_tsv, labels);

        let semi = "Label;Value;Sound\nNAME:A;\"Hola;\nmundo\";SND_A\n";
        let (parsed_semi, w_semi) = parse_csf_delimited(semi, None);
        assert!(w_semi.is_empty());
        assert_eq!(parsed_semi.len(), 1);
        assert_eq!(parsed_semi[0].strings[0].value, "Hola;\nmundo");
        assert_eq!(parsed_semi[0].strings[0].extra.as_deref(), Some("SND_A"));
    }

    #[test]
    fn json_structured_flat_and_str_roundtrips() {
        let doc = CsfDocumentInput {
            version: 3,
            language_id: 4, // Spanish
            labels: vec![
                CsfLabelDto {
                    name: "NAME:APOC".to_string(),
                    strings: vec![s_entry("Apocalypse \"Tank\"\nHeavy", None)],
                },
                CsfLabelDto {
                    name: "NAME:KIROV".to_string(),
                    strings: vec![s_entry("Kirov Reporting", Some("KIROV_REP"))],
                },
            ],
        };
        let json = export_csf_json(&doc).expect("export json");
        assert!(json.contains("\"language\": \"Spanish\""));
        assert!(json.contains("\"sound\": null"));
        let (ver, lang, parsed, warns) = parse_csf_json(&json).expect("parse structured json");
        assert_eq!(ver, 3);
        assert_eq!(lang, 4);
        assert!(warns.is_empty());
        assert_eq!(parsed, doc.labels);

        // Flat map JSON import
        let flat = r#"{ "KEY_ONE": "Value 1", "KEY_TWO": "Value 2" }"#;
        let (_, _, flat_labels, flat_warns) = parse_csf_json(flat).expect("parse flat json");
        assert!(flat_warns.is_empty());
        assert_eq!(flat_labels.len(), 2);

        // Neutral language enum roundtrip
        assert_eq!(csf_language_json_name(CSF_LANG_NEUTRAL), "LanguageNeutral");
        assert_eq!(parse_csf_language_json_name("LanguageNeutral"), CSF_LANG_NEUTRAL);
        assert_eq!(csf_language_name(42), "Custom (42)");

        // Engine .STR roundtrip
        let str_text = export_csf_str(&doc.labels);
        let (str_labels, str_warns) = parse_csf_str(&format!("// comment\n{str_text}"));
        assert!(str_warns.is_empty());
        assert_eq!(str_labels.len(), 2);
        assert_eq!(str_labels[0].strings[0].value, "Apocalypse \"Tank\"\nHeavy");
        assert_eq!(str_labels[1].strings[0].value, "Kirov Reporting");
    }

    #[test]
    fn import_diff_content_modes_and_document_diff_engine() {
        let current = vec![
            CsfLabelDto {
                name: "K_TEXT".to_string(),
                strings: vec![s_entry("Old", Some("SFX"))],
            },
            CsfLabelDto {
                name: "K_SOUND".to_string(),
                strings: vec![s_entry("Same", Some("OLD_SFX"))],
            },
            CsfLabelDto {
                name: "K_ONLY_A".to_string(),
                strings: vec![s_entry("Removed soon", None)],
            },
        ];
        let imported = vec![
            CsfLabelDto {
                name: "k_text".to_string(),
                strings: vec![s_entry("New", Some("SFX"))],
            },
            CsfLabelDto {
                name: "K_SOUND".to_string(),
                strings: vec![s_entry("Same", Some("NEW_SFX"))],
            },
            CsfLabelDto {
                name: "K_NEW".to_string(),
                strings: vec![s_entry("Brand new", None)],
            },
            CsfLabelDto {
                name: "k_new".to_string(),
                strings: vec![s_entry("Dup new", None)],
            },
        ];

        let prev_all = compare_csf_import(
            &current,
            &imported,
            CsfFormat::Txt,
            "patch.txt".to_string(),
            Vec::new(),
            CsfImportContentMode::All,
        );
        assert_eq!(prev_all.source_duplicate_keys, vec!["K_NEW"]);
        assert_eq!(prev_all.new_count, 2);
        assert_eq!(prev_all.changed_count, 2);
        assert_eq!(prev_all.identical_count, 0);
        assert_eq!(prev_all.items[2].source_duplicate_count, 2);

        let prev_keys = compare_csf_import(
            &current,
            &imported,
            CsfFormat::Txt,
            "patch.txt".to_string(),
            Vec::new(),
            CsfImportContentMode::Keys,
        );
        assert_eq!(prev_keys.changed_count, 0);
        assert_eq!(prev_keys.identical_count, 2);

        let prev_text = compare_csf_import(
            &current,
            &imported,
            CsfFormat::Txt,
            "patch.txt".to_string(),
            Vec::new(),
            CsfImportContentMode::Text,
        );
        assert_eq!(prev_text.changed_count, 1); // only K_TEXT
        assert_eq!(prev_text.items[0].status, "changed");
        assert_eq!(prev_text.items[1].status, "identical");

        let prev_sound = compare_csf_import(
            &current,
            &imported,
            CsfFormat::Txt,
            "patch.txt".to_string(),
            Vec::new(),
            CsfImportContentMode::Sound,
        );
        assert_eq!(prev_sound.changed_count, 1); // only K_SOUND
        assert_eq!(prev_sound.items[0].status, "identical");
        assert_eq!(prev_sound.items[1].status, "changed");

        // Document diff engine
        let other_doc = CsfDocumentDto {
            version: 3,
            language_id: 0,
            language_name: csf_language_name(0),
            label_count: 3,
            string_count: 3,
            extra_count: 2,
            header_label_count: 3,
            header_string_count: 3,
            warnings: Vec::new(),
            labels: vec![
                CsfLabelDto {
                    name: "K_TEXT".to_string(),
                    strings: vec![s_entry("Old", Some("SFX"))],
                },
                CsfLabelDto {
                    name: "K_SOUND".to_string(),
                    strings: vec![s_entry("Same", Some("NEW_SFX"))],
                },
                CsfLabelDto {
                    name: "K_ADDED".to_string(),
                    strings: vec![s_entry("Added", None)],
                },
            ],
        };
        let diff = diff_csf_documents(&current, &other_doc, "other.csf".to_string());
        assert_eq!(diff.unchanged_count, 1);
        assert_eq!(diff.modified_count, 1);
        assert_eq!(diff.removed_count, 1);
        assert_eq!(diff.added_count, 1);
    }
}
