use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::mix::crypto::{
    blowfish_encrypt_ecb_in_place, encrypt_blowfish_key, generate_random_blowfish_key,
    WestwoodSha1, RSA_KEY_SOURCE_SIZE,
};
use crate::mix::gmd_data::lookup_name;
use crate::mix::hash::{compute_id, is_ts_family, lmd_id, LMD_NAME};
use crate::mix::lmd::build_lmd;
use crate::mix::reader::{
    parse_mix_window, resolve_nested_chain, ParsedMix, MIX_FLAG_CHECKSUM, MIX_FLAG_ENCRYPTED,
};
use crate::mix::{
    ConflictItem, ConflictPolicy, ItemResolution, MixGame, NestedMixStep, TransferResult,
};

const STREAM_BUF_SIZE: usize = 512 * 1024;
const SWAP_RETRY_COUNT: usize = 3;
const SWAP_RETRY_DELAY_MS: u64 = 100;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixWriteOptions {
    pub game: MixGame,
    pub encrypted: bool,
    pub checksum: bool,
    pub include_lmd: bool,
}

#[derive(Debug, Clone)]
pub enum InsertSource {
    DiskFile {
        path: PathBuf,
        target_name: String,
    },
    MixSlice {
        root_path: PathBuf,
        abs_offset: u64,
        size: u64,
        target_name: String,
        preserved_id: Option<u32>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateSpec {
    pub old_id: u32,
    #[allow(dead_code)]
    pub old_name: Option<String>,
    pub new_name: String,
}

#[derive(Debug, Clone)]
pub(crate) enum EntryPayload {
    FileSlice {
        path: PathBuf,
        offset: u64,
        size: u64,
    },
    WholeFile {
        path: PathBuf,
        size: u64,
    },
    Memory(Vec<u8>),
}

impl EntryPayload {
    pub(crate) fn size(&self) -> u64 {
        match self {
            EntryPayload::FileSlice { size, .. } => *size,
            EntryPayload::WholeFile { size, .. } => *size,
            EntryPayload::Memory(bytes) => bytes.len() as u64,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PlannedEntry {
    pub(crate) id: u32,
    pub(crate) name: Option<String>,
    pub(crate) payload: EntryPayload,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct LevelWriteSpec {
    pub(crate) game: MixGame,
    pub(crate) is_extended: bool,
    pub(crate) encrypted: bool,
    pub(crate) checksum: bool,
    pub(crate) include_lmd: bool,
    pub(crate) align_16: bool,
}

impl LevelWriteSpec {
    pub(crate) fn from_options(opts: &MixWriteOptions) -> Self {
        let is_extended = opts.game != MixGame::Td || opts.encrypted || opts.checksum;
        Self {
            game: opts.game,
            is_extended,
            encrypted: opts.encrypted,
            checksum: opts.checksum,
            include_lmd: opts.include_lmd,
            align_16: is_ts_family(opts.game),
        }
    }

    fn from_parsed(parsed: &ParsedMix, include_lmd: bool) -> Self {
        let is_extended = parsed.is_extended || parsed.is_encrypted || parsed.has_checksum;
        Self {
            game: parsed.game,
            is_extended,
            encrypted: parsed.is_encrypted,
            checksum: parsed.has_checksum,
            include_lmd,
            align_16: is_ts_family(parsed.game),
        }
    }
}

/// RAII temporary file guard — deletes the temporary file automatically on drop unless disarmed.
pub(crate) struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn disarm(mut self) -> PathBuf {
        self.armed = false;
        self.path.clone()
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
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
        fn GetDiskFreeSpaceExW(
            lpDirectoryName: *const u16,
            lpFreeBytesAvailableToCaller: *mut u64,
            lpTotalNumberOfBytes: *mut u64,
            lpTotalNumberOfFreeBytes: *mut u64,
        ) -> i32;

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

    pub fn disk_free_bytes(dir: &Path) -> Option<u64> {
        let wide = to_wide_nul(dir);
        let mut avail: u64 = 0;
        let mut total: u64 = 0;
        let mut free: u64 = 0;
        let ok = unsafe {
            GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free)
        };
        if ok != 0 {
            Some(avail)
        } else {
            None
        }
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

    pub fn disk_free_bytes(_dir: &Path) -> Option<u64> {
        None
    }

    pub fn replace_file(target: &Path, replacement: &Path, _backup: &Path) -> std::io::Result<()> {
        std::fs::rename(replacement, target)
    }

    pub fn is_lock_or_permission_error(err: &std::io::Error) -> bool {
        matches!(err.kind(), std::io::ErrorKind::PermissionDenied)
    }
}

/// Query free bytes available to the caller on the volume containing `dir`.
pub fn available_disk_space(dir: &Path) -> Option<u64> {
    let mut probe = if dir.is_file() {
        dir.parent().unwrap_or(dir)
    } else {
        dir
    };
    while !probe.exists() {
        match probe.parent() {
            Some(parent) if parent != probe => probe = parent,
            _ => return None,
        }
    }
    platform::disk_free_bytes(probe)
}

pub(crate) fn make_sibling_temp_path(target: &Path, tag: &str) -> PathBuf {
    let pid = std::process::id();
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = target
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive.mix".to_string());
    let temp_name = format!("{file_name}.{tag}.{pid}.{seq}");
    match target.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(temp_name),
        _ => PathBuf::from(temp_name),
    }
}

fn validate_entry_name(name: &str, reject_lmd: bool) -> AmeResult<String> {
    if name.is_empty() {
        return Err(AmeError::InvalidName("Entry name cannot be empty".into()));
    }
    if name == "." || name == ".." {
        return Err(AmeError::InvalidName(format!("Invalid entry name: '{name}'")));
    }
    if name
        .chars()
        .any(|c| c == '\0' || c == '/' || c == '\\' || (c as u32) < 0x20)
    {
        return Err(AmeError::InvalidName(format!(
            "Entry name contains illegal characters: '{name}'"
        )));
    }
    if reject_lmd && name.eq_ignore_ascii_case(LMD_NAME) {
        return Err(AmeError::InvalidName(
            "'local mix database.dat' is managed automatically by the MIX engine".into(),
        ));
    }
    Ok(name.to_string())
}

/// Generate a collision-free suffix name (`file_copy.ext`, `file_copy_2.ext`, ...) checking BOTH
/// existing lowercase filenames and existing MIX entry IDs.
pub fn suggest_suffix_name(
    existing_names_lower: &HashSet<String>,
    existing_ids: &HashSet<u32>,
    game: MixGame,
    base_name: &str,
) -> String {
    let (stem, ext) = match base_name.rfind('.') {
        Some(dot) if dot > 0 => (&base_name[..dot], &base_name[dot..]),
        _ => (base_name, ""),
    };

    for idx in 1u32..=100_000 {
        let candidate = if idx == 1 {
            format!("{stem}_copy{ext}")
        } else {
            format!("{stem}_copy_{idx}{ext}")
        };
        let cand_lower = candidate.to_ascii_lowercase();
        let cand_id = compute_id(game, &candidate);
        if !existing_names_lower.contains(&cand_lower) && !existing_ids.contains(&cand_id) {
            return candidate;
        }
    }

    format!("{stem}_copy_overflow{ext}")
}

fn check_disk_space(target_dir: &Path, needed_bytes: u64) -> AmeResult<()> {
    if let Some(available_bytes) = available_disk_space(target_dir) {
        if available_bytes < needed_bytes {
            return Err(AmeError::InsufficientSpace {
                needed_bytes,
                available_bytes,
            });
        }
    }
    Ok(())
}

/// Core Zero-RAM streaming MIX writer.
/// Writes header + sorted body + optional SHA-1 trailer into `dest_temp` using 512 KB buffers,
/// calls `sync_all()`, and verifies the written header before returning the exact file size.
pub(crate) fn write_mix_streaming(
    dest_temp: &Path,
    spec: &LevelWriteSpec,
    mut entries: Vec<PlannedEntry>,
    extra_lmd_names: &[String],
) -> AmeResult<u64> {
    let target_lmd_id = lmd_id(spec.game);
    // Strip any old LMD entry so we write at most one canonical LMD.
    entries.retain(|e| e.id != target_lmd_id);

    if spec.include_lmd {
        let mut lmd_names: Vec<String> = Vec::with_capacity(entries.len() + extra_lmd_names.len());
        for entry in &entries {
            if let Some(ref name) = entry.name {
                lmd_names.push(name.clone());
            } else if let Some(gmd_name) = lookup_name(spec.game, entry.id) {
                lmd_names.push(gmd_name.to_string());
            }
        }
        for extra in extra_lmd_names {
            let id = compute_id(spec.game, extra);
            if entries.iter().any(|e| e.id == id) {
                lmd_names.push(extra.clone());
            }
        }
        let lmd_bytes = build_lmd(spec.game, &lmd_names);
        entries.push(PlannedEntry {
            id: target_lmd_id,
            name: Some(LMD_NAME.to_string()),
            payload: EntryPayload::Memory(lmd_bytes),
        });
    }

    if entries.len() > u16::MAX as usize {
        return Err(AmeError::MixLimitExceeded(format!(
            "Archive has {} entries, exceeding MIX format maximum of {}",
            entries.len(),
            u16::MAX
        )));
    }

    // STRICT signed i32 ascending sort — required by Westwood MIX binary search!
    entries.sort_by_key(|e| e.id as i32);

    // Compute relative offsets and validate 32-bit body limit in u64 arithmetic.
    let mut offsets: Vec<u32> = Vec::with_capacity(entries.len());
    let mut cursor: u64 = 0;
    for entry in &entries {
        if spec.align_16 {
            cursor = (cursor + 15) & !15;
        }
        let sz = entry.payload.size();
        let end = cursor.checked_add(sz).ok_or_else(|| {
            AmeError::MixLimitExceeded("MIX archive body size overflowed u64".into())
        })?;
        if end > u32::MAX as u64 {
            return Err(AmeError::MixLimitExceeded(format!(
                "MIX archive body ({end} bytes) exceeds 4 GiB (u32::MAX) format limit"
            )));
        }
        offsets.push(cursor as u32);
        cursor = end;
    }

    let data_size: u64 = cursor;
    let c_files = entries.len();
    let index_len = c_files * 12;

    let is_extended = spec.is_extended || spec.encrypted || spec.checksum;
    let header_size: u64 = if !is_extended {
        6 + index_len as u64
    } else if !spec.encrypted {
        10 + index_len as u64
    } else {
        4 + RSA_KEY_SOURCE_SIZE as u64 + ((6 + index_len + 7) & !7) as u64
    };

    let trailer_size: u64 = if spec.checksum { 20 } else { 0 };
    let total_output_size = header_size + data_size + trailer_size;

    if let Some(parent) = dest_temp.parent() {
        check_disk_space(parent, total_output_size)?;
    }

    // Build header bytes (plain or RSA + Blowfish-ECB encrypted)
    let mut header_bytes = Vec::with_capacity(header_size as usize);
    let mut file_header_and_index = Vec::with_capacity(6 + index_len + 7);
    file_header_and_index.extend_from_slice(&(c_files as u16).to_le_bytes());
    file_header_and_index.extend_from_slice(&(data_size as u32).to_le_bytes());
    for (entry, &ofs) in entries.iter().zip(offsets.iter()) {
        file_header_and_index.extend_from_slice(&entry.id.to_le_bytes());
        file_header_and_index.extend_from_slice(&ofs.to_le_bytes());
        file_header_and_index.extend_from_slice(&(entry.payload.size() as u32).to_le_bytes());
    }

    if !is_extended {
        header_bytes.extend_from_slice(&file_header_and_index);
    } else if !spec.encrypted {
        let flags: u32 = if spec.checksum { MIX_FLAG_CHECKSUM } else { 0 };
        header_bytes.extend_from_slice(&flags.to_le_bytes());
        header_bytes.extend_from_slice(&file_header_and_index);
    } else {
        let flags: u32 =
            MIX_FLAG_ENCRYPTED | if spec.checksum { MIX_FLAG_CHECKSUM } else { 0 };
        let bf_key = generate_random_blowfish_key()?;
        let key_source = encrypt_blowfish_key(&bf_key);
        let pad_len = (8 - (file_header_and_index.len() % 8)) % 8;
        file_header_and_index.resize(file_header_and_index.len() + pad_len, 0u8);
        blowfish_encrypt_ecb_in_place(&bf_key, &mut file_header_and_index)?;

        header_bytes.extend_from_slice(&flags.to_le_bytes());
        header_bytes.extend_from_slice(&key_source);
        header_bytes.extend_from_slice(&file_header_and_index);
    }
    debug_assert_eq!(header_bytes.len() as u64, header_size);

    // Stream write to dest_temp using 512 KB buffers and streaming SHA-1 calculation.
    {
        let out_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dest_temp)?;
        let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, out_file);
        writer.write_all(&header_bytes)?;

        let mut hasher = spec.checksum.then(|| WestwoodSha1::with_expected_len(data_size));
        let mut copy_buf = vec![0u8; STREAM_BUF_SIZE];
        let mut cached_src: Option<(PathBuf, File)> = None;
        let zeros = [0u8; 16];
        let mut written_body: u64 = 0;

        for (entry, &target_ofs) in entries.iter().zip(offsets.iter()) {
            let target_ofs_u64 = target_ofs as u64;
            if target_ofs_u64 > written_body {
                let mut pad = (target_ofs_u64 - written_body) as usize;
                while pad > 0 {
                    let step = pad.min(zeros.len());
                    writer.write_all(&zeros[..step])?;
                    if let Some(ref mut h) = hasher {
                        h.update(&zeros[..step]);
                    }
                    written_body += step as u64;
                    pad -= step;
                }
            }

            match &entry.payload {
                EntryPayload::Memory(bytes) => {
                    if !bytes.is_empty() {
                        writer.write_all(bytes)?;
                        if let Some(ref mut h) = hasher {
                            h.update(bytes);
                        }
                        written_body += bytes.len() as u64;
                    }
                }
                EntryPayload::FileSlice { path, offset, size } => {
                    let src_file = get_or_open_cached(&mut cached_src, path)?;
                    src_file.seek(SeekFrom::Start(*offset))?;
                    stream_copy_exact(src_file, &mut writer, &mut hasher, &mut copy_buf, *size)?;
                    written_body += *size;
                }
                EntryPayload::WholeFile { path, size } => {
                    let mut src_file = File::open(path)?;
                    stream_copy_exact(
                        &mut src_file,
                        &mut writer,
                        &mut hasher,
                        &mut copy_buf,
                        *size,
                    )?;
                    written_body += *size;
                }
            }
        }

        if written_body != data_size {
            return Err(AmeError::Io(format!(
                "Internal streaming write mismatch: wrote {written_body} bytes, expected {data_size}"
            )));
        }

        if let Some(h) = hasher {
            let digest = h.finalize();
            writer.write_all(&digest)?;
        }

        writer.flush()?;
        let inner = writer
            .into_inner()
            .map_err(|e| AmeError::Io(e.into_error().to_string()))?;
        inner.sync_all()?;
    }

    // Post-write verification on .ame-tmp before touching the original archive.
    {
        let mut verify_file = File::open(dest_temp)?;
        let actual_len = verify_file.metadata()?.len();
        if actual_len != total_output_size {
            return Err(AmeError::Io(format!(
                "Post-write verification failed: file size {actual_len} != expected {total_output_size}"
            )));
        }
        let verified = parse_mix_window(&mut verify_file, 0, actual_len)?;
        if verified.entries.len() != c_files
            || verified.data_size != data_size
            || verified.is_encrypted != spec.encrypted
            || verified.has_checksum != spec.checksum
            || !verified.warnings.is_empty()
        {
            return Err(AmeError::MixFormat(
                "Post-write MIX header verification failed on temporary file".into(),
            ));
        }
    }

    Ok(total_output_size)
}

fn get_or_open_cached<'a>(
    cache: &'a mut Option<(PathBuf, File)>,
    path: &Path,
) -> AmeResult<&'a mut File> {
    let needs_reopen = match cache {
        Some((ref cached_path, _)) => cached_path.as_path() != path,
        None => true,
    };
    if needs_reopen {
        let f = File::open(path)?;
        *cache = Some((path.to_path_buf(), f));
    }
    Ok(&mut cache.as_mut().expect("cache populated").1)
}

fn stream_copy_exact(
    src: &mut File,
    dst: &mut BufWriter<File>,
    hasher: &mut Option<WestwoodSha1>,
    buf: &mut [u8],
    mut remaining: u64,
) -> AmeResult<()> {
    while remaining > 0 {
        let chunk = (remaining as usize).min(buf.len());
        src.read_exact(&mut buf[..chunk])?;
        dst.write_all(&buf[..chunk])?;
        if let Some(ref mut h) = hasher {
            h.update(&buf[..chunk]);
        }
        remaining -= chunk as u64;
    }
    Ok(())
}

/// Windows `ReplaceFileW` atomic swap with backup and 3 retries (~300ms).
/// On lock/read-only failure, disarms `temp_guard` and returns `TransferResult { status: "swapLocked" }`.
pub(crate) fn atomic_swap_with_guard(
    temp_guard: TempFileGuard,
    target: &Path,
    transferred: usize,
    skipped: usize,
    created_names: Vec<String>,
) -> AmeResult<TransferResult> {
    if !target.exists() {
        std::fs::rename(temp_guard.path(), target)?;
        let _ = temp_guard.disarm();
        return Ok(TransferResult::ok(transferred, skipped, created_names));
    }

    let backup_path = make_sibling_temp_path(target, "ame-bak");
    let mut last_err: Option<std::io::Error> = None;

    for attempt in 0..SWAP_RETRY_COUNT {
        match platform::replace_file(target, temp_guard.path(), &backup_path) {
            Ok(()) => {
                let _ = temp_guard.disarm();
                let _ = std::fs::remove_file(&backup_path);
                return Ok(TransferResult::ok(transferred, skipped, created_names));
            }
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

    let err = last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "Unknown file replace error")
    });
    // Clean up any leftover empty backup file without touching the pending temp file or target.
    if backup_path.exists() && target.exists() {
        let _ = std::fs::remove_file(&backup_path);
    }

    if platform::is_lock_or_permission_error(&err) {
        let pending_path = temp_guard.disarm();
        return Ok(TransferResult::swap_locked(
            pending_path.to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
            err.to_string(),
        ));
    }

    Err(AmeError::Io(format!(
        "Failed to replace '{}': {err}",
        target.display()
    )))
}

/// Convert an existing `ParsedMix`'s entries into `PlannedEntry` slices pointing into `root_path`.
fn existing_entries_as_planned(root_path: &Path, parsed: &ParsedMix) -> Vec<PlannedEntry> {
    let mut out = Vec::with_capacity(parsed.entries.len());
    for entry in &parsed.entries {
        let name = parsed.lmd_names.get(&entry.id).cloned().or_else(|| {
            if parsed.has_lmd && entry.id == lmd_id(parsed.game) {
                Some(LMD_NAME.to_string())
            } else {
                lookup_name(parsed.game, entry.id).map(|s| s.to_string())
            }
        });
        out.push(PlannedEntry {
            id: entry.id,
            name,
            payload: EntryPayload::FileSlice {
                path: root_path.to_path_buf(),
                offset: parsed.entry_abs_offset(entry),
                size: entry.size as u64,
            },
        });
    }
    out
}

/// Rewrite bottom-up from the deepest nested level `k` back up to `root_path`,
/// verifying each level and cleaning up intermediate temps immediately after propagation,
/// then atomically swapping the final root temp into `root_path`.
fn rewrite_chain_and_swap(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    chain: &[ParsedMix],
    deepest_spec: LevelWriteSpec,
    deepest_entries: Vec<PlannedEntry>,
    deepest_extra_lmd: &[String],
    transferred: usize,
    skipped: usize,
    created_names: Vec<String>,
) -> AmeResult<TransferResult> {
    debug_assert_eq!(chain.len(), nested_chain.len() + 1);

    // Pre-flight disk space estimate: at peak during nested rewrite we need roughly
    // the new root archive plus the largest intermediate child temp file.
    if let Some(parent_dir) = root_path.parent() {
        let deepest_body_est: u64 = deepest_entries.iter().map(|e| e.payload.size()).sum();
        let root_est = chain[0].window_size.saturating_add(deepest_body_est);
        check_disk_space(parent_dir, root_est)?;
    }

    if nested_chain.is_empty() {
        let root_temp = TempFileGuard::new(make_sibling_temp_path(root_path, "ame-tmp"));
        write_mix_streaming(
            root_temp.path(),
            &deepest_spec,
            deepest_entries,
            deepest_extra_lmd,
        )?;
        return atomic_swap_with_guard(root_temp, root_path, transferred, skipped, created_names);
    }

    // Write deepest nested MIX first into an intermediate temp file.
    let deepest_idx = nested_chain.len();
    let mut child_guard = TempFileGuard::new(make_sibling_temp_path(
        root_path,
        &format!("ame-tmp-n{deepest_idx}"),
    ));
    let mut child_size = write_mix_streaming(
        child_guard.path(),
        &deepest_spec,
        deepest_entries,
        deepest_extra_lmd,
    )?;

    // Bubble up through ancestors lvl = (k-1) down to 0, preserving each ancestor's exact header/crypto/LMD!
    for lvl in (0..deepest_idx).rev() {
        let parent_parsed = &chain[lvl];
        let step = &nested_chain[lvl];
        let mut parent_entries = existing_entries_as_planned(root_path, parent_parsed);

        let mut replaced = false;
        for entry in &mut parent_entries {
            if entry.id == step.id {
                entry.payload = EntryPayload::WholeFile {
                    path: child_guard.path().to_path_buf(),
                    size: child_size,
                };
                if entry.name.is_none() && !step.name.starts_with("0x") {
                    entry.name = Some(step.name.clone());
                }
                replaced = true;
                break;
            }
        }
        if !replaced {
            return Err(AmeError::NotFound(format!(
                "Parent MIX entry '{}' (0x{:08X}) disappeared during nested rewrite",
                step.name, step.id
            )));
        }

        let parent_spec = LevelWriteSpec::from_parsed(parent_parsed, parent_parsed.has_lmd);
        let tag = if lvl == 0 {
            "ame-tmp".to_string()
        } else {
            format!("ame-tmp-n{lvl}")
        };
        let next_guard = TempFileGuard::new(make_sibling_temp_path(root_path, &tag));
        let next_size = write_mix_streaming(
            next_guard.path(),
            &parent_spec,
            parent_entries,
            &parent_parsed.lmd_raw_names,
        )?;

        // Drop previous child temp guard immediately to reclaim disk space.
        drop(child_guard);
        child_guard = next_guard;
        child_size = next_size;
    }

    atomic_swap_with_guard(child_guard, root_path, transferred, skipped, created_names)
}

/// Create a new empty MIX archive at `dest_path` using atomic temp-file write + verification.
pub fn create_empty_mix(dest_path: &Path, opts: &MixWriteOptions) -> AmeResult<()> {
    if dest_path.exists() {
        return Err(AmeError::AlreadyExists(dest_path.to_string_lossy().into_owned()));
    }
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(AmeError::InvalidPath(format!(
                "Destination directory does not exist: {}",
                parent.display()
            )));
        }
    }

    let spec = LevelWriteSpec::from_options(opts);
    let temp_guard = TempFileGuard::new(make_sibling_temp_path(dest_path, "ame-tmp"));
    write_mix_streaming(temp_guard.path(), &spec, Vec::new(), &[])?;
    std::fs::rename(temp_guard.path(), dest_path)?;
    let _ = temp_guard.disarm();
    Ok(())
}

/// Insert one or more files (from disk or slices of another MIX) into a root or nested MIX archive.
/// Supports `ConflictPolicy::{Ask, Overwrite, Skip, KeepBoth}` and per-item `ItemResolution`.
pub fn insert_into_mix(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    sources: Vec<InsertSource>,
    conflict_policy: ConflictPolicy,
    resolutions: Option<&[ItemResolution]>,
) -> AmeResult<TransferResult> {
    if sources.is_empty() {
        return Ok(TransferResult::ok(0, 0, Vec::new()));
    }

    // Pre-validate all sources and measure file sizes without holding handles open.
    struct PreparedSource {
        src_idx: usize,
        source_name: String,
        preserved_id: Option<u32>,
        payload: EntryPayload,
    }
    let mut prepared: Vec<PreparedSource> = Vec::with_capacity(sources.len());
    let mut skipped_lmd: usize = 0;
    for (src_idx, src) in sources.into_iter().enumerate() {
        match src {
            InsertSource::DiskFile { path, target_name } => {
                let valid_name = validate_entry_name(&target_name, false)?;
                if valid_name.eq_ignore_ascii_case(LMD_NAME) {
                    skipped_lmd += 1;
                    continue;
                }
                let meta = std::fs::metadata(&path).map_err(|e| {
                    AmeError::Io(format!("Cannot read source file '{}': {e}", path.display()))
                })?;
                if !meta.is_file() {
                    return Err(AmeError::InvalidPath(format!(
                        "Source is not a regular file: {}",
                        path.display()
                    )));
                }
                prepared.push(PreparedSource {
                    src_idx,
                    source_name: valid_name,
                    preserved_id: None,
                    payload: EntryPayload::WholeFile {
                        path,
                        size: meta.len(),
                    },
                });
            }
            InsertSource::MixSlice {
                root_path: src_root,
                abs_offset,
                size,
                target_name,
                preserved_id,
            } => {
                if let Some(raw_id) = preserved_id {
                    let display_name = if target_name.trim().is_empty() {
                        format!("0x{raw_id:08X}")
                    } else {
                        target_name
                    };
                    prepared.push(PreparedSource {
                        src_idx,
                        source_name: display_name,
                        preserved_id: Some(raw_id),
                        payload: EntryPayload::FileSlice {
                            path: src_root,
                            offset: abs_offset,
                            size,
                        },
                    });
                } else {
                    let valid_name = validate_entry_name(&target_name, false)?;
                    if valid_name.eq_ignore_ascii_case(LMD_NAME) {
                        skipped_lmd += 1;
                        continue;
                    }
                    prepared.push(PreparedSource {
                        src_idx,
                        source_name: valid_name,
                        preserved_id: None,
                        payload: EntryPayload::FileSlice {
                            path: src_root,
                            offset: abs_offset,
                            size,
                        },
                    });
                }
            }
        }
    }

    if prepared.is_empty() {
        return Ok(TransferResult::ok(0, skipped_lmd, Vec::new()));
    }

    let chain = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        resolve_nested_chain(&mut file, root_size, nested_chain)?
    };
    let target = chain.last().expect("chain non-empty");
    let game = target.game;

    let mut planned = existing_entries_as_planned(root_path, target);
    let mut id_to_info: HashMap<u32, (String, bool, u64)> = HashMap::with_capacity(planned.len());
    let mut existing_names_lower: HashSet<String> = HashSet::with_capacity(planned.len());
    let mut existing_ids: HashSet<u32> = HashSet::with_capacity(planned.len());

    for entry in &target.entries {
        let (resolved_name, known) = target.resolve_name(entry.id, None);
        if known {
            existing_names_lower.insert(resolved_name.to_ascii_lowercase());
        }
        existing_ids.insert(entry.id);
        id_to_info.insert(entry.id, (resolved_name, known, entry.size as u64));
    }

    let res_map: HashMap<String, &ItemResolution> = resolutions
        .map(|slice| {
            slice
                .iter()
                .map(|r| (r.source_name.to_ascii_lowercase(), r))
                .collect()
        })
        .unwrap_or_default();

    let mut conflicts: Vec<ConflictItem> = Vec::new();
    let mut actions: Vec<(usize, u32, Option<String>, EntryPayload)> =
        Vec::with_capacity(prepared.len());
    let mut skipped: usize = skipped_lmd;

    // First pass: detect conflicts & validate resolutions.
    for item in prepared {
        let (base_id, is_preserved_unknown) = match item.preserved_id {
            Some(raw_id) => (raw_id, true),
            None => (compute_id(game, &item.source_name), false),
        };
        let base_lower = item.source_name.to_ascii_lowercase();

        if let Some((existing_name, existing_known, existing_size)) = id_to_info.get(&base_id).cloned()
        {
            // True hash collision: two DIFFERENT known filenames hash to the same 32-bit ID!
            if !is_preserved_unknown
                && existing_known
                && !existing_name.eq_ignore_ascii_case(&item.source_name)
            {
                return Err(AmeError::HashCollision {
                    name: item.source_name,
                    id_hex: format!("{base_id:08X}"),
                    existing: existing_name,
                });
            }

            // Same-name or unknown-ID conflict
            let chosen_action: Option<(&str, Option<&str>)> =
                res_map.get(&base_lower).map(|r| (r.action.as_str(), r.custom_name.as_deref()));

            match chosen_action {
                Some(("overwrite", _)) => {
                    let action_name = if is_preserved_unknown {
                        None
                    } else {
                        Some(item.source_name)
                    };
                    actions.push((item.src_idx, base_id, action_name, item.payload));
                }
                Some(("skip", _)) => {
                    skipped += 1;
                }
                Some(("keepBoth", custom)) => {
                    let chosen_name = match custom.filter(|s| !s.is_empty()) {
                        Some(c) => {
                            let valid = validate_entry_name(c, true)?;
                            let cid = compute_id(game, &valid);
                            if let Some((ex_name, ex_known, _)) = id_to_info.get(&cid) {
                                if *ex_known && ex_name.eq_ignore_ascii_case(&valid) {
                                    return Err(AmeError::AlreadyExists(valid));
                                }
                                return Err(AmeError::HashCollision {
                                    name: valid,
                                    id_hex: format!("{cid:08X}"),
                                    existing: ex_name.clone(),
                                });
                            }
                            valid
                        }
                        None => suggest_suffix_name(
                            &existing_names_lower,
                            &existing_ids,
                            game,
                            &item.source_name,
                        ),
                    };
                    let new_id = compute_id(game, &chosen_name);
                    existing_names_lower.insert(chosen_name.to_ascii_lowercase());
                    existing_ids.insert(new_id);
                    id_to_info.insert(
                        new_id,
                        (chosen_name.clone(), true, item.payload.size()),
                    );
                    actions.push((item.src_idx, new_id, Some(chosen_name), item.payload));
                }
                Some((other, _)) => {
                    return Err(AmeError::InvalidName(format!(
                        "Unknown conflict resolution action: '{other}'"
                    )));
                }
                None => match conflict_policy {
                    ConflictPolicy::Ask => {
                        let suggested = suggest_suffix_name(
                            &existing_names_lower,
                            &existing_ids,
                            game,
                            &item.source_name,
                        );
                        conflicts.push(ConflictItem {
                            source_name: item.source_name,
                            suggested_suffix_name: suggested,
                            existing_size,
                            source_size: item.payload.size(),
                            is_unknown_id: !existing_known || is_preserved_unknown,
                        });
                    }
                    ConflictPolicy::Overwrite => {
                        let action_name = if is_preserved_unknown {
                            None
                        } else {
                            Some(item.source_name)
                        };
                        actions.push((item.src_idx, base_id, action_name, item.payload));
                    }
                    ConflictPolicy::Skip => {
                        skipped += 1;
                    }
                    ConflictPolicy::KeepBoth => {
                        let chosen_name = suggest_suffix_name(
                            &existing_names_lower,
                            &existing_ids,
                            game,
                            &item.source_name,
                        );
                        let new_id = compute_id(game, &chosen_name);
                        existing_names_lower.insert(chosen_name.to_ascii_lowercase());
                        existing_ids.insert(new_id);
                        id_to_info.insert(
                            new_id,
                            (chosen_name.clone(), true, item.payload.size()),
                        );
                        actions.push((item.src_idx, new_id, Some(chosen_name), item.payload));
                    }
                },
            }
        } else if is_preserved_unknown {
            existing_ids.insert(base_id);
            id_to_info.insert(
                base_id,
                (format!("0x{base_id:08X}"), false, item.payload.size()),
            );
            actions.push((item.src_idx, base_id, None, item.payload));
        } else {
            existing_names_lower.insert(base_lower);
            existing_ids.insert(base_id);
            id_to_info.insert(
                base_id,
                (item.source_name.clone(), true, item.payload.size()),
            );
            actions.push((item.src_idx, base_id, Some(item.source_name), item.payload));
        }
    }

    if !conflicts.is_empty() {
        return Ok(TransferResult::conflicts(conflicts));
    }

    let mut created_names: Vec<String> = Vec::with_capacity(actions.len());
    let mut transferred_indices: Vec<usize> = Vec::with_capacity(actions.len());
    let mut needs_lmd = target.has_lmd;

    for (src_idx, id, name_opt, payload) in actions {
        if name_opt.is_some() && lookup_name(game, id).is_none() {
            needs_lmd = true;
        }
        if let Some(existing) = planned.iter_mut().find(|e| e.id == id) {
            if let Some(ref name) = name_opt {
                existing.name = Some(name.clone());
            }
            existing.payload = payload;
        } else {
            planned.push(PlannedEntry {
                id,
                name: name_opt.clone(),
                payload,
            });
        }
        created_names.push(name_opt.unwrap_or_else(|| format!("0x{id:08X}")));
        transferred_indices.push(src_idx);
    }

    if created_names.is_empty() {
        return Ok(TransferResult::ok(0, skipped, Vec::new()));
    }

    let transferred = created_names.len();
    let spec = LevelWriteSpec::from_parsed(target, needs_lmd);
    let mut res = rewrite_chain_and_swap(
        root_path,
        nested_chain,
        &chain,
        spec,
        planned,
        &target.lmd_raw_names,
        transferred,
        skipped,
        created_names,
    )?;
    if res.status == "ok" {
        res.transferred_source_indices = transferred_indices;
    }
    Ok(res)
}

/// Delete one or more entries by ID from a root or nested MIX archive.
pub fn delete_from_mix(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    ids: &[u32],
) -> AmeResult<TransferResult> {
    if ids.is_empty() {
        return Ok(TransferResult::ok(0, 0, Vec::new()));
    }

    let chain = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        resolve_nested_chain(&mut file, root_size, nested_chain)?
    };
    let target = chain.last().expect("chain non-empty");

    let delete_set: HashSet<u32> = ids.iter().copied().collect();
    let mut planned = existing_entries_as_planned(root_path, target);
    let before = planned.len();
    planned.retain(|e| !delete_set.contains(&e.id));
    let removed = before - planned.len();

    if removed == 0 {
        return Err(AmeError::NotFound(
            "None of the specified entry IDs were found in the MIX archive".into(),
        ));
    }

    // If the user explicitly deleted LMD itself, do not automatically regenerate it.
    let target_lmd_id = lmd_id(target.game);
    let keep_lmd = target.has_lmd && !delete_set.contains(&target_lmd_id);
    let spec = LevelWriteSpec::from_parsed(target, keep_lmd);

    rewrite_chain_and_swap(
        root_path,
        nested_chain,
        &chain,
        spec,
        planned,
        &target.lmd_raw_names,
        removed,
        0,
        Vec::new(),
    )
}

/// Rename an entry inside a root or nested MIX archive (recomputing its MIX ID and updating LMD).
pub fn rename_in_mix(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    old_id: u32,
    _old_name: Option<&str>,
    new_name: &str,
) -> AmeResult<TransferResult> {
    let valid_new = validate_entry_name(new_name, true)?;

    let chain = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        resolve_nested_chain(&mut file, root_size, nested_chain)?
    };
    let target = chain.last().expect("chain non-empty");
    let game = target.game;

    let mut planned = existing_entries_as_planned(root_path, target);
    let entry_idx = planned
        .iter()
        .position(|e| e.id == old_id)
        .ok_or_else(|| AmeError::NotFound(format!("Entry 0x{old_id:08X} not found in MIX")))?;

    let new_id = compute_id(game, &valid_new);
    if new_id != old_id {
        if let Some(other) = planned.iter().find(|e| e.id == new_id) {
            let (other_name, other_known) = target.resolve_name(other.id, None);
            if other_known && other_name.eq_ignore_ascii_case(&valid_new) {
                return Err(AmeError::AlreadyExists(valid_new));
            }
            return Err(AmeError::HashCollision {
                name: valid_new,
                id_hex: format!("{new_id:08X}"),
                existing: other_name,
            });
        }
    }

    planned[entry_idx].id = new_id;
    planned[entry_idx].name = Some(valid_new.clone());

    let needs_lmd = target.has_lmd || lookup_name(game, new_id).is_none();
    let spec = LevelWriteSpec::from_parsed(target, needs_lmd);

    // Filter out old name from extra LMD names so it doesn't linger under the old ID.
    let filtered_lmd: Vec<String> = target
        .lmd_raw_names
        .iter()
        .filter(|n| compute_id(game, n) != old_id)
        .cloned()
        .collect();

    rewrite_chain_and_swap(
        root_path,
        nested_chain,
        &chain,
        spec,
        planned,
        &filtered_lmd,
        1,
        0,
        vec![valid_new],
    )
}

/// Duplicate one or more entries inside a root or nested MIX archive under new names.
pub fn duplicate_in_mix(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    specs: &[DuplicateSpec],
) -> AmeResult<TransferResult> {
    if specs.is_empty() {
        return Ok(TransferResult::ok(0, 0, Vec::new()));
    }

    let chain = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        resolve_nested_chain(&mut file, root_size, nested_chain)?
    };
    let target = chain.last().expect("chain non-empty");
    let game = target.game;

    let mut planned = existing_entries_as_planned(root_path, target);
    let mut id_to_name: HashMap<u32, (String, bool)> = HashMap::with_capacity(planned.len());
    for entry in &target.entries {
        id_to_name.insert(entry.id, target.resolve_name(entry.id, None));
    }

    let mut created_names: Vec<String> = Vec::with_capacity(specs.len());
    let mut needs_lmd = target.has_lmd;

    for dup in specs {
        let valid_new = validate_entry_name(&dup.new_name, true)?;
        let src_entry = target.find_entry(dup.old_id).ok_or_else(|| {
            AmeError::NotFound(format!(
                "Source entry 0x{:08X} not found for duplication",
                dup.old_id
            ))
        })?;

        let new_id = compute_id(game, &valid_new);
        if let Some((existing_name, existing_known)) = id_to_name.get(&new_id) {
            if *existing_known && existing_name.eq_ignore_ascii_case(&valid_new) {
                return Err(AmeError::AlreadyExists(valid_new));
            }
            return Err(AmeError::HashCollision {
                name: valid_new,
                id_hex: format!("{new_id:08X}"),
                existing: existing_name.clone(),
            });
        }

        if lookup_name(game, new_id).is_none() {
            needs_lmd = true;
        }

        id_to_name.insert(new_id, (valid_new.clone(), true));
        planned.push(PlannedEntry {
            id: new_id,
            name: Some(valid_new.clone()),
            payload: EntryPayload::FileSlice {
                path: root_path.to_path_buf(),
                offset: target.entry_abs_offset(src_entry),
                size: src_entry.size as u64,
            },
        });
        created_names.push(valid_new);
    }

    let transferred = created_names.len();
    let spec = LevelWriteSpec::from_parsed(target, needs_lmd);

    rewrite_chain_and_swap(
        root_path,
        nested_chain,
        &chain,
        spec,
        planned,
        &target.lmd_raw_names,
        transferred,
        0,
        created_names,
    )
}

/// Update MIX properties (game hash family, encryption, SHA-1 checksum, LMD presence) and compact.
pub fn update_mix_options(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    opts: &MixWriteOptions,
) -> AmeResult<TransferResult> {
    let chain = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        resolve_nested_chain(&mut file, root_size, nested_chain)?
    };
    let target = chain.last().expect("chain non-empty");
    let old_lmd_id = lmd_id(target.game);
    let hash_family_changed = is_ts_family(target.game) != is_ts_family(opts.game);

    let mut planned: Vec<PlannedEntry> = Vec::with_capacity(target.entries.len());
    let mut seen_ids: HashMap<u32, String> = HashMap::with_capacity(target.entries.len());

    for entry in &target.entries {
        // Skip existing LMD entry; `write_mix_streaming` rebuilds it if `opts.include_lmd == true`.
        if target.has_lmd && entry.id == old_lmd_id {
            continue;
        }
        let (resolved_name, known) = target.resolve_name(entry.id, None);
        let new_id = if hash_family_changed && known {
            compute_id(opts.game, &resolved_name)
        } else {
            entry.id
        };

        if let Some(existing) = seen_ids.get(&new_id) {
            return Err(AmeError::HashCollision {
                name: resolved_name,
                id_hex: format!("{new_id:08X}"),
                existing: existing.clone(),
            });
        }
        seen_ids.insert(new_id, resolved_name.clone());

        planned.push(PlannedEntry {
            id: new_id,
            name: if known { Some(resolved_name) } else { None },
            payload: EntryPayload::FileSlice {
                path: root_path.to_path_buf(),
                offset: target.entry_abs_offset(entry),
                size: entry.size as u64,
            },
        });
    }

    let entry_count = planned.len();
    let spec = LevelWriteSpec::from_options(opts);

    rewrite_chain_and_swap(
        root_path,
        nested_chain,
        &chain,
        spec,
        planned,
        &target.lmd_raw_names,
        entry_count,
        0,
        Vec::new(),
    )
}

/// Retry replacing `target` with a previously disarmed `pending_temp` file from a `swapLocked` result.
pub fn retry_atomic_swap(pending_temp: &Path, target: &Path) -> AmeResult<TransferResult> {
    if !pending_temp.exists() {
        return Err(AmeError::NotFound(format!(
            "Pending temporary archive no longer exists: {}",
            pending_temp.display()
        )));
    }
    // Wrap in an UNARMED-on-failure guard by re-creating a guard and letting `atomic_swap_with_guard`
    // disarm it on lock error so the user never loses the pending temp on repeated retry!
    let guard = TempFileGuard::new(pending_temp.to_path_buf());
    atomic_swap_with_guard(guard, target, 1, 0, Vec::new())
}

/// Save a pending temporary archive to an alternate destination path chosen by the user.
pub fn save_pending_as_copy(pending_temp: &Path, dest: &Path) -> AmeResult<String> {
    if !pending_temp.exists() {
        return Err(AmeError::NotFound(format!(
            "Pending temporary archive no longer exists: {}",
            pending_temp.display()
        )));
    }
    if dest == pending_temp {
        return Ok(dest.to_string_lossy().into_owned());
    }

    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(AmeError::InvalidPath(format!(
                "Destination directory does not exist: {}",
                parent.display()
            )));
        }
    }

    // Fast path: atomic rename if on the same volume and destination does not exist.
    if !dest.exists() && std::fs::rename(pending_temp, dest).is_ok() {
        return Ok(dest.to_string_lossy().into_owned());
    }

    // Cross-volume or overwrite path: stream-copy in 512 KB chunks, fsync, then remove temp.
    let size = std::fs::metadata(pending_temp)?.len();
    if let Some(parent) = dest.parent() {
        check_disk_space(parent, size)?;
    }

    {
        let mut src = File::open(pending_temp)?;
        let dst_file = File::create(dest)?;
        let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, dst_file);
        let mut buf = vec![0u8; STREAM_BUF_SIZE];
        let mut no_hash = None;
        stream_copy_exact(&mut src, &mut writer, &mut no_hash, &mut buf, size)?;
        writer.flush()?;
        let inner = writer
            .into_inner()
            .map_err(|e| AmeError::Io(e.into_error().to_string()))?;
        inner.sync_all()?;
    }

    let _ = std::fs::remove_file(pending_temp);
    Ok(dest.to_string_lossy().into_owned())
}

/// Discard a pending temporary archive after the user cancels a `swapLocked` recovery prompt.
pub fn cancel_pending_swap(pending_temp: &Path) -> AmeResult<()> {
    if pending_temp.exists() {
        std::fs::remove_file(pending_temp)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::reader::{
        extract_mix_entry_to_writer, is_likely_mix_file, list_mix, verify_mix_checksum,
    };

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ame_mix_test_{label}_{}_{seq}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("create test temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_sample_file(dir: &Path, name: &str, data: &[u8]) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, data).expect("write sample file");
        p
    }

    #[test]
    fn td_plain_encrypted_checksum_and_signed_sort_roundtrip() {
        let td_dir = TestDir::new("formats");

        // TD plain MIX (no flags, no encryption, no checksum).
        let td_mix = td_dir.path().join("td_plain.mix");
        create_empty_mix(
            &td_mix,
            &MixWriteOptions {
                game: MixGame::Td,
                encrypted: false,
                checksum: false,
                include_lmd: false,
            },
        )
        .expect("create TD mix");

        let f1 = write_sample_file(td_dir.path(), "conquer.mix", b"TD_CONQUER_PAYLOAD");
        let f2 = write_sample_file(td_dir.path(), "rules.ini", b"[General]\r\nTest=1\r\n");
        let f3 = write_sample_file(td_dir.path(), "oblimake.shp", b"POSITIVE_SIGNED_ID");

        let res = insert_into_mix(
            &td_mix,
            &[],
            vec![
                InsertSource::DiskFile {
                    path: f1,
                    target_name: "conquer.mix".into(),
                },
                InsertSource::DiskFile {
                    path: f2,
                    target_name: "rules.ini".into(),
                },
                InsertSource::DiskFile {
                    path: f3,
                    target_name: "oblimake.shp".into(),
                },
            ],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("insert into TD mix");
        assert_eq!(res.status, "ok");
        assert_eq!(res.transferred, 3);
        assert!(is_likely_mix_file(&td_mix));

        // Verify strict signed i32 ascending order directly in raw file bytes!
        let raw = std::fs::read(&td_mix).expect("read td_mix");
        let c_files = u16::from_le_bytes([raw[0], raw[1]]) as usize;
        assert_eq!(c_files, 3);
        let mut raw_ids = Vec::new();
        for i in 0..c_files {
            let base = 6 + i * 12;
            raw_ids.push(i32::from_le_bytes([
                raw[base],
                raw[base + 1],
                raw[base + 2],
                raw[base + 3],
            ]));
        }
        assert!(raw_ids.windows(2).all(|w| w[0] < w[1]), "IDs must be signed i32 sorted: {raw_ids:?}");
        // Negative signed IDs (0xA2361104, 0xB1C3B238) MUST precede positive (0x000FDF05)
        assert!(raw_ids[0] < 0 && raw_ids[1] < 0 && raw_ids[2] > 0);

        // Encrypted and checksummed TS/YR MIX (bodies remain plaintext; LMD and sniffing work).
        let enc_mix = td_dir.path().join("encrypted_yr.mix");
        create_empty_mix(
            &enc_mix,
            &MixWriteOptions {
                game: MixGame::Yr,
                encrypted: true,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("create encrypted YR mix");

        let custom_png = write_sample_file(
            td_dir.path(),
            "custom_mod_asset.bin",
            b"\x89PNG\r\n\x1a\nfake_png_payload_12345",
        );
        let res2 = insert_into_mix(
            &enc_mix,
            &[],
            vec![InsertSource::DiskFile {
                path: custom_png,
                target_name: "custom_mod_asset.bin".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("insert into encrypted mix");
        assert_eq!(res2.status, "ok");

        let (meta, entries) = list_mix(&enc_mix, &[], true).expect("list encrypted mix");
        assert_eq!(meta.game, MixGame::Yr);
        assert!(meta.is_extended);
        assert!(meta.is_encrypted);
        assert!(meta.has_checksum);
        assert_eq!(meta.checksum_valid, Some(true));
        assert!(meta.has_lmd);

        // LMD resolved custom filename AND content sniffing detected PNG magic despite encryption!
        let custom = entries
            .iter()
            .find(|e| e.name == "custom_mod_asset.bin")
            .expect("LMD must resolve custom name on encrypted MIX");
        assert!(custom.name_known);
        assert_eq!(custom.file_type, "PNG");
        assert_eq!(custom.offset.unwrap() % 16, 0);

        let report = verify_mix_checksum(&enc_mix, &[]).expect("verify checksum");
        assert_eq!(report.valid, Some(true));

        let mut extracted = Vec::new();
        extract_mix_entry_to_writer(&enc_mix, &[], custom.id.unwrap(), &mut extracted)
            .expect("extract");
        assert_eq!(extracted, b"\x89PNG\r\n\x1a\nfake_png_payload_12345");
    }

    #[test]
    fn nested_depth_2_roundtrip_preserves_encryption_and_checksums() {
        let dir = TestDir::new("nested2");

        // Create innermost depth-2 MIX (TS, checksum, LMD)
        let depth2_path = dir.path().join("inner2.mix");
        create_empty_mix(
            &depth2_path,
            &MixWriteOptions {
                game: MixGame::Ts,
                encrypted: false,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("create depth2");
        let ini_file = write_sample_file(dir.path(), "rules.ini", b"[General]\r\nVersion=1\r\n");
        insert_into_mix(
            &depth2_path,
            &[],
            vec![InsertSource::DiskFile {
                path: ini_file,
                target_name: "rules.ini".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("populate depth2");

        // Create depth-1 MIX (YR, ENCRYPTED + checksum, containing inner2.mix)
        let depth1_path = dir.path().join("mid1.mix");
        create_empty_mix(
            &depth1_path,
            &MixWriteOptions {
                game: MixGame::Yr,
                encrypted: true,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("create depth1");
        insert_into_mix(
            &depth1_path,
            &[],
            vec![InsertSource::DiskFile {
                path: depth2_path.clone(),
                target_name: "inner2.mix".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("populate depth1");

        // Create root depth-0 MIX (RA2, ENCRYPTED + checksum, containing mid1.mix)
        let root_path = dir.path().join("root0.mix");
        create_empty_mix(
            &root_path,
            &MixWriteOptions {
                game: MixGame::Ra2,
                encrypted: true,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("create root0");
        insert_into_mix(
            &root_path,
            &[],
            vec![InsertSource::DiskFile {
                path: depth1_path.clone(),
                target_name: "mid1.mix".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("populate root0");

        let chain = vec![
            NestedMixStep {
                id: compute_id(MixGame::Ra2, "mid1.mix"),
                name: "mid1.mix".into(),
            },
            NestedMixStep {
                id: compute_id(MixGame::Yr, "inner2.mix"),
                name: "inner2.mix".into(),
            },
        ];

        // Insert new file at depth 2.
        let added = write_sample_file(dir.path(), "unit.ini", b"[Unit]\r\nSpeed=9\r\n");
        let ins_res = insert_into_mix(
            &root_path,
            &chain,
            vec![InsertSource::DiskFile {
                path: added,
                target_name: "unit.ini".into(),
            }],
            ConflictPolicy::Ask,
            None,
        )
        .expect("insert at depth 2");
        assert_eq!(ins_res.status, "ok");
        assert_eq!(ins_res.transferred, 1);

        // Duplicate file at depth 2.
        let dup_res = duplicate_in_mix(
            &root_path,
            &chain,
            &[DuplicateSpec {
                old_id: compute_id(MixGame::Ts, "unit.ini"),
                old_name: Some("unit.ini".into()),
                new_name: "unit_copy.ini".into(),
            }],
        )
        .expect("duplicate at depth 2");
        assert_eq!(dup_res.status, "ok");

        // Rename file at depth 2.
        let ren_res = rename_in_mix(
            &root_path,
            &chain,
            compute_id(MixGame::Ts, "unit_copy.ini"),
            Some("unit_copy.ini"),
            "unit_renamed.ini",
        )
        .expect("rename at depth 2");
        assert_eq!(ren_res.status, "ok");

        // Delete original rules.ini at depth 2.
        let del_res = delete_from_mix(
            &root_path,
            &chain,
            &[compute_id(MixGame::Ts, "rules.ini")],
        )
        .expect("delete at depth 2");
        assert_eq!(del_res.status, "ok");
        assert_eq!(del_res.transferred, 1);

        // Verify ALL THREE LEVELS preserved exact game, encryption, valid SHA-1 checksums, and LMD!
        let (meta0, _) = list_mix(&root_path, &[], true).expect("list root0");
        assert_eq!(meta0.game, MixGame::Ra2);
        assert!(meta0.is_encrypted);
        assert_eq!(meta0.checksum_valid, Some(true));

        let (meta1, _) = list_mix(&root_path, &chain[..1], true).expect("list mid1");
        assert_eq!(meta1.game, MixGame::Yr);
        assert!(meta1.is_encrypted);
        assert_eq!(meta1.checksum_valid, Some(true));

        let (meta2, entries2) = list_mix(&root_path, &chain, true).expect("list inner2");
        assert_eq!(meta2.game, MixGame::Ts);
        assert!(!meta2.is_encrypted);
        assert_eq!(meta2.checksum_valid, Some(true));
        assert!(entries2.iter().any(|e| e.name == "unit.ini"));
        assert!(entries2.iter().any(|e| e.name == "unit_renamed.ini"));
        assert!(!entries2.iter().any(|e| e.name == "rules.ini"));

        // Verify extracted bytes from renamed entry at depth 2!
        let mut extracted = Vec::new();
        extract_mix_entry_to_writer(
            &root_path,
            &chain,
            compute_id(MixGame::Ts, "unit_renamed.ini"),
            &mut extracted,
        )
        .expect("extract renamed at depth 2");
        assert_eq!(extracted, b"[Unit]\r\nSpeed=9\r\n");

        // Verify zero leftover .ame-tmp / .ame-bak files!
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.contains(".ame-tmp") || n.contains(".ame-bak")
            })
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files found: {leftovers:?}");
    }

    #[test]
    fn conflict_policies_and_update_options_work() {
        let dir = TestDir::new("conflicts");
        let mix_path = dir.path().join("test.mix");
        create_empty_mix(
            &mix_path,
            &MixWriteOptions {
                game: MixGame::Ts,
                encrypted: false,
                checksum: false,
                include_lmd: true,
            },
        )
        .expect("create mix");

        let v1 = write_sample_file(dir.path(), "a.ini", b"[V1]");
        let v2 = write_sample_file(dir.path(), "b.ini", b"[V2_UPDATED]");

        insert_into_mix(
            &mix_path,
            &[],
            vec![InsertSource::DiskFile {
                path: v1,
                target_name: "test.ini".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("initial insert");

        // Ask policy must report conflict without modifying archive
        let ask = insert_into_mix(
            &mix_path,
            &[],
            vec![InsertSource::DiskFile {
                path: v2.clone(),
                target_name: "test.ini".into(),
            }],
            ConflictPolicy::Ask,
            None,
        )
        .expect("ask policy");
        assert_eq!(ask.status, "conflicts");
        assert_eq!(ask.conflicts.len(), 1);
        assert_eq!(ask.conflicts[0].suggested_suffix_name, "test_copy.ini");

        // KeepBoth policy inserts under suggested suffix
        let kb = insert_into_mix(
            &mix_path,
            &[],
            vec![InsertSource::DiskFile {
                path: v2,
                target_name: "test.ini".into(),
            }],
            ConflictPolicy::KeepBoth,
            None,
        )
        .expect("keepBoth");
        assert_eq!(kb.status, "ok");
        assert_eq!(kb.created_names, vec!["test_copy.ini".to_string()]);

        // Convert TS unencrypted -> RA1 encrypted + checksum (cross-hash-family rehash!)
        let upd = update_mix_options(
            &mix_path,
            &[],
            &MixWriteOptions {
                game: MixGame::Ra1,
                encrypted: true,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("update options to RA1 encrypted");
        assert_eq!(upd.status, "ok");

        let (meta, entries) = list_mix(&mix_path, &[], true).expect("list converted");
        assert_eq!(meta.game, MixGame::Ra1);
        assert!(meta.is_encrypted);
        assert!(meta.has_checksum);
        assert_eq!(meta.checksum_valid, Some(true));
        assert!(entries.iter().any(|e| e.name == "test.ini" && e.id == Some(compute_id(MixGame::Ra1, "test.ini"))));
        assert!(entries.iter().any(|e| e.name == "test_copy.ini" && e.id == Some(compute_id(MixGame::Ra1, "test_copy.ini"))));
    }

    #[cfg(windows)]
    #[test]
    fn windows_swap_locked_recovery_flow() {
        let dir = TestDir::new("swaplock");
        let mix_path = dir.path().join("locked.mix");
        create_empty_mix(
            &mix_path,
            &MixWriteOptions {
                game: MixGame::Yr,
                encrypted: false,
                checksum: true,
                include_lmd: true,
            },
        )
        .expect("create mix");

        // Mark target read-only so ReplaceFileW returns ACCESS_DENIED -> swapLocked!
        let mut perms = std::fs::metadata(&mix_path).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&mix_path, perms).unwrap();

        let payload = write_sample_file(dir.path(), "new.ini", b"[LockedTest]");
        let res = insert_into_mix(
            &mix_path,
            &[],
            vec![InsertSource::DiskFile {
                path: payload,
                target_name: "new.ini".into(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("swapLocked result");

        assert_eq!(res.status, "swapLocked");
        let pending = PathBuf::from(res.pending_temp_path.expect("pending temp path"));
        assert!(pending.exists(), "pending temp must remain intact on swapLocked");

        // Clear read-only and retry atomic swap!
        let mut perms = std::fs::metadata(&mix_path).unwrap().permissions();
        perms.set_readonly(false);
        std::fs::set_permissions(&mix_path, perms).unwrap();

        let retry = retry_atomic_swap(&pending, &mix_path).expect("retry swap");
        assert_eq!(retry.status, "ok");
        assert!(!pending.exists());

        let (meta, entries) = list_mix(&mix_path, &[], true).expect("list after retry");
        assert_eq!(meta.checksum_valid, Some(true));
        assert!(entries.iter().any(|e| e.name == "new.ini"));
    }

    #[test]
    fn unknown_id_mix_to_mix_preserves_raw_id_without_lmd_pollution() {
        let dir = TestDir::new("unknown_id_copy");
        let src_mix = dir.path().join("src.mix");
        let dst_mix = dir.path().join("dst.mix");

        // Build src.mix directly with a raw unnamed ID 0x12345678
        let raw_id: u32 = 0x1234_5678;
        let payload = b"RAW_UNNAMED_ENTRY_PAYLOAD";
        let spec = LevelWriteSpec::from_options(&MixWriteOptions {
            game: MixGame::Ts,
            encrypted: false,
            checksum: true,
            include_lmd: false,
        });
        write_mix_streaming(
            &src_mix,
            &spec,
            vec![PlannedEntry {
                id: raw_id,
                name: None,
                payload: EntryPayload::Memory(payload.to_vec()),
            }],
            &[],
        )
        .expect("write src mix");

        create_empty_mix(
            &dst_mix,
            &MixWriteOptions {
                game: MixGame::Ts,
                encrypted: false,
                checksum: true,
                include_lmd: false,
            },
        )
        .expect("create dst mix");

        let (abs_offset, size) =
            crate::mix::reader::read_mix_entry_slice_info(&src_mix, &[], raw_id)
                .expect("read slice info");

        // Copy unnamed entry into dst.mix preserving raw_id (no LMD pollution!)
        let copy_res = insert_into_mix(
            &dst_mix,
            &[],
            vec![InsertSource::MixSlice {
                root_path: src_mix.clone(),
                abs_offset,
                size,
                target_name: format!("0x{raw_id:08X}"),
                preserved_id: Some(raw_id),
            }],
            ConflictPolicy::Ask,
            None,
        )
        .expect("copy unnamed entry");
        assert_eq!(copy_res.status, "ok");

        let (dst_meta, dst_entries) = list_mix(&dst_mix, &[], true).expect("list dst");
        assert!(!dst_meta.has_lmd, "unknown raw ID must NOT trigger or pollute LMD");
        assert_eq!(dst_meta.checksum_valid, Some(true));
        assert_eq!(dst_entries.len(), 1);
        assert_eq!(dst_entries[0].id, Some(raw_id));
        assert!(!dst_entries[0].name_known);

        // Copying again with Ask must report conflict with is_unknown_id = true
        let ask = insert_into_mix(
            &dst_mix,
            &[],
            vec![InsertSource::MixSlice {
                root_path: src_mix.clone(),
                abs_offset,
                size,
                target_name: format!("0x{raw_id:08X}"),
                preserved_id: Some(raw_id),
            }],
            ConflictPolicy::Ask,
            None,
        )
        .expect("conflict check");
        assert_eq!(ask.status, "conflicts");
        assert_eq!(ask.conflicts.len(), 1);
        assert!(ask.conflicts[0].is_unknown_id);

        // Resolving with keepBoth + real custom_name adds named entry & updates LMD cleanly
        let resolved = insert_into_mix(
            &dst_mix,
            &[],
            vec![InsertSource::MixSlice {
                root_path: src_mix,
                abs_offset,
                size,
                target_name: format!("0x{raw_id:08X}"),
                preserved_id: Some(raw_id),
            }],
            ConflictPolicy::Ask,
            Some(&[ItemResolution {
                source_name: format!("0x{raw_id:08X}"),
                action: "keepBoth".to_string(),
                custom_name: Some("restored_asset.bin".to_string()),
            }]),
        )
        .expect("keepBoth with custom name");
        assert_eq!(resolved.status, "ok");

        let (dst_meta2, dst_entries2) = list_mix(&dst_mix, &[], true).expect("list dst after keepBoth");
        assert!(dst_meta2.has_lmd);
        assert_eq!(dst_meta2.checksum_valid, Some(true));
        assert!(dst_entries2.iter().any(|e| e.id == Some(raw_id) && !e.name_known));
        assert!(dst_entries2.iter().any(|e| e.name == "restored_asset.bin" && e.name_known));
    }
}
