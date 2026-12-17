//! Tauri v2 IPC commands for TMP terrain inspection, composite rendering, pick buffers,
//! sub-tile metadata editing, undo/redo, atomic saving, and PNG export.

use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Manager};

use crate::commands::check_expected_generation;
use crate::commands::io_helpers::{save_single_output, OutputSaveOptions, SwapLockBehavior};
use crate::error::{AmeError, AmeResult};
use crate::media::images::decode_image_rgba;
use crate::media::map::lzo::{decode_base64_tolerant, encode_base64};
use crate::media::pal::parse_palette;
use crate::media::tmp::{
    alloc_empty_tmp_slot, apply_tmp_structure_op, apply_tmp_tile_patch,
    build_tmp_depth_audit_buffer, build_tmp_pick_buffer, encode_tmp, import_tmp_layer_rgba,
    pack_tmp_rgba_binary, parse_tmp, render_tmp_composite as render_tmp_rgba,
    render_tmp_layer_rgba, render_tmp_tile_thumbs as render_tmp_tile_thumbs_bytes,
    suggest_tmp_palette_for_doc, TmpRenderOptions, TmpStructureOp, TmpTile, TmpTileInfo,
    TmpTileMetaPatch, TmpVariant, TmpViewMode, TMP_FLAG_EXTRA, TMP_FLAG_ZDATA,
};
use crate::media::video::encode_rgba_to_png;
use crate::media::{read_target_bytes, MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::{ConflictPolicy, Location, NestedMixStep};
use crate::state::{
    canonical_clean_path, location_root_key, normalize_root_key, AppState, TmpSession,
};

const MAX_TMP_READ_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PALETTE_READ_BYTES: u64 = 1024 * 1024;
const MAX_LAYER_IMPORT_BYTES: usize = 32 * 1024 * 1024;
const MAX_LAYER_IMPORT_DIM: u32 = 4096;

static TMP_LAYER_PNG_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
struct TmpClipboardPayload {
    mode: String,
    block_width: u32,
    block_height: u32,
    tiles: Vec<TmpTile>,
}

static TMP_CLIPBOARD: OnceLock<Mutex<Option<TmpClipboardPayload>>> = OnceLock::new();

fn tmp_clipboard_mutex() -> &'static Mutex<Option<TmpClipboardPayload>> {
    TMP_CLIPBOARD.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpLayerExportResult {
    pub width: u32,
    pub height: u32,
    pub bytes_written: usize,
    pub path: Option<String>,
    pub png_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpClipboardResponse {
    pub has_data: bool,
    pub tile_count: usize,
    pub mode: Option<String>,
    pub block_width: Option<u32>,
    pub block_height: Option<u32>,
    pub edited: Option<TmpMutationResult>,
}

const TMP_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "TMP terrain files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-tmp",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const TMP_PNG_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "PNG images cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-tmp-png",
    swap_lock: SwapLockBehavior::ReturnResult,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpSessionOpenResult {
    pub session_id: String,
    pub file_name: String,
    pub file_size: u64,
    pub variant: TmpVariant,
    pub is_classic_read_only: bool,
    pub blocks_x: u32,
    pub blocks_y: u32,
    pub block_width: u32,
    pub block_height: u32,
    pub total_slots: usize,
    pub valid_tile_count: usize,
    pub extra_tile_count: usize,
    pub z_data_tile_count: usize,
    pub damaged_tile_count: usize,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub origin_x: i32,
    pub origin_y: i32,
    pub suggested_palette_name: String,
    pub suggested_game_tag: String,
    pub tiles: Vec<TmpTileInfo>,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpMutationResult {
    pub blocks_x: u32,
    pub blocks_y: u32,
    pub total_slots: usize,
    pub valid_tile_count: usize,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub origin_x: i32,
    pub origin_y: i32,
    pub tiles: Vec<TmpTileInfo>,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub extra_tile_count: usize,
    pub z_data_tile_count: usize,
    pub damaged_tile_count: usize,
}

fn format_mix_parent_key(root_path: &str, nested_chain: &[NestedMixStep]) -> String {
    let clean = canonical_clean_path(Path::new(root_path));
    let mut key = format!("mix:{}", normalize_root_key(&clean.to_string_lossy()));
    for step in nested_chain {
        key.push('|');
        key.push_str(&format!("{:08x}", step.id));
    }
    key
}

fn tmp_target_parent_identity_key(target: &MediaTarget) -> Option<String> {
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
        } => Some(format_mix_parent_key(root_path, nested_chain)),
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => None,
    }
}

fn tmp_location_identity_key(location: &Location) -> Option<String> {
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
        } => Some(format_mix_parent_key(root_path, nested_chain)),
        Location::Bag { .. } => None,
    }
}

fn should_mark_tmp_session_clean(
    sess: &TmpSession,
    dest_location_key: Option<&str>,
    res: &MediaSaveResult,
) -> bool {
    let Some(src_key) = sess.source_location_key.as_deref() else {
        return false;
    };
    let Some(dst_key) = dest_location_key else {
        return false;
    };
    if src_key != dst_key || !sess.file_name.eq_ignore_ascii_case(&res.saved_name) {
        return false;
    }
    match res.transfer_result.as_ref() {
        None => true,
        Some(tr) => tr.status == "ok" && tr.transferred > 0,
    }
}

fn load_optional_palette_rgb8(target: Option<&MediaTarget>) -> AmeResult<Option<[[u8; 3]; 256]>> {
    let Some(t) = target else {
        return Ok(None);
    };
    let bytes = read_target_bytes(t, MAX_PALETTE_READ_BYTES)?;
    let info = parse_palette(&bytes)?;
    let mut arr = [[0u8; 3]; 256];
    for (i, rgb) in info.colors_rgb8.iter().take(256).enumerate() {
        arr[i] = *rgb;
    }
    Ok(Some(arr))
}

fn lookup_tmp_session(
    state: &AppState,
    session_id: &str,
) -> AmeResult<std::sync::Arc<std::sync::Mutex<TmpSession>>> {
    state
        .get_tmp_session(session_id)
        .ok_or_else(|| AmeError::NotFound(format!("TMP session '{}' not found or expired.", session_id)))
}

fn build_mutation_result_with_bounds(
    sess: &TmpSession,
    bounds: crate::media::tmp::TmpCanvasBounds,
) -> TmpMutationResult {
    let (extra_tile_count, z_data_tile_count, damaged_tile_count) = sess.doc.layer_counts();
    TmpMutationResult {
        blocks_x: sess.doc.blocks_x,
        blocks_y: sess.doc.blocks_y,
        total_slots: sess.doc.total_slots(),
        valid_tile_count: sess.doc.valid_tile_count(),
        canvas_width: bounds.width,
        canvas_height: bounds.height,
        origin_x: bounds.origin_x,
        origin_y: bounds.origin_y,
        tiles: sess.doc.tile_infos(),
        dirty: sess.is_dirty(),
        can_undo: !sess.undo_stack.is_empty(),
        can_redo: !sess.redo_stack.is_empty(),
        extra_tile_count,
        z_data_tile_count,
        damaged_tile_count,
    }
}

fn build_mutation_result(sess: &TmpSession) -> AmeResult<TmpMutationResult> {
    let bounds = sess.doc.compute_bounds()?;
    Ok(build_mutation_result_with_bounds(sess, bounds))
}

/// Applies a tile metadata patch transactionally, rolling back `sess.doc` if patching or
/// resulting canvas bounds validation fails so neither the document nor undo stack is poisoned.
fn apply_validated_tmp_patch(
    sess: &mut TmpSession,
    patch: &TmpTileMetaPatch,
    auto_radar_pal: Option<&[[u8; 3]; 256]>,
) -> AmeResult<(bool, TmpMutationResult)> {
    if sess.doc.is_classic_read_only() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only.".to_string(),
        ));
    }
    let prev_doc = sess.doc.clone();
    let changed = match apply_tmp_tile_patch(&mut sess.doc, patch, auto_radar_pal) {
        Ok(c) => c,
        Err(e) => {
            sess.doc = prev_doc;
            return Err(e);
        }
    };
    let bounds = match sess.doc.compute_bounds() {
        Ok(b) => b,
        Err(e) => {
            sess.doc = prev_doc;
            return Err(e);
        }
    };
    if changed {
        sess.push_undo_snapshot(prev_doc);
    }
    Ok((changed, build_mutation_result_with_bounds(sess, bounds)))
}

/// Applies a structural, positional, batch-metadata, or Z-data preset operation transactionally,
/// restoring `sess.doc` if applying the op or validating resulting canvas bounds fails.
fn apply_validated_tmp_structure_op(
    sess: &mut TmpSession,
    op: &TmpStructureOp,
    auto_radar_pal: Option<&[[u8; 3]; 256]>,
) -> AmeResult<(bool, TmpMutationResult)> {
    if sess.doc.is_classic_read_only() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only.".to_string(),
        ));
    }
    let prev_doc = sess.doc.clone();
    let changed = match apply_tmp_structure_op(&mut sess.doc, op, auto_radar_pal) {
        Ok(c) => c,
        Err(e) => {
            sess.doc = prev_doc;
            return Err(e);
        }
    };
    let bounds = match sess.doc.compute_bounds() {
        Ok(b) => b,
        Err(e) => {
            sess.doc = prev_doc;
            return Err(e);
        }
    };
    if changed {
        sess.push_undo_snapshot(prev_doc);
    }
    Ok((changed, build_mutation_result_with_bounds(sess, bounds)))
}

#[tauri::command]
pub async fn open_tmp_session(
    app: AppHandle,
    target: MediaTarget,
    location: Option<Location>,
    expected_generation: Option<u64>,
) -> AmeResult<TmpSessionOpenResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(target, MediaTarget::BuiltinPalette { .. }) {
            return Err(AmeError::UnsupportedFormat(
                "Built-in palettes cannot be opened as TMP terrain files.".to_string(),
            ));
        }

        let state = app.state::<AppState>();
        if let Some(ref loc) = location {
            let root_key = location_root_key(loc);
            check_expected_generation(&state, &root_key, expected_generation)?;
        }

        let file_name = target.display_name();
        let bytes = read_target_bytes(&target, MAX_TMP_READ_BYTES)?;
        let file_size = bytes.len() as u64;
        let doc = parse_tmp(&bytes)?;
        let bounds = doc.compute_bounds()?;
        let variant = doc.variant;
        let is_classic_read_only = doc.is_classic_read_only();
        let blocks_x = doc.blocks_x;
        let blocks_y = doc.blocks_y;
        let block_width = doc.block_width;
        let block_height = doc.block_height;
        let total_slots = doc.total_slots();
        let valid_tile_count = doc.valid_tile_count();
        let (extra_tile_count, z_data_tile_count, damaged_tile_count) = doc.layer_counts();
        let (suggested_palette_name, suggested_game_tag) =
            suggest_tmp_palette_for_doc(&file_name, &doc);
        let tiles = doc.tile_infos();
        let source_location_key = tmp_target_parent_identity_key(&target);

        let session = TmpSession::new(doc, file_name.clone(), file_size, source_location_key);
        let session_id = state.insert_tmp_session(session);

        Ok(TmpSessionOpenResult {
            session_id,
            file_name,
            file_size,
            variant,
            is_classic_read_only,
            blocks_x,
            blocks_y,
            block_width,
            block_height,
            total_slots,
            valid_tile_count,
            extra_tile_count,
            z_data_tile_count,
            damaged_tile_count,
            canvas_width: bounds.width,
            canvas_height: bounds.height,
            origin_x: bounds.origin_x,
            origin_y: bounds.origin_y,
            suggested_palette_name,
            suggested_game_tag,
            tiles,
            dirty: false,
            can_undo: false,
            can_redo: false,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn close_tmp_session(app: AppHandle, session_id: String) -> AmeResult<()> {
    app.state::<AppState>().remove_tmp_session(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn render_tmp_composite(
    app: AppHandle,
    session_id: String,
    palette_target: Option<MediaTarget>,
    mode: TmpViewMode,
    options: Option<TmpRenderOptions>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let opts = options.unwrap_or_default();
        let rendered = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            render_tmp_rgba(&sess.doc, palette_rgb8.as_ref(), mode, &opts)?
        };
        let packed = pack_tmp_rgba_binary(rendered.width, rendered.height, &rendered.rgba);
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn render_tmp_tile_thumbs(
    app: AppHandle,
    session_id: String,
    palette_target: Option<MediaTarget>,
    slots: Option<Vec<usize>>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let packed = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            render_tmp_tile_thumbs_bytes(&sess.doc, palette_rgb8.as_ref(), slots.as_deref())
        };
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn get_tmp_pick_buffer(
    app: AppHandle,
    session_id: String,
    show_extra: bool,
    isolate_tile: Option<usize>,
    flat_cells: Option<bool>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let buf = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            build_tmp_pick_buffer(
                &sess.doc,
                show_extra,
                isolate_tile,
                flat_cells.unwrap_or(false),
            )?
        };
        Ok(IpcResponse::new(buf))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn get_tmp_depth_audit_buffer(
    app: AppHandle,
    session_id: String,
    show_extra: bool,
    isolate_tile: Option<usize>,
    flat_cells: bool,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let opts = TmpRenderOptions {
            show_extra,
            isolate_tile,
            flat_cells,
            ..TmpRenderOptions::default()
        };
        let buf = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            build_tmp_depth_audit_buffer(&sess.doc, &opts)?
        };
        Ok(IpcResponse::new(buf))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn update_tmp_tile_meta(
    app: AppHandle,
    session_id: String,
    patch: TmpTileMetaPatch,
) -> AmeResult<TmpMutationResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let auto_radar_pal = load_optional_palette_rgb8(patch.auto_radar_palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let (changed, result) = {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            apply_validated_tmp_patch(&mut sess, &patch, auto_radar_pal.as_ref())?
        };
        if changed {
            state.trim_tmp_sessions_budget();
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn edit_tmp_structure(
    app: AppHandle,
    session_id: String,
    op: TmpStructureOp,
) -> AmeResult<TmpMutationResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let auto_radar_target = match &op {
            TmpStructureOp::ApplyBatchMeta {
                auto_radar_palette_target,
                ..
            } => auto_radar_palette_target.as_ref(),
            _ => None,
        };
        let auto_radar_pal = load_optional_palette_rgb8(auto_radar_target)?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let (changed, result) = {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            apply_validated_tmp_structure_op(&mut sess, &op, auto_radar_pal.as_ref())?
        };
        if changed {
            state.trim_tmp_sessions_budget();
        }
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn undo_redo_tmp_session(
    app: AppHandle,
    session_id: String,
    action: String,
) -> AmeResult<TmpMutationResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        match action.trim().to_ascii_lowercase().as_str() {
            "undo" => {
                sess.undo();
            }
            "redo" => {
                sess.redo();
            }
            other => {
                return Err(AmeError::InvalidName(format!(
                    "Unknown undo/redo action '{}'. Expected 'undo' or 'redo'.",
                    other
                )));
            }
        }
        build_mutation_result(&sess)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn save_tmp_session(
    app: AppHandle,
    session_id: String,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                TMP_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }

        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let (encoded, saved_rev) = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let bytes = encode_tmp(&sess.doc)?;
            (bytes, sess.revision)
        };
        let saved_len = encoded.len() as u64;
        let dest_location_key = tmp_location_identity_key(&dest.location);
        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let res = save_single_output(
            &state,
            &encoded,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "tmpSaved",
            TMP_SAVE_OPTS,
        )?;

        {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if should_mark_tmp_session_clean(&sess, dest_location_key.as_deref(), &res) {
                sess.mark_saved_revision(saved_rev, res.saved_name.clone(), saved_len);
            }
        }

        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_tmp_png(
    app: AppHandle,
    session_id: String,
    palette_target: Option<MediaTarget>,
    mode: TmpViewMode,
    options: Option<TmpRenderOptions>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                TMP_PNG_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }

        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let opts = options.unwrap_or_default();
        let rendered = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            render_tmp_rgba(&sess.doc, palette_rgb8.as_ref(), mode, &opts)?
        };
        let png_bytes = encode_rgba_to_png(&rendered.rgba, rendered.width, rendered.height)?;
        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        save_single_output(
            &state,
            &png_bytes,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "tmpExportedPng",
            TMP_PNG_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn write_bytes_atomically(dest_path: &Path, bytes: &[u8]) -> AmeResult<()> {
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let seq = TMP_LAYER_PNG_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".ame-tmp-layer-{}-{}.tmp",
        std::process::id(),
        seq
    );
    let tmp_path = dest_path.with_file_name(tmp_name);
    let write_res = (|| -> AmeResult<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if fs::rename(&tmp_path, dest_path).is_err() {
        if dest_path.exists() {
            let _ = fs::remove_file(dest_path);
        }
        if let Err(e) = fs::rename(&tmp_path, dest_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(e.into());
        }
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_tmp_layer_png(
    app: AppHandle,
    session_id: String,
    palette_target: Option<MediaTarget>,
    layer: String,
    scope: String,
    slot: Option<usize>,
    transparent_bg: Option<bool>,
    dest_path: Option<String>,
) -> AmeResult<TmpLayerExportResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let transp = transparent_bg.unwrap_or(true);
        let rendered = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            render_tmp_layer_rgba(
                &sess.doc,
                palette_rgb8.as_ref(),
                &layer,
                &scope,
                slot,
                transp,
            )?
        };
        let png_bytes = encode_rgba_to_png(&rendered.rgba, rendered.width, rendered.height)?;
        let bytes_written = png_bytes.len();
        if let Some(raw_dest) = dest_path.filter(|s| !s.trim().is_empty()) {
            let path = Path::new(raw_dest.trim());
            write_bytes_atomically(path, &png_bytes)?;
            Ok(TmpLayerExportResult {
                width: rendered.width,
                height: rendered.height,
                bytes_written,
                path: Some(path.to_string_lossy().to_string()),
                png_base64: None,
            })
        } else {
            Ok(TmpLayerExportResult {
                width: rendered.width,
                height: rendered.height,
                bytes_written,
                path: None,
                png_base64: Some(encode_base64(&png_bytes)),
            })
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn apply_validated_tmp_layer_import(
    sess: &mut TmpSession,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
    layer: &str,
    scope: &str,
    slots: &[usize],
    img_w: u32,
    img_h: u32,
    rgba: &[u8],
) -> AmeResult<bool> {
    if sess.doc.is_classic_read_only() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only and cannot be edited".to_string(),
        ));
    }
    let prev_doc = sess.doc.clone();
    let changed = import_tmp_layer_rgba(
        &mut sess.doc,
        palette_rgb8,
        layer,
        scope,
        slots,
        img_w,
        img_h,
        rgba,
    )?;
    if !changed {
        return Ok(false);
    }
    if let Err(err) = sess.doc.compute_bounds() {
        sess.doc = prev_doc;
        return Err(err);
    }
    sess.push_undo_snapshot(prev_doc);
    Ok(true)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn import_tmp_layer_image(
    app: AppHandle,
    session_id: String,
    palette_target: Option<MediaTarget>,
    layer: String,
    scope: String,
    slots: Vec<usize>,
    source_path: Option<String>,
    image_base64: Option<String>,
) -> AmeResult<TmpMutationResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (img_name, raw_bytes) = if let Some(src) = source_path.filter(|s| !s.trim().is_empty()) {
            let path = Path::new(src.trim());
            let meta = fs::metadata(path)?;
            if meta.len() > MAX_LAYER_IMPORT_BYTES as u64 {
                return Err(AmeError::DecodeError(format!(
                    "Source image exceeds maximum allowed size ({MAX_LAYER_IMPORT_BYTES} bytes)."
                )));
            }
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "import.png".to_string());
            (name, fs::read(path)?)
        } else if let Some(b64) = image_base64.filter(|s| !s.trim().is_empty()) {
            let trimmed = b64.trim();
            let body = trimmed
                .find(",")
                .filter(|&i| trimmed[..i].to_ascii_lowercase().contains("base64"))
                .map(|i| &trimmed[i + 1..])
                .unwrap_or(trimmed);
            let decoded = decode_base64_tolerant(body);
            if decoded.is_empty() {
                return Err(AmeError::DecodeError("Empty image base64 payload.".to_string()));
            }
            if decoded.len() > MAX_LAYER_IMPORT_BYTES {
                return Err(AmeError::DecodeError(format!(
                    "Image payload exceeds maximum allowed size ({MAX_LAYER_IMPORT_BYTES} bytes)."
                )));
            }
            ("clipboard.png".to_string(), decoded)
        } else {
            return Err(AmeError::InvalidPath(
                "Either sourcePath or imageBase64 must be provided.".to_string(),
            ));
        };

        let decoded = decode_image_rgba(&img_name, &raw_bytes, false)?;
        if decoded.info.width == 0
            || decoded.info.height == 0
            || decoded.info.width > MAX_LAYER_IMPORT_DIM
            || decoded.info.height > MAX_LAYER_IMPORT_DIM
        {
            return Err(AmeError::DecodeError(format!(
                "Image dimensions ({}x{}) exceed safety limit ({MAX_LAYER_IMPORT_DIM}x{MAX_LAYER_IMPORT_DIM}).",
                decoded.info.width, decoded.info.height
            )));
        }

        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &session_id)?;
        let (res, changed) = {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let ch = apply_validated_tmp_layer_import(
                &mut sess,
                palette_rgb8.as_ref(),
                &layer,
                &scope,
                &slots,
                decoded.info.width,
                decoded.info.height,
                &decoded.rgba,
            )?;
            (build_mutation_result(&sess)?, ch)
        };
        if changed {
            state.trim_tmp_sessions_budget();
        }
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn map_image_indices_to_z(indices: &[u8], palette_rgb8: Option<&[[u8; 3]; 256]>) -> Vec<u8> {
    indices
        .iter()
        .map(|&idx| {
            if idx == 0 {
                255u8
            } else if let Some(pal) = palette_rgb8 {
                let [r, g, b] = pal[idx as usize];
                let luma = (299u32 * r as u32 + 587u32 * g as u32 + 114u32 * b as u32 + 500) / 1000;
                ((luma * 31 + 127) / 255).min(31) as u8
            } else {
                idx.min(31)
            }
        })
        .collect()
}

fn map_z_to_image_indices(z_bytes: &[u8]) -> Vec<u8> {
    z_bytes
        .iter()
        .map(|&z| if z == 255 { 0u8 } else { z })
        .collect()
}

fn apply_clipboard_to_tile(
    dst: &mut TmpTile,
    src: &TmpTile,
    mode: &str,
    diamond_len: usize,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
) -> bool {
    match mode {
        "full" => {
            dst.pixels = src.pixels.clone();
            dst.z_data = src.z_data.clone();
            dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
            dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
            dst.extra_width = src.extra_width;
            dst.extra_height = src.extra_height;
            dst.extra_pixels = src.extra_pixels.clone();
            dst.extra_z_data = src.extra_z_data.clone();
            dst.flags = src.flags;
            dst.height = src.height;
            dst.land_type = src.land_type;
            dst.ramp_type = src.ramp_type;
            dst.radar_left = src.radar_left;
            dst.radar_right = src.radar_right;
            true
        }
        "cell" => {
            dst.pixels = src.pixels.clone();
            if let Some(ref zd) = src.z_data {
                dst.z_data = Some(zd.clone());
                dst.flags |= TMP_FLAG_ZDATA;
            }
            true
        }
        "extra" => {
            if !src.has_extra() {
                return false;
            }
            dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
            dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
            dst.extra_width = src.extra_width;
            dst.extra_height = src.extra_height;
            dst.extra_pixels = src.extra_pixels.clone();
            dst.extra_z_data = src.extra_z_data.clone();
            dst.flags |= TMP_FLAG_EXTRA;
            if src.extra_z_data.is_some() {
                if dst.z_data.as_ref().map_or(true, |v| v.len() != diamond_len) {
                    dst.z_data = Some(vec![255u8; diamond_len]);
                }
                dst.flags |= TMP_FLAG_ZDATA;
            }
            true
        }
        "img_merged" => {
            dst.pixels = src.pixels.clone();
            if src.has_extra() {
                dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
                dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
                dst.extra_width = src.extra_width;
                dst.extra_height = src.extra_height;
                dst.extra_pixels = src.extra_pixels.clone();
                dst.flags |= TMP_FLAG_EXTRA;
                if (dst.flags & TMP_FLAG_ZDATA) != 0 {
                    let elen = (src.extra_width.max(0) as usize) * (src.extra_height.max(0) as usize);
                    if dst.extra_z_data.as_ref().map_or(true, |v| v.len() != elen) {
                        dst.extra_z_data = Some(vec![255u8; elen]);
                    }
                }
            }
            true
        }
        "img_cell" => {
            dst.pixels = src.pixels.clone();
            true
        }
        "img_extra" => {
            if !src.has_extra() {
                return false;
            }
            dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
            dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
            dst.extra_width = src.extra_width;
            dst.extra_height = src.extra_height;
            dst.extra_pixels = src.extra_pixels.clone();
            dst.flags |= TMP_FLAG_EXTRA;
            if (dst.flags & TMP_FLAG_ZDATA) != 0 {
                let elen = (src.extra_width.max(0) as usize) * (src.extra_height.max(0) as usize);
                if dst.extra_z_data.as_ref().map_or(true, |v| v.len() != elen) {
                    dst.extra_z_data = Some(vec![255u8; elen]);
                }
            }
            true
        }
        "z_merged" => {
            if let Some(ref zd) = src.z_data {
                dst.z_data = Some(zd.clone());
                dst.flags |= TMP_FLAG_ZDATA;
            }
            if let Some(ref ezd) = src.extra_z_data {
                if dst.has_extra()
                    && dst.extra_width == src.extra_width
                    && dst.extra_height == src.extra_height
                {
                    dst.extra_z_data = Some(ezd.clone());
                    dst.flags |= TMP_FLAG_ZDATA;
                }
            }
            true
        }
        "z_cell" => {
            let zd = src.z_data.clone().unwrap_or_else(|| vec![255u8; diamond_len]);
            dst.z_data = Some(zd);
            dst.flags |= TMP_FLAG_ZDATA;
            true
        }
        "z_extra" => {
            let Some(ref ezd) = src.extra_z_data else {
                return false;
            };
            if dst.z_data.as_ref().map_or(true, |v| v.len() != diamond_len) {
                dst.z_data = Some(vec![255u8; diamond_len]);
            }
            if !dst.has_extra() {
                dst.extra_x = dst.x;
                dst.extra_y = dst.y;
                dst.extra_width = src.extra_width;
                dst.extra_height = src.extra_height;
                dst.extra_pixels = Some(vec![0u8; ezd.len()]);
                dst.flags |= TMP_FLAG_EXTRA;
            } else if dst.extra_width != src.extra_width || dst.extra_height != src.extra_height {
                let ow = dst.extra_width.max(0) as usize;
                let oh = dst.extra_height.max(0) as usize;
                let nw = src.extra_width.max(0) as usize;
                let nh = src.extra_height.max(0) as usize;
                let mut resized_px = vec![0u8; nw * nh];
                if let Some(ref old_px) = dst.extra_pixels {
                    for y in 0..oh.min(nh) {
                        let cw = ow.min(nw);
                        if y * ow + cw <= old_px.len() {
                            resized_px[y * nw..y * nw + cw]
                                .copy_from_slice(&old_px[y * ow..y * ow + cw]);
                        }
                    }
                }
                dst.extra_width = src.extra_width;
                dst.extra_height = src.extra_height;
                dst.extra_pixels = Some(resized_px);
            }
            dst.extra_z_data = Some(ezd.clone());
            dst.flags |= TMP_FLAG_ZDATA;
            true
        }
        "img_into_z" => {
            dst.z_data = Some(map_image_indices_to_z(&src.pixels, palette_rgb8));
            if src.has_extra() {
                if let Some(ref ep) = src.extra_pixels {
                    if !dst.has_extra() {
                        dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
                        dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
                        dst.extra_width = src.extra_width;
                        dst.extra_height = src.extra_height;
                        dst.extra_pixels = Some(vec![0u8; ep.len()]);
                        dst.flags |= TMP_FLAG_EXTRA;
                    }
                    if dst.extra_width == src.extra_width && dst.extra_height == src.extra_height {
                        dst.extra_z_data = Some(map_image_indices_to_z(ep, palette_rgb8));
                    }
                }
            }
            dst.flags |= TMP_FLAG_ZDATA;
            true
        }
        "z_into_img" => {
            if let Some(ref zd) = src.z_data {
                dst.pixels = map_z_to_image_indices(zd);
            }
            if let Some(ref ezd) = src.extra_z_data {
                if !dst.has_extra() {
                    dst.extra_x = dst.x.saturating_add(src.extra_x.saturating_sub(src.x));
                    dst.extra_y = dst.y.saturating_add(src.extra_y.saturating_sub(src.y));
                    dst.extra_width = src.extra_width;
                    dst.extra_height = src.extra_height;
                    dst.flags |= TMP_FLAG_EXTRA;
                }
                if dst.extra_width == src.extra_width && dst.extra_height == src.extra_height {
                    dst.extra_pixels = Some(map_z_to_image_indices(ezd));
                }
            }
            true
        }
        _ => false,
    }
}

fn clipboard_status_snapshot(edited: Option<TmpMutationResult>) -> TmpClipboardResponse {
    let guard = tmp_clipboard_mutex()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(p) => TmpClipboardResponse {
            has_data: !p.tiles.is_empty(),
            tile_count: p.tiles.len(),
            mode: Some(p.mode.clone()),
            block_width: Some(p.block_width),
            block_height: Some(p.block_height),
            edited,
        },
        None => TmpClipboardResponse {
            has_data: false,
            tile_count: 0,
            mode: None,
            block_width: None,
            block_height: None,
            edited,
        },
    }
}

fn is_valid_clipboard_mode(mode: &str) -> bool {
    matches!(
        mode,
        "full"
            | "cell"
            | "extra"
            | "img_merged"
            | "img_cell"
            | "img_extra"
            | "z_merged"
            | "z_cell"
            | "z_extra"
            | "img_into_z"
            | "z_into_img"
    )
}

#[tauri::command]
pub async fn tmp_tile_clipboard(
    app: AppHandle,
    op: String,
    session_id: Option<String>,
    slots: Option<Vec<usize>>,
    mode: Option<String>,
    palette_target: Option<MediaTarget>,
) -> AmeResult<TmpClipboardResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let norm_op = op.trim().to_ascii_lowercase();
        if norm_op == "status" {
            return Ok(clipboard_status_snapshot(None));
        }

        let norm_mode = mode
            .as_deref()
            .unwrap_or("full")
            .trim()
            .to_ascii_lowercase();
        if !is_valid_clipboard_mode(&norm_mode) {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported TMP clipboard mode '{norm_mode}'."
            )));
        }

        let sid = session_id.ok_or_else(|| {
            AmeError::InvalidPath("sessionId is required for this TMP clipboard operation.".to_string())
        })?;
        let target_slots = slots.unwrap_or_default();
        let palette_rgb8 = load_optional_palette_rgb8(palette_target.as_ref())?;
        let state = app.state::<AppState>();
        let sess_arc = lookup_tmp_session(&state, &sid)?;

        match norm_op.as_str() {
            "copy" | "cut" => {
                let (copied_tiles, bw, bh, edited_opt, changed) = {
                    let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                    if norm_op == "cut" && sess.doc.is_classic_read_only() {
                        return Err(AmeError::UnsupportedFormat(
                            "Classic TD/RA1 TMP files are read-only and cannot be cut.".to_string(),
                        ));
                    }
                    let mut seen = std::collections::HashSet::new();
                    let mut picked = Vec::new();
                    let mut valid_slots = Vec::new();
                    for &s in &target_slots {
                        if !seen.insert(s) {
                            continue;
                        }
                        if let Some(Some(tile)) = sess.doc.tiles.get(s) {
                            picked.push(tile.clone());
                            valid_slots.push(s);
                        }
                    }
                    if picked.is_empty() {
                        return Err(AmeError::NotFound(
                            "No present TMP tiles selected to copy.".to_string(),
                        ));
                    }
                    let bw = sess.doc.block_width;
                    let bh = sess.doc.block_height;
                    let mut edited_opt = None;
                    let mut changed = false;
                    if norm_op == "cut" {
                        let prev_doc = sess.doc.clone();
                        match norm_mode.as_str() {
                            "full" => {
                                for &s in &valid_slots {
                                    if let Some(slot_opt) = sess.doc.tiles.get_mut(s) {
                                        *slot_opt = None;
                                        changed = true;
                                    }
                                }
                            }
                            "extra" | "img_extra" | "z_extra" => {
                                for &s in &valid_slots {
                                    if let Some(Some(tile)) = sess.doc.tiles.get_mut(s) {
                                        if norm_mode == "z_extra" {
                                            if let Some(ref mut ezd) = tile.extra_z_data {
                                                ezd.fill(255u8);
                                                changed = true;
                                            }
                                        } else if tile.has_extra() {
                                            tile.flags &= !TMP_FLAG_EXTRA;
                                            tile.extra_x = 0;
                                            tile.extra_y = 0;
                                            tile.extra_width = 0;
                                            tile.extra_height = 0;
                                            tile.extra_pixels = None;
                                            tile.extra_z_data = None;
                                            changed = true;
                                        }
                                    }
                                }
                            }
                            "z_cell" | "z_merged" => {
                                for &s in &valid_slots {
                                    if let Some(Some(tile)) = sess.doc.tiles.get_mut(s) {
                                        if let Some(ref mut zd) = tile.z_data {
                                            zd.fill(255u8);
                                            changed = true;
                                        }
                                        if norm_mode == "z_merged" {
                                            if let Some(ref mut ezd) = tile.extra_z_data {
                                                ezd.fill(255u8);
                                                changed = true;
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {
                                for &s in &valid_slots {
                                    if let Some(Some(tile)) = sess.doc.tiles.get_mut(s) {
                                        tile.pixels.fill(0u8);
                                        if norm_mode == "img_merged" {
                                            if let Some(ref mut ep) = tile.extra_pixels {
                                                ep.fill(0u8);
                                            }
                                        }
                                        changed = true;
                                    }
                                }
                            }
                        }
                        if changed {
                            if let Err(err) = sess.doc.compute_bounds() {
                                sess.doc = prev_doc;
                                return Err(err);
                            }
                            sess.push_undo_snapshot(prev_doc);
                        }
                        edited_opt = Some(build_mutation_result(&sess)?);
                    }
                    (picked, bw, bh, edited_opt, changed)
                };
                if changed {
                    state.trim_tmp_sessions_budget();
                }
                {
                    let mut guard = tmp_clipboard_mutex()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    *guard = Some(TmpClipboardPayload {
                        mode: norm_mode,
                        block_width: bw,
                        block_height: bh,
                        tiles: copied_tiles,
                    });
                }
                Ok(clipboard_status_snapshot(edited_opt))
            }
            "paste" | "pasteinto" => {
                let clip = {
                    let guard = tmp_clipboard_mutex()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    guard.clone().ok_or_else(|| {
                        AmeError::NotFound("TMP tile clipboard is empty.".to_string())
                    })?
                };
                if clip.tiles.is_empty() {
                    return Err(AmeError::NotFound("TMP tile clipboard is empty.".to_string()));
                }
                let eff_mode = if mode.is_some() {
                    norm_mode
                } else {
                    clip.mode.clone()
                };
                let (edited, changed) = {
                    let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                    if sess.doc.is_classic_read_only() {
                        return Err(AmeError::UnsupportedFormat(
                            "Classic TD/RA1 TMP files are read-only and cannot be edited.".to_string(),
                        ));
                    }
                    if sess.doc.block_width != clip.block_width
                        || sess.doc.block_height != clip.block_height
                    {
                        return Err(AmeError::UnsupportedFormat(format!(
                            "Clipboard tile size ({}x{}) does not match active TMP ({}x{}).",
                            clip.block_width,
                            clip.block_height,
                            sess.doc.block_width,
                            sess.doc.block_height
                        )));
                    }
                    let diamond_len =
                        ((sess.doc.block_width as usize) * (sess.doc.block_height as usize)) / 2;
                    let half_bw = (sess.doc.block_width / 2) as i32;
                    let half_bh = (sess.doc.block_height / 2) as i32;
                    let prev_doc = sess.doc.clone();
                    let mut changed = false;

                    if norm_op == "paste" && (eff_mode == "full" || eff_mode == "cell") {
                        for src in &clip.tiles {
                            let dst_slot = alloc_empty_tmp_slot(&mut sess.doc)?;
                            let mut dup = src.clone();
                            dup.x = dup.x.saturating_add(half_bw);
                            dup.y = dup.y.saturating_add(half_bh);
                            if eff_mode == "cell" {
                                dup.flags &= !TMP_FLAG_EXTRA;
                                dup.extra_x = 0;
                                dup.extra_y = 0;
                                dup.extra_width = 0;
                                dup.extra_height = 0;
                                dup.extra_pixels = None;
                                dup.extra_z_data = None;
                            } else if dup.has_extra() {
                                dup.extra_x = dup.extra_x.saturating_add(half_bw);
                                dup.extra_y = dup.extra_y.saturating_add(half_bh);
                            }
                            sess.doc.tiles[dst_slot] = Some(dup);
                            changed = true;
                        }
                    } else {
                        let mut seen = std::collections::HashSet::new();
                        let mut idx = 0usize;
                        for &s in &target_slots {
                            if !seen.insert(s) {
                                continue;
                            }
                            if let Some(Some(dst_tile)) = sess.doc.tiles.get_mut(s) {
                                let src = &clip.tiles[idx % clip.tiles.len()];
                                idx += 1;
                                if apply_clipboard_to_tile(
                                    dst_tile,
                                    src,
                                    &eff_mode,
                                    diamond_len,
                                    palette_rgb8.as_ref(),
                                ) {
                                    changed = true;
                                }
                            }
                        }
                    }
                    if changed {
                        if let Err(err) = sess.doc.compute_bounds() {
                            sess.doc = prev_doc;
                            return Err(err);
                        }
                        sess.push_undo_snapshot(prev_doc);
                    }
                    (build_mutation_result(&sess)?, changed)
                };
                if changed {
                    state.trim_tmp_sessions_budget();
                }
                Ok(clipboard_status_snapshot(Some(edited)))
            }
            other => Err(AmeError::UnsupportedFormat(format!(
                "Unsupported TMP clipboard operation '{other}'."
            ))),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::tmp::TmpDocument;
    use crate::mix::TransferResult;

    #[test]
    fn tmp_save_clean_guard_handles_save_as_skip_and_swap_locked() {
        let doc = TmpDocument {
            variant: TmpVariant::Ts,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 48,
            block_height: 24,
            tiles: vec![None],
        };
        let sess = TmpSession::new(
            doc,
            "clat01.tem".to_string(),
            64,
            Some("mix:c:/mods/isotemp.mix".to_string()),
        );

        let ok_disk = MediaSaveResult {
            saved_name: "CLAT01.TEM".to_string(),
            saved_path: "c:/mods/isotemp.mix".to_string(),
            transfer_result: None,
        };
        assert!(should_mark_tmp_session_clean(
            &sess,
            Some("mix:c:/mods/isotemp.mix"),
            &ok_disk
        ));

        // Different directory or Save As filename keeps session dirty
        assert!(!should_mark_tmp_session_clean(
            &sess,
            Some("dir:c:/mods"),
            &ok_disk
        ));
        let save_as = MediaSaveResult {
            saved_name: "clat01_copy.tem".to_string(),
            saved_path: "c:/mods/isotemp.mix".to_string(),
            transfer_result: None,
        };
        assert!(!should_mark_tmp_session_clean(
            &sess,
            Some("mix:c:/mods/isotemp.mix"),
            &save_as
        ));

        // Skipped or swapLocked MIX transfers must not mark session clean
        let skipped = MediaSaveResult {
            saved_name: "clat01.tem".to_string(),
            saved_path: "c:/mods/isotemp.mix".to_string(),
            transfer_result: Some(TransferResult::ok(0, 1, Vec::new())),
        };
        assert!(!should_mark_tmp_session_clean(
            &sess,
            Some("mix:c:/mods/isotemp.mix"),
            &skipped
        ));
        let mut locked_tr = TransferResult::ok(0, 0, Vec::new());
        locked_tr.status = "swapLocked".to_string();
        let locked = MediaSaveResult {
            saved_name: "clat01.tem".to_string(),
            saved_path: "c:/mods/isotemp.mix".to_string(),
            transfer_result: Some(locked_tr),
        };
        assert!(!should_mark_tmp_session_clean(
            &sess,
            Some("mix:c:/mods/isotemp.mix"),
            &locked
        ));
    }

    #[test]
    fn tmp_patch_rolls_back_when_height_exceeds_canvas_bounds() {
        use crate::media::tmp::TmpTile;

        let make_tile = |y: i32, height: u8| TmpTile {
            x: 0,
            y,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![0u8; 900],
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        };
        // Initial span is 8100 + 30 = 8130 px (within 8192 px); raising tile 0 height by 10 adds 150 px.
        let doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 2,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(make_tile(0, 0)), Some(make_tile(8100, 0))],
        };
        assert!(doc.compute_bounds().is_ok());

        let mut sess = TmpSession::new(doc, "tall.tem".to_string(), 2048, None);
        let bad_patch = TmpTileMetaPatch {
            slot_index: 0,
            height: Some(10),
            ..TmpTileMetaPatch::default()
        };
        assert!(apply_validated_tmp_patch(&mut sess, &bad_patch, None).is_err());
        assert_eq!(sess.doc.tiles[0].as_ref().unwrap().height, 0);
        assert!(sess.undo_stack.is_empty());
        assert!(!sess.is_dirty());
        assert!(sess.doc.compute_bounds().is_ok());
    }

    #[test]
    fn tmp_structure_op_rolls_back_when_move_exceeds_canvas_bounds() {
        use crate::media::tmp::{TmpPartKind, TmpSelectionPart, TmpTile};

        let make_tile = |x: i32| TmpTile {
            x,
            y: 0,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 0,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![0u8; 900],
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        };
        let doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 2,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(make_tile(0)), Some(make_tile(8000))],
        };
        let mut sess = TmpSession::new(doc, "wide.tem".to_string(), 2048, None);
        let bad_move = TmpStructureOp::MoveTiles {
            targets: vec![TmpSelectionPart {
                slot: 1,
                part: TmpPartKind::Base,
            }],
            dx: 500,
            dy: 0,
        };
        assert!(apply_validated_tmp_structure_op(&mut sess, &bad_move, None).is_err());
        assert_eq!(sess.doc.tiles[1].as_ref().unwrap().x, 8000);
        assert!(sess.undo_stack.is_empty());
        assert!(!sess.is_dirty());
    }

    #[test]
    fn tmp_layer_export_import_redmean_z_and_clipboard_cross_layer() {
        use crate::media::tmp::TmpTile;

        let mut pal = [[0u8; 3]; 256];
        pal[1] = [255, 0, 0];
        pal[2] = [0, 255, 0];
        pal[3] = [0, 0, 255];
        pal[10] = [128, 128, 128];

        let doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: 0,
                extra_width: 4,
                extra_height: 4,
                flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; 900],
                z_data: Some(vec![16u8; 900]),
                extra_pixels: Some(vec![2u8; 16]),
                extra_z_data: Some(vec![24u8; 16]),
            })],
        };

        // Layer PNG export produces valid PNG bytes for cell, extra, and zdata.
        let cell_rgba = render_tmp_layer_rgba(&doc, Some(&pal), "image", "cell", Some(0), true)
            .expect("render cell");
        assert_eq!((cell_rgba.width, cell_rgba.height), (60, 30));
        let png = encode_rgba_to_png(&cell_rgba.rgba, cell_rgba.width, cell_rgba.height)
            .expect("encode png");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));

        let extra_z = render_tmp_layer_rgba(&doc, Some(&pal), "zdata", "extra", Some(0), true)
            .expect("render extra z");
        assert_eq!((extra_z.width, extra_z.height), (4, 4));

        // Perceptual Redmean image import maps green RGBA to palette index 2 and alpha < 128 to 0.
        let mut sess = TmpSession::new(doc, "tile.tem".to_string(), 2048, None);
        let mut green_rgba = vec![0u8; 4 * 4 * 4];
        green_rgba[0..4].copy_from_slice(&[0, 250, 10, 255]);
        green_rgba[4..8].copy_from_slice(&[255, 0, 0, 64]);
        assert!(apply_validated_tmp_layer_import(
            &mut sess,
            Some(&pal),
            "image",
            "extra",
            &[0],
            4,
            4,
            &green_rgba
        )
        .expect("import extra image"));
        let ep = sess.doc.tiles[0].as_ref().unwrap().extra_pixels.as_ref().unwrap();
        assert_eq!(ep[0], 2);
        assert_eq!(ep[1], 0);

        // Z-Data import maps opaque red channel to 0..=31 and transparent to 255.
        let mut z_rgba = vec![0u8; 4 * 4 * 4];
        z_rgba[0..4].copy_from_slice(&[255, 255, 255, 255]);
        z_rgba[4..8].copy_from_slice(&[100, 100, 100, 0]);
        assert!(apply_validated_tmp_layer_import(
            &mut sess,
            Some(&pal),
            "zdata",
            "extra",
            &[0],
            4,
            4,
            &z_rgba
        )
        .expect("import extra z"));
        let ezd = sess.doc.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        assert_eq!(ezd[0], 31);
        assert_eq!(ezd[1], 255);

        // Clipboard img_into_z and z_into_img helpers map cleanly.
        assert_eq!(map_image_indices_to_z(&[0, 10], Some(&pal)), vec![255, 16]);
        assert_eq!(map_z_to_image_indices(&[255, 0, 20]), vec![0, 0, 20]);
    }

    #[test]
    fn tmp_zdata_raw_png_export_and_import_roundtrip_is_lossless() {
        let sample_vals = [0u8, 1, 47, 128, 254, 255];
        let dlen = (96usize * 48usize) / 2;
        let mut cell_z = vec![47u8; dlen];
        for (i, &v) in sample_vals.iter().enumerate() {
            cell_z[i] = v;
        }
        let mut extra_px = vec![0u8; 8];
        let mut extra_z = vec![255u8; 8];
        for (i, &v) in sample_vals.iter().enumerate() {
            extra_px[i] = 9;
            extra_z[i] = v;
        }

        let doc = TmpDocument {
            variant: TmpVariant::Custom,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 96,
            block_height: 48,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: -8,
                extra_width: 8,
                extra_height: 1,
                flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![5u8; dlen],
                z_data: Some(cell_z.clone()),
                extra_pixels: Some(extra_px),
                extra_z_data: Some(extra_z.clone()),
            })],
        };

        // Roundtrip cell zdata_raw through real PNG encode + decode + validated import.
        let cell_rgba = render_tmp_layer_rgba(&doc, None, "zdata_raw", "cell", Some(0), true)
            .expect("render zdata_raw cell");
        let cell_png = encode_rgba_to_png(&cell_rgba.rgba, cell_rgba.width, cell_rgba.height)
            .expect("encode cell png");
        let decoded_cell = decode_image_rgba("cell_z_raw.png", &cell_png, false)
            .expect("decode cell png");

        let mut sess = TmpSession::new(doc.clone(), "hd.tem".to_string(), 4096, None);
        sess.doc.tiles[0].as_mut().unwrap().z_data = Some(vec![99u8; dlen]);
        assert!(apply_validated_tmp_layer_import(
            &mut sess,
            None,
            "zdata_raw",
            "cell",
            &[0],
            decoded_cell.info.width,
            decoded_cell.info.height,
            &decoded_cell.rgba,
        )
        .expect("import zdata_raw cell"));
        let imported_cell_z = sess.doc.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap();
        assert_eq!(&imported_cell_z[..sample_vals.len()], &sample_vals);

        // Roundtrip extra zdata_raw through PNG encode + decode + validated import.
        let extra_rgba = render_tmp_layer_rgba(&doc, None, "zdata_raw", "extra", Some(0), true)
            .expect("render zdata_raw extra");
        // Transparent extra pixels (indices 6, 7) must remain alpha=0 when transparent_bg=true.
        assert_eq!(extra_rgba.rgba[6 * 4 + 3], 0);
        assert_eq!(extra_rgba.rgba[7 * 4 + 3], 0);
        // Opaque extra pixel 0 with z=0 must stay opaque [0,0,0,255] and pixel 5 with z=255 -> [255,255,255,255].
        assert_eq!(&extra_rgba.rgba[0..4], &[0, 0, 0, 255]);
        assert_eq!(&extra_rgba.rgba[5 * 4..5 * 4 + 4], &[255, 255, 255, 255]);

        let extra_png = encode_rgba_to_png(&extra_rgba.rgba, extra_rgba.width, extra_rgba.height)
            .expect("encode extra png");
        let decoded_extra = decode_image_rgba("extra_z_raw.png", &extra_png, false)
            .expect("decode extra png");
        sess.doc.tiles[0].as_mut().unwrap().extra_z_data = Some(vec![77u8; 8]);
        assert!(apply_validated_tmp_layer_import(
            &mut sess,
            None,
            "zdata_raw",
            "extra",
            &[0],
            decoded_extra.info.width,
            decoded_extra.info.height,
            &decoded_extra.rgba,
        )
        .expect("import zdata_raw extra"));
        let imported_extra_z = sess.doc.tiles[0]
            .as_ref()
            .unwrap()
            .extra_z_data
            .as_ref()
            .unwrap();
        assert_eq!(&imported_extra_z[..sample_vals.len()], &sample_vals);
        // Transparent pixels decode as void 255.
        assert_eq!(imported_extra_z[6], 255);
        assert_eq!(imported_extra_z[7], 255);
    }
}
