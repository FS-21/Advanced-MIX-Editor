//! Tauri v2 IPC commands for dual isometric map inspection, VFS probing, preview rendering,
//! lossless `[PreviewPack]` thumbnail injection, and PNG/JPEG image export.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::io_helpers::{save_single_output, OutputSaveOptions, SwapLockBehavior};
use crate::config::{load_config, GameProfile};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::map::{
    encode_rgba_jpeg, encode_rgba_png, inject_preview_pack, normalize_map_render_mode,
    pack_map_preview_binary, parse_map, probe_map_vfs as probe_map_vfs_inner,
    render_map_preview as render_map_preview_inner, render_map_preview_with_progress,
    resize_rgba_bilinear, resize_rgba_bilinear_cancellable, resolve_effective_engine,
    rgba_to_rgb24, MapDocument, MapLighting, MapRect, MapRenderRequest, MapSpawnPoint,
    MapVfsProbeResult,
};
use crate::media::{read_target_bytes, MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::vfs::{MapVfs, VfsBuildConfig};
use crate::mix::{ConflictPolicy, Location, NestedMixStep};
use crate::state::{canonical_clean_path, normalize_root_key, AppState, MapSession};

pub const EVENT_MAP_JOB_PROGRESS: &str = "ame://map-job-progress";

const MAX_MAP_READ_BYTES: u64 = 64 * 1024 * 1024;
const MIN_THUMB_DIM: u32 = 16;
const MAX_THUMB_DIM: u32 = 2048;
const MAP_PROGRESS_THROTTLE_MS: u64 = 100;

const MAP_INJECT_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Map files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-map",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const MAP_EXPORT_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Exported map images cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-map-img",
    swap_lock: SwapLockBehavior::ReturnResult,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapProfileSummary {
    pub id: String,
    pub name: String,
    pub game: String,
    pub path: String,
    pub is_mod: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapSessionOpenResult {
    pub session_id: String,
    pub file_name: String,
    pub file_size: u64,
    pub is_valid_iso_map: bool,
    pub parse_warning: Option<String>,
    pub title: String,
    pub player: String,
    pub theater: String,
    pub detected_engine: String,
    pub new_ini_format: i32,
    pub multiplayer_only: bool,
    pub official: bool,
    pub game_modes: Vec<String>,
    pub full_size: MapRect,
    pub local_size: MapRect,
    pub has_embedded_preview: bool,
    pub embedded_preview_width: u32,
    pub embedded_preview_height: u32,
    pub iso_tile_count: usize,
    pub overlay_count: usize,
    pub smudge_count: usize,
    pub terrain_object_count: usize,
    pub structure_count: usize,
    pub infantry_count: usize,
    pub unit_count: usize,
    pub aircraft_count: usize,
    pub waypoint_count: usize,
    pub spawn_points: Vec<MapSpawnPoint>,
    pub lighting: MapLighting,
    pub encoding: String,
    pub line_ending: String,
    pub suggested_profile_id: Option<String>,
    pub available_profiles: Vec<MapProfileSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapInjectResult {
    pub save_result: MediaSaveResult,
    pub preview_width: u32,
    pub preview_height: u32,
    pub base64_lines: usize,
    pub compressed_bytes: usize,
    pub updated_in_place: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartMapJobResponse {
    pub job_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapJobProgressEvent {
    pub job_id: String,
    pub kind: String,
    pub file_name: String,
    pub phase: String,
    pub percent: f32,
    pub eta_secs: Option<f64>,
    pub status: String,
    pub saved_name: Option<String>,
    pub saved_path: Option<String>,
    pub preview_width: Option<u32>,
    pub preview_height: Option<u32>,
    pub base64_lines: Option<usize>,
    pub compressed_bytes: Option<usize>,
    pub updated_in_place: bool,
    pub swap_locked: bool,
    pub pending_temp_path: Option<String>,
    pub lock_message: Option<String>,
    pub error: Option<String>,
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

fn map_target_parent_identity_key(target: &MediaTarget) -> Option<String> {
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

fn map_location_identity_key(location: &Location) -> Option<String> {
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

fn map_target_source_dir(target: &MediaTarget, location: Option<&Location>) -> Option<PathBuf> {
    match target {
        MediaTarget::Disk { path } => canonical_clean_path(Path::new(path))
            .parent()
            .map(Path::to_path_buf),
        MediaTarget::MixEntry { root_path, .. } => canonical_clean_path(Path::new(root_path))
            .parent()
            .map(Path::to_path_buf),
        MediaTarget::BagEntry { parent, .. } => match parent.as_ref() {
            Location::Dir { path } => Some(canonical_clean_path(Path::new(path))),
            Location::Mix { root_path, .. } => canonical_clean_path(Path::new(root_path))
                .parent()
                .map(Path::to_path_buf),
            Location::Bag { .. } => None,
        },
        MediaTarget::BuiltinPalette { .. } => None,
    }
    .or_else(|| match location? {
        Location::Dir { path } => Some(canonical_clean_path(Path::new(path))),
        Location::Mix { root_path, .. } => canonical_clean_path(Path::new(root_path))
            .parent()
            .map(Path::to_path_buf),
        Location::Bag { .. } => None,
    })
}

fn map_target_container_mix(target: &MediaTarget) -> Option<(PathBuf, Vec<NestedMixStep>)> {
    match target {
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            ..
        } => Some((canonical_clean_path(Path::new(root_path)), nested_chain.clone())),
        _ => None,
    }
}

fn is_path_within_dir(candidate_key: &str, dir_key: &str) -> bool {
    if candidate_key.is_empty() || dir_key.is_empty() {
        return false;
    }
    if candidate_key == dir_key {
        return true;
    }
    if dir_key.ends_with('/') {
        candidate_key.starts_with(dir_key)
    } else {
        candidate_key.starts_with(dir_key)
            && candidate_key.as_bytes().get(dir_key.len()) == Some(&b'/')
    }
}

fn suggest_profile_id(
    profiles: &[GameProfile],
    detected_engine: &str,
    source_dir: Option<&Path>,
) -> Option<String> {
    let valid: Vec<&GameProfile> = profiles
        .iter()
        .filter(|p| !p.id.trim().is_empty() && !p.path.trim().is_empty())
        .collect();
    if valid.is_empty() {
        return None;
    }

    // Prefer the deepest configured profile directory enclosing the opened map file.
    if let Some(src_dir) = source_dir {
        let src_key = normalize_root_key(&canonical_clean_path(src_dir).to_string_lossy());
        let enclosing = valid
            .iter()
            .filter_map(|p| {
                let p_key =
                    normalize_root_key(&canonical_clean_path(Path::new(p.path.trim())).to_string_lossy());
                if is_path_within_dir(&src_key, &p_key) {
                    Some((p_key.len(), p.favorite, *p))
                } else {
                    None
                }
            })
            .max_by_key(|(len, fav, _)| (*len, *fav));
        if let Some((_, _, best)) = enclosing {
            return Some(best.id.clone());
        }
    }

    let eng = detected_engine.trim().to_ascii_lowercase();
    let score_profile = |p: &GameProfile| -> Option<(u8, u8, u8)> {
        let g = p.game.trim().to_ascii_lowercase();
        let compat = match eng.as_str() {
            "yr" => match g.as_str() {
                "yr" => 4,
                "ra2" => 2,
                _ => return None,
            },
            "ra2" => match g.as_str() {
                "ra2" => 4,
                "yr" => 3,
                _ => return None,
            },
            "fs" => match g.as_str() {
                "fs" => 4,
                "ts" => 3,
                _ => return None,
            },
            "ts" => match g.as_str() {
                "ts" => 4,
                "fs" => 3,
                _ => return None,
            },
            _ => match g.as_str() {
                "yr" | "ra2" | "ts" | "fs" => 1,
                _ => return None,
            },
        };
        let fav = if p.favorite { 1 } else { 0 };
        let non_mod = if !p.is_mod { 1 } else { 0 };
        Some((compat, fav, non_mod))
    };

    valid
        .into_iter()
        .filter_map(|p| score_profile(p).map(|score| (score, p)))
        .max_by_key(|(score, _)| *score)
        .map(|(_, p)| p.id.clone())
}

fn summarize_profiles(profiles: &[GameProfile]) -> Vec<MapProfileSummary> {
    profiles
        .iter()
        .filter(|p| !p.path.trim().is_empty())
        .map(|p| MapProfileSummary {
            id: p.id.clone(),
            name: p.name.clone(),
            game: p.game.clone(),
            path: p.path.trim().to_string(),
            is_mod: p.is_mod,
        })
        .collect()
}

fn build_open_result(
    session_id: String,
    doc: &MapDocument,
    target: &MediaTarget,
    location: Option<&Location>,
) -> MapSessionOpenResult {
    let cfg = load_config();
    let src_dir = map_target_source_dir(target, location);
    let suggested_profile_id =
        suggest_profile_id(&cfg.game_profiles, &doc.detected_engine, src_dir.as_deref());
    let available_profiles = summarize_profiles(&cfg.game_profiles);

    MapSessionOpenResult {
        session_id,
        file_name: doc.file_name.clone(),
        file_size: doc.file_size,
        is_valid_iso_map: doc.is_valid_iso_map,
        parse_warning: doc.parse_warning.clone(),
        title: doc.title.clone(),
        player: doc.player.clone(),
        theater: doc.theater.clone(),
        detected_engine: doc.detected_engine.clone(),
        new_ini_format: doc.new_ini_format,
        multiplayer_only: doc.multiplayer_only,
        official: doc.official,
        game_modes: doc.game_modes.clone(),
        full_size: doc.full_size.clone(),
        local_size: doc.local_size.clone(),
        has_embedded_preview: doc.has_embedded_preview,
        embedded_preview_width: doc.embedded_preview_width,
        embedded_preview_height: doc.embedded_preview_height,
        iso_tile_count: doc.iso_tile_count,
        overlay_count: doc.overlays.len(),
        smudge_count: doc.smudges.len(),
        terrain_object_count: doc.terrain_objects.len(),
        structure_count: doc.structures.len(),
        infantry_count: doc.infantry.len(),
        unit_count: doc.units.len(),
        aircraft_count: doc.aircraft.len(),
        waypoint_count: doc.waypoints.len(),
        spawn_points: doc.spawn_points.clone(),
        lighting: doc.lighting.clone(),
        encoding: doc.encoding.clone(),
        line_ending: doc.line_ending.clone(),
        suggested_profile_id,
        available_profiles,
    }
}

fn push_unique_dir(dirs: &mut Vec<PathBuf>, seen: &mut HashSet<String>, raw: &Path) {
    if !raw.is_dir() {
        return;
    }
    let clean = canonical_clean_path(raw);
    let key = normalize_root_key(&clean.to_string_lossy());
    if !key.is_empty() && seen.insert(key) {
        dirs.push(clean);
    }
}

fn build_map_vfs(
    doc: &MapDocument,
    target: &MediaTarget,
    location: Option<&Location>,
    engine_override: Option<&str>,
    profile_id: Option<&str>,
    custom_game_dir: Option<&str>,
) -> MapVfs {
    let cfg = load_config();
    let (effective_engine, _) = resolve_effective_engine(doc, engine_override);
    let src_dir = map_target_source_dir(target, location);

    let mut extra_dirs: Vec<PathBuf> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    // Prioritize loose files beside the map before the chosen game or mod root directory.
    if let Some(ref map_dir) = src_dir {
        push_unique_dir(&mut extra_dirs, &mut seen_keys, map_dir);
    }

    let custom_trimmed = custom_game_dir.map(str::trim).filter(|s| !s.is_empty());
    let profile_trimmed = profile_id.map(str::trim).filter(|s| !s.is_empty());

    if let Some(custom_dir) = custom_trimmed {
        push_unique_dir(&mut extra_dirs, &mut seen_keys, Path::new(custom_dir));
    }

    if let Some(pid) = profile_trimmed {
        if let Some(prof) = cfg.game_profiles.iter().find(|p| p.id == pid) {
            let trimmed = prof.path.trim();
            if !trimmed.is_empty() {
                push_unique_dir(&mut extra_dirs, &mut seen_keys, Path::new(trimmed));
            }
        }
    } else if custom_trimmed.is_none() {
        let auto_id = suggest_profile_id(&cfg.game_profiles, &effective_engine, src_dir.as_deref())
            .or_else(|| {
                suggest_profile_id(&cfg.game_profiles, &doc.detected_engine, src_dir.as_deref())
            });
        if let Some(pid) = auto_id {
            if let Some(prof) = cfg.game_profiles.iter().find(|p| p.id == pid) {
                let trimmed = prof.path.trim();
                if !trimmed.is_empty() {
                    push_unique_dir(&mut extra_dirs, &mut seen_keys, Path::new(trimmed));
                }
            }
        }
    }

    let container_mix = map_target_container_mix(target);
    let theater = if doc.theater.trim().is_empty() {
        None
    } else {
        Some(doc.theater.as_str())
    };

    MapVfs::build(VfsBuildConfig {
        extra_dirs,
        container_mix,
        engine: &effective_engine,
        theater,
    })
}

fn should_update_map_session_in_place(
    source_location_key: Option<&str>,
    source_file_name: &str,
    dest_location_key: Option<&str>,
    res: &MediaSaveResult,
) -> bool {
    let Some(src_key) = source_location_key else {
        return false;
    };
    let Some(dst_key) = dest_location_key else {
        return false;
    };
    if src_key != dst_key || !source_file_name.eq_ignore_ascii_case(&res.saved_name) {
        return false;
    }
    match res.transfer_result.as_ref() {
        None => true,
        Some(tr) => tr.status == "ok" && tr.transferred > 0,
    }
}

fn lookup_map_session(state: &AppState, session_id: &str) -> AmeResult<Arc<Mutex<MapSession>>> {
    state.get_map_session(session_id).ok_or_else(|| {
        AmeError::NotFound(format!("Map session '{}' not found or expired.", session_id))
    })
}

fn reject_unsupported_map_target(target: &MediaTarget) -> AmeResult<()> {
    if matches!(target, MediaTarget::BuiltinPalette { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Built-in palettes cannot be opened as map files.".to_string(),
        ));
    }
    Ok(())
}

fn snapshot_session_for_render(
    sess_arc: &Arc<Mutex<MapSession>>,
) -> (Arc<MapDocument>, MediaTarget, Option<Location>) {
    let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
    (
        Arc::clone(&sess.doc),
        sess.target.clone(),
        sess.location.clone(),
    )
}

#[tauri::command]
pub async fn open_map_session(
    app: AppHandle,
    target: MediaTarget,
    location: Option<Location>,
) -> AmeResult<MapSessionOpenResult> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_unsupported_map_target(&target)?;
        let file_name = target.display_name();
        let raw_bytes = read_target_bytes(&target, MAX_MAP_READ_BYTES)?;
        let doc = parse_map(&file_name, &raw_bytes);
        let source_key = map_target_parent_identity_key(&target);
        let response_target = target.clone();
        let response_loc = location.clone();

        let state = app.state::<AppState>();
        let session = MapSession::new(doc, raw_bytes, target, location, source_key);
        let doc_arc = Arc::clone(&session.doc);
        let session_id = state.insert_map_session(session);

        Ok(build_open_result(
            session_id,
            &doc_arc,
            &response_target,
            response_loc.as_ref(),
        ))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn close_map_session(app: AppHandle, session_id: String) -> AmeResult<()> {
    app.state::<AppState>().remove_map_session(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn reload_map_session(
    app: AppHandle,
    session_id: String,
    target: MediaTarget,
) -> AmeResult<MapSessionOpenResult> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_unsupported_map_target(&target)?;
        let file_name = target.display_name();
        let raw_bytes = read_target_bytes(&target, MAX_MAP_READ_BYTES)?;
        let doc = parse_map(&file_name, &raw_bytes);
        let source_key = map_target_parent_identity_key(&target);

        let state = app.state::<AppState>();
        if let Some(sess_arc) = state.get_map_session(&session_id) {
            let doc_arc = Arc::new(doc);
            let raw_arc = Arc::new(raw_bytes);
            let saved_loc = {
                let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                sess.doc = Arc::clone(&doc_arc);
                sess.raw_bytes = raw_arc;
                sess.target = target.clone();
                sess.source_location_key = source_key;
                sess.location.clone()
            };
            state.trim_map_sessions_budget();
            return Ok(build_open_result(
                session_id,
                &doc_arc,
                &target,
                saved_loc.as_ref(),
            ));
        }

        let response_target = target.clone();
        let session = MapSession::new(doc, raw_bytes, target, None, source_key);
        let doc_arc = Arc::clone(&session.doc);
        let new_id = state.insert_map_session(session);
        Ok(build_open_result(new_id, &doc_arc, &response_target, None))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn probe_map_vfs(
    app: AppHandle,
    session_id: String,
    engine: Option<String>,
    profile_id: Option<String>,
    custom_game_dir: Option<String>,
) -> AmeResult<MapVfsProbeResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = lookup_map_session(&state, &session_id)?;
        let (doc, target, location) = snapshot_session_for_render(&sess_arc);
        let vfs = build_map_vfs(
            &doc,
            &target,
            location.as_ref(),
            engine.as_deref(),
            profile_id.as_deref(),
            custom_game_dir.as_deref(),
        );
        Ok(probe_map_vfs_inner(&doc, engine.as_deref(), Some(&vfs)))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn render_map_preview(
    app: AppHandle,
    session_id: String,
    request: MapRenderRequest,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = lookup_map_session(&state, &session_id)?;
        let (doc, target, location) = snapshot_session_for_render(&sess_arc);

        let needs_vfs = matches!(normalize_map_render_mode(&request.mode), Ok("terrain"));
        let vfs_opt = if needs_vfs {
            Some(build_map_vfs(
                &doc,
                &target,
                location.as_ref(),
                request.engine.as_deref(),
                request.profile_id.as_deref(),
                request.custom_game_dir.as_deref(),
            ))
        } else {
            None
        };

        let rendered = render_map_preview_inner(
            &doc,
            &request,
            vfs_opt
                .as_ref()
                .map(|v| v as &dyn crate::media::map::MapAssetSource),
        )?;
        let packed = pack_map_preview_binary(
            rendered.width,
            rendered.height,
            &rendered.stats,
            &rendered.rgba,
        )?;
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn inject_map_preview(
    app: AppHandle,
    session_id: String,
    request: MapRenderRequest,
    thumb_width: u32,
    thumb_height: u32,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MapInjectResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                MAP_INJECT_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }
        if !(MIN_THUMB_DIM..=MAX_THUMB_DIM).contains(&thumb_width)
            || !(MIN_THUMB_DIM..=MAX_THUMB_DIM).contains(&thumb_height)
        {
            return Err(AmeError::InvalidName(format!(
                "Preview thumbnail dimensions {}x{} are out of range ({}..={}).",
                thumb_width, thumb_height, MIN_THUMB_DIM, MAX_THUMB_DIM
            )));
        }

        let state = app.state::<AppState>();
        let sess_arc = lookup_map_session(&state, &session_id)?;
        let (doc, raw_bytes, target, location, source_key) = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            (
                Arc::clone(&sess.doc),
                Arc::clone(&sess.raw_bytes),
                sess.target.clone(),
                sess.location.clone(),
                sess.source_location_key.clone(),
            )
        };

        let needs_vfs = matches!(normalize_map_render_mode(&request.mode), Ok("terrain"));
        let vfs_opt = if needs_vfs {
            Some(build_map_vfs(
                &doc,
                &target,
                location.as_ref(),
                request.engine.as_deref(),
                request.profile_id.as_deref(),
                request.custom_game_dir.as_deref(),
            ))
        } else {
            None
        };

        let rendered = render_map_preview_inner(
            &doc,
            &request,
            vfs_opt
                .as_ref()
                .map(|v| v as &dyn crate::media::map::MapAssetSource),
        )?;

        let resized_rgba = if rendered.width == thumb_width && rendered.height == thumb_height {
            rendered.rgba
        } else {
            resize_rgba_bilinear(
                &rendered.rgba,
                rendered.width,
                rendered.height,
                thumb_width,
                thumb_height,
            )
        };
        let rgb24 = rgba_to_rgb24(&resized_rgba);
        let (new_map_bytes, base64_lines, compressed_bytes) =
            inject_preview_pack(&raw_bytes, thumb_width, thumb_height, &rgb24)?;

        let dest_location_key = map_location_identity_key(&dest.location);
        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let save_result = save_single_output(
            &state,
            &new_map_bytes,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "mapPreviewInjected",
            MAP_INJECT_SAVE_OPTS,
        )?;

        let updated_in_place = should_update_map_session_in_place(
            source_key.as_deref(),
            &doc.file_name,
            dest_location_key.as_deref(),
            &save_result,
        );
        if updated_in_place {
            let reparsed = parse_map(&save_result.saved_name, &new_map_bytes);
            {
                let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                sess.doc = Arc::new(reparsed);
                sess.raw_bytes = Arc::new(new_map_bytes);
            }
            state.trim_map_sessions_budget();
        }

        Ok(MapInjectResult {
            save_result,
            preview_width: thumb_width,
            preview_height: thumb_height,
            base64_lines,
            compressed_bytes,
            updated_in_place,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_map_image(
    app: AppHandle,
    session_id: String,
    request: MapRenderRequest,
    format: String,
    jpg_quality: Option<u8>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                MAP_EXPORT_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }

        let fmt = format.trim().to_ascii_lowercase();
        let is_jpeg = match fmt.as_str() {
            "png" => false,
            "jpg" | "jpeg" => true,
            _ => {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported map export image format '{}'. Expected 'png' or 'jpg'.",
                    format
                )));
            }
        };

        let state = app.state::<AppState>();
        let sess_arc = lookup_map_session(&state, &session_id)?;
        let (doc, target, location) = snapshot_session_for_render(&sess_arc);

        let needs_vfs = matches!(normalize_map_render_mode(&request.mode), Ok("terrain"));
        let vfs_opt = if needs_vfs {
            Some(build_map_vfs(
                &doc,
                &target,
                location.as_ref(),
                request.engine.as_deref(),
                request.profile_id.as_deref(),
                request.custom_game_dir.as_deref(),
            ))
        } else {
            None
        };

        let rendered = render_map_preview_inner(
            &doc,
            &request,
            vfs_opt
                .as_ref()
                .map(|v| v as &dyn crate::media::map::MapAssetSource),
        )?;

        let encoded = if is_jpeg {
            let quality = jpg_quality.unwrap_or(92).clamp(1, 100);
            encode_rgba_jpeg(&rendered.rgba, rendered.width, rendered.height, quality)?
        } else {
            encode_rgba_png(&rendered.rgba, rendered.width, rendered.height)?
        };

        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        save_single_output(
            &state,
            &encoded,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "mapImageExported",
            MAP_EXPORT_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn compute_map_eta(started: Instant, percent: f32) -> Option<f64> {
    if percent < 2.0 || percent >= 100.0 {
        return None;
    }
    let elapsed = started.elapsed().as_secs_f64();
    if elapsed < 0.2 {
        return None;
    }
    let remaining = elapsed * ((100.0 - percent as f64) / (percent as f64));
    if remaining.is_finite() && remaining >= 0.0 {
        Some((remaining * 10.0).round() / 10.0)
    } else {
        None
    }
}

fn extract_swap_lock_fields(res: &MediaSaveResult) -> (bool, Option<String>, Option<String>) {
    match res.transfer_result.as_ref() {
        Some(tr) if tr.status == "swapLocked" => (
            true,
            tr.pending_temp_path.clone(),
            tr.lock_message.clone(),
        ),
        _ => (false, None, None),
    }
}

fn make_map_running_event(
    job_id: &str,
    kind: &str,
    file_name: &str,
    phase: &str,
    percent: f32,
    started: Instant,
) -> MapJobProgressEvent {
    MapJobProgressEvent {
        job_id: job_id.to_string(),
        kind: kind.to_string(),
        file_name: file_name.to_string(),
        phase: phase.to_string(),
        percent,
        eta_secs: compute_map_eta(started, percent),
        status: "running".to_string(),
        saved_name: None,
        saved_path: None,
        preview_width: None,
        preview_height: None,
        base64_lines: None,
        compressed_bytes: None,
        updated_in_place: false,
        swap_locked: false,
        pending_temp_path: None,
        lock_message: None,
        error: None,
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_map_export_job(
    app: AppHandle,
    session_id: String,
    request: MapRenderRequest,
    format: String,
    jpg_quality: Option<u8>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<StartMapJobResponse> {
    if matches!(dest.location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            MAP_EXPORT_SAVE_OPTS.bag_unsupported_msg.to_string(),
        ));
    }
    let fmt = format.trim().to_ascii_lowercase();
    let is_jpeg = match fmt.as_str() {
        "png" => false,
        "jpg" | "jpeg" => true,
        _ => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported map export image format '{}'. Expected 'png' or 'jpg'.",
                format
            )));
        }
    };
    let normalized_mode = normalize_map_render_mode(&request.mode)?;
    let _ = validate_filename(&dest.file_name)?;

    let state = app.state::<AppState>();
    let sess_arc = lookup_map_session(&state, &session_id)?;
    let (doc, target, location) = snapshot_session_for_render(&sess_arc);
    let (job_id, cancel_flag) = state.register_map_job();
    let job_id_out = job_id.clone();
    let needs_vfs = normalized_mode == "terrain";

    std::thread::spawn(move || {
        const KIND: &str = "map-export";
        let started = Instant::now();
        let file_name = doc.file_name.clone();
        let emit_evt = |evt: MapJobProgressEvent| {
            let _ = app.emit(EVENT_MAP_JOB_PROGRESS, evt);
        };

        let result: AmeResult<MediaSaveResult> = (|| {
            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "vfs", 5.0, started,
            ));

            let vfs_opt = if needs_vfs {
                Some(build_map_vfs(
                    &doc,
                    &target,
                    location.as_ref(),
                    request.engine.as_deref(),
                    request.profile_id.as_deref(),
                    request.custom_game_dir.as_deref(),
                ))
            } else {
                None
            };

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            let mut last_emit = Instant::now() - Duration::from_secs(1);
            let mut last_phase = "vfs".to_string();
            let mut on_progress = |pct: f32, phase: &str| {
                let now = Instant::now();
                let phase_changed = phase != last_phase.as_str();
                if phase_changed
                    || now.duration_since(last_emit)
                        >= Duration::from_millis(MAP_PROGRESS_THROTTLE_MS)
                {
                    let clamped = pct.clamp(12.0, 84.0);
                    emit_evt(make_map_running_event(
                        &job_id, KIND, &file_name, phase, clamped, started,
                    ));
                    last_emit = now;
                    last_phase = phase.to_string();
                }
            };

            let rendered = render_map_preview_with_progress(
                &doc,
                &request,
                vfs_opt
                    .as_ref()
                    .map(|v| v as &dyn crate::media::map::MapAssetSource),
                Some(&cancel_flag),
                Some(&mut on_progress),
            )?;

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "encoding", 86.0, started,
            ));

            let encoded = if is_jpeg {
                let quality = jpg_quality.unwrap_or(92).clamp(1, 100);
                encode_rgba_jpeg(&rendered.rgba, rendered.width, rendered.height, quality)?
            } else {
                encode_rgba_png(&rendered.rgba, rendered.width, rendered.height)?
            };

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "writing", 94.0, started,
            ));

            let policy = if dest.overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };
            let state = app.state::<AppState>();
            save_single_output(
                &state,
                &encoded,
                dest.location,
                dest.file_name,
                policy,
                expected_dest_generation,
                source_pane_id.as_deref(),
                "mapImageExported",
                MAP_EXPORT_SAVE_OPTS,
            )
        })();

        let state = app.state::<AppState>();
        state.finish_map_job(&job_id, &cancel_flag);

        match result {
            Ok(save_result) => {
                let (swap_locked, pending_temp_path, lock_message) =
                    extract_swap_lock_fields(&save_result);
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "done".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    status: "done".to_string(),
                    saved_name: Some(save_result.saved_name),
                    saved_path: Some(save_result.saved_path),
                    preview_width: None,
                    preview_height: None,
                    base64_lines: None,
                    compressed_bytes: None,
                    updated_in_place: false,
                    swap_locked,
                    pending_temp_path,
                    lock_message,
                    error: None,
                });
            }
            Err(AmeError::Cancelled) => {
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "cancelled".to_string(),
                    percent: 0.0,
                    eta_secs: None,
                    status: "cancelled".to_string(),
                    saved_name: None,
                    saved_path: None,
                    preview_width: None,
                    preview_height: None,
                    base64_lines: None,
                    compressed_bytes: None,
                    updated_in_place: false,
                    swap_locked: false,
                    pending_temp_path: None,
                    lock_message: None,
                    error: None,
                });
            }
            Err(err) => {
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "error".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    status: "error".to_string(),
                    saved_name: None,
                    saved_path: None,
                    preview_width: None,
                    preview_height: None,
                    base64_lines: None,
                    compressed_bytes: None,
                    updated_in_place: false,
                    swap_locked: false,
                    pending_temp_path: None,
                    lock_message: None,
                    error: Some(err.to_string()),
                });
            }
        }
    });

    Ok(StartMapJobResponse { job_id: job_id_out })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_map_inject_job(
    app: AppHandle,
    session_id: String,
    request: MapRenderRequest,
    thumb_width: u32,
    thumb_height: u32,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<StartMapJobResponse> {
    if matches!(dest.location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            MAP_INJECT_SAVE_OPTS.bag_unsupported_msg.to_string(),
        ));
    }
    if !(MIN_THUMB_DIM..=MAX_THUMB_DIM).contains(&thumb_width)
        || !(MIN_THUMB_DIM..=MAX_THUMB_DIM).contains(&thumb_height)
    {
        return Err(AmeError::InvalidName(format!(
            "Preview thumbnail dimensions {}x{} are out of range ({}..={}).",
            thumb_width, thumb_height, MIN_THUMB_DIM, MAX_THUMB_DIM
        )));
    }
    let normalized_mode = normalize_map_render_mode(&request.mode)?;
    let _ = validate_filename(&dest.file_name)?;

    let state = app.state::<AppState>();
    let sess_arc = lookup_map_session(&state, &session_id)?;
    let (doc, raw_bytes, target, location, source_key) = {
        let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        (
            Arc::clone(&sess.doc),
            Arc::clone(&sess.raw_bytes),
            sess.target.clone(),
            sess.location.clone(),
            sess.source_location_key.clone(),
        )
    };
    let (job_id, cancel_flag) = state.register_map_job();
    let job_id_out = job_id.clone();
    let needs_vfs = normalized_mode == "terrain";

    std::thread::spawn(move || {
        const KIND: &str = "map-inject";
        let started = Instant::now();
        let file_name = doc.file_name.clone();
        let emit_evt = |evt: MapJobProgressEvent| {
            let _ = app.emit(EVENT_MAP_JOB_PROGRESS, evt);
        };

        let result: AmeResult<MapInjectResult> = (|| {
            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "vfs", 5.0, started,
            ));

            let vfs_opt = if needs_vfs {
                Some(build_map_vfs(
                    &doc,
                    &target,
                    location.as_ref(),
                    request.engine.as_deref(),
                    request.profile_id.as_deref(),
                    request.custom_game_dir.as_deref(),
                ))
            } else {
                None
            };

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            let mut last_emit = Instant::now() - Duration::from_secs(1);
            let mut last_phase = "vfs".to_string();
            let mut on_progress = |pct: f32, phase: &str| {
                let now = Instant::now();
                let phase_changed = phase != last_phase.as_str();
                if phase_changed
                    || now.duration_since(last_emit)
                        >= Duration::from_millis(MAP_PROGRESS_THROTTLE_MS)
                {
                    let clamped = pct.clamp(12.0, 84.0);
                    emit_evt(make_map_running_event(
                        &job_id, KIND, &file_name, phase, clamped, started,
                    ));
                    last_emit = now;
                    last_phase = phase.to_string();
                }
            };

            let rendered = render_map_preview_with_progress(
                &doc,
                &request,
                vfs_opt
                    .as_ref()
                    .map(|v| v as &dyn crate::media::map::MapAssetSource),
                Some(&cancel_flag),
                Some(&mut on_progress),
            )?;

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "encoding", 86.0, started,
            ));

            let resized_rgba = if rendered.width == thumb_width && rendered.height == thumb_height {
                rendered.rgba
            } else {
                resize_rgba_bilinear_cancellable(
                    &rendered.rgba,
                    rendered.width,
                    rendered.height,
                    thumb_width,
                    thumb_height,
                    Some(&cancel_flag),
                )?
            };
            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            let rgb24 = rgba_to_rgb24(&resized_rgba);
            let (new_map_bytes, base64_lines, compressed_bytes) =
                inject_preview_pack(&raw_bytes, thumb_width, thumb_height, &rgb24)?;

            if cancel_flag.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            emit_evt(make_map_running_event(
                &job_id, KIND, &file_name, "writing", 94.0, started,
            ));

            let dest_location_key = map_location_identity_key(&dest.location);
            let policy = if dest.overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };

            let state = app.state::<AppState>();
            let save_result = save_single_output(
                &state,
                &new_map_bytes,
                dest.location,
                dest.file_name,
                policy,
                expected_dest_generation,
                source_pane_id.as_deref(),
                "mapPreviewInjected",
                MAP_INJECT_SAVE_OPTS,
            )?;

            let updated_in_place = should_update_map_session_in_place(
                source_key.as_deref(),
                &doc.file_name,
                dest_location_key.as_deref(),
                &save_result,
            );
            if updated_in_place {
                let reparsed = parse_map(&save_result.saved_name, &new_map_bytes);
                {
                    let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
                    sess.doc = Arc::new(reparsed);
                    sess.raw_bytes = Arc::new(new_map_bytes);
                }
                state.trim_map_sessions_budget();
            }

            Ok(MapInjectResult {
                save_result,
                preview_width: thumb_width,
                preview_height: thumb_height,
                base64_lines,
                compressed_bytes,
                updated_in_place,
            })
        })();

        let state = app.state::<AppState>();
        state.finish_map_job(&job_id, &cancel_flag);

        match result {
            Ok(inject_res) => {
                let (swap_locked, pending_temp_path, lock_message) =
                    extract_swap_lock_fields(&inject_res.save_result);
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "done".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    status: "done".to_string(),
                    saved_name: Some(inject_res.save_result.saved_name),
                    saved_path: Some(inject_res.save_result.saved_path),
                    preview_width: Some(inject_res.preview_width),
                    preview_height: Some(inject_res.preview_height),
                    base64_lines: Some(inject_res.base64_lines),
                    compressed_bytes: Some(inject_res.compressed_bytes),
                    updated_in_place: inject_res.updated_in_place,
                    swap_locked,
                    pending_temp_path,
                    lock_message,
                    error: None,
                });
            }
            Err(AmeError::Cancelled) => {
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "cancelled".to_string(),
                    percent: 0.0,
                    eta_secs: None,
                    status: "cancelled".to_string(),
                    saved_name: None,
                    saved_path: None,
                    preview_width: None,
                    preview_height: None,
                    base64_lines: None,
                    compressed_bytes: None,
                    updated_in_place: false,
                    swap_locked: false,
                    pending_temp_path: None,
                    lock_message: None,
                    error: None,
                });
            }
            Err(err) => {
                emit_evt(MapJobProgressEvent {
                    job_id,
                    kind: KIND.to_string(),
                    file_name,
                    phase: "error".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    status: "error".to_string(),
                    saved_name: None,
                    saved_path: None,
                    preview_width: None,
                    preview_height: None,
                    base64_lines: None,
                    compressed_bytes: None,
                    updated_in_place: false,
                    swap_locked: false,
                    pending_temp_path: None,
                    lock_message: None,
                    error: Some(err.to_string()),
                });
            }
        }
    });

    Ok(StartMapJobResponse { job_id: job_id_out })
}

#[tauri::command]
pub fn cancel_map_job(app: AppHandle, job_id: String) -> bool {
    let state = app.state::<AppState>();
    state.cancel_map_job(&job_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::TransferResult;

    #[test]
    fn map_profile_suggestion_prefers_enclosing_dir_then_engine_match() {
        let profiles = vec![
            GameProfile {
                id: "ts1".to_string(),
                name: "Tiberian Sun".to_string(),
                path: r"C:\Games\SUN".to_string(),
                game: "ts".to_string(),
                is_mod: false,
                source: "custom".to_string(),
                favorite: false,
            },
            GameProfile {
                id: "yr_base".to_string(),
                name: "Yuri's Revenge".to_string(),
                path: r"C:\Games\RA2".to_string(),
                game: "yr".to_string(),
                is_mod: false,
                source: "custom".to_string(),
                favorite: false,
            },
            GameProfile {
                id: "yr_mod".to_string(),
                name: "YR Mod".to_string(),
                path: r"C:\Games\RA2\ModPack".to_string(),
                game: "yr".to_string(),
                is_mod: true,
                source: "custom".to_string(),
                favorite: false,
            },
        ];

        // Deepest enclosing directory beats parent vanilla directory.
        let nested_dir = Path::new(r"C:\Games\RA2\ModPack\Maps");
        assert_eq!(
            suggest_profile_id(&profiles, "yr", Some(nested_dir)).as_deref(),
            Some("yr_mod")
        );

        // Unrelated map folder selects exact engine, preferring vanilla when neither is favorite.
        let other_dir = Path::new(r"D:\Downloads\Maps");
        assert_eq!(
            suggest_profile_id(&profiles, "yr", Some(other_dir)).as_deref(),
            Some("yr_base")
        );
        // RA2 falls back to compatible YR profile when no dedicated RA2 profile exists.
        assert_eq!(
            suggest_profile_id(&profiles, "ra2", Some(other_dir)).as_deref(),
            Some("yr_base")
        );
        assert_eq!(
            suggest_profile_id(&profiles, "fs", Some(other_dir)).as_deref(),
            Some("ts1")
        );
    }

    #[test]
    fn map_in_place_guard_rejects_copy_skip_and_swap_locked() {
        let ok_disk = MediaSaveResult {
            saved_name: "ARENA.YRM".to_string(),
            saved_path: r"C:\Maps\ARENA.YRM".to_string(),
            transfer_result: None,
        };
        assert!(should_update_map_session_in_place(
            Some("dir:c:/maps"),
            "arena.yrm",
            Some("dir:c:/maps"),
            &ok_disk
        ));
        assert!(!should_update_map_session_in_place(
            Some("dir:c:/maps"),
            "arena.yrm",
            Some("dir:c:/other"),
            &ok_disk
        ));

        let copy = MediaSaveResult {
            saved_name: "arena_copy.yrm".to_string(),
            saved_path: r"C:\Maps\arena_copy.yrm".to_string(),
            transfer_result: None,
        };
        assert!(!should_update_map_session_in_place(
            Some("dir:c:/maps"),
            "arena.yrm",
            Some("dir:c:/maps"),
            &copy
        ));

        let mut locked_tr = TransferResult::ok(0, 0, Vec::new());
        locked_tr.status = "swapLocked".to_string();
        let locked = MediaSaveResult {
            saved_name: "arena.yrm".to_string(),
            saved_path: r"C:\Maps\maps.mix".to_string(),
            transfer_result: Some(locked_tr),
        };
        assert!(!should_update_map_session_in_place(
            Some("mix:c:/maps/maps.mix"),
            "arena.yrm",
            Some("mix:c:/maps/maps.mix"),
            &locked
        ));
    }
}
