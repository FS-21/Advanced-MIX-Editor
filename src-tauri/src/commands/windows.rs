use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, Theme, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::config::{PipPlacement, SavedTabSession, WindowGeometry};
use crate::error::{AmeError, AmeResult};
use crate::mix::Location;
use crate::state::{is_pip_window_label, AppState, PipLiveGeometry, PipWindowRecord, WindowSummary};

const DEFAULT_WINDOW_TITLE: &str = "Advanced MIX Editor v1.2.16";
const DEFAULT_WINDOW_WIDTH_LOGICAL: f64 = 1180.0;
const DEFAULT_WINDOW_HEIGHT_LOGICAL: f64 = 740.0;
const MIN_WINDOW_WIDTH_LOGICAL: f64 = 700.0;
const MIN_WINDOW_HEIGHT_LOGICAL: f64 = 560.0;
const DEFAULT_PIP_WIDTH_LOGICAL: f64 = 560.0;
const DEFAULT_PIP_HEIGHT_LOGICAL: f64 = 460.0;
const MIN_PIP_WIDTH_LOGICAL: f64 = 320.0;
const MIN_PIP_HEIGHT_LOGICAL: f64 = 240.0;
const PIP_CHROME_HEIGHT_LOGICAL: f64 = 38.0;
const PIP_CASCADE_STEP_LOGICAL: f64 = 28.0;
const CASCADE_OFFSET_PX: i32 = 32;
const FALLBACK_REVEAL_DELAY_MS: u64 = 1200;
const DEFERRED_CLOSE_DELAY_MS: u64 = 35;
const PIP_RESIZE_DEBOUNCE_MS: u64 = 400;
const MAX_TITLE_CHARS: usize = 240;

const EVENT_RECEIVE_TABS: &str = "ame:receive-tabs";
const EVENT_MERGE_INTO: &str = "ame:merge-into";
const EVENT_TAB_DROP_HOVER: &str = "ame:tab-drop-hover";
const EVENT_FILE_DROP_HOVER: &str = "ame:file-drop-hover";
const EVENT_FILE_DROP_COMMIT: &str = "ame:file-drop-commit";
const EVENT_WINDOWS_CHANGED: &str = "ame:windows-changed";
const EVENT_PIP_REGISTRY_CHANGED: &str = "ame:pip-registry-changed";
const EVENT_PIP_CLOSE_REQUESTED: &str = "ame:pip-close-requested";
const EVENT_PIP_REVEAL: &str = "ame:pip-reveal";
const EVENT_PIP_DOCK: &str = "ame:pip-dock";
const EVENT_PIP_PAUSE_AUDIO: &str = "ame:pip-pause-audio";
const EVENT_PIP_PREFS_SYNC: &str = "ame:pip-prefs-sync";
const EVENT_APP_CLOSE_CONFIRM_TASKS: &str = "ame:app-close-confirm-tasks";
const EVENT_TASKS_SNAPSHOT: &str = "ame:tasks-snapshot";
const EVENT_TASKS_ACTION: &str = "ame:tasks-action";
const EVENT_TASKS_REQUEST_SNAPSHOT: &str = "ame:tasks-request-snapshot";

pub type PipWindowInfo = PipWindowRecord;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWindowInfo {
    pub label: String,
    pub is_self: bool,
    pub is_main: bool,
    pub title: String,
    pub tab_count: usize,
    pub active_tab_title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabDropProbeResult {
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub target_label: Option<String>,
    pub outside_self: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDropProbeResult {
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub target_label: Option<String>,
    pub outside_self: bool,
    pub client_x: Option<f64>,
    pub client_y: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDropDispatchResult {
    pub delivered: bool,
    pub target_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBootstrap {
    pub kind: String,
    pub tabs: Vec<serde_json::Value>,
    pub activate_index: usize,
    pub cli_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pip_payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PipRegistryChangedEvent {
    windows: Vec<PipWindowInfo>,
    count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PipCloseRequestedEvent {
    target_label: String,
    label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PipActionPayloadEvent {
    target_label: String,
    owner_label: String,
    label: String,
    payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PipPauseAudioEvent {
    target_label: String,
    source_label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReceiveTabsEvent {
    target_label: String,
    source_label: String,
    tabs: Vec<serde_json::Value>,
    activate: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MergeIntoEvent {
    target_label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TabDropHoverEvent {
    target_label: String,
    active: bool,
    source_label: Option<String>,
    tab_title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileDropHoverEvent {
    target_label: String,
    active: bool,
    source_label: Option<String>,
    client_x: f64,
    client_y: f64,
    drag_preview: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileDropCommitEvent {
    target_label: String,
    source_label: String,
    client_x: f64,
    client_y: f64,
    drag_data: serde_json::Value,
    force_copy: bool,
    show_drop_menu: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowsChangedEvent {
    count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppCloseConfirmTasksEvent {
    target_label: String,
    active_count: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct WindowBoundsCandidate {
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub visible: bool,
    pub minimized: bool,
}

fn point_in_rect(px: i32, py: i32, rx: i32, ry: i32, rw: u32, rh: u32) -> bool {
    if rw == 0 || rh == 0 {
        return false;
    }
    let px = px as i64;
    let py = py as i64;
    let x1 = rx as i64;
    let y1 = ry as i64;
    let x2 = x1 + rw as i64;
    let y2 = y1 + rh as i64;
    px >= x1 && px < x2 && py >= y1 && py < y2
}

/// Evaluates whether the cursor lies outside `self_label` and picks the highest-priority
/// overlapping target window using the MRU focus list (index `0` is most recently focused).
pub(crate) fn hit_test_tab_drop_target(
    cursor_x: i32,
    cursor_y: i32,
    self_label: &str,
    candidates: &[WindowBoundsCandidate],
    focus_order: &[String],
) -> (Option<String>, bool) {
    let inside_self = candidates.iter().any(|c| {
        c.label == self_label
            && c.visible
            && !c.minimized
            && point_in_rect(cursor_x, cursor_y, c.x, c.y, c.width, c.height)
    });

    if inside_self {
        // Active source window occludes any window directly behind it at this cursor point.
        return (None, false);
    }

    let target = candidates
        .iter()
        .filter(|c| {
            c.label != self_label
                && !is_pip_window_label(&c.label)
                && c.visible
                && !c.minimized
                && point_in_rect(cursor_x, cursor_y, c.x, c.y, c.width, c.height)
        })
        .min_by(|a, b| {
            let rank_a = focus_order
                .iter()
                .position(|l| l == &a.label)
                .unwrap_or(usize::MAX);
            let rank_b = focus_order
                .iter()
                .position(|l| l == &b.label)
                .unwrap_or(usize::MAX);
            rank_a.cmp(&rank_b).then_with(|| a.label.cmp(&b.label))
        })
        .map(|c| c.label.clone());

    (target, true)
}

fn window_sort_key(label: &str) -> (u8, u64, &str) {
    if label == "main" {
        return (0, 0, label);
    }
    if let Some(rest) = label.strip_prefix("win-") {
        if let Ok(num) = rest.parse::<u64>() {
            return (1, num, label);
        }
    }
    (2, u64::MAX, label)
}

fn sanitize_single_line_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn emit_drop_hover(
    app: &AppHandle,
    target_label: &str,
    active: bool,
    source_label: Option<&str>,
    tab_title: Option<&str>,
) {
    let payload = TabDropHoverEvent {
        target_label: target_label.to_string(),
        active,
        source_label: source_label.map(|s| s.to_string()),
        tab_title: tab_title.map(|s| s.to_string()),
    };
    let _ = app.emit_to(target_label, EVENT_TAB_DROP_HOVER, payload);
}

fn emit_file_drop_hover(
    app: &AppHandle,
    target_label: &str,
    active: bool,
    source_label: Option<&str>,
    client_x: f64,
    client_y: f64,
    drag_preview: Option<serde_json::Value>,
) {
    let payload = FileDropHoverEvent {
        target_label: target_label.to_string(),
        active,
        source_label: source_label.map(|s| s.to_string()),
        client_x,
        client_y,
        drag_preview,
    };
    let _ = app.emit_to(target_label, EVENT_FILE_DROP_HOVER, payload);
}

pub(crate) fn compute_client_coords_from_physical(
    cursor_x: f64,
    cursor_y: f64,
    inner_x: i32,
    inner_y: i32,
    scale_factor: f64,
) -> (f64, f64) {
    let scale = if scale_factor.is_finite() && scale_factor >= 0.25 {
        scale_factor
    } else {
        1.0
    };
    (
        (cursor_x - inner_x as f64) / scale,
        (cursor_y - inner_y as f64) / scale,
    )
}

fn target_window_client_coords(win: &WebviewWindow, cursor_x: f64, cursor_y: f64) -> (f64, f64) {
    let origin = win
        .inner_position()
        .ok()
        .or_else(|| win.outer_position().ok());
    let scale = win.scale_factor().unwrap_or(1.0);
    match origin {
        Some(pos) => compute_client_coords_from_physical(cursor_x, cursor_y, pos.x, pos.y, scale),
        None => (0.0, 0.0),
    }
}

fn collect_explorer_window_bounds(app: &AppHandle) -> Vec<WindowBoundsCandidate> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| !is_pip_window_label(label))
        .filter_map(|(label, win)| {
            let pos = win.outer_position().ok()?;
            let size = win.outer_size().ok()?;
            Some(WindowBoundsCandidate {
                label,
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                visible: win.is_visible().unwrap_or(true),
                minimized: win.is_minimized().unwrap_or(false),
            })
        })
        .collect()
}

pub(crate) fn explorer_window_count(app: &AppHandle, exclude: Option<&str>) -> usize {
    app.webview_windows()
        .keys()
        .filter(|k| !is_pip_window_label(k) && Some(k.as_str()) != exclude)
        .count()
}

fn broadcast_windows_changed(app: &AppHandle, count: usize) {
    let payload = WindowsChangedEvent { count };
    for label in app.webview_windows().keys() {
        if !is_pip_window_label(label) {
            let _ = app.emit_to(label.as_str(), EVENT_WINDOWS_CHANGED, payload.clone());
        }
    }
}

fn collect_live_pip_minimized(app: &AppHandle) -> HashMap<String, bool> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| is_pip_window_label(label))
        .map(|(label, win)| (label, win.is_minimized().unwrap_or(false)))
        .collect()
}

fn emit_pip_registry_changed(app: &AppHandle, state: &AppState) -> Vec<PipWindowInfo> {
    let live_min = collect_live_pip_minimized(app);
    let (windows, _) = state.sync_pip_windows(&live_min);
    let payload = PipRegistryChangedEvent {
        count: windows.len(),
        windows: windows.clone(),
    };
    for label in app.webview_windows().keys() {
        if !is_pip_window_label(label) {
            let _ = app.emit_to(label.as_str(), EVENT_PIP_REGISTRY_CHANGED, payload.clone());
        }
    }
    windows
}

fn should_track_geometry(app: &AppHandle, is_main: bool) -> bool {
    is_main || explorer_window_count(app, None) <= 1
}

/// Resolves the most recently focused live explorer window label (`pip-*` excluded),
/// falling back to `"main"` or any live explorer window.
pub(crate) fn resolve_last_focused_window(app: &AppHandle, state: &AppState) -> Option<String> {
    let live = app.webview_windows();
    for label in state.window_focus_order_snapshot() {
        if !is_pip_window_label(&label) && live.contains_key(&label) {
            return Some(label);
        }
    }
    if live.contains_key("main") {
        return Some("main".to_string());
    }
    let mut labels: Vec<String> = live
        .keys()
        .filter(|k| !is_pip_window_label(k))
        .cloned()
        .collect();
    labels.sort_by(|a, b| window_sort_key(a).cmp(&window_sort_key(b)));
    labels.into_iter().next()
}

/// Reveals `label` at most once, applying any deferred maximize cleanly while hidden.
pub(crate) fn reveal_app_window(app: &AppHandle, label: &str) {
    let state = app.state::<AppState>();
    if !state.mark_window_shown(label) {
        return;
    }
    if let Some(window) = app.get_webview_window(label) {
        let should_maximize = (label == "main" && state.pending_maximize.swap(false, Ordering::SeqCst))
            || state.take_pending_window_maximize(label)
            || (is_pip_window_label(label) && state.take_pending_pip_maximize(label));
        if should_maximize {
            let _ = window.maximize();
        }
        let _ = window.show();
        let _ = window.set_focus();
        state.record_window_focus(label);
    }
}

fn snapshot_explorer_window_geometry(
    win: &WebviewWindow,
    existing: Option<WindowGeometry>,
) -> Option<WindowGeometry> {
    if win.is_minimized().unwrap_or(false) {
        return existing;
    }
    let is_max = win.is_maximized().unwrap_or(false);
    if is_max {
        if let Some(mut g) = existing {
            g.maximized = true;
            return Some(g);
        }
        if let (Ok(pos), Ok(sz)) = (win.outer_position(), win.inner_size()) {
            if sz.width > 0 && sz.height > 0 {
                return Some(WindowGeometry {
                    x: pos.x,
                    y: pos.y,
                    width: sz.width,
                    height: sz.height,
                    maximized: true,
                });
            }
        }
        return None;
    }
    if let (Ok(pos), Ok(sz)) = (win.outer_position(), win.inner_size()) {
        if sz.width > 0 && sz.height > 0 {
            return Some(WindowGeometry {
                x: pos.x,
                y: pos.y,
                width: sz.width,
                height: sz.height,
                maximized: false,
            });
        }
    }
    existing
}

fn extract_saved_tabs_from_bootstrap(raw_tabs: &[serde_json::Value]) -> Vec<SavedTabSession> {
    let mut out = Vec::new();
    for val in raw_tabs {
        let Some(obj) = val.as_object() else {
            continue;
        };
        if obj.get("kind").and_then(|v| v.as_str()) == Some("search") {
            continue;
        }
        let left_val = obj
            .get("leftPane")
            .and_then(|p| p.get("location"))
            .or_else(|| obj.get("leftLocation"));
        let Some(left_loc) = left_val
            .cloned()
            .and_then(|v| serde_json::from_value::<Location>(v).ok())
        else {
            continue;
        };
        let split_enabled = obj
            .get("splitEnabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let right_val = if split_enabled {
            obj.get("rightPane")
                .and_then(|p| p.get("location"))
                .or_else(|| obj.get("savedSplitPane").and_then(|p| p.get("location")))
                .or_else(|| obj.get("rightLocation"))
        } else {
            obj.get("savedSplitPane")
                .and_then(|p| p.get("location"))
                .or_else(|| obj.get("rightPane").and_then(|p| p.get("location")))
                .or_else(|| obj.get("rightLocation"))
        };
        let right_location = right_val
            .cloned()
            .and_then(|v| serde_json::from_value::<Location>(v).ok());
        let split_ratio = obj
            .get("splitRatio")
            .and_then(|v| v.as_f64())
            .filter(|r| r.is_finite())
            .map(|r| r.clamp(0.15, 0.85))
            .unwrap_or(0.5);
        let active_pane_index = if split_enabled
            && (obj.get("activeSide").and_then(|v| v.as_str()) == Some("right")
                || obj.get("activePaneIndex").and_then(|v| v.as_u64()) == Some(1))
        {
            1
        } else {
            0
        };
        out.push(SavedTabSession {
            pinned: obj.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false),
            split_enabled,
            split_ratio,
            active_pane_index,
            left_location: left_loc,
            right_location,
        });
    }
    out
}

fn pip_geom_within_tolerance(a: PipLiveGeometry, b: PipLiveGeometry) -> bool {
    a.maximized == b.maximized
        && a.logical_w.abs_diff(b.logical_w) <= 1
        && a.logical_h.abs_diff(b.logical_h) <= 1
        && a.x.abs_diff(b.x) <= 1
        && a.y.abs_diff(b.y) <= 1
}

fn read_window_scale(win: &WebviewWindow) -> f64 {
    win.scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s >= 0.5)
        .unwrap_or(1.0)
}

fn schedule_pip_geometry_flush(
    app: &AppHandle,
    label: &str,
    debounce_active: &Arc<AtomicBool>,
    initial_seq: u64,
) {
    if debounce_active.swap(true, Ordering::AcqRel) {
        return;
    }
    let debounce_app = app.clone();
    let debounce_label = label.to_string();
    let active_flag = Arc::clone(debounce_active);
    std::thread::spawn(move || {
        let mut seen_seq = initial_seq;
        loop {
            std::thread::sleep(Duration::from_millis(PIP_RESIZE_DEBOUNCE_MS));
            let st = debounce_app.state::<AppState>();
            if let Some(pending) = st.peek_pending_pip_geometry(&debounce_label) {
                if pending.seq == seen_seq {
                    st.persist_pip_geometry(&pending.category, pending.size, pending.placement);
                    st.clear_pending_pip_geometry_if_seq(&debounce_label, seen_seq);
                } else {
                    seen_seq = pending.seq;
                    continue;
                }
            }
            if let Some(next) = st.peek_pending_pip_geometry(&debounce_label) {
                seen_seq = next.seq;
                continue;
            }
            active_flag.store(false, Ordering::Release);
            if let Some(race) = st.peek_pending_pip_geometry(&debounce_label) {
                if !active_flag.swap(true, Ordering::AcqRel) {
                    seen_seq = race.seq;
                    continue;
                }
            }
            break;
        }
    });
}

fn record_pip_window_change(
    app: &AppHandle,
    state: &AppState,
    label: &str,
    win: &WebviewWindow,
    resized_phys: Option<PhysicalSize<u32>>,
    debounce_active: Option<&Arc<AtomicBool>>,
) {
    if !state.is_window_shown(label) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let Some(canonical_cat) = state
        .get_pip_window(label)
        .and_then(|rec| crate::config::normalize_pip_size_category(&rec.category))
    else {
        return;
    };
    let is_max = win.is_maximized().unwrap_or(false);
    let next_normal = if is_max {
        None
    } else {
        let phys_size = resized_phys.or_else(|| win.inner_size().ok());
        let valid_size = phys_size.filter(|s| s.width > 0 && s.height > 0).map(|s| {
            let scale = read_window_scale(win);
            let raw_lw = (s.width as f64 / scale).round().max(1.0) as u32;
            let raw_lh = (s.height as f64 / scale).round().max(1.0) as u32;
            crate::config::clamp_pip_logical_size(raw_lw, raw_lh)
        });
        let outer_pos = win.outer_position().ok();
        if valid_size.is_none() && outer_pos.is_none() {
            return;
        }
        Some((valid_size, outer_pos))
    };

    let updated = state.update_pip_live_geometry(label, |prev| {
        let mut next = prev;
        if is_max {
            // Preserve the last unmaximized rectangle while persisting the maximized flag.
            next.maximized = true;
        } else if let Some((size_opt, pos_opt)) = next_normal {
            next.maximized = false;
            if let Some([lw, lh]) = size_opt {
                next.logical_w = lw;
                next.logical_h = lh;
            }
            if let Some(pos) = pos_opt {
                next.x = pos.x;
                next.y = pos.y;
            }
        }
        if !prev.dirty && pip_geom_within_tolerance(prev, next) {
            return None;
        }
        if prev.dirty && prev.maximized == next.maximized && prev.logical_w == next.logical_w
            && prev.logical_h == next.logical_h
            && prev.x == next.x
            && prev.y == next.y
        {
            return None;
        }
        next.dirty = true;
        Some(next)
    });

    if let Some(geom) = updated {
        let placement = PipPlacement {
            x: geom.x,
            y: geom.y,
            maximized: geom.maximized,
        };
        let seq = state.record_pending_pip_geometry(
            label,
            canonical_cat,
            [geom.logical_w, geom.logical_h],
            placement,
        );
        if let Some(flag) = debounce_active {
            schedule_pip_geometry_flush(app, label, flag, seq);
        }
    }
}

fn flush_pip_window_geometry(
    app: &AppHandle,
    state: &AppState,
    label: &str,
    win: Option<&WebviewWindow>,
) {
    if let Some(w) = win {
        record_pip_window_change(app, state, label, w, None, None);
    }
    if let Some(pending) = state.take_pending_pip_geometry(label) {
        state.persist_pip_geometry(&pending.category, pending.size, pending.placement);
    }
}

/// Attaches shared focus, geometry persistence, and cleanup lifecycle hooks to a window.
pub(crate) fn bind_window_lifecycle(app: &AppHandle, window: &WebviewWindow, is_main: bool) {
    let label = window.label().to_string();
    let is_pip = is_pip_window_label(&label);
    let win_handle = window.clone();
    let app_handle = app.clone();

    if is_pip {
        let debounce_active = Arc::new(AtomicBool::new(false));
        window.on_window_event(move |event| match event {
            WindowEvent::Resized(phys_size) => {
                let state = app_handle.state::<AppState>();
                let is_min = win_handle.is_minimized().unwrap_or(false);
                let mut changed = false;
                state.update_pip_window(&label, |rec| {
                    if rec.minimized != is_min {
                        rec.minimized = is_min;
                        changed = true;
                    }
                });
                if changed {
                    emit_pip_registry_changed(&app_handle, &state);
                }
                if phys_size.width == 0 || phys_size.height == 0 {
                    return;
                }
                record_pip_window_change(
                    &app_handle,
                    &state,
                    &label,
                    &win_handle,
                    Some(*phys_size),
                    Some(&debounce_active),
                );
            }
            WindowEvent::Moved(_) => {
                let state = app_handle.state::<AppState>();
                record_pip_window_change(
                    &app_handle,
                    &state,
                    &label,
                    &win_handle,
                    None,
                    Some(&debounce_active),
                );
            }
            WindowEvent::CloseRequested { api, .. } => {
                let state = app_handle.state::<AppState>();
                let prevent = state
                    .get_pip_window(&label)
                    .map(|rec| rec.dirty && !rec.force_closing)
                    .unwrap_or(false);
                if prevent {
                    api.prevent_close();
                    let _ = app_handle.emit_to(
                        label.as_str(),
                        EVENT_PIP_CLOSE_REQUESTED,
                        PipCloseRequestedEvent {
                            target_label: label.clone(),
                            label: label.clone(),
                        },
                    );
                } else {
                    flush_pip_window_geometry(&app_handle, &state, &label, Some(&win_handle));
                }
            }
            WindowEvent::Destroyed => {
                let state = app_handle.state::<AppState>();
                flush_pip_window_geometry(&app_handle, &state, &label, None);
                state.remove_pip_window(&label);
                state.release_viewer_session_pins_for_window(&label);
                emit_pip_registry_changed(&app_handle, &state);
            }
            _ => {}
        });
        return;
    }

    window.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => {
            app_handle.state::<AppState>().record_window_focus(&label);
        }
        WindowEvent::Moved(pos) => {
            if win_handle.is_minimized().unwrap_or(false) {
                return;
            }
            let state = app_handle.state::<AppState>();
            if !state.is_window_shown(&label) {
                return;
            }
            let is_max = win_handle.is_maximized().unwrap_or(false);
            let existing = state.get_live_window_geometry(&label);
            let next_live = if let Some(mut g) = existing {
                if !is_max {
                    g.x = pos.x;
                    g.y = pos.y;
                }
                g.maximized = is_max;
                Some(g)
            } else if !is_max {
                win_handle.inner_size().ok().and_then(|sz| {
                    (sz.width > 0 && sz.height > 0).then_some(WindowGeometry {
                        x: pos.x,
                        y: pos.y,
                        width: sz.width,
                        height: sz.height,
                        maximized: false,
                    })
                })
            } else {
                None
            };
            if let Some(ref g) = next_live {
                state.update_live_window_geometry(&label, g.clone());
            }
            if !should_track_geometry(&app_handle, is_main) {
                return;
            }
            let mut guard = state
                .window_geometry
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut g) = *guard {
                if !is_max {
                    g.x = pos.x;
                    g.y = pos.y;
                }
                g.maximized = is_max;
            } else if let Some(g) = next_live {
                *guard = Some(g);
            }
        }
        WindowEvent::Resized(size) => {
            if win_handle.is_minimized().unwrap_or(false) || size.width == 0 || size.height == 0 {
                return;
            }
            let state = app_handle.state::<AppState>();
            if !state.is_window_shown(&label) {
                return;
            }
            let is_max = win_handle.is_maximized().unwrap_or(false);
            let existing = state.get_live_window_geometry(&label);
            let next_live = if let Some(mut g) = existing {
                if !is_max {
                    g.width = size.width;
                    g.height = size.height;
                }
                g.maximized = is_max;
                Some(g)
            } else if !is_max {
                win_handle.outer_position().ok().map(|pos| WindowGeometry {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: false,
                })
            } else {
                None
            };
            if let Some(ref g) = next_live {
                state.update_live_window_geometry(&label, g.clone());
            }
            if !should_track_geometry(&app_handle, is_main) {
                return;
            }
            let mut guard = state
                .window_geometry
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut g) = *guard {
                if !is_max {
                    g.width = size.width;
                    g.height = size.height;
                }
                g.maximized = is_max;
            } else if let Some(g) = next_live {
                *guard = Some(g);
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            let state = app_handle.state::<AppState>();
            let is_last_explorer = explorer_window_count(&app_handle, Some(&label)) == 0;
            if is_last_explorer && !state.app_closing_confirmed.load(Ordering::SeqCst) {
                let active_count = state.effective_active_tasks_count();
                if active_count > 0 {
                    api.prevent_close();
                    let _ = app_handle.emit_to(
                        label.as_str(),
                        EVENT_APP_CLOSE_CONFIRM_TASKS,
                        AppCloseConfirmTasksEvent {
                            target_label: label.clone(),
                            active_count,
                        },
                    );
                    return;
                }
            }
            let final_live_geom = snapshot_explorer_window_geometry(
                &win_handle,
                state.get_live_window_geometry(&label),
            );
            if let Some(ref g) = final_live_geom {
                state.update_live_window_geometry(&label, g.clone());
            }
            if should_track_geometry(&app_handle, is_main) {
                if let Some(ref g) = final_live_geom {
                    let mut guard = state
                        .window_geometry
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    *guard = Some(g.clone());
                }
            }
            if is_last_explorer {
                let (primary_geom, composed_session) =
                    state.compose_multi_window_session(std::slice::from_ref(&label), true);
                if !composed_session.tabs.is_empty() || !composed_session.extra_windows.is_empty() {
                    state.stamp_config_write();
                    let _ = crate::config::update_session_state(
                        primary_geom.or(final_live_geom),
                        composed_session,
                    );
                } else if let Some(win) = final_live_geom {
                    state.stamp_config_write();
                    let _ = crate::config::update_window_geometry(win);
                }
            } else if should_track_geometry(&app_handle, is_main) {
                if let Some(win) = final_live_geom {
                    state.stamp_config_write();
                    let _ = crate::config::update_window_geometry(win);
                }
            }
        }
        WindowEvent::Destroyed => {
            let state = app_handle.state::<AppState>();
            let retained_for_grace = state.handle_explorer_window_closed(&label, None);
            if let Some(stale_target) = state.remove_window_state(&label) {
                emit_drop_hover(&app_handle, &stale_target, false, Some(&label), None);
                emit_file_drop_hover(&app_handle, &stale_target, false, Some(&label), 0.0, 0.0, None);
            }
            let remaining = explorer_window_count(&app_handle, Some(&label));
            broadcast_windows_changed(&app_handle, remaining);

            // If this closed window was not retained for shutdown grace (either merged via transfer
            // or had no pinned tabs), immediately refresh the persisted session so it does not reopen.
            if !retained_for_grace && remaining > 0 {
                let live_labels: Vec<String> = app_handle
                    .webview_windows()
                    .keys()
                    .filter(|k| !is_pip_window_label(k) && k.as_str() != label.as_str())
                    .cloned()
                    .collect();
                let (primary_geom, composed_session) =
                    state.compose_multi_window_session(&live_labels, false);
                if !composed_session.tabs.is_empty() || !composed_session.extra_windows.is_empty() {
                    state.stamp_config_write();
                    let _ = crate::config::update_session_state(primary_geom, composed_session);
                }
            }

            // When the last explorer window closes, automatically close clean detached PiP windows.
            if remaining == 0 {
                let clean_pips: Vec<WebviewWindow> = app_handle
                    .webview_windows()
                    .into_iter()
                    .filter(|(k, _)| is_pip_window_label(k))
                    .filter(|(k, _)| {
                        state
                            .get_pip_window(k)
                            .map(|rec| !rec.dirty)
                            .unwrap_or(true)
                    })
                    .map(|(_, w)| w)
                    .collect();
                if !clean_pips.is_empty() {
                    std::thread::spawn(move || {
                        for pip_win in clean_pips {
                            if pip_win.close().is_err() {
                                let _ = pip_win.destroy();
                            }
                        }
                    });
                }
            }
        }
        _ => {}
    });
}

fn reference_window_geometry(app: &AppHandle, state: &AppState) -> Option<WindowGeometry> {
    if let Some(ref_label) = resolve_last_focused_window(app, state) {
        if let Some(ref_win) = app.get_webview_window(&ref_label) {
            if !ref_win.is_minimized().unwrap_or(false) {
                if let (Ok(pos), Ok(sz)) = (ref_win.outer_position(), ref_win.inner_size()) {
                    if sz.width > 0 && sz.height > 0 {
                        return Some(WindowGeometry {
                            x: pos.x,
                            y: pos.y,
                            width: sz.width,
                            height: sz.height,
                            maximized: false,
                        });
                    }
                }
            }
        }
    }
    state
        .window_geometry
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Spawns a new secondary `WebviewWindow` in the same process with a queued one-shot bootstrap payload.
pub(crate) fn spawn_app_window_internal(
    app: &AppHandle,
    bootstrap: WindowBootstrap,
    screen_x: Option<i32>,
    screen_y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
    exact_position: bool,
    maximized: bool,
) -> AmeResult<String> {
    let state = app.state::<AppState>();
    let ref_geom = reference_window_geometry(app, &state);
    let label = state.allocate_window_label();
    let initial_session_tabs = if bootstrap.kind == "tabs" {
        extract_saved_tabs_from_bootstrap(&bootstrap.tabs)
    } else {
        Vec::new()
    };
    let initial_active_idx = bootstrap.activate_index;
    let payload_val =
        serde_json::to_value(&bootstrap).map_err(|e| AmeError::Io(e.to_string()))?;
    state.queue_window_bootstrap(&label, payload_val);

    let win = match WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(DEFAULT_WINDOW_TITLE)
        .inner_size(DEFAULT_WINDOW_WIDTH_LOGICAL, DEFAULT_WINDOW_HEIGHT_LOGICAL)
        .min_inner_size(MIN_WINDOW_WIDTH_LOGICAL, MIN_WINDOW_HEIGHT_LOGICAL)
        .resizable(true)
        .fullscreen(false)
        .decorations(true)
        .visible(false)
        .build()
    {
        Ok(w) => w,
        Err(e) => {
            state.take_window_bootstrap(&label);
            return Err(AmeError::Io(format!("Failed to create window: {}", e)));
        }
    };

    let monitors: Vec<crate::MonitorRect> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(crate::monitor_to_rect)
        .collect();
    let primary = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())
        .map(|m| crate::monitor_to_rect(&m));

    let clamped = match (screen_x, screen_y) {
        (Some(sx), Some(sy)) => {
            let cursor_mon = monitors
                .iter()
                .copied()
                .find(|m| point_in_rect(sx, sy, m.x, m.y, m.width, m.height));
            let scale = cursor_mon
                .or(primary)
                .map(|m| m.scale_factor.max(1.0))
                .unwrap_or(1.0);
            let target_w = width
                .filter(|&v| v > 0)
                .or_else(|| ref_geom.as_ref().map(|g| g.width))
                .unwrap_or_else(|| (DEFAULT_WINDOW_WIDTH_LOGICAL * scale).round() as u32);
            let target_h = height
                .filter(|&v| v > 0)
                .or_else(|| ref_geom.as_ref().map(|g| g.height))
                .unwrap_or_else(|| (DEFAULT_WINDOW_HEIGHT_LOGICAL * scale).round() as u32);
            let desired = WindowGeometry {
                x: if exact_position {
                    sx
                } else {
                    sx.saturating_sub((target_w / 4) as i32)
                },
                y: if exact_position {
                    sy
                } else {
                    sy.saturating_sub(20)
                },
                width: target_w,
                height: target_h,
                maximized,
            };
            if exact_position {
                crate::compute_clamped_window_geometry(Some(&desired), &monitors, primary)
            } else if let Some(cm) = cursor_mon {
                crate::compute_clamped_window_geometry(Some(&desired), &[cm], Some(cm))
            } else {
                crate::compute_clamped_window_geometry(Some(&desired), &monitors, primary)
            }
        }
        _ => {
            let scale = primary.map(|m| m.scale_factor.max(1.0)).unwrap_or(1.0);
            let desired = if let Some(ref base) = ref_geom {
                Some(WindowGeometry {
                    x: screen_x.unwrap_or_else(|| base.x.saturating_add(CASCADE_OFFSET_PX)),
                    y: screen_y.unwrap_or_else(|| base.y.saturating_add(CASCADE_OFFSET_PX)),
                    width: width.filter(|&v| v > 0).unwrap_or(base.width),
                    height: height.filter(|&v| v > 0).unwrap_or(base.height),
                    maximized: false,
                })
            } else if width.is_some() || height.is_some() || screen_x.is_some() || screen_y.is_some()
            {
                let base_x = primary.map(|m| m.x).unwrap_or(0);
                let base_y = primary.map(|m| m.y).unwrap_or(0);
                Some(WindowGeometry {
                    x: screen_x.unwrap_or(base_x.saturating_add(CASCADE_OFFSET_PX)),
                    y: screen_y.unwrap_or(base_y.saturating_add(CASCADE_OFFSET_PX)),
                    width: width
                        .filter(|&v| v > 0)
                        .unwrap_or_else(|| (DEFAULT_WINDOW_WIDTH_LOGICAL * scale).round() as u32),
                    height: height
                        .filter(|&v| v > 0)
                        .unwrap_or_else(|| (DEFAULT_WINDOW_HEIGHT_LOGICAL * scale).round() as u32),
                    maximized: false,
                })
            } else {
                None
            };
            crate::compute_clamped_window_geometry(desired.as_ref(), &monitors, primary)
        }
    };

    let mut tracked_geom = clamped.clone();
    if let Some(ref mut g) = tracked_geom {
        g.maximized = maximized;
    }
    if let Some(geom) = clamped {
        let _ = win.set_size(PhysicalSize::new(geom.width, geom.height));
        let _ = win.set_position(PhysicalPosition::new(geom.x, geom.y));
    }
    if maximized {
        state.set_pending_window_maximize(&label);
    }
    if !initial_session_tabs.is_empty() {
        state.upsert_live_window_session(
            &label,
            initial_active_idx,
            initial_session_tabs,
            tracked_geom,
        );
    } else if let Some(g) = tracked_geom {
        state.update_live_window_geometry(&label, g);
    }

    bind_window_lifecycle(app, &win, false);

    let fallback_app = app.clone();
    let fallback_label = label.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(FALLBACK_REVEAL_DELAY_MS));
        reveal_app_window(&fallback_app, &fallback_label);
    });

    broadcast_windows_changed(app, explorer_window_count(app, None));
    Ok(label)
}

#[tauri::command]
pub fn get_window_label(window: WebviewWindow) -> String {
    window.label().to_string()
}

#[tauri::command]
pub fn take_window_bootstrap(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Option<serde_json::Value> {
    state.take_window_bootstrap(window.label())
}

#[tauri::command]
pub fn list_app_windows(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Vec<AppWindowInfo> {
    let self_label = window.label();
    let live = app.webview_windows();
    let mut entries: Vec<AppWindowInfo> = live
        .into_iter()
        .filter(|(label, _)| !is_pip_window_label(label))
        .map(|(label, win)| {
            let summary = state.get_window_summary(&label);
            let fallback_title = win
                .title()
                .unwrap_or_else(|_| DEFAULT_WINDOW_TITLE.to_string());
            let (title, tab_count, active_tab_title) = match summary {
                Some(s) => (
                    if s.title.is_empty() {
                        fallback_title
                    } else {
                        s.title
                    },
                    s.tab_count,
                    s.active_tab_title,
                ),
                None => (fallback_title, 0, String::new()),
            };
            AppWindowInfo {
                is_self: label == self_label,
                is_main: label == "main",
                label,
                title,
                tab_count,
                active_tab_title,
            }
        })
        .collect();
    entries.sort_by(|a, b| window_sort_key(&a.label).cmp(&window_sort_key(&b.label)));
    entries
}

#[tauri::command]
pub fn report_window_summary(
    window: WebviewWindow,
    state: State<'_, AppState>,
    title: String,
    tab_count: usize,
    active_tab_title: String,
) {
    let cleaned_title = sanitize_single_line_text(&title, MAX_TITLE_CHARS);
    let safe_title = if cleaned_title.is_empty() {
        DEFAULT_WINDOW_TITLE.to_string()
    } else {
        cleaned_title
    };
    let safe_active = sanitize_single_line_text(&active_tab_title, MAX_TITLE_CHARS);
    state.set_window_summary(
        window.label(),
        WindowSummary {
            title: safe_title.clone(),
            tab_count,
            active_tab_title: safe_active,
        },
    );
    let _ = window.set_title(&safe_title);
}

#[tauri::command]
pub async fn create_app_window(
    app: AppHandle,
    tabs: Option<Vec<serde_json::Value>>,
    activate_index: Option<usize>,
    screen_x: Option<i32>,
    screen_y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
    exact_position: Option<bool>,
    maximized: Option<bool>,
) -> AmeResult<String> {
    let bootstrap = match tabs {
        Some(tab_list) if !tab_list.is_empty() => {
            let max_idx = tab_list.len().saturating_sub(1);
            WindowBootstrap {
                kind: "tabs".to_string(),
                tabs: tab_list,
                activate_index: activate_index.unwrap_or(0).min(max_idx),
                cli_args: Vec::new(),
                pip_payload: None,
            }
        }
        _ => WindowBootstrap {
            kind: "blank".to_string(),
            tabs: Vec::new(),
            activate_index: 0,
            cli_args: Vec::new(),
            pip_payload: None,
        },
    };
    let exact = exact_position.unwrap_or(false);
    let max_flag = maximized.unwrap_or(false);
    // Offload window creation off the Win32 GUI/IPC thread to avoid WebView2 build deadlocks.
    tauri::async_runtime::spawn_blocking(move || {
        spawn_app_window_internal(
            &app, bootstrap, screen_x, screen_y, width, height, exact, max_flag,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Failed to join window creation task: {e}")))?
}

#[tauri::command]
pub fn transfer_tabs_to_window(
    window: WebviewWindow,
    app: AppHandle,
    target_label: String,
    tabs: Vec<serde_json::Value>,
    activate: Option<bool>,
    close_source: Option<bool>,
) -> AmeResult<bool> {
    let source_label = window.label().to_string();
    let trimmed_target = target_label.trim();
    if trimmed_target.is_empty() {
        return Err(AmeError::InvalidName(
            "Target window label cannot be empty.".to_string(),
        ));
    }
    if trimmed_target == source_label {
        return Err(AmeError::InvalidName(
            "Cannot transfer tabs to the same window.".to_string(),
        ));
    }
    if is_pip_window_label(trimmed_target) {
        return Err(AmeError::InvalidName(
            "Cannot transfer explorer tabs to a detached PiP window.".to_string(),
        ));
    }
    if tabs.is_empty() {
        return Ok(false);
    }

    let Some(target_win) = app.get_webview_window(trimmed_target) else {
        return Err(AmeError::NotFound(format!("Window '{}'", trimmed_target)));
    };

    let payload = ReceiveTabsEvent {
        target_label: trimmed_target.to_string(),
        source_label: source_label.clone(),
        tabs,
        activate: activate.unwrap_or(true),
    };
    app.emit_to(trimmed_target, EVENT_RECEIVE_TABS, payload)
        .map_err(|e| AmeError::Io(format!("Failed to deliver tabs: {}", e)))?;

    let state = app.state::<AppState>();
    if let Some(prev_hover) = state.clear_drop_hover_if_source(&source_label) {
        emit_drop_hover(&app, &prev_hover, false, Some(&source_label), None);
    }

    let _ = target_win.unminimize();
    let _ = target_win.show();
    let _ = target_win.set_focus();
    state.record_window_focus(trimmed_target);

    if close_source == Some(true) {
        state.mark_window_closing_for_transfer(&source_label);
        // Defer closing slightly so the invoke response resolves cleanly before the WebView tears down.
        let source_win = window.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(DEFERRED_CLOSE_DELAY_MS));
            if source_win.close().is_err() {
                let _ = source_win.destroy();
            }
        });
    }

    Ok(true)
}

#[tauri::command]
pub fn request_merge_all_windows(window: WebviewWindow, app: AppHandle) -> AmeResult<usize> {
    let target_label = window.label().to_string();
    let mut others: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.as_str() != target_label.as_str() && !is_pip_window_label(label))
        .cloned()
        .collect();
    others.sort_by(|a, b| window_sort_key(a).cmp(&window_sort_key(b)));

    let mut notified = 0usize;
    for other_label in others {
        let payload = MergeIntoEvent {
            target_label: target_label.clone(),
        };
        if app.emit_to(&other_label, EVENT_MERGE_INTO, payload).is_ok() {
            notified = notified.saturating_add(1);
        }
    }
    Ok(notified)
}

#[tauri::command]
pub fn probe_tab_drop_target(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    active: bool,
    tab_title: Option<String>,
    clear_all: Option<bool>,
) -> AmeResult<TabDropProbeResult> {
    let self_label = window.label();
    if clear_all == Some(true) {
        if let Some(prev) = state.clear_all_drop_hover() {
            emit_drop_hover(&app, &prev, false, Some(self_label), None);
        }
        let (cx, cy) = app
            .cursor_position()
            .map(|p| (p.x.round() as i32, p.y.round() as i32))
            .unwrap_or((0, 0));
        return Ok(TabDropProbeResult {
            cursor_x: cx,
            cursor_y: cy,
            target_label: None,
            outside_self: false,
        });
    }

    if !active {
        if let Some(prev) = state.clear_drop_hover_if_source(self_label) {
            emit_drop_hover(&app, &prev, false, Some(self_label), None);
        }
        let (cx, cy) = app
            .cursor_position()
            .map(|p| (p.x.round() as i32, p.y.round() as i32))
            .unwrap_or((0, 0));
        return Ok(TabDropProbeResult {
            cursor_x: cx,
            cursor_y: cy,
            target_label: None,
            outside_self: false,
        });
    }

    let cursor = match app.cursor_position() {
        Ok(pos) => pos,
        Err(e) => {
            if let Some(prev) = state.clear_drop_hover_if_source(self_label) {
                emit_drop_hover(&app, &prev, false, Some(self_label), None);
            }
            return Err(AmeError::Io(format!(
                "Failed to read cursor position: {}",
                e
            )));
        }
    };
    let cursor_x = cursor.x.round() as i32;
    let cursor_y = cursor.y.round() as i32;

    let candidates: Vec<WindowBoundsCandidate> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| !is_pip_window_label(label))
        .filter_map(|(label, win)| {
            let pos = win.outer_position().ok()?;
            let size = win.outer_size().ok()?;
            Some(WindowBoundsCandidate {
                label,
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                visible: win.is_visible().unwrap_or(true),
                minimized: win.is_minimized().unwrap_or(false),
            })
        })
        .collect();

    let focus_order = state.window_focus_order_snapshot();
    let (target_label, outside_self) =
        hit_test_tab_drop_target(cursor_x, cursor_y, self_label, &candidates, &focus_order);

    let prev_target = state.set_drop_hover(self_label, target_label.clone());
    if prev_target != target_label {
        if let Some(prev) = prev_target.as_deref() {
            emit_drop_hover(&app, prev, false, Some(self_label), None);
        }
        if let Some(next) = target_label.as_deref() {
            let clean_title = tab_title
                .as_deref()
                .map(|t| sanitize_single_line_text(t, MAX_TITLE_CHARS));
            emit_drop_hover(&app, next, true, Some(self_label), clean_title.as_deref());
        }
    }

    Ok(TabDropProbeResult {
        cursor_x,
        cursor_y,
        target_label,
        outside_self,
    })
}

#[tauri::command]
pub fn probe_file_drop_target(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    active: bool,
    drag_preview: Option<serde_json::Value>,
    clear_all: Option<bool>,
) -> AmeResult<FileDropProbeResult> {
    let self_label = window.label();
    if clear_all == Some(true) {
        if let Some(prev) = state.clear_all_drop_hover() {
            emit_file_drop_hover(&app, &prev, false, Some(self_label), 0.0, 0.0, None);
        }
        let (cx, cy) = app
            .cursor_position()
            .map(|p| (p.x.round() as i32, p.y.round() as i32))
            .unwrap_or((0, 0));
        return Ok(FileDropProbeResult {
            cursor_x: cx,
            cursor_y: cy,
            target_label: None,
            outside_self: false,
            client_x: None,
            client_y: None,
        });
    }

    if !active {
        if let Some(prev) = state.clear_drop_hover_if_source(self_label) {
            emit_file_drop_hover(&app, &prev, false, Some(self_label), 0.0, 0.0, None);
        }
        let (cx, cy) = app
            .cursor_position()
            .map(|p| (p.x.round() as i32, p.y.round() as i32))
            .unwrap_or((0, 0));
        return Ok(FileDropProbeResult {
            cursor_x: cx,
            cursor_y: cy,
            target_label: None,
            outside_self: false,
            client_x: None,
            client_y: None,
        });
    }

    let cursor = match app.cursor_position() {
        Ok(pos) => pos,
        Err(e) => {
            if let Some(prev) = state.clear_drop_hover_if_source(self_label) {
                emit_file_drop_hover(&app, &prev, false, Some(self_label), 0.0, 0.0, None);
            }
            return Err(AmeError::Io(format!(
                "Failed to read cursor position: {}",
                e
            )));
        }
    };
    let cursor_x = cursor.x.round() as i32;
    let cursor_y = cursor.y.round() as i32;

    let candidates = collect_explorer_window_bounds(&app);
    let focus_order = state.window_focus_order_snapshot();
    let (target_label, outside_self) =
        hit_test_tab_drop_target(cursor_x, cursor_y, self_label, &candidates, &focus_order);

    let prev_target = state.set_drop_hover(self_label, target_label.clone());
    if prev_target != target_label {
        if let Some(prev) = prev_target.as_deref() {
            emit_file_drop_hover(&app, prev, false, Some(self_label), 0.0, 0.0, None);
        }
    }

    let mut client_x = None;
    let mut client_y = None;
    if let Some(next) = target_label.as_deref() {
        if let Some(target_win) = app.get_webview_window(next) {
            let (cx, cy) = target_window_client_coords(&target_win, cursor.x, cursor.y);
            client_x = Some(cx);
            client_y = Some(cy);
            emit_file_drop_hover(&app, next, true, Some(self_label), cx, cy, drag_preview);
        }
    }

    Ok(FileDropProbeResult {
        cursor_x,
        cursor_y,
        target_label,
        outside_self,
        client_x,
        client_y,
    })
}

#[tauri::command]
pub fn dispatch_file_drop(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    drag_data: serde_json::Value,
    force_copy: bool,
    show_drop_menu: Option<bool>,
) -> AmeResult<FileDropDispatchResult> {
    let self_label = window.label();
    if let Some(prev) = state.clear_drop_hover_if_source(self_label) {
        emit_file_drop_hover(&app, &prev, false, Some(self_label), 0.0, 0.0, None);
    }

    let cursor = match app.cursor_position() {
        Ok(pos) => pos,
        Err(_) => {
            return Ok(FileDropDispatchResult {
                delivered: false,
                target_label: None,
            });
        }
    };
    let cursor_x = cursor.x.round() as i32;
    let cursor_y = cursor.y.round() as i32;

    let candidates = collect_explorer_window_bounds(&app);
    let focus_order = state.window_focus_order_snapshot();
    let (target_label, outside_self) =
        hit_test_tab_drop_target(cursor_x, cursor_y, self_label, &candidates, &focus_order);

    if !outside_self {
        return Ok(FileDropDispatchResult {
            delivered: false,
            target_label: None,
        });
    }

    let Some(next) = target_label else {
        return Ok(FileDropDispatchResult {
            delivered: false,
            target_label: None,
        });
    };

    let Some(target_win) = app.get_webview_window(&next) else {
        return Ok(FileDropDispatchResult {
            delivered: false,
            target_label: None,
        });
    };

    let (client_x, client_y) = target_window_client_coords(&target_win, cursor.x, cursor.y);
    let _ = target_win.set_focus();
    let payload = FileDropCommitEvent {
        target_label: next.clone(),
        source_label: self_label.to_string(),
        client_x,
        client_y,
        drag_data,
        force_copy,
        show_drop_menu: show_drop_menu.unwrap_or(false),
    };
    let delivered = app
        .emit_to(next.as_str(), EVENT_FILE_DROP_COMMIT, payload)
        .is_ok();

    Ok(FileDropDispatchResult {
        delivered,
        target_label: if delivered { Some(next) } else { None },
    })
}

fn json_str_field(val: &serde_json::Value, key: &str) -> String {
    val.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn resolve_owner_monitor(
    app: &AppHandle,
    state: &AppState,
    owner_label: Option<&str>,
    fallback_win: &WebviewWindow,
) -> Option<crate::MonitorRect> {
    let ref_win = owner_label
        .filter(|l| !l.trim().is_empty() && !is_pip_window_label(l))
        .and_then(|l| app.get_webview_window(l))
        .or_else(|| {
            resolve_last_focused_window(app, state).and_then(|l| app.get_webview_window(&l))
        });
    if let Some(w) = ref_win {
        if let Ok(Some(mon)) = w.current_monitor() {
            return Some(crate::monitor_to_rect(&mon));
        }
    }
    fallback_win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| fallback_win.current_monitor().ok().flatten())
        .map(|m| crate::monitor_to_rect(&m))
}

fn resolve_pip_initial_size(
    category: &str,
    caller_w: Option<u32>,
    caller_h: Option<u32>,
    saved_sizes: &BTreeMap<String, [u32; 2]>,
) -> (Option<u32>, Option<u32>) {
    if let Some([sw, sh]) = crate::config::lookup_pip_window_size(saved_sizes, category) {
        (Some(sw), Some(sh))
    } else {
        (caller_w, caller_h)
    }
}

fn resolve_pip_initial_placement(
    category: &str,
    caller_x: Option<i32>,
    caller_y: Option<i32>,
    saved_positions: &BTreeMap<String, PipPlacement>,
) -> Option<PipPlacement> {
    if let (Some(cx), Some(cy)) = (caller_x, caller_y) {
        return Some(PipPlacement {
            x: cx,
            y: cy,
            maximized: false,
        });
    }
    crate::config::lookup_pip_window_position(saved_positions, category)
}

fn select_pip_target_monitor(
    req_w: Option<u32>,
    req_h: Option<u32>,
    placement: Option<PipPlacement>,
    monitors: &[crate::MonitorRect],
    fallback: Option<crate::MonitorRect>,
) -> Option<crate::MonitorRect> {
    if let Some(pos) = placement {
        let log_w = req_w
            .filter(|&v| v > 0)
            .map(|v| v as f64)
            .unwrap_or(DEFAULT_PIP_WIDTH_LOGICAL);
        let log_h = req_h
            .filter(|&v| v > 0)
            .map(|v| v as f64)
            .unwrap_or(DEFAULT_PIP_HEIGHT_LOGICAL);
        let by_overlap = monitors
            .iter()
            .copied()
            .filter_map(|m| {
                let scale = if m.scale_factor.is_finite() && m.scale_factor >= 0.5 {
                    m.scale_factor
                } else {
                    1.0
                };
                let est_w = (log_w * scale).round().max(1.0) as u32;
                let est_h = (log_h * scale).round().max(1.0) as u32;
                let area = crate::rect_intersection_area(
                    pos.x, pos.y, est_w, est_h, m.x, m.y, m.width, m.height,
                );
                if area > 0 {
                    Some((area, m))
                } else {
                    None
                }
            })
            .max_by_key(|(area, _)| *area)
            .map(|(_, m)| m);
        return by_overlap
            .or(fallback)
            .or_else(|| monitors.first().copied());
    }
    fallback.or_else(|| monitors.first().copied())
}

fn avoid_pip_position_overlap(
    mon: crate::MonitorRect,
    start_x: i32,
    start_y: i32,
    width: u32,
    height: u32,
    occupied: &[(i32, i32)],
) -> (i32, i32) {
    let scale = if mon.scale_factor.is_finite() && mon.scale_factor >= 0.5 {
        mon.scale_factor
    } else {
        1.0
    };
    let step = (PIP_CASCADE_STEP_LOGICAL * scale).round().max(1.0) as i32;
    let chrome_h = (PIP_CHROME_HEIGHT_LOGICAL * scale).round() as u32;
    let max_x = mon
        .x
        .saturating_add(mon.width.saturating_sub(width) as i32)
        .max(mon.x);
    let max_y = mon
        .y
        .saturating_add(mon.height.saturating_sub(height.saturating_add(chrome_h)) as i32)
        .max(mon.y);

    let mut x = start_x.clamp(mon.x, max_x);
    let mut y = start_y.clamp(mon.y, max_y);
    for _ in 0..8 {
        let collides = occupied
            .iter()
            .any(|&(ox, oy)| ox.abs_diff(x) <= 4 && oy.abs_diff(y) <= 4);
        if !collides {
            break;
        }
        let next_x = x.saturating_add(step).clamp(mon.x, max_x);
        let next_y = y.saturating_add(step).clamp(mon.y, max_y);
        if next_x == x && next_y == y {
            break;
        }
        x = next_x;
        y = next_y;
    }
    (x, y)
}

fn clamp_pip_rect(
    mon: crate::MonitorRect,
    req_w: Option<u32>,
    req_h: Option<u32>,
    req_x: Option<i32>,
    req_y: Option<i32>,
    cascade_index: u64,
) -> (i32, i32, u32, u32) {
    let scale = if mon.scale_factor.is_finite() && mon.scale_factor >= 0.5 {
        mon.scale_factor
    } else {
        1.0
    };
    let min_w = ((MIN_PIP_WIDTH_LOGICAL * scale).round() as u32)
        .min(mon.width)
        .max(1);
    let min_h = ((MIN_PIP_HEIGHT_LOGICAL * scale).round() as u32)
        .min(mon.height)
        .max(1);
    let chrome_h = (PIP_CHROME_HEIGHT_LOGICAL * scale).round() as u32;
    let max_w = mon.width.max(1);
    let max_h = mon
        .height
        .saturating_sub(chrome_h)
        .max(min_h)
        .min(mon.height)
        .max(1);

    let desired_w_log = req_w
        .filter(|&v| v > 0)
        .map(|v| v as f64)
        .unwrap_or(DEFAULT_PIP_WIDTH_LOGICAL);
    let desired_h_log = req_h
        .filter(|&v| v > 0)
        .map(|v| v as f64)
        .unwrap_or(DEFAULT_PIP_HEIGHT_LOGICAL);
    let w = ((desired_w_log * scale).round() as u32).clamp(min_w, max_w);
    let h = ((desired_h_log * scale).round() as u32).clamp(min_h, max_h);

    let max_x = mon.x.saturating_add(mon.width.saturating_sub(w) as i32);
    let max_y = mon
        .y
        .saturating_add(mon.height.saturating_sub(h.saturating_add(chrome_h)) as i32);

    let (raw_x, raw_y) = match (req_x, req_y) {
        (Some(rx), Some(ry)) => (rx, ry),
        _ => {
            let slot = (cascade_index.saturating_sub(1) % 8) as f64;
            let step = (PIP_CASCADE_STEP_LOGICAL * scale).round() as i32;
            let pad_x = (48.0 * scale).round() as i32;
            let pad_y = (44.0 * scale).round() as i32;
            let cx = mon
                .x
                .saturating_add(pad_x)
                .saturating_add(step.saturating_mul(slot as i32));
            let cy = mon
                .y
                .saturating_add(pad_y)
                .saturating_add(step.saturating_mul(slot as i32));
            (req_x.unwrap_or(cx), req_y.unwrap_or(cy))
        }
    };

    let x = raw_x.clamp(mon.x, max_x.max(mon.x));
    let y = raw_y.clamp(mon.y, max_y.max(mon.y));
    (x, y, w, h)
}

fn spawn_pip_window_internal(
    app: &AppHandle,
    owner_label: String,
    payload: serde_json::Value,
    width: Option<u32>,
    height: Option<u32>,
    x: Option<i32>,
    y: Option<i32>,
    title: Option<String>,
    always_on_top: Option<bool>,
) -> AmeResult<PipWindowInfo> {
    let state = app.state::<AppState>();
    let (label, seq) = state.allocate_pip_window();

    let clean_owner = if owner_label.trim().is_empty() || is_pip_window_label(owner_label.trim()) {
        resolve_last_focused_window(app, &state).unwrap_or_else(|| "main".to_string())
    } else {
        owner_label.trim().to_string()
    };

    let dedupe_key = json_str_field(&payload, "dedupeKey");
    let category = json_str_field(&payload, "category");
    let viewer_id = json_str_field(&payload, "viewerId");
    let file_name = json_str_field(&payload, "fileName");
    let display_path = json_str_field(&payload, "displayPath");
    let raw_title = title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let from_payload = json_str_field(&payload, "title");
            if !from_payload.is_empty() {
                from_payload
            } else if !file_name.is_empty() {
                format!("{} — Advanced MIX Editor", file_name)
            } else {
                DEFAULT_WINDOW_TITLE.to_string()
            }
        });
    let safe_title = {
        let cleaned = sanitize_single_line_text(&raw_title, MAX_TITLE_CHARS);
        if cleaned.is_empty() {
            DEFAULT_WINDOW_TITLE.to_string()
        } else {
            cleaned
        }
    };
    let pin_top = always_on_top.unwrap_or(false);

    let bootstrap = WindowBootstrap {
        kind: "pip".to_string(),
        tabs: Vec::new(),
        activate_index: 0,
        cli_args: Vec::new(),
        pip_payload: Some(payload.clone()),
    };
    let bootstrap_val =
        serde_json::to_value(&bootstrap).map_err(|e| AmeError::Io(e.to_string()))?;
    state.queue_pip_bootstrap(&label, bootstrap_val);

    let record = PipWindowRecord {
        label: label.clone(),
        owner_label: clean_owner.clone(),
        dedupe_key,
        category: category.clone(),
        viewer_id,
        file_name,
        display_path,
        title: safe_title.clone(),
        always_on_top: pin_top,
        dirty: false,
        minimized: false,
        created_seq: seq,
        payload,
        force_closing: false,
    };
    state.insert_pip_window(record.clone());

    let saved_cfg = crate::config::load_config();
    let mut saved_pip_sizes = saved_cfg.pip_sizes;
    let mut saved_pip_positions = saved_cfg.pip_positions;
    if let (Some(canonical), Some((fb_size, fb_pos))) = (
        crate::config::normalize_pip_size_category(&category),
        state.get_fallback_pip_geometry(&category),
    ) {
        saved_pip_sizes.insert(canonical.to_string(), fb_size);
        saved_pip_positions.insert(canonical.to_string(), fb_pos);
    }
    let (eff_w, eff_h) = resolve_pip_initial_size(&category, width, height, &saved_pip_sizes);
    let eff_placement = resolve_pip_initial_placement(&category, x, y, &saved_pip_positions);
    let should_maximize = eff_placement.map(|p| p.maximized).unwrap_or(false);

    let init_w = eff_w
        .filter(|&v| v > 0)
        .map(|v| {
            (v.clamp(
                crate::config::PIP_SIZE_MIN_WIDTH,
                crate::config::PIP_SIZE_MAX_WIDTH,
            )) as f64
        })
        .unwrap_or(DEFAULT_PIP_WIDTH_LOGICAL);
    let init_h = eff_h
        .filter(|&v| v > 0)
        .map(|v| {
            (v.clamp(
                crate::config::PIP_SIZE_MIN_HEIGHT,
                crate::config::PIP_SIZE_MAX_HEIGHT,
            )) as f64
        })
        .unwrap_or(DEFAULT_PIP_HEIGHT_LOGICAL);

    let win = match WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(&safe_title)
        .inner_size(init_w, init_h)
        .min_inner_size(MIN_PIP_WIDTH_LOGICAL, MIN_PIP_HEIGHT_LOGICAL)
        .resizable(true)
        .fullscreen(false)
        .decorations(true)
        .always_on_top(pin_top)
        .theme(Some(Theme::Dark))
        .visible(false)
        .build()
    {
        Ok(w) => w,
        Err(e) => {
            state.remove_pip_window(&label);
            return Err(AmeError::Io(format!("Failed to create PiP window: {}", e)));
        }
    };

    let monitors: Vec<crate::MonitorRect> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(crate::monitor_to_rect)
        .collect();
    let fallback_mon = resolve_owner_monitor(app, &state, Some(&clean_owner), &win);
    let target_mon = select_pip_target_monitor(eff_w, eff_h, eff_placement, &monitors, fallback_mon);

    let req_x = eff_placement.map(|p| p.x).or(x);
    let req_y = eff_placement.map(|p| p.y).or(y);
    let mut baseline = PipLiveGeometry {
        logical_w: init_w.round() as u32,
        logical_h: init_h.round() as u32,
        x: req_x.unwrap_or(0),
        y: req_y.unwrap_or(0),
        maximized: should_maximize,
        dirty: false,
    };

    if let Some(mon) = target_mon {
        let (mut px, mut py, pw, ph) = clamp_pip_rect(mon, eff_w, eff_h, req_x, req_y, seq);
        if eff_placement.is_some() && !should_maximize {
            let occupied: Vec<(i32, i32)> = app
                .webview_windows()
                .into_iter()
                .filter(|(other, w)| {
                    other != &label
                        && is_pip_window_label(other)
                        && !w.is_minimized().unwrap_or(false)
                        && w.is_visible().unwrap_or(true)
                })
                .filter_map(|(_, w)| w.outer_position().ok().map(|p| (p.x, p.y)))
                .collect();
            (px, py) = avoid_pip_position_overlap(mon, px, py, pw, ph, &occupied);
        }
        let _ = win.set_position(PhysicalPosition::new(px, py));
        let _ = win.set_size(PhysicalSize::new(pw, ph));
        if let Ok(actual_pos) = win.outer_position() {
            if actual_pos.x.abs_diff(px) > 1 || actual_pos.y.abs_diff(py) > 1 {
                let _ = win.set_position(PhysicalPosition::new(px, py));
                let _ = win.set_size(PhysicalSize::new(pw, ph));
            }
        }
        let actual_pos = win.outer_position().unwrap_or(PhysicalPosition::new(px, py));
        let actual_size = win.inner_size().unwrap_or(PhysicalSize::new(pw, ph));
        let scale = read_window_scale(&win);
        let [base_lw, base_lh] = crate::config::clamp_pip_logical_size(
            (actual_size.width as f64 / scale).round().max(1.0) as u32,
            (actual_size.height as f64 / scale).round().max(1.0) as u32,
        );
        baseline = PipLiveGeometry {
            logical_w: base_lw,
            logical_h: base_lh,
            x: actual_pos.x,
            y: actual_pos.y,
            maximized: should_maximize,
            dirty: false,
        };
    }

    state.init_pip_live_geometry(&label, baseline);
    state.set_pending_pip_maximize(&label, should_maximize);
    bind_window_lifecycle(app, &win, false);

    let fallback_app = app.clone();
    let fallback_label = label.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(FALLBACK_REVEAL_DELAY_MS));
        reveal_app_window(&fallback_app, &fallback_label);
    });

    emit_pip_registry_changed(app, &state);
    Ok(record)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_pip_window(
    app: AppHandle,
    owner_label: String,
    payload: serde_json::Value,
    width: Option<u32>,
    height: Option<u32>,
    x: Option<i32>,
    y: Option<i32>,
    title: Option<String>,
    always_on_top: Option<bool>,
) -> AmeResult<PipWindowInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        spawn_pip_window_internal(
            &app,
            owner_label,
            payload,
            width,
            height,
            x,
            y,
            title,
            always_on_top,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Failed to join PiP window creation task: {e}")))?
}

#[tauri::command]
pub async fn list_pip_windows(app: AppHandle) -> AmeResult<Vec<PipWindowInfo>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let live_min = collect_live_pip_minimized(&app);
        let (windows, changed) = state.sync_pip_windows(&live_min);
        if changed {
            let payload = PipRegistryChangedEvent {
                count: windows.len(),
                windows: windows.clone(),
            };
            for label in app.webview_windows().keys() {
                if !is_pip_window_label(label) {
                    let _ = app.emit_to(
                        label.as_str(),
                        EVENT_PIP_REGISTRY_CHANGED,
                        payload.clone(),
                    );
                }
            }
        }
        Ok(windows)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {e}")))?
}

#[tauri::command]
pub async fn control_pip_window(
    app: AppHandle,
    label: String,
    action: String,
    value: Option<serde_json::Value>,
) -> AmeResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed_label = label.trim().to_string();
        let norm_action = action.trim().to_ascii_lowercase();

        if norm_action == "notifyaudiostarted" {
            for other in app.webview_windows().keys() {
                if other.as_str() != trimmed_label.as_str() {
                    let _ = app.emit_to(
                        other.as_str(),
                        EVENT_PIP_PAUSE_AUDIO,
                        PipPauseAudioEvent {
                            target_label: other.clone(),
                            source_label: trimmed_label.clone(),
                        },
                    );
                }
            }
            return Ok(());
        }

        if norm_action == "syncautopause" {
            let enabled = value.as_ref().and_then(|v| v.as_bool()).unwrap_or(true);
            for other in app.webview_windows().keys() {
                if other.as_str() != trimmed_label.as_str() {
                    let _ = app.emit_to(
                        other.as_str(),
                        EVENT_PIP_PREFS_SYNC,
                        serde_json::json!({ "autoPauseAudio": enabled }),
                    );
                }
            }
            return Ok(());
        }

        if !is_pip_window_label(&trimmed_label) {
            return Err(AmeError::InvalidName(format!(
                "Window '{}' is not a PiP window.",
                trimmed_label
            )));
        }

        let state = app.state::<AppState>();
        let Some(win) = app.get_webview_window(&trimmed_label) else {
            flush_pip_window_geometry(&app, &state, &trimmed_label, None);
            let removed = state.remove_pip_window(&trimmed_label).is_some();
            state.release_viewer_session_pins_for_window(&trimmed_label);
            if removed {
                emit_pip_registry_changed(&app, &state);
            }
            return Err(AmeError::NotFound(format!(
                "PiP window '{}' not found.",
                trimmed_label
            )));
        };

        match norm_action.as_str() {
            "focus" => {
                if win.is_minimized().unwrap_or(false) {
                    let _ = win.unminimize();
                }
                let _ = win.show();
                let _ = win.set_focus();
                let mut changed = false;
                state.update_pip_window(&trimmed_label, |rec| {
                    if rec.minimized {
                        rec.minimized = false;
                        changed = true;
                    }
                });
                if changed {
                    emit_pip_registry_changed(&app, &state);
                }
                Ok(())
            }
            "minimize" => {
                let _ = win.minimize();
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.minimized = true;
                });
                emit_pip_registry_changed(&app, &state);
                Ok(())
            }
            "restore" => {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.minimized = false;
                });
                emit_pip_registry_changed(&app, &state);
                Ok(())
            }
            "close" => {
                flush_pip_window_geometry(&app, &state, &trimmed_label, Some(&win));
                let win_clone = win.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(DEFERRED_CLOSE_DELAY_MS));
                    let _ = win_clone.close();
                });
                Ok(())
            }
            "forceclose" => {
                flush_pip_window_geometry(&app, &state, &trimmed_label, Some(&win));
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.dirty = false;
                    rec.force_closing = true;
                });
                let win_clone = win.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(DEFERRED_CLOSE_DELAY_MS));
                    if win_clone.close().is_err() {
                        let _ = win_clone.destroy();
                    }
                });
                Ok(())
            }
            "setalwaysontop" => {
                let next_flag = match value.as_ref().and_then(|v| v.as_bool()) {
                    Some(b) => b,
                    None => !state
                        .get_pip_window(&trimmed_label)
                        .map(|r| r.always_on_top)
                        .unwrap_or(false),
                };
                win.set_always_on_top(next_flag)
                    .map_err(|e| AmeError::Io(e.to_string()))?;
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.always_on_top = next_flag;
                });
                emit_pip_registry_changed(&app, &state);
                Ok(())
            }
            "setdirty" => {
                let dirty_flag = value.as_ref().and_then(|v| v.as_bool()).unwrap_or(false);
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.dirty = dirty_flag;
                });
                emit_pip_registry_changed(&app, &state);
                Ok(())
            }
            "settitle" => {
                let raw = value
                    .as_ref()
                    .and_then(|v| v.as_str())
                    .unwrap_or(DEFAULT_WINDOW_TITLE);
                let cleaned = sanitize_single_line_text(raw, MAX_TITLE_CHARS);
                let safe_title = if cleaned.is_empty() {
                    DEFAULT_WINDOW_TITLE.to_string()
                } else {
                    cleaned
                };
                let _ = win.set_title(&safe_title);
                state.update_pip_window(&trimmed_label, |rec| {
                    rec.title = safe_title;
                });
                emit_pip_registry_changed(&app, &state);
                Ok(())
            }
            "revealsource" | "dockback" => {
                if norm_action == "dockback" {
                    flush_pip_window_geometry(&app, &state, &trimmed_label, Some(&win));
                }
                let rec = state.get_pip_window(&trimmed_label).ok_or_else(|| {
                    AmeError::NotFound(format!("PiP window '{}' record missing.", trimmed_label))
                })?;
                let target_owner = if !rec.owner_label.is_empty()
                    && !is_pip_window_label(&rec.owner_label)
                    && app.get_webview_window(&rec.owner_label).is_some()
                {
                    rec.owner_label.clone()
                } else {
                    resolve_last_focused_window(&app, &state).ok_or_else(|| {
                        AmeError::NotFound("No open explorer window available.".to_string())
                    })?
                };
                if let Some(owner_win) = app.get_webview_window(&target_owner) {
                    let _ = owner_win.unminimize();
                    let _ = owner_win.show();
                    let _ = owner_win.set_focus();
                    state.record_window_focus(&target_owner);
                }
                let ev_name = if norm_action == "dockback" {
                    EVENT_PIP_DOCK
                } else {
                    EVENT_PIP_REVEAL
                };
                app.emit_to(
                    target_owner.as_str(),
                    ev_name,
                    PipActionPayloadEvent {
                        target_label: target_owner.clone(),
                        owner_label: target_owner.clone(),
                        label: trimmed_label,
                        payload: rec.payload,
                    },
                )
                .map_err(|e| AmeError::Io(format!("Failed to notify explorer window: {e}")))?;
                Ok(())
            }
            other => Err(AmeError::InvalidName(format!(
                "Unknown PiP control action '{}'.",
                other
            ))),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {e}")))?
}

#[tauri::command]
pub async fn arrange_pip_windows(app: AppHandle, action: String) -> AmeResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let live_min = collect_live_pip_minimized(&app);
        let (records, _) = state.sync_pip_windows(&live_min);
        let live_pips: Vec<(PipWindowRecord, WebviewWindow)> = records
            .into_iter()
            .filter_map(|rec| {
                let win = app.get_webview_window(&rec.label)?;
                Some((rec, win))
            })
            .collect();
        let count = live_pips.len();
        if count == 0 {
            return Ok(0);
        }

        let norm = action.trim().to_ascii_lowercase();
        let mon = resolve_owner_monitor(&app, &state, None, &live_pips[0].1).unwrap_or(
            crate::MonitorRect {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                scale_factor: 1.0,
            },
        );
        let scale = mon.scale_factor.max(1.0);
        let chrome_h = (PIP_CHROME_HEIGHT_LOGICAL * scale).round() as u32;

        match norm.as_str() {
            "cascade" => {
                let base_w = ((mon.width as f64 * 0.52).round() as u32)
                    .min((680.0 * scale).round() as u32)
                    .max(((MIN_PIP_WIDTH_LOGICAL * scale).round() as u32).min(mon.width));
                let base_h = ((mon.height as f64 * 0.62).round() as u32)
                    .min((540.0 * scale).round() as u32)
                    .max(((MIN_PIP_HEIGHT_LOGICAL * scale).round() as u32).min(mon.height))
                    .min(mon.height.saturating_sub(chrome_h).max(1));
                let step = (32.0 * scale).round() as i32;
                let pad_x = (36.0 * scale).round() as i32;
                let pad_y = (32.0 * scale).round() as i32;
                let max_x = mon.x.saturating_add(mon.width.saturating_sub(base_w) as i32);
                let max_y = mon
                    .y
                    .saturating_add(mon.height.saturating_sub(base_h.saturating_add(chrome_h)) as i32);

                for (idx, (rec, win)) in live_pips.iter().enumerate() {
                    let slot = (idx % 8) as i32;
                    let x = mon
                        .x
                        .saturating_add(pad_x)
                        .saturating_add(step.saturating_mul(slot))
                        .clamp(mon.x, max_x.max(mon.x));
                    let y = mon
                        .y
                        .saturating_add(pad_y)
                        .saturating_add(step.saturating_mul(slot))
                        .clamp(mon.y, max_y.max(mon.y));
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_size(PhysicalSize::new(base_w, base_h));
                    let _ = win.set_position(PhysicalPosition::new(x, y));
                    let _ = win.set_focus();
                    state.update_pip_window(&rec.label, |r| r.minimized = false);
                }
                emit_pip_registry_changed(&app, &state);
                Ok(count)
            }
            "tile" => {
                let cols = (count as f64).sqrt().ceil().max(1.0) as u32;
                let rows = ((count as u32) + cols - 1) / cols;
                let gap = (8.0 * scale).round() as u32;
                let total_gap_x = gap.saturating_mul(cols + 1);
                let total_gap_y = gap.saturating_mul(rows + 1);
                let cell_w = mon.width.saturating_sub(total_gap_x).max(cols) / cols;
                let cell_outer_h = mon.height.saturating_sub(total_gap_y).max(rows) / rows;
                let cell_inner_h = cell_outer_h.saturating_sub(chrome_h).max(160);

                for (idx, (rec, win)) in live_pips.iter().enumerate() {
                    let col = (idx as u32) % cols;
                    let row = (idx as u32) / cols;
                    let x = mon
                        .x
                        .saturating_add(gap.saturating_add(col.saturating_mul(cell_w + gap)) as i32);
                    let y = mon.y.saturating_add(
                        gap.saturating_add(row.saturating_mul(cell_outer_h + gap)) as i32,
                    );
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_size(PhysicalSize::new(cell_w.max(200), cell_inner_h));
                    let _ = win.set_position(PhysicalPosition::new(x, y));
                    state.update_pip_window(&rec.label, |r| r.minimized = false);
                }
                emit_pip_registry_changed(&app, &state);
                Ok(count)
            }
            "minimizeall" => {
                for (rec, win) in &live_pips {
                    let _ = win.minimize();
                    state.update_pip_window(&rec.label, |r| r.minimized = true);
                }
                emit_pip_registry_changed(&app, &state);
                Ok(count)
            }
            "restoreall" => {
                for (rec, win) in &live_pips {
                    let _ = win.unminimize();
                    let _ = win.show();
                    state.update_pip_window(&rec.label, |r| r.minimized = false);
                }
                emit_pip_registry_changed(&app, &state);
                Ok(count)
            }
            "closeall" => {
                let wins: Vec<WebviewWindow> = live_pips.into_iter().map(|(_, w)| w).collect();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(DEFERRED_CLOSE_DELAY_MS));
                    for win in wins {
                        let _ = win.close();
                    }
                });
                Ok(count)
            }
            other => Err(AmeError::InvalidName(format!(
                "Unknown PiP arrangement action '{}'.",
                other
            ))),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {e}")))?
}

fn resolve_tasks_owner_window(app: &AppHandle) -> Option<String> {
    let live = app.webview_windows();
    if live.contains_key("main") {
        return Some("main".to_string());
    }
    let mut labels: Vec<String> = live
        .keys()
        .filter(|k| !is_pip_window_label(k))
        .cloned()
        .collect();
    labels.sort_by(|a, b| window_sort_key(a).cmp(&window_sort_key(b)));
    labels.into_iter().next()
}

#[tauri::command]
pub fn broadcast_tasks_snapshot(app: AppHandle, snapshot: serde_json::Value) {
    let _ = app.emit(EVENT_TASKS_SNAPSHOT, snapshot);
}

#[tauri::command]
pub fn dispatch_tasks_action(app: AppHandle, action: serde_json::Value) {
    if let Some(target) = resolve_tasks_owner_window(&app) {
        let _ = app.emit_to(target.as_str(), EVENT_TASKS_ACTION, action);
    } else {
        let _ = app.emit(EVENT_TASKS_ACTION, action);
    }
}

#[tauri::command]
pub fn request_tasks_snapshot(app: AppHandle) {
    let payload = serde_json::json!({});
    if let Some(target) = resolve_tasks_owner_window(&app) {
        let _ = app.emit_to(target.as_str(), EVENT_TASKS_REQUEST_SNAPSHOT, payload);
    } else {
        let _ = app.emit(EVENT_TASKS_REQUEST_SNAPSHOT, payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hit_test_prefers_mru_focused_overlapping_window() {
        let candidates = vec![
            WindowBoundsCandidate {
                label: "main".to_string(),
                x: 0,
                y: 0,
                width: 800,
                height: 600,
                visible: true,
                minimized: false,
            },
            WindowBoundsCandidate {
                label: "win-2".to_string(),
                x: 200,
                y: 100,
                width: 800,
                height: 600,
                visible: true,
                minimized: false,
            },
            WindowBoundsCandidate {
                label: "win-3".to_string(),
                x: 200,
                y: 100,
                width: 800,
                height: 600,
                visible: true,
                minimized: false,
            },
            WindowBoundsCandidate {
                label: "win-4".to_string(),
                x: 200,
                y: 100,
                width: 800,
                height: 600,
                visible: true,
                minimized: true,
            },
        ];

        // Point (300, 200) lies inside foreground source window `main`, which occludes
        // background windows behind it so intra-window tear-off never drops into hidden windows.
        let focus_order = vec![
            "win-4".to_string(),
            "main".to_string(),
            "win-3".to_string(),
            "win-2".to_string(),
        ];
        let (occluded_target, occluded_outside) =
            hit_test_tab_drop_target(300, 200, "main", &candidates, &focus_order);
        assert!(occluded_target.is_none());
        assert!(!occluded_outside);

        // Point (900, 200) lies outside `main` where win-2, win-3, and minimized win-4 overlap:
        // win-4 is ignored (minimized), and win-3 beats win-2 by MRU order.
        let (target, outside_self) =
            hit_test_tab_drop_target(900, 200, "main", &candidates, &focus_order);
        assert_eq!(target.as_deref(), Some("win-3"));
        assert!(outside_self);

        // Switching MRU focus to win-2 flips the overlap winner cleanly.
        let focus_order_flipped = vec![
            "main".to_string(),
            "win-2".to_string(),
            "win-3".to_string(),
        ];
        let (target2, outside2) =
            hit_test_tab_drop_target(900, 200, "main", &candidates, &focus_order_flipped);
        assert_eq!(target2.as_deref(), Some("win-2"));
        assert!(outside2);

        // Empty desktop area yields no target and outside_self == true.
        let (target3, outside3) =
            hit_test_tab_drop_target(1500, 900, "main", &candidates, &focus_order_flipped);
        assert!(target3.is_none());
        assert!(outside3);

        // Detached PiP windows (`pip-*`) are always excluded from explorer tab drop targets.
        let mut with_pip = candidates.clone();
        with_pip.push(WindowBoundsCandidate {
            label: "pip-1".to_string(),
            x: 1400,
            y: 800,
            width: 400,
            height: 300,
            visible: true,
            minimized: false,
        });
        let (pip_target, pip_outside) =
            hit_test_tab_drop_target(1500, 900, "main", &with_pip, &["pip-1".to_string()]);
        assert!(pip_target.is_none());
        assert!(pip_outside);
    }

    #[test]
    fn test_clamp_pip_rect_keeps_window_inside_work_area() {
        let mon = crate::MonitorRect {
            x: 1920,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.25,
        };
        let (x, y, w, h) = clamp_pip_rect(mon, Some(560), Some(460), Some(9999), Some(-500), 1);
        assert!(x >= mon.x && x + w as i32 <= mon.x + mon.width as i32);
        assert!(y >= mon.y && y + h as i32 <= mon.y + mon.height as i32);
        assert!(w >= 400 && h >= 300);

        let (cx1, cy1, _, _) = clamp_pip_rect(mon, None, None, None, None, 1);
        let (cx2, cy2, _, _) = clamp_pip_rect(mon, None, None, None, None, 2);
        assert!(cx2 > cx1 && cy2 > cy1);
    }

    #[test]
    fn test_saved_pip_size_clamps_to_smaller_monitor_work_area() {
        let saved = BTreeMap::from([("Audio".to_string(), [2560, 1440])]);
        let (eff_w, eff_h) = resolve_pip_initial_size("audio", Some(460), Some(350), &saved);
        assert_eq!((eff_w, eff_h), (Some(2560), Some(1440)));

        let (fb_w, fb_h) = resolve_pip_initial_size("shp", Some(520), Some(500), &saved);
        assert_eq!((fb_w, fb_h), (Some(520), Some(500)));

        // Laptop 1366x728 work area at 100% DPI clamps 2560x1440 safely inside bounds.
        let laptop = crate::MonitorRect {
            x: 0,
            y: 0,
            width: 1366,
            height: 728,
            scale_factor: 1.0,
        };
        let (lx, ly, lw, lh) = clamp_pip_rect(laptop, eff_w, eff_h, None, None, 1);
        assert!(lw <= laptop.width && lw >= MIN_PIP_WIDTH_LOGICAL as u32);
        assert!(lh <= laptop.height && lh >= MIN_PIP_HEIGHT_LOGICAL as u32);
        assert!(lx >= laptop.x && lx + lw as i32 <= laptop.x + laptop.width as i32);
        assert!(ly >= laptop.y && ly + lh as i32 <= laptop.y + laptop.height as i32);

        // High-DPI 1920x1040 work area at 150% scale keeps logical minimums and physical caps.
        let hidpi = crate::MonitorRect {
            x: 1366,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.5,
        };
        let (hx, hy, hw, hh) = clamp_pip_rect(hidpi, eff_w, eff_h, None, None, 2);
        assert!(hw <= hidpi.width && hw >= (MIN_PIP_WIDTH_LOGICAL * 1.5).round() as u32);
        assert!(hh <= hidpi.height && hh >= (MIN_PIP_HEIGHT_LOGICAL * 1.5).round() as u32);
        assert!(hx >= hidpi.x && hx + hw as i32 <= hidpi.x + hidpi.width as i32);
        assert!(hy >= hidpi.y && hy + hh as i32 <= hidpi.y + hidpi.height as i32);
    }

    #[test]
    fn test_pip_placement_monitor_selection_and_overlap_avoidance() {
        let left_mon = crate::MonitorRect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
            scale_factor: 1.0,
        };
        let primary_mon = crate::MonitorRect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1400,
            scale_factor: 1.25,
        };
        let monitors = [left_mon, primary_mon];

        let saved = BTreeMap::from([(
            "Tmp".to_string(),
            PipPlacement {
                x: -7,
                y: 80,
                maximized: true,
            },
        )]);
        let restored = resolve_pip_initial_placement("tmp", None, None, &saved);
        assert_eq!(restored, Some(PipPlacement { x: -7, y: 80, maximized: true }));

        // Explicit caller coordinates override persisted placement and open unmaximized.
        let explicit = resolve_pip_initial_placement("tmp", Some(300), Some(200), &saved);
        assert_eq!(explicit, Some(PipPlacement { x: 300, y: 200, maximized: false }));

        // A small invisible frame overhang at x=-7 keeps the window on the primary monitor.
        let picked_primary =
            select_pip_target_monitor(Some(900), Some(700), restored, &monitors, Some(left_mon));
        assert_eq!(picked_primary.map(|m| m.x), Some(0));

        // Saved coordinates on a negative secondary monitor restore onto that display.
        let on_left = Some(PipPlacement {
            x: -1400,
            y: 120,
            maximized: false,
        });
        let picked_left =
            select_pip_target_monitor(Some(900), Some(700), on_left, &monitors, Some(primary_mon));
        assert_eq!(picked_left.map(|m| m.x), Some(-1920));

        // Coordinates from a disconnected monitor fall back to the owner monitor.
        let picked_fallback =
            select_pip_target_monitor(Some(900), Some(700), on_left, &[primary_mon], Some(primary_mon));
        assert_eq!(picked_fallback.map(|m| m.x), Some(0));

        // Exact coordinates stay put when free, and cascade slightly when another PiP matches them.
        assert_eq!(
            avoid_pip_position_overlap(primary_mon, 400, 220, 900, 700, &[]),
            (400, 220)
        );
        let (sx, sy) = avoid_pip_position_overlap(primary_mon, 400, 220, 900, 700, &[(400, 220)]);
        assert!(sx > 400 && sy > 220);
        assert!(sx + 900 <= primary_mon.width as i32);
        assert!(sy + 700 <= primary_mon.height as i32);
    }

    #[test]
    fn compute_client_coords_scales_and_handles_negative_monitors() {
        let (cx1, cy1) = compute_client_coords_from_physical(1100.0, 420.0, 1000, 300, 1.0);
        assert!((cx1 - 100.0).abs() < 1e-6);
        assert!((cy1 - 120.0).abs() < 1e-6);

        // 150% DPI scaling on a secondary monitor with negative X coordinates
        let (cx2, cy2) = compute_client_coords_from_physical(-1050.0, 450.0, -1500, 150, 1.5);
        assert!((cx2 - 300.0).abs() < 1e-6);
        assert!((cy2 - 200.0).abs() < 1e-6);

        // Invalid/zero scale factor falls back safely to 1.0
        let (cx3, cy3) = compute_client_coords_from_physical(520.0, 280.0, 500, 200, 0.0);
        assert!((cx3 - 20.0).abs() < 1e-6);
        assert!((cy3 - 80.0).abs() < 1e-6);
    }
}
