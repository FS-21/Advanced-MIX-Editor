use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use crate::error::{AmeError, AmeResult};
use crate::media::{
    read_target_bytes, DecodedImage, FavoritePaletteEntry, MediaTarget, PaletteInfo, PaletteSource,
};
use crate::mix::reader::{parse_mix_window, resolve_nested_chain, ParsedMix};
use crate::mix::{Location, MixGame, NestedMixStep};

/// Maximum palette file size accepted during parsing or discovery (128 KiB covers binary + JASC text).
pub const MAX_PALETTE_BYTES: u64 = 128 * 1024;

const MAX_CONTEXT_MIX_PALETTES: usize = 512;
const MAX_DIR_PALETTES: usize = 512;
const MAX_MIX_FILES_PER_DIR: usize = 512;
const MAX_NESTED_MIX_PER_CONTAINER: usize = 128;
const MAX_NESTED_MIX_DEPTH: usize = 3;
const MAX_DIR_MIX_PALETTES: usize = 2000;
const MAX_CACHE_ENTRIES: usize = 512;

type MixCacheKey = (String, u64, u128);

#[derive(Debug, Clone)]
struct CachedMixPal {
    nested_chain: Vec<NestedMixStep>,
    entry_id: u32,
    name: String,
    preview_strip: Vec<[u8; 3]>,
    game_tag: Option<String>,
    /// Empty for top-level entries inside the root MIX; otherwise e.g. `"localmd.mix"` or `"a.mix > b.mix"`.
    sub_path_label: String,
}

static MIX_PALETTE_CACHE: OnceLock<Mutex<HashMap<MixCacheKey, Vec<CachedMixPal>>>> =
    OnceLock::new();

fn mix_palette_cache() -> &'static Mutex<HashMap<MixCacheKey, Vec<CachedMixPal>>> {
    MIX_PALETTE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Clears the in-memory per-MIX palette scan cache so subsequent discoveries re-read from disk.
pub fn clear_palette_discovery_cache() {
    if let Ok(mut guard) = mix_palette_cache().lock() {
        guard.clear();
    }
}

/// Exact VGA 6-bit (0..=63) to 8-bit (0..=255) bit-replication expansion.
#[inline]
pub fn expand_6bit_to_8bit(v: u8) -> u8 {
    let c = v & 0x3F;
    (c << 2) | (c >> 4)
}

/// Exact 8-bit (0..=255) to VGA 6-bit (0..=63) truncation.
#[inline]
pub fn compress_8bit_to_6bit(v: u8) -> u8 {
    v >> 2
}

/// Convert `PaletteInfo::colors_rgb8` into a fixed 256-entry RGB8 array.
#[allow(dead_code)]
pub fn palette_info_to_array(info: &PaletteInfo) -> [[u8; 3]; 256] {
    let mut out = [[0u8; 3]; 256];
    for (dst, src) in out.iter_mut().zip(info.colors_rgb8.iter()) {
        *dst = *src;
    }
    out
}

/// Sample 32 evenly distributed RGB8 entries from a 256-entry palette for compact UI strips.
pub fn preview_strip_from_palette(colors_rgb8: &[[u8; 3]]) -> Vec<[u8; 3]> {
    let mut strip = Vec::with_capacity(32);
    if colors_rgb8.is_empty() {
        strip.resize(32, [0, 0, 0]);
        return strip;
    }
    let last = colors_rgb8.len() - 1;
    for i in 0..32 {
        let idx = ((i * last) / 31).min(last);
        strip.push(colors_rgb8[idx]);
    }
    strip
}

/// Parse a JASC-PAL text file or a binary 768-byte Westwood `.pal` (auto-detecting 6-bit vs 8-bit).
pub fn parse_palette(bytes: &[u8]) -> AmeResult<PaletteInfo> {
    if bytes.is_empty() {
        return Err(AmeError::DecodeError("Palette file is empty".to_string()));
    }

    // Strip optional UTF-8 BOM for text detection.
    let text_bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if text_bytes.len() >= 8 && text_bytes[..8].eq_ignore_ascii_case(b"JASC-PAL") {
        return parse_jasc_pal(text_bytes);
    }

    // Binary 768-byte palette (256 RGB triplets).
    if bytes.len() != 768 {
        return Err(AmeError::DecodeError(format!(
            "Invalid palette file: expected 768-byte binary .pal or JASC-PAL text, got {} bytes",
            bytes.len()
        )));
    }

    let is_six_bit = bytes.iter().all(|&b| b <= 63);
    let mut colors_rgb8 = Vec::with_capacity(256);
    let mut colors_rgb6 = Vec::with_capacity(256);

    for chunk in bytes.chunks_exact(3) {
        if is_six_bit {
            let r6 = chunk[0];
            let g6 = chunk[1];
            let b6 = chunk[2];
            colors_rgb6.push([r6, g6, b6]);
            colors_rgb8.push([
                expand_6bit_to_8bit(r6),
                expand_6bit_to_8bit(g6),
                expand_6bit_to_8bit(b6),
            ]);
        } else {
            let r8 = chunk[0];
            let g8 = chunk[1];
            let b8 = chunk[2];
            colors_rgb8.push([r8, g8, b8]);
            colors_rgb6.push([
                compress_8bit_to_6bit(r8),
                compress_8bit_to_6bit(g8),
                compress_8bit_to_6bit(b8),
            ]);
        }
    }

    Ok(PaletteInfo {
        format: if is_six_bit {
            "Westwood 6-bit".to_string()
        } else {
            "Westwood 8-bit".to_string()
        },
        is_six_bit,
        entry_count: 256,
        colors_rgb8,
        colors_rgb6,
    })
}

fn parse_jasc_pal(bytes: &[u8]) -> AmeResult<PaletteInfo> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| AmeError::DecodeError("JASC-PAL file contains invalid UTF-8".to_string()))?;

    let mut lines = text
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty());

    let magic = lines
        .next()
        .ok_or_else(|| AmeError::DecodeError("Missing JASC-PAL header line".to_string()))?;
    if !magic.eq_ignore_ascii_case("JASC-PAL") {
        return Err(AmeError::DecodeError(format!(
            "Invalid JASC-PAL header: '{magic}'"
        )));
    }

    let version = lines
        .next()
        .ok_or_else(|| AmeError::DecodeError("Missing JASC-PAL version line".to_string()))?;
    if version != "0100" {
        return Err(AmeError::DecodeError(format!(
            "Unsupported JASC-PAL version: '{version}' (expected 0100)"
        )));
    }

    let count_str = lines
        .next()
        .ok_or_else(|| AmeError::DecodeError("Missing JASC-PAL color count line".to_string()))?;
    let entry_count: usize = count_str.parse().map_err(|_| {
        AmeError::DecodeError(format!("Invalid JASC-PAL color count: '{count_str}'"))
    })?;
    if entry_count == 0 || entry_count > 256 {
        return Err(AmeError::DecodeError(format!(
            "JASC-PAL color count out of range: {entry_count} (expected 1..=256)"
        )));
    }

    let mut colors_rgb8 = vec![[0u8; 3]; 256];
    let mut colors_rgb6 = vec![[0u8; 3]; 256];

    for i in 0..entry_count {
        let line = lines.next().ok_or_else(|| {
            AmeError::DecodeError(format!(
                "Truncated JASC-PAL file: expected {entry_count} color rows, found {i}"
            ))
        })?;
        let mut parts = line.split_whitespace();
        let r_str = parts.next();
        let g_str = parts.next();
        let b_str = parts.next();
        let extra = parts.next();
        let (r_str, g_str, b_str) = match (r_str, g_str, b_str, extra) {
            (Some(r), Some(g), Some(b), None) => (r, g, b),
            _ => {
                return Err(AmeError::DecodeError(format!(
                    "Invalid JASC-PAL RGB entry at index {i}: '{line}'"
                )));
            }
        };
        let r: u8 = r_str.parse().map_err(|_| {
            AmeError::DecodeError(format!("Invalid red component at index {i}: '{r_str}'"))
        })?;
        let g: u8 = g_str.parse().map_err(|_| {
            AmeError::DecodeError(format!("Invalid green component at index {i}: '{g_str}'"))
        })?;
        let b: u8 = b_str.parse().map_err(|_| {
            AmeError::DecodeError(format!("Invalid blue component at index {i}: '{b_str}'"))
        })?;

        colors_rgb8[i] = [r, g, b];
        colors_rgb6[i] = [
            compress_8bit_to_6bit(r),
            compress_8bit_to_6bit(g),
            compress_8bit_to_6bit(b),
        ];
    }

    Ok(PaletteInfo {
        format: "JASC-PAL".to_string(),
        is_six_bit: false,
        entry_count,
        colors_rgb8,
        colors_rgb6,
    })
}

/// Encode 256 RGB8 colors to a 768-byte 6-bit Westwood `.pal` using exact `v >> 2`.
pub fn encode_westwood_pal(colors_rgb8: &[[u8; 3]; 256]) -> [u8; 768] {
    let mut out = [0u8; 768];
    for (i, &[r, g, b]) in colors_rgb8.iter().enumerate() {
        out[i * 3] = compress_8bit_to_6bit(r);
        out[i * 3 + 1] = compress_8bit_to_6bit(g);
        out[i * 3 + 2] = compress_8bit_to_6bit(b);
    }
    out
}

/// Encode 256 RGB8 colors to a raw 768-byte 8-bit binary `.pal` without 6-bit quantization.
pub fn encode_westwood_pal_8bit(colors_rgb8: &[[u8; 3]; 256]) -> [u8; 768] {
    let mut out = [0u8; 768];
    for (i, &[r, g, b]) in colors_rgb8.iter().enumerate() {
        out[i * 3] = r;
        out[i * 3 + 1] = g;
        out[i * 3 + 2] = b;
    }
    out
}

/// Encode 256 RGB8 colors to JASC-PAL text (`JASC-PAL\r\n0100\r\n256\r\n...`).
pub fn encode_jasc_pal(colors_rgb8: &[[u8; 3]; 256]) -> Vec<u8> {
    use std::fmt::Write as _;

    let mut text = String::with_capacity(4096);
    text.push_str("JASC-PAL\r\n0100\r\n256\r\n");
    for &[r, g, b] in colors_rgb8.iter() {
        let _ = write!(text, "{r} {g} {b}\r\n");
    }
    text.into_bytes()
}

/// Extract a 256-entry RGB8 palette from a decoded image.
///
/// - Indexed images with an embedded palette preserve exact `0..255` ordering.
/// - Non-indexed images scan exact unique RGB colors:
///   - When `decoded.info.has_alpha || treat_index0_transparent`, slot `0` is reserved for
///     transparent (`alpha == 0`) pixels so at most `255` opaque colors are allowed.
///   - Otherwise slot `0` is a regular opaque color so up to `256` colors are allowed.
///   - Exceeding the limit returns `AmeError::TooManyColors { unique_colors, max_colors }`.
pub fn extract_palette_from_decoded(
    decoded: &DecodedImage,
    treat_index0_transparent: bool,
) -> AmeResult<[[u8; 3]; 256]> {
    if decoded.indexed.is_some() {
        if let Some(pal) = decoded.palette {
            return Ok(pal);
        }
    }

    let reserve_index0 = decoded.info.has_alpha || treat_index0_transparent;
    let max_colors: usize = if reserve_index0 { 255 } else { 256 };

    let mut seen: HashSet<u32> = HashSet::with_capacity(512);
    let mut ordered: Vec<[u8; 3]> = Vec::with_capacity(max_colors);

    for px in decoded.rgba.chunks_exact(4) {
        if reserve_index0 && px[3] == 0 {
            continue;
        }
        let key = ((px[0] as u32) << 16) | ((px[1] as u32) << 8) | (px[2] as u32);
        if seen.insert(key) && ordered.len() < max_colors {
            ordered.push([px[0], px[1], px[2]]);
        }
    }

    let unique_colors = seen.len();
    if unique_colors > max_colors {
        return Err(AmeError::TooManyColors {
            unique_colors,
            max_colors,
        });
    }

    let mut out = [[0u8; 3]; 256];
    let start_slot = if reserve_index0 { 1 } else { 0 };
    for (i, &rgb) in ordered.iter().enumerate() {
        out[start_slot + i] = rgb;
    }

    Ok(out)
}

fn mix_game_to_tag(game: MixGame) -> Option<String> {
    match game {
        MixGame::Td => Some("TD".to_string()),
        MixGame::Ra1 => Some("RA1".to_string()),
        MixGame::Ts => Some("TS".to_string()),
        MixGame::Ra2 => Some("RA2".to_string()),
        MixGame::Yr => Some("YR".to_string()),
        MixGame::Unknown => None,
    }
}

fn strip_windows_verbatim(path_str: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if let Some(unc) = path_str.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(rest) = path_str.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    path_str.to_string()
}

fn clean_canonical_path(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(canon) => PathBuf::from(strip_windows_verbatim(&canon.to_string_lossy())),
        Err(_) => PathBuf::from(strip_windows_verbatim(&path.to_string_lossy())),
    }
}

fn normalize_path_key(path: &str) -> String {
    let cleaned = strip_windows_verbatim(path);
    let mut normalized = cleaned.replace('\\', "/");
    while normalized.len() > 1 && normalized.ends_with('/') && !normalized.ends_with(":/") {
        normalized.pop();
    }
    #[cfg(target_os = "windows")]
    {
        normalized.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        normalized
    }
}

fn canonical_path_key(path: &Path) -> String {
    let canon = clean_canonical_path(path);
    normalize_path_key(&canon.to_string_lossy())
}

fn file_mtime_nanos(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn location_dedup_key(location: &Location) -> String {
    match location {
        Location::Dir { path } => format!("dir:{}", normalize_path_key(path)),
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let mut key = format!("mix:{}", normalize_path_key(root_path));
            for step in nested_chain {
                key.push('|');
                key.push_str(&format!("{:08X}", step.id));
            }
            key
        }
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => format!(
            "bag:{}|{}|{}",
            location_dedup_key(parent),
            bag_name.to_ascii_lowercase(),
            idx_name.to_ascii_lowercase()
        ),
    }
}

fn unwrap_bag_location(location: &Location) -> &Location {
    let mut cur = location;
    while let Location::Bag { parent, .. } = cur {
        cur = parent;
    }
    cur
}

fn target_dedup_key(target: &MediaTarget) -> String {
    match target {
        MediaTarget::Disk { path } => format!("disk:{}", normalize_path_key(path)),
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let mut key = format!("mix:{}", normalize_path_key(root_path));
            for step in nested_chain {
                key.push('|');
                key.push_str(&format!("{:08X}", step.id));
            }
            key.push('|');
            key.push_str(&format!("{entry_id:08X}"));
            key
        }
        MediaTarget::BagEntry {
            parent,
            bag_name,
            idx_name,
            entry_name,
        } => format!(
            "bag:{}|{}|{}|{}",
            location_dedup_key(parent),
            bag_name.to_ascii_lowercase(),
            idx_name.to_ascii_lowercase(),
            entry_name.to_ascii_lowercase()
        ),
        MediaTarget::BuiltinPalette { id } => {
            format!(
                "builtin:{}",
                id.trim().replace('\\', "/").to_ascii_lowercase()
            )
        }
    }
}

fn looks_like_pal_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".pal")
}

fn looks_like_mix_name(name: &str) -> bool {
    let Some(dot) = name.rfind('.') else {
        return false;
    };
    let ext = &name[dot + 1..];
    ext.eq_ignore_ascii_case("mix")
        || ext.eq_ignore_ascii_case("mmx")
        || ext.eq_ignore_ascii_case("yro")
}

/// Assigns a discovery priority tier so expansion/patch overlays and core game palette archives
/// surface before arbitrary archives when sorting `.mix` files in a directory.
fn mix_archive_priority(name: &str) -> u8 {
    let stem = name
        .rfind('.')
        .map(|d| &name[..d])
        .unwrap_or(name)
        .to_ascii_lowercase();

    if stem.starts_with("expand") || stem.starts_with("ecache") || stem.starts_with("elocal") {
        return 0;
    }

    const CORE_EXACT: &[&str] = &[
        "ra2md",
        "ra2",
        "tibsun",
        "redalert",
        "conquer",
        "localmd",
        "local",
        "cachemd",
        "cache",
        "langmd",
        "language",
        "temperat",
        "snow",
        "urban",
        "urbann",
        "lunar",
        "desert",
        "generic",
        "isogen",
        "isogenmd",
        "isotemp",
        "isosnow",
        "isourb",
        "isoubn",
        "isolun",
        "isodes",
        "cameo",
        "cameomd",
        "interior",
        "general",
        "main",
    ];
    if CORE_EXACT.contains(&stem.as_str()) {
        return 1;
    }

    2
}

fn compare_mix_names(a: &str, b: &str) -> std::cmp::Ordering {
    mix_archive_priority(a)
        .cmp(&mix_archive_priority(b))
        .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
}

fn format_sub_path_label(chain: &[NestedMixStep]) -> String {
    let mut out = String::new();
    for (i, step) in chain.iter().enumerate() {
        if i > 0 {
            out.push_str(" > ");
        }
        out.push_str(&step.name);
    }
    out
}

/// Builds a [`PaletteSource`] from a user-selected standalone `.pal` file on disk
/// (supporting Westwood 6-bit, Westwood 8-bit, and JASC-PAL text formats).
pub fn palette_source_from_disk_file(path: &Path) -> AmeResult<PaletteSource> {
    let canon = clean_canonical_path(path);
    let meta = std::fs::metadata(&canon)?;
    if !meta.is_file() {
        return Err(AmeError::InvalidPath(format!(
            "Palette path is not a file: {}",
            canon.display()
        )));
    }
    if meta.len() > MAX_PALETTE_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Palette file is too large ({} bytes; maximum allowed is {} bytes)",
            meta.len(),
            MAX_PALETTE_BYTES
        )));
    }

    let bytes = {
        let mut f = File::open(&canon)?;
        let mut buf = Vec::with_capacity(meta.len() as usize);
        f.read_to_end(&mut buf)?;
        buf
    };
    let pal_info = parse_palette(&bytes)?;

    let path_str = canon.to_string_lossy().into_owned();
    let name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path_str.clone());
    let target = MediaTarget::Disk {
        path: path_str.clone(),
    };
    let id = target_dedup_key(&target);

    Ok(PaletteSource {
        id,
        name,
        origin_kind: "external".to_string(),
        origin_label: "External .pal".to_string(),
        full_path_tooltip: path_str,
        target,
        preview_strip: preview_strip_from_palette(&pal_info.colors_rgb8),
        game_tag: None,
    })
}

fn scan_disk_dir_palettes(
    dir: &Path,
    origin_kind: &str,
    origin_label: &str,
    cap: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut pal_paths = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = match path.file_name().and_then(|s| s.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        if looks_like_pal_name(&name) {
            pal_paths.push((name, path));
        }
    }

    pal_paths.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let mut added = 0usize;
    for (name, path) in pal_paths {
        if added >= cap {
            break;
        }
        let path_str = path.to_string_lossy().into_owned();
        let target = MediaTarget::Disk {
            path: path_str.clone(),
        };
        let dedup = target_dedup_key(&target);
        if seen.contains(&dedup) {
            continue;
        }
        let bytes = match read_target_bytes(&target, MAX_PALETTE_BYTES) {
            Ok(b) => b,
            Err(_) => continue,
        };
        let pal_info = match parse_palette(&bytes) {
            Ok(p) => p,
            Err(_) => continue,
        };
        seen.insert(dedup.clone());
        out.push(PaletteSource {
            id: dedup,
            name,
            origin_kind: origin_kind.to_string(),
            origin_label: origin_label.to_string(),
            full_path_tooltip: path_str,
            target,
            preview_strip: preview_strip_from_palette(&pal_info.colors_rgb8),
            game_tag: None,
        });
        added += 1;
    }
}

#[allow(clippy::too_many_arguments)]
fn scan_parsed_mix_palettes(
    file: &mut File,
    root_path_str: &str,
    nested_chain: &[NestedMixStep],
    parsed: &ParsedMix,
    origin_kind: &str,
    origin_label: &str,
    cap: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) -> usize {
    let mut candidates: Vec<(String, bool, u32, u64, u32)> = Vec::new();
    for entry in &parsed.entries {
        if entry.size == 0 || (entry.size as u64) > MAX_PALETTE_BYTES {
            continue;
        }
        let (name, name_known) = parsed.resolve_name(entry.id, None);
        if looks_like_pal_name(&name) || (!name_known && entry.size == 768) {
            candidates.push((
                name,
                name_known,
                entry.id,
                parsed.entry_abs_offset(entry),
                entry.size,
            ));
        }
    }

    candidates.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let game_tag = mix_game_to_tag(parsed.game);
    let mut added = 0usize;
    let mut buf = Vec::with_capacity(4096);

    for (name, name_known, entry_id, abs_offset, size) in candidates {
        if added >= cap {
            break;
        }
        let target = MediaTarget::MixEntry {
            root_path: root_path_str.to_string(),
            nested_chain: nested_chain.to_vec(),
            entry_id,
            entry_name: name.clone(),
        };
        let dedup = target_dedup_key(&target);
        if seen.contains(&dedup) {
            continue;
        }
        if file.seek(SeekFrom::Start(abs_offset)).is_err() {
            continue;
        }
        buf.resize(size as usize, 0);
        if file.read_exact(&mut buf).is_err() {
            continue;
        }
        // For unnamed 768-byte entries, require valid 6-bit VGA range (<= 63) so arbitrary binary blobs don't false-positive.
        if !name_known && !buf.iter().all(|&b| b <= 63) {
            continue;
        }
        let pal_info = match parse_palette(&buf) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let full_path_tooltip = target.full_tooltip();
        seen.insert(dedup.clone());
        out.push(PaletteSource {
            id: dedup,
            name,
            origin_kind: origin_kind.to_string(),
            origin_label: origin_label.to_string(),
            full_path_tooltip,
            target,
            preview_strip: preview_strip_from_palette(&pal_info.colors_rgb8),
            game_tag: game_tag.clone(),
        });
        added += 1;
    }

    added
}

/// Recursively scans a parsed MIX window and its nested `.mix`/`.mmx`/`.yro` sub-archives
/// up to `MAX_NESTED_MIX_DEPTH` levels deep, collecting compact cache entries.
fn collect_mix_palettes_recursive(
    file: &mut File,
    file_len: u64,
    chain: &mut Vec<NestedMixStep>,
    parsed: &ParsedMix,
    depth: usize,
    cap: usize,
    out: &mut Vec<CachedMixPal>,
) {
    if out.len() >= cap {
        return;
    }

    let mut pal_candidates: Vec<(String, bool, u32, u64, u32)> = Vec::new();
    let mut nested_candidates: Vec<(String, u32, u64, u64)> = Vec::new();

    for entry in &parsed.entries {
        if entry.size == 0 {
            continue;
        }
        let (name, name_known) = parsed.resolve_name(entry.id, None);
        let abs_off = parsed.entry_abs_offset(entry);

        if (entry.size as u64) <= MAX_PALETTE_BYTES
            && (looks_like_pal_name(&name) || (!name_known && entry.size == 768))
        {
            pal_candidates.push((name, name_known, entry.id, abs_off, entry.size));
        } else if depth < MAX_NESTED_MIX_DEPTH && entry.size >= 6 && looks_like_mix_name(&name) {
            nested_candidates.push((name, entry.id, abs_off, entry.size as u64));
        }
    }

    pal_candidates.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let game_tag = mix_game_to_tag(parsed.game);
    let sub_path_label = format_sub_path_label(chain);
    let mut buf = Vec::with_capacity(4096);

    for (name, name_known, entry_id, abs_off, size) in pal_candidates {
        if out.len() >= cap {
            break;
        }
        if abs_off.checked_add(size as u64).map_or(true, |end| end > file_len) {
            continue;
        }
        if file.seek(SeekFrom::Start(abs_off)).is_err() {
            continue;
        }
        buf.resize(size as usize, 0);
        if file.read_exact(&mut buf).is_err() {
            continue;
        }
        if !name_known && !buf.iter().all(|&b| b <= 63) {
            continue;
        }
        let Ok(pal_info) = parse_palette(&buf) else {
            continue;
        };
        out.push(CachedMixPal {
            nested_chain: chain.clone(),
            entry_id,
            name,
            preview_strip: preview_strip_from_palette(&pal_info.colors_rgb8),
            game_tag: game_tag.clone(),
            sub_path_label: sub_path_label.clone(),
        });
    }

    if depth >= MAX_NESTED_MIX_DEPTH || out.len() >= cap {
        return;
    }

    nested_candidates.sort_by(|a, b| compare_mix_names(&a.0, &b.0));

    for (sub_name, sub_id, sub_off, sub_size) in
        nested_candidates.into_iter().take(MAX_NESTED_MIX_PER_CONTAINER)
    {
        if out.len() >= cap {
            break;
        }
        if sub_off.checked_add(sub_size).map_or(true, |end| end > file_len) {
            continue;
        }
        let Ok(sub_parsed) = parse_mix_window(file, sub_off, sub_size) else {
            continue;
        };
        chain.push(NestedMixStep {
            id: sub_id,
            name: sub_name,
        });
        collect_mix_palettes_recursive(file, file_len, chain, &sub_parsed, depth + 1, cap, out);
        chain.pop();
    }
}

/// Returns recursive `.pal` entries inside a root `.mix` file (up to depth `MAX_NESTED_MIX_DEPTH`),
/// cached by `(canonical_lower_path, file_size, mtime_nanos)`. Always closes the OS `File` handle
/// immediately before returning or locking the global cache.
fn get_or_scan_root_mix_cached(mix_path: &Path) -> Vec<CachedMixPal> {
    let Ok(meta) = std::fs::metadata(mix_path) else {
        return Vec::new();
    };
    if !meta.is_file() {
        return Vec::new();
    }
    let file_size = meta.len();
    let mtime_ns = file_mtime_nanos(&meta);
    let canon_key = canonical_path_key(mix_path);
    let cache_key: MixCacheKey = (canon_key.clone(), file_size, mtime_ns);

    if let Ok(guard) = mix_palette_cache().lock() {
        if let Some(hit) = guard.get(&cache_key) {
            return hit.clone();
        }
    }

    // Scope File handle tightly so it drops immediately after reading.
    let scanned = {
        let mut collected = Vec::new();
        if let Ok(mut file) = File::open(mix_path) {
            if let Ok(root_parsed) = parse_mix_window(&mut file, 0, file_size) {
                let mut chain = Vec::with_capacity(MAX_NESTED_MIX_DEPTH);
                collect_mix_palettes_recursive(
                    &mut file,
                    file_size,
                    &mut chain,
                    &root_parsed,
                    0,
                    MAX_DIR_MIX_PALETTES,
                    &mut collected,
                );
            }
        }
        collected
    };

    if let Ok(mut guard) = mix_palette_cache().lock() {
        // Evict any older cached revisions of this exact same path.
        guard.retain(|k, _| k.0 != canon_key);
        if guard.len() >= MAX_CACHE_ENTRIES {
            if let Some(victim) = guard.keys().next().cloned() {
                guard.remove(&victim);
            }
        }
        guard.insert(cache_key, scanned.clone());
    }

    scanned
}

#[allow(clippy::too_many_arguments)]
fn emit_cached_mix_entries(
    entries: &[CachedMixPal],
    root_path_str: &str,
    origin_kind: &str,
    base_label: &str,
    cap: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) -> usize {
    let mut added = 0usize;
    for item in entries {
        if added >= cap {
            break;
        }
        let target = MediaTarget::MixEntry {
            root_path: root_path_str.to_string(),
            nested_chain: item.nested_chain.clone(),
            entry_id: item.entry_id,
            entry_name: item.name.clone(),
        };
        let dedup = target_dedup_key(&target);
        if seen.contains(&dedup) {
            continue;
        }
        let origin_label = if item.sub_path_label.is_empty() {
            base_label.to_string()
        } else {
            format!("{base_label} > {}", item.sub_path_label)
        };
        let full_path_tooltip = target.full_tooltip();
        seen.insert(dedup.clone());
        out.push(PaletteSource {
            id: dedup,
            name: item.name.clone(),
            origin_kind: origin_kind.to_string(),
            origin_label,
            full_path_tooltip,
            target,
            preview_strip: item.preview_strip.clone(),
            game_tag: item.game_tag.clone(),
        });
        added += 1;
    }
    added
}

/// Scans a single MIX location (root or nested) plus its nested sub-archives up to
/// `MAX_NESTED_MIX_DEPTH` levels deeper.
#[allow(clippy::too_many_arguments)]
fn scan_mix_location_recursive(
    root_path: &str,
    nested_chain: &[NestedMixStep],
    origin_kind: &str,
    base_label: &str,
    include_parents: bool,
    cap: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) {
    if nested_chain.is_empty() {
        let cached = get_or_scan_root_mix_cached(Path::new(root_path));
        emit_cached_mix_entries(&cached, root_path, origin_kind, base_label, cap, seen, out);
        return;
    }

    // Nested location: open strictly within this block so the File handle drops immediately.
    let Ok(mut file) = File::open(root_path) else {
        return;
    };
    let Ok(meta) = file.metadata() else {
        return;
    };
    let file_len = meta.len();
    let Ok(chain_parsed) = resolve_nested_chain(&mut file, file_len, nested_chain) else {
        return;
    };

    if let Some(current_mix) = chain_parsed.last() {
        let mut rel_chain = Vec::with_capacity(MAX_NESTED_MIX_DEPTH);
        let mut collected = Vec::new();
        collect_mix_palettes_recursive(
            &mut file,
            file_len,
            &mut rel_chain,
            current_mix,
            0,
            cap,
            &mut collected,
        );
        let mut added = 0usize;
        for item in collected {
            if added >= cap {
                break;
            }
            let mut full_chain = Vec::with_capacity(nested_chain.len() + item.nested_chain.len());
            full_chain.extend_from_slice(nested_chain);
            full_chain.extend(item.nested_chain);
            let target = MediaTarget::MixEntry {
                root_path: root_path.to_string(),
                nested_chain: full_chain,
                entry_id: item.entry_id,
                entry_name: item.name.clone(),
            };
            let dedup = target_dedup_key(&target);
            if seen.contains(&dedup) {
                continue;
            }
            let origin_label = if item.sub_path_label.is_empty() {
                base_label.to_string()
            } else {
                format!("{base_label} > {}", item.sub_path_label)
            };
            let full_path_tooltip = target.full_tooltip();
            seen.insert(dedup.clone());
            out.push(PaletteSource {
                id: dedup,
                name: item.name,
                origin_kind: origin_kind.to_string(),
                origin_label,
                full_path_tooltip,
                target,
                preview_strip: item.preview_strip,
                game_tag: item.game_tag,
            });
            added += 1;
        }
    }

    if include_parents && chain_parsed.len() > 1 {
        let root_name = Path::new(root_path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| root_path.to_string());

        for depth in (0..chain_parsed.len() - 1).rev() {
            let parent_chain = &nested_chain[..depth];
            let parent_label = if depth == 0 {
                format!("parent MIX ({root_name})")
            } else {
                format!("parent MIX ({})", nested_chain[depth - 1].name)
            };
            scan_parsed_mix_palettes(
                &mut file,
                root_path,
                parent_chain,
                &chain_parsed[depth],
                "parentMix",
                &parent_label,
                MAX_CONTEXT_MIX_PALETTES,
                seen,
                out,
            );
        }
    }
}

/// Scans all `.mix`/`.mmx`/`.yro` archives directly inside `dir` (recursively up to depth 3
/// via the global `(path, size, mtime)` cache), sorted by priority tier then alphabetically.
#[allow(clippy::too_many_arguments)]
fn scan_disk_dir_mix_palettes(
    dir: &Path,
    origin_kind: &str,
    label_prefix: Option<&str>,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut mix_files: Vec<(String, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
            if looks_like_mix_name(fname) {
                mix_files.push((fname.to_string(), path));
            }
        }
    }

    mix_files.sort_by(|a, b| compare_mix_names(&a.0, &b.0));

    let mut total_added = 0usize;
    for (mix_name, mix_path) in mix_files.into_iter().take(MAX_MIX_FILES_PER_DIR) {
        if total_added >= MAX_DIR_MIX_PALETTES {
            break;
        }
        let cached = get_or_scan_root_mix_cached(&mix_path);
        if cached.is_empty() {
            continue;
        }
        let mix_path_str = strip_windows_verbatim(&mix_path.to_string_lossy());
        let base_label = match label_prefix {
            Some(prefix) => format!("{prefix} · {mix_name}"),
            None => mix_name,
        };
        let remaining = MAX_DIR_MIX_PALETTES.saturating_sub(total_added);
        total_added += emit_cached_mix_entries(
            &cached,
            &mix_path_str,
            origin_kind,
            &base_label,
            remaining,
            seen,
            out,
        );
    }
}

/// Scans a directory's loose `.pal` files and all sibling `.mix`/`.mmx`/`.yro` archives once,
/// skipping directories already recorded in `scanned_dirs`.
#[allow(clippy::too_many_arguments)]
fn scan_directory_full(
    dir: &Path,
    dir_origin_kind: &str,
    dir_label: &str,
    mix_origin_kind: &str,
    mix_label_prefix: Option<&str>,
    scanned_dirs: &mut HashSet<String>,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) {
    if !dir.is_dir() {
        return;
    }
    let dir_key = canonical_path_key(dir);
    if !scanned_dirs.insert(dir_key) {
        return;
    }
    scan_disk_dir_palettes(dir, dir_origin_kind, dir_label, MAX_DIR_PALETTES, seen, out);
    scan_disk_dir_mix_palettes(dir, mix_origin_kind, mix_label_prefix, seen, out);
}

/// Scans a game profile root directory plus an optional direct `MIX` child folder
/// (common in Tiberian Sun installations) without duplicating already-scanned paths.
#[allow(clippy::too_many_arguments)]
fn scan_profile_directory(
    dir: &Path,
    profile_name: &str,
    scanned_dirs: &mut HashSet<String>,
    seen: &mut HashSet<String>,
    out: &mut Vec<PaletteSource>,
) {
    scan_directory_full(
        dir,
        "profile",
        profile_name,
        "profile",
        Some(profile_name),
        scanned_dirs,
        seen,
        out,
    );

    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let child = entry.path();
            if !child.is_dir() {
                continue;
            }
            if let Some(name) = child.file_name().and_then(|s| s.to_str()) {
                if name.eq_ignore_ascii_case("mix") {
                    scan_directory_full(
                        &child,
                        "profile",
                        profile_name,
                        "profile",
                        Some(profile_name),
                        scanned_dirs,
                        seen,
                        out,
                    );
                }
            }
        }
    }
}

/// Discover available `.pal` palettes across the active location, sibling MIX archives,
/// optional Split View partner pane, active game profile, and extra configured profiles.
///
/// Discovery order (deduplicated by canonical target and canonical directory):
/// - User favorites (`origin_kind = "favorite"`)
/// - Current MIX + nested sub-MIXes up to depth 3 (`origin_kind = "currentMix"`)
/// - Parent / ancestor MIXes if nested (`origin_kind = "parentMix"`)
/// - Current disk directory (or parent directory of root MIX): loose `.pal` (`"currentDir"`)
///   + all sibling `.mix`/`.mmx`/`.yro` archives recursively up to depth 3 (`"siblingMix"`)
/// - Optional `partner_location` (other Split View pane, `"partner"`)
/// - Active `profile_dir` (`"profile"`)
/// - `extra_profile_dirs` (`"profile"`, labeled `"{profile_name} · {mix_name}"`)
pub fn discover_palettes_extended(
    location: &Location,
    profile_dir: Option<&Path>,
    partner_location: Option<&Location>,
    extra_profile_dirs: &[(String, PathBuf)],
    favorites: &[FavoritePaletteEntry],
    force_refresh: bool,
) -> Vec<PaletteSource> {
    if force_refresh {
        clear_palette_discovery_cache();
    }

    let mut results: Vec<PaletteSource> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut scanned_dirs: HashSet<String> = HashSet::new();

    // User favorites first
    for fav in favorites {
        let dedup = target_dedup_key(&fav.target);
        if seen.contains(&dedup) {
            continue;
        }
        let bytes = match read_target_bytes(&fav.target, MAX_PALETTE_BYTES) {
            Ok(b) => b,
            Err(_) => continue,
        };
        let pal_info = match parse_palette(&bytes) {
            Ok(p) => p,
            Err(_) => continue,
        };
        seen.insert(dedup);
        let name = if fav.alias.trim().is_empty() {
            fav.target.display_name()
        } else {
            fav.alias.clone()
        };
        results.push(PaletteSource {
            id: fav.id.clone(),
            name,
            origin_kind: "favorite".to_string(),
            origin_label: "Favorite".to_string(),
            full_path_tooltip: fav.target.full_tooltip(),
            target: fav.target.clone(),
            preview_strip: preview_strip_from_palette(&pal_info.colors_rgb8),
            game_tag: fav.game_tag.clone(),
        });
    }

    // Current MIX (+ nested depth 3), parent MIX(es), and current folder (+ sibling MIXes)
    let active_loc = unwrap_bag_location(location);
    let active_loc_key = location_dedup_key(active_loc);

    match active_loc {
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            scan_mix_location_recursive(
                root_path,
                nested_chain,
                "currentMix",
                "this MIX",
                true,
                MAX_CONTEXT_MIX_PALETTES,
                &mut seen,
                &mut results,
            );

            if let Some(parent_dir) = Path::new(root_path).parent() {
                scan_directory_full(
                    parent_dir,
                    "currentDir",
                    "MIX folder",
                    "siblingMix",
                    None,
                    &mut scanned_dirs,
                    &mut seen,
                    &mut results,
                );
            }
        }
        Location::Dir { path } => {
            scan_directory_full(
                Path::new(path),
                "currentDir",
                "current folder",
                "siblingMix",
                None,
                &mut scanned_dirs,
                &mut seen,
                &mut results,
            );
        }
        Location::Bag { .. } => unreachable!("unwrap_bag_location removes Bag wrappers"),
    }

    // Optional partner pane location (Split View)
    if let Some(partner_raw) = partner_location {
        let partner = unwrap_bag_location(partner_raw);
        let partner_key = location_dedup_key(partner);
        match partner {
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                if partner_key != active_loc_key {
                    let leaf_name = nested_chain
                        .last()
                        .map(|s| s.name.clone())
                        .or_else(|| {
                            Path::new(root_path)
                                .file_name()
                                .map(|s| s.to_string_lossy().into_owned())
                        })
                        .unwrap_or_else(|| "MIX".to_string());
                    let label = format!("partner MIX ({leaf_name})");
                    scan_mix_location_recursive(
                        root_path,
                        nested_chain,
                        "partner",
                        &label,
                        false,
                        MAX_CONTEXT_MIX_PALETTES,
                        &mut seen,
                        &mut results,
                    );
                }
                if let Some(parent_dir) = Path::new(root_path).parent() {
                    scan_directory_full(
                        parent_dir,
                        "partner",
                        "partner folder",
                        "partner",
                        Some("partner"),
                        &mut scanned_dirs,
                        &mut seen,
                        &mut results,
                    );
                }
            }
            Location::Dir { path } => {
                scan_directory_full(
                    Path::new(path),
                    "partner",
                    "partner folder",
                    "partner",
                    Some("partner"),
                    &mut scanned_dirs,
                    &mut seen,
                    &mut results,
                );
            }
            Location::Bag { .. } => unreachable!("unwrap_bag_location removes Bag wrappers"),
        }
    }

    // Active profile directory (loose .pal + all .mix recursively via cache, plus MIX subfolder)
    if let Some(dir) = profile_dir {
        let profile_name = dir
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Profile".to_string());
        scan_profile_directory(dir, &profile_name, &mut scanned_dirs, &mut seen, &mut results);
    }

    // Extra configured game profile directories (skipping already-scanned dirs)
    for (raw_name, dir) in extra_profile_dirs {
        let profile_name = if raw_name.trim().is_empty() {
            dir.file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Profile".to_string())
        } else {
            raw_name.trim().to_string()
        };
        scan_profile_directory(dir, &profile_name, &mut scanned_dirs, &mut seen, &mut results);
    }

    // Embedded original vanilla palettes strictly last (lowest fallback priority)
    for src in crate::media::builtin_palettes::builtin_palette_sources() {
        let dedup = target_dedup_key(&src.target);
        if seen.insert(dedup) {
            results.push(src.clone());
        }
    }

    results
}

/// Thin compatibility wrapper calling [`discover_palettes_extended`] with no partner pane,
/// no extra profile directories, and cached scanning enabled.
#[allow(dead_code)]
pub fn discover_palettes(
    location: &Location,
    profile_dir: Option<&Path>,
    favorites: &[FavoritePaletteEntry],
) -> Vec<PaletteSource> {
    discover_palettes_extended(location, profile_dir, None, &[], favorites, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::ImageInfo;

    #[test]
    fn six_bit_to_eight_bit_exact_roundtrip() {
        for v6 in 0u8..=63 {
            let v8 = expand_6bit_to_8bit(v6);
            assert_eq!(compress_8bit_to_6bit(v8), v6, "roundtrip failed for {v6}");
        }
        assert_eq!(expand_6bit_to_8bit(0), 0);
        assert_eq!(expand_6bit_to_8bit(63), 255);
        assert_eq!(expand_6bit_to_8bit(32), 130);
    }

    #[test]
    fn parse_and_encode_westwood_6bit_and_8bit() {
        let mut raw6 = [0u8; 768];
        for i in 0..256 {
            raw6[i * 3] = (i % 64) as u8;
            raw6[i * 3 + 1] = ((i / 4) % 64) as u8;
            raw6[i * 3 + 2] = 63 - ((i % 64) as u8);
        }
        let info = parse_palette(&raw6).expect("parse 6-bit");
        assert!(info.is_six_bit);
        assert_eq!(info.format, "Westwood 6-bit");
        assert_eq!(info.entry_count, 256);
        assert_eq!(info.colors_rgb8.len(), 256);
        assert_eq!(info.colors_rgb6.len(), 256);
        assert_eq!(info.colors_rgb8[0], [0, 0, 255]);
        assert_eq!(info.colors_rgb8[63], [255, 60, 0]);

        let arr = palette_info_to_array(&info);
        let reencoded = encode_westwood_pal(&arr);
        assert_eq!(reencoded, raw6);

        // Now mark one channel > 63 -> must detect 8-bit
        let mut raw8 = [0u8; 768];
        raw8[0] = 200;
        raw8[1] = 100;
        raw8[2] = 50;
        let info8 = parse_palette(&raw8).expect("parse 8-bit");
        assert!(!info8.is_six_bit);
        assert_eq!(info8.format, "Westwood 8-bit");
        assert_eq!(info8.colors_rgb8[0], [200, 100, 50]);
        assert_eq!(info8.colors_rgb6[0], [50, 25, 12]);
    }

    #[test]
    fn parse_and_encode_jasc_pal_roundtrip() {
        let mut colors = [[0u8; 3]; 256];
        for i in 0..256 {
            colors[i] = [i as u8, (255 - i) as u8, ((i * 7) % 256) as u8];
        }
        let jasc = encode_jasc_pal(&colors);
        assert!(jasc.starts_with(b"JASC-PAL\r\n0100\r\n256\r\n"));
        let parsed = parse_palette(&jasc).expect("parse jasc");
        assert_eq!(parsed.format, "JASC-PAL");
        assert!(!parsed.is_six_bit);
        assert_eq!(parsed.entry_count, 256);
        assert_eq!(palette_info_to_array(&parsed), colors);

        // Partial JASC-PAL (< 256 entries) pads to 256
        let short_jasc = b"JASC-PAL\n0100\n3\n255 0 0\n0 255 0\n0 0 255\n";
        let short_info = parse_palette(short_jasc).expect("parse short jasc");
        assert_eq!(short_info.entry_count, 3);
        assert_eq!(short_info.colors_rgb8.len(), 256);
        assert_eq!(short_info.colors_rgb8[0], [255, 0, 0]);
        assert_eq!(short_info.colors_rgb8[2], [0, 0, 255]);
        assert_eq!(short_info.colors_rgb8[3], [0, 0, 0]);
    }

    fn make_rgb_decoded(colors: &[[u8; 4]], has_alpha: bool) -> DecodedImage {
        let mut rgba = Vec::with_capacity(colors.len() * 4);
        for c in colors {
            rgba.extend_from_slice(c);
        }
        DecodedImage {
            info: ImageInfo {
                format: "PNG".to_string(),
                width: colors.len() as u32,
                height: 1,
                is_indexed: false,
                has_alpha,
                has_embedded_palette: false,
                unique_colors: Some(colors.len()),
                bpp: if has_alpha { 32 } else { 24 },
                is_svg: false,
                svg_text: None,
            },
            rgba,
            indexed: None,
            palette: None,
        }
    }

    #[test]
    fn extract_palette_256_opaque_ok_and_257_errors() {
        let mut pixels_256 = Vec::new();
        for i in 0..256u32 {
            pixels_256.push([i as u8, 10, 20, 255]);
        }
        let img256 = make_rgb_decoded(&pixels_256, false);
        let pal = extract_palette_from_decoded(&img256, false).expect("256 opaque colors must succeed");
        assert_eq!(pal[0], [0, 10, 20]);
        assert_eq!(pal[255], [255, 10, 20]);

        // With index0 transparent toggled on, 256 opaque colors exceeds max 255!
        let err_t0 = extract_palette_from_decoded(&img256, true).unwrap_err();
        match err_t0 {
            AmeError::TooManyColors {
                unique_colors,
                max_colors,
            } => {
                assert_eq!(unique_colors, 256);
                assert_eq!(max_colors, 255);
            }
            other => panic!("expected TooManyColors, got {other:?}"),
        }

        // 257 unique opaque colors fails even without transparency
        let mut pixels_257 = pixels_256.clone();
        pixels_257.push([0, 11, 20, 255]);
        let img257 = make_rgb_decoded(&pixels_257, false);
        let err257 = extract_palette_from_decoded(&img257, false).unwrap_err();
        match err257 {
            AmeError::TooManyColors {
                unique_colors,
                max_colors,
            } => {
                assert_eq!(unique_colors, 257);
                assert_eq!(max_colors, 256);
            }
            other => panic!("expected TooManyColors, got {other:?}"),
        }

        // 255 opaque + transparent pixels succeeds with slot 0 reserved
        let mut pixels_alpha = Vec::new();
        pixels_alpha.push([99, 88, 77, 0]); // transparent pixel -> slot 0
        for i in 0..255u32 {
            pixels_alpha.push([i as u8, 5, 6, 255]);
        }
        let img_alpha = make_rgb_decoded(&pixels_alpha, true);
        let pal_alpha = extract_palette_from_decoded(&img_alpha, false).expect("255 opaque + alpha ok");
        assert_eq!(pal_alpha[0], [0, 0, 0]);
        assert_eq!(pal_alpha[1], [0, 5, 6]);
        assert_eq!(pal_alpha[255], [254, 5, 6]);
    }

    #[test]
    fn extract_palette_preserves_indexed_order() {
        let mut pal = [[0u8; 3]; 256];
        pal[0] = [255, 0, 255];
        pal[16] = [255, 0, 0];
        pal[42] = [10, 20, 30];

        let decoded = DecodedImage {
            info: ImageInfo {
                format: "PCX".to_string(),
                width: 2,
                height: 1,
                is_indexed: true,
                has_alpha: false,
                has_embedded_palette: true,
                unique_colors: Some(2),
                bpp: 8,
                is_svg: false,
                svg_text: None,
            },
            rgba: vec![10, 20, 30, 255, 255, 0, 0, 255],
            indexed: Some(vec![42, 16]),
            palette: Some(pal),
        };

        let extracted = extract_palette_from_decoded(&decoded, true).expect("indexed extract");
        assert_eq!(extracted, pal);
    }

    fn make_solid_pal6(r6: u8, g6: u8, b6: u8) -> Vec<u8> {
        let mut out = vec![0u8; 768];
        for chunk in out.chunks_exact_mut(3) {
            chunk[0] = r6 & 0x3F;
            chunk[1] = g6 & 0x3F;
            chunk[2] = b6 & 0x3F;
        }
        out
    }

    /// Build a minimal valid unencrypted TS/RA2 MIX archive with an embedded LMD table.
    fn build_unencrypted_ts_mix(files: &[(&str, &[u8])]) -> Vec<u8> {
        use crate::mix::hash::{compute_id_ts, LMD_ID_TS};
        use crate::mix::lmd::build_lmd;

        let names: Vec<String> = files.iter().map(|(n, _)| (*n).to_string()).collect();
        let lmd_blob = build_lmd(MixGame::Ra2, &names);

        let mut items: Vec<(u32, Vec<u8>)> = files
            .iter()
            .map(|(n, data)| (compute_id_ts(n), data.to_vec()))
            .collect();
        items.push((LMD_ID_TS, lmd_blob));
        // Canonical Westwood MIX index sorting is signed 32-bit ascending on ID
        items.sort_by_key(|(id, _)| *id as i32);

        let mut body = Vec::new();
        let mut index = Vec::with_capacity(items.len() * 12);
        for (id, data) in &items {
            let offset = body.len() as u32;
            let size = data.len() as u32;
            index.extend_from_slice(&id.to_le_bytes());
            index.extend_from_slice(&offset.to_le_bytes());
            index.extend_from_slice(&size.to_le_bytes());
            body.extend_from_slice(data);
        }

        let mut out = Vec::with_capacity(10 + index.len() + body.len());
        out.extend_from_slice(&0u32.to_le_bytes()); // TS flags header: 0 = unencrypted, no checksum
        out.extend_from_slice(&(items.len() as u16).to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&index);
        out.extend_from_slice(&body);
        out
    }

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        let uniq = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        dir.push(format!(
            "ame_pal_test_{}_{}_{}",
            std::process::id(),
            tag,
            uniq
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn discover_sibling_mix_without_profile_and_two_level_nested() {
        let dir = make_temp_test_dir("sibling_nested");
        let open_mix_path = dir.join("unitpack.mix");
        let open_bytes = build_unencrypted_ts_mix(&[("local.pal", &make_solid_pal6(10, 20, 30))]);
        std::fs::write(&open_mix_path, &open_bytes).unwrap();

        // 2-level nested MIX inside a sibling MIX: outer.mix > mid.mix > inner.mix > deep.pal
        let inner_bytes = build_unencrypted_ts_mix(&[("deep.pal", &make_solid_pal6(63, 0, 0))]);
        let mid_bytes = build_unencrypted_ts_mix(&[("inner.mix", &inner_bytes)]);
        let outer_bytes = build_unencrypted_ts_mix(&[
            ("top.pal", &make_solid_pal6(0, 63, 0)),
            ("mid.mix", &mid_bytes),
        ]);
        std::fs::write(dir.join("ra2md.mix"), &outer_bytes).unwrap();

        // Also test .yro sibling extension and partner / extra profile dedup
        let yro_bytes = build_unencrypted_ts_mix(&[("overlay.pal", &make_solid_pal6(0, 0, 63))]);
        std::fs::write(dir.join("patch01.yro"), &yro_bytes).unwrap();

        let loc = Location::Mix {
            root_path: open_mix_path.to_string_lossy().into_owned(),
            nested_chain: Vec::new(),
        };
        let found = discover_palettes_extended(&loc, None, None, &[], &[], false);

        let local = found.iter().find(|p| p.name == "local.pal").expect("local.pal");
        assert_eq!(local.origin_kind, "currentMix");
        assert_eq!(local.origin_label, "this MIX");

        let top = found.iter().find(|p| p.name == "top.pal").expect("top.pal");
        assert_eq!(top.origin_kind, "siblingMix");
        assert_eq!(top.origin_label, "ra2md.mix");

        let deep = found.iter().find(|p| p.name == "deep.pal").expect("deep.pal");
        assert_eq!(deep.origin_kind, "siblingMix");
        assert_eq!(deep.origin_label, "ra2md.mix > mid.mix > inner.mix");
        match &deep.target {
            MediaTarget::MixEntry { nested_chain, .. } => {
                assert_eq!(nested_chain.len(), 2);
                assert_eq!(nested_chain[0].name, "mid.mix");
                assert_eq!(nested_chain[1].name, "inner.mix");
            }
            other => panic!("expected MixEntry, got {other:?}"),
        }

        assert!(
            found
                .iter()
                .any(|p| p.name == "overlay.pal" && p.origin_kind == "siblingMix"),
            "must discover .yro sibling archives without a game profile"
        );
        // Same directory passed again as profile_dir must not duplicate entries
        let dup_check = discover_palettes_extended(
            &loc,
            Some(&dir),
            Some(&Location::Dir {
                path: dir.to_string_lossy().into_owned(),
            }),
            &[("Dup".to_string(), dir.clone())],
            &[],
            false,
        );
        assert_eq!(dup_check.len(), found.len());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discover_past_old_24_mix_cap_with_priority_sorting() {
        let dir = make_temp_test_dir("thirty_mixes");
        for i in 0..28u8 {
            let pname = format!("p{i:02}.pal");
            let mbytes = build_unencrypted_ts_mix(&[(&pname, &make_solid_pal6(i, 10, 20))]);
            std::fs::write(dir.join(format!("a{i:02}.mix")), &mbytes).unwrap();
        }
        let core_bytes = build_unencrypted_ts_mix(&[("unittem.pal", &make_solid_pal6(63, 32, 0))]);
        std::fs::write(dir.join("ra2md.mix"), &core_bytes).unwrap();
        let z_bytes = build_unencrypted_ts_mix(&[("z_last.pal", &make_solid_pal6(12, 34, 56))]);
        std::fs::write(dir.join("z_core.mix"), &z_bytes).unwrap();

        let loc = Location::Dir {
            path: dir.to_string_lossy().into_owned(),
        };
        let found = discover_palettes_extended(&loc, None, None, &[], &[], false);

        let sibling_count = found.iter().filter(|p| p.origin_kind == "siblingMix").count();
        let builtin_count = found.iter().filter(|p| p.origin_kind == "builtin").count();
        assert_eq!(sibling_count, 30, "must discover all 30 sibling MIX palettes");
        assert_eq!(
            builtin_count,
            crate::media::builtin_palettes::BUILTIN_PALETTE_COUNT
        );
        let first_builtin = found
            .iter()
            .position(|p| p.origin_kind == "builtin")
            .expect("builtin palettes appended");
        let last_sibling = found
            .iter()
            .rposition(|p| p.origin_kind == "siblingMix")
            .expect("siblingMix palettes present");
        assert!(
            last_sibling < first_builtin,
            "embedded builtin palettes must always appear after contextual palettes"
        );
        let pos_core = found.iter().position(|p| p.name == "unittem.pal").expect("unittem.pal");
        let pos_a00 = found.iter().position(|p| p.name == "p00.pal").expect("p00.pal");
        assert!(pos_core < pos_a00, "core ra2md.mix must be prioritized ahead of a00.mix");
        assert!(
            found.iter().any(|p| p.name == "z_last.pal" && p.origin_label == "z_core.mix"),
            "must discover z_core.mix beyond old 24-file cap"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discover_dedups_favorited_builtin_palette() {
        let dir = make_temp_test_dir("builtin_fav_dedup");
        let fav = FavoritePaletteEntry {
            id: "fav-builtin-isotem".to_string(),
            alias: "TS Temperate Iso".to_string(),
            target: MediaTarget::BuiltinPalette {
                id: "ts/isotem.pal".to_string(),
            },
            profile_id: None,
            game_tag: Some("TS".to_string()),
        };
        let loc = Location::Dir {
            path: dir.to_string_lossy().into_owned(),
        };
        let found = discover_palettes_extended(&loc, None, None, &[], &[fav], false);
        assert_eq!(
            found.len(),
            crate::media::builtin_palettes::BUILTIN_PALETTE_COUNT
        );
        assert_eq!(found[0].origin_kind, "favorite");
        assert_eq!(found[0].name, "TS Temperate Iso");
        assert_eq!(
            found
                .iter()
                .filter(|p| matches!(&p.target, MediaTarget::BuiltinPalette { id } if id == "ts/isotem.pal"))
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mix_palette_cache_hits_and_invalidates_on_change_or_refresh() {
        let dir = make_temp_test_dir("cache_inval");
        let mix_path = dir.join("cache_target.mix");
        let v1 = build_unencrypted_ts_mix(&[("v1.pal", &make_solid_pal6(5, 5, 5))]);
        std::fs::write(&mix_path, &v1).unwrap();

        let loc = Location::Dir {
            path: dir.to_string_lossy().into_owned(),
        };
        let r1 = discover_palettes_extended(&loc, None, None, &[], &[], false);
        assert!(r1.iter().any(|p| p.name == "v1.pal"));

        let canon = canonical_path_key(&mix_path);
        let has_entry = mix_palette_cache()
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.0 == canon);
        assert!(has_entry, "scan must populate MIX_PALETTE_CACHE");

        // Second call uses cache cleanly
        let r2 = discover_palettes_extended(&loc, None, None, &[], &[], false);
        assert_eq!(r2.len(), r1.len());

        // Overwrite with different file size (2 palettes) -> cache key misses & invalidates old revision
        let v2 = build_unencrypted_ts_mix(&[
            ("v1.pal", &make_solid_pal6(5, 5, 5)),
            ("v2_added.pal", &make_solid_pal6(40, 20, 10)),
        ]);
        std::fs::write(&mix_path, &v2).unwrap();
        let r3 = discover_palettes_extended(&loc, None, None, &[], &[], false);
        assert!(r3.iter().any(|p| p.name == "v2_added.pal"));
        let rev_count = mix_palette_cache()
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.0 == canon)
            .count();
        assert_eq!(rev_count, 1, "stale revisions for modified path must be evicted");

        // Same-size content edit picked up cleanly when force_refresh = true
        let v2_same = build_unencrypted_ts_mix(&[
            ("v1.pal", &make_solid_pal6(63, 0, 0)),
            ("v2_added.pal", &make_solid_pal6(40, 20, 10)),
        ]);
        std::fs::write(&mix_path, &v2_same).unwrap();
        let r4 = discover_palettes_extended(&loc, None, None, &[], &[], true);
        let p_v1 = r4.iter().find(|p| p.name == "v1.pal").expect("v1.pal");
        assert_eq!(p_v1.preview_strip[0], [255, 0, 0]);

        clear_palette_discovery_cache();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn palette_source_from_disk_file_supports_westwood_and_jasc_and_rejects_bad() {
        let dir = make_temp_test_dir("ext_pal");

        let ww_path = dir.join("custom_ww.pal");
        std::fs::write(&ww_path, make_solid_pal6(63, 32, 0)).unwrap();
        let ww_src = palette_source_from_disk_file(&ww_path).expect("load westwood .pal");
        assert_eq!(ww_src.name, "custom_ww.pal");
        assert_eq!(ww_src.origin_kind, "external");
        assert_eq!(ww_src.origin_label, "External .pal");
        assert_eq!(ww_src.preview_strip.len(), 32);
        assert_eq!(ww_src.preview_strip[0], [255, 130, 0]);

        let mut rgb = [[0u8; 3]; 256];
        rgb[0] = [12, 34, 56];
        rgb[255] = [200, 150, 100];
        let jasc_path = dir.join("custom_jasc.pal");
        std::fs::write(&jasc_path, encode_jasc_pal(&rgb)).unwrap();
        let jasc_src = palette_source_from_disk_file(&jasc_path).expect("load JASC .pal");
        assert_eq!(jasc_src.origin_kind, "external");
        assert_eq!(jasc_src.preview_strip[0], [12, 34, 56]);
        assert_eq!(jasc_src.preview_strip[31], [200, 150, 100]);

        let bad_path = dir.join("bad.pal");
        std::fs::write(&bad_path, b"not a palette").unwrap();
        assert!(palette_source_from_disk_file(&bad_path).is_err());

        let huge_path = dir.join("huge.pal");
        std::fs::write(&huge_path, vec![0u8; (MAX_PALETTE_BYTES as usize) + 1]).unwrap();
        assert!(palette_source_from_disk_file(&huge_path).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discover_profile_scans_mix_subfolder() {
        let dir = make_temp_test_dir("profile_mix_sub");
        let work_dir = dir.join("work");
        let prof_dir = dir.join("Tiberian Sun");
        let mix_sub = prof_dir.join("MIX");
        std::fs::create_dir_all(&work_dir).unwrap();
        std::fs::create_dir_all(&mix_sub).unwrap();

        let mix_bytes = build_unencrypted_ts_mix(&[("isotem.pal", &make_solid_pal6(49, 39, 26))]);
        std::fs::write(mix_sub.join("temperat.mix"), &mix_bytes).unwrap();

        let loc = Location::Dir {
            path: work_dir.to_string_lossy().into_owned(),
        };
        let found = discover_palettes_extended(
            &loc,
            None,
            None,
            &[("Tiberian Sun".to_string(), prof_dir.clone())],
            &[],
            false,
        );
        let hit = found
            .iter()
            .find(|p| p.origin_kind == "profile" && p.name == "isotem.pal")
            .expect("must discover isotem.pal inside profile MIX subfolder");
        assert_eq!(hit.origin_label, "Tiberian Sun · temperat.mix");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
