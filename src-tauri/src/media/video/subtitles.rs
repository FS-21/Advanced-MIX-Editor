//! Westwood Red Alert 2 / Yuri's Revenge movie subtitle parser & contextual resolver.
//!
//! Automatically discovers `subtitlemd.txt` and `subtitle.txt` in:
//! - Loose files in the video's folder (or root MIX's folder),
//! - The video's own MIX archive (including nested and parent MIX containers),
//! - Sibling `.mix` / `.mmx` / `.yro` archives in that folder (including hash-only archives).
//! Also supports loading any manually chosen subtitle file from disk or inside a MIX archive.
//!
//! Semantics match `gamemd.exe` (`SubTitle` / `SubTitleManager` at `0x6C9900..0x6CA7B0`):
//! - Decodes UTF-16LE (official engine format), UTF-16BE, UTF-8 (with/without BOM), or CP1252.
//! - Matches `BeginMovie <MovieStem>` case-insensitively against the video's filename stem.
//! - `Time=HH:MM:SS:CC` and `Duration=HH:MM:SS:CC` treat `CC` as centiseconds (1/100 s) quantized
//!   to 60 Hz ticks (`ticks = total_sec * 60 + (cc * 60) / 100`).
//! - Omitted or zero `Duration` (`00:00:00:00`) uses the engine default of 1200 ticks (20.0 s);
//!   the active cue is always replaced as soon as a subsequent cue's `Time` is reached.
//! - `Position=Row:Align` defaults to `15:Center` (`Row` 1..=16, `Align` = `Left` | `Center` | `Right`).
//! - `Color=R:G:B` defaults to `255:255:255`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::{read_target_bytes, MediaTarget};
use crate::mix::companion::discover_video_subtitle_files;

/// Safety cap for reading candidate subtitle scripts (16 MiB).
const MAX_SUBTITLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum number of parsed subtitle scripts retained in memory.
const MAX_CACHED_SUBTITLE_SCRIPTS: usize = 32;
/// `gamemd.exe` default duration when `Duration` is omitted or `00:00:00:00` (`0x4B0` = 1200 ticks @ 60 Hz).
pub const DEFAULT_SUBTITLE_DURATION_MS: u64 = 20_000;

/// Horizontal alignment of a movie subtitle cue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubtitleAlign {
    Left,
    Center,
    Right,
}

/// A single timed subtitle entry inside a `BeginMovie ... EndMovie` block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSubtitleCue {
    pub start_ms: u64,
    pub duration_ms: u64,
    pub row: u8,
    pub align: SubtitleAlign,
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub text: String,
}

/// Resolved subtitle track matched to a specific video file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSubtitleTrack {
    pub movie_name: String,
    pub source_name: String,
    pub origin_label: String,
    pub cues: Vec<VideoSubtitleCue>,
}

/// Outcome of loading a manually selected subtitle file from disk or inside a MIX archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualSubtitleLoadResult {
    pub source_name: String,
    pub origin_label: String,
    pub matched_movie: Option<String>,
    pub available_movies: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<VideoSubtitleTrack>,
}

type ParsedScriptMap = HashMap<String, Vec<VideoSubtitleCue>>;
type ScriptCacheKey = (String, u64, u128);

static SUBTITLE_SCRIPT_CACHE: OnceLock<Mutex<HashMap<ScriptCacheKey, Arc<ParsedScriptMap>>>> =
    OnceLock::new();

fn subtitle_script_cache() -> &'static Mutex<HashMap<ScriptCacheKey, Arc<ParsedScriptMap>>> {
    SUBTITLE_SCRIPT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[allow(dead_code)]
pub fn clear_subtitle_script_cache() {
    if let Ok(mut guard) = subtitle_script_cache().lock() {
        guard.clear();
    }
}

/// Windows-1252 mapping for `0x80..=0x9F` so legacy ANSI subtitle files decode punctuation cleanly.
const CP1252_80_9F: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

fn decode_utf16_le(bytes: &[u8]) -> String {
    let units = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]));
    char::decode_utf16(units)
        .map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

fn decode_utf16_be(bytes: &[u8]) -> String {
    let units = bytes
        .chunks_exact(2)
        .map(|c| u16::from_be_bytes([c[0], c[1]]));
    char::decode_utf16(units)
        .map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

fn decode_cp1252(bytes: &[u8]) -> String {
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

/// Decodes raw subtitle script bytes supporting UTF-16LE (BOM or BOM-less), UTF-16BE,
/// UTF-8 (with or without BOM), and Windows-1252 fallback.
pub fn decode_subtitle_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        return decode_utf16_le(&bytes[2..]);
    }
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        return decode_utf16_be(&bytes[2..]);
    }
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        return match std::str::from_utf8(&bytes[3..]) {
            Ok(s) => s.to_string(),
            Err(_) => decode_cp1252(&bytes[3..]),
        };
    }

    // Heuristic check for BOM-less UTF-16LE ASCII/Latin scripts.
    if bytes.len() >= 4 && bytes.len() % 2 == 0 {
        let sample_len = bytes.len().min(256);
        let pairs = sample_len / 2;
        let mut ascii_le_pairs = 0usize;
        for chunk in bytes[..sample_len].chunks_exact(2) {
            if chunk[1] == 0 && (chunk[0] == b'\r' || chunk[0] == b'\n' || chunk[0] == b'\t' || (0x20..=0x7E).contains(&chunk[0])) {
                ascii_le_pairs += 1;
            }
        }
        if ascii_le_pairs * 10 >= pairs * 7 {
            return decode_utf16_le(bytes);
        }
    }

    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => decode_cp1252(bytes),
    }
}

/// Extracts a normalized lowercase movie stem (strips directories and known video extensions).
fn normalize_movie_key(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let stem = match leaf.rfind('.') {
        Some(dot) if dot > 0 => {
            let ext = &leaf[dot + 1..];
            if matches!(
                ext.to_ascii_lowercase().as_str(),
                "bik" | "bk2" | "vqa" | "avi" | "mp4" | "m4v" | "mov" | "mkv" | "webm"
            ) {
                &leaf[..dot]
            } else {
                leaf
            }
        }
        _ => leaf,
    };
    stem.to_ascii_lowercase()
}

/// Parses `HH:MM:SS:CC` (or `HH:MM:SS`) into 60 Hz engine ticks matching `gamemd.exe` `0x6CA5A0`.
fn parse_timecode_ticks(raw: &str) -> Option<u64> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 3 && parts.len() != 4 {
        return None;
    }
    let hh: u64 = parts[0].trim().parse().ok()?;
    let mm: u64 = parts[1].trim().parse().ok()?;
    let ss: u64 = parts[2].trim().parse().ok()?;
    let cc: u64 = if parts.len() == 4 {
        parts[3].trim().parse().ok()?
    } else {
        0
    };
    let total_sec = hh
        .saturating_mul(3600)
        .saturating_add(mm.saturating_mul(60))
        .saturating_add(ss);
    let sub_ticks = (cc.saturating_mul(60)) / 100;
    Some(total_sec.saturating_mul(60).saturating_add(sub_ticks))
}

fn ticks_to_ms(ticks: u64) -> u64 {
    (ticks.saturating_mul(1000).saturating_add(30)) / 60
}

fn parse_position(raw: &str) -> (u8, SubtitleAlign) {
    let trimmed = raw.trim();
    let mut row: u8 = 15;
    let mut align = SubtitleAlign::Center;

    let parse_align = |s: &str| -> SubtitleAlign {
        let lower = s.trim().to_ascii_lowercase();
        if lower == "left" {
            SubtitleAlign::Left
        } else if lower == "right" {
            SubtitleAlign::Right
        } else {
            SubtitleAlign::Center
        }
    };

    if let Some((lhs, rhs)) = trimmed.split_once(':') {
        if let Ok(parsed_row) = lhs.trim().parse::<i32>() {
            row = parsed_row.clamp(1, 16) as u8;
        }
        align = parse_align(rhs);
    } else if let Ok(parsed_row) = trimmed.parse::<i32>() {
        row = parsed_row.clamp(1, 16) as u8;
    } else if !trimmed.is_empty() {
        align = parse_align(trimmed);
    }

    (row, align)
}

fn parse_rgb_color(raw: &str) -> Option<(u8, u8, u8)> {
    let mut parts = raw.trim().split(':');
    let r: i32 = parts.next()?.trim().parse().ok()?;
    let g: i32 = parts.next()?.trim().parse().ok()?;
    let b: i32 = parts.next()?.trim().parse().ok()?;
    Some((
        r.clamp(0, 255) as u8,
        g.clamp(0, 255) as u8,
        b.clamp(0, 255) as u8,
    ))
}

/// Extracts the content inside `< ... >`, respecting double quotes so a `>` inside `Text="..."`
/// does not prematurely terminate the tag.
fn extract_angle_tag_inner(line: &str) -> Option<&str> {
    let s = line.trim().strip_prefix('/').unwrap_or(line.trim()).trim_start();
    if !s.starts_with('<') {
        return None;
    }
    let bytes = s.as_bytes();
    let mut in_quotes = false;
    let mut escaped = false;
    let mut close_idx = None;
    for (idx, &b) in bytes.iter().enumerate().skip(1) {
        if in_quotes {
            if escaped {
                escaped = false;
                continue;
            }
            if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_quotes = false;
            }
        } else if b == b'"' {
            in_quotes = true;
        } else if b == b'>' {
            close_idx = Some(idx);
            break;
        }
    }
    let end = close_idx?;
    Some(&s[1..end])
}

/// Parses comma-separated `Key=Value` attributes from the inside of a `<...>` cue tag.
fn parse_cue_line(line: &str) -> Option<VideoSubtitleCue> {
    let inner = extract_angle_tag_inner(line)?;
    let mut start_ms: u64 = 0;
    let mut duration_ms: u64 = DEFAULT_SUBTITLE_DURATION_MS;
    let mut row: u8 = 15;
    let mut align = SubtitleAlign::Center;
    let mut r: u8 = 255;
    let mut g: u8 = 255;
    let mut b: u8 = 255;
    let mut text = String::new();

    let mut rest = inner;
    while !rest.is_empty() {
        rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == ',');
        if rest.is_empty() {
            break;
        }
        let Some(eq_idx) = rest.find('=') else {
            break;
        };
        let key = rest[..eq_idx].trim();
        let after_eq = rest[eq_idx + 1..].trim_start();

        let (val_str, next_rest) = if let Some(quoted) = after_eq.strip_prefix('"') {
            let mut parsed = String::new();
            let mut chars = quoted.char_indices();
            let mut end_byte = quoted.len();
            while let Some((ci, ch)) = chars.next() {
                if ch == '\\' {
                    if let Some((_, next_ch)) = chars.next() {
                        match next_ch {
                            '"' => parsed.push('"'),
                            '\\' => parsed.push('\\'),
                            'n' => parsed.push('\n'),
                            other => {
                                parsed.push('\\');
                                parsed.push(other);
                            }
                        }
                    } else {
                        parsed.push('\\');
                    }
                } else if ch == '"' {
                    end_byte = ci + 1;
                    break;
                } else {
                    parsed.push(ch);
                }
            }
            (parsed, &quoted[end_byte..])
        } else if let Some(comma_idx) = after_eq.find(',') {
            (
                after_eq[..comma_idx].trim().to_string(),
                &after_eq[comma_idx + 1..],
            )
        } else {
            (after_eq.trim().to_string(), "")
        };

        if key.eq_ignore_ascii_case("time") {
            if let Some(ticks) = parse_timecode_ticks(&val_str) {
                start_ms = ticks_to_ms(ticks);
            }
        } else if key.eq_ignore_ascii_case("duration") {
            if let Some(ticks) = parse_timecode_ticks(&val_str) {
                if ticks > 0 {
                    duration_ms = ticks_to_ms(ticks);
                }
            }
        } else if key.eq_ignore_ascii_case("position") {
            let (p_row, p_align) = parse_position(&val_str);
            row = p_row;
            align = p_align;
        } else if key.eq_ignore_ascii_case("color") {
            if let Some((cr, cg, cb)) = parse_rgb_color(&val_str) {
                r = cr;
                g = cg;
                b = cb;
            }
        } else if key.eq_ignore_ascii_case("text") {
            text = val_str.replace('\0', "");
        }

        rest = next_rest;
    }

    if text.trim().is_empty() {
        return None;
    }

    Some(VideoSubtitleCue {
        start_ms,
        duration_ms,
        row,
        align,
        r,
        g,
        b,
        text,
    })
}

/// Parses an entire `subtitle.txt` / `subtitlemd.txt` script into a map
/// keyed by lowercase movie filename stem.
pub fn parse_subtitle_script(script: &str) -> ParsedScriptMap {
    let mut movies: ParsedScriptMap = HashMap::new();
    let mut current_key: Option<String> = None;
    let mut current_cues: Vec<VideoSubtitleCue> = Vec::new();
    let mut skip_duplicate_movie = false;

    let flush_current =
        |movies: &mut ParsedScriptMap, key_opt: &mut Option<String>, cues: &mut Vec<VideoSubtitleCue>| {
            if let Some(key) = key_opt.take() {
                if !cues.is_empty() && !movies.contains_key(&key) {
                    cues.sort_by_key(|c| c.start_ms);
                    movies.insert(key, std::mem::take(cues));
                } else {
                    cues.clear();
                }
            } else {
                cues.clear();
            }
        };

    for raw_line in script.lines() {
        let trimmed = raw_line.trim().trim_start_matches('\u{FEFF}');
        if trimmed.is_empty() || trimmed.starts_with(';') || trimmed.starts_with("//") {
            continue;
        }

        let clean = trimmed.strip_prefix('/').unwrap_or(trimmed).trim_start();
        let lower_prefix_len = clean.len().min(10);
        let prefix = &clean[..lower_prefix_len];

        if prefix.eq_ignore_ascii_case("beginmovie")
            && (clean.len() == 10 || clean.as_bytes()[10].is_ascii_whitespace())
        {
            flush_current(&mut movies, &mut current_key, &mut current_cues);
            let after = clean[10..].trim();
            let after_no_comment = after.split(';').next().unwrap_or("").trim();
            let movie_token = after_no_comment.split_whitespace().next().unwrap_or("");
            let key = normalize_movie_key(movie_token);
            if !key.is_empty() {
                // Match gamemd.exe first-match semantics if the same movie appears twice.
                skip_duplicate_movie = movies.contains_key(&key);
                current_key = Some(key);
            } else {
                skip_duplicate_movie = false;
            }
            continue;
        }

        if clean.len() >= 8
            && clean[..8].eq_ignore_ascii_case("endmovie")
            && (clean.len() == 8 || clean.as_bytes()[8].is_ascii_whitespace() || clean.as_bytes()[8] == b';')
        {
            flush_current(&mut movies, &mut current_key, &mut current_cues);
            skip_duplicate_movie = false;
            continue;
        }

        if current_key.is_some() && !skip_duplicate_movie && clean.starts_with('<') {
            if let Some(cue) = parse_cue_line(trimmed) {
                current_cues.push(cue);
            }
        }
    }

    flush_current(&mut movies, &mut current_key, &mut current_cues);
    movies
}

fn cache_key_for_target(target: &MediaTarget) -> Option<ScriptCacheKey> {
    let (disk_path, id_suffix) = match target {
        MediaTarget::Disk { path } => (Path::new(path), String::from("disk")),
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let mut suffix = String::from("mix:");
            for step in nested_chain {
                suffix.push_str(&format!("{:08X}/", step.id));
            }
            suffix.push_str(&format!("{:08X}", entry_id));
            (Path::new(root_path), suffix)
        }
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => return None,
    };

    let meta = std::fs::metadata(disk_path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let canon = std::fs::canonicalize(disk_path)
        .unwrap_or_else(|_| disk_path.to_path_buf())
        .to_string_lossy()
        .to_ascii_lowercase();
    Some((format!("{canon}|{id_suffix}"), meta.len(), mtime_ns))
}

fn load_parsed_script_cached(target: &MediaTarget) -> Option<Arc<ParsedScriptMap>> {
    let cache_key = cache_key_for_target(target);
    if let Some(ref key) = cache_key {
        if let Ok(guard) = subtitle_script_cache().lock() {
            if let Some(hit) = guard.get(key) {
                return Some(Arc::clone(hit));
            }
        }
    }

    let bytes = read_target_bytes(target, MAX_SUBTITLE_FILE_BYTES).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let decoded = decode_subtitle_bytes(&bytes);
    let parsed = Arc::new(parse_subtitle_script(&decoded));

    if let Some(key) = cache_key {
        if let Ok(mut guard) = subtitle_script_cache().lock() {
            guard.retain(|k, _| k.0 != key.0);
            if guard.len() >= MAX_CACHED_SUBTITLE_SCRIPTS {
                if let Some(victim) = guard.keys().next().cloned() {
                    guard.remove(&victim);
                }
            }
            guard.insert(key, Arc::clone(&parsed));
        }
    }

    Some(parsed)
}

/// Discovers and resolves matching Westwood movie subtitles for `target` / `movie_file_name`.
///
/// Checks loose files in the video's folder, the video's own MIX archive, and sibling MIX
/// archives in the same folder in priority order, returning the first subtitle source containing
/// a non-empty `BeginMovie <stem>` block for this video.
pub fn resolve_video_subtitles(
    target: &MediaTarget,
    movie_file_name: &str,
) -> Option<VideoSubtitleTrack> {
    let movie_key = normalize_movie_key(movie_file_name);
    if movie_key.is_empty() {
        return None;
    }

    let candidates = discover_video_subtitle_files(target);
    for cand in candidates {
        let Some(script_map) = load_parsed_script_cached(&cand.target) else {
            continue;
        };
        if let Some(cues) = script_map.get(&movie_key) {
            if !cues.is_empty() {
                return Some(VideoSubtitleTrack {
                    movie_name: movie_key.to_ascii_uppercase(),
                    source_name: cand.name,
                    origin_label: cand.origin_label,
                    cues: cues.clone(),
                });
            }
        }
    }

    None
}

fn describe_subtitle_target_origin(target: &MediaTarget) -> (String, String) {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let name = p
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone());
            let parent = p
                .parent()
                .and_then(|d| d.file_name())
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "current folder".to_string());
            (name, parent)
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_name,
            ..
        } => {
            let root_name = Path::new(root_path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| root_path.clone());
            let mut origin = root_name;
            for step in nested_chain {
                if !step.name.is_empty() {
                    origin.push_str(" > ");
                    origin.push_str(&step.name);
                }
            }
            (entry_name.clone(), origin)
        }
        _ => (target.display_name(), String::new()),
    }
}

/// Loads and parses a manually selected subtitle file (from disk or inside a MIX archive)
/// and resolves either `override_movie_key` or the block matching `movie_file_name`.
pub fn load_video_subtitles_from_target(
    subtitle_target: &MediaTarget,
    movie_file_name: &str,
    override_movie_key: Option<&str>,
) -> AmeResult<ManualSubtitleLoadResult> {
    let bytes = read_target_bytes(subtitle_target, MAX_SUBTITLE_FILE_BYTES)?;
    if bytes.is_empty() {
        return Err(AmeError::DecodeError(
            "Selected subtitle file is empty.".to_string(),
        ));
    }

    let script_map = load_parsed_script_cached(subtitle_target).unwrap_or_else(|| {
        let decoded = decode_subtitle_bytes(&bytes);
        Arc::new(parse_subtitle_script(&decoded))
    });

    let (source_name, origin_label) = describe_subtitle_target_origin(subtitle_target);
    let mut available_movies: Vec<String> = script_map
        .iter()
        .filter(|(_, cues)| !cues.is_empty())
        .map(|(k, _)| k.to_ascii_uppercase())
        .collect();
    available_movies.sort();

    let requested_key = override_movie_key
        .map(normalize_movie_key)
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| normalize_movie_key(movie_file_name));

    let (matched_movie, track) = if !requested_key.is_empty() {
        if let Some(cues) = script_map.get(&requested_key).filter(|c| !c.is_empty()) {
            let movie_name = requested_key.to_ascii_uppercase();
            let tr = VideoSubtitleTrack {
                movie_name: movie_name.clone(),
                source_name: source_name.clone(),
                origin_label: origin_label.clone(),
                cues: cues.clone(),
            };
            (Some(movie_name), Some(tr))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    Ok(ManualSubtitleLoadResult {
        source_name,
        origin_label,
        matched_movie,
        available_movies,
        track,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::hash::compute_id_ts;
    use crate::mix::lmd::build_lmd;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ame_subtitles_test_{}_{}_{}",
                tag,
                std::process::id(),
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_simple_ts_mix(path: &Path, entries: &[(&str, &[u8])], include_lmd: bool) {
        let mut raw_entries: Vec<(u32, Vec<u8>)> = entries
            .iter()
            .map(|(name, data)| (compute_id_ts(name), data.to_vec()))
            .collect();
        if include_lmd {
            let names: Vec<String> = entries.iter().map(|(n, _)| (*n).to_string()).collect();
            let lmd = build_lmd(crate::mix::MixGame::Ra2, &names);
            raw_entries.push((compute_id_ts("local mix database.dat"), lmd));
        }
        raw_entries.sort_by_key(|(id, _)| *id);

        let mut f = std::fs::File::create(path).expect("create mix");
        // Extended plain TS/RA2 MIX header: flags = 0x00000000 (4 bytes) + count (2) + body_size (4)
        let body_size: u32 = raw_entries.iter().map(|(_, d)| d.len() as u32).sum();
        f.write_all(&0u32.to_le_bytes()).unwrap();
        f.write_all(&(raw_entries.len() as u16).to_le_bytes())
            .unwrap();
        f.write_all(&body_size.to_le_bytes()).unwrap();
        let mut offset: u32 = 0;
        for (id, data) in &raw_entries {
            f.write_all(&id.to_le_bytes()).unwrap();
            f.write_all(&offset.to_le_bytes()).unwrap();
            f.write_all(&(data.len() as u32).to_le_bytes()).unwrap();
            offset += data.len() as u32;
        }
        for (_, data) in &raw_entries {
            f.write_all(data).unwrap();
        }
    }

    #[test]
    fn parses_ra2_yr_script_timecodes_defaults_and_positions() {
        let sample = r#"
; Comment line
BeginMovie A00_F00E
Font=batang.ttc
<Time=00:00:04:30, Duration=00:00:02:00, Position=14:Center, Color=255:255:0, Text="We're now at DEFCON 2.">
<Time=00:00:17:00, Duration=00:00:00:00, Position=14:center, Color=255:255:0, Text="We know him only as Yuri,">
<Time=00:00:21:50, Duration=00:00:03:75, Position=12:Right, Color=0:0:255, Text="Vector > 2-7-0, \"Roger\"">
<Time=00:01:46:75, Duration=00:00:02:25, Position=15:Left, Color=255:0:0, Text="Да (Yes), CABAL is order.">
EndMovie
"#;
        let map = parse_subtitle_script(sample);
        let cues = map.get("a00_f00e").expect("A00_F00E block");
        assert_eq!(cues.len(), 4);

        assert_eq!(cues[0].start_ms, 4_300);
        assert_eq!(cues[0].duration_ms, 2_000);
        assert_eq!(cues[0].row, 14);
        assert_eq!(cues[0].align, SubtitleAlign::Center);
        assert_eq!((cues[0].r, cues[0].g, cues[0].b), (255, 255, 0));
        assert_eq!(cues[0].text, "We're now at DEFCON 2.");

        // Zero duration preserves gamemd.exe default 20_000 ms
        assert_eq!(cues[1].start_ms, 17_000);
        assert_eq!(cues[1].duration_ms, DEFAULT_SUBTITLE_DURATION_MS);

        // Centiseconds :50 and :75, `>` and escaped quotes inside Text
        assert_eq!(cues[2].start_ms, 21_500);
        assert_eq!(cues[2].duration_ms, 3_750);
        assert_eq!(cues[2].row, 12);
        assert_eq!(cues[2].align, SubtitleAlign::Right);
        assert_eq!((cues[2].r, cues[2].g, cues[2].b), (0, 0, 255));
        assert_eq!(cues[2].text, "Vector > 2-7-0, \"Roger\"");

        assert_eq!(cues[3].start_ms, 106_750);
        assert_eq!(cues[3].duration_ms, 2_250);
        assert_eq!(cues[3].row, 15);
        assert_eq!(cues[3].align, SubtitleAlign::Left);
        assert_eq!(cues[3].text, "Да (Yes), CABAL is order.");
    }

    #[test]
    fn decodes_utf16le_bom_and_cp1252_scripts() {
        let src = "BeginMovie INTRO\r\n<Time=00:00:01:00, Duration=00:00:02:00, Position=14:Center, Color=255:255:255, Text=\"¡Hola, Comandante!\">\r\nEndMovie\r\n";
        let mut utf16 = vec![0xFFu8, 0xFEu8];
        for u in src.encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        let decoded = decode_subtitle_bytes(&utf16);
        let map = parse_subtitle_script(&decoded);
        assert_eq!(map["intro"][0].text, "¡Hola, Comandante!");

        // Legacy Windows-1252 high bytes 0xA1 and 0xF1
        let cp1252 = b"BeginMovie ESP\n<Time=00:00:00:50, Text=\"\xA1Espa\xF1a!\">\nEndMovie\n";
        let decoded_ansi = decode_subtitle_bytes(cp1252);
        let map_ansi = parse_subtitle_script(&decoded_ansi);
        assert_eq!(map_ansi["esp"][0].start_ms, 500);
        assert_eq!(map_ansi["esp"][0].text, "¡España!");
    }

    #[test]
    fn resolves_subtitles_priority_loose_over_own_mix_over_sibling_hash_only_mix_with_fallback() {
        clear_subtitle_script_cache();
        crate::mix::companion::clear_companion_discovery_cache();

        let tmp = TempDirGuard::new("priority");
        let movies_mix = tmp.path().join("movies02.mix");
        let lang_mix = tmp.path().join("langmd.mix");
        let loose_txt = tmp.path().join("subtitlemd.txt");

        // Sibling hash-only langmd.mix (no LMD!) has both A00_F00E and A01_F00E
        let lang_sub = b"BeginMovie A00_F00E\n<Time=00:00:01:00, Text=\"From langmd\">\nEndMovie\n\
                         BeginMovie A01_F00E\n<Time=00:00:02:00, Text=\"A01 from langmd\">\nEndMovie\n";
        write_simple_ts_mix(&lang_mix, &[("subtitlemd.txt", lang_sub)], false);

        // movies02.mix contains the two movies plus its own subtitle.txt overriding A00_F00E
        let own_sub = b"BeginMovie A00_F00E\n<Time=00:00:01:00, Text=\"From own mix\">\nEndMovie\n";
        write_simple_ts_mix(
            &movies_mix,
            &[
                ("a00_f00e.bik", b"BIKi_dummy"),
                ("a01_f00e.bik", b"BIKi_dummy"),
                ("subtitle.txt", own_sub),
            ],
            true,
        );

        let target_a00 = MediaTarget::MixEntry {
            root_path: movies_mix.to_string_lossy().into_owned(),
            nested_chain: Vec::new(),
            entry_id: compute_id_ts("a00_f00e.bik"),
            entry_name: "A00_F00E.bik".to_string(),
        };
        let target_a01 = MediaTarget::MixEntry {
            root_path: movies_mix.to_string_lossy().into_owned(),
            nested_chain: Vec::new(),
            entry_id: compute_id_ts("a01_f00e.bik"),
            entry_name: "A01_F00E.bik".to_string(),
        };

        // Without loose file: A00 comes from own MIX; A01 falls back to hash-only sibling langmd.mix!
        let r_a00 = resolve_video_subtitles(&target_a00, "A00_F00E.bik").expect("A00 own mix");
        assert_eq!(r_a00.cues[0].text, "From own mix");
        let r_a01 = resolve_video_subtitles(&target_a01, "A01_F00E.bik").expect("A01 sibling mix");
        assert_eq!(r_a01.cues[0].text, "A01 from langmd");
        assert!(r_a01.origin_label.to_ascii_lowercase().contains("langmd.mix"));

        // Add loose subtitlemd.txt overriding only A00_F00E -> loose wins for A00, A01 still falls back!
        std::fs::write(
            &loose_txt,
            "BeginMovie A00_F00E\n<Time=00:00:01:00, Text=\"From loose txt\">\nEndMovie\n",
        )
        .unwrap();
        let r_a00_loose =
            resolve_video_subtitles(&target_a00, "A00_F00E.bik").expect("A00 loose override");
        assert_eq!(r_a00_loose.cues[0].text, "From loose txt");
        assert_eq!(r_a00_loose.source_name, "subtitlemd.txt");

        let r_a01_still =
            resolve_video_subtitles(&target_a01, "A01_F00E.bik").expect("A01 still falls back");
        assert_eq!(r_a01_still.cues[0].text, "A01 from langmd");

        // Manual loader works on any arbitrary filename (and supports explicit movie override)
        let custom_file = tmp.path().join("subtitlemd - copia.txt");
        std::fs::write(
            &custom_file,
            "BeginMovie A00_F00E\n<Time=00:00:02:00, Text=\"Manual copy\">\nEndMovie\n\
             BeginMovie A02_F00E\n<Time=00:00:03:00, Text=\"Other block\">\nEndMovie\n",
        )
        .unwrap();
        let custom_target = MediaTarget::Disk {
            path: custom_file.to_string_lossy().into_owned(),
        };
        let manual = load_video_subtitles_from_target(&custom_target, "A00_F00E.bik", None)
            .expect("manual match");
        assert_eq!(manual.matched_movie.as_deref(), Some("A00_F00E"));
        assert_eq!(manual.available_movies, vec!["A00_F00E", "A02_F00E"]);
        assert_eq!(manual.track.unwrap().cues[0].text, "Manual copy");

        let manual_override =
            load_video_subtitles_from_target(&custom_target, "renamed.bik", Some("A02_F00E"))
                .expect("manual override");
        assert_eq!(manual_override.matched_movie.as_deref(), Some("A02_F00E"));
        assert_eq!(manual_override.track.unwrap().cues[0].text, "Other block");
    }
}
