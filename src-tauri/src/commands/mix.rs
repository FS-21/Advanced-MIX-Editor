use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::commands::{
    check_expected_generation, lock_sorted_roots, resolve_mix_location, stamp_path_and_parent,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{self, has_mix_extension, validate_filename, TransferItem};
use crate::media::audio::{prepare_bag_entry_payload, BagCompressionMode};
use crate::mix::bag::{
    insert_into_bag, read_bag_entry_raw, read_bag_entry_wav_bytes, sanitize_bag_stem,
    BagInsertItem,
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
use crate::mix::{ChecksumReport, ConflictPolicy, ItemResolution, Location, MixGame, TransferResult};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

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

fn collect_disk_files_for_mix(dir: &Path, out: &mut Vec<InsertSource>) -> AmeResult<()> {
    for entry_res in fs::read_dir(dir)? {
        let entry = entry_res?;
        let p = entry.path();
        let meta = fs::metadata(&p)?;
        if meta.is_dir() {
            collect_disk_files_for_mix(&p, out)?;
        } else if meta.is_file() {
            let clean = canonical_clean_path(&p);
            let name = clean
                .file_name()
                .ok_or_else(|| AmeError::InvalidPath(clean.to_string_lossy().to_string()))?
                .to_string_lossy()
                .to_string();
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

fn collect_enclosing_mix_root_key(loc: &Location, lock_keys: &mut BTreeSet<String>) {
    match loc {
        Location::Mix { root_path, .. } => {
            let clean = canonical_clean_path(Path::new(root_path));
            let key = normalize_root_key(&clean.to_string_lossy());
            if !key.is_empty() {
                lock_keys.insert(key);
            }
        }
        Location::Bag { parent, .. } => {
            collect_enclosing_mix_root_key(parent, lock_keys);
        }
        Location::Dir { .. } => {}
    }
}

fn prepare_disk_file_for_bag(
    file_path: &Path,
    src_name: &str,
    dest_name: &str,
) -> AmeResult<BagInsertItem> {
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
    // STRICT RULE: Cut is forbidden whenever ANY source is MixEntry/BagEntry OR destination is Mix/Bag.
    if is_cut
        && (matches!(destination, Location::Mix { .. } | Location::Bag { .. })
            || items.iter().any(|item| {
                matches!(
                    item,
                    TransferItem::MixEntry { .. } | TransferItem::BagEntry { .. }
                )
            }))
    {
        return Err(AmeError::CutNotAllowedForMix);
    }

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();

        match destination {
            Location::Dir { path } => {
                let dest_dir = canonical_clean_path(Path::new(&path));
                let dest_key = normalize_root_key(&dest_dir.to_string_lossy());
                state.stamp_internal_write(&dest_key);

                let mut source_notify_keys: BTreeSet<String> = BTreeSet::new();
                if is_cut {
                    for item in &items {
                        if let TransferItem::Disk { path: src_p, .. } = item {
                            let clean_src = canonical_clean_path(Path::new(src_p));
                            let src_key = normalize_root_key(&clean_src.to_string_lossy());
                            if !src_key.is_empty() {
                                state.stamp_internal_write(&src_key);
                                source_notify_keys.insert(src_key);
                            }
                            if let Some(parent) = clean_src.parent() {
                                let pk = normalize_root_key(&parent.to_string_lossy());
                                if !pk.is_empty() {
                                    state.stamp_internal_write(&pk);
                                    source_notify_keys.insert(pk);
                                }
                            }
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
                    state.bump_and_notify(&dest_key, source_pane_id.as_deref(), reason);
                    for sk in source_notify_keys {
                        if sk != dest_key {
                            state.bump_and_notify(&sk, source_pane_id.as_deref(), reason);
                        }
                    }
                }
                Ok(result)
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                let clean_dest_root = canonical_clean_path(Path::new(&root_path));
                let dest_root_key = normalize_root_key(&clean_dest_root.to_string_lossy());

                // Collect all MIX roots involved (destination + any MixEntry/BagEntry-in-MIX sources) and lock in deterministic order.
                let mut lock_keys: BTreeSet<String> = BTreeSet::new();
                lock_keys.insert(dest_root_key.clone());
                for item in &items {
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
                            collect_enclosing_mix_root_key(parent, &mut lock_keys);
                        }
                        TransferItem::Disk { .. } => {}
                    }
                }

                let root_locks = lock_sorted_roots(&state, &lock_keys);
                let _guards: Vec<_> = root_locks
                    .iter()
                    .map(|l| l.lock().unwrap_or_else(|e| e.into_inner()))
                    .collect();

                check_expected_generation(&state, &dest_root_key, expected_dest_generation)?;

                let mut sources: Vec<InsertSource> = Vec::with_capacity(items.len());
                let mut staged_bag_guards: Vec<TempFileGuard> = Vec::new();
                for item in items {
                    match item {
                        TransferItem::Disk { path, target_name } => {
                            let p = Path::new(&path);
                            if !p.exists() {
                                return Err(AmeError::NotFound(path));
                            }
                            let clean_p = canonical_clean_path(p);
                            let meta = fs::metadata(&clean_p)?;
                            if meta.is_dir() {
                                collect_disk_files_for_mix(&clean_p, &mut sources)?;
                            } else {
                                let tname = match target_name {
                                    Some(n) if !n.trim().is_empty() => n.trim().to_string(),
                                    _ => clean_p
                                        .file_name()
                                        .ok_or_else(|| AmeError::InvalidPath(path.clone()))?
                                        .to_string_lossy()
                                        .to_string(),
                                };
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
                            let (wav_bytes, _) = read_bag_entry_wav_bytes(
                                &parent,
                                &bag_name,
                                &idx_name,
                                &entry_name,
                            )?;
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
                            sources.push(InsertSource::DiskFile {
                                path: guard.path().to_path_buf(),
                                target_name: tname,
                            });
                            staged_bag_guards.push(guard);
                        }
                    }
                }

                if sources.is_empty() {
                    return Ok(TransferResult::ok(0, 0, Vec::new()));
                }

                stamp_path_and_parent(&state, &clean_dest_root);

                let result = insert_into_mix(
                    &clean_dest_root,
                    &nested_chain,
                    sources,
                    conflict_policy,
                    per_item_resolutions.as_deref(),
                )?;
                drop(staged_bag_guards);

                if result.status == "ok" && result.transferred > 0 {
                    state.bump_and_notify_path(
                        &clean_dest_root,
                        source_pane_id.as_deref(),
                        "mixEntriesInserted",
                    );
                }

                Ok(result)
            }
            Location::Bag {
                parent,
                bag_name,
                idx_name,
            } => {
                let mut bag_items: Vec<BagInsertItem> = Vec::with_capacity(items.len());
                for item in items {
                    match item {
                        TransferItem::BagEntry {
                            parent: src_parent,
                            bag_name: src_bag,
                            idx_name: src_idx,
                            entry_name,
                            target_name,
                        } => {
                            // Zero re-encode path for BAG -> BAG transfers & same-BAG duplicates
                            let mut raw = read_bag_entry_raw(
                                &src_parent,
                                &src_bag,
                                &src_idx,
                                &entry_name,
                            )?;
                            if let Some(tn) = target_name
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                raw.stem_name = sanitize_bag_stem(tn)?;
                            }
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
                                let mut files = Vec::new();
                                collect_disk_files_for_bag(&clean_p, &mut files)?;
                                for (child_path, child_name) in files {
                                    bag_items.push(prepare_disk_file_for_bag(
                                        &child_path,
                                        &child_name,
                                        &child_name,
                                    )?);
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
                                bag_items.push(prepare_disk_file_for_bag(
                                    &clean_p, &src_name, dest_name,
                                )?);
                            }
                        }
                        TransferItem::MixEntry {
                            root_path: src_root,
                            nested_chain: src_chain,
                            entry_id,
                            entry_name,
                            target_name,
                            ..
                        } => {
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
                            extract_mix_entry_to_writer(
                                &clean_src, &src_chain, entry_id, &mut bytes,
                            )?;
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
                    return Ok(TransferResult::ok(0, 0, Vec::new()));
                }

                insert_into_bag(
                    &state,
                    &parent,
                    &bag_name,
                    &idx_name,
                    bag_items,
                    conflict_policy,
                    per_item_resolutions.as_deref(),
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                )
            }
        }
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
