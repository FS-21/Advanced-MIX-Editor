use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::commands::stamp_path_and_parent;
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::audio::{estimate_bag_entry_duration_ms, wrap_bag_entry_as_wav};
use crate::mix::hash::compute_id;
use crate::mix::reader::resolve_nested_chain;
use crate::mix::writer::{
    available_disk_space, insert_into_mix, make_sibling_temp_path, InsertSource, TempFileGuard,
};
use crate::mix::{
    BagEntryInfo, BagMeta, ConflictItem, ConflictPolicy, ItemResolution, ListEntry, Location,
    NestedMixStep, TransferResult,
};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

pub const IDX_MAGIC: &[u8; 4] = b"GABA";
pub const IDX_VERSION: u32 = 2;
pub const IDX_HEADER_SIZE: usize = 12;
pub const IDX_ENTRY_SIZE: usize = 36;
pub const BAG_MAX_STEM_LEN: usize = 15;

pub const BAG_FLAG_STEREO: u32 = 1 << 0;
#[allow(dead_code)]
pub const BAG_FLAG_PCM16: u32 = 1 << 1;
#[allow(dead_code)]
pub const BAG_FLAG_BASE: u32 = 1 << 2;
pub const BAG_FLAG_IMA_ADPCM: u32 = 1 << 3;

const STREAM_BUF_SIZE: usize = 512 * 1024;
const MAX_IDX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_BAG_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
const SWAP_RETRY_COUNT: usize = 3;
const SWAP_RETRY_DELAY_MS: u64 = 100;

/// Prepared sound payload ready for insertion into a `.bag`/`.idx` audio bank.
#[derive(Debug, Clone)]
pub struct BagInsertItem {
    pub stem_name: String,
    pub raw_data: Vec<u8>,
    pub sample_rate: u32,
    pub flags: u32,
    pub chunk_size: u32,
}

#[derive(Debug, Clone)]
struct IdxEntry {
    fname: String,
    offset: u32,
    size: u32,
    sample_rate: u32,
    flags: u32,
    chunk_size: u32,
}

enum BagPayloadSource {
    ExistingSlice { offset: u64, size: u32 },
    Memory(Vec<u8>),
}

impl BagPayloadSource {
    fn len_u32(&self) -> AmeResult<u32> {
        match self {
            BagPayloadSource::ExistingSlice { size, .. } => Ok(*size),
            BagPayloadSource::Memory(bytes) => u32::try_from(bytes.len()).map_err(|_| {
                AmeError::MixLimitExceeded(
                    "Audio entry payload exceeds 4 GiB BAG format limit.".to_string(),
                )
            }),
        }
    }
}

struct PlannedBagEntry {
    fname: String,
    sample_rate: u32,
    flags: u32,
    chunk_size: u32,
    payload: BagPayloadSource,
}

enum BagExistingReader {
    Disk(File),
    Mix { file: File, base_offset: u64 },
}

impl BagExistingReader {
    fn open(parent: &Location, bag_name: &str) -> AmeResult<Self> {
        match parent {
            Location::Dir { path } => {
                let resolved = resolve_disk_child(Path::new(path), bag_name)?;
                let file = File::open(&resolved)?;
                Ok(BagExistingReader::Disk(file))
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                let clean = canonical_clean_path(Path::new(root_path));
                let (_, abs_offset, _) = find_mix_entry_by_name(&clean, nested_chain, bag_name)?
                    .ok_or_else(|| {
                        AmeError::NotFound(format!(
                            "Audio bank '{}' not found in MIX archive.",
                            bag_name
                        ))
                    })?;
                let file = File::open(&clean)?;
                Ok(BagExistingReader::Mix {
                    file,
                    base_offset: abs_offset,
                })
            }
            Location::Bag { .. } => Err(AmeError::InvalidPath(
                "Nested audio banks inside a BAG are not supported.".to_string(),
            )),
        }
    }

    fn copy_slice_to(
        &mut self,
        offset: u64,
        size: u64,
        dst: &mut BufWriter<File>,
        buf: &mut [u8],
    ) -> AmeResult<()> {
        let (file, abs_pos) = match self {
            BagExistingReader::Disk(f) => (f, offset),
            BagExistingReader::Mix { file, base_offset } => (file, *base_offset + offset),
        };
        file.seek(SeekFrom::Start(abs_pos))?;
        let mut remaining = size;
        while remaining > 0 {
            let chunk = (remaining as usize).min(buf.len());
            file.read_exact(&mut buf[..chunk])?;
            dst.write_all(&buf[..chunk])?;
            remaining -= chunk as u64;
        }
        Ok(())
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const REPLACEFILE_WRITE_THROUGH: u32 = 0x0000_0001;
    const REPLACEFILE_IGNORE_MERGE_ERRORS: u32 = 0x0000_0002;

    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_WRITE_PROTECT: i32 = 19;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    const ERROR_UNABLE_TO_REMOVE_REPLACED: i32 = 1175;
    const ERROR_UNABLE_TO_MOVE_REPLACEMENT: i32 = 1176;
    const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: i32 = 1177;

    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            lpReplacedFileName: *const u16,
            lpReplacementFileName: *const u16,
            lpBackupFileName: *const u16,
            dwReplaceFlags: u32,
            lpExclude: *mut std::ffi::c_void,
            lpReserved: *mut std::ffi::c_void,
        ) -> i32;
    }

    fn to_wide_nul(path: &Path) -> Vec<u16> {
        let os: &OsStr = path.as_os_str();
        os.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn replace_file(target: &Path, replacement: &Path, backup: &Path) -> std::io::Result<()> {
        let w_target = to_wide_nul(target);
        let w_repl = to_wide_nul(replacement);
        let w_bak = to_wide_nul(backup);
        let ok = unsafe {
            ReplaceFileW(
                w_target.as_ptr(),
                w_repl.as_ptr(),
                w_bak.as_ptr(),
                REPLACEFILE_WRITE_THROUGH | REPLACEFILE_IGNORE_MERGE_ERRORS,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    pub fn is_lock_or_permission_error(err: &std::io::Error) -> bool {
        if matches!(err.kind(), std::io::ErrorKind::PermissionDenied) {
            return true;
        }
        matches!(
            err.raw_os_error(),
            Some(
                ERROR_ACCESS_DENIED
                    | ERROR_WRITE_PROTECT
                    | ERROR_SHARING_VIOLATION
                    | ERROR_LOCK_VIOLATION
                    | ERROR_UNABLE_TO_REMOVE_REPLACED
                    | ERROR_UNABLE_TO_MOVE_REPLACEMENT
                    | ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
            )
        )
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;

    pub fn replace_file(target: &Path, replacement: &Path, backup: &Path) -> std::io::Result<()> {
        if target.exists() {
            std::fs::rename(target, backup)?;
            if let Err(e) = std::fs::rename(replacement, target) {
                let _ = std::fs::rename(backup, target);
                return Err(e);
            }
            Ok(())
        } else {
            std::fs::rename(replacement, target)
        }
    }

    pub fn is_lock_or_permission_error(err: &std::io::Error) -> bool {
        matches!(err.kind(), std::io::ErrorKind::PermissionDenied)
    }
}

fn replace_with_retry_keeping_backup(
    target: &Path,
    replacement: &Path,
    backup: &Path,
) -> std::io::Result<()> {
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..SWAP_RETRY_COUNT {
        match platform::replace_file(target, replacement, backup) {
            Ok(()) => return Ok(()),
            Err(err) => {
                let retryable = platform::is_lock_or_permission_error(&err);
                last_err = Some(err);
                if retryable && attempt + 1 < SWAP_RETRY_COUNT {
                    std::thread::sleep(Duration::from_millis(SWAP_RETRY_DELAY_MS));
                    continue;
                }
                break;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "Unknown file replace error")
    }))
}

fn strip_wav_ext(name: &str) -> &str {
    let trimmed = name.trim();
    if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".wav") {
        &trimmed[..trimmed.len() - 4]
    } else {
        trimmed
    }
}

fn strip_known_audio_ext(name: &str) -> &str {
    let trimmed = name.trim();
    if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        if !stem.is_empty()
            && matches!(
                ext.to_ascii_lowercase().as_str(),
                "wav" | "aud" | "voc" | "mp3" | "ogg" | "flac"
            )
        {
            return stem.trim();
        }
    }
    trimmed
}

fn strip_bag_or_idx_ext(name: &str) -> &str {
    let trimmed = name.trim();
    if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        if !stem.is_empty() && matches!(ext.to_ascii_lowercase().as_str(), "bag" | "idx") {
            return stem.trim();
        }
    }
    trimmed
}

/// Strictly normalizes and validates a `.idx` sound stem:
/// strips any trailing audio extension (`.wav`, `.aud`, `.voc`, `.mp3`, `.ogg`, `.flac`),
/// trims whitespace, verifies safe printable ASCII characters, and enforces `1..=15` bytes.
pub fn normalize_bag_stem(raw_name: &str) -> AmeResult<String> {
    let stem = strip_known_audio_ext(raw_name);
    if stem.is_empty() {
        return Err(AmeError::InvalidName(
            "Audio bank sound name cannot be empty.".to_string(),
        ));
    }
    if stem == "." || stem == ".." {
        return Err(AmeError::InvalidName(format!(
            "Invalid audio bank sound name '{}'.",
            stem
        )));
    }
    for ch in stem.chars() {
        if !ch.is_ascii()
            || (ch as u32) < 0x20
            || ch == '\x7f'
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            return Err(AmeError::InvalidName(format!(
                "Audio bank sound name '{}' must contain only safe ASCII characters.",
                stem
            )));
        }
    }
    if stem.len() > BAG_MAX_STEM_LEN {
        return Err(AmeError::InvalidName(format!(
            "Audio bank sound name '{}' exceeds the {}-character ASCII limit ({} characters).",
            stem,
            BAG_MAX_STEM_LEN,
            stem.len()
        )));
    }
    Ok(stem.to_string())
}

/// Sanitizes an arbitrary external filename into a valid `1..=15`-byte ASCII BAG stem
/// (used when importing long or Unicode filenames from disk or MIX into a `.bag`).
pub fn sanitize_bag_stem(raw_name: &str) -> AmeResult<String> {
    if let Ok(valid) = normalize_bag_stem(raw_name) {
        return Ok(valid);
    }
    let base = strip_known_audio_ext(raw_name);
    let mut out = String::with_capacity(base.len().min(BAG_MAX_STEM_LEN));
    for ch in base.chars() {
        if out.len() >= BAG_MAX_STEM_LEN {
            break;
        }
        if ch.is_ascii()
            && (ch as u32) >= 0x20
            && ch != '\x7f'
            && !matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            out.push(ch);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let cleaned = out.trim().trim_matches('.').to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err(AmeError::InvalidName(format!(
            "Cannot derive a valid ASCII sound name from '{}'.",
            raw_name
        )));
    }
    normalize_bag_stem(&cleaned)
}

fn suggest_bag_suffix_stem(taken_lower: &HashSet<String>, base_stem: &str) -> String {
    for n in 2u32..=99_999 {
        let suffix = format!("_{n}");
        let max_prefix = BAG_MAX_STEM_LEN.saturating_sub(suffix.len());
        let prefix = &base_stem[..base_stem.len().min(max_prefix)];
        let candidate = format!("{prefix}{suffix}");
        if !taken_lower.contains(&candidate.to_ascii_lowercase()) {
            return candidate;
        }
    }
    "sound_copy".to_string()
}

fn parse_idx_bytes(bytes: &[u8]) -> AmeResult<Vec<IdxEntry>> {
    if bytes.len() < IDX_HEADER_SIZE {
        return Err(AmeError::MixFormat(format!(
            "IDX file is too small ({} bytes; minimum header is {} bytes).",
            bytes.len(),
            IDX_HEADER_SIZE
        )));
    }
    if &bytes[0..4] != IDX_MAGIC {
        return Err(AmeError::MixFormat(
            "Invalid IDX header magic (expected 'GABA').".to_string(),
        ));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != IDX_VERSION {
        return Err(AmeError::MixFormat(format!(
            "Unsupported IDX version {} (expected {}).",
            version, IDX_VERSION
        )));
    }
    let count = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as u64;
    let needed = (IDX_HEADER_SIZE as u64)
        .checked_add(count.checked_mul(IDX_ENTRY_SIZE as u64).ok_or_else(|| {
            AmeError::MixFormat("IDX entry table size overflowed.".to_string())
        })?)
        .ok_or_else(|| AmeError::MixFormat("IDX entry table size overflowed.".to_string()))?;

    if (bytes.len() as u64) < needed {
        return Err(AmeError::MixFormat(format!(
            "IDX file is truncated ({} bytes available, need {} bytes for {} entries).",
            bytes.len(),
            needed,
            count
        )));
    }

    let mut entries = Vec::with_capacity(count as usize);
    for i in 0..(count as usize) {
        let base = IDX_HEADER_SIZE + i * IDX_ENTRY_SIZE;
        let name_raw = &bytes[base..base + 16];
        let nul_pos = name_raw.iter().position(|&b| b == 0).unwrap_or(16);
        let fname = String::from_utf8_lossy(&name_raw[..nul_pos])
            .trim()
            .to_string();
        let offset = u32::from_le_bytes([
            bytes[base + 16],
            bytes[base + 17],
            bytes[base + 18],
            bytes[base + 19],
        ]);
        let size = u32::from_le_bytes([
            bytes[base + 20],
            bytes[base + 21],
            bytes[base + 22],
            bytes[base + 23],
        ]);
        let sample_rate = u32::from_le_bytes([
            bytes[base + 24],
            bytes[base + 25],
            bytes[base + 26],
            bytes[base + 27],
        ]);
        let flags = u32::from_le_bytes([
            bytes[base + 28],
            bytes[base + 29],
            bytes[base + 30],
            bytes[base + 31],
        ]);
        let chunk_size = u32::from_le_bytes([
            bytes[base + 32],
            bytes[base + 33],
            bytes[base + 34],
            bytes[base + 35],
        ]);

        entries.push(IdxEntry {
            fname,
            offset,
            size,
            sample_rate,
            flags,
            chunk_size,
        });
    }

    Ok(entries)
}

fn serialize_idx_entries(entries: &[IdxEntry]) -> AmeResult<Vec<u8>> {
    let count = u32::try_from(entries.len()).map_err(|_| {
        AmeError::MixLimitExceeded("IDX entry count exceeds u32::MAX.".to_string())
    })?;
    let mut out = Vec::with_capacity(IDX_HEADER_SIZE + entries.len() * IDX_ENTRY_SIZE);
    out.extend_from_slice(IDX_MAGIC);
    out.extend_from_slice(&IDX_VERSION.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());

    for entry in entries {
        let mut name_buf = [0u8; 16];
        let raw_bytes = entry.fname.as_bytes();
        let copy_len = raw_bytes.len().min(BAG_MAX_STEM_LEN);
        name_buf[..copy_len].copy_from_slice(&raw_bytes[..copy_len]);
        out.extend_from_slice(&name_buf);
        out.extend_from_slice(&entry.offset.to_le_bytes());
        out.extend_from_slice(&entry.size.to_le_bytes());
        out.extend_from_slice(&entry.sample_rate.to_le_bytes());
        out.extend_from_slice(&entry.flags.to_le_bytes());
        out.extend_from_slice(&entry.chunk_size.to_le_bytes());
    }

    Ok(out)
}

fn find_mix_entry_by_name(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    target_name: &str,
) -> AmeResult<Option<(String, u64, u64)>> {
    let mut file = File::open(root_path)?;
    let root_size = file.metadata()?.len();
    let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
    let target = chain.last().expect("chain non-empty");

    // Fast path: hash lookup via detected game family
    let target_id = compute_id(target.game, target_name);
    if let Some(entry) = target.find_entry(target_id) {
        let (resolved, known) = target.resolve_name(entry.id, None);
        let name = if known {
            resolved
        } else {
            target_name.to_string()
        };
        return Ok(Some((name, target.entry_abs_offset(entry), entry.size as u64)));
    }

    // Fallback: case-insensitive scan of resolved names
    for entry in &target.entries {
        let (resolved, known) = target.resolve_name(entry.id, None);
        if known && resolved.eq_ignore_ascii_case(target_name) {
            return Ok(Some((
                resolved,
                target.entry_abs_offset(entry),
                entry.size as u64,
            )));
        }
    }

    Ok(None)
}

fn resolve_disk_child(dir: &Path, wanted_name: &str) -> AmeResult<PathBuf> {
    let clean_dir = canonical_clean_path(dir);
    let direct = clean_dir.join(wanted_name);
    if direct.exists() {
        return Ok(direct);
    }
    if let Ok(rd) = fs::read_dir(&clean_dir) {
        for item in rd.flatten() {
            let fname = item.file_name().to_string_lossy().to_string();
            if fname.eq_ignore_ascii_case(wanted_name) {
                return Ok(item.path());
            }
        }
    }
    Ok(direct)
}

/// Resolves the companion `(bag_name, idx_name, both_exist)` pair for either a `.bag` or `.idx`
/// filename inside a `Location::Dir` or `Location::Mix`.
pub fn resolve_bag_pair(parent: &Location, clicked_name: &str) -> AmeResult<(String, String, bool)> {
    let trimmed = clicked_name.trim();
    if trimmed.is_empty() {
        return Err(AmeError::InvalidName(
            "Audio bank file name cannot be empty.".to_string(),
        ));
    }

    let stem = strip_bag_or_idx_ext(trimmed);
    let lower_clicked = trimmed.to_ascii_lowercase();
    let default_bag = if lower_clicked.ends_with(".bag") {
        trimmed.to_string()
    } else {
        format!("{stem}.bag")
    };
    let default_idx = if lower_clicked.ends_with(".idx") {
        trimmed.to_string()
    } else {
        format!("{stem}.idx")
    };

    let want_bag_lower = format!("{stem}.bag").to_ascii_lowercase();
    let want_idx_lower = format!("{stem}.idx").to_ascii_lowercase();

    match parent {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let mut found_bag: Option<String> = None;
            let mut found_idx: Option<String> = None;
            for entry in fs::read_dir(dir)?.flatten() {
                let fname = entry.file_name().to_string_lossy().to_string();
                let lower = fname.to_ascii_lowercase();
                if lower == want_bag_lower && entry.path().is_file() {
                    found_bag = Some(fname);
                } else if lower == want_idx_lower && entry.path().is_file() {
                    found_idx = Some(fname);
                }
            }
            let paired = found_bag.is_some() && found_idx.is_some();
            Ok((
                found_bag.unwrap_or(default_bag),
                found_idx.unwrap_or(default_idx),
                paired,
            ))
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean = canonical_clean_path(Path::new(root_path));
            let found_bag = find_mix_entry_by_name(&clean, nested_chain, &default_bag)?
                .map(|(n, _, _)| n);
            let found_idx = find_mix_entry_by_name(&clean, nested_chain, &default_idx)?
                .map(|(n, _, _)| n);
            let paired = found_bag.is_some() && found_idx.is_some();
            Ok((
                found_bag.unwrap_or(default_bag),
                found_idx.unwrap_or(default_idx),
                paired,
            ))
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Nested audio banks inside a BAG are not supported.".to_string(),
        )),
    }
}

fn read_idx_and_bag_sizes(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
) -> AmeResult<(Option<Vec<u8>>, Option<u64>)> {
    match parent {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let idx_path = resolve_disk_child(dir, idx_name)?;
            let bag_path = resolve_disk_child(dir, bag_name)?;

            let idx_bytes = if idx_path.is_file() {
                let meta = fs::metadata(&idx_path)?;
                if meta.len() > MAX_IDX_BYTES {
                    return Err(AmeError::MixFormat(format!(
                        "IDX file '{}' exceeds maximum supported size ({} bytes).",
                        idx_name, MAX_IDX_BYTES
                    )));
                }
                Some(fs::read(&idx_path)?)
            } else {
                None
            };

            let bag_size = if bag_path.is_file() {
                Some(fs::metadata(&bag_path)?.len())
            } else {
                None
            };

            Ok((idx_bytes, bag_size))
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean = canonical_clean_path(Path::new(root_path));
            let idx_found = find_mix_entry_by_name(&clean, nested_chain, idx_name)?;
            let bag_found = find_mix_entry_by_name(&clean, nested_chain, bag_name)?;

            let idx_bytes = if let Some((_, abs_offset, size)) = idx_found {
                if size > MAX_IDX_BYTES {
                    return Err(AmeError::MixFormat(format!(
                        "IDX entry '{}' exceeds maximum supported size ({} bytes).",
                        idx_name, MAX_IDX_BYTES
                    )));
                }
                let mut file = File::open(&clean)?;
                file.seek(SeekFrom::Start(abs_offset))?;
                let mut buf = vec![0u8; size as usize];
                file.read_exact(&mut buf)?;
                Some(buf)
            } else {
                None
            };

            let bag_size = bag_found.map(|(_, _, sz)| sz);
            Ok((idx_bytes, bag_size))
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Nested audio banks inside a BAG are not supported.".to_string(),
        )),
    }
}

fn read_bag_slice(
    parent: &Location,
    bag_name: &str,
    offset: u64,
    size: u64,
) -> AmeResult<Vec<u8>> {
    if size > MAX_BAG_ENTRY_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Audio bank entry size ({size} bytes) exceeds maximum limit ({MAX_BAG_ENTRY_BYTES} bytes)."
        )));
    }
    let end = offset.checked_add(size).ok_or_else(|| {
        AmeError::MixFormat("Audio bank entry offset+size overflowed.".to_string())
    })?;

    match parent {
        Location::Dir { path } => {
            let bag_path = resolve_disk_child(Path::new(path), bag_name)?;
            if !bag_path.is_file() {
                return Err(AmeError::NotFound(format!(
                    "Missing companion audio bank file '{}'.",
                    bag_name
                )));
            }
            let mut file = File::open(&bag_path)?;
            let file_len = file.metadata()?.len();
            if end > file_len {
                return Err(AmeError::MixFormat(format!(
                    "Audio bank entry slice [{}..{}) exceeds '{}' size ({} bytes).",
                    offset, end, bag_name, file_len
                )));
            }
            file.seek(SeekFrom::Start(offset))?;
            let mut buf = vec![0u8; size as usize];
            if size > 0 {
                file.read_exact(&mut buf)?;
            }
            Ok(buf)
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean = canonical_clean_path(Path::new(root_path));
            let (_, bag_abs_offset, bag_size) =
                find_mix_entry_by_name(&clean, nested_chain, bag_name)?.ok_or_else(|| {
                    AmeError::NotFound(format!(
                        "Missing companion audio bank '{}' inside MIX archive.",
                        bag_name
                    ))
                })?;
            if end > bag_size {
                return Err(AmeError::MixFormat(format!(
                    "Audio bank entry slice [{}..{}) exceeds '{}' size ({} bytes).",
                    offset, end, bag_name, bag_size
                )));
            }
            let mut file = File::open(&clean)?;
            file.seek(SeekFrom::Start(bag_abs_offset + offset))?;
            let mut buf = vec![0u8; size as usize];
            if size > 0 {
                file.read_exact(&mut buf)?;
            }
            Ok(buf)
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Nested audio banks inside a BAG are not supported.".to_string(),
        )),
    }
}

fn compute_used_bytes_union(entries: &[IdxEntry], bag_size: u64) -> u64 {
    let mut intervals: Vec<(u64, u64)> = Vec::with_capacity(entries.len());
    for e in entries {
        if e.size == 0 {
            continue;
        }
        let start = e.offset as u64;
        if start >= bag_size {
            continue;
        }
        let end = start.saturating_add(e.size as u64).min(bag_size);
        if end > start {
            intervals.push((start, end));
        }
    }
    if intervals.is_empty() {
        return 0;
    }
    intervals.sort_unstable_by_key(|&(s, e)| (s, e));
    let mut total: u64 = 0;
    let mut cur_start = intervals[0].0;
    let mut cur_end = intervals[0].1;
    for &(s, e) in &intervals[1..] {
        if s <= cur_end {
            if e > cur_end {
                cur_end = e;
            }
        } else {
            total += cur_end - cur_start;
            cur_start = s;
            cur_end = e;
        }
    }
    total += cur_end - cur_start;
    total
}

fn build_bag_meta(
    bag_name: &str,
    idx_name: &str,
    entries: &[IdxEntry],
    bag_size: u64,
    idx_size: u64,
    paired: bool,
) -> BagMeta {
    let used_bytes = compute_used_bytes_union(entries, bag_size);
    let dead_bytes = bag_size.saturating_sub(used_bytes);
    let mut pcm_count = 0usize;
    let mut ima_count = 0usize;
    for e in entries {
        if (e.flags & BAG_FLAG_IMA_ADPCM) != 0 {
            ima_count += 1;
        } else {
            pcm_count += 1;
        }
    }
    BagMeta {
        bag_name: bag_name.to_string(),
        idx_name: idx_name.to_string(),
        display_name: bag_name.to_string(),
        sound_count: entries.len(),
        bag_size,
        idx_size,
        used_bytes,
        dead_bytes,
        pcm_count,
        ima_count,
        paired,
    }
}

/// Lists all sound entries inside a `.bag`/`.idx` audio bank (on disk or nested inside a MIX).
pub fn list_bag(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
) -> AmeResult<(BagMeta, Vec<ListEntry>)> {
    let (idx_opt, bag_size_opt) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let bag_size = bag_size_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion audio bank file '{}'.", bag_name))
    })?;

    let idx_entries = parse_idx_bytes(&idx_bytes)?;
    let meta = build_bag_meta(
        bag_name,
        idx_name,
        &idx_entries,
        bag_size,
        idx_bytes.len() as u64,
        true,
    );

    let mut list = Vec::with_capacity(idx_entries.len());
    for entry in &idx_entries {
        let is_ima_adpcm = (entry.flags & BAG_FLAG_IMA_ADPCM) != 0;
        let channels = if (entry.flags & BAG_FLAG_STEREO) != 0 {
            2
        } else {
            1
        };
        let duration_ms = estimate_bag_entry_duration_ms(
            entry.size,
            entry.sample_rate,
            entry.flags,
            entry.chunk_size,
        );
        list.push(ListEntry {
            name: format!("{}.wav", entry.fname),
            is_dir: false,
            is_mix: false,
            is_bag: false,
            size: entry.size as u64,
            file_type: "WAV".to_string(),
            id: None,
            id_hex: None,
            offset: Some(entry.offset as u64),
            name_known: true,
            modified_ms: None,
            bag_entry_info: Some(BagEntryInfo {
                sample_rate: entry.sample_rate,
                channels,
                flags: entry.flags,
                chunk_size: entry.chunk_size,
                is_ima_adpcm,
                duration_ms,
            }),
        });
    }

    list.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok((meta, list))
}

/// Inspects a `.bag` or `.idx` file and returns summary metadata (gracefully reporting `paired: false`
/// if one companion file is missing).
pub fn inspect_bag_summary(parent: &Location, file_name: &str) -> AmeResult<BagMeta> {
    let (bag_name, idx_name, paired) = resolve_bag_pair(parent, file_name)?;
    let (idx_opt, bag_size_opt) = read_idx_and_bag_sizes(parent, &bag_name, &idx_name)?;

    if idx_opt.is_none() && bag_size_opt.is_none() {
        return Err(AmeError::NotFound(format!(
            "Audio bank '{}' was not found.",
            file_name
        )));
    }

    let bag_size = bag_size_opt.unwrap_or(0);
    if let Some(idx_bytes) = idx_opt {
        let entries = parse_idx_bytes(&idx_bytes)?;
        Ok(build_bag_meta(
            &bag_name,
            &idx_name,
            &entries,
            bag_size,
            idx_bytes.len() as u64,
            paired && bag_size_opt.is_some(),
        ))
    } else {
        Ok(BagMeta {
            bag_name: bag_name.clone(),
            idx_name,
            display_name: bag_name,
            sound_count: 0,
            bag_size,
            idx_size: 0,
            used_bytes: 0,
            dead_bytes: bag_size,
            pcm_count: 0,
            ima_count: 0,
            paired: false,
        })
    }
}

fn find_idx_entry<'a>(entries: &'a [IdxEntry], entry_name: &str) -> AmeResult<&'a IdxEntry> {
    let wanted = strip_wav_ext(entry_name);
    entries
        .iter()
        .find(|e| e.fname.eq_ignore_ascii_case(wanted))
        .ok_or_else(|| {
            AmeError::NotFound(format!(
                "Sound '{}' not found in audio bank.",
                entry_name
            ))
        })
}

/// Estimates the extracted `.wav` byte size for a BAG entry without reading its payload.
pub fn bag_entry_wav_size(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_name: &str,
) -> AmeResult<u64> {
    let (idx_opt, _) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let entries = parse_idx_bytes(&idx_bytes)?;
    let entry = find_idx_entry(&entries, entry_name)?;
    let is_ima = (entry.flags & BAG_FLAG_IMA_ADPCM) != 0;
    let header_size: u64 = if is_ima { 60 } else { 44 };
    let pad: u64 = (entry.size as u64) & 1;
    Ok(header_size + entry.size as u64 + pad)
}

/// Reads a single sound entry from a `.bag`/`.idx` bank and wraps it as a playable RIFF `.wav`.
/// Returns `(wav_bytes, Some((bag_offset, flags, chunk_size)))`.
pub fn read_bag_entry_wav_bytes(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_name: &str,
) -> AmeResult<(Vec<u8>, Option<(u64, u32, u32)>)> {
    let (idx_opt, _) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let entries = parse_idx_bytes(&idx_bytes)?;
    let entry = find_idx_entry(&entries, entry_name)?;

    let raw = read_bag_slice(parent, bag_name, entry.offset as u64, entry.size as u64)?;
    let wav = wrap_bag_entry_as_wav(&raw, entry.sample_rate, entry.flags, entry.chunk_size)?;
    Ok((
        wav,
        Some((entry.offset as u64, entry.flags, entry.chunk_size)),
    ))
}

/// Reads a single sound entry's raw payload and metadata for zero-reencode BAG-to-BAG copying.
pub fn read_bag_entry_raw(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_name: &str,
) -> AmeResult<BagInsertItem> {
    let (idx_opt, _) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let entries = parse_idx_bytes(&idx_bytes)?;
    let entry = find_idx_entry(&entries, entry_name)?;

    let raw_data = read_bag_slice(parent, bag_name, entry.offset as u64, entry.size as u64)?;
    Ok(BagInsertItem {
        stem_name: entry.fname.clone(),
        raw_data,
        sample_rate: entry.sample_rate,
        flags: entry.flags,
        chunk_size: entry.chunk_size,
    })
}

pub(crate) fn enclosing_root_path(parent: &Location) -> AmeResult<PathBuf> {
    match parent {
        Location::Dir { path } => Ok(canonical_clean_path(Path::new(path))),
        Location::Mix { root_path, .. } => Ok(canonical_clean_path(Path::new(root_path))),
        Location::Bag { parent: inner, .. } => enclosing_root_path(inner),
    }
}

pub(crate) fn stamp_parent_internal_writes(state: &AppState, parent: &Location, bag_name: &str, idx_name: &str) {
    match parent {
        Location::Dir { path } => {
            let clean_dir = canonical_clean_path(Path::new(path));
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            state.stamp_internal_write(&dir_key);
            let bag_key = normalize_root_key(&clean_dir.join(bag_name).to_string_lossy());
            let idx_key = normalize_root_key(&clean_dir.join(idx_name).to_string_lossy());
            state.stamp_internal_write(&bag_key);
            state.stamp_internal_write(&idx_key);
        }
        Location::Mix { root_path, .. } => {
            stamp_path_and_parent(state, Path::new(root_path));
        }
        Location::Bag { parent: inner, .. } => {
            stamp_parent_internal_writes(state, inner, bag_name, idx_name);
        }
    }
}

pub(crate) fn notify_parent_mutated(
    state: &AppState,
    parent: &Location,
    source_pane_id: Option<&str>,
    reason: &str,
) {
    match parent {
        Location::Dir { path } => {
            let clean_dir = canonical_clean_path(Path::new(path));
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            state.bump_and_notify(&dir_key, source_pane_id, reason);
        }
        Location::Mix { root_path, .. } => {
            let clean_root = canonical_clean_path(Path::new(root_path));
            state.bump_and_notify_path(&clean_root, source_pane_id, reason);
        }
        Location::Bag { parent: inner, .. } => {
            notify_parent_mutated(state, inner, source_pane_id, reason);
        }
    }
}

fn stream_planned_bag_to_file(
    parent: &Location,
    bag_name: &str,
    planned: &[PlannedBagEntry],
    dest_bag_tmp: &Path,
) -> AmeResult<(Vec<IdxEntry>, u64)> {
    let mut cursor: u64 = 0;
    let mut new_idx_entries = Vec::with_capacity(planned.len());
    let mut needs_existing_reader = false;

    for item in planned {
        let sz = item.payload.len_u32()?;
        if matches!(item.payload, BagPayloadSource::ExistingSlice { .. }) && sz > 0 {
            needs_existing_reader = true;
        }
        let end = cursor.checked_add(sz as u64).ok_or_else(|| {
            AmeError::MixLimitExceeded("BAG archive size overflowed u64.".to_string())
        })?;
        if end > u32::MAX as u64 {
            return Err(AmeError::MixLimitExceeded(format!(
                "BAG archive ({end} bytes) exceeds 4 GiB (u32::MAX) format limit."
            )));
        }
        new_idx_entries.push(IdxEntry {
            fname: item.fname.clone(),
            offset: cursor as u32,
            size: sz,
            sample_rate: item.sample_rate,
            flags: item.flags,
            chunk_size: item.chunk_size,
        });
        cursor = end;
    }

    let mut existing_reader = if needs_existing_reader {
        Some(BagExistingReader::open(parent, bag_name)?)
    } else {
        None
    };

    let out_file = File::create(dest_bag_tmp)?;
    let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, out_file);
    let mut stream_buf = vec![0u8; STREAM_BUF_SIZE];

    for item in planned {
        match &item.payload {
            BagPayloadSource::ExistingSlice { offset, size } => {
                if *size > 0 {
                    let reader = existing_reader.as_mut().expect("existing reader opened");
                    reader.copy_slice_to(*offset, *size as u64, &mut writer, &mut stream_buf)?;
                }
            }
            BagPayloadSource::Memory(bytes) => {
                if !bytes.is_empty() {
                    writer.write_all(bytes)?;
                }
            }
        }
    }

    writer.flush()?;
    let inner = writer
        .into_inner()
        .map_err(|e| AmeError::Io(e.into_error().to_string()))?;
    inner.sync_all()?;
    drop(inner);
    drop(existing_reader);

    let written_len = fs::metadata(dest_bag_tmp)?.len();
    if written_len != cursor {
        return Err(AmeError::Io(format!(
            "BAG post-write verification failed: wrote {written_len} bytes, expected {cursor}."
        )));
    }

    Ok((new_idx_entries, cursor))
}

fn write_idx_to_file_and_verify(idx_bytes: &[u8], expected_count: usize, dest: &Path) -> AmeResult<()> {
    {
        let mut f = File::create(dest)?;
        f.write_all(idx_bytes)?;
        f.sync_all()?;
    }
    let verify_bytes = fs::read(dest)?;
    let parsed = parse_idx_bytes(&verify_bytes)?;
    if parsed.len() != expected_count {
        return Err(AmeError::MixFormat(
            "IDX post-write verification failed on temporary file.".to_string(),
        ));
    }
    Ok(())
}

/// Atomically replaces BOTH `.bag` and `.idx` on disk (with automatic `.bag` rollback if `.idx` fails)
/// or inside a parent MIX archive (via a single batched `insert_into_mix` rewrite).
fn write_bag_and_idx_atomically(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    planned: &[PlannedBagEntry],
    transferred: usize,
    skipped: usize,
    created_names: Vec<String>,
) -> AmeResult<TransferResult> {
    match parent {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let bag_path = resolve_disk_child(dir, bag_name)?;
            let idx_path = resolve_disk_child(dir, idx_name)?;

            let mut est_bag_bytes: u64 = 0;
            for item in planned {
                est_bag_bytes = est_bag_bytes.saturating_add(item.payload.len_u32()? as u64);
            }
            let est_idx_bytes = (IDX_HEADER_SIZE + planned.len() * IDX_ENTRY_SIZE) as u64;
            let needed = est_bag_bytes.saturating_add(est_idx_bytes);
            if let Some(avail) = available_disk_space(dir) {
                if avail < needed {
                    return Err(AmeError::InsufficientSpace {
                        needed_bytes: needed,
                        available_bytes: avail,
                    });
                }
            }

            let bag_tmp = TempFileGuard::new(make_sibling_temp_path(&bag_path, "ame-tmp"));
            let idx_tmp = TempFileGuard::new(make_sibling_temp_path(&idx_path, "ame-tmp"));

            let (new_idx_entries, _) =
                stream_planned_bag_to_file(parent, bag_name, planned, bag_tmp.path())?;
            let idx_bytes = serialize_idx_entries(&new_idx_entries)?;
            write_idx_to_file_and_verify(&idx_bytes, new_idx_entries.len(), idx_tmp.path())?;

            let bag_existed = bag_path.exists();
            let idx_existed = idx_path.exists();
            let bag_bak = make_sibling_temp_path(&bag_path, "ame-bak");
            let idx_bak = make_sibling_temp_path(&idx_path, "ame-bak");

            // Swap .bag first, keeping bag_bak alive until the paired .idx swap also succeeds.
            if bag_existed {
                if let Err(err) =
                    replace_with_retry_keeping_backup(&bag_path, bag_tmp.path(), &bag_bak)
                {
                    if bag_bak.exists() && bag_path.exists() {
                        let _ = fs::remove_file(&bag_bak);
                    }
                    // Never return single-file swapLocked for a two-file disk .bag/.idx pair:
                    // let both bag_tmp and idx_tmp drop cleanly so the original pair stays intact.
                    if platform::is_lock_or_permission_error(&err) {
                        return Err(AmeError::Io(format!(
                            "Cannot replace locked or read-only file '{}' ({}). Original .bag/.idx pair was left intact.",
                            bag_path.display(),
                            err
                        )));
                    }
                    return Err(AmeError::Io(format!(
                        "Failed to replace '{}' ({}). Original .bag/.idx pair was left intact.",
                        bag_path.display(),
                        err
                    )));
                }
            } else {
                fs::rename(bag_tmp.path(), &bag_path)?;
            }

            // Swap .idx next; roll back .bag immediately on failure so the pair stays consistent.
            let idx_swap_res = if idx_existed {
                replace_with_retry_keeping_backup(&idx_path, idx_tmp.path(), &idx_bak)
            } else {
                fs::rename(idx_tmp.path(), &idx_path)
            };

            match idx_swap_res {
                Ok(()) => {
                    let _ = bag_tmp.disarm();
                    let _ = idx_tmp.disarm();
                    if bag_bak.exists() {
                        let _ = fs::remove_file(&bag_bak);
                    }
                    if idx_bak.exists() {
                        let _ = fs::remove_file(&idx_bak);
                    }
                    Ok(TransferResult::ok(transferred, skipped, created_names))
                }
                Err(err) => {
                    // Roll back .bag to its original state
                    if bag_existed && bag_bak.exists() {
                        let rollback_bak = make_sibling_temp_path(&bag_path, "ame-rbk");
                        let _ = replace_with_retry_keeping_backup(&bag_path, &bag_bak, &rollback_bak);
                        let _ = fs::remove_file(&rollback_bak);
                        let _ = fs::remove_file(&bag_bak);
                    } else if !bag_existed {
                        let _ = fs::remove_file(&bag_path);
                    }
                    if idx_bak.exists() && idx_path.exists() {
                        let _ = fs::remove_file(&idx_bak);
                    }
                    // bag_tmp was already consumed during the .bag swap; keep idx_tmp armed so Drop cleans it up.
                    let _ = bag_tmp.disarm();
                    if platform::is_lock_or_permission_error(&err) {
                        return Err(AmeError::Io(format!(
                            "Cannot replace locked or read-only file '{}' ({}). Original .bag/.idx pair was rolled back and left intact.",
                            idx_path.display(),
                            err
                        )));
                    }
                    Err(AmeError::Io(format!(
                        "Failed to replace '{}' ({}). Original .bag/.idx pair was rolled back and left intact.",
                        idx_path.display(),
                        err
                    )))
                }
            }
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean_root = canonical_clean_path(Path::new(root_path));
            let stage_dir = env::temp_dir();
            let bag_stage = TempFileGuard::new(make_sibling_temp_path(
                &stage_dir.join(bag_name),
                "ame-bag-stage",
            ));
            let idx_stage = TempFileGuard::new(make_sibling_temp_path(
                &stage_dir.join(idx_name),
                "ame-idx-stage",
            ));

            let (new_idx_entries, _) =
                stream_planned_bag_to_file(parent, bag_name, planned, bag_stage.path())?;
            let idx_bytes = serialize_idx_entries(&new_idx_entries)?;
            write_idx_to_file_and_verify(&idx_bytes, new_idx_entries.len(), idx_stage.path())?;

            let sources = vec![
                InsertSource::DiskFile {
                    path: bag_stage.path().to_path_buf(),
                    target_name: bag_name.to_string(),
                },
                InsertSource::DiskFile {
                    path: idx_stage.path().to_path_buf(),
                    target_name: idx_name.to_string(),
                },
            ];

            let mix_res = insert_into_mix(
                &clean_root,
                nested_chain,
                sources,
                ConflictPolicy::Overwrite,
                None,
            )?;

            if mix_res.status == "swapLocked" {
                return Ok(mix_res);
            }
            Ok(TransferResult::ok(transferred, skipped, created_names))
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Nested audio banks inside a BAG are not supported.".to_string(),
        )),
    }
}

/// Atomically replaces ONLY the `.idx` file (used by `rename_bag_entry` to avoid copying `.bag`).
fn write_idx_only_atomically(
    parent: &Location,
    idx_name: &str,
    entries: &[IdxEntry],
) -> AmeResult<TransferResult> {
    let idx_bytes = serialize_idx_entries(entries)?;
    match parent {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let idx_path = resolve_disk_child(dir, idx_name)?;
            let idx_tmp = TempFileGuard::new(make_sibling_temp_path(&idx_path, "ame-tmp"));
            write_idx_to_file_and_verify(&idx_bytes, entries.len(), idx_tmp.path())?;

            if !idx_path.exists() {
                fs::rename(idx_tmp.path(), &idx_path)?;
                let _ = idx_tmp.disarm();
                return Ok(TransferResult::ok(1, 0, Vec::new()));
            }

            let idx_bak = make_sibling_temp_path(&idx_path, "ame-bak");
            match replace_with_retry_keeping_backup(&idx_path, idx_tmp.path(), &idx_bak) {
                Ok(()) => {
                    let _ = idx_tmp.disarm();
                    let _ = fs::remove_file(&idx_bak);
                    Ok(TransferResult::ok(1, 0, Vec::new()))
                }
                Err(err) => {
                    if idx_bak.exists() && idx_path.exists() {
                        let _ = fs::remove_file(&idx_bak);
                    }
                    // Keep idx_tmp armed so Drop cleans it up without leaking temporary files.
                    if platform::is_lock_or_permission_error(&err) {
                        return Err(AmeError::Io(format!(
                            "Cannot replace locked or read-only file '{}' ({}). Original index file was left intact.",
                            idx_path.display(),
                            err
                        )));
                    }
                    Err(AmeError::Io(format!(
                        "Failed to replace '{}': {}",
                        idx_path.display(),
                        err
                    )))
                }
            }
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean_root = canonical_clean_path(Path::new(root_path));
            let stage_dir = env::temp_dir();
            let idx_stage = TempFileGuard::new(make_sibling_temp_path(
                &stage_dir.join(idx_name),
                "ame-idx-stage",
            ));
            write_idx_to_file_and_verify(&idx_bytes, entries.len(), idx_stage.path())?;

            insert_into_mix(
                &clean_root,
                nested_chain,
                vec![InsertSource::DiskFile {
                    path: idx_stage.path().to_path_buf(),
                    target_name: idx_name.to_string(),
                }],
                ConflictPolicy::Overwrite,
                None,
            )
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Nested audio banks inside a BAG are not supported.".to_string(),
        )),
    }
}

fn check_swap_locked_as_error(res: TransferResult) -> AmeResult<()> {
    if res.status == "swapLocked" {
        if let Some(ref p) = res.pending_temp_path {
            let _ = fs::remove_file(p);
        }
        let target = res
            .target_path
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("target archive");
        let detail = res
            .lock_message
            .unwrap_or_else(|| "file is locked or read-only".to_string());
        return Err(AmeError::Io(format!(
            "Cannot replace locked or read-only '{}' ({}). Original files were left intact.",
            target, detail
        )));
    }
    Ok(())
}

fn create_bag_unlocked(parent: &Location, base_name: &str) -> AmeResult<(String, String)> {
    let raw_stem = strip_bag_or_idx_ext(base_name);
    let valid_stem = validate_filename(raw_stem)?;
    let bag_name = format!("{valid_stem}.bag");
    let idx_name = format!("{valid_stem}.idx");

    let empty_idx = serialize_idx_entries(&[])?;

    match parent {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let bag_path = resolve_disk_child(dir, &bag_name)?;
            let idx_path = resolve_disk_child(dir, &idx_name)?;
            if bag_path.exists() {
                return Err(AmeError::AlreadyExists(bag_name));
            }
            if idx_path.exists() {
                return Err(AmeError::AlreadyExists(idx_name));
            }

            let bag_tmp = TempFileGuard::new(make_sibling_temp_path(&bag_path, "ame-tmp"));
            let idx_tmp = TempFileGuard::new(make_sibling_temp_path(&idx_path, "ame-tmp"));

            {
                let f = File::create(bag_tmp.path())?;
                f.sync_all()?;
            }
            write_idx_to_file_and_verify(&empty_idx, 0, idx_tmp.path())?;

            fs::rename(bag_tmp.path(), &bag_path)?;
            if let Err(e) = fs::rename(idx_tmp.path(), &idx_path) {
                let _ = fs::remove_file(&bag_path);
                return Err(e.into());
            }
            let _ = bag_tmp.disarm();
            let _ = idx_tmp.disarm();
            Ok((bag_name, idx_name))
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let clean_root = canonical_clean_path(Path::new(root_path));
            if find_mix_entry_by_name(&clean_root, nested_chain, &bag_name)?.is_some() {
                return Err(AmeError::AlreadyExists(bag_name));
            }
            if find_mix_entry_by_name(&clean_root, nested_chain, &idx_name)?.is_some() {
                return Err(AmeError::AlreadyExists(idx_name));
            }

            let stage_dir = env::temp_dir();
            let bag_stage = TempFileGuard::new(make_sibling_temp_path(
                &stage_dir.join(&bag_name),
                "ame-bag-stage",
            ));
            let idx_stage = TempFileGuard::new(make_sibling_temp_path(
                &stage_dir.join(&idx_name),
                "ame-idx-stage",
            ));
            {
                let f = File::create(bag_stage.path())?;
                f.sync_all()?;
            }
            write_idx_to_file_and_verify(&empty_idx, 0, idx_stage.path())?;

            let res = insert_into_mix(
                &clean_root,
                nested_chain,
                vec![
                    InsertSource::DiskFile {
                        path: bag_stage.path().to_path_buf(),
                        target_name: bag_name.clone(),
                    },
                    InsertSource::DiskFile {
                        path: idx_stage.path().to_path_buf(),
                        target_name: idx_name.clone(),
                    },
                ],
                ConflictPolicy::Ask,
                None,
            )?;

            if res.status == "conflicts" {
                return Err(AmeError::AlreadyExists(bag_name));
            }
            check_swap_locked_as_error(res)?;
            Ok((bag_name, idx_name))
        }
        Location::Bag { .. } => Err(AmeError::InvalidPath(
            "Cannot create an audio bank inside another audio bank.".to_string(),
        )),
    }
}

/// Creates a new empty `.bag` + `.idx` audio bank pair on disk or inside a MIX archive.
pub fn create_bag(
    state: &AppState,
    parent: &Location,
    base_name: &str,
    source_pane_id: Option<&str>,
) -> AmeResult<(String, String)> {
    let root_path = enclosing_root_path(parent)?;
    let root_key = normalize_root_key(&root_path.to_string_lossy());
    let lock = state.root_lock(&root_key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    let stem = strip_bag_or_idx_ext(base_name);
    stamp_parent_internal_writes(state, parent, &format!("{stem}.bag"), &format!("{stem}.idx"));

    let created = create_bag_unlocked(parent, base_name)?;
    notify_parent_mutated(state, parent, source_pane_id, "bagCreated");
    Ok(created)
}

enum PlannedBagInsertAction {
    Skip,
    Overwrite {
        existing_idx: usize,
        item_idx: usize,
        final_stem: String,
    },
    Append {
        item_idx: usize,
        final_stem: String,
    },
}

pub(crate) fn insert_into_bag_unlocked(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    items: Vec<BagInsertItem>,
    conflict_policy: ConflictPolicy,
    resolutions: Option<&[ItemResolution]>,
) -> AmeResult<TransferResult> {
    if items.is_empty() {
        return Ok(TransferResult::ok(0, 0, Vec::new()));
    }

    let (idx_opt, bag_size_opt) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let _bag_size = bag_size_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion audio bank file '{}'.", bag_name))
    })?;
    let existing_entries = parse_idx_bytes(&idx_bytes)?;

    let mut existing_by_lower: HashMap<String, usize> =
        HashMap::with_capacity(existing_entries.len());
    let mut taken_lower: HashSet<String> = HashSet::with_capacity(existing_entries.len() + items.len());
    for (i, e) in existing_entries.iter().enumerate() {
        let low = e.fname.to_ascii_lowercase();
        existing_by_lower.entry(low.clone()).or_insert(i);
        taken_lower.insert(low);
    }

    let mut res_map: HashMap<String, &ItemResolution> = HashMap::new();
    if let Some(list) = resolutions {
        for r in list {
            let full_low = r.source_name.trim().to_ascii_lowercase();
            let stem_low = strip_wav_ext(&r.source_name).to_ascii_lowercase();
            res_map.insert(full_low, r);
            res_map.insert(stem_low, r);
        }
    }

    let mut conflicts: Vec<ConflictItem> = Vec::new();
    let mut actions: Vec<PlannedBagInsertAction> = Vec::with_capacity(items.len());
    let mut batch_appended_lower: HashMap<String, usize> = HashMap::new();

    // Validate stems and resolve all conflicts before writing output.
    for (item_idx, item) in items.iter().enumerate() {
        let stem = normalize_bag_stem(&item.stem_name)?;
        let low = stem.to_ascii_lowercase();
        let display_name = format!("{stem}.wav");

        let existing_idx_opt = existing_by_lower.get(&low).copied();
        let batch_dup_idx_opt = batch_appended_lower.get(&low).copied();
        let has_conflict = existing_idx_opt.is_some() || batch_dup_idx_opt.is_some();

        if !has_conflict {
            taken_lower.insert(low.clone());
            batch_appended_lower.insert(low, item_idx);
            actions.push(PlannedBagInsertAction::Append {
                item_idx,
                final_stem: stem,
            });
            continue;
        }

        let res_opt = res_map
            .get(&display_name.to_ascii_lowercase())
            .or_else(|| res_map.get(&low))
            .copied();

        let effective_action = if let Some(r) = res_opt {
            r.action.as_str()
        } else {
            match conflict_policy {
                ConflictPolicy::Ask => "ask",
                ConflictPolicy::Overwrite => "overwrite",
                ConflictPolicy::Skip => "skip",
                ConflictPolicy::KeepBoth => "keepBoth",
            }
        };

        match effective_action {
            "ask" => {
                let existing_size = if let Some(ei) = existing_idx_opt {
                    existing_entries[ei].size as u64
                } else if let Some(bi) = batch_dup_idx_opt {
                    items[bi].raw_data.len() as u64
                } else {
                    0
                };
                let suggested = suggest_bag_suffix_stem(&taken_lower, &stem);
                conflicts.push(ConflictItem {
                    source_name: display_name,
                    suggested_suffix_name: format!("{suggested}.wav"),
                    existing_size,
                    source_size: item.raw_data.len() as u64,
                    is_unknown_id: false,
                });
            }
            "skip" => {
                actions.push(PlannedBagInsertAction::Skip);
            }
            "overwrite" => {
                if let Some(ei) = existing_idx_opt {
                    actions.push(PlannedBagInsertAction::Overwrite {
                        existing_idx: ei,
                        item_idx,
                        final_stem: stem,
                    });
                } else {
                    // Duplicate within same batch: replace earlier appended item with same stem
                    actions.push(PlannedBagInsertAction::Append {
                        item_idx,
                        final_stem: stem,
                    });
                }
            }
            "keepBoth" => {
                let chosen = if let Some(custom) = res_opt
                    .and_then(|r| r.custom_name.as_deref())
                    .filter(|s| !s.trim().is_empty())
                {
                    let valid = normalize_bag_stem(custom)?;
                    if taken_lower.contains(&valid.to_ascii_lowercase()) {
                        suggest_bag_suffix_stem(&taken_lower, &valid)
                    } else {
                        valid
                    }
                } else {
                    suggest_bag_suffix_stem(&taken_lower, &stem)
                };
                let chosen_low = chosen.to_ascii_lowercase();
                taken_lower.insert(chosen_low.clone());
                batch_appended_lower.insert(chosen_low, item_idx);
                actions.push(PlannedBagInsertAction::Append {
                    item_idx,
                    final_stem: chosen,
                });
            }
            other => {
                return Err(AmeError::InvalidName(format!(
                    "Unknown conflict resolution action '{}'.",
                    other
                )));
            }
        }
    }

    if !conflicts.is_empty() {
        return Ok(TransferResult::conflicts(conflicts));
    }

    // Build compacted PlannedBagEntry list and write atomically.
    let mut planned: Vec<PlannedBagEntry> = existing_entries
        .into_iter()
        .map(|e| PlannedBagEntry {
            fname: e.fname,
            sample_rate: e.sample_rate,
            flags: e.flags,
            chunk_size: e.chunk_size,
            payload: BagPayloadSource::ExistingSlice {
                offset: e.offset as u64,
                size: e.size,
            },
        })
        .collect();

    let mut item_slots: Vec<Option<BagInsertItem>> = items.into_iter().map(Some).collect();
    let mut transferred = 0usize;
    let mut skipped = 0usize;
    let mut created_names: Vec<String> = Vec::new();
    let mut transferred_indices: Vec<usize> = Vec::new();
    let mut appended_pos_by_lower: HashMap<String, usize> = HashMap::new();

    for action in actions {
        match action {
            PlannedBagInsertAction::Skip => {
                skipped += 1;
            }
            PlannedBagInsertAction::Overwrite {
                existing_idx,
                item_idx,
                final_stem,
            } => {
                let item = item_slots[item_idx].take().expect("item available");
                planned[existing_idx] = PlannedBagEntry {
                    fname: final_stem.clone(),
                    sample_rate: item.sample_rate,
                    flags: item.flags,
                    chunk_size: item.chunk_size,
                    payload: BagPayloadSource::Memory(item.raw_data),
                };
                transferred += 1;
                created_names.push(format!("{final_stem}.wav"));
                transferred_indices.push(item_idx);
            }
            PlannedBagInsertAction::Append {
                item_idx,
                final_stem,
            } => {
                let item = item_slots[item_idx].take().expect("item available");
                let low = final_stem.to_ascii_lowercase();
                let entry = PlannedBagEntry {
                    fname: final_stem.clone(),
                    sample_rate: item.sample_rate,
                    flags: item.flags,
                    chunk_size: item.chunk_size,
                    payload: BagPayloadSource::Memory(item.raw_data),
                };
                if let Some(&pos) = appended_pos_by_lower.get(&low) {
                    planned[pos] = entry;
                } else {
                    appended_pos_by_lower.insert(low, planned.len());
                    planned.push(entry);
                }
                transferred += 1;
                created_names.push(format!("{final_stem}.wav"));
                transferred_indices.push(item_idx);
            }
        }
    }

    if transferred == 0 {
        return Ok(TransferResult::ok(0, skipped, Vec::new()));
    }

    let mut res = write_bag_and_idx_atomically(
        parent,
        bag_name,
        idx_name,
        &planned,
        transferred,
        skipped,
        created_names,
    )?;
    if res.status == "ok" {
        res.transferred_source_indices = transferred_indices;
    }
    Ok(res)
}

/// Atomically inserts or updates sound entries inside a `.bag`/`.idx` audio bank, compacting cleanly
/// so zero dead bytes accumulate.
#[allow(clippy::too_many_arguments)]
pub fn insert_into_bag(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    items: Vec<BagInsertItem>,
    conflict_policy: ConflictPolicy,
    resolutions: Option<&[ItemResolution]>,
    expected_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<TransferResult> {
    let root_path = enclosing_root_path(parent)?;
    let root_key = normalize_root_key(&root_path.to_string_lossy());
    let lock = state.root_lock(&root_key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    state.check_expected_generation(&root_key, expected_generation)?;
    stamp_parent_internal_writes(state, parent, bag_name, idx_name);

    let result = insert_into_bag_unlocked(
        parent,
        bag_name,
        idx_name,
        items,
        conflict_policy,
        resolutions,
    )?;

    if result.status == "ok" && result.transferred > 0 {
        notify_parent_mutated(state, parent, source_pane_id, "bagEntriesInserted");
    }

    Ok(result)
}

fn rename_bag_entry_unlocked(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_name: &str,
    new_name: &str,
) -> AmeResult<String> {
    let new_stem = normalize_bag_stem(new_name)?;
    let (idx_opt, _) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let mut entries = parse_idx_bytes(&idx_bytes)?;

    let old_stem = strip_wav_ext(entry_name);
    let target_idx = entries
        .iter()
        .position(|e| e.fname.eq_ignore_ascii_case(old_stem))
        .ok_or_else(|| {
            AmeError::NotFound(format!("Sound '{}' not found in audio bank.", entry_name))
        })?;

    if entries[target_idx].fname == new_stem {
        return Ok(format!("{new_stem}.wav"));
    }

    for (i, e) in entries.iter().enumerate() {
        if i != target_idx && e.fname.eq_ignore_ascii_case(&new_stem) {
            return Err(AmeError::AlreadyExists(format!("{new_stem}.wav")));
        }
    }

    entries[target_idx].fname = new_stem.clone();
    let res = write_idx_only_atomically(parent, idx_name, &entries)?;
    check_swap_locked_as_error(res)?;
    Ok(format!("{new_stem}.wav"))
}

/// Renames an entry inside a `.bag`/`.idx` audio bank by atomically updating `.idx` only.
#[allow(clippy::too_many_arguments)]
pub fn rename_bag_entry(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_name: &str,
    new_name: &str,
    expected_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<String> {
    let root_path = enclosing_root_path(parent)?;
    let root_key = normalize_root_key(&root_path.to_string_lossy());
    let lock = state.root_lock(&root_key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    state.check_expected_generation(&root_key, expected_generation)?;
    stamp_parent_internal_writes(state, parent, bag_name, idx_name);

    let renamed = rename_bag_entry_unlocked(parent, bag_name, idx_name, entry_name, new_name)?;
    notify_parent_mutated(state, parent, source_pane_id, "bagEntryRenamed");
    Ok(renamed)
}

pub(crate) fn delete_bag_entries_unlocked(
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_names: &[String],
) -> AmeResult<usize> {
    if entry_names.is_empty() {
        return Ok(0);
    }
    let (idx_opt, bag_size_opt) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let _bag_size = bag_size_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion audio bank file '{}'.", bag_name))
    })?;
    let entries = parse_idx_bytes(&idx_bytes)?;

    let to_delete: HashSet<String> = entry_names
        .iter()
        .map(|n| strip_wav_ext(n).to_ascii_lowercase())
        .collect();

    let mut kept: Vec<PlannedBagEntry> = Vec::with_capacity(entries.len());
    let mut deleted = 0usize;

    for e in entries {
        if to_delete.contains(&e.fname.to_ascii_lowercase()) {
            deleted += 1;
        } else {
            kept.push(PlannedBagEntry {
                fname: e.fname,
                sample_rate: e.sample_rate,
                flags: e.flags,
                chunk_size: e.chunk_size,
                payload: BagPayloadSource::ExistingSlice {
                    offset: e.offset as u64,
                    size: e.size,
                },
            });
        }
    }

    if deleted == 0 {
        return Ok(0);
    }

    let res = write_bag_and_idx_atomically(parent, bag_name, idx_name, &kept, deleted, 0, Vec::new())?;
    check_swap_locked_as_error(res)?;
    Ok(deleted)
}

/// Deletes sound entries from `.idx` AND repacks `.bag` atomically (leaving zero dead bytes).
pub fn delete_bag_entries(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    entry_names: &[String],
    expected_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<usize> {
    let root_path = enclosing_root_path(parent)?;
    let root_key = normalize_root_key(&root_path.to_string_lossy());
    let lock = state.root_lock(&root_key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    state.check_expected_generation(&root_key, expected_generation)?;
    stamp_parent_internal_writes(state, parent, bag_name, idx_name);

    let deleted = delete_bag_entries_unlocked(parent, bag_name, idx_name, entry_names)?;
    if deleted > 0 {
        notify_parent_mutated(state, parent, source_pane_id, "bagEntriesDeleted");
    }
    Ok(deleted)
}

fn compact_bag_unlocked(parent: &Location, bag_name: &str, idx_name: &str) -> AmeResult<BagMeta> {
    let (idx_opt, bag_size_opt) = read_idx_and_bag_sizes(parent, bag_name, idx_name)?;
    let idx_bytes = idx_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion index file '{}'.", idx_name))
    })?;
    let bag_size = bag_size_opt.ok_or_else(|| {
        AmeError::NotFound(format!("Missing companion audio bank file '{}'.", bag_name))
    })?;
    let entries = parse_idx_bytes(&idx_bytes)?;

    let mut planned: Vec<PlannedBagEntry> = Vec::with_capacity(entries.len());
    for e in entries {
        let end = (e.offset as u64).saturating_add(e.size as u64);
        if end > bag_size {
            return Err(AmeError::MixFormat(format!(
                "Cannot compact '{}': entry '{}' extends past end of BAG file.",
                bag_name, e.fname
            )));
        }
        planned.push(PlannedBagEntry {
            fname: e.fname,
            sample_rate: e.sample_rate,
            flags: e.flags,
            chunk_size: e.chunk_size,
            payload: BagPayloadSource::ExistingSlice {
                offset: e.offset as u64,
                size: e.size,
            },
        });
    }

    let res =
        write_bag_and_idx_atomically(parent, bag_name, idx_name, &planned, planned.len(), 0, Vec::new())?;
    check_swap_locked_as_error(res)?;

    let (meta, _) = list_bag(parent, bag_name, idx_name)?;
    Ok(meta)
}

/// Repacks `.bag` sequentially to remove dead gaps and updates `.idx` offsets atomically.
pub fn compact_bag(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    expected_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<BagMeta> {
    let root_path = enclosing_root_path(parent)?;
    let root_key = normalize_root_key(&root_path.to_string_lossy());
    let lock = state.root_lock(&root_key);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    state.check_expected_generation(&root_key, expected_generation)?;
    stamp_parent_internal_writes(state, parent, bag_name, idx_name);

    let meta = compact_bag_unlocked(parent, bag_name, idx_name)?;
    notify_parent_mutated(state, parent, source_pane_id, "bagCompacted");
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::writer::{create_empty_mix, MixWriteOptions};
    use crate::mix::MixGame;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "ame_bag_test_{}_{}_{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_pcm_item(name: &str, num_samples: usize) -> BagInsertItem {
        let mut raw_data = Vec::with_capacity(num_samples * 2);
        for i in 0..num_samples {
            let v = (((i as i32) * 137) % 16000 - 8000) as i16;
            raw_data.extend_from_slice(&v.to_le_bytes());
        }
        BagInsertItem {
            stem_name: name.to_string(),
            raw_data,
            sample_rate: 22050,
            flags: BAG_FLAG_BASE | BAG_FLAG_PCM16,
            chunk_size: 0,
        }
    }

    fn sample_ima_item(name: &str, blocks: usize) -> BagInsertItem {
        let mut raw_data = vec![0u8; blocks * 512];
        for b in 0..blocks {
            let base = b * 512;
            raw_data[base..base + 2].copy_from_slice(&120i16.to_le_bytes());
            raw_data[base + 2] = 12; // valid IMA step index
            raw_data[base + 3] = 0;
            for j in 4..512 {
                raw_data[base + j] = ((j * 7 + b) & 0xFF) as u8;
            }
        }
        BagInsertItem {
            stem_name: name.to_string(),
            raw_data,
            sample_rate: 22050,
            flags: BAG_FLAG_BASE | BAG_FLAG_IMA_ADPCM,
            chunk_size: 512,
        }
    }

    #[test]
    fn test_normalize_and_sanitize_stem() {
        assert_eq!(normalize_bag_stem("explode.wav").unwrap(), "explode");
        assert_eq!(normalize_bag_stem("  TANK_01.MP3 ").unwrap(), "TANK_01");
        assert_eq!(normalize_bag_stem("123456789012345").unwrap(), "123456789012345");
        assert!(normalize_bag_stem("1234567890123456").is_err());
        assert!(normalize_bag_stem("").is_err());
        assert!(normalize_bag_stem("bad/name").is_err());
        assert!(normalize_bag_stem("café").is_err());

        let sanitized = sanitize_bag_stem("very_long_explosion_effect.wav").unwrap();
        assert_eq!(sanitized.len(), 15);
        assert_eq!(sanitized, "very_long_explo");
    }

    #[test]
    fn test_disk_bag_full_lifecycle_and_compact() {
        let dir = make_temp_dir("disk_lifecycle");
        let parent = Location::Dir {
            path: dir.to_string_lossy().into_owned(),
        };

        let (bag_name, idx_name) = create_bag_unlocked(&parent, "audio").unwrap();
        assert_eq!(bag_name, "audio.bag");
        assert_eq!(idx_name, "audio.idx");

        let (rb, ri, paired) = resolve_bag_pair(&parent, "AUDIO.IDX").unwrap();
        assert_eq!(rb, "audio.bag");
        assert_eq!(ri, "audio.idx");
        assert!(paired);

        // Insert PCM + IMA entries
        let res = insert_into_bag_unlocked(
            &parent,
            &bag_name,
            &idx_name,
            vec![
                sample_pcm_item("pcm_hit.wav", 400),
                sample_ima_item("ima_boom", 2),
            ],
            ConflictPolicy::Ask,
            None,
        )
        .unwrap();
        assert_eq!(res.status, "ok");
        assert_eq!(res.transferred, 2);

        let (meta, entries) = list_bag(&parent, &bag_name, &idx_name).unwrap();
        assert_eq!(meta.sound_count, 2);
        assert_eq!(meta.pcm_count, 1);
        assert_eq!(meta.ima_count, 1);
        assert_eq!(meta.dead_bytes, 0);
        assert!(meta.paired);
        assert_eq!(entries.len(), 2);

        // Read as playable WAV
        let (wav_pcm, extra_pcm) =
            read_bag_entry_wav_bytes(&parent, &bag_name, &idx_name, "pcm_hit.wav").unwrap();
        assert!(wav_pcm.starts_with(b"RIFF"));
        assert_eq!(&wav_pcm[8..12], b"WAVE");
        assert!(extra_pcm.is_some());

        let (wav_ima, extra_ima) =
            read_bag_entry_wav_bytes(&parent, &bag_name, &idx_name, "IMA_BOOM").unwrap();
        assert!(wav_ima.starts_with(b"RIFF"));
        assert_eq!(&wav_ima[8..12], b"WAVE");
        assert_eq!(extra_ima.unwrap().2, 512);

        // Conflict Ask + KeepBoth duplicate
        let ask_res = insert_into_bag_unlocked(
            &parent,
            &bag_name,
            &idx_name,
            vec![sample_pcm_item("pcm_hit", 100)],
            ConflictPolicy::Ask,
            None,
        )
        .unwrap();
        assert_eq!(ask_res.status, "conflicts");
        assert_eq!(ask_res.conflicts.len(), 1);
        assert_eq!(ask_res.conflicts[0].suggested_suffix_name, "pcm_hit_2.wav");

        let raw_copy = read_bag_entry_raw(&parent, &bag_name, &idx_name, "pcm_hit.wav").unwrap();
        let dup_res = insert_into_bag_unlocked(
            &parent,
            &bag_name,
            &idx_name,
            vec![raw_copy],
            ConflictPolicy::KeepBoth,
            None,
        )
        .unwrap();
        assert_eq!(dup_res.status, "ok");
        assert_eq!(dup_res.created_names, vec!["pcm_hit_2.wav".to_string()]);

        // Rename
        let renamed =
            rename_bag_entry_unlocked(&parent, &bag_name, &idx_name, "pcm_hit_2.wav", "laser_01")
                .unwrap();
        assert_eq!(renamed, "laser_01.wav");

        // Delete
        let deleted = delete_bag_entries_unlocked(
            &parent,
            &bag_name,
            &idx_name,
            &["pcm_hit.wav".to_string()],
        )
        .unwrap();
        assert_eq!(deleted, 1);

        // Inject artificial trailing dead bytes into .bag, then compact
        let bag_path = dir.join(&bag_name);
        {
            let mut f = fs::OpenOptions::new().append(true).open(&bag_path).unwrap();
            f.write_all(&[0xAAu8; 256]).unwrap();
        }
        let summary_before = inspect_bag_summary(&parent, &bag_name).unwrap();
        assert_eq!(summary_before.dead_bytes, 256);

        let compacted = compact_bag_unlocked(&parent, &bag_name, &idx_name).unwrap();
        assert_eq!(compacted.dead_bytes, 0);
        assert_eq!(compacted.sound_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_bag_nested_inside_mix_roundtrip() {
        let dir = make_temp_dir("mix_nested_bag");
        let mix_path = dir.join("audio_pack.mix");
        create_empty_mix(
            &mix_path,
            &MixWriteOptions {
                game: MixGame::Yr,
                encrypted: false,
                checksum: true,
                include_lmd: true,
            },
        )
        .unwrap();

        let mix_parent = Location::Mix {
            root_path: mix_path.to_string_lossy().into_owned(),
            nested_chain: Vec::new(),
        };

        let (bag_name, idx_name) = create_bag_unlocked(&mix_parent, "audiomd").unwrap();
        assert_eq!(bag_name, "audiomd.bag");
        assert_eq!(idx_name, "audiomd.idx");

        let ins = insert_into_bag_unlocked(
            &mix_parent,
            &bag_name,
            &idx_name,
            vec![
                sample_pcm_item("unit_ok", 300),
                sample_ima_item("explosion", 1),
            ],
            ConflictPolicy::Overwrite,
            None,
        )
        .unwrap();
        assert_eq!(ins.status, "ok");
        assert_eq!(ins.transferred, 2);

        let (meta, entries) = list_bag(&mix_parent, &bag_name, &idx_name).unwrap();
        assert_eq!(meta.sound_count, 2);
        assert_eq!(meta.dead_bytes, 0);
        assert_eq!(entries.len(), 2);

        let renamed =
            rename_bag_entry_unlocked(&mix_parent, &bag_name, &idx_name, "unit_ok.wav", "ack_01")
                .unwrap();
        assert_eq!(renamed, "ack_01.wav");

        let (wav_bytes, _) =
            read_bag_entry_wav_bytes(&mix_parent, &bag_name, &idx_name, "ack_01.wav").unwrap();
        assert!(wav_bytes.starts_with(b"RIFF"));

        let del = delete_bag_entries_unlocked(
            &mix_parent,
            &bag_name,
            &idx_name,
            &["explosion.wav".to_string()],
        )
        .unwrap();
        assert_eq!(del, 1);

        let (meta_after, _) = list_bag(&mix_parent, &bag_name, &idx_name).unwrap();
        assert_eq!(meta_after.sound_count, 1);
        assert_eq!(meta_after.dead_bytes, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
