//! Shared conflict-policy parsing and atomic single/batch output writers for disk and MIX destinations.

use std::collections::HashSet;
use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::commands::media::save_media_bytes;
use crate::commands::{check_expected_generation, stamp_path_and_parent};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{suggest_disk_suffix_name, validate_filename};
use crate::media::{MediaSaveDest, MediaSaveResult};
use crate::mix::writer::{insert_into_mix, InsertSource};
use crate::mix::{ConflictPolicy, Location, TransferResult};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

static STAGE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempStageGuard(PathBuf);

impl Drop for TempStageGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Controls how a locked target MIX archive (`swapLocked`) is surfaced to callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SwapLockBehavior {
    /// Remove any staged temporary archive and return an `AmeError::Io` error.
    Error,
    /// Preserve the `swapLocked` `TransferResult` so callers can handle recovery flows.
    ReturnResult,
}

/// Domain-specific error message, temp-file prefix, and swap-lock behavior for output saves.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OutputSaveOptions<'a> {
    pub bag_unsupported_msg: &'a str,
    pub stage_prefix: &'a str,
    pub swap_lock: SwapLockBehavior,
}

/// Parses a frontend conflict-policy string into a `ConflictPolicy` (defaults to `KeepBoth`).
pub(crate) fn parse_conflict_policy_str(raw: Option<&str>) -> ConflictPolicy {
    match raw.unwrap_or("rename").trim().to_ascii_lowercase().as_str() {
        "overwrite" => ConflictPolicy::Overwrite,
        "skip" => ConflictPolicy::Skip,
        "ask" => ConflictPolicy::Ask,
        _ => ConflictPolicy::KeepBoth,
    }
}

fn write_temp_file_synced(path: &Path, bytes: &[u8]) -> AmeResult<()> {
    let write_res = (|| -> AmeResult<()> {
        let mut f = File::create(path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(path);
        return Err(e);
    }
    Ok(())
}

fn reject_if_swap_locked(res: &TransferResult) -> AmeResult<()> {
    if res.status == "swapLocked" {
        if let Some(ref p) = res.pending_temp_path {
            let _ = fs::remove_file(p);
        }
        return Err(AmeError::Io(res.lock_message.clone().unwrap_or_else(|| {
            "Target MIX archive is locked by another process.".to_string()
        })));
    }
    Ok(())
}

/// Writes a single encoded output payload to a disk directory or MIX archive under `policy`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn save_single_output(
    state: &AppState,
    bytes: &[u8],
    dest_location: Location,
    file_name: String,
    policy: ConflictPolicy,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
    reason: &str,
    opts: OutputSaveOptions<'_>,
) -> AmeResult<MediaSaveResult> {
    if matches!(dest_location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            opts.bag_unsupported_msg.to_string(),
        ));
    }

    let valid_name = validate_filename(&file_name)?;
    if policy == ConflictPolicy::Skip {
        match &dest_location {
            Location::Dir { path } => {
                let clean_dir = canonical_clean_path(Path::new(path));
                let target_path = clean_dir.join(&valid_name);
                if target_path.exists() {
                    return Ok(MediaSaveResult {
                        saved_name: valid_name,
                        saved_path: target_path.to_string_lossy().to_string(),
                        transfer_result: Some(TransferResult::ok(0, 1, Vec::new())),
                    });
                }
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                let clean_root = canonical_clean_path(Path::new(root_path));
                let root_str = clean_root.to_string_lossy().to_string();
                let root_key = normalize_root_key(&root_str);
                let lock = state.root_lock(&root_key);
                let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                check_expected_generation(state, &root_key, expected_dest_generation)?;

                let seq = STAGE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let stage_path = env::temp_dir().join(format!(
                    "{}-stage-{}-{}.tmp",
                    opts.stage_prefix,
                    std::process::id(),
                    seq
                ));
                write_temp_file_synced(&stage_path, bytes)?;
                let stage_guard = TempStageGuard(stage_path.clone());

                stamp_path_and_parent(state, &clean_root);
                let res = insert_into_mix(
                    &clean_root,
                    nested_chain,
                    vec![InsertSource::DiskFile {
                        path: stage_path,
                        target_name: valid_name.clone(),
                    }],
                    ConflictPolicy::Skip,
                    None,
                )?;
                drop(stage_guard);

                if opts.swap_lock == SwapLockBehavior::Error {
                    reject_if_swap_locked(&res)?;
                }
                if res.status == "ok" && res.transferred > 0 {
                    state.bump_and_notify_path(&clean_root, source_pane_id, reason);
                }
                let saved_name = res
                    .created_names
                    .first()
                    .cloned()
                    .unwrap_or(valid_name);
                return Ok(MediaSaveResult {
                    saved_name,
                    saved_path: root_str,
                    transfer_result: Some(res),
                });
            }
            Location::Bag { .. } => unreachable!(),
        }
    }

    let overwrite = policy == ConflictPolicy::Overwrite;
    save_media_bytes(
        state,
        bytes,
        MediaSaveDest {
            location: dest_location,
            file_name: valid_name,
            overwrite,
        },
        expected_dest_generation,
        source_pane_id,
        reason,
    )
}

/// Writes multiple encoded outputs atomically to a disk directory or in one MIX transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) fn save_batch_outputs(
    state: &AppState,
    files: Vec<(String, Vec<u8>)>,
    dest_location: &Location,
    policy: ConflictPolicy,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
    reason: &str,
    opts: OutputSaveOptions<'_>,
) -> AmeResult<(Vec<String>, Option<TransferResult>)> {
    if files.is_empty() {
        return Ok((Vec::new(), None));
    }
    match dest_location {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.exists() {
                return Err(AmeError::NotFound(path.clone()));
            }
            if !dir.is_dir() {
                return Err(AmeError::InvalidPath(format!(
                    "'{}' is not a directory.",
                    dir.display()
                )));
            }
            let clean_dir = canonical_clean_path(dir);
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            state.stamp_internal_write(&dir_key);

            let mut created = Vec::with_capacity(files.len());
            let mut reserved_lower: HashSet<String> = HashSet::new();

            for (raw_name, bytes) in files {
                let valid = validate_filename(&raw_name)?;
                let lower = valid.to_lowercase();
                let exists = reserved_lower.contains(&lower) || clean_dir.join(&valid).exists();
                let final_name = if exists {
                    match policy {
                        ConflictPolicy::Skip => continue,
                        ConflictPolicy::Overwrite => valid,
                        ConflictPolicy::KeepBoth | ConflictPolicy::Ask => {
                            suggest_disk_suffix_name(&clean_dir, &valid, false, &reserved_lower)
                        }
                    }
                } else {
                    valid
                };

                let seq = STAGE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let final_path = clean_dir.join(&final_name);
                let tmp_path = clean_dir.join(format!(
                    "{}.ame-tmp.{}.{}",
                    final_name,
                    std::process::id(),
                    seq
                ));
                write_temp_file_synced(&tmp_path, &bytes)?;
                if fs::rename(&tmp_path, &final_path).is_err() {
                    if policy == ConflictPolicy::Overwrite && final_path.exists() {
                        let _ = fs::remove_file(&final_path);
                    }
                    if let Err(e) = fs::rename(&tmp_path, &final_path) {
                        let _ = fs::remove_file(&tmp_path);
                        return Err(e.into());
                    }
                }
                reserved_lower.insert(final_name.to_lowercase());
                created.push(final_name);
            }

            if !created.is_empty() {
                state.bump_and_notify(&dir_key, source_pane_id, reason);
            }
            Ok((created, None))
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let raw_root = Path::new(root_path);
            if !raw_root.exists() {
                return Err(AmeError::NotFound(root_path.clone()));
            }
            let clean_root = canonical_clean_path(raw_root);
            let root_key = normalize_root_key(&clean_root.to_string_lossy());
            let lock = state.root_lock(&root_key);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            check_expected_generation(state, &root_key, expected_dest_generation)?;

            let mut guards = Vec::with_capacity(files.len());
            let mut sources = Vec::with_capacity(files.len());
            for (raw_name, bytes) in files {
                let valid = validate_filename(&raw_name)?;
                let seq = STAGE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let stage_path = env::temp_dir().join(format!(
                    "{}-batch-{}-{}.tmp",
                    opts.stage_prefix,
                    std::process::id(),
                    seq
                ));
                write_temp_file_synced(&stage_path, &bytes)?;
                guards.push(TempStageGuard(stage_path.clone()));
                sources.push(InsertSource::DiskFile {
                    path: stage_path,
                    target_name: valid,
                });
            }

            let mix_policy = match policy {
                ConflictPolicy::Overwrite => ConflictPolicy::Overwrite,
                ConflictPolicy::Skip => ConflictPolicy::Skip,
                _ => ConflictPolicy::KeepBoth,
            };

            stamp_path_and_parent(state, &clean_root);
            let res = insert_into_mix(&clean_root, nested_chain, sources, mix_policy, None)?;
            drop(guards);

            if opts.swap_lock == SwapLockBehavior::Error {
                reject_if_swap_locked(&res)?;
            }
            if res.status == "ok" && res.transferred > 0 {
                state.bump_and_notify_path(&clean_root, source_pane_id, reason);
            }
            let created = res.created_names.clone();
            Ok((created, Some(res)))
        }
        Location::Bag { .. } => Err(AmeError::UnsupportedFormat(
            opts.bag_unsupported_msg.to_string(),
        )),
    }
}
