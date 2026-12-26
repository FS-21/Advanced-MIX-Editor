use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_single_output, OutputSaveOptions, SwapLockBehavior,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::csf::{
    decode_cp1252, encode_cp1252_lossy, parse_csf_bytes, CsfDocumentDto, MAX_CSF_BYTES,
};
use crate::media::{read_target_bytes, MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::bag::read_bag_entry_wav_bytes;
use crate::mix::hash::{compute_id, compute_id_td, compute_id_ts, is_ts_family};
use crate::mix::lmd::{parse_lmd as parse_lmd_raw, LMD_HEADER_SIGNATURE};
use crate::mix::reader::read_mix_entry_slice_info;
use crate::mix::{ConflictPolicy, Location, MixGame, NestedMixStep, TransferResult};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

const DEFAULT_TEXT_PREVIEW_BYTES: usize = 512 * 1024;
const MIN_TEXT_PREVIEW_BYTES: usize = 1024;
const MAX_TEXT_PREVIEW_BYTES: usize = 16 * 1024 * 1024;

const TEXT_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Text files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-text",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const DEFAULT_HEX_CHUNK_LEN: usize = 4096;
const MIN_HEX_CHUNK_LEN: usize = 16;
const MAX_HEX_CHUNK_LEN: usize = 65_536;
const HEX_SEARCH_WINDOW_BYTES: usize = 256 * 1024;
const MAX_HEX_SEARCH_BYTES: u64 = 256 * 1024 * 1024;
const MAX_HEX_PATTERN_BYTES: usize = 4096;
const MAX_HEX_EDIT_BYTES: u64 = 64 * 1024 * 1024;

const HEX_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Binary files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-hex",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const MAX_LMD_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GMD_READ_BYTES: u64 = 32 * 1024 * 1024;
const MAX_GMD_SECTIONS: usize = 32;
const MAX_GMD_TOTAL_ENTRIES: usize = 500_000;
const MAX_GMC_READ_BYTES: u64 = 32 * 1024 * 1024;
const GMC_V5_SIGNATURE: u32 = 0x7498_B2F1;
const MAX_GMC_MIX_COUNT: usize = 200_000;
const MAX_GMC_TOTAL_FILE_ENTRIES: usize = 5_000_000;
const MAX_GMC_LMD_INDICES: usize = 4096;
const MAX_GMC_GAME_ID: u8 = 32;
const MAX_GMC_FILE_TYPE_ID: u32 = 255;
const BINARY_SAMPLE_LIMIT: usize = 8192;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreviewResponse {
    pub text: String,
    pub encoding: String,
    pub line_ending: String,
    pub total_size: u64,
    pub preview_bytes: usize,
    pub truncated: bool,
    pub line_count: usize,
    pub is_likely_binary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTargetStatResponse {
    pub exists: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSaveResult {
    pub saved_name: String,
    pub saved_path: String,
    pub byte_size: u64,
    pub lossy_replacements: usize,
    pub transfer_result: Option<TransferResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexChunkResponse {
    pub total_size: u64,
    pub offset: u64,
    pub length: usize,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexSearchResult {
    pub found: bool,
    pub offset: u64,
    pub length: usize,
    pub total_bytes: u64,
    pub wrapped: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HexBytePatch {
    pub offset: u64,
    pub value: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HexSaveResult {
    pub save_result: MediaSaveResult,
    pub patched_count: usize,
    pub saved_size: u64,
    pub updated_in_place: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LmdEntryInfo {
    pub id_hex: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LmdInfo {
    pub game: MixGame,
    pub hash_game: MixGame,
    pub hash_family: String,
    pub entry_count: usize,
    pub entries: Vec<LmdEntryInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmdSectionMeta {
    pub index: usize,
    pub label: String,
    pub default_hash: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmdEntryInfo {
    pub section: usize,
    pub id_ts: u32,
    pub id_td: u32,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmdInfo {
    pub section_count: usize,
    pub entry_count: usize,
    pub described_count: usize,
    pub sections: Vec<GmdSectionMeta>,
    pub entries: Vec<GmdEntryInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmcGameCount {
    pub game_id: u8,
    pub game_tag: String,
    pub game_name: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmcTypeCount {
    pub type_id: u32,
    pub type_name: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmcMixEntry {
    pub index: usize,
    pub crc: u32,
    pub crc_hex: String,
    pub game_id: Option<u8>,
    pub game_tag: String,
    pub game_name: String,
    pub file_count: usize,
    pub lmd_indices: Vec<u32>,
    pub type_counts: Vec<GmcTypeCount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GmcInfo {
    pub format_variant: String,
    pub signature_hex: String,
    pub mix_count: usize,
    pub total_file_entries: usize,
    pub lmd_mix_count: usize,
    pub has_game_info: bool,
    pub games: Vec<GmcGameCount>,
    pub type_totals: Vec<GmcTypeCount>,
    pub entries: Vec<GmcMixEntry>,
}

/// Classifies the newline style present in decoded text (`CRLF`, `LF`, `CR`, or `MIXED`).
/// Falls back to the host platform convention when the input has no newline characters.
pub(crate) fn detect_line_ending(text: &str) -> &'static str {
    let bytes = text.as_bytes();
    let mut has_crlf = false;
    let mut has_lf = false;
    let mut has_cr = false;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    has_crlf = true;
                    i += 2;
                } else {
                    has_cr = true;
                    i += 1;
                }
            }
            b'\n' => {
                has_lf = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
        if (has_crlf as u8) + (has_lf as u8) + (has_cr as u8) > 1 {
            return "MIXED";
        }
    }
    match (has_crlf, has_lf, has_cr) {
        (true, false, false) => "CRLF",
        (false, true, false) => "LF",
        (false, false, true) => "CR",
        (false, false, false) => {
            if cfg!(target_os = "windows") {
                "CRLF"
            } else {
                "LF"
            }
        }
        _ => "MIXED",
    }
}

/// Normalizes all newline sequences (`\r\n`, `\r`, `\n`) according to `mode` (`CRLF`, `LF`, or `KEEP`).
pub(crate) fn normalize_line_endings<'a>(text: &'a str, mode: &str) -> AmeResult<Cow<'a, str>> {
    let target = match mode.trim().to_ascii_uppercase().as_str() {
        "" | "KEEP" => return Ok(Cow::Borrowed(text)),
        "CRLF" => "\r\n",
        "LF" => "\n",
        _ => {
            return Err(AmeError::DecodeError(format!(
                "Unsupported line ending mode: '{}'. Supported modes are CRLF, LF, and KEEP.",
                mode.trim()
            )));
        }
    };

    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut seg_start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push_str(&text[seg_start..i]);
            out.push_str(target);
            i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                2
            } else {
                1
            };
            seg_start = i;
        } else if bytes[i] == b'\n' {
            out.push_str(&text[seg_start..i]);
            out.push_str(target);
            i += 1;
            seg_start = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&text[seg_start..]);
    Ok(Cow::Owned(out))
}

/// Encodes text as plain UTF-8 (no BOM) or Windows-1252 (ANSI), returning `(bytes, lossy_count)`.
pub(crate) fn encode_text_with_encoding(text: &str, encoding: &str) -> AmeResult<(Vec<u8>, usize)> {
    match encoding.trim().to_ascii_uppercase().as_str() {
        "UTF-8" | "UTF8" => Ok((text.as_bytes().to_vec(), 0)),
        "WINDOWS-1252" | "WINDOWS1252" | "CP1252" | "CP-1252" | "WIN-1252" | "ANSI" => {
            Ok(encode_cp1252_lossy(text))
        }
        _ => Err(AmeError::DecodeError(format!(
            "Unsupported text encoding: '{}'. Only Windows-1252 (ANSI) and UTF-8 (no BOM) are supported for saving.",
            encoding.trim()
        ))),
    }
}

/// Validates a plain output filename, rejecting empty strings, path separators, and `..`.
pub(crate) fn validate_text_filename(raw: &str) -> AmeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err(AmeError::InvalidName(format!(
            "Invalid text file name: '{}'.",
            raw
        )));
    }
    validate_filename(trimmed)
}

fn trim_incomplete_utf8_tail(slice: &[u8], truncated: bool) -> &[u8] {
    if !truncated {
        return slice;
    }
    match std::str::from_utf8(slice) {
        Ok(_) => slice,
        Err(err) => {
            if err.error_len().is_none() {
                &slice[..err.valid_up_to()]
            } else {
                slice
            }
        }
    }
}

fn detect_binary_raw(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(BINARY_SAMPLE_LIMIT)];
    if sample.is_empty() {
        return false;
    }
    let mut ctrl_count = 0usize;
    for &b in sample {
        if b == 0 {
            return true;
        }
        if b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0C) {
            ctrl_count += 1;
        }
    }
    ctrl_count * 20 > sample.len()
}

fn detect_binary_text(text: &str) -> bool {
    let mut total = 0usize;
    let mut ctrl = 0usize;
    for ch in text.chars().take(BINARY_SAMPLE_LIMIT) {
        total += 1;
        if ch == '\0' {
            return true;
        }
        let code = ch as u32;
        if code < 0x20 && !matches!(ch, '\t' | '\n' | '\r' | '\u{000C}') {
            ctrl += 1;
        }
    }
    total > 0 && ctrl * 20 > total
}

pub(crate) fn decode_text_preview_bytes(bytes: &[u8], total_size: u64) -> TextPreviewResponse {
    let preview_bytes = bytes.len();
    let truncated = total_size > preview_bytes as u64;

    let (text, encoding, is_likely_binary) = if bytes.starts_with(&[0xFF, 0xFE]) {
        let payload = &bytes[2..];
        let mut units = Vec::with_capacity(payload.len() / 2);
        for pair in payload.chunks_exact(2) {
            units.push(u16::from_le_bytes([pair[0], pair[1]]));
        }
        let decoded = String::from_utf16_lossy(&units);
        let binary = detect_binary_text(&decoded);
        (decoded, "UTF-16 LE".to_string(), binary)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let payload = &bytes[2..];
        let mut units = Vec::with_capacity(payload.len() / 2);
        for pair in payload.chunks_exact(2) {
            units.push(u16::from_be_bytes([pair[0], pair[1]]));
        }
        let decoded = String::from_utf16_lossy(&units);
        let binary = detect_binary_text(&decoded);
        (decoded, "UTF-16 BE".to_string(), binary)
    } else if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let body = trim_incomplete_utf8_tail(&bytes[3..], truncated);
        let binary = detect_binary_raw(body);
        match std::str::from_utf8(body) {
            Ok(s) => (s.to_string(), "UTF-8 BOM".to_string(), binary),
            Err(_) => (decode_cp1252(body), "Windows-1252".to_string(), binary),
        }
    } else {
        let body = trim_incomplete_utf8_tail(bytes, truncated);
        let binary = detect_binary_raw(body);
        match std::str::from_utf8(body) {
            Ok(s) => (s.to_string(), "UTF-8".to_string(), binary),
            Err(_) => (decode_cp1252(body), "Windows-1252".to_string(), binary),
        }
    };

    let line_ending = detect_line_ending(&text).to_string();
    let line_count = if text.is_empty() {
        0
    } else {
        text.lines().count()
    };

    TextPreviewResponse {
        text,
        encoding,
        line_ending,
        total_size,
        preview_bytes,
        truncated,
        line_count,
        is_likely_binary,
    }
}

fn read_up_to(file: &mut File, abs_offset: u64, to_read: usize) -> AmeResult<Vec<u8>> {
    file.seek(SeekFrom::Start(abs_offset))?;
    let mut buf = vec![0u8; to_read];
    let mut filled = 0usize;
    while filled < to_read {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

fn read_target_slice(target: &MediaTarget, offset: u64, max_len: usize) -> AmeResult<(u64, Vec<u8>)> {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let meta = std::fs::metadata(p).map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    AmeError::NotFound(format!("File not found: {path}"))
                } else {
                    AmeError::Io(e.to_string())
                }
            })?;
            if !meta.is_file() {
                return Err(AmeError::InvalidPath(format!(
                    "Target is not a regular file: {path}"
                )));
            }
            let total_size = meta.len();
            if offset >= total_size || max_len == 0 {
                return Ok((total_size, Vec::new()));
            }
            let to_read = (total_size - offset).min(max_len as u64) as usize;
            let mut file = File::open(p)?;
            let buf = read_up_to(&mut file, offset, to_read)?;
            Ok((total_size, buf))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let root = Path::new(root_path);
            let (abs_offset, entry_size) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            if offset >= entry_size || max_len == 0 {
                return Ok((entry_size, Vec::new()));
            }
            let to_read = (entry_size - offset).min(max_len as u64) as usize;
            let seek_pos = abs_offset
                .checked_add(offset)
                .ok_or_else(|| AmeError::DecodeError("MIX entry seek offset overflow.".into()))?;
            let mut file = File::open(root)?;
            let buf = read_up_to(&mut file, seek_pos, to_read)?;
            Ok((entry_size, buf))
        }
        MediaTarget::BagEntry {
            parent,
            bag_name,
            idx_name,
            entry_name,
        } => {
            let (wav_bytes, _) =
                read_bag_entry_wav_bytes(parent, bag_name, idx_name, entry_name)?;
            let total_size = wav_bytes.len() as u64;
            if offset >= total_size || max_len == 0 {
                return Ok((total_size, Vec::new()));
            }
            let start = offset as usize;
            let end = start.saturating_add(max_len).min(wav_bytes.len());
            Ok((total_size, wav_bytes[start..end].to_vec()))
        }
        MediaTarget::BuiltinPalette { .. } => {
            let bytes = read_target_bytes(target, 0)?;
            let total_size = bytes.len() as u64;
            if offset >= total_size || max_len == 0 {
                return Ok((total_size, Vec::new()));
            }
            let start = offset as usize;
            let end = start.saturating_add(max_len).min(bytes.len());
            Ok((total_size, bytes[start..end].to_vec()))
        }
    }
}

fn resolve_target_stat_path(target: &MediaTarget) -> Option<PathBuf> {
    match target {
        MediaTarget::Disk { path } => Some(PathBuf::from(path)),
        MediaTarget::MixEntry { root_path, .. } => Some(PathBuf::from(root_path)),
        MediaTarget::BagEntry {
            parent, bag_name, ..
        } => match parent.as_ref() {
            Location::Dir { path } => Some(PathBuf::from(path).join(bag_name)),
            Location::Mix { root_path, .. } => Some(PathBuf::from(root_path)),
            Location::Bag { .. } => None,
        },
        MediaTarget::BuiltinPalette { .. } => None,
    }
}

#[tauri::command]
pub async fn stat_media_target(target: MediaTarget) -> AmeResult<MediaTargetStatResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = resolve_target_stat_path(&target) else {
            return Ok(MediaTargetStatResponse {
                exists: false,
                size: 0,
                modified_ms: None,
            });
        };
        match std::fs::metadata(&path) {
            Ok(meta) => {
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64);
                Ok(MediaTargetStatResponse {
                    exists: true,
                    size: meta.len(),
                    modified_ms,
                })
            }
            Err(_) => Ok(MediaTargetStatResponse {
                exists: false,
                size: 0,
                modified_ms: None,
            }),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn read_text_preview(
    target: MediaTarget,
    max_bytes: Option<usize>,
) -> AmeResult<TextPreviewResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let limit = max_bytes
            .unwrap_or(DEFAULT_TEXT_PREVIEW_BYTES)
            .clamp(MIN_TEXT_PREVIEW_BYTES, MAX_TEXT_PREVIEW_BYTES);
        let (total_size, bytes) = read_target_slice(&target, 0, limit)?;
        Ok(decode_text_preview_bytes(&bytes, total_size))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_text_file(
    app: AppHandle,
    text: String,
    encoding: String,
    line_ending: String,
    dest_location: Location,
    file_name: String,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<TextSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest_location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                TEXT_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }
        let clean_name = validate_text_filename(&file_name)?;
        let normalized = normalize_line_endings(&text, &line_ending)?;
        let (encoded, lossy_replacements) = encode_text_with_encoding(&normalized, &encoding)?;
        let byte_size = encoded.len() as u64;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref().or(Some("overwrite")));
        let state = app.state::<AppState>();
        let saved = save_single_output(
            &state,
            &encoded,
            dest_location,
            clean_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "textSaved",
            TEXT_SAVE_OPTS,
        )?;
        Ok(TextSaveResult {
            saved_name: saved.saved_name,
            saved_path: saved.saved_path,
            byte_size,
            lossy_replacements,
            transfer_result: saved.transfer_result,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn read_hex_chunk(
    target: MediaTarget,
    offset: Option<u64>,
    length: Option<usize>,
) -> AmeResult<HexChunkResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let start_offset = offset.unwrap_or(0);
        let req_len = length
            .unwrap_or(DEFAULT_HEX_CHUNK_LEN)
            .clamp(MIN_HEX_CHUNK_LEN, MAX_HEX_CHUNK_LEN);
        let (total_size, bytes) = read_target_slice(&target, start_offset, req_len)?;
        let actual_len = bytes.len();
        Ok(HexChunkResponse {
            total_size,
            offset: start_offset,
            length: actual_len,
            bytes,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

enum HexPattern {
    Exact(Vec<u8>),
    Masked {
        pairs: Vec<(u8, u8)>,
        anchor_idx: usize,
        anchor_val: u8,
        anchor_mask: u8,
    },
    Cp1252Folded(Vec<u8>),
    Utf16LeFolded(Vec<u16>),
}

impl HexPattern {
    fn byte_len(&self) -> usize {
        match self {
            HexPattern::Exact(b) | HexPattern::Cp1252Folded(b) => b.len(),
            HexPattern::Masked { pairs, .. } => pairs.len(),
            HexPattern::Utf16LeFolded(u) => u.len() * 2,
        }
    }

    fn find_first(&self, haystack: &[u8], max_rel: usize) -> Option<usize> {
        let pat_len = self.byte_len();
        if pat_len == 0 || haystack.len() < pat_len {
            return None;
        }
        let limit = max_rel.min(haystack.len() - pat_len);
        match self {
            HexPattern::Exact(needle) => {
                let first = needle[0];
                let rest = &needle[1..];
                for pos in 0..=limit {
                    if haystack[pos] == first && &haystack[pos + 1..pos + pat_len] == rest {
                        return Some(pos);
                    }
                }
                None
            }
            HexPattern::Masked {
                pairs,
                anchor_idx,
                anchor_val,
                anchor_mask,
            } => {
                if *anchor_mask == 0 {
                    return Some(0);
                }
                'outer: for pos in 0..=limit {
                    if (haystack[pos + *anchor_idx] & *anchor_mask) != *anchor_val {
                        continue;
                    }
                    for (k, &(val, mask)) in pairs.iter().enumerate() {
                        if (haystack[pos + k] & mask) != val {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
            HexPattern::Cp1252Folded(folded) => {
                let first = folded[0];
                'outer: for pos in 0..=limit {
                    if fold_cp1252_byte(haystack[pos]) != first {
                        continue;
                    }
                    for (k, &expected) in folded.iter().enumerate().skip(1) {
                        if fold_cp1252_byte(haystack[pos + k]) != expected {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
            HexPattern::Utf16LeFolded(units) => {
                let first = units[0];
                'outer: for pos in 0..=limit {
                    let u0 = u16::from_le_bytes([haystack[pos], haystack[pos + 1]]);
                    if fold_utf16_unit(u0) != first {
                        continue;
                    }
                    for (k, &expected) in units.iter().enumerate().skip(1) {
                        let bi = pos + k * 2;
                        let uk = u16::from_le_bytes([haystack[bi], haystack[bi + 1]]);
                        if fold_utf16_unit(uk) != expected {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
        }
    }

    fn find_last(&self, haystack: &[u8], max_rel: usize) -> Option<usize> {
        let pat_len = self.byte_len();
        if pat_len == 0 || haystack.len() < pat_len {
            return None;
        }
        let limit = max_rel.min(haystack.len() - pat_len);
        match self {
            HexPattern::Exact(needle) => {
                let first = needle[0];
                let rest = &needle[1..];
                for pos in (0..=limit).rev() {
                    if haystack[pos] == first && &haystack[pos + 1..pos + pat_len] == rest {
                        return Some(pos);
                    }
                }
                None
            }
            HexPattern::Masked {
                pairs,
                anchor_idx,
                anchor_val,
                anchor_mask,
            } => {
                if *anchor_mask == 0 {
                    return Some(limit);
                }
                'outer: for pos in (0..=limit).rev() {
                    if (haystack[pos + *anchor_idx] & *anchor_mask) != *anchor_val {
                        continue;
                    }
                    for (k, &(val, mask)) in pairs.iter().enumerate() {
                        if (haystack[pos + k] & mask) != val {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
            HexPattern::Cp1252Folded(folded) => {
                let first = folded[0];
                'outer: for pos in (0..=limit).rev() {
                    if fold_cp1252_byte(haystack[pos]) != first {
                        continue;
                    }
                    for (k, &expected) in folded.iter().enumerate().skip(1) {
                        if fold_cp1252_byte(haystack[pos + k]) != expected {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
            HexPattern::Utf16LeFolded(units) => {
                let first = units[0];
                'outer: for pos in (0..=limit).rev() {
                    let u0 = u16::from_le_bytes([haystack[pos], haystack[pos + 1]]);
                    if fold_utf16_unit(u0) != first {
                        continue;
                    }
                    for (k, &expected) in units.iter().enumerate().skip(1) {
                        let bi = pos + k * 2;
                        let uk = u16::from_le_bytes([haystack[bi], haystack[bi + 1]]);
                        if fold_utf16_unit(uk) != expected {
                            continue 'outer;
                        }
                    }
                    return Some(pos);
                }
                None
            }
        }
    }
}

/// Folds ASCII, Latin-1 (U+00C0..U+00D6, U+00D8..U+00DE), and CP-1252 uppercase bytes to lowercase.
#[inline]
fn fold_cp1252_byte(b: u8) -> u8 {
    match b {
        b'A'..=b'Z' | 0xC0..=0xD6 | 0xD8..=0xDE => b + 32,
        0x8A => 0x9A,
        0x8C => 0x9C,
        0x8E => 0x9E,
        0x9F => 0xFF,
        _ => b,
    }
}

/// Performs single-code-unit lowercase folding for UTF-16 BMP characters.
#[inline]
fn fold_utf16_unit(u: u16) -> u16 {
    if u <= 0x007F {
        return (u as u8).to_ascii_lowercase() as u16;
    }
    if let Some(ch) = char::from_u32(u as u32) {
        let mut lower = ch.to_lowercase();
        if let (Some(first), None) = (lower.next(), lower.next()) {
            let code = first as u32;
            if code <= 0xFFFF {
                return code as u16;
            }
        }
    }
    u
}

fn parse_hex_nibble(b: u8) -> AmeResult<(u8, u8)> {
    match b {
        b'0'..=b'9' => Ok((b - b'0', 0x0F)),
        b'a'..=b'f' => Ok((b - b'a' + 10, 0x0F)),
        b'A'..=b'F' => Ok((b - b'A' + 10, 0x0F)),
        b'?' => Ok((0, 0x00)),
        _ => Err(AmeError::DecodeError(format!(
            "Invalid hex character '{}' in search query.",
            b as char
        ))),
    }
}

fn parse_hex_query_bytes(query: &str) -> AmeResult<HexPattern> {
    let mut pairs: Vec<(u8, u8)> = Vec::new();
    for raw_tok in query.split(|c: char| c.is_ascii_whitespace() || matches!(c, ',' | ':' | '-' | ';')) {
        if raw_tok.is_empty() {
            continue;
        }
        let tok = raw_tok
            .strip_prefix("0x")
            .or_else(|| raw_tok.strip_prefix("0X"))
            .unwrap_or(raw_tok);
        if tok.is_empty() {
            return Err(AmeError::DecodeError(
                "Incomplete '0x' prefix in hex search query.".to_string(),
            ));
        }
        if !tok.is_ascii() {
            return Err(AmeError::DecodeError(
                "Hex search query may only contain ASCII hex digits (0-9, A-F) and '?' wildcards."
                    .to_string(),
            ));
        }
        let raw = tok.as_bytes();
        if raw.len() % 2 != 0 {
            return Err(AmeError::DecodeError(
                "Hex search query must contain complete byte pairs (use '??' for wildcards)."
                    .to_string(),
            ));
        }
        for chunk in raw.chunks_exact(2) {
            let (hi_val, hi_mask) = parse_hex_nibble(chunk[0])?;
            let (lo_val, lo_mask) = parse_hex_nibble(chunk[1])?;
            pairs.push(((hi_val << 4) | lo_val, (hi_mask << 4) | lo_mask));
            if pairs.len() > MAX_HEX_PATTERN_BYTES {
                return Err(AmeError::DecodeError(format!(
                    "Search pattern exceeds maximum length of {} bytes.",
                    MAX_HEX_PATTERN_BYTES
                )));
            }
        }
    }

    if pairs.is_empty() {
        return Err(AmeError::DecodeError(
            "Hex search query cannot be empty.".to_string(),
        ));
    }
    if pairs.iter().all(|&(_, mask)| mask == 0xFF) {
        return Ok(HexPattern::Exact(
            pairs.into_iter().map(|(val, _)| val).collect(),
        ));
    }

    let mut anchor_idx = 0usize;
    let mut anchor_mask = 0u8;
    let mut anchor_val = 0u8;
    for (idx, &(val, mask)) in pairs.iter().enumerate() {
        if mask.count_ones() > anchor_mask.count_ones() {
            anchor_idx = idx;
            anchor_val = val;
            anchor_mask = mask;
            if mask == 0xFF {
                break;
            }
        }
    }
    Ok(HexPattern::Masked {
        pairs,
        anchor_idx,
        anchor_val,
        anchor_mask,
    })
}

fn compile_hex_pattern(query: &str, mode: &str, case_sensitive: bool) -> AmeResult<HexPattern> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "hex" => parse_hex_query_bytes(query),
        "ascii" | "latin1" | "cp1252" => {
            if query.is_empty() {
                return Err(AmeError::DecodeError(
                    "Search query cannot be empty.".to_string(),
                ));
            }
            let (mut bytes, replaced) = encode_cp1252_lossy(query);
            if replaced > 0 {
                return Err(AmeError::DecodeError(
                    "ASCII/Windows-1252 search query contains characters outside CP-1252; use UTF-16LE mode instead."
                        .to_string(),
                ));
            }
            if bytes.len() > MAX_HEX_PATTERN_BYTES {
                return Err(AmeError::DecodeError(format!(
                    "Search pattern exceeds maximum length of {} bytes.",
                    MAX_HEX_PATTERN_BYTES
                )));
            }
            if case_sensitive {
                Ok(HexPattern::Exact(bytes))
            } else {
                for b in &mut bytes {
                    *b = fold_cp1252_byte(*b);
                }
                Ok(HexPattern::Cp1252Folded(bytes))
            }
        }
        "utf16le" | "utf-16le" | "utf16" => {
            if query.is_empty() {
                return Err(AmeError::DecodeError(
                    "Search query cannot be empty.".to_string(),
                ));
            }
            let mut units: Vec<u16> = query.encode_utf16().collect();
            let byte_len = units.len().saturating_mul(2);
            if byte_len > MAX_HEX_PATTERN_BYTES {
                return Err(AmeError::DecodeError(format!(
                    "Search pattern exceeds maximum length of {} bytes.",
                    MAX_HEX_PATTERN_BYTES
                )));
            }
            if case_sensitive {
                let mut bytes = Vec::with_capacity(byte_len);
                for u in units {
                    bytes.extend_from_slice(&u.to_le_bytes());
                }
                Ok(HexPattern::Exact(bytes))
            } else {
                for u in &mut units {
                    *u = fold_utf16_unit(*u);
                }
                Ok(HexPattern::Utf16LeFolded(units))
            }
        }
        other => Err(AmeError::DecodeError(format!(
            "Unsupported hex search mode: '{}'. Expected 'hex', 'ascii', or 'utf16le'.",
            other
        ))),
    }
}

enum HexSearchSource {
    FileSlice {
        file: File,
        base_offset: u64,
        total_bytes: u64,
        cursor: Option<u64>,
    },
    Memory(Vec<u8>),
}

impl HexSearchSource {
    fn open(target: &MediaTarget, max_bytes: u64) -> AmeResult<Self> {
        match target {
            MediaTarget::Disk { path } => {
                let p = Path::new(path);
                let meta = std::fs::metadata(p).map_err(|e| {
                    if e.kind() == ErrorKind::NotFound {
                        AmeError::NotFound(format!("File not found: {path}"))
                    } else {
                        AmeError::Io(e.to_string())
                    }
                })?;
                if !meta.is_file() {
                    return Err(AmeError::InvalidPath(format!(
                        "Target is not a regular file: {path}"
                    )));
                }
                let total_bytes = meta.len();
                if total_bytes > max_bytes {
                    return Err(AmeError::DecodeError(format!(
                        "File size ({total_bytes} bytes) exceeds streaming hex search limit ({max_bytes} bytes)."
                    )));
                }
                let file = File::open(p)?;
                Ok(HexSearchSource::FileSlice {
                    file,
                    base_offset: 0,
                    total_bytes,
                    cursor: Some(0),
                })
            }
            MediaTarget::MixEntry {
                root_path,
                nested_chain,
                entry_id,
                ..
            } => {
                let root = Path::new(root_path);
                let (abs_offset, entry_size) =
                    read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
                if entry_size > max_bytes {
                    return Err(AmeError::DecodeError(format!(
                        "MIX entry size ({entry_size} bytes) exceeds streaming hex search limit ({max_bytes} bytes)."
                    )));
                }
                abs_offset
                    .checked_add(entry_size)
                    .ok_or_else(|| AmeError::DecodeError("MIX entry offset overflow.".into()))?;
                let file = File::open(root)?;
                Ok(HexSearchSource::FileSlice {
                    file,
                    base_offset: abs_offset,
                    total_bytes: entry_size,
                    cursor: None,
                })
            }
            MediaTarget::BagEntry {
                parent,
                bag_name,
                idx_name,
                entry_name,
            } => {
                let (wav_bytes, _) =
                    read_bag_entry_wav_bytes(parent, bag_name, idx_name, entry_name)?;
                if wav_bytes.len() as u64 > max_bytes {
                    return Err(AmeError::DecodeError(format!(
                        "BAG entry size ({} bytes) exceeds streaming hex search limit ({max_bytes} bytes).",
                        wav_bytes.len()
                    )));
                }
                Ok(HexSearchSource::Memory(wav_bytes))
            }
            MediaTarget::BuiltinPalette { .. } => {
                let bytes = read_target_bytes(target, max_bytes)?;
                Ok(HexSearchSource::Memory(bytes))
            }
        }
    }

    fn total_bytes(&self) -> u64 {
        match self {
            HexSearchSource::FileSlice { total_bytes, .. } => *total_bytes,
            HexSearchSource::Memory(data) => data.len() as u64,
        }
    }

    fn read_at(&mut self, rel_offset: u64, dst: &mut [u8]) -> AmeResult<usize> {
        if dst.is_empty() {
            return Ok(0);
        }
        match self {
            HexSearchSource::FileSlice {
                file,
                base_offset,
                total_bytes,
                cursor,
            } => {
                if rel_offset >= *total_bytes {
                    return Ok(0);
                }
                let avail = (*total_bytes - rel_offset).min(dst.len() as u64) as usize;
                let abs_pos = base_offset
                    .checked_add(rel_offset)
                    .ok_or_else(|| AmeError::DecodeError("Hex search seek offset overflow.".into()))?;
                if *cursor != Some(abs_pos) {
                    file.seek(SeekFrom::Start(abs_pos))?;
                }
                let mut filled = 0usize;
                while filled < avail {
                    let n = file.read(&mut dst[filled..avail])?;
                    if n == 0 {
                        break;
                    }
                    filled += n;
                }
                *cursor = abs_pos.checked_add(filled as u64);
                Ok(filled)
            }
            HexSearchSource::Memory(data) => {
                let total = data.len() as u64;
                if rel_offset >= total {
                    return Ok(0);
                }
                let start = rel_offset as usize;
                let avail = (data.len() - start).min(dst.len());
                dst[..avail].copy_from_slice(&data[start..start + avail]);
                Ok(avail)
            }
        }
    }
}

fn scan_forward_range(
    source: &mut HexSearchSource,
    pattern: &HexPattern,
    range_start: u64,
    range_end_incl: u64,
    window_bytes: usize,
) -> AmeResult<Option<u64>> {
    if range_start > range_end_incl {
        return Ok(None);
    }
    let pat_len = pattern.byte_len();
    let overlap = pat_len - 1;
    let step = window_bytes.max(pat_len);
    let end_byte_excl = range_end_incl
        .checked_add(pat_len as u64)
        .ok_or_else(|| AmeError::DecodeError("Hex search range overflow.".into()))?;

    let mut buf = vec![0u8; step + overlap];
    let mut cur_start = range_start;
    let mut carry = 0usize;
    let mut next_read_pos = range_start;

    while cur_start <= range_end_incl {
        let remaining_bytes = end_byte_excl.saturating_sub(next_read_pos);
        let to_read = remaining_bytes.min(step as u64) as usize;
        if to_read == 0 {
            break;
        }
        let got = source.read_at(next_read_pos, &mut buf[carry..carry + to_read])?;
        next_read_pos = next_read_pos.saturating_add(got as u64);
        let filled = carry + got;
        if filled < pat_len {
            break;
        }
        let max_rel = (filled - pat_len).min((range_end_incl - cur_start) as usize);
        if let Some(rel) = pattern.find_first(&buf[..filled], max_rel) {
            return Ok(Some(cur_start + rel as u64));
        }
        let next_start = cur_start + (max_rel as u64) + 1;
        if next_start > range_end_incl || got < to_read {
            break;
        }
        if overlap > 0 {
            let keep_from = filled - overlap;
            buf.copy_within(keep_from..filled, 0);
        }
        carry = overlap;
        cur_start = next_start;
    }

    Ok(None)
}

fn scan_backward_range(
    source: &mut HexSearchSource,
    pattern: &HexPattern,
    range_start: u64,
    range_end_incl: u64,
    window_bytes: usize,
) -> AmeResult<Option<u64>> {
    if range_start > range_end_incl {
        return Ok(None);
    }
    let pat_len = pattern.byte_len();
    let overlap = pat_len - 1;
    let step = window_bytes.max(pat_len);

    let mut buf = vec![0u8; step + overlap];
    let mut cur_end = range_end_incl;
    let mut have_tail = false;

    loop {
        let avail_starts = cur_end - range_start + 1;
        let batch_starts = avail_starts.min(step as u64) as usize;
        let batch_start = cur_end + 1 - batch_starts as u64;

        let filled = if have_tail && overlap > 0 {
            buf.copy_within(0..overlap, batch_starts);
            let got = source.read_at(batch_start, &mut buf[..batch_starts])?;
            if got < batch_starts {
                break;
            }
            batch_starts + overlap
        } else {
            let to_read = batch_starts + overlap;
            let got = source.read_at(batch_start, &mut buf[..to_read])?;
            if got < pat_len {
                break;
            }
            got
        };

        let max_rel = (filled - pat_len).min(batch_starts - 1);
        if let Some(rel) = pattern.find_last(&buf[..filled], max_rel) {
            return Ok(Some(batch_start + rel as u64));
        }
        if batch_start == range_start {
            break;
        }
        have_tail = overlap > 0;
        cur_end = batch_start - 1;
    }

    Ok(None)
}

fn search_hex_bytes_with_window(
    target: &MediaTarget,
    query: &str,
    mode: &str,
    start_offset: u64,
    backwards: bool,
    case_sensitive: bool,
    window_bytes: usize,
) -> AmeResult<HexSearchResult> {
    let pattern = compile_hex_pattern(query, mode, case_sensitive)?;
    let pat_len = pattern.byte_len();
    let mut source = HexSearchSource::open(target, MAX_HEX_SEARCH_BYTES)?;
    let total_bytes = source.total_bytes();

    if total_bytes < pat_len as u64 {
        return Ok(HexSearchResult {
            found: false,
            offset: 0,
            length: 0,
            total_bytes,
            wrapped: false,
        });
    }

    let max_start = total_bytes - pat_len as u64;
    let hit = if !backwards {
        if start_offset <= max_start {
            if let Some(off) =
                scan_forward_range(&mut source, &pattern, start_offset, max_start, window_bytes)?
            {
                Some((off, false))
            } else if start_offset > 0 {
                scan_forward_range(
                    &mut source,
                    &pattern,
                    0,
                    start_offset - 1,
                    window_bytes,
                )?
                .map(|off| (off, true))
            } else {
                None
            }
        } else {
            scan_forward_range(&mut source, &pattern, 0, max_start, window_bytes)?
                .map(|off| (off, true))
        }
    } else if start_offset >= max_start {
        scan_backward_range(&mut source, &pattern, 0, max_start, window_bytes)?
            .map(|off| (off, false))
    } else if let Some(off) =
        scan_backward_range(&mut source, &pattern, 0, start_offset, window_bytes)?
    {
        Some((off, false))
    } else {
        scan_backward_range(
            &mut source,
            &pattern,
            start_offset + 1,
            max_start,
            window_bytes,
        )?
        .map(|off| (off, true))
    };

    match hit {
        Some((offset, wrapped)) => Ok(HexSearchResult {
            found: true,
            offset,
            length: pat_len,
            total_bytes,
            wrapped,
        }),
        None => Ok(HexSearchResult {
            found: false,
            offset: 0,
            length: 0,
            total_bytes,
            wrapped: false,
        }),
    }
}

#[tauri::command]
pub async fn search_hex_bytes(
    target: MediaTarget,
    query: String,
    mode: String,
    start_offset: u64,
    backwards: bool,
    case_sensitive: bool,
) -> AmeResult<HexSearchResult> {
    tauri::async_runtime::spawn_blocking(move || {
        search_hex_bytes_with_window(
            &target,
            &query,
            &mode,
            start_offset,
            backwards,
            case_sensitive,
            HEX_SEARCH_WINDOW_BYTES,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn format_hex_mix_parent_key(root_path: &str, nested_chain: &[NestedMixStep]) -> String {
    let clean = canonical_clean_path(Path::new(root_path));
    let mut key = format!("mix:{}", normalize_root_key(&clean.to_string_lossy()));
    for step in nested_chain {
        key.push('|');
        key.push_str(&format!("{:08x}", step.id));
    }
    key
}

fn hex_target_parent_key(target: &MediaTarget) -> Option<String> {
    match target {
        MediaTarget::Disk { path } => {
            let clean = canonical_clean_path(Path::new(path));
            let parent = clean.parent()?;
            Some(format!(
                "dir:{}",
                normalize_root_key(&parent.to_string_lossy())
            ))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            ..
        } => Some(format_hex_mix_parent_key(root_path, nested_chain)),
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => None,
    }
}

fn hex_location_parent_key(location: &Location) -> Option<String> {
    match location {
        Location::Dir { path } => {
            let clean = canonical_clean_path(Path::new(path));
            Some(format!(
                "dir:{}",
                normalize_root_key(&clean.to_string_lossy())
            ))
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => Some(format_hex_mix_parent_key(root_path, nested_chain)),
        Location::Bag { .. } => None,
    }
}

fn should_update_hex_in_place(
    source_key: Option<&str>,
    source_name: &str,
    dest_key: Option<&str>,
    save_result: &MediaSaveResult,
) -> bool {
    let (Some(src_key), Some(dst_key)) = (source_key, dest_key) else {
        return false;
    };
    if src_key != dst_key || !source_name.eq_ignore_ascii_case(&save_result.saved_name) {
        return false;
    }
    match save_result.transfer_result.as_ref() {
        None => true,
        Some(tr) => tr.status == "ok" && tr.transferred > 0,
    }
}

fn validate_and_apply_hex_patches(
    bytes: &mut [u8],
    patches: &[HexBytePatch],
) -> AmeResult<usize> {
    if patches.is_empty() {
        return Err(AmeError::DecodeError(
            "No byte patches provided to save.".to_string(),
        ));
    }
    let total_len = bytes.len() as u64;
    for patch in patches {
        if patch.offset >= total_len {
            return Err(AmeError::DecodeError(format!(
                "Patch offset 0x{:X} is out of bounds for file size {} bytes.",
                patch.offset, total_len
            )));
        }
    }
    let mut unique_offsets = HashSet::with_capacity(patches.len().min(4096));
    for patch in patches {
        bytes[patch.offset as usize] = patch.value;
        unique_offsets.insert(patch.offset);
    }
    Ok(unique_offsets.len())
}

fn prepare_patched_hex_bytes(
    target: &MediaTarget,
    patches: &[HexBytePatch],
    dest: &MediaSaveDest,
) -> AmeResult<(Vec<u8>, usize, String)> {
    if matches!(dest.location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            HEX_SAVE_OPTS.bag_unsupported_msg.to_string(),
        ));
    }
    if matches!(target, MediaTarget::BuiltinPalette { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Built-in palettes are read-only and cannot be patched.".to_string(),
        ));
    }
    if patches.is_empty() {
        return Err(AmeError::DecodeError(
            "No byte patches provided to save.".to_string(),
        ));
    }
    let valid_name = validate_filename(&dest.file_name)?;
    let mut bytes = read_target_bytes(target, MAX_HEX_EDIT_BYTES)?;
    let patched_count = validate_and_apply_hex_patches(&mut bytes, patches)?;
    Ok((bytes, patched_count, valid_name))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_hex_patches(
    app: AppHandle,
    target: MediaTarget,
    patches: Vec<HexBytePatch>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<HexSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (patched_bytes, patched_count, valid_name) =
            prepare_patched_hex_bytes(&target, &patches, &dest)?;
        let saved_size = patched_bytes.len() as u64;
        let source_key = hex_target_parent_key(&target);
        let source_name = target.display_name();
        let dest_key = hex_location_parent_key(&dest.location);
        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let state = app.state::<AppState>();
        let save_result = save_single_output(
            &state,
            &patched_bytes,
            dest.location,
            valid_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "hexSaved",
            HEX_SAVE_OPTS,
        )?;
        let updated_in_place = should_update_hex_in_place(
            source_key.as_deref(),
            &source_name,
            dest_key.as_deref(),
            &save_result,
        );

        Ok(HexSaveResult {
            save_result,
            patched_count,
            saved_size,
            updated_in_place,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn parse_csf(target: MediaTarget) -> AmeResult<CsfDocumentDto> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_target_bytes(&target, MAX_CSF_BYTES)?;
        parse_csf_bytes(&bytes)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Parse a `local mix database.dat` blob and attach each entry's computed 32-bit MIX hash ID.
pub fn parse_lmd_info_bytes(bytes: &[u8], game_override: Option<MixGame>) -> AmeResult<LmdInfo> {
    let parsed = parse_lmd_raw(bytes).ok_or_else(|| {
        AmeError::DecodeError("Invalid or unsupported Local MIX Database (LMD) file.".to_string())
    })?;
    let hash_game = match game_override {
        Some(g) if g != MixGame::Unknown => g,
        _ => parsed.game,
    };
    let hash_family = if is_ts_family(hash_game) {
        "CRC-32".to_string()
    } else {
        "TD/RA1".to_string()
    };
    let entries: Vec<LmdEntryInfo> = parsed
        .names
        .into_iter()
        .map(|name| {
            let id = compute_id(hash_game, &name);
            LmdEntryInfo {
                id_hex: format!("0x{:08X}", id),
                name,
            }
        })
        .collect();
    let entry_count = entries.len();
    Ok(LmdInfo {
        game: parsed.game,
        hash_game,
        hash_family,
        entry_count,
        entries,
    })
}

#[tauri::command]
pub async fn parse_lmd(
    target: MediaTarget,
    game_override: Option<MixGame>,
) -> AmeResult<LmdInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_target_bytes(&target, MAX_LMD_READ_BYTES)?;
        parse_lmd_info_bytes(&bytes, game_override)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn gmd_section_label(index: usize) -> (String, &'static str) {
    match index {
        0 => ("TD".to_string(), "td"),
        1 => ("RA1".to_string(), "td"),
        2 => ("TS".to_string(), "ts"),
        3 => ("Dune 2".to_string(), "td"),
        4 => ("Dune 2000".to_string(), "ts"),
        5 => ("RA2".to_string(), "ts"),
        6 => ("YR".to_string(), "ts"),
        n => (format!("Section {}", n + 1), "ts"),
    }
}

/// Strictly parse a binary `global mix database.dat` (GMD) file consisting of one or more
/// sequential `[u32 count]` sections, each containing `count` pairs of NUL-terminated
/// `(filename\0, description\0)` CP-1252/UTF-8 strings.
pub fn parse_gmd_bytes(bytes: &[u8]) -> AmeResult<GmdInfo> {
    if bytes.len() < 4 {
        return Err(AmeError::DecodeError(
            "Invalid Global MIX Database (GMD): file is shorter than 4 bytes.".to_string(),
        ));
    }
    if bytes.len() >= LMD_HEADER_SIGNATURE.len() && &bytes[..LMD_HEADER_SIGNATURE.len()] == LMD_HEADER_SIGNATURE {
        return Err(AmeError::DecodeError(
            "This file is a Local MIX Database (LMD), not a Global MIX Database (GMD).".to_string(),
        ));
    }

    let mut pos = 0usize;
    let mut sections: Vec<GmdSectionMeta> = Vec::new();
    let mut entries: Vec<GmdEntryInfo> = Vec::new();
    let mut described_count = 0usize;

    while pos < bytes.len() {
        if sections.len() >= MAX_GMD_SECTIONS {
            return Err(AmeError::DecodeError(
                "Invalid Global MIX Database (GMD): too many sections.".to_string(),
            ));
        }
        if pos + 4 > bytes.len() {
            return Err(AmeError::DecodeError(
                "Invalid Global MIX Database (GMD): truncated section header.".to_string(),
            ));
        }
        let count = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]) as usize;
        pos += 4;

        // Each entry requires at least 2 NUL terminators (`name\0desc\0`).
        let remaining = bytes.len() - pos;
        if count.saturating_mul(2) > remaining || entries.len().saturating_add(count) > MAX_GMD_TOTAL_ENTRIES {
            return Err(AmeError::DecodeError(format!(
                "Invalid Global MIX Database (GMD): implausible entry count ({count}) in section {}.",
                sections.len()
            )));
        }

        let sec_idx = sections.len();
        entries.reserve(count);
        for _ in 0..count {
            let rel_n = bytes[pos..].iter().position(|&b| b == 0).ok_or_else(|| {
                AmeError::DecodeError(
                    "Invalid Global MIX Database (GMD): unterminated filename string.".to_string(),
                )
            })?;
            let name_raw = &bytes[pos..pos + rel_n];
            pos += rel_n + 1;

            let rel_d = bytes[pos..].iter().position(|&b| b == 0).ok_or_else(|| {
                AmeError::DecodeError(
                    "Invalid Global MIX Database (GMD): unterminated description string.".to_string(),
                )
            })?;
            let desc_raw = &bytes[pos..pos + rel_d];
            pos += rel_d + 1;

            let name = match std::str::from_utf8(name_raw) {
                Ok(s) => s.to_string(),
                Err(_) => decode_cp1252(name_raw),
            };
            let description = if desc_raw.is_empty() {
                String::new()
            } else {
                described_count += 1;
                match std::str::from_utf8(desc_raw) {
                    Ok(s) => s.to_string(),
                    Err(_) => decode_cp1252(desc_raw),
                }
            };
            let id_ts = compute_id_ts(&name);
            let id_td = compute_id_td(&name);
            entries.push(GmdEntryInfo {
                section: sec_idx,
                id_ts,
                id_td,
                name,
                description,
            });
        }

        let (label, default_hash) = gmd_section_label(sec_idx);
        sections.push(GmdSectionMeta {
            index: sec_idx,
            label,
            default_hash: default_hash.to_string(),
            count,
        });
    }

    if sections.len() == 1 {
        sections[0].label = "All".to_string();
        sections[0].default_hash = "ts".to_string();
    }

    Ok(GmdInfo {
        section_count: sections.len(),
        entry_count: entries.len(),
        described_count,
        sections,
        entries,
    })
}

#[tauri::command]
pub async fn parse_gmd(target: MediaTarget) -> AmeResult<GmdInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_target_bytes(&target, MAX_GMD_READ_BYTES)?;
        parse_gmd_bytes(&bytes)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Complete Global MIX Cache file-type (`0..=72`) name table.
const GMC_FILE_TYPE_NAMES: [&str; 73] = [
    "aud",
    "avi",
    "big",
    "bin",
    "bink",
    "bmp",
    "clipboard",
    "csf",
    "cps",
    "csv",
    "dds",
    "dir",
    "drive",
    "fnt",
    "html",
    "hva",
    "ini",
    "jpeg",
    "jpeg (single)",
    "map (dune2)",
    "map (td)",
    "map (ra)",
    "map (ts)",
    "map (ts) preview",
    "map (ra2)",
    "mix",
    "mix (rg)",
    "mng",
    "mp3",
    "mrf",
    "ogg",
    "pak",
    "pal",
    "pal (jasc)",
    "pcx (single)",
    "pcx",
    "png (single)",
    "png",
    "pkt (ts)",
    "riff",
    "rules ini (ts)",
    "rules ini (ra2)",
    "shp (dune2)",
    "shp (td)",
    "shp (ts)",
    "sound ini (ts)",
    "sound ini (ra2)",
    "string table",
    "text",
    "tga",
    "tga (single)",
    "theme ini (ts)",
    "theme ini (ra2)",
    "icon (td)",
    "icon (ra)",
    "isotile",
    "voc",
    "vpl",
    "vqa",
    "vqp",
    "vxl",
    "w3d",
    "wav",
    "pcm wav",
    "ima adpcm wav",
    "wsa (dune2)",
    "wsa",
    "lmd",
    "mix unknown",
    "xif",
    "zip",
    "shortcut",
    "unknown",
];

fn gmc_game_info(game_id: u8) -> (&'static str, &'static str) {
    match game_id {
        0 => ("TD", "Tiberian Dawn"),
        1 => ("RA1", "Red Alert"),
        2 => ("TS", "Tiberian Sun"),
        3 => ("Dune2", "Dune 2"),
        4 => ("D2K", "Dune 2000"),
        5 => ("RA2", "Red Alert 2"),
        6 => ("YR", "Red Alert 2: Yuri's Revenge"),
        7 => ("RG", "Renegade"),
        8 => ("GEN", "Generals"),
        9 => ("ZH", "Generals: Zero Hour"),
        10 => ("EBFD", "Emperor: Battle for Dune"),
        11 => ("NOX", "Nox"),
        12 => ("BFME", "Battle for Middle-earth"),
        13 => ("BFME2", "Battle for Middle-earth II"),
        14 => ("TW", "Tiberium Wars"),
        15 => ("FS", "Tiberian Sun: Firestorm"),
        _ => ("Unknown", "Unknown"),
    }
}

fn gmc_file_type_name(type_id: u32) -> String {
    if let Some(&name) = GMC_FILE_TYPE_NAMES.get(type_id as usize) {
        name.to_string()
    } else {
        format!("type #{type_id}")
    }
}

fn build_sorted_gmc_type_counts(counts: &HashMap<u32, usize>) -> Vec<GmcTypeCount> {
    let mut out: Vec<GmcTypeCount> = counts
        .iter()
        .map(|(&type_id, &count)| GmcTypeCount {
            type_id,
            type_name: gmc_file_type_name(type_id),
            count,
        })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.type_id.cmp(&b.type_id)));
    out
}

fn try_parse_gmc_v5(bytes: &[u8], signature: u32, count: usize) -> Result<GmcInfo, String> {
    // Each v5 record requires at least 13 header bytes: crc(4) + ft_size(4) + game(1) + lmd_count(4).
    if count.saturating_mul(13) > bytes.len() - 8 {
        return Err("truncated v5 MIX cache records".to_string());
    }

    let mut pos = 8usize;
    let mut entries = Vec::with_capacity(count);
    let mut total_file_entries = 0usize;
    let mut lmd_mix_count = 0usize;
    let mut game_counts: HashMap<u8, usize> = HashMap::new();
    let mut type_totals_map: HashMap<u32, usize> = HashMap::new();

    for index in 0..count {
        if pos.checked_add(13).map_or(true, |end| end > bytes.len()) {
            return Err(format!("truncated v5 record header at index {index}"));
        }
        let crc = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        pos += 4;
        let ft_size =
            u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
                as usize;
        pos += 4;
        if ft_size % 4 != 0 {
            return Err(format!(
                "invalid v5 file type table byte length ({ft_size}) at index {index}"
            ));
        }
        let file_count = ft_size / 4;
        total_file_entries = total_file_entries
            .checked_add(file_count)
            .filter(|&tot| tot <= MAX_GMC_TOTAL_FILE_ENTRIES)
            .ok_or_else(|| "total cached file entries exceed safety limit".to_string())?;

        let game = bytes[pos];
        pos += 1;
        if game > MAX_GMC_GAME_ID {
            return Err(format!("implausible v5 game ID ({game}) at index {index}"));
        }

        let lmd_count =
            u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
                as usize;
        pos += 4;
        if lmd_count > MAX_GMC_LMD_INDICES {
            return Err(format!(
                "implausible v5 LMD index count ({lmd_count}) at index {index}"
            ));
        }

        let lmd_bytes = lmd_count
            .checked_mul(4)
            .ok_or_else(|| "LMD byte size overflow".to_string())?;
        let payload_bytes = lmd_bytes
            .checked_add(ft_size)
            .ok_or_else(|| "record payload size overflow".to_string())?;
        if pos
            .checked_add(payload_bytes)
            .map_or(true, |end| end > bytes.len())
        {
            return Err(format!("truncated v5 record payload at index {index}"));
        }

        let mut lmd_indices = Vec::with_capacity(lmd_count);
        for _ in 0..lmd_count {
            let lmd_idx =
                u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
            pos += 4;
            lmd_indices.push(lmd_idx);
        }
        if !lmd_indices.is_empty() {
            lmd_mix_count += 1;
        }

        let mut entry_type_map: HashMap<u32, usize> = HashMap::new();
        for _ in 0..file_count {
            let type_id =
                u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
            pos += 4;
            if type_id > MAX_GMC_FILE_TYPE_ID {
                return Err(format!(
                    "implausible file type ID ({type_id}) in v5 record {index}"
                ));
            }
            *entry_type_map.entry(type_id).or_insert(0) += 1;
            *type_totals_map.entry(type_id).or_insert(0) += 1;
        }

        let (game_tag, game_name) = gmc_game_info(game);
        *game_counts.entry(game).or_insert(0) += 1;
        entries.push(GmcMixEntry {
            index,
            crc,
            crc_hex: format!("0x{:08X}", crc),
            game_id: Some(game),
            game_tag: game_tag.to_string(),
            game_name: game_name.to_string(),
            file_count,
            lmd_indices,
            type_counts: build_sorted_gmc_type_counts(&entry_type_map),
        });
    }

    if pos != bytes.len() {
        return Err(format!(
            "unexpected trailing data after v5 records ({} extra bytes)",
            bytes.len() - pos
        ));
    }

    let mut games: Vec<GmcGameCount> = game_counts
        .into_iter()
        .map(|(game_id, cnt)| {
            let (tag, name) = gmc_game_info(game_id);
            GmcGameCount {
                game_id,
                game_tag: tag.to_string(),
                game_name: name.to_string(),
                count: cnt,
            }
        })
        .collect();
    games.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.game_id.cmp(&b.game_id)));

    Ok(GmcInfo {
        format_variant: "v5".to_string(),
        signature_hex: format!("0x{:08X}", signature),
        mix_count: entries.len(),
        total_file_entries,
        lmd_mix_count,
        has_game_info: true,
        games,
        type_totals: build_sorted_gmc_type_counts(&type_totals_map),
        entries,
    })
}

fn try_parse_gmc_classic(bytes: &[u8], signature: u32, count: usize) -> Result<GmcInfo, String> {
    // Each classic record requires at least 8 header bytes: crc(4) + ft_size(4).
    if count.saturating_mul(8) > bytes.len() - 8 {
        return Err("truncated classic MIX cache records".to_string());
    }

    let mut pos = 8usize;
    let mut entries = Vec::with_capacity(count);
    let mut total_file_entries = 0usize;
    let mut type_totals_map: HashMap<u32, usize> = HashMap::new();

    for index in 0..count {
        if pos.checked_add(8).map_or(true, |end| end > bytes.len()) {
            return Err(format!("truncated classic record header at index {index}"));
        }
        let crc = u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        pos += 4;
        let ft_size =
            u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
                as usize;
        pos += 4;
        if ft_size % 4 != 0 {
            return Err(format!(
                "invalid classic file type table byte length ({ft_size}) at index {index}"
            ));
        }
        let file_count = ft_size / 4;
        total_file_entries = total_file_entries
            .checked_add(file_count)
            .filter(|&tot| tot <= MAX_GMC_TOTAL_FILE_ENTRIES)
            .ok_or_else(|| "total cached file entries exceed safety limit".to_string())?;

        if pos
            .checked_add(ft_size)
            .map_or(true, |end| end > bytes.len())
        {
            return Err(format!("truncated classic record payload at index {index}"));
        }

        let mut entry_type_map: HashMap<u32, usize> = HashMap::new();
        for _ in 0..file_count {
            let type_id =
                u32::from_le_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
            pos += 4;
            if type_id > MAX_GMC_FILE_TYPE_ID {
                return Err(format!(
                    "implausible file type ID ({type_id}) in classic record {index}"
                ));
            }
            *entry_type_map.entry(type_id).or_insert(0) += 1;
            *type_totals_map.entry(type_id).or_insert(0) += 1;
        }

        entries.push(GmcMixEntry {
            index,
            crc,
            crc_hex: format!("0x{:08X}", crc),
            game_id: None,
            game_tag: String::new(),
            game_name: String::new(),
            file_count,
            lmd_indices: Vec::new(),
            type_counts: build_sorted_gmc_type_counts(&entry_type_map),
        });
    }

    if pos != bytes.len() {
        return Err(format!(
            "unexpected trailing data after classic records ({} extra bytes)",
            bytes.len() - pos
        ));
    }

    Ok(GmcInfo {
        format_variant: "classic".to_string(),
        signature_hex: format!("0x{:08X}", signature),
        mix_count: entries.len(),
        total_file_entries,
        lmd_mix_count: 0,
        has_game_info: false,
        games: Vec::new(),
        type_totals: build_sorted_gmc_type_counts(&type_totals_map),
        entries,
    })
}

/// Strictly parse a `global mix cache.dat` (GMC) file, automatically supporting both
/// extended v5 (`probe-v5-game` with per-MIX game IDs and LMD index lists) and classic
/// v1–v4 cache layouts while rejecting truncated or structurally invalid blobs.
pub fn parse_gmc_bytes(bytes: &[u8]) -> AmeResult<GmcInfo> {
    if bytes.len() < 8 {
        return Err(AmeError::DecodeError(
            "Invalid Global MIX Cache (GMC): file is shorter than 8 bytes.".to_string(),
        ));
    }
    if bytes.len() as u64 > MAX_GMC_READ_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Global MIX Cache (GMC) exceeds maximum size of {} bytes.",
            MAX_GMC_READ_BYTES
        )));
    }
    if bytes.len() >= LMD_HEADER_SIGNATURE.len()
        && &bytes[..LMD_HEADER_SIGNATURE.len()] == LMD_HEADER_SIGNATURE
    {
        return Err(AmeError::DecodeError(
            "This file is a Local MIX Database (LMD), not a Global MIX Cache (GMC).".to_string(),
        ));
    }

    let signature = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let count = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if count > MAX_GMC_MIX_COUNT {
        return Err(AmeError::DecodeError(format!(
            "Invalid Global MIX Cache (GMC): implausible MIX count ({count})."
        )));
    }

    if signature == GMC_V5_SIGNATURE {
        match try_parse_gmc_v5(bytes, signature, count) {
            Ok(info) => Ok(info),
            Err(v5_err) => try_parse_gmc_classic(bytes, signature, count).map_err(|classic_err| {
                AmeError::DecodeError(format!(
                    "Invalid Global MIX Cache (GMC): v5 parse failed ({v5_err}); classic fallback failed ({classic_err})."
                ))
            }),
        }
    } else {
        match try_parse_gmc_classic(bytes, signature, count) {
            Ok(info) => Ok(info),
            Err(classic_err) => try_parse_gmc_v5(bytes, signature, count).map_err(|v5_err| {
                AmeError::DecodeError(format!(
                    "Invalid Global MIX Cache (GMC): classic parse failed ({classic_err}); v5 fallback failed ({v5_err})."
                ))
            }),
        }
    }
}

#[tauri::command]
pub async fn parse_gmc(target: MediaTarget) -> AmeResult<GmcInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_target_bytes(&target, MAX_GMC_READ_BYTES)?;
        parse_gmc_bytes(&bytes)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn build_sample_csf() -> Vec<u8> {
        let mut out = Vec::new();
        // Header: magic " FSC", version 3, label_count 3, string_count 2, reserved 0, lang 0 (US)
        out.extend_from_slice(b" FSC");
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());

        // Label 1: standard " RTS"
        let lbl1 = b"NAME:MTNK";
        out.extend_from_slice(b" LBL");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(lbl1.len() as u32).to_le_bytes());
        out.extend_from_slice(lbl1);
        out.extend_from_slice(b" RTS");
        let val1: Vec<u16> = "Grizzly Battle Tank".encode_utf16().collect();
        out.extend_from_slice(&(val1.len() as u32).to_le_bytes());
        for u in val1 {
            let [lo, hi] = u.to_le_bytes();
            out.push(!lo);
            out.push(!hi);
        }

        // Label 2: wide "WRTS" with voice extra tag
        let lbl2 = b"EVA:UnitReady";
        out.extend_from_slice(b" LBL");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(lbl2.len() as u32).to_le_bytes());
        out.extend_from_slice(lbl2);
        out.extend_from_slice(b"WRTS");
        let val2: Vec<u16> = "Unit ready.".encode_utf16().collect();
        out.extend_from_slice(&(val2.len() as u32).to_le_bytes());
        for u in val2 {
            let [lo, hi] = u.to_le_bytes();
            out.push(!lo);
            out.push(!hi);
        }
        let extra2 = b"ceva001";
        out.extend_from_slice(&(extra2.len() as u32).to_le_bytes());
        out.extend_from_slice(extra2);

        // Label 3: empty label (num_strings == 0)
        let lbl3 = b"EMPTY:TAG";
        out.extend_from_slice(b" LBL");
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(lbl3.len() as u32).to_le_bytes());
        out.extend_from_slice(lbl3);

        out
    }

    #[test]
    fn csf_roundtrip_and_invalid_magic_rejection() {
        let raw = build_sample_csf();
        let parsed = parse_csf_bytes(&raw).expect("valid CSF");
        assert_eq!(parsed.version, 3);
        assert_eq!(parsed.language_id, 0);
        assert_eq!(parsed.language_name, "English (US)");
        assert_eq!(parsed.label_count, 3);
        assert_eq!(parsed.string_count, 2);
        assert_eq!(parsed.extra_count, 1);
        assert_eq!(parsed.header_label_count, 3);
        assert_eq!(parsed.header_string_count, 2);
        assert_eq!(parsed.labels.len(), 3);
        assert_eq!(parsed.labels[0].name, "NAME:MTNK");
        assert_eq!(parsed.labels[0].strings.len(), 1);
        assert_eq!(parsed.labels[0].strings[0].value, "Grizzly Battle Tank");
        assert_eq!(parsed.labels[0].strings[0].extra, None);
        assert_eq!(parsed.labels[1].name, "EVA:UnitReady");
        assert_eq!(parsed.labels[1].strings.len(), 1);
        assert_eq!(parsed.labels[1].strings[0].value, "Unit ready.");
        assert_eq!(parsed.labels[1].strings[0].extra.as_deref(), Some("ceva001"));
        assert_eq!(parsed.labels[2].name, "EMPTY:TAG");
        assert!(parsed.labels[2].strings.is_empty());

        // Invalid magic and truncated input must error cleanly without panic
        assert!(parse_csf_bytes(b"NOPE01234567890123456789").is_err());
        assert!(parse_csf_bytes(b" FSC\x03\x00").is_err());
        assert!(parse_csf_bytes(&raw[..raw.len() - 5]).is_err());
    }

    #[test]
    fn text_preview_decodes_utf8_utf16_cp1252_and_detects_binary() {
        // UTF-8 with BOM
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice("[General]\nName=Tank — Alpha ✓\n".as_bytes());
        let r1 = decode_text_preview_bytes(&utf8_bom, utf8_bom.len() as u64);
        assert_eq!(r1.encoding, "UTF-8 BOM");
        assert_eq!(r1.line_ending, "LF");
        assert_eq!(r1.line_count, 2);
        assert!(!r1.truncated);
        assert!(!r1.is_likely_binary);
        assert!(r1.text.contains("Tank — Alpha ✓"));

        // UTF-16 LE with BOM
        let mut utf16_le = vec![0xFF, 0xFE];
        for u in "Hello\nWorld".encode_utf16() {
            utf16_le.extend_from_slice(&u.to_le_bytes());
        }
        let r2 = decode_text_preview_bytes(&utf16_le, utf16_le.len() as u64);
        assert_eq!(r2.encoding, "UTF-16 LE");
        assert_eq!(r2.text, "Hello\nWorld");
        assert_eq!(r2.line_count, 2);
        assert!(!r2.is_likely_binary);

        // Windows-1252 fallback (0x80 = Euro, 0x96 = en-dash, 0xFC = u-umlaut)
        let cp1252 = b"Cost=50\x80\nGr\xfc\xdf\x96Beta";
        let r3 = decode_text_preview_bytes(cp1252, (cp1252.len() + 100) as u64);
        assert_eq!(r3.encoding, "Windows-1252");
        assert_eq!(r3.text, "Cost=50€\nGrüß–Beta");
        assert!(r3.truncated);
        assert!(!r3.is_likely_binary);

        // Binary detection (contains NUL bytes)
        let bin = [0x89, b'P', b'N', b'G', 0x00, 0x01, 0x02, 0x03];
        let r4 = decode_text_preview_bytes(&bin, bin.len() as u64);
        assert!(r4.is_likely_binary);
    }

    #[test]
    fn hex_chunk_paging_on_disk_target() {
        let dir = std::env::temp_dir().join(format!(
            "ame-inspect-hex-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("sample.bin");
        let payload: Vec<u8> = (0u8..=255u8).cycle().take(500).collect();
        {
            let mut f = File::create(&file_path).expect("create sample");
            f.write_all(&payload).expect("write sample");
        }

        let target = MediaTarget::Disk {
            path: file_path.to_string_lossy().to_string(),
        };

        let (total1, chunk1) = read_target_slice(&target, 0, 64).expect("chunk 1");
        assert_eq!(total1, 500);
        assert_eq!(chunk1, &payload[0..64]);

        let (total2, chunk2) = read_target_slice(&target, 480, 64).expect("chunk 2");
        assert_eq!(total2, 500);
        assert_eq!(chunk2, &payload[480..500]);

        let (total3, chunk3) = read_target_slice(&target, 600, 64).expect("past EOF");
        assert_eq!(total3, 500);
        assert!(chunk3.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lmd_info_computes_exact_hashes_and_rejects_invalid() {
        let raw = crate::mix::lmd::build_lmd(
            MixGame::Yr,
            &["rules.ini".to_string(), "ra2.mix".to_string()],
        );
        let info = parse_lmd_info_bytes(&raw, None).expect("valid LMD");
        assert_eq!(info.game, MixGame::Yr);
        assert_eq!(info.hash_game, MixGame::Yr);
        assert_eq!(info.hash_family, "CRC-32");
        assert_eq!(info.entry_count, 2);
        assert_eq!(info.entries[0].id_hex, "0xF025A96C");
        assert_eq!(info.entries[0].name, "rules.ini");
        assert_eq!(info.entries[1].id_hex, "0x5A40D295");
        assert_eq!(info.entries[1].name, "ra2.mix");

        // Enclosing TD MIX override recomputes IDs with TD/RA1 hash algorithm
        let td_info = parse_lmd_info_bytes(&raw, Some(MixGame::Td)).expect("valid LMD with TD override");
        assert_eq!(td_info.hash_game, MixGame::Td);
        assert_eq!(td_info.hash_family, "TD/RA1");
        assert_eq!(td_info.entries[0].id_hex, "0xB1C3B238");

        // Unknown override falls back to LMD header game
        let unk_info = parse_lmd_info_bytes(&raw, Some(MixGame::Unknown)).expect("fallback to header game");
        assert_eq!(unk_info.hash_game, MixGame::Yr);
        assert_eq!(unk_info.entries[0].id_hex, "0xF025A96C");

        // Invalid payload errors cleanly
        assert!(parse_lmd_info_bytes(b"not an lmd file", None).is_err());
    }

    #[test]
    fn gmd_single_and_multi_section_parse_and_validation() {
        let mut single = Vec::new();
        single.extend_from_slice(&2u32.to_le_bytes());
        single.extend_from_slice(b"rules.ini\0Main rules file\0");
        single.extend_from_slice(b"00-i012.aud\0\0");

        let g1 = parse_gmd_bytes(&single).expect("valid single-section GMD");
        assert_eq!(g1.section_count, 1);
        assert_eq!(g1.entry_count, 2);
        assert_eq!(g1.described_count, 1);
        assert_eq!(g1.entries[0].id_ts, 0xF025_A96C);
        assert_eq!(g1.entries[0].id_td, 0xB1C3_B238);
        assert_eq!(g1.entries[0].description, "Main rules file");
        assert_eq!(g1.entries[1].description, "");

        let mut multi = Vec::new();
        multi.extend_from_slice(&1u32.to_le_bytes());
        multi.extend_from_slice(b"conquer.mix\0TD core\0");
        multi.extend_from_slice(&0u32.to_le_bytes());
        multi.extend_from_slice(&1u32.to_le_bytes());
        multi.extend_from_slice(b"ra2.mix\0Caf\xe9\0"); // CP-1252 byte 0xE9 (Latin small letter e with acute)

        let g2 = parse_gmd_bytes(&multi).expect("valid multi-section GMD");
        assert_eq!(g2.section_count, 3);
        assert_eq!(g2.sections[0].label, "TD");
        assert_eq!(g2.sections[2].label, "TS");
        assert_eq!(g2.entries[1].section, 2);
        assert_eq!(g2.entries[1].id_ts, 0x5A40_D295);
        assert_eq!(g2.entries[1].description, "Café");

        // Rejects LMD signature, truncated streams, and trailing garbage
        let lmd_raw = crate::mix::lmd::build_lmd(MixGame::Ra2, &["rules.ini".to_string()]);
        assert!(parse_gmd_bytes(&lmd_raw).is_err());
        assert!(parse_gmd_bytes(&single[..single.len() - 1]).is_err());
        let mut with_tail = single.clone();
        with_tail.extend_from_slice(&[0xFF, 0xFF]);
        assert!(parse_gmd_bytes(&with_tail).is_err());
    }

    fn build_synthetic_gmc_v5(
        signature: u32,
        records: &[(u32, u8, &[u32], &[u32])],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&signature.to_le_bytes());
        out.extend_from_slice(&(records.len() as u32).to_le_bytes());
        for &(crc, game, lmd_indices, file_types) in records {
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&((file_types.len() * 4) as u32).to_le_bytes());
            out.push(game);
            out.extend_from_slice(&(lmd_indices.len() as u32).to_le_bytes());
            for &idx in lmd_indices {
                out.extend_from_slice(&idx.to_le_bytes());
            }
            for &ft in file_types {
                out.extend_from_slice(&ft.to_le_bytes());
            }
        }
        out
    }

    fn build_synthetic_gmc_classic(signature: u32, records: &[(u32, &[u32])]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&signature.to_le_bytes());
        out.extend_from_slice(&(records.len() as u32).to_le_bytes());
        for &(crc, file_types) in records {
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&((file_types.len() * 4) as u32).to_le_bytes());
            for &ft in file_types {
                out.extend_from_slice(&ft.to_le_bytes());
            }
        }
        out
    }

    #[test]
    fn gmc_v5_parse_game_and_type_breakdown_ordering() {
        let raw = build_synthetic_gmc_v5(
            GMC_V5_SIGNATURE,
            &[
                // Entry 0: RA2 (5), 1 LMD index, types: 2x shp(ts)(44), 1x lmd(67), 1x aud(0)
                (0x8095_FB6C, 5, &[2], &[44, 0, 67, 44]),
                // Entry 1: YR (6), no LMD, types: 2x isotile(55), 1x unknown(72), 1x custom type 99
                (0x1122_3344, 6, &[], &[55, 72, 55, 99]),
                // Entry 2: RA2 (5), 2 LMD indices, types: 1x shp(ts)(44), 1x aud(0)
                (0xAABB_CCDD, 5, &[0, 1], &[44, 0]),
                // Entry 3: TS (2), no LMD, empty file_types (tie in game count=1 with YR(6) & Unknown(20))
                (0x0000_0001, 2, &[], &[]),
                // Entry 4: Unknown game ID (20), no LMD, 1x ini(16)
                (0xDEAD_BEEF, 20, &[], &[16]),
            ],
        );

        let info = parse_gmc_bytes(&raw).expect("valid v5 GMC");
        assert_eq!(info.format_variant, "v5");
        assert_eq!(info.signature_hex, "0x7498B2F1");
        assert_eq!(info.mix_count, 5);
        assert_eq!(info.total_file_entries, 11);
        assert_eq!(info.lmd_mix_count, 2);
        assert!(info.has_game_info);

        // Games sorted by count desc, then game_id asc: RA2(5, cnt=2), TS(2, cnt=1), YR(6, cnt=1), Unknown(20, cnt=1)
        assert_eq!(
            info.games,
            vec![
                GmcGameCount {
                    game_id: 5,
                    game_tag: "RA2".to_string(),
                    game_name: "Red Alert 2".to_string(),
                    count: 2,
                },
                GmcGameCount {
                    game_id: 2,
                    game_tag: "TS".to_string(),
                    game_name: "Tiberian Sun".to_string(),
                    count: 1,
                },
                GmcGameCount {
                    game_id: 6,
                    game_tag: "YR".to_string(),
                    game_name: "Red Alert 2: Yuri's Revenge".to_string(),
                    count: 1,
                },
                GmcGameCount {
                    game_id: 20,
                    game_tag: "Unknown".to_string(),
                    game_name: "Unknown".to_string(),
                    count: 1,
                },
            ]
        );

        // Type totals sorted by count desc, then type_id asc:
        // shp(ts)(44):3, aud(0):2, isotile(55):2, ini(16):1, lmd(67):1, unknown(72):1, custom 99:1
        assert_eq!(
            info.type_totals,
            vec![
                GmcTypeCount { type_id: 44, type_name: "shp (ts)".to_string(), count: 3 },
                GmcTypeCount { type_id: 0, type_name: "aud".to_string(), count: 2 },
                GmcTypeCount { type_id: 55, type_name: "isotile".to_string(), count: 2 },
                GmcTypeCount { type_id: 16, type_name: "ini".to_string(), count: 1 },
                GmcTypeCount { type_id: 67, type_name: "lmd".to_string(), count: 1 },
                GmcTypeCount { type_id: 72, type_name: "unknown".to_string(), count: 1 },
                GmcTypeCount { type_id: 99, type_name: "type #99".to_string(), count: 1 },
            ]
        );

        // Entry 0 checks (including tiebreak ordering: 44(cnt=2), 0(cnt=1), 67(cnt=1))
        assert_eq!(info.entries[0].index, 0);
        assert_eq!(info.entries[0].crc, 0x8095_FB6C);
        assert_eq!(info.entries[0].crc_hex, "0x8095FB6C");
        assert_eq!(info.entries[0].game_id, Some(5));
        assert_eq!(info.entries[0].game_tag, "RA2");
        assert_eq!(info.entries[0].game_name, "Red Alert 2");
        assert_eq!(info.entries[0].file_count, 4);
        assert_eq!(info.entries[0].lmd_indices, vec![2]);
        assert_eq!(
            info.entries[0].type_counts,
            vec![
                GmcTypeCount { type_id: 44, type_name: "shp (ts)".to_string(), count: 2 },
                GmcTypeCount { type_id: 0, type_name: "aud".to_string(), count: 1 },
                GmcTypeCount { type_id: 67, type_name: "lmd".to_string(), count: 1 },
            ]
        );

        // Verify exact camelCase JSON DTO contract shared with frontend gmc-viewer
        let json = serde_json::to_value(&info).expect("serialize GmcInfo");
        assert_eq!(json["formatVariant"], "v5");
        assert_eq!(json["signatureHex"], "0x7498B2F1");
        assert_eq!(json["mixCount"], 5);
        assert_eq!(json["totalFileEntries"], 11);
        assert_eq!(json["lmdMixCount"], 2);
        assert_eq!(json["hasGameInfo"], true);
        assert_eq!(json["games"][0]["gameId"], 5);
        assert_eq!(json["games"][0]["gameTag"], "RA2");
        assert_eq!(json["games"][0]["gameName"], "Red Alert 2");
        assert_eq!(json["games"][0]["count"], 2);
        assert_eq!(json["typeTotals"][0]["typeId"], 44);
        assert_eq!(json["typeTotals"][0]["typeName"], "shp (ts)");
        assert_eq!(json["typeTotals"][0]["count"], 3);
        assert_eq!(json["entries"][0]["index"], 0);
        assert_eq!(json["entries"][0]["crc"], 0x8095_FB6Cu64);
        assert_eq!(json["entries"][0]["crcHex"], "0x8095FB6C");
        assert_eq!(json["entries"][0]["gameId"], 5);
        assert_eq!(json["entries"][0]["gameTag"], "RA2");
        assert_eq!(json["entries"][0]["gameName"], "Red Alert 2");
        assert_eq!(json["entries"][0]["fileCount"], 4);
        assert_eq!(json["entries"][0]["lmdIndices"], serde_json::json!([2]));
        assert_eq!(json["entries"][0]["typeCounts"][0]["typeId"], 44);

        // Empty v5 cache (8 bytes)
        let empty_v5 = build_synthetic_gmc_v5(GMC_V5_SIGNATURE, &[]);
        let empty_info = parse_gmc_bytes(&empty_v5).expect("valid empty v5");
        assert_eq!(empty_info.format_variant, "v5");
        assert_eq!(empty_info.mix_count, 0);
        assert!(empty_info.has_game_info);
        assert!(empty_info.entries.is_empty());

        // Alternate-signature v5 layout falls back cleanly to v5 when classic fails EOF
        let alt_v5 = build_synthetic_gmc_v5(0xCAFE_BABE, &[(0x0102_0304, 15, &[0], &[67, 44])]);
        let alt_info = parse_gmc_bytes(&alt_v5).expect("valid alt-sig v5");
        assert_eq!(alt_info.format_variant, "v5");
        assert_eq!(alt_info.signature_hex, "0xCAFEBABE");
        assert_eq!(alt_info.entries[0].game_tag, "FS");
        assert_eq!(alt_info.entries[0].game_name, "Tiberian Sun: Firestorm");

        // Complete 73-entry file type table and all 16 known game IDs spot check
        assert_eq!(GMC_FILE_TYPE_NAMES.len(), 73);
        assert_eq!(gmc_file_type_name(0), "aud");
        assert_eq!(gmc_file_type_name(44), "shp (ts)");
        assert_eq!(gmc_file_type_name(55), "isotile");
        assert_eq!(gmc_file_type_name(63), "pcm wav");
        assert_eq!(gmc_file_type_name(64), "ima adpcm wav");
        assert_eq!(gmc_file_type_name(67), "lmd");
        assert_eq!(gmc_file_type_name(72), "unknown");
        assert_eq!(gmc_file_type_name(73), "type #73");
        assert_eq!(gmc_game_info(0), ("TD", "Tiberian Dawn"));
        assert_eq!(gmc_game_info(1), ("RA1", "Red Alert"));
        assert_eq!(gmc_game_info(3), ("Dune2", "Dune 2"));
        assert_eq!(gmc_game_info(4), ("D2K", "Dune 2000"));
        assert_eq!(gmc_game_info(7), ("RG", "Renegade"));
        assert_eq!(gmc_game_info(8), ("GEN", "Generals"));
        assert_eq!(gmc_game_info(9), ("ZH", "Generals: Zero Hour"));
        assert_eq!(gmc_game_info(10), ("EBFD", "Emperor: Battle for Dune"));
        assert_eq!(gmc_game_info(11), ("NOX", "Nox"));
        assert_eq!(gmc_game_info(12), ("BFME", "Battle for Middle-earth"));
        assert_eq!(gmc_game_info(13), ("BFME2", "Battle for Middle-earth II"));
        assert_eq!(gmc_game_info(14), ("TW", "Tiberium Wars"));
        assert_eq!(gmc_game_info(15), ("FS", "Tiberian Sun: Firestorm"));
        assert_eq!(gmc_game_info(16), ("Unknown", "Unknown"));
    }

    #[test]
    fn gmc_classic_parse_and_auto_detection() {
        let raw = build_synthetic_gmc_classic(
            0x1234_5678,
            &[
                (0x0011_2233, &[62, 62, 32]),
                (0x4455_6677, &[32, 60, 15]),
            ],
        );

        let info = parse_gmc_bytes(&raw).expect("valid classic GMC");
        assert_eq!(info.format_variant, "classic");
        assert_eq!(info.signature_hex, "0x12345678");
        assert_eq!(info.mix_count, 2);
        assert_eq!(info.total_file_entries, 6);
        assert_eq!(info.lmd_mix_count, 0);
        assert!(!info.has_game_info);
        assert!(info.games.is_empty());

        // Type totals: pal(32):2, wav(62):2, hva(15):1, vxl(60):1
        assert_eq!(
            info.type_totals,
            vec![
                GmcTypeCount { type_id: 32, type_name: "pal".to_string(), count: 2 },
                GmcTypeCount { type_id: 62, type_name: "wav".to_string(), count: 2 },
                GmcTypeCount { type_id: 15, type_name: "hva".to_string(), count: 1 },
                GmcTypeCount { type_id: 60, type_name: "vxl".to_string(), count: 1 },
            ]
        );

        assert_eq!(info.entries[0].crc_hex, "0x00112233");
        assert_eq!(info.entries[0].game_id, None);
        assert_eq!(info.entries[0].game_tag, "");
        assert_eq!(info.entries[0].game_name, "");
        assert!(info.entries[0].lmd_indices.is_empty());
        assert_eq!(info.entries[0].file_count, 3);

        let classic_json = serde_json::to_value(&info).expect("serialize classic GmcInfo");
        assert_eq!(classic_json["formatVariant"], "classic");
        assert_eq!(classic_json["hasGameInfo"], false);
        assert!(classic_json["entries"][0]["gameId"].is_null());
        assert_eq!(classic_json["entries"][0]["gameTag"], "");
        assert_eq!(classic_json["entries"][0]["gameName"], "");

        // Empty classic cache (8 bytes, non-v5 signature)
        let empty_classic = build_synthetic_gmc_classic(0x0102_0304, &[]);
        let empty_info = parse_gmc_bytes(&empty_classic).expect("valid empty classic");
        assert_eq!(empty_info.format_variant, "classic");
        assert!(!empty_info.has_game_info);
        assert_eq!(empty_info.mix_count, 0);
    }

    #[test]
    fn gmc_rejects_invalid_truncated_and_malformed_inputs() {
        // Shorter than 8 bytes
        assert!(parse_gmc_bytes(&[]).is_err());
        assert!(parse_gmc_bytes(&[0xF1, 0xB2, 0x98, 0x74, 0, 0, 0]).is_err());

        // LMD signature rejected
        let lmd_raw = crate::mix::lmd::build_lmd(MixGame::Yr, &["rules.ini".to_string()]);
        assert!(parse_gmc_bytes(&lmd_raw).is_err());

        // Implausible count > 200_000
        let mut huge_count = Vec::new();
        huge_count.extend_from_slice(&GMC_V5_SIGNATURE.to_le_bytes());
        huge_count.extend_from_slice(&200_001u32.to_le_bytes());
        assert!(parse_gmc_bytes(&huge_count).is_err());

        // Truncated v5 & classic streams
        let v5 = build_synthetic_gmc_v5(GMC_V5_SIGNATURE, &[(0x1234, 5, &[0], &[44, 67])]);
        assert!(parse_gmc_bytes(&v5[..v5.len() - 1]).is_err());
        let mut v5_tail = v5.clone();
        v5_tail.push(0x00);
        assert!(parse_gmc_bytes(&v5_tail).is_err());

        let classic = build_synthetic_gmc_classic(0x2233_4455, &[(0x1234, &[44, 67])]);
        assert!(parse_gmc_bytes(&classic[..classic.len() - 1]).is_err());
        let mut classic_tail = classic.clone();
        classic_tail.push(0x00);
        assert!(parse_gmc_bytes(&classic_tail).is_err());

        // ft_size not divisible by 4
        let mut bad_ft_size = Vec::new();
        bad_ft_size.extend_from_slice(&GMC_V5_SIGNATURE.to_le_bytes());
        bad_ft_size.extend_from_slice(&1u32.to_le_bytes());
        bad_ft_size.extend_from_slice(&0x1111u32.to_le_bytes());
        bad_ft_size.extend_from_slice(&5u32.to_le_bytes()); // not % 4
        bad_ft_size.push(5);
        bad_ft_size.extend_from_slice(&0u32.to_le_bytes());
        bad_ft_size.extend_from_slice(&[0u8; 5]);
        assert!(parse_gmc_bytes(&bad_ft_size).is_err());

        // game > 32
        let bad_game = build_synthetic_gmc_v5(GMC_V5_SIGNATURE, &[(0x1234, 33, &[], &[44])]);
        assert!(parse_gmc_bytes(&bad_game).is_err());

        // lmd_count > 4096
        let mut bad_lmd = Vec::new();
        bad_lmd.extend_from_slice(&GMC_V5_SIGNATURE.to_le_bytes());
        bad_lmd.extend_from_slice(&1u32.to_le_bytes());
        bad_lmd.extend_from_slice(&0x1234u32.to_le_bytes());
        bad_lmd.extend_from_slice(&0u32.to_le_bytes());
        bad_lmd.push(5);
        bad_lmd.extend_from_slice(&4097u32.to_le_bytes());
        bad_lmd.resize(bad_lmd.len() + 4097 * 4, 0);
        assert!(parse_gmc_bytes(&bad_lmd).is_err());

        // file_types value >= 256 (both v5 and classic)
        let bad_ft_v5 = build_synthetic_gmc_v5(GMC_V5_SIGNATURE, &[(0x1234, 5, &[], &[256])]);
        assert!(parse_gmc_bytes(&bad_ft_v5).is_err());
        let bad_ft_classic = build_synthetic_gmc_classic(0x5566_7788, &[(0x1234, &[256])]);
        assert!(parse_gmc_bytes(&bad_ft_classic).is_err());

        // Total file entries > 5_000_000 rejected cleanly before allocation
        let mut huge_ft = Vec::new();
        huge_ft.extend_from_slice(&GMC_V5_SIGNATURE.to_le_bytes());
        huge_ft.extend_from_slice(&1u32.to_le_bytes());
        huge_ft.extend_from_slice(&0x1234u32.to_le_bytes());
        huge_ft.extend_from_slice(&((5_000_001u32) * 4).to_le_bytes());
        huge_ft.push(5);
        huge_ft.extend_from_slice(&0u32.to_le_bytes());
        assert!(parse_gmc_bytes(&huge_ft).is_err());
    }

    #[test]
    fn text_save_encodings_line_endings_and_filename_validation() {
        assert_eq!(MAX_TEXT_PREVIEW_BYTES, 16 * 1024 * 1024);

        // Line ending detection
        assert_eq!(detect_line_ending("a\r\nb\r\n"), "CRLF");
        assert_eq!(detect_line_ending("a\nb\n"), "LF");
        assert_eq!(detect_line_ending("a\rb\r"), "CR");
        assert_eq!(detect_line_ending("a\r\nb\nc"), "MIXED");
        assert_eq!(detect_line_ending("a\rb\nc"), "MIXED");
        let expected_empty = if cfg!(target_os = "windows") {
            "CRLF"
        } else {
            "LF"
        };
        assert_eq!(detect_line_ending(""), expected_empty);
        assert_eq!(detect_line_ending("single line"), expected_empty);

        // Line ending normalization
        let mixed = "one\r\ntwo\nthree\rfour";
        assert_eq!(
            normalize_line_endings(mixed, "KEEP").unwrap().as_ref(),
            mixed
        );
        assert_eq!(
            normalize_line_endings(mixed, "crlf").unwrap().as_ref(),
            "one\r\ntwo\r\nthree\r\nfour"
        );
        assert_eq!(
            normalize_line_endings(mixed, "LF").unwrap().as_ref(),
            "one\ntwo\nthree\nfour"
        );
        assert!(normalize_line_endings(mixed, "CR").is_err());
        assert!(normalize_line_endings(mixed, "NEL").is_err());

        // Plain UTF-8 (no BOM) and Windows-1252 (ANSI) roundtrip cleanly via preview decoder
        let sample = "[General]\r\nCost=50€\r\nNote=Alpha — ✓\r\n";
        let (u8_bytes, u8_lossy) = encode_text_with_encoding(sample, "UTF-8").unwrap();
        assert_eq!(u8_lossy, 0);
        assert!(!u8_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let d_u8 = decode_text_preview_bytes(&u8_bytes, u8_bytes.len() as u64);
        assert_eq!(d_u8.encoding, "UTF-8");
        assert_eq!(d_u8.line_ending, "CRLF");
        assert_eq!(d_u8.text, sample);

        // Windows-1252 and ANSI alias preserve Euro and em-dash while counting unmappable symbols
        let (cp_bytes, cp_lossy) = encode_text_with_encoding(sample, "Windows-1252").unwrap();
        assert_eq!(cp_lossy, 1);
        let d_cp = decode_text_preview_bytes(&cp_bytes, cp_bytes.len() as u64);
        assert_eq!(d_cp.encoding, "Windows-1252");
        assert_eq!(d_cp.text, "[General]\r\nCost=50€\r\nNote=Alpha — ?\r\n");

        let (ansi_bytes, ansi_lossy) = encode_text_with_encoding(sample, "ansi").unwrap();
        assert_eq!(ansi_lossy, 1);
        assert_eq!(ansi_bytes, cp_bytes);

        // BOM and UTF-16 encodings are rejected on save to protect classic INI parsers
        assert!(encode_text_with_encoding(sample, "UTF-8 BOM").is_err());
        assert!(encode_text_with_encoding(sample, "UTF-16 LE").is_err());
        assert!(encode_text_with_encoding(sample, "UTF-16 BE").is_err());
        assert!(encode_text_with_encoding("hi", "Shift-JIS").is_err());

        // Filename validation rejects empty, traversal, and path separators
        assert_eq!(validate_text_filename("rulesmd.ini").unwrap(), "rulesmd.ini");
        assert_eq!(validate_text_filename("  art.ini  ").unwrap(), "art.ini");
        assert!(validate_text_filename("").is_err());
        assert!(validate_text_filename("   ").is_err());
        assert!(validate_text_filename("sub/rules.ini").is_err());
        assert!(validate_text_filename(r"sub\rules.ini").is_err());
        assert!(validate_text_filename("../rules.ini").is_err());
        assert!(validate_text_filename("bad..name.ini").is_err());
        assert!(validate_text_filename("CON").is_err());
    }

    #[test]
    fn hex_search_wildcard_wrap_and_directions() {
        let dir = std::env::temp_dir().join(format!(
            "ame-inspect-hex-wild-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file_path = dir.join("wild.bin");
        let payload: Vec<u8> = vec![
            0x01, 0x02, 0xDE, 0x41, 0xBE, 0xEF, 0x09, 0x0A,
            0xDE, 0x4F, 0xBE, 0xEF, 0x11, 0x22, 0xDE, 0x55,
            0xBE, 0xEF, 0x99,
        ];
        std::fs::write(&file_path, &payload).expect("write payload");
        let target = MediaTarget::Disk {
            path: file_path.to_string_lossy().to_string(),
        };
        let total = payload.len() as u64;

        // Full-byte wildcard forward search with wrap-around
        let r1 = search_hex_bytes_with_window(
            &target,
            "DE ?? BE EF",
            "hex",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd 1");
        assert_eq!(
            r1,
            HexSearchResult {
                found: true,
                offset: 2,
                length: 4,
                total_bytes: total,
                wrapped: false,
            }
        );

        let r2 = search_hex_bytes_with_window(
            &target,
            "0xDE-??:BE,EF",
            "hex",
            3,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd 2");
        assert_eq!(r2.offset, 8);
        assert!(!r2.wrapped);

        let r3 = search_hex_bytes_with_window(
            &target,
            "DE??BEEF",
            "hex",
            15,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd wrap");
        assert_eq!(r3.offset, 2);
        assert!(r3.wrapped);

        // Starting beyond max_start wraps cleanly to earliest match
        let r_eof = search_hex_bytes_with_window(
            &target,
            "DE ?? BE EF",
            "hex",
            total + 10,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd past eof wrap");
        assert_eq!(r_eof.offset, 2);
        assert!(r_eof.wrapped);

        // Half-byte nibble wildcard excludes 0x55 while matching 0x41 and 0x4F
        let rn = search_hex_bytes_with_window(
            &target,
            "DE 4? BE EF",
            "hex",
            9,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("nibble wrap");
        assert_eq!(rn.offset, 2);
        assert!(rn.wrapped);

        // Backward search without and with wrap-around
        let b1 = search_hex_bytes_with_window(
            &target,
            "DE ?? BE EF",
            "hex",
            13,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back 1");
        assert_eq!(b1.offset, 8);
        assert!(!b1.wrapped);

        let b2 = search_hex_bytes_with_window(
            &target,
            "DE ?? BE EF",
            "hex",
            1,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back wrap");
        assert_eq!(b2.offset, 14);
        assert!(b2.wrapped);

        let b_end = search_hex_bytes_with_window(
            &target,
            "DE ?? BE EF",
            "hex",
            total - 1,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back from end");
        assert_eq!(b_end.offset, 14);
        assert!(!b_end.wrapped);

        // Missing pattern and pattern longer than file return found=false
        let miss = search_hex_bytes_with_window(
            &target,
            "AA BB CD",
            "hex",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("miss");
        assert!(!miss.found);
        assert_eq!(miss.length, 0);
        assert_eq!(miss.total_bytes, total);
        assert!(!miss.wrapped);

        let too_long = "00 ".repeat(payload.len() + 2);
        let long_res = search_hex_bytes_with_window(
            &target,
            &too_long,
            "hex",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("too long");
        assert!(!long_res.found);

        // Invalid queries and modes return errors
        assert!(compile_hex_pattern("", "hex", true).is_err());
        assert!(compile_hex_pattern("   ", "hex", true).is_err());
        assert!(compile_hex_pattern("0x", "hex", true).is_err());
        assert!(compile_hex_pattern("4D 5", "hex", true).is_err());
        assert!(compile_hex_pattern("4D GG", "hex", true).is_err());
        assert!(compile_hex_pattern("4D", "regex", true).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_search_ascii_and_utf16le_case_sensitivity() {
        let dir = std::env::temp_dir().join(format!(
            "ame-inspect-hex-text-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file_path = dir.join("strings.bin");

        let mut payload = Vec::new();
        // Leading pad + CP-1252 uppercase sequence including U+00C9 (0xC9) and U+0160 (0x8A)
        payload.extend_from_slice(&[0x00, 0x00, 0x00]);
        let ascii_off = payload.len() as u64;
        payload.extend_from_slice(b" Caf\xC9 \x8A50\x80 ");
        // Odd byte offset for unaligned UTF-16LE string including Cyrillic U+0416
        if payload.len() % 2 == 0 {
            payload.push(0xFF);
        }
        let utf16_off = payload.len() as u64;
        assert_eq!(utf16_off % 2, 1);
        for unit in "Tank\u{00C9}\u{0416}".encode_utf16() {
            payload.extend_from_slice(&unit.to_le_bytes());
        }
        payload.extend_from_slice(&[0x00, 0x00]);

        std::fs::write(&file_path, &payload).expect("write strings");
        let target = MediaTarget::Disk {
            path: file_path.to_string_lossy().to_string(),
        };

        // Case-sensitive ASCII misses lowercase query, case-insensitive finds exact CP-1252 match
        let q_ascii = " caf\u{00E9} \u{0161}50\u{20AC} ";
        let cs_miss = search_hex_bytes_with_window(
            &target,
            q_ascii,
            "ascii",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("ascii cs");
        assert!(!cs_miss.found);

        let ci_hit = search_hex_bytes_with_window(
            &target,
            q_ascii,
            "ascii",
            0,
            false,
            false,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("ascii ci");
        assert!(ci_hit.found);
        assert_eq!(ci_hit.offset, ascii_off);
        assert_eq!(ci_hit.length, 11);
        assert!(!ci_hit.wrapped);

        // Unmappable Unicode characters are rejected in ASCII/CP-1252 mode instead of matching '?'
        assert!(compile_hex_pattern("\u{0416}", "ascii", false).is_err());

        // Case-sensitive UTF-16LE misses lowercase, case-insensitive hits unaligned odd offset
        let q_u16 = "tAnK\u{00E9}\u{0436}";
        let u16_miss = search_hex_bytes_with_window(
            &target,
            q_u16,
            "utf16le",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("utf16 cs");
        assert!(!u16_miss.found);

        let u16_hit = search_hex_bytes_with_window(
            &target,
            q_u16,
            "utf16le",
            0,
            false,
            false,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("utf16 ci");
        assert!(u16_hit.found);
        assert_eq!(u16_hit.offset, utf16_off);
        assert_eq!(u16_hit.length, 12);
        assert!(!u16_hit.wrapped);

        let u16_back = search_hex_bytes_with_window(
            &target,
            q_u16,
            "utf16le",
            utf16_off - 1,
            true,
            false,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("utf16 back wrap");
        assert!(u16_back.found);
        assert_eq!(u16_back.offset, utf16_off);
        assert!(u16_back.wrapped);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_search_spans_256kib_chunk_boundary() {
        let dir = std::env::temp_dir().join(format!(
            "ame-inspect-hex-chunk-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file_path = dir.join("large.bin");

        let total_len = 600 * 1024;
        let mut payload = vec![0x33u8; total_len];
        let seam1 = HEX_SEARCH_WINDOW_BYTES - 2;
        let seam2 = HEX_SEARCH_WINDOW_BYTES * 2 - 3;
        let marker1 = [0xDE, 0xAD, 0x5A, 0xA5, 0xBE, 0xEF];
        let marker2 = [0xDE, 0xAD, 0x77, 0xA5, 0xBE, 0xEF];
        payload[seam1..seam1 + marker1.len()].copy_from_slice(&marker1);
        payload[seam2..seam2 + marker2.len()].copy_from_slice(&marker2);

        // Also place a UTF-16LE string spanning the first 256 KiB boundary at an odd offset
        let u16_seam = HEX_SEARCH_WINDOW_BYTES - 5;
        let u16_bytes: Vec<u8> = "SEAM"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        // Store at a separate file copy so marker1 stays intact
        std::fs::write(&file_path, &payload).expect("write 600 KiB sample");
        let target = MediaTarget::Disk {
            path: file_path.to_string_lossy().to_string(),
        };

        let f1 = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd seam1");
        assert!(f1.found);
        assert_eq!(f1.offset, seam1 as u64);
        assert_eq!(f1.length, 6);
        assert!(!f1.wrapped);

        let f2 = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            (seam1 + 1) as u64,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd seam2");
        assert!(f2.found);
        assert_eq!(f2.offset, seam2 as u64);
        assert!(!f2.wrapped);

        let f_wrap = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            (seam2 + 1) as u64,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("fwd wrap seam1");
        assert!(f_wrap.found);
        assert_eq!(f_wrap.offset, seam1 as u64);
        assert!(f_wrap.wrapped);

        let b1 = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            (total_len - 1) as u64,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back seam2");
        assert!(b1.found);
        assert_eq!(b1.offset, seam2 as u64);
        assert!(!b1.wrapped);

        let b2 = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            (seam2 - 1) as u64,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back seam1");
        assert!(b2.found);
        assert_eq!(b2.offset, seam1 as u64);
        assert!(!b2.wrapped);

        let b_wrap = search_hex_bytes_with_window(
            &target,
            "DE AD ?? A5 BE EF",
            "hex",
            (seam1 - 1) as u64,
            true,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("back wrap seam2");
        assert!(b_wrap.found);
        assert_eq!(b_wrap.offset, seam2 as u64);
        assert!(b_wrap.wrapped);

        // UTF-16LE case-insensitive match spanning exact 256 KiB boundary
        payload[u16_seam..u16_seam + u16_bytes.len()].copy_from_slice(&u16_bytes);
        std::fs::write(&file_path, &payload).expect("write utf16 seam sample");
        let u16_fwd = search_hex_bytes_with_window(
            &target,
            "seam",
            "utf16le",
            0,
            false,
            false,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("utf16 seam fwd");
        assert!(u16_fwd.found);
        assert_eq!(u16_fwd.offset, u16_seam as u64);
        assert_eq!(u16_fwd.length, 8);

        let u16_back = search_hex_bytes_with_window(
            &target,
            "seam",
            "utf16le",
            (total_len - 1) as u64,
            true,
            false,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("utf16 seam back");
        assert!(u16_back.found);
        assert_eq!(u16_back.offset, u16_seam as u64);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_patch_validation_and_atomic_mix_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "ame-inspect-hex-patch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let disk_path = dir.join("unit.bin");
        let original = vec![0x10, 0x20, 0x30, 0x40, 0x50, 0x60];
        std::fs::write(&disk_path, &original).expect("write disk file");

        let disk_target = MediaTarget::Disk {
            path: disk_path.to_string_lossy().to_string(),
        };
        let dir_dest = MediaSaveDest {
            location: Location::Dir {
                path: dir.to_string_lossy().to_string(),
            },
            file_name: "unit.bin".to_string(),
            overwrite: true,
        };

        // Reject .bag destination
        let bag_dest = MediaSaveDest {
            location: Location::Bag {
                parent: Box::new(Location::Dir {
                    path: dir.to_string_lossy().to_string(),
                }),
                bag_name: "audio.bag".to_string(),
                idx_name: "audio.idx".to_string(),
            },
            file_name: "unit.bin".to_string(),
            overwrite: true,
        };
        assert!(prepare_patched_hex_bytes(
            &disk_target,
            &[HexBytePatch { offset: 0, value: 0xAA }],
            &bag_dest
        )
        .is_err());

        // Reject BuiltinPalette source
        let builtin_target = MediaTarget::BuiltinPalette {
            id: "ra2/temperat.pal".to_string(),
        };
        assert!(prepare_patched_hex_bytes(
            &builtin_target,
            &[HexBytePatch { offset: 0, value: 0xAA }],
            &dir_dest
        )
        .is_err());

        // Reject empty patches and out-of-bounds offsets
        assert!(prepare_patched_hex_bytes(&disk_target, &[], &dir_dest).is_err());
        assert!(prepare_patched_hex_bytes(
            &disk_target,
            &[HexBytePatch { offset: 6, value: 0xFF }],
            &dir_dest
        )
        .is_err());

        // Duplicate offsets apply in order (last write wins) and count unique byte positions
        let (patched, count, valid_name) = prepare_patched_hex_bytes(
            &disk_target,
            &[
                HexBytePatch { offset: 1, value: 0xAB },
                HexBytePatch { offset: 4, value: 0xEF },
                HexBytePatch { offset: 1, value: 0xCD },
            ],
            &dir_dest,
        )
        .expect("prepare patches");
        assert_eq!(count, 2);
        assert_eq!(valid_name, "unit.bin");
        assert_eq!(patched, vec![0x10, 0xCD, 0x30, 0x40, 0xEF, 0x60]);

        // Atomic MIX archive round-trip: seed MIX -> search -> patch -> overwrite -> verify bytes
        let mix_path = dir.join("test.mix");
        crate::mix::writer::create_empty_mix(
            &mix_path,
            &crate::mix::writer::MixWriteOptions {
                game: MixGame::Yr,
                encrypted: false,
                checksum: false,
                include_lmd: true,
            },
        )
        .expect("create mix");
        let seed_res = crate::mix::writer::insert_into_mix(
            &mix_path,
            &[],
            vec![crate::mix::writer::InsertSource::DiskFile {
                path: disk_path.clone(),
                target_name: "unit.bin".to_string(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("seed mix");
        assert_eq!(seed_res.status, "ok");

        let entry_id = compute_id_ts("unit.bin");
        let mix_target = MediaTarget::MixEntry {
            root_path: mix_path.to_string_lossy().to_string(),
            nested_chain: Vec::new(),
            entry_id,
            entry_name: "unit.bin".to_string(),
        };
        let found_in_mix = search_hex_bytes_with_window(
            &mix_target,
            "20 ?? 40",
            "hex",
            0,
            false,
            true,
            HEX_SEARCH_WINDOW_BYTES,
        )
        .expect("search mix entry");
        assert!(found_in_mix.found);
        assert_eq!(found_in_mix.offset, 1);

        let mix_dest = MediaSaveDest {
            location: Location::Mix {
                root_path: mix_path.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
            },
            file_name: "unit.bin".to_string(),
            overwrite: true,
        };
        let (mix_patched, mix_count, mix_name) = prepare_patched_hex_bytes(
            &mix_target,
            &[
                HexBytePatch { offset: 0, value: 0x99 },
                HexBytePatch { offset: 5, value: 0x77 },
            ],
            &mix_dest,
        )
        .expect("prepare mix patches");
        assert_eq!(mix_count, 2);

        let stage_path = dir.join("patched.stage");
        std::fs::write(&stage_path, &mix_patched).expect("write stage");
        let overwrite_res = crate::mix::writer::insert_into_mix(
            &mix_path,
            &[],
            vec![crate::mix::writer::InsertSource::DiskFile {
                path: stage_path,
                target_name: mix_name.clone(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("atomic overwrite mix");
        assert_eq!(overwrite_res.status, "ok");
        assert_eq!(overwrite_res.transferred, 1);

        let (re_total, re_bytes) = read_target_slice(&mix_target, 0, 64).expect("re-read mix");
        assert_eq!(re_total, 6);
        assert_eq!(re_bytes, vec![0x99, 0x20, 0x30, 0x40, 0x50, 0x77]);

        // In-place status guard checks parent key, filename match, and committed transfer status
        let src_key = hex_target_parent_key(&mix_target);
        let dst_key = hex_location_parent_key(&mix_dest.location);
        let committed = MediaSaveResult {
            saved_name: "UNIT.BIN".to_string(),
            saved_path: mix_path.to_string_lossy().to_string(),
            transfer_result: Some(overwrite_res),
        };
        assert!(should_update_hex_in_place(
            src_key.as_deref(),
            "unit.bin",
            dst_key.as_deref(),
            &committed
        ));

        let renamed = MediaSaveResult {
            saved_name: "unit (2).bin".to_string(),
            ..committed.clone()
        };
        assert!(!should_update_hex_in_place(
            src_key.as_deref(),
            "unit.bin",
            dst_key.as_deref(),
            &renamed
        ));

        let skipped = MediaSaveResult {
            saved_name: "unit.bin".to_string(),
            saved_path: mix_path.to_string_lossy().to_string(),
            transfer_result: Some(TransferResult::ok(0, 1, Vec::new())),
        };
        assert!(!should_update_hex_in_place(
            src_key.as_deref(),
            "unit.bin",
            dst_key.as_deref(),
            &skipped
        ));

        let locked = MediaSaveResult {
            saved_name: "unit.bin".to_string(),
            saved_path: mix_path.to_string_lossy().to_string(),
            transfer_result: Some(TransferResult::swap_locked(
                "unit.ame-tmp".to_string(),
                mix_path.to_string_lossy().to_string(),
                "locked".to_string(),
            )),
        };
        assert!(!should_update_hex_in_place(
            src_key.as_deref(),
            "unit.bin",
            dst_key.as_deref(),
            &locked
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
