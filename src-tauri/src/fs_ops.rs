use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::mix::reader::{extract_mix_entry_to_writer, is_likely_mix_file, read_mix_entry_slice_info};
use crate::mix::sniff::{is_ambiguous_theater_ext, sniff_file_type, sniff_file_type_with_size};
use crate::mix::writer::available_disk_space;
use crate::mix::{
    ConflictItem, ConflictPolicy, ItemResolution, ListEntry, Location, NestedMixStep, TransferResult,
};
use crate::state::{canonical_clean_path, normalize_root_key, strip_verbatim_prefix};

const STREAM_BUF_SIZE: usize = 512 * 1024;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TransferItem {
    Disk {
        path: String,
        #[serde(rename = "targetName", default)]
        target_name: Option<String>,
    },
    #[serde(rename = "mixEntry")]
    MixEntry {
        #[serde(rename = "rootPath")]
        root_path: String,
        #[serde(rename = "nestedChain", default)]
        nested_chain: Vec<NestedMixStep>,
        #[serde(rename = "entryId")]
        entry_id: u32,
        #[serde(rename = "entryName")]
        entry_name: String,
        #[serde(rename = "nameKnown", default = "default_true")]
        name_known: bool,
        #[serde(rename = "targetName", default)]
        target_name: Option<String>,
    },
    #[serde(rename = "bagEntry")]
    BagEntry {
        parent: Box<Location>,
        #[serde(rename = "bagName")]
        bag_name: String,
        #[serde(rename = "idxName")]
        idx_name: String,
        #[serde(rename = "entryName")]
        entry_name: String,
        #[serde(rename = "targetName", default)]
        target_name: Option<String>,
    },
}

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Validates a single file or folder name against Windows & cross-platform filesystem rules.
pub fn validate_filename(raw: &str) -> AmeResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AmeError::InvalidName("Name cannot be empty.".to_string()));
    }
    if name == "." || name == ".." {
        return Err(AmeError::InvalidName(format!("Invalid name '{}'.", name)));
    }
    if raw.ends_with(' ') || raw.ends_with('.') {
        return Err(AmeError::InvalidName(
            "Name cannot end with a space or period on Windows.".to_string(),
        ));
    }
    for ch in name.chars() {
        if (ch as u32) < 0x20 || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            return Err(AmeError::InvalidName(format!(
                "Name contains illegal character '{}'.",
                ch
            )));
        }
    }

    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if RESERVED_WINDOWS_NAMES.contains(&stem.as_str()) {
        return Err(AmeError::InvalidName(format!(
            "'{}' is a reserved Windows device name.",
            name
        )));
    }

    Ok(name.to_string())
}

/// Sanitizes an archive entry name so it can safely be written as a disk filename.
pub fn sanitize_extract_filename(raw: &str) -> String {
    let trimmed = raw.trim();
    let leaf = trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(trimmed);

    let mut out = String::with_capacity(leaf.len());
    for ch in leaf.chars() {
        if (ch as u32) < 0x20 || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let out = out.trim_end_matches(|c| c == ' ' || c == '.').to_string();
    if out.is_empty() || out == "." || out == ".." {
        return "unnamed_entry.bin".to_string();
    }
    let stem = out.split('.').next().unwrap_or(&out).to_ascii_uppercase();
    if RESERVED_WINDOWS_NAMES.contains(&stem.as_str()) {
        return format!("_{}", out);
    }
    out
}

/// Checks whether a filename carries a canonical Westwood MIX extension.
pub fn has_mix_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "mix" | "mmx" | "yro"))
        .unwrap_or(false)
}

/// Fast MIX identification for directory listings:
/// - Known `.mix` / `.mmx` / `.yro` files are treated as MIX containers.
/// - Extensionless or `.dat`/`.bin`/`.pak` files >= 6 bytes are sniffed via `is_likely_mix_file`.
pub fn detect_disk_is_mix(path: &Path, size: u64) -> bool {
    if has_mix_extension(path) {
        return true;
    }
    if size < 6 {
        return false;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        None | Some("dat") | Some("bin") | Some("pak") => is_likely_mix_file(path),
        _ => false,
    }
}

#[cfg(any(not(target_os = "windows"), test))]
fn collect_posix_roots(home: Option<&Path>, mount_bases: &[&Path]) -> Vec<String> {
    let mut roots = vec!["/".to_string()];
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert("/".to_string());

    if let Some(home_path) = home {
        if home_path.is_dir() && fs::read_dir(home_path).is_ok() {
            let clean_home = canonical_clean_path(home_path);
            let home_str = clean_home.to_string_lossy().to_string();
            let home_key = normalize_root_key(&home_str);
            if !home_key.is_empty() && home_key != "/" && seen.insert(home_key) {
                roots.push(home_str);
            }
        }
    }

    let mut mounts: Vec<String> = Vec::new();
    for base in mount_bases {
        if !base.is_dir() {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(base) else {
            continue;
        };
        for entry_res in read_dir {
            let Ok(entry) = entry_res else {
                continue;
            };
            let child = entry.path();
            if !fs::metadata(&child).map(|m| m.is_dir()).unwrap_or(false) {
                continue;
            }
            if fs::read_dir(&child).is_err() {
                continue;
            }
            let clean_child = canonical_clean_path(&child);
            let child_str = clean_child.to_string_lossy().to_string();
            let child_key = normalize_root_key(&child_str);
            if child_key.is_empty() || child_key == "/" {
                continue;
            }
            if seen.insert(child_key) {
                mounts.push(child_str);
            }
        }
    }

    mounts.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
    roots.extend(mounts);
    roots
}

/// Lists available filesystem roots (`A:\`..`Z:\` on Windows, `/` + home + mounts on Unix).
pub fn list_windows_drives() -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        let mut drives = Vec::new();
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                drives.push(root);
            }
        }
        drives
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        collect_posix_roots(home.as_deref(), &[Path::new("/Volumes")])
    }
    #[cfg(target_os = "linux")]
    {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let user = std::env::var("USER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("LOGNAME")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .filter(|s| !s.contains('/') && !s.contains('\\') && s != "." && s != "..");
        let mut owned_bases: Vec<PathBuf> = Vec::new();
        if let Some(ref u) = user {
            owned_bases.push(PathBuf::from("/media").join(u));
            owned_bases.push(PathBuf::from("/run/media").join(u));
        }
        owned_bases.push(PathBuf::from("/media"));
        owned_bases.push(PathBuf::from("/mnt"));
        let refs: Vec<&Path> = owned_bases.iter().map(PathBuf::as_path).collect();
        collect_posix_roots(home.as_deref(), &refs)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        collect_posix_roots(home.as_deref(), &[])
    }
}

/// Lists a disk directory, returning `(parent_location, sorted_entries, disk_free_bytes)`.
/// Directories come first, then files; both sorted case-insensitively by name.
pub fn list_directory(
    dir_path: &Path,
) -> AmeResult<(Location, Option<Location>, Vec<ListEntry>, Option<u64>)> {
    if !dir_path.exists() {
        return Err(AmeError::NotFound(dir_path.to_string_lossy().to_string()));
    }
    if !dir_path.is_dir() {
        return Err(AmeError::InvalidPath(format!(
            "'{}' is not a directory.",
            dir_path.display()
        )));
    }

    let clean_dir = canonical_clean_path(dir_path);
    let current_loc = Location::Dir {
        path: clean_dir.to_string_lossy().to_string(),
    };
    let parent_loc = clean_dir.parent().and_then(|p| {
        if p != clean_dir {
            Some(Location::Dir {
                path: strip_verbatim_prefix(p).to_string_lossy().to_string(),
            })
        } else {
            None
        }
    });

    let disk_free = available_disk_space(&clean_dir);
    let read_dir = fs::read_dir(&clean_dir)?;
    let mut entries: Vec<ListEntry> = Vec::new();

    for entry_res in read_dir {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".ame-write-test.") {
            continue;
        }

        let entry_path = entry.path();
        let meta = match fs::metadata(&entry_path).or_else(|_| entry.metadata()) {
            Ok(m) => m,
            Err(_) => continue,
        };

        let is_dir = meta.is_dir();
        let size = if is_dir { 0 } else { meta.len() };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);

        let is_mix = if is_dir {
            false
        } else {
            detect_disk_is_mix(&entry_path, size)
        };

        let file_type = if is_dir {
            "DIR".to_string()
        } else if is_mix {
            "MIX".to_string()
        } else if size > 0 && is_ambiguous_theater_ext(&name) {
            let mut head = [0u8; 256];
            let n = File::open(&entry_path)
                .and_then(|mut f| f.read(&mut head))
                .unwrap_or(0);
            sniff_file_type_with_size(&name, &head[..n], Some(size)).to_string()
        } else {
            sniff_file_type(&name, &[]).to_string()
        };

        let is_bag = !is_dir && !is_mix && matches!(file_type.as_str(), "BAG" | "IDX");

        entries.push(ListEntry {
            name,
            is_dir,
            is_mix,
            is_bag,
            size,
            file_type,
            id: None,
            id_hex: None,
            offset: None,
            name_known: true,
            modified_ms,
            bag_entry_info: None,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok((current_loc, parent_loc, entries, disk_free))
}

/// Creates a new subfolder inside `dir_path`.
pub fn create_folder(dir_path: &Path, raw_name: &str) -> AmeResult<(PathBuf, String)> {
    let valid_name = validate_filename(raw_name)?;
    if !dir_path.is_dir() {
        return Err(AmeError::NotFound(dir_path.to_string_lossy().to_string()));
    }
    let clean_dir = canonical_clean_path(dir_path);
    let target = clean_dir.join(&valid_name);
    if target.exists() {
        return Err(AmeError::AlreadyExists(valid_name));
    }
    fs::create_dir(&target)?;
    Ok((canonical_clean_path(&target), valid_name))
}

/// Renames a disk file or folder, safely supporting case-only renames on Windows.
pub fn rename_disk_item(path: &Path, raw_new_name: &str) -> AmeResult<(PathBuf, String)> {
    let valid_name = validate_filename(raw_new_name)?;
    if !path.exists() {
        return Err(AmeError::NotFound(path.to_string_lossy().to_string()));
    }
    let clean_src = canonical_clean_path(path);
    let parent = clean_src
        .parent()
        .ok_or_else(|| AmeError::InvalidPath("Cannot rename a filesystem root.".to_string()))?;
    let old_name = clean_src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    if old_name == valid_name {
        return Ok((clean_src, valid_name));
    }

    let dest = parent.join(&valid_name);
    if old_name.eq_ignore_ascii_case(&valid_name) {
        // Two-step case-only rename so Windows NTFS/FAT preserves the requested casing cleanly.
        let mut tmp_path = parent.join(format!(".ame-rename-tmp.{}", std::process::id()));
        let mut counter = 1u32;
        while tmp_path.exists() {
            tmp_path = parent.join(format!(".ame-rename-tmp.{}.{}", std::process::id(), counter));
            counter += 1;
        }
        fs::rename(&clean_src, &tmp_path)?;
        if let Err(e) = fs::rename(&tmp_path, &dest) {
            let _ = fs::rename(&tmp_path, &clean_src);
            return Err(e.into());
        }
    } else {
        if dest.exists() {
            return Err(AmeError::AlreadyExists(valid_name));
        }
        fs::rename(&clean_src, &dest)?;
    }

    Ok((canonical_clean_path(&dest), valid_name))
}

/// Deletes disk files and/or folders recursively.
pub fn delete_disk_items(paths: &[String]) -> AmeResult<usize> {
    if paths.is_empty() {
        return Ok(0);
    }

    let mut targets: Vec<PathBuf> = Vec::with_capacity(paths.len());
    let mut seen_keys: HashSet<String> = HashSet::new();

    for raw in paths {
        let p = Path::new(raw);
        if !p.exists() {
            return Err(AmeError::NotFound(raw.clone()));
        }
        let clean = canonical_clean_path(p);
        let key = normalize_root_key(&clean.to_string_lossy());
        if seen_keys.insert(key) {
            targets.push(clean);
        }
    }

    let mut deleted = 0usize;
    for target in targets {
        if !target.exists() {
            // Already deleted as a child of an earlier deleted directory in the same batch.
            continue;
        }
        if target.is_dir() {
            fs::remove_dir_all(&target)?;
        } else {
            fs::remove_file(&target)?;
        }
        deleted += 1;
    }

    Ok(deleted)
}

/// Splits a filename into `(stem, extension_with_dot)` for smart suffix generation.
fn split_stem_ext(name: &str, is_dir: bool) -> (&str, &str) {
    if is_dir {
        return (name, "");
    }
    match name.rfind('.') {
        Some(idx) if idx > 0 => (&name[..idx], &name[idx..]),
        _ => (name, ""),
    }
}

/// Generates a non-colliding suffix name (`file_copy.ext`, `file_copy_2.ext`, ...) in `dest_dir`.
pub fn suggest_disk_suffix_name(
    dest_dir: &Path,
    base_name: &str,
    is_dir: bool,
    reserved_lower: &HashSet<String>,
) -> String {
    let (stem, ext) = split_stem_ext(base_name, is_dir);
    let first = format!("{}_copy{}", stem, ext);
    if !reserved_lower.contains(&first.to_lowercase()) && !dest_dir.join(&first).exists() {
        return first;
    }
    let mut n = 2u32;
    loop {
        let candidate = format!("{}_copy_{}{}", stem, n, ext);
        if !reserved_lower.contains(&candidate.to_lowercase()) && !dest_dir.join(&candidate).exists()
        {
            return candidate;
        }
        n += 1;
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            let p = entry.path();
            if let Ok(meta) = fs::metadata(&p) {
                if meta.is_dir() {
                    total = total.saturating_add(dir_size_bytes(&p));
                } else {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
}

fn stream_copy_file(src: &Path, dst: &Path) -> AmeResult<u64> {
    let in_file = File::open(src)?;
    let out_file = File::create(dst)?;
    let mut reader = BufReader::with_capacity(STREAM_BUF_SIZE, in_file);
    let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, out_file);
    let copied = io::copy(&mut reader, &mut writer)?;
    writer.flush()?;
    Ok(copied)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> AmeResult<()> {
    fs::create_dir_all(dst)?;
    for entry_res in fs::read_dir(src)? {
        let entry = entry_res?;
        let src_child = entry.path();
        let dst_child = dst.join(entry.file_name());
        let meta = fs::metadata(&src_child)?;
        if meta.is_dir() {
            copy_dir_recursive(&src_child, &dst_child)?;
        } else {
            stream_copy_file(&src_child, &dst_child)?;
        }
    }
    Ok(())
}

pub(crate) fn is_path_same_or_descendant(candidate: &Path, ancestor: &Path) -> bool {
    let cand_key = normalize_root_key(&canonical_clean_path(candidate).to_string_lossy());
    let anc_key = normalize_root_key(&canonical_clean_path(ancestor).to_string_lossy());
    if cand_key == anc_key {
        return true;
    }
    let prefix = if anc_key.ends_with('/') {
        anc_key
    } else {
        format!("{}/", anc_key)
    };
    cand_key.starts_with(&prefix)
}

enum PlannedDiskAction {
    Skip,
    Execute {
        item_idx: usize,
        dest_name: String,
        overwrite: bool,
    },
}

/// Transfers `Disk` files/folders, `MixEntry`, and/or `BagEntry` items into a destination disk directory.
/// Disk sources are moved directly when `is_cut == true`; archive sources are extracted atomically
/// and their indices are reported in `transferred_source_indices` for post-commit archive cleanup.
pub fn transfer_to_disk(
    items: &[TransferItem],
    dest_dir: &Path,
    is_cut: bool,
    conflict_policy: ConflictPolicy,
    resolutions: Option<&[ItemResolution]>,
) -> AmeResult<TransferResult> {
    if !dest_dir.exists() {
        return Err(AmeError::NotFound(dest_dir.to_string_lossy().to_string()));
    }
    if !dest_dir.is_dir() {
        return Err(AmeError::InvalidPath(format!(
            "'{}' is not a directory.",
            dest_dir.display()
        )));
    }

    let clean_dest_dir = canonical_clean_path(dest_dir);

    let mut res_map: HashMap<String, &ItemResolution> = HashMap::new();
    if let Some(list) = resolutions {
        for r in list {
            res_map.insert(r.source_name.to_lowercase(), r);
        }
    }

    let mut plan: Vec<PlannedDiskAction> = Vec::with_capacity(items.len());
    let mut conflicts: Vec<ConflictItem> = Vec::new();
    let mut reserved_lower: HashSet<String> = HashSet::new();

    // Validate every item and detect conflicts before modifying disk.
    for (idx, item) in items.iter().enumerate() {
        let (source_name, is_src_dir, source_size, is_unknown_id, src_disk_path_opt) = match item {
            TransferItem::Disk { path, target_name } => {
                let p = Path::new(path);
                if !p.exists() {
                    return Err(AmeError::NotFound(path.clone()));
                }
                let clean_p = canonical_clean_path(p);
                let meta = fs::metadata(&clean_p)?;
                let is_dir = meta.is_dir();
                if is_dir && is_path_same_or_descendant(&clean_dest_dir, &clean_p) {
                    return Err(AmeError::InvalidPath(format!(
                        "Cannot copy or move folder '{}' into itself.",
                        clean_p.display()
                    )));
                }
                let base_name = if let Some(ref tn) = target_name {
                    validate_filename(tn)?
                } else {
                    let fname = clean_p
                        .file_name()
                        .ok_or_else(|| AmeError::InvalidPath(path.clone()))?
                        .to_string_lossy()
                        .to_string();
                    validate_filename(&fname)?
                };
                let sz = if is_dir {
                    dir_size_bytes(&clean_p)
                } else {
                    meta.len()
                };
                (base_name, is_dir, sz, false, Some(clean_p))
            }
            TransferItem::MixEntry {
                root_path,
                nested_chain,
                entry_id,
                entry_name,
                name_known,
                target_name,
            } => {
                let base_name = if let Some(ref tn) = target_name {
                    validate_filename(tn)?
                } else {
                    sanitize_extract_filename(entry_name)
                };
                let (_, sz) =
                    read_mix_entry_slice_info(Path::new(root_path), nested_chain, *entry_id)?;
                (base_name, false, sz, !*name_known, None)
            }
            TransferItem::BagEntry {
                parent,
                bag_name,
                idx_name,
                entry_name,
                target_name,
            } => {
                let base_name = if let Some(ref tn) = target_name {
                    validate_filename(tn)?
                } else {
                    let sanitized = sanitize_extract_filename(entry_name);
                    if sanitized.to_ascii_lowercase().ends_with(".wav") {
                        sanitized
                    } else {
                        format!("{}.wav", sanitized)
                    }
                };
                let sz = crate::mix::bag::bag_entry_wav_size(parent, bag_name, idx_name, entry_name)?;
                (base_name, false, sz, false, None)
            }
        };

        let target_path = clean_dest_dir.join(&source_name);
        let lower_key = source_name.to_lowercase();
        let has_conflict = target_path.exists() || reserved_lower.contains(&lower_key);

        let is_same_disk_item = if let Some(ref src_p) = src_disk_path_opt {
            target_path.exists()
                && normalize_root_key(&canonical_clean_path(&target_path).to_string_lossy())
                    == normalize_root_key(&src_p.to_string_lossy())
        } else {
            false
        };

        // Moving an item onto itself is a safe no-op.
        if is_cut && is_same_disk_item {
            plan.push(PlannedDiskAction::Skip);
            continue;
        }

        if !has_conflict {
            reserved_lower.insert(lower_key);
            plan.push(PlannedDiskAction::Execute {
                item_idx: idx,
                dest_name: source_name,
                overwrite: false,
            });
            continue;
        }

        // Conflict exists — check per-item resolution first, then global policy.
        let resolution_opt = res_map.get(&lower_key).copied();
        let effective_action = if let Some(r) = resolution_opt {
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
                let existing_size = if target_path.is_dir() {
                    dir_size_bytes(&target_path)
                } else {
                    fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0)
                };
                let suggested = suggest_disk_suffix_name(
                    &clean_dest_dir,
                    &source_name,
                    is_src_dir,
                    &reserved_lower,
                );
                conflicts.push(ConflictItem {
                    source_name,
                    suggested_suffix_name: suggested,
                    existing_size,
                    source_size,
                    is_unknown_id,
                });
            }
            "skip" => {
                plan.push(PlannedDiskAction::Skip);
            }
            "overwrite" => {
                if is_same_disk_item {
                    // Never truncate a file by overwriting it with itself.
                    plan.push(PlannedDiskAction::Skip);
                } else {
                    reserved_lower.insert(lower_key);
                    plan.push(PlannedDiskAction::Execute {
                        item_idx: idx,
                        dest_name: source_name,
                        overwrite: true,
                    });
                }
            }
            "keepBoth" => {
                let chosen = if let Some(custom) = resolution_opt
                    .and_then(|r| r.custom_name.as_deref())
                    .filter(|s| !s.trim().is_empty())
                {
                    let valid = validate_filename(custom)?;
                    if reserved_lower.contains(&valid.to_lowercase())
                        || clean_dest_dir.join(&valid).exists()
                    {
                        suggest_disk_suffix_name(&clean_dest_dir, &valid, is_src_dir, &reserved_lower)
                    } else {
                        valid
                    }
                } else {
                    suggest_disk_suffix_name(
                        &clean_dest_dir,
                        &source_name,
                        is_src_dir,
                        &reserved_lower,
                    )
                };
                reserved_lower.insert(chosen.to_lowercase());
                plan.push(PlannedDiskAction::Execute {
                    item_idx: idx,
                    dest_name: chosen,
                    overwrite: false,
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

    // Execute planned operations.
    let mut transferred = 0usize;
    let mut skipped = 0usize;
    let mut created_names: Vec<String> = Vec::new();
    let mut transferred_indices: Vec<usize> = Vec::new();

    for action in plan {
        match action {
            PlannedDiskAction::Skip => {
                skipped += 1;
            }
            PlannedDiskAction::Execute {
                item_idx,
                dest_name,
                overwrite,
            } => {
                let dest_path = clean_dest_dir.join(&dest_name);
                match &items[item_idx] {
                    TransferItem::Disk { path, .. } => {
                        let src_path = canonical_clean_path(Path::new(path));
                        let src_is_dir = src_path.is_dir();

                        if overwrite && dest_path.exists() {
                            if dest_path.is_dir() && !src_is_dir {
                                fs::remove_dir_all(&dest_path)?;
                            } else if !dest_path.is_dir() && src_is_dir {
                                fs::remove_file(&dest_path)?;
                            } else if is_cut {
                                if dest_path.is_dir() {
                                    fs::remove_dir_all(&dest_path)?;
                                } else {
                                    fs::remove_file(&dest_path)?;
                                }
                            }
                        }

                        if is_cut {
                            if fs::rename(&src_path, &dest_path).is_err() {
                                // Cross-volume fallback: copy then delete source
                                if src_is_dir {
                                    copy_dir_recursive(&src_path, &dest_path)?;
                                    fs::remove_dir_all(&src_path)?;
                                } else {
                                    stream_copy_file(&src_path, &dest_path)?;
                                    fs::remove_file(&src_path)?;
                                }
                            }
                        } else if src_is_dir {
                            copy_dir_recursive(&src_path, &dest_path)?;
                        } else {
                            stream_copy_file(&src_path, &dest_path)?;
                        }
                    }
                    TransferItem::MixEntry {
                        root_path,
                        nested_chain,
                        entry_id,
                        ..
                    } => {
                        if overwrite && dest_path.is_dir() {
                            fs::remove_dir_all(&dest_path)?;
                        }
                        let tmp_out = clean_dest_dir.join(format!(
                            "{}.ame-tmp.{}.{}",
                            dest_name,
                            std::process::id(),
                            item_idx
                        ));
                        let extract_res = (|| -> AmeResult<()> {
                            let f = File::create(&tmp_out)?;
                            let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, f);
                            extract_mix_entry_to_writer(
                                Path::new(root_path),
                                nested_chain,
                                *entry_id,
                                &mut writer,
                            )?;
                            writer.flush()?;
                            Ok(())
                        })();
                        if let Err(e) = extract_res {
                            let _ = fs::remove_file(&tmp_out);
                            return Err(e);
                        }
                        if dest_path.exists() {
                            let _ = fs::remove_file(&dest_path);
                        }
                        if let Err(e) = fs::rename(&tmp_out, &dest_path) {
                            let _ = fs::remove_file(&tmp_out);
                            return Err(e.into());
                        }
                    }
                    TransferItem::BagEntry {
                        parent,
                        bag_name,
                        idx_name,
                        entry_name,
                        ..
                    } => {
                        if overwrite && dest_path.is_dir() {
                            fs::remove_dir_all(&dest_path)?;
                        }
                        let (wav_bytes, _) = crate::mix::bag::read_bag_entry_wav_bytes(
                            parent, bag_name, idx_name, entry_name,
                        )?;
                        let tmp_out = clean_dest_dir.join(format!(
                            "{}.ame-tmp.{}.{}",
                            dest_name,
                            std::process::id(),
                            item_idx
                        ));
                        let write_res = (|| -> AmeResult<()> {
                            let mut f = File::create(&tmp_out)?;
                            f.write_all(&wav_bytes)?;
                            f.sync_all()?;
                            Ok(())
                        })();
                        if let Err(e) = write_res {
                            let _ = fs::remove_file(&tmp_out);
                            return Err(e);
                        }
                        if dest_path.exists() {
                            let _ = fs::remove_file(&dest_path);
                        }
                        if let Err(e) = fs::rename(&tmp_out, &dest_path) {
                            let _ = fs::remove_file(&tmp_out);
                            return Err(e.into());
                        }
                    }
                }

                transferred += 1;
                created_names.push(dest_name);
                transferred_indices.push(item_idx);
            }
        }
    }

    Ok(TransferResult::ok(transferred, skipped, created_names)
        .with_transferred_indices(transferred_indices))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_collect_posix_roots_dedup_sorting_and_missing_bases() {
        let base_dir = std::env::temp_dir().join(format!(
            "ame-posix-roots-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base_dir);

        let home_dir = base_dir.join("home_user");
        let mounts_a = base_dir.join("mounts_a");
        let mounts_b = base_dir.join("mounts_b");
        let missing_base = base_dir.join("does_not_exist");

        let vol_zebra = mounts_a.join("Zebra_vol");
        let vol_alpha = mounts_a.join("alpha_vol");
        let vol_beta = mounts_b.join("Beta_vol");
        let file_ignored = mounts_a.join("not_a_dir.txt");

        fs::create_dir_all(&home_dir).expect("create home");
        fs::create_dir_all(&vol_zebra).expect("create zebra");
        fs::create_dir_all(&vol_alpha).expect("create alpha");
        fs::create_dir_all(&vol_beta).expect("create beta");
        fs::write(&file_ignored, b"plain file").expect("write file");

        // Missing base + no home still yields ["/"] cleanly.
        assert_eq!(
            collect_posix_roots(None, &[missing_base.as_path()]),
            vec!["/".to_string()]
        );

        // Passing duplicate mount_bases and a non-existent base deduplicates and ignores files/missing dirs.
        let roots = collect_posix_roots(
            Some(&home_dir),
            &[
                mounts_a.as_path(),
                mounts_b.as_path(),
                mounts_a.as_path(),
                missing_base.as_path(),
            ],
        );

        let expected_home = canonical_clean_path(&home_dir)
            .to_string_lossy()
            .to_string();
        let expected_alpha = canonical_clean_path(&vol_alpha)
            .to_string_lossy()
            .to_string();
        let expected_zebra = canonical_clean_path(&vol_zebra)
            .to_string_lossy()
            .to_string();
        let expected_beta = canonical_clean_path(&vol_beta)
            .to_string_lossy()
            .to_string();

        // Case-insensitive sort places alpha_vol before Zebra_vol (unlike ASCII where 'Z' < 'a').
        assert_eq!(
            roots,
            vec![
                "/".to_string(),
                expected_home,
                expected_alpha.clone(),
                expected_zebra.clone(),
                expected_beta,
            ]
        );

        // Home identical to one of the discovered mounts is never duplicated.
        let roots_home_in_mounts =
            collect_posix_roots(Some(&vol_alpha), &[mounts_a.as_path()]);
        assert_eq!(
            roots_home_in_mounts,
            vec!["/".to_string(), expected_alpha, expected_zebra]
        );

        let _ = fs::remove_dir_all(&base_dir);
    }
}
