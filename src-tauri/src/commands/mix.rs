use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::commands::fs::is_bag_compatible_audio_ext;
use crate::commands::{
    check_expected_generation, lock_sorted_roots, resolve_mix_location, stamp_path_and_parent,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{
    self, has_mix_extension, is_path_same_or_descendant, validate_filename, TransferItem,
};
use crate::media::audio::{prepare_bag_entry_payload, BagCompressionMode};
use crate::mix::bag::{
    delete_bag_entries_unlocked, enclosing_root_path, insert_into_bag_unlocked,
    notify_parent_mutated, read_bag_entry_raw, read_bag_entry_wav_bytes, sanitize_bag_stem,
    stamp_parent_internal_writes, BagInsertItem,
};
use crate::mix::reader::{
    extract_mix_entry_to_writer, read_mix_entry_slice_info, verify_mix_checksum as mix_verify,
};
use crate::mix::writer::{
    cancel_pending_swap as mix_cancel_pending, create_empty_mix, delete_from_mix,
    duplicate_in_mix, insert_into_mix, make_sibling_temp_path, rename_in_mix, retry_atomic_swap,
    save_pending_as_copy as mix_save_pending_copy, update_mix_options as mix_update_options,
    DuplicateSpec, InsertSource, MixWriteOptions, TempFileGuard,
};
use crate::mix::{
    ChecksumReport, ConflictPolicy, ItemResolution, Location, MixGame, NestedMixStep,
    TransferResult,
};
use crate::state::{canonical_clean_path, normalize_root_key, AppState, ItemsRemovedEvent};

const MAX_BAG_IMPORT_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMixResponse {
    pub created_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePendingCopyResponse {
    pub saved_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateItemInput {
    pub old_id: u32,
    #[serde(default)]
    pub old_name: Option<String>,
    pub new_name: String,
}

#[derive(Debug, Clone)]
enum CutSourceOrigin {
    DiskFile(PathBuf),
    MixEntry {
        root_path: PathBuf,
        nested_chain: Vec<NestedMixStep>,
        entry_id: u32,
    },
    BagEntry {
        parent: Location,
        bag_name: String,
        idx_name: String,
        entry_name: String,
    },
}

fn collect_disk_files_for_mix(
    dir: &Path,
    out: &mut Vec<InsertSource>,
    origins: &mut Vec<CutSourceOrigin>,
) -> AmeResult<()> {
    for entry_res in fs::read_dir(dir)? {
        let entry = entry_res?;
        let p = entry.path();
        let meta = fs::metadata(&p)?;
        if meta.is_dir() {
            collect_disk_files_for_mix(&p, out, origins)?;
        } else if meta.is_file() {
            let clean = canonical_clean_path(&p);
            let name = clean
                .file_name()
                .ok_or_else(|| AmeError::InvalidPath(clean.to_string_lossy().to_string()))?
                .to_string_lossy()
                .to_string();
            origins.push(CutSourceOrigin::DiskFile(clean.clone()));
            out.push(InsertSource::DiskFile {
                path: clean,
                target_name: name,
            });
        }
    }
    Ok(())
}

fn collect_disk_files_for_bag(dir: &Path, out: &mut Vec<(PathBuf, String)>) -> AmeResult<()> {
    for entry_res in fs::read_dir(dir)? {
        let entry = entry_res?;
        let p = entry.path();
        let meta = fs::metadata(&p)?;
        if meta.is_dir() {
            collect_disk_files_for_bag(&p, out)?;
        } else if meta.is_file() {
            let clean = canonical_clean_path(&p);
            let name = clean
                .file_name()
                .ok_or_else(|| AmeError::InvalidPath(clean.to_string_lossy().to_string()))?
                .to_string_lossy()
                .to_string();
            out.push((clean, name));
        }
    }
    Ok(())
}

fn collect_lock_keys_for_location(loc: &Location, lock_keys: &mut BTreeSet<String>) {
    match loc {
        Location::Mix { root_path, .. } => {
            let clean = canonical_clean_path(Path::new(root_path));
            let key = normalize_root_key(&clean.to_string_lossy());
            if !key.is_empty() {
                lock_keys.insert(key);
            }
        }
        Location::Bag { parent, .. } => {
            if let Ok(root) = enclosing_root_path(parent) {
                let key = normalize_root_key(&root.to_string_lossy());
                if !key.is_empty() {
                    lock_keys.insert(key);
                }
            }
        }
        Location::Dir { .. } => {}
    }
}

fn collect_lock_keys_for_items(items: &[TransferItem], lock_keys: &mut BTreeSet<String>) {
    for item in items {
        match item {
            TransferItem::MixEntry {
                root_path: src_root,
                ..
            } => {
                let clean_src = canonical_clean_path(Path::new(src_root));
                let src_key = normalize_root_key(&clean_src.to_string_lossy());
                if !src_key.is_empty() {
                    lock_keys.insert(src_key);
                }
            }
            TransferItem::BagEntry { parent, .. } => {
                if let Ok(root) = enclosing_root_path(parent) {
                    let key = normalize_root_key(&root.to_string_lossy());
                    if !key.is_empty() {
                        lock_keys.insert(key);
                    }
                }
            }
            TransferItem::Disk { .. } => {}
        }
    }
}

fn same_nested_chain(a: &[NestedMixStep], b: &[NestedMixStep]) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.id == y.id)
}

fn same_location(a: &Location, b: &Location) -> bool {
    match (a, b) {
        (Location::Dir { path: pa }, Location::Dir { path: pb }) => {
            normalize_root_key(&canonical_clean_path(Path::new(pa)).to_string_lossy())
                == normalize_root_key(&canonical_clean_path(Path::new(pb)).to_string_lossy())
        }
        (
            Location::Mix {
                root_path: ra,
                nested_chain: ca,
            },
            Location::Mix {
                root_path: rb,
                nested_chain: cb,
            },
        ) => {
            normalize_root_key(&canonical_clean_path(Path::new(ra)).to_string_lossy())
                == normalize_root_key(&canonical_clean_path(Path::new(rb)).to_string_lossy())
                && same_nested_chain(ca, cb)
        }
        (
            Location::Bag {
                parent: pa,
                bag_name: ba,
                idx_name: ia,
            },
            Location::Bag {
                parent: pb,
                bag_name: bb,
                idx_name: ib,
            },
        ) => {
            same_location(pa, pb)
                && ba.eq_ignore_ascii_case(bb)
                && ia.eq_ignore_ascii_case(ib)
        }
        _ => false,
    }
}

fn location_group_key(loc: &Location) -> String {
    match loc {
        Location::Dir { path } => format!(
            "dir:{}",
            normalize_root_key(&canonical_clean_path(Path::new(path)).to_string_lossy())
        ),
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let chain_str: String = nested_chain
                .iter()
                .map(|s| format!("{:08X}", s.id))
                .collect::<Vec<_>>()
                .join("/");
            format!(
                "mix:{}:{}",
                normalize_root_key(&canonical_clean_path(Path::new(root_path)).to_string_lossy()),
                chain_str
            )
        }
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => format!(
            "bag:{}:{}:{}",
            location_group_key(parent),
            bag_name.to_ascii_lowercase(),
            idx_name.to_ascii_lowercase()
        ),
    }
}

/// Prevents destructive self-moves where cutting a disk archive/folder or nested archive into itself
/// would delete the destination container during post-commit source cleanup.
fn validate_cut_containment(items: &[TransferItem], destination: &Location) -> AmeResult<()> {
    let mut dest_archive_disk_paths: Vec<PathBuf> = Vec::new();
    match destination {
        Location::Mix { root_path, .. } => {
            dest_archive_disk_paths.push(canonical_clean_path(Path::new(root_path)));
        }
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => match parent.as_ref() {
            Location::Dir { path } => {
                let clean_dir = canonical_clean_path(Path::new(path));
                dest_archive_disk_paths.push(clean_dir.join(bag_name));
                dest_archive_disk_paths.push(clean_dir.join(idx_name));
            }
            Location::Mix { root_path, .. } => {
                dest_archive_disk_paths.push(canonical_clean_path(Path::new(root_path)));
            }
            Location::Bag { .. } => {}
        },
        Location::Dir { .. } => {}
    }

    for item in items {
        match item {
            TransferItem::Disk { path, .. } => {
                if !dest_archive_disk_paths.is_empty() {
                    let clean_src = canonical_clean_path(Path::new(path));
                    for dest_path in &dest_archive_disk_paths {
                        if is_path_same_or_descendant(dest_path, &clean_src) {
                            return Err(AmeError::InvalidPath(format!(
                                "Cannot move '{}' into itself.",
                                clean_src.display()
                            )));
                        }
                    }
                }
            }
            TransferItem::MixEntry {
                root_path: src_root,
                nested_chain: src_chain,
                entry_id,
                entry_name,
                ..
            } => {
                let src_root_key =
                    normalize_root_key(&canonical_clean_path(Path::new(src_root)).to_string_lossy());
                match destination {
                    Location::Mix {
                        root_path: dest_root,
                        nested_chain: dest_chain,
                    } => {
                        let dest_root_key = normalize_root_key(
                            &canonical_clean_path(Path::new(dest_root)).to_string_lossy(),
                        );
                        if src_root_key == dest_root_key
                            && dest_chain.len() > src_chain.len()
                            && same_nested_chain(&dest_chain[..src_chain.len()], src_chain)
                            && dest_chain[src_chain.len()].id == *entry_id
                        {
                            return Err(AmeError::InvalidPath(format!(
                                "Cannot move nested archive '{}' into itself.",
                                entry_name
                            )));
                        }
                    }
                    Location::Bag {
                        parent,
                        bag_name,
                        idx_name,
                    } => {
                        if let Location::Mix {
                            root_path: dest_root,
                            nested_chain: dest_chain,
                        } = parent.as_ref()
                        {
                            let dest_root_key = normalize_root_key(
                                &canonical_clean_path(Path::new(dest_root)).to_string_lossy(),
                            );
                            if src_root_key == dest_root_key
                                && dest_chain.len() >= src_chain.len()
                                && same_nested_chain(&dest_chain[..src_chain.len()], src_chain)
                            {
                                let hits_nested_mix = dest_chain.len() > src_chain.len()
                                    && dest_chain[src_chain.len()].id == *entry_id;
                                let hits_bag_or_idx = dest_chain.len() == src_chain.len()
                                    && (entry_name.eq_ignore_ascii_case(bag_name)
                                        || entry_name.eq_ignore_ascii_case(idx_name));
                                if hits_nested_mix || hits_bag_or_idx {
                                    return Err(AmeError::InvalidPath(format!(
                                        "Cannot move archive '{}' into itself.",
                                        entry_name
                                    )));
                                }
                            }
                        }
                    }
                    Location::Dir { .. } => {}
                }
            }
            TransferItem::BagEntry { .. } => {}
        }
    }

    Ok(())
}

/// Returns true when cutting an entry back into the exact same archive container with no rename.
fn is_same_container_cut_item(item: &TransferItem, destination: &Location) -> bool {
    match (item, destination) {
        (
            TransferItem::MixEntry {
                root_path: src_root,
                nested_chain: src_chain,
                target_name,
                ..
            },
            Location::Mix {
                root_path: dest_root,
                nested_chain: dest_chain,
            },
        ) => {
            let no_rename = target_name
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            no_rename
                && normalize_root_key(&canonical_clean_path(Path::new(src_root)).to_string_lossy())
                    == normalize_root_key(
                        &canonical_clean_path(Path::new(dest_root)).to_string_lossy(),
                    )
                && same_nested_chain(src_chain, dest_chain)
        }
        (
            TransferItem::BagEntry {
                parent: src_parent,
                bag_name: src_bag,
                idx_name: src_idx,
                target_name,
                ..
            },
            Location::Bag {
                parent: dest_parent,
                bag_name: dest_bag,
                idx_name: dest_idx,
            },
        ) => {
            let no_rename = target_name
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            no_rename
                && same_location(src_parent, dest_parent)
                && src_bag.eq_ignore_ascii_case(dest_bag)
                && src_idx.eq_ignore_ascii_case(dest_idx)
        }
        _ => false,
    }
}

/// Fast pre-check rejecting known non-audio extensions before allocating/decoding bytes for a `.bag`.
fn validate_bag_audio_extension(name: &str, name_known: bool) -> AmeResult<()> {
    if !name_known {
        return Ok(());
    }
    if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
        if !is_bag_compatible_audio_ext(ext) {
            return Err(AmeError::UnsupportedFormat(format!(
                "Audio banks (.bag) only accept audio files (.wav, .aud, .voc, .mp3, .ogg, .flac). Cannot import '{}'.",
                name
            )));
        }
    }
    Ok(())
}

/// Removes empty directories strictly bottom-up; directories still containing skipped files stay intact.
fn prune_empty_dirs_bottom_up(dir: &Path) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return false,
    };
    let mut remaining = 0usize;
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                remaining += 1;
                continue;
            }
        };
        let p = entry.path();
        if p.is_dir() {
            if !prune_empty_dirs_bottom_up(&p) {
                remaining += 1;
            }
        } else {
            remaining += 1;
        }
    }
    if remaining == 0 {
        fs::remove_dir(dir).is_ok()
    } else {
        false
    }
}

/// Removes only the source items that were actually transferred (never skipped items) after
/// destination commit succeeded. Callers must hold all involved archive root locks.
fn cleanup_cut_sources(
    state: &AppState,
    origins: &[CutSourceOrigin],
    transferred_indices: &[usize],
    cut_source_dirs: &[PathBuf],
    skip_disk_cleanup: bool,
    source_pane_id: Option<&str>,
) -> AmeResult<()> {
    if transferred_indices.is_empty() {
        return Ok(());
    }

    let mut seen_idx: HashSet<usize> = HashSet::with_capacity(transferred_indices.len());
    let mut disk_files: Vec<PathBuf> = Vec::new();
    let mut mix_groups: BTreeMap<(String, Vec<u32>), (PathBuf, Vec<NestedMixStep>, Vec<u32>)> =
        BTreeMap::new();
    let mut bag_groups: BTreeMap<(String, String, String), (Location, String, String, Vec<String>)> =
        BTreeMap::new();

    for &idx in transferred_indices {
        if !seen_idx.insert(idx) {
            continue;
        }
        let Some(origin) = origins.get(idx) else {
            continue;
        };
        match origin {
            CutSourceOrigin::DiskFile(path) => {
                if !skip_disk_cleanup {
                    disk_files.push(path.clone());
                }
            }
            CutSourceOrigin::MixEntry {
                root_path,
                nested_chain,
                entry_id,
            } => {
                let root_key = normalize_root_key(&root_path.to_string_lossy());
                let chain_ids: Vec<u32> = nested_chain.iter().map(|s| s.id).collect();
                let entry = mix_groups
                    .entry((root_key, chain_ids))
                    .or_insert_with(|| (root_path.clone(), nested_chain.clone(), Vec::new()));
                if !entry.2.contains(entry_id) {
                    entry.2.push(*entry_id);
                }
            }
            CutSourceOrigin::BagEntry {
                parent,
                bag_name,
                idx_name,
                entry_name,
            } => {
                let key = (
                    location_group_key(parent),
                    bag_name.to_ascii_lowercase(),
                    idx_name.to_ascii_lowercase(),
                );
                let entry = bag_groups.entry(key).or_insert_with(|| {
                    (
                        parent.clone(),
                        bag_name.clone(),
                        idx_name.clone(),
                        Vec::new(),
                    )
                });
                entry.3.push(entry_name.clone());
            }
        }
    }

    // Delete moved disk files and prune source directories that became empty.
    if !skip_disk_cleanup && !disk_files.is_empty() {
        let mut removed_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut pruned_dir_keys: BTreeSet<String> = BTreeSet::new();
        for file_path in &disk_files {
            stamp_path_and_parent(state, file_path);
            match fs::remove_file(file_path) {
                Ok(()) => {
                    if let (Some(parent), Some(fname)) = (file_path.parent(), file_path.file_name()) {
                        let pk = normalize_root_key(&parent.to_string_lossy());
                        if !pk.is_empty() {
                            removed_by_parent
                                .entry(pk)
                                .or_default()
                                .push(fname.to_string_lossy().to_string());
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(AmeError::Io(format!(
                        "Transferred to destination, but could not remove original file '{}': {}",
                        file_path.display(),
                        e
                    )));
                }
            }
        }
        for dir in cut_source_dirs {
            stamp_path_and_parent(state, dir);
            if prune_empty_dirs_bottom_up(dir) {
                if let (Some(parent), Some(dname)) = (dir.parent(), dir.file_name()) {
                    let pk = normalize_root_key(&parent.to_string_lossy());
                    if !pk.is_empty() {
                        removed_by_parent
                            .entry(pk)
                            .or_default()
                            .push(dname.to_string_lossy().to_string());
                    }
                }
                let dk = normalize_root_key(&dir.to_string_lossy());
                if !dk.is_empty() {
                    pruned_dir_keys.insert(dk);
                }
            }
        }
        for (pk, removed_names) in removed_by_parent {
            let new_gen = state.bump_generation_silent(&pk);
            state.emit_items_removed(ItemsRemovedEvent {
                root_key: pk,
                container_kind: "dir".to_string(),
                nested_chain_ids: Vec::new(),
                bag_name: None,
                idx_name: None,
                removed_names,
                removed_ids: Vec::new(),
                generation: new_gen,
            });
        }
        for dk in pruned_dir_keys {
            state.bump_and_notify(&dk, source_pane_id, "itemsMoved");
        }
    }

    // Remove moved entries from source MIX archives in one batched rewrite per container.
    for (_, (src_root, src_chain, ids)) in mix_groups {
        if ids.is_empty() {
            continue;
        }
        stamp_path_and_parent(state, &src_root);
        let del_res = delete_from_mix(&src_root, &src_chain, &ids).map_err(|e| {
            AmeError::Io(format!(
                "Transferred to destination, but could not remove moved entries from '{}': {}",
                src_root.display(),
                e
            ))
        })?;
        if del_res.status == "swapLocked" {
            if let Some(ref tmp) = del_res.pending_temp_path {
                let _ = fs::remove_file(tmp);
            }
            let detail = del_res
                .lock_message
                .unwrap_or_else(|| "file is locked or read-only".to_string());
            return Err(AmeError::Io(format!(
                "Transferred to destination, but could not remove moved entries from locked archive '{}' ({}).",
                src_root.display(),
                detail
            )));
        }
        let src_root_key = normalize_root_key(&src_root.to_string_lossy());
        let new_gen = state.bump_generation_silent(&src_root_key);
        let chain_ids: Vec<u32> = src_chain.iter().map(|s| s.id).collect();
        state.emit_items_removed(ItemsRemovedEvent {
            root_key: src_root_key.clone(),
            container_kind: "mix".to_string(),
            nested_chain_ids: chain_ids,
            bag_name: None,
            idx_name: None,
            removed_names: Vec::new(),
            removed_ids: ids,
            generation: new_gen,
        });
        if let Some(parent) = src_root.parent() {
            let parent_key = normalize_root_key(&parent.to_string_lossy());
            if !parent_key.is_empty() && parent_key != src_root_key {
                state.bump_and_notify(&parent_key, source_pane_id, "itemsMoved");
            }
        }
    }

    // Remove moved entries from source BAG banks in one batched repack per bank.
    for (_, (src_parent, src_bag, src_idx, entry_names)) in bag_groups {
        if entry_names.is_empty() {
            continue;
        }
        stamp_parent_internal_writes(state, &src_parent, &src_bag, &src_idx);
        let deleted =
            delete_bag_entries_unlocked(&src_parent, &src_bag, &src_idx, &entry_names).map_err(
                |e| {
                    AmeError::Io(format!(
                        "Transferred to destination, but could not remove moved sounds from '{}': {}",
                        src_bag, e
                    ))
                },
            )?;
        if deleted > 0 {
            let (parent_root_key, parent_chain_ids) = match &src_parent {
                Location::Dir { path } => (
                    normalize_root_key(&canonical_clean_path(Path::new(path)).to_string_lossy()),
                    Vec::new(),
                ),
                Location::Mix {
                    root_path,
                    nested_chain,
                } => (
                    normalize_root_key(&canonical_clean_path(Path::new(root_path)).to_string_lossy()),
                    nested_chain.iter().map(|s| s.id).collect(),
                ),
                Location::Bag { .. } => (String::new(), Vec::new()),
            };
            let new_gen = state.bump_generation_silent(&parent_root_key);
            state.emit_items_removed(ItemsRemovedEvent {
                root_key: parent_root_key.clone(),
                container_kind: "bag".to_string(),
                nested_chain_ids: parent_chain_ids,
                bag_name: Some(src_bag),
                idx_name: Some(src_idx),
                removed_names: entry_names,
                removed_ids: Vec::new(),
                generation: new_gen,
            });
            if let Location::Mix { root_path, .. } = &src_parent {
                let clean_root = canonical_clean_path(Path::new(root_path));
                if let Some(parent_dir) = clean_root.parent() {
                    let pk = normalize_root_key(&parent_dir.to_string_lossy());
                    if !pk.is_empty() && pk != parent_root_key {
                        state.bump_and_notify(&pk, source_pane_id, "itemsMoved");
                    }
                }
            }
        }
    }

    Ok(())
}

fn prepare_disk_file_for_bag(
    file_path: &Path,
    src_name: &str,
    dest_name: &str,
) -> AmeResult<BagInsertItem> {
    validate_bag_audio_extension(src_name, true)?;
    let meta = fs::metadata(file_path)?;
    if meta.len() > MAX_BAG_IMPORT_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Audio file '{}' ({} bytes) exceeds maximum import limit ({} bytes).",
            src_name,
            meta.len(),
            MAX_BAG_IMPORT_BYTES
        )));
    }
    let bytes = fs::read(file_path)?;
    let prepared = prepare_bag_entry_payload(src_name, &bytes, BagCompressionMode::KeepOrIma)?;
    let stem_name = sanitize_bag_stem(dest_name)?;
    Ok(BagInsertItem {
        stem_name,
        raw_data: prepared.raw_data,
        sample_rate: prepared.sample_rate,
        flags: prepared.flags,
        chunk_size: prepared.chunk_size,
    })
}

#[tauri::command]
pub async fn create_mix(
    app: AppHandle,
    dir_path: String,
    file_name: String,
    game: MixGame,
    encrypted: bool,
    checksum: bool,
    include_lmd: bool,
    source_pane_id: Option<String>,
) -> AmeResult<CreateMixResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let valid_raw = validate_filename(&file_name)?;
        let final_name = if !has_mix_extension(Path::new(&valid_raw)) && !valid_raw.contains('.') {
            format!("{}.mix", valid_raw)
        } else {
            valid_raw
        };

        let dir = Path::new(&dir_path);
        if !dir.is_dir() {
            return Err(AmeError::NotFound(dir_path));
        }
        let clean_dir = canonical_clean_path(dir);
        let dest_path = clean_dir.join(&final_name);
        if dest_path.exists() {
            return Err(AmeError::AlreadyExists(final_name));
        }

        let root_key = normalize_root_key(&dest_path.to_string_lossy());
        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        stamp_path_and_parent(&state, &dest_path);

        let opts = MixWriteOptions {
            game,
            encrypted,
            checksum,
            include_lmd,
        };
        create_empty_mix(&dest_path, &opts)?;

        let clean_dest = canonical_clean_path(&dest_path);
        state.bump_and_notify_path(&clean_dest, source_pane_id.as_deref(), "mixCreated");

        Ok(CreateMixResponse {
            created_path: clean_dest.to_string_lossy().to_string(),
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn update_mix_options(
    app: AppHandle,
    location: Location,
    expected_generation: Option<u64>,
    game: MixGame,
    encrypted: bool,
    checksum: bool,
    include_lmd: bool,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "update_mix_options")?;
        let state = app.state::<AppState>();
        let root_key = normalize_root_key(&clean_root.to_string_lossy());

        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        check_expected_generation(&state, &root_key, expected_generation)?;
        stamp_path_and_parent(&state, &clean_root);

        let opts = MixWriteOptions {
            game,
            encrypted,
            checksum,
            include_lmd,
        };
        let result = mix_update_options(&clean_root, &nested_chain, &opts)?;
        if result.status == "ok" {
            state.bump_and_notify_path(&clean_root, source_pane_id.as_deref(), "mixOptionsUpdated");
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn verify_mix_checksum(location: Location) -> AmeResult<ChecksumReport> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "verify_mix_checksum")?;
        mix_verify(&clean_root, &nested_chain)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn rename_mix_entry(
    app: AppHandle,
    location: Location,
    expected_generation: Option<u64>,
    old_id: u32,
    old_name: Option<String>,
    new_name: String,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "rename_mix_entry")?;
        let state = app.state::<AppState>();
        let root_key = normalize_root_key(&clean_root.to_string_lossy());

        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        check_expected_generation(&state, &root_key, expected_generation)?;
        stamp_path_and_parent(&state, &clean_root);

        let result = rename_in_mix(
            &clean_root,
            &nested_chain,
            old_id,
            old_name.as_deref(),
            &new_name,
        )?;
        if result.status == "ok" {
            state.bump_and_notify_path(&clean_root, source_pane_id.as_deref(), "mixEntryRenamed");
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn delete_mix_entries(
    app: AppHandle,
    location: Location,
    expected_generation: Option<u64>,
    ids: Vec<u32>,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "delete_mix_entries")?;
        let state = app.state::<AppState>();
        let root_key = normalize_root_key(&clean_root.to_string_lossy());

        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        check_expected_generation(&state, &root_key, expected_generation)?;
        stamp_path_and_parent(&state, &clean_root);

        let result = delete_from_mix(&clean_root, &nested_chain, &ids)?;
        if result.status == "ok" {
            state.bump_and_notify_path(&clean_root, source_pane_id.as_deref(), "mixEntriesDeleted");
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn duplicate_mix_entries(
    app: AppHandle,
    location: Location,
    expected_generation: Option<u64>,
    items: Vec<DuplicateItemInput>,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "duplicate_mix_entries")?;
        let state = app.state::<AppState>();
        let root_key = normalize_root_key(&clean_root.to_string_lossy());

        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        check_expected_generation(&state, &root_key, expected_generation)?;
        stamp_path_and_parent(&state, &clean_root);

        let specs: Vec<DuplicateSpec> = items
            .into_iter()
            .map(|i| DuplicateSpec {
                old_id: i.old_id,
                old_name: i.old_name,
                new_name: i.new_name,
            })
            .collect();

        let result = duplicate_in_mix(&clean_root, &nested_chain, &specs)?;
        if result.status == "ok" {
            state.bump_and_notify_path(
                &clean_root,
                source_pane_id.as_deref(),
                "mixEntriesDuplicated",
            );
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn transfer_items_core(
    state: &AppState,
    items: Vec<TransferItem>,
    destination: Location,
    is_cut: bool,
    expected_dest_generation: Option<u64>,
    conflict_policy: ConflictPolicy,
    per_item_resolutions: Option<Vec<ItemResolution>>,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    if is_cut {
        validate_cut_containment(&items, &destination)?;
    }

    // Lock every archive root involved (destination + all archive sources) in deterministic order
    // so destination commit and post-commit cut cleanup execute without deadlocks or races.
    let mut lock_keys: BTreeSet<String> = BTreeSet::new();
    collect_lock_keys_for_location(&destination, &mut lock_keys);
    collect_lock_keys_for_items(&items, &mut lock_keys);
    let root_locks = lock_sorted_roots(state, &lock_keys);
    let _guards: Vec<_> = root_locks
        .iter()
        .map(|l| l.lock().unwrap_or_else(|e| e.into_inner()))
        .collect();

    match destination {
        Location::Dir { path } => {
            let dest_dir = canonical_clean_path(Path::new(&path));
            let dest_key = normalize_root_key(&dest_dir.to_string_lossy());
            state.stamp_internal_write(&dest_key);

            let mut disk_source_meta: Vec<Option<(String, String, String, bool)>> =
                Vec::with_capacity(items.len());
            let mut origins: Vec<CutSourceOrigin> = Vec::with_capacity(items.len());
            for item in &items {
                match item {
                    TransferItem::Disk { path: src_p, .. } => {
                        let clean_src = canonical_clean_path(Path::new(src_p));
                        let is_dir = clean_src.is_dir();
                        let src_key = normalize_root_key(&clean_src.to_string_lossy());
                        let parent_key = clean_src
                            .parent()
                            .map(|p| normalize_root_key(&p.to_string_lossy()))
                            .unwrap_or_default();
                        let fname = clean_src
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_default();
                        if is_cut {
                            if !src_key.is_empty() {
                                state.stamp_internal_write(&src_key);
                            }
                            if !parent_key.is_empty() {
                                state.stamp_internal_write(&parent_key);
                            }
                        }
                        disk_source_meta.push(Some((src_key, parent_key, fname, is_dir)));
                        origins.push(CutSourceOrigin::DiskFile(clean_src));
                    }
                    TransferItem::MixEntry {
                        root_path,
                        nested_chain,
                        entry_id,
                        ..
                    } => {
                        disk_source_meta.push(None);
                        origins.push(CutSourceOrigin::MixEntry {
                            root_path: canonical_clean_path(Path::new(root_path)),
                            nested_chain: nested_chain.clone(),
                            entry_id: *entry_id,
                        });
                    }
                    TransferItem::BagEntry {
                        parent,
                        bag_name,
                        idx_name,
                        entry_name,
                        ..
                    } => {
                        disk_source_meta.push(None);
                        origins.push(CutSourceOrigin::BagEntry {
                            parent: (**parent).clone(),
                            bag_name: bag_name.clone(),
                            idx_name: idx_name.clone(),
                            entry_name: entry_name.clone(),
                        });
                    }
                }
            }

            let result = fs_ops::transfer_to_disk(
                &items,
                &dest_dir,
                is_cut,
                conflict_policy,
                per_item_resolutions.as_deref(),
            )?;

            if result.status == "ok" && result.transferred > 0 {
                let reason = if is_cut { "itemsMoved" } else { "itemsCopied" };
                let mut cleanup_res = Ok(());
                if is_cut {
                    let mut removed_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
                    let mut moved_dir_keys: BTreeSet<String> = BTreeSet::new();
                    for &idx in &result.transferred_source_indices {
                        if let Some(Some((src_key, parent_key, fname, is_dir))) =
                            disk_source_meta.get(idx)
                        {
                            if !parent_key.is_empty() && !fname.is_empty() {
                                removed_by_parent
                                    .entry(parent_key.clone())
                                    .or_default()
                                    .push(fname.clone());
                            }
                            if *is_dir && !src_key.is_empty() {
                                moved_dir_keys.insert(src_key.clone());
                            }
                        }
                    }
                    for (pk, removed_names) in removed_by_parent {
                        if pk != dest_key {
                            let new_gen = state.bump_generation_silent(&pk);
                            state.emit_items_removed(ItemsRemovedEvent {
                                root_key: pk,
                                container_kind: "dir".to_string(),
                                nested_chain_ids: Vec::new(),
                                bag_name: None,
                                idx_name: None,
                                removed_names,
                                removed_ids: Vec::new(),
                                generation: new_gen,
                            });
                        }
                    }
                    for dk in moved_dir_keys {
                        if dk != dest_key {
                            state.bump_and_notify(&dk, source_pane_id.as_deref(), reason);
                        }
                    }
                    // Disk sources were already moved by `transfer_to_disk`; clean up archive sources first.
                    cleanup_res = cleanup_cut_sources(
                        state,
                        &origins,
                        &result.transferred_source_indices,
                        &[],
                        true,
                        source_pane_id.as_deref(),
                    );
                }
                state.bump_and_notify(&dest_key, source_pane_id.as_deref(), reason);
                cleanup_res?;
            }
            Ok(result)
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let dest_loc = Location::Mix {
                root_path: root_path.clone(),
                nested_chain: nested_chain.clone(),
            };
            let clean_dest_root = canonical_clean_path(Path::new(&root_path));
            let dest_root_key = normalize_root_key(&clean_dest_root.to_string_lossy());

            check_expected_generation(state, &dest_root_key, expected_dest_generation)?;

            let mut sources: Vec<InsertSource> = Vec::with_capacity(items.len());
            let mut origins: Vec<CutSourceOrigin> = Vec::with_capacity(items.len());
            let mut cut_source_dirs: Vec<PathBuf> = Vec::new();
            let mut staged_bag_guards: Vec<TempFileGuard> = Vec::new();
            let mut same_container_skipped: usize = 0;

            for item in items {
                if is_cut && is_same_container_cut_item(&item, &dest_loc) {
                    same_container_skipped += 1;
                    continue;
                }
                match item {
                    TransferItem::Disk { path, target_name } => {
                        let p = Path::new(&path);
                        if !p.exists() {
                            return Err(AmeError::NotFound(path));
                        }
                        let clean_p = canonical_clean_path(p);
                        let meta = fs::metadata(&clean_p)?;
                        if meta.is_dir() {
                            if is_cut {
                                cut_source_dirs.push(clean_p.clone());
                            }
                            collect_disk_files_for_mix(&clean_p, &mut sources, &mut origins)?;
                        } else {
                            let tname = match target_name {
                                Some(n) if !n.trim().is_empty() => n.trim().to_string(),
                                _ => clean_p
                                    .file_name()
                                    .ok_or_else(|| AmeError::InvalidPath(path.clone()))?
                                    .to_string_lossy()
                                    .to_string(),
                            };
                            origins.push(CutSourceOrigin::DiskFile(clean_p.clone()));
                            sources.push(InsertSource::DiskFile {
                                path: clean_p,
                                target_name: tname,
                            });
                        }
                    }
                    TransferItem::MixEntry {
                        root_path: src_root,
                        nested_chain: src_chain,
                        entry_id,
                        entry_name,
                        name_known,
                        target_name,
                    } => {
                        let clean_src = canonical_clean_path(Path::new(&src_root));
                        let (abs_offset, size) =
                            read_mix_entry_slice_info(&clean_src, &src_chain, entry_id)?;
                        let has_custom_target = target_name
                            .as_deref()
                            .map(|s| !s.trim().is_empty())
                            .unwrap_or(false);
                        let preserved_id = if !name_known && !has_custom_target {
                            Some(entry_id)
                        } else {
                            None
                        };
                        let tname = match target_name {
                            Some(n) if !n.trim().is_empty() => n.trim().to_string(),
                            _ => entry_name,
                        };
                        origins.push(CutSourceOrigin::MixEntry {
                            root_path: clean_src.clone(),
                            nested_chain: src_chain,
                            entry_id,
                        });
                        sources.push(InsertSource::MixSlice {
                            root_path: clean_src,
                            abs_offset,
                            size,
                            target_name: tname,
                            preserved_id,
                        });
                    }
                    TransferItem::BagEntry {
                        parent,
                        bag_name,
                        idx_name,
                        entry_name,
                        target_name,
                    } => {
                        let (wav_bytes, _) =
                            read_bag_entry_wav_bytes(&parent, &bag_name, &idx_name, &entry_name)?;
                        let tname = match target_name {
                            Some(n) if !n.trim().is_empty() => n.trim().to_string(),
                            _ => {
                                let trimmed = entry_name.trim();
                                if trimmed.len() >= 4
                                    && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".wav")
                                {
                                    trimmed.to_string()
                                } else {
                                    format!("{trimmed}.wav")
                                }
                            }
                        };
                        let stage_path = make_sibling_temp_path(
                            &std::env::temp_dir().join("bag_extract.wav"),
                            "ame-bag-wav",
                        );
                        let guard = TempFileGuard::new(stage_path);
                        {
                            let mut f = fs::File::create(guard.path())?;
                            f.write_all(&wav_bytes)?;
                            f.sync_all()?;
                        }
                        origins.push(CutSourceOrigin::BagEntry {
                            parent: *parent,
                            bag_name,
                            idx_name,
                            entry_name,
                        });
                        sources.push(InsertSource::DiskFile {
                            path: guard.path().to_path_buf(),
                            target_name: tname,
                        });
                        staged_bag_guards.push(guard);
                    }
                }
            }

            if sources.is_empty() {
                return Ok(TransferResult::ok(0, same_container_skipped, Vec::new()));
            }

            stamp_path_and_parent(state, &clean_dest_root);

            let mut result = insert_into_mix(
                &clean_dest_root,
                &nested_chain,
                sources,
                conflict_policy,
                per_item_resolutions.as_deref(),
            )?;
            drop(staged_bag_guards);

            if result.status == "ok" {
                result.skipped += same_container_skipped;
                if result.transferred > 0 {
                    let reason = if is_cut {
                        "itemsMoved"
                    } else {
                        "mixEntriesInserted"
                    };
                    let cleanup_res = if is_cut {
                        cleanup_cut_sources(
                            state,
                            &origins,
                            &result.transferred_source_indices,
                            &cut_source_dirs,
                            false,
                            source_pane_id.as_deref(),
                        )
                    } else {
                        Ok(())
                    };
                    state.bump_and_notify_path(
                        &clean_dest_root,
                        source_pane_id.as_deref(),
                        reason,
                    );
                    cleanup_res?;
                }
            }

            Ok(result)
        }
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => {
            let dest_loc = Location::Bag {
                parent: parent.clone(),
                bag_name: bag_name.clone(),
                idx_name: idx_name.clone(),
            };
            let dest_enclosing_root = enclosing_root_path(&parent)?;
            let dest_root_key = normalize_root_key(&dest_enclosing_root.to_string_lossy());
            check_expected_generation(state, &dest_root_key, expected_dest_generation)?;

            let mut bag_items: Vec<BagInsertItem> = Vec::with_capacity(items.len());
            let mut origins: Vec<CutSourceOrigin> = Vec::with_capacity(items.len());
            let mut cut_source_dirs: Vec<PathBuf> = Vec::new();
            let mut same_container_skipped: usize = 0;

            for item in items {
                if is_cut && is_same_container_cut_item(&item, &dest_loc) {
                    same_container_skipped += 1;
                    continue;
                }
                match item {
                    TransferItem::BagEntry {
                        parent: src_parent,
                        bag_name: src_bag,
                        idx_name: src_idx,
                        entry_name,
                        target_name,
                    } => {
                        // Zero re-encode path for BAG -> BAG transfers & same-BAG duplicates
                        let mut raw =
                            read_bag_entry_raw(&src_parent, &src_bag, &src_idx, &entry_name)?;
                        if let Some(tn) = target_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            raw.stem_name = sanitize_bag_stem(tn)?;
                        }
                        origins.push(CutSourceOrigin::BagEntry {
                            parent: *src_parent,
                            bag_name: src_bag,
                            idx_name: src_idx,
                            entry_name,
                        });
                        bag_items.push(raw);
                    }
                    TransferItem::Disk { path, target_name } => {
                        let p = Path::new(&path);
                        if !p.exists() {
                            return Err(AmeError::NotFound(path));
                        }
                        let clean_p = canonical_clean_path(p);
                        let meta = fs::metadata(&clean_p)?;
                        if meta.is_dir() {
                            if is_cut {
                                cut_source_dirs.push(clean_p.clone());
                            }
                            let mut files = Vec::new();
                            collect_disk_files_for_bag(&clean_p, &mut files)?;
                            for (child_path, child_name) in files {
                                let prepared = prepare_disk_file_for_bag(
                                    &child_path,
                                    &child_name,
                                    &child_name,
                                )?;
                                origins.push(CutSourceOrigin::DiskFile(child_path));
                                bag_items.push(prepared);
                            }
                        } else {
                            let src_name = clean_p
                                .file_name()
                                .ok_or_else(|| AmeError::InvalidPath(path.clone()))?
                                .to_string_lossy()
                                .to_string();
                            let dest_name = target_name
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&src_name);
                            let prepared =
                                prepare_disk_file_for_bag(&clean_p, &src_name, dest_name)?;
                            origins.push(CutSourceOrigin::DiskFile(clean_p));
                            bag_items.push(prepared);
                        }
                    }
                    TransferItem::MixEntry {
                        root_path: src_root,
                        nested_chain: src_chain,
                        entry_id,
                        entry_name,
                        name_known,
                        target_name,
                    } => {
                        validate_bag_audio_extension(&entry_name, name_known)?;
                        let clean_src = canonical_clean_path(Path::new(&src_root));
                        let (_, sz) =
                            read_mix_entry_slice_info(&clean_src, &src_chain, entry_id)?;
                        if sz > MAX_BAG_IMPORT_BYTES {
                            return Err(AmeError::DecodeError(format!(
                                "Audio entry '{}' ({} bytes) exceeds maximum import limit ({} bytes).",
                                entry_name, sz, MAX_BAG_IMPORT_BYTES
                            )));
                        }
                        let mut bytes = Vec::with_capacity(sz as usize);
                        extract_mix_entry_to_writer(&clean_src, &src_chain, entry_id, &mut bytes)?;
                        let prepared = prepare_bag_entry_payload(
                            &entry_name,
                            &bytes,
                            BagCompressionMode::KeepOrIma,
                        )?;
                        let dest_name = target_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&entry_name);
                        let stem_name = sanitize_bag_stem(dest_name)?;
                        origins.push(CutSourceOrigin::MixEntry {
                            root_path: clean_src,
                            nested_chain: src_chain,
                            entry_id,
                        });
                        bag_items.push(BagInsertItem {
                            stem_name,
                            raw_data: prepared.raw_data,
                            sample_rate: prepared.sample_rate,
                            flags: prepared.flags,
                            chunk_size: prepared.chunk_size,
                        });
                    }
                }
            }

            if bag_items.is_empty() {
                return Ok(TransferResult::ok(0, same_container_skipped, Vec::new()));
            }

            stamp_parent_internal_writes(state, &parent, &bag_name, &idx_name);
            let mut result = insert_into_bag_unlocked(
                &parent,
                &bag_name,
                &idx_name,
                bag_items,
                conflict_policy,
                per_item_resolutions.as_deref(),
            )?;

            if result.status == "ok" {
                result.skipped += same_container_skipped;
                if result.transferred > 0 {
                    let reason = if is_cut {
                        "itemsMoved"
                    } else {
                        "bagEntriesInserted"
                    };
                    let cleanup_res = if is_cut {
                        cleanup_cut_sources(
                            state,
                            &origins,
                            &result.transferred_source_indices,
                            &cut_source_dirs,
                            false,
                            source_pane_id.as_deref(),
                        )
                    } else {
                        Ok(())
                    };
                    notify_parent_mutated(state, &parent, source_pane_id.as_deref(), reason);
                    cleanup_res?;
                }
            }

            Ok(result)
        }
    }
}

#[tauri::command]
pub async fn transfer_items(
    app: AppHandle,
    items: Vec<TransferItem>,
    destination: Location,
    is_cut: bool,
    expected_dest_generation: Option<u64>,
    conflict_policy: ConflictPolicy,
    per_item_resolutions: Option<Vec<ItemResolution>>,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        transfer_items_core(
            &state,
            items,
            destination,
            is_cut,
            expected_dest_generation,
            conflict_policy,
            per_item_resolutions,
            source_pane_id,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn retry_swap_pending(
    app: AppHandle,
    pending_temp_path: String,
    target_path: String,
    source_pane_id: Option<String>,
) -> AmeResult<TransferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let clean_target = canonical_clean_path(Path::new(&target_path));
        let root_key = normalize_root_key(&clean_target.to_string_lossy());

        let lock = state.root_lock(&root_key);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        stamp_path_and_parent(&state, &clean_target);
        let res = retry_atomic_swap(Path::new(&pending_temp_path), &clean_target)?;
        if res.status == "ok" {
            state.bump_and_notify_path(&clean_target, source_pane_id.as_deref(), "mixSwapped");
        }
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn save_pending_as_copy(
    state: State<'_, AppState>,
    pending_temp_path: String,
    dest_path: String,
) -> AmeResult<SavePendingCopyResponse> {
    let dest = Path::new(&dest_path);
    stamp_path_and_parent(&state, dest);
    let saved_path = mix_save_pending_copy(Path::new(&pending_temp_path), dest)?;
    state.bump_and_notify_path(Path::new(&saved_path), None, "mixSavedAsCopy");
    Ok(SavePendingCopyResponse { saved_path })
}

#[tauri::command]
pub fn cancel_pending_swap(pending_temp_path: String) -> AmeResult<()> {
    mix_cancel_pending(Path::new(&pending_temp_path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::bag::{create_bag, list_bag};
    use crate::mix::hash::compute_id;
    use crate::mix::reader::list_mix;

    fn make_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ame-cut-test-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_pcm16_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let riff_len = 36 + data_len;
        let mut out = Vec::with_capacity((44 + data_len) as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_len.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&1u16.to_le_bytes()); // mono
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for &s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

    fn make_ra2_mix(path: &Path, files: &[(&str, &[u8])]) {
        let opts = MixWriteOptions {
            game: MixGame::Ra2,
            encrypted: false,
            checksum: false,
            include_lmd: true,
        };
        create_empty_mix(path, &opts).unwrap();
        if files.is_empty() {
            return;
        }
        let parent = path.parent().unwrap();
        let mut sources = Vec::new();
        let mut temps = Vec::new();
        for (i, (name, bytes)) in files.iter().enumerate() {
            let tmp = parent.join(format!("seed_{i}_{name}"));
            fs::write(&tmp, bytes).unwrap();
            sources.push(InsertSource::DiskFile {
                path: tmp.clone(),
                target_name: (*name).to_string(),
            });
            temps.push(tmp);
        }
        let res = insert_into_mix(path, &[], sources, ConflictPolicy::Overwrite, None).unwrap();
        assert_eq!(res.status, "ok");
        for tmp in temps {
            let _ = fs::remove_file(tmp);
        }
    }

    #[test]
    fn test_cut_mix_to_disk_removes_transferred_and_keeps_skipped() {
        let dir = make_test_dir("mix-to-disk");
        let mix_path = dir.join("src.mix");
        let out_dir = dir.join("out");
        fs::create_dir_all(&out_dir).unwrap();
        make_ra2_mix(&mix_path, &[("alpha.txt", b"AAA"), ("beta.txt", b"BBB")]);
        // Pre-populate alpha.txt so ConflictPolicy::Skip skips it.
        fs::write(out_dir.join("alpha.txt"), b"EXISTING").unwrap();

        let state = AppState::new_for_test();
        let items = vec![
            TransferItem::MixEntry {
                root_path: mix_path.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: compute_id(MixGame::Ra2, "alpha.txt"),
                entry_name: "alpha.txt".to_string(),
                name_known: true,
                target_name: None,
            },
            TransferItem::MixEntry {
                root_path: mix_path.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: compute_id(MixGame::Ra2, "beta.txt"),
                entry_name: "beta.txt".to_string(),
                name_known: true,
                target_name: None,
            },
        ];

        let res = transfer_items_core(
            &state,
            items,
            Location::Dir {
                path: out_dir.to_string_lossy().to_string(),
            },
            true,
            None,
            ConflictPolicy::Skip,
            None,
            None,
        )
        .unwrap();

        assert_eq!(res.status, "ok");
        assert_eq!(res.transferred, 1);
        assert_eq!(res.skipped, 1);
        assert_eq!(fs::read(out_dir.join("alpha.txt")).unwrap(), b"EXISTING");
        assert_eq!(fs::read(out_dir.join("beta.txt")).unwrap(), b"BBB");

        let (_, entries) = list_mix(&mix_path, &[], false).unwrap();
        let names: Vec<String> = entries
            .iter()
            .map(|e| e.name.to_ascii_lowercase())
            .collect();
        assert!(names.contains(&"alpha.txt".to_string()));
        assert!(!names.contains(&"beta.txt".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cut_disk_to_mix_deletes_transferred_only_and_blocks_self_move() {
        let dir = make_test_dir("disk-to-mix");
        let mix_path = dir.join("dest.mix");
        make_ra2_mix(&mix_path, &[("keep.txt", b"OLD")]);

        let folder = dir.join("batch");
        fs::create_dir_all(&folder).unwrap();
        let keep_src = folder.join("keep.txt");
        let move_src = folder.join("move.txt");
        fs::write(&keep_src, b"NEW_SKIPPED").unwrap();
        fs::write(&move_src, b"MOVED_OK").unwrap();

        let state = AppState::new_for_test();
        let mix_loc = Location::Mix {
            root_path: mix_path.to_string_lossy().to_string(),
            nested_chain: Vec::new(),
        };

        // Guard: cutting dest.mix (or its parent dir) into dest.mix must fail cleanly.
        let self_err = transfer_items_core(
            &state,
            vec![TransferItem::Disk {
                path: mix_path.to_string_lossy().to_string(),
                target_name: None,
            }],
            mix_loc.clone(),
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        );
        assert!(matches!(self_err, Err(AmeError::InvalidPath(_))));
        assert!(mix_path.exists());

        // Move folder containing 1 skipped file + 1 transferred file: only move.txt is deleted; folder stays.
        let res = transfer_items_core(
            &state,
            vec![TransferItem::Disk {
                path: folder.to_string_lossy().to_string(),
                target_name: None,
            }],
            mix_loc,
            true,
            None,
            ConflictPolicy::Skip,
            None,
            None,
        )
        .unwrap();

        assert_eq!(res.status, "ok");
        assert_eq!(res.transferred, 1);
        assert_eq!(res.skipped, 1);
        assert!(keep_src.exists());
        assert!(!move_src.exists());
        assert!(folder.exists());

        let (_, entries) = list_mix(&mix_path, &[], false).unwrap();
        let names: Vec<String> = entries
            .iter()
            .map(|e| e.name.to_ascii_lowercase())
            .collect();
        assert!(names.contains(&"move.txt".to_string()));
        assert!(names.contains(&"keep.txt".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cut_mix_to_mix_same_noop_and_nested_self_guard() {
        let dir = make_test_dir("mix-to-mix");
        let src_mix = dir.join("src.mix");
        let dst_mix = dir.join("dst.mix");
        let inner_mix = dir.join("inner.mix");
        make_ra2_mix(&inner_mix, &[("inside.txt", b"IN")]);
        let inner_bytes = fs::read(&inner_mix).unwrap();
        make_ra2_mix(
            &src_mix,
            &[("unit.shp", b"SHP123"), ("inner.mix", &inner_bytes)],
        );
        make_ra2_mix(&dst_mix, &[]);

        let state = AppState::new_for_test();
        let unit_id = compute_id(MixGame::Ra2, "unit.shp");
        let inner_id = compute_id(MixGame::Ra2, "inner.mix");

        // Same-container cut is a safe no-op (entry stays intact).
        let noop_res = transfer_items_core(
            &state,
            vec![TransferItem::MixEntry {
                root_path: src_mix.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: unit_id,
                entry_name: "unit.shp".to_string(),
                name_known: true,
                target_name: None,
            }],
            Location::Mix {
                root_path: src_mix.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
            },
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        )
        .unwrap();
        assert_eq!(noop_res.transferred, 0);
        assert_eq!(noop_res.skipped, 1);

        // Cutting nested inner.mix into itself is rejected.
        let nested_self_err = transfer_items_core(
            &state,
            vec![TransferItem::MixEntry {
                root_path: src_mix.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: inner_id,
                entry_name: "inner.mix".to_string(),
                name_known: true,
                target_name: None,
            }],
            Location::Mix {
                root_path: src_mix.to_string_lossy().to_string(),
                nested_chain: vec![NestedMixStep {
                    id: inner_id,
                    name: "inner.mix".to_string(),
                }],
            },
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        );
        assert!(matches!(nested_self_err, Err(AmeError::InvalidPath(_))));

        // Move unit.shp from src.mix -> dst.mix removes it from src.mix after dst.mix succeeds.
        let move_res = transfer_items_core(
            &state,
            vec![TransferItem::MixEntry {
                root_path: src_mix.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: unit_id,
                entry_name: "unit.shp".to_string(),
                name_known: true,
                target_name: None,
            }],
            Location::Mix {
                root_path: dst_mix.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
            },
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        )
        .unwrap();
        assert_eq!(move_res.status, "ok");
        assert_eq!(move_res.transferred, 1);

        let (_, src_entries) = list_mix(&src_mix, &[], false).unwrap();
        let (_, dst_entries) = list_mix(&dst_mix, &[], false).unwrap();
        assert!(!src_entries.iter().any(|e| e.name.eq_ignore_ascii_case("unit.shp")));
        assert!(dst_entries.iter().any(|e| e.name.eq_ignore_ascii_case("unit.shp")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cut_bag_audio_validation_and_bidirectional_moves() {
        let dir = make_test_dir("bag-cut");
        let state = AppState::new_for_test();
        let dir_loc = Location::Dir {
            path: dir.to_string_lossy().to_string(),
        };
        let (bag_name, idx_name) = create_bag(&state, &dir_loc, "audio", None).unwrap();
        let bag_loc = Location::Bag {
            parent: Box::new(dir_loc.clone()),
            bag_name: bag_name.clone(),
            idx_name: idx_name.clone(),
        };

        let wav_path = dir.join("beep.wav");
        let ini_path = dir.join("rulesmd.ini");
        fs::write(&wav_path, make_pcm16_wav(&[0, 1200, -1200, 600, -600, 0], 22050)).unwrap();
        fs::write(&ini_path, b"[General]\nName=Test\n").unwrap();

        // Mixed batch with non-audio file is rejected BEFORE touching BAG or deleting beep.wav.
        let bad_res = transfer_items_core(
            &state,
            vec![
                TransferItem::Disk {
                    path: wav_path.to_string_lossy().to_string(),
                    target_name: None,
                },
                TransferItem::Disk {
                    path: ini_path.to_string_lossy().to_string(),
                    target_name: None,
                },
            ],
            bag_loc.clone(),
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        );
        assert!(matches!(bad_res, Err(AmeError::UnsupportedFormat(_))));
        assert!(wav_path.exists());
        assert!(ini_path.exists());
        assert_eq!(list_bag(&dir_loc, &bag_name, &idx_name).unwrap().1.len(), 0);

        // Cut valid WAV from disk -> BAG removes disk WAV after BAG commit.
        let to_bag = transfer_items_core(
            &state,
            vec![TransferItem::Disk {
                path: wav_path.to_string_lossy().to_string(),
                target_name: None,
            }],
            bag_loc.clone(),
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        )
        .unwrap();
        assert_eq!(to_bag.status, "ok");
        assert_eq!(to_bag.transferred, 1);
        assert!(!wav_path.exists());
        assert_eq!(list_bag(&dir_loc, &bag_name, &idx_name).unwrap().1.len(), 1);

        // Cut WAV from BAG -> MIX inserts WAV into MIX and removes it from BAG.
        let mix_path = dir.join("sounds.mix");
        make_ra2_mix(&mix_path, &[]);
        let bag_to_mix = transfer_items_core(
            &state,
            vec![TransferItem::BagEntry {
                parent: Box::new(dir_loc.clone()),
                bag_name: bag_name.clone(),
                idx_name: idx_name.clone(),
                entry_name: "beep.wav".to_string(),
                target_name: None,
            }],
            Location::Mix {
                root_path: mix_path.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
            },
            true,
            None,
            ConflictPolicy::Overwrite,
            None,
            None,
        )
        .unwrap();
        assert_eq!(bag_to_mix.status, "ok");
        assert_eq!(bag_to_mix.transferred, 1);
        assert_eq!(list_bag(&dir_loc, &bag_name, &idx_name).unwrap().1.len(), 0);
        let (_, mix_entries) = list_mix(&mix_path, &[], false).unwrap();
        assert!(mix_entries.iter().any(|e| e.name.eq_ignore_ascii_case("beep.wav")));

        let _ = fs::remove_dir_all(&dir);
    }
}
