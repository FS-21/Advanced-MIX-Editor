use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{self, detect_disk_is_mix, list_windows_drives, TransferItem};
use crate::mix::bag::list_bag;
use crate::mix::reader::list_mix;
#[cfg(target_os = "windows")]
use crate::mix::reader::read_mix_entry_slice_info;
use crate::mix::writer::available_disk_space;
#[cfg(target_os = "windows")]
use crate::mix::ConflictPolicy;
use crate::mix::{BagMeta, ListEntry, Location, MixMeta};
use crate::state::{
    canonical_clean_path, location_root_key, normalize_root_key, strip_verbatim_prefix, AppState,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialPathsResponse {
    pub default_dir: String,
    pub exe_dir: Option<String>,
    pub drives: Vec<String>,
    pub cli_args: Vec<String>,
    pub file_associations_supported: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListLocationResponse {
    pub location: Location,
    pub parent_location: Option<Location>,
    pub generation: u64,
    pub disk_free_bytes: Option<u64>,
    pub mix_meta: Option<MixMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bag_meta: Option<BagMeta>,
    pub entries: Vec<ListEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectPathResponse {
    pub exists: bool,
    pub is_dir: bool,
    pub is_mix: bool,
    pub canonical_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFolderResponse {
    pub created_path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameDiskResponse {
    pub new_path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteDiskResponse {
    pub deleted: usize,
}

fn resolve_default_dir(drives: &[String]) -> String {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = env::var("USERPROFILE") {
            let p = PathBuf::from(profile);
            if p.is_dir() {
                return strip_verbatim_prefix(&p).to_string_lossy().to_string();
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = env::var("HOME") {
            let p = PathBuf::from(home);
            if p.is_dir() {
                return p.to_string_lossy().to_string();
            }
        }
    }

    if let Ok(cwd) = env::current_dir() {
        if cwd.is_dir() {
            return strip_verbatim_prefix(&cwd).to_string_lossy().to_string();
        }
    }

    drives
        .first()
        .cloned()
        .unwrap_or_else(|| ".".to_string())
}

fn resolve_exe_dir() -> Option<String> {
    let mut candidate: Option<PathBuf> = None;

    #[cfg(target_os = "linux")]
    {
        if let Ok(appimage) = env::var("APPIMAGE") {
            let p = PathBuf::from(appimage);
            if let Some(parent) = p.parent() {
                candidate = Some(parent.to_path_buf());
            }
        }
    }

    if candidate.is_none() {
        if let Ok(exe) = env::current_exe() {
            #[cfg(target_os = "macos")]
            {
                if let Some(macos_dir) = exe.parent() {
                    if macos_dir.file_name().and_then(|n| n.to_str()) == Some("MacOS") {
                        if let Some(contents_dir) = macos_dir.parent() {
                            if contents_dir.file_name().and_then(|n| n.to_str()) == Some("Contents")
                            {
                                if let Some(bundle_dir) = contents_dir.parent() {
                                    if bundle_dir
                                        .extension()
                                        .and_then(|e| e.to_str())
                                        .map(|e| e.eq_ignore_ascii_case("app"))
                                        .unwrap_or(false)
                                    {
                                        if let Some(bundle_parent) = bundle_dir.parent() {
                                            candidate = Some(bundle_parent.to_path_buf());
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if candidate.is_none() {
                candidate = exe.parent().map(|p| p.to_path_buf());
            }
        }
    }

    let dir = candidate?;
    if dir.is_dir() && fs::read_dir(&dir).is_ok() {
        Some(strip_verbatim_prefix(&dir).to_string_lossy().to_string())
    } else {
        None
    }
}

#[tauri::command]
pub fn get_initial_paths() -> InitialPathsResponse {
    let drives = list_windows_drives();
    let default_dir = resolve_default_dir(&drives);
    let exe_dir = resolve_exe_dir();
    let cli_args = crate::commands::updater::filter_internal_cli_args(env::args().skip(1));
    InitialPathsResponse {
        default_dir,
        exe_dir,
        drives,
        cli_args,
        file_associations_supported: cfg!(any(target_os = "windows", target_os = "linux")),
    }
}

fn canonicalize_location(loc: Location) -> Location {
    match loc {
        Location::Dir { path } => Location::Dir {
            path: canonical_clean_path(Path::new(&path))
                .to_string_lossy()
                .to_string(),
        },
        Location::Mix {
            root_path,
            nested_chain,
        } => Location::Mix {
            root_path: canonical_clean_path(Path::new(&root_path))
                .to_string_lossy()
                .to_string(),
            nested_chain,
        },
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => Location::Bag {
            parent: Box::new(canonicalize_location(*parent)),
            bag_name,
            idx_name,
        },
    }
}

fn location_disk_free(loc: &Location) -> Option<u64> {
    match loc {
        Location::Dir { path } => available_disk_space(Path::new(path)),
        Location::Mix { root_path, .. } => {
            Path::new(root_path).parent().and_then(available_disk_space)
        }
        Location::Bag { parent, .. } => location_disk_free(parent),
    }
}

#[tauri::command]
pub async fn list_location(
    app: AppHandle,
    location: Location,
    verify_checksum: Option<bool>,
) -> AmeResult<ListLocationResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        match location {
            Location::Dir { path } => {
                let (clean_loc, parent_location, entries, disk_free_bytes) =
                    fs_ops::list_directory(Path::new(&path))?;
                let root_key = location_root_key(&clean_loc);
                let generation = state.get_generation(&root_key);
                Ok(ListLocationResponse {
                    location: clean_loc,
                    parent_location,
                    generation,
                    disk_free_bytes,
                    mix_meta: None,
                    bag_meta: None,
                    entries,
                })
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                let raw_root = Path::new(&root_path);
                if !raw_root.exists() {
                    return Err(AmeError::NotFound(root_path));
                }
                let clean_root = canonical_clean_path(raw_root);
                let clean_root_str = clean_root.to_string_lossy().to_string();
                let (mut mix_meta, entries) =
                    list_mix(&clean_root, &nested_chain, verify_checksum.unwrap_or(false))?;
                mix_meta.root_path = clean_root_str.clone();

                let parent_location = if nested_chain.is_empty() {
                    clean_root.parent().map(|p| Location::Dir {
                        path: strip_verbatim_prefix(p).to_string_lossy().to_string(),
                    })
                } else {
                    Some(Location::Mix {
                        root_path: clean_root_str.clone(),
                        nested_chain: nested_chain[..nested_chain.len() - 1].to_vec(),
                    })
                };

                let disk_free_bytes = clean_root.parent().and_then(available_disk_space);
                let clean_loc = Location::Mix {
                    root_path: clean_root_str,
                    nested_chain,
                };
                let root_key = location_root_key(&clean_loc);
                let generation = state.get_generation(&root_key);

                Ok(ListLocationResponse {
                    location: clean_loc,
                    parent_location,
                    generation,
                    disk_free_bytes,
                    mix_meta: Some(mix_meta),
                    bag_meta: None,
                    entries,
                })
            }
            Location::Bag {
                parent,
                bag_name,
                idx_name,
            } => {
                let clean_parent = canonicalize_location(*parent);
                let (bag_meta, entries) = list_bag(&clean_parent, &bag_name, &idx_name)?;
                let clean_loc = Location::Bag {
                    parent: Box::new(clean_parent.clone()),
                    bag_name: bag_meta.bag_name.clone(),
                    idx_name: bag_meta.idx_name.clone(),
                };
                let root_key = location_root_key(&clean_loc);
                let generation = state.get_generation(&root_key);
                let disk_free_bytes = location_disk_free(&clean_parent);

                Ok(ListLocationResponse {
                    location: clean_loc,
                    parent_location: Some(clean_parent),
                    generation,
                    disk_free_bytes,
                    mix_meta: None,
                    bag_meta: Some(bag_meta),
                    entries,
                })
            }
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn watch_location(
    state: State<'_, AppState>,
    pane_id: String,
    location: Location,
) -> AmeResult<()> {
    state.watch_location(&pane_id, &location)
}

#[tauri::command]
pub fn unwatch_location(state: State<'_, AppState>, pane_id: String) -> AmeResult<()> {
    state.unwatch_location(&pane_id);
    Ok(())
}

#[tauri::command]
pub fn inspect_path(path: String) -> AmeResult<InspectPathResponse> {
    let p = Path::new(&path);
    let exists = p.exists();
    if !exists {
        return Ok(InspectPathResponse {
            exists: false,
            is_dir: false,
            is_mix: false,
            canonical_path: strip_verbatim_prefix(p).to_string_lossy().to_string(),
        });
    }

    let clean = canonical_clean_path(p);
    let meta = fs::metadata(&clean).ok();
    let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let is_mix = !is_dir && detect_disk_is_mix(&clean, size);

    Ok(InspectPathResponse {
        exists: true,
        is_dir,
        is_mix,
        canonical_path: clean.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub fn create_folder(
    state: State<'_, AppState>,
    dir_path: String,
    name: String,
    source_pane_id: Option<String>,
) -> AmeResult<CreateFolderResponse> {
    let dir = Path::new(&dir_path);
    let dir_key = normalize_root_key(&canonical_clean_path(dir).to_string_lossy());
    state.stamp_internal_write(&dir_key);

    let (created_path, valid_name) = fs_ops::create_folder(dir, &name)?;
    state.bump_and_notify(&dir_key, source_pane_id.as_deref(), "folderCreated");

    Ok(CreateFolderResponse {
        created_path: created_path.to_string_lossy().to_string(),
        name: valid_name,
    })
}

#[tauri::command]
pub fn rename_disk_item(
    state: State<'_, AppState>,
    path: String,
    new_name: String,
    source_pane_id: Option<String>,
) -> AmeResult<RenameDiskResponse> {
    let old_clean = canonical_clean_path(Path::new(&path));
    let old_key = normalize_root_key(&old_clean.to_string_lossy());
    let parent_key = old_clean
        .parent()
        .map(|p| normalize_root_key(&p.to_string_lossy()))
        .unwrap_or_default();

    state.stamp_internal_write(&old_key);
    if !parent_key.is_empty() {
        state.stamp_internal_write(&parent_key);
    }

    let (new_path, valid_name) = fs_ops::rename_disk_item(&old_clean, &new_name)?;
    let new_key = normalize_root_key(&new_path.to_string_lossy());

    state.bump_and_notify(&old_key, source_pane_id.as_deref(), "diskItemRenamed");
    if new_key != old_key {
        state.bump_and_notify(&new_key, source_pane_id.as_deref(), "diskItemRenamed");
    }
    if !parent_key.is_empty() {
        state.bump_and_notify(&parent_key, source_pane_id.as_deref(), "diskItemRenamed");
    }

    Ok(RenameDiskResponse {
        new_path: new_path.to_string_lossy().to_string(),
        name: valid_name,
    })
}

#[tauri::command]
pub async fn delete_disk_items(
    app: AppHandle,
    paths: Vec<String>,
    source_pane_id: Option<String>,
) -> AmeResult<DeleteDiskResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();

        let mut notify_keys: BTreeSet<String> = BTreeSet::new();
        for raw in &paths {
            let clean = canonical_clean_path(Path::new(raw));
            let k = normalize_root_key(&clean.to_string_lossy());
            if !k.is_empty() {
                state.stamp_internal_write(&k);
                notify_keys.insert(k);
            }
            if let Some(parent) = clean.parent() {
                let pk = normalize_root_key(&parent.to_string_lossy());
                if !pk.is_empty() {
                    state.stamp_internal_write(&pk);
                    notify_keys.insert(pk);
                }
            }
        }

        let deleted = fs_ops::delete_disk_items(&paths)?;
        if deleted > 0 {
            for key in notify_keys {
                state.bump_and_notify(&key, source_pane_id.as_deref(), "diskItemsDeleted");
            }
        }

        Ok(DeleteDiskResponse { deleted })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn pick_folder(default_dir: Option<String>) -> AmeResult<Option<String>> {
    let mut dialog = rfd::FileDialog::new().set_title("Select Folder");
    if let Some(ref d) = default_dir {
        let p = Path::new(d);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    Ok(dialog
        .pick_folder()
        .map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string()))
}

#[tauri::command]
pub fn pick_mix_files(
    default_dir: Option<String>,
    multiple: Option<bool>,
) -> AmeResult<Vec<String>> {
    let mut dialog = rfd::FileDialog::new()
        .set_title("Open MIX Archive(s)")
        .add_filter("C&C MIX Archives (*.mix, *.mmx, *.yro)", &["mix", "mmx", "yro"])
        .add_filter("All Files", &["*"]);

    if let Some(ref d) = default_dir {
        let p = Path::new(d);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }

    if multiple.unwrap_or(false) {
        Ok(dialog
            .pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string())
            .collect())
    } else {
        Ok(dialog
            .pick_file()
            .map(|p| vec![strip_verbatim_prefix(&p).to_string_lossy().to_string()])
            .unwrap_or_default())
    }
}

#[tauri::command]
pub fn pick_save_mix(
    default_dir: Option<String>,
    default_name: Option<String>,
) -> AmeResult<Option<String>> {
    let mut dialog = rfd::FileDialog::new()
        .set_title("Save MIX Archive")
        .add_filter("C&C MIX Archive (*.mix)", &["mix"])
        .add_filter("Expansion MIX (*.mmx)", &["mmx"])
        .add_filter("Yuri's Revenge MIX (*.yro)", &["yro"])
        .add_filter("All Files", &["*"]);

    if let Some(ref d) = default_dir {
        let p = Path::new(d);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }
    if let Some(ref name) = default_name {
        if !name.trim().is_empty() {
            dialog = dialog.set_file_name(name);
        }
    }

    Ok(dialog
        .save_file()
        .map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string()))
}

#[tauri::command]
pub fn open_in_os_explorer(path: String) -> AmeResult<()> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(AmeError::NotFound(path));
    }
    let clean = canonical_clean_path(p);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let clean_str = clean.to_string_lossy().to_string();
        if clean.is_file() {
            let escaped = clean_str.replace('"', "");
            Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", escaped))
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()?;
        } else {
            Command::new("explorer")
                .arg(&clean_str)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()?;
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let target = if clean.is_dir() {
            clean.as_path()
        } else {
            clean.parent().unwrap_or(clean.as_path())
        };
        Command::new("xdg-open").arg(target).spawn()?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        if clean.is_file() {
            Command::new("open").arg("-R").arg(&clean).spawn()?;
        } else {
            Command::new("open").arg(&clean).spawn()?;
        }
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        Ok(())
    }
}

fn validate_http_url(raw: &str) -> AmeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(AmeError::InvalidPath("Invalid URL length".to_string()));
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return Err(AmeError::InvalidPath(
            "Only http:// and https:// URLs are allowed".to_string(),
        ));
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Err(AmeError::InvalidPath("URL is missing a host".to_string()));
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '<' | '>' | '|' | '\\')
    }) {
        return Err(AmeError::InvalidPath(
            "URL contains disallowed characters".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn open_url(url: String) -> AmeResult<()> {
    let clean_url = validate_http_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        Command::new("cmd")
            .raw_arg("/C")
            .raw_arg("start")
            .raw_arg("\"\"")
            .raw_arg(format!("\"{}\"", clean_url))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        Command::new("open").arg(&clean_url).spawn()?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        Command::new("xdg-open").arg(&clean_url).spawn()?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = clean_url;
        Ok(())
    }
}

/// Reveals the main window at most once, applying any deferred maximize cleanly.
pub fn reveal_main_window(app: &AppHandle) {
    crate::commands::windows::reveal_app_window(app, "main");
}

#[tauri::command]
pub fn show_main_window(window: WebviewWindow, app: AppHandle) {
    crate::commands::windows::reveal_app_window(&app, window.label());
}

pub(crate) fn save_tracked_window_geometry(state: &AppState) {
    let geom = state
        .window_geometry
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(win) = geom {
        state.stamp_config_write();
        let _ = crate::config::update_window_geometry(win);
    }
}

#[tauri::command]
pub fn force_exit_app(state: State<'_, AppState>) {
    state.cleanup_all_video_staging_dirs();
    state.cleanup_os_clipboard_staging_dir();
    save_tracked_window_geometry(&state);
    std::process::exit(0);
}

#[tauri::command]
pub fn cancel_all_background_jobs(app: AppHandle) -> usize {
    let state = app.state::<AppState>();
    state.cancel_all_background_jobs()
}

#[tauri::command]
pub fn set_active_tasks_flag(app: AppHandle, active_count: usize) {
    let state = app.state::<AppState>();
    state
        .frontend_active_tasks_count
        .store(active_count, Ordering::SeqCst);
}

#[tauri::command]
pub async fn confirm_abort_and_exit_app(app: AppHandle) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.app_closing_confirmed.store(true, Ordering::SeqCst);
        state.cancel_all_background_jobs();
        let deadline = Instant::now() + Duration::from_millis(400);
        while state.active_background_job_count() > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        state.cleanup_all_video_staging_dirs();
        state.cleanup_os_clipboard_staging_dir();
        save_tracked_window_geometry(&state);
        std::process::exit(0);
    })
    .await;
}

#[cfg(target_os = "windows")]
const MAX_OS_CLIPBOARD_ARCHIVE_ITEMS: usize = 5_000;
#[cfg(target_os = "windows")]
const MAX_OS_CLIPBOARD_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_OS_CLIPBOARD_READ_PATHS: usize = 10_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsFileClipboardWriteResponse {
    pub synced: bool,
    pub seq: u32,
    pub count: usize,
    pub is_cut: bool,
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsFileClipboardReadResponse {
    pub has_files: bool,
    pub paths: Vec<String>,
    pub is_cut: bool,
    pub seq: u32,
    pub all_bag_compatible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsFileClipboardProbeResponse {
    pub has_files: bool,
    pub count: usize,
    pub is_cut: bool,
    pub seq: u32,
    pub all_bag_compatible: bool,
}

/// Returns true when a file extension is an audio container accepted by `.bag` audio banks.
pub(crate) fn is_bag_compatible_audio_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "wav" | "aud" | "voc" | "mp3" | "ogg" | "flac"
    )
}

fn paths_appear_bag_compatible(paths: &[String], check_disk_dirs: bool) -> bool {
    if paths.is_empty() {
        return false;
    }
    for raw in paths {
        let p = Path::new(raw);
        if check_disk_dirs && p.is_dir() {
            continue;
        }
        match p.extension().and_then(|e| e.to_str()) {
            Some(ext) => {
                if is_bag_compatible_audio_ext(ext) {
                    continue;
                }
                if !check_disk_dirs && ext.chars().all(|c| c.is_ascii_digit()) {
                    // Could be a folder name with a numeric version suffix (e.g. "SFX v1.0")
                    continue;
                }
                return false;
            }
            None => {
                // Folder without extension or extensionless file (validated deeply during transfer)
                continue;
            }
        }
    }
    true
}

#[allow(dead_code)]
fn strip_win32_verbatim_str(s: &str) -> std::borrow::Cow<'_, str> {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        std::borrow::Cow::Owned(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        std::borrow::Cow::Borrowed(rest)
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

/// Builds a Win32 `DROPFILES` UTF-16LE buffer (`CF_HDROP`) for one or more file paths
/// separated by NUL and terminated by a double wide NUL (`\0\0`).
#[allow(dead_code)]
fn build_dropfiles_wide_multi(paths: &[PathBuf]) -> Vec<u8> {
    let mut wide_lists: Vec<Vec<u16>> = Vec::with_capacity(paths.len());
    let mut total_units = 0usize;

    for path in paths {
        let clean = strip_verbatim_prefix(path);
        #[cfg(target_os = "windows")]
        let units: Vec<u16> = {
            use std::os::windows::ffi::OsStrExt;
            clean
                .as_os_str()
                .encode_wide()
                .filter(|&u| u != 0)
                .collect()
        };
        #[cfg(not(target_os = "windows"))]
        let units: Vec<u16> = {
            let raw = clean.to_string_lossy();
            let normalized = strip_win32_verbatim_str(raw.as_ref());
            normalized.encode_utf16().filter(|&u| u != 0).collect()
        };

        if !units.is_empty() {
            total_units = total_units.saturating_add(units.len() + 1);
            wide_lists.push(units);
        }
    }

    let mut out = Vec::with_capacity(20 + (total_units + 1) * 2);
    // DROPFILES header: pFiles = 20, pt = (0, 0), fNC = 0, fWide = 1.
    out.extend_from_slice(&20u32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());

    for units in wide_lists {
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
        out.extend_from_slice(&0u16.to_le_bytes());
    }
    // Double-NUL list terminator.
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

/// Parses all file paths from a raw Win32 `DROPFILES` (`CF_HDROP`) memory block.
#[allow(dead_code)]
fn parse_all_dropfile_paths(raw: &[u8]) -> Vec<PathBuf> {
    if raw.len() < 20 {
        return Vec::new();
    }
    let p_files = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    if p_files < 20 || p_files >= raw.len() {
        return Vec::new();
    }
    let f_wide = u32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]) != 0;
    let payload = &raw[p_files..];
    let mut out = Vec::new();

    if f_wide {
        let mut cur: Vec<u16> = Vec::new();
        for pair in payload.chunks_exact(2) {
            let u = u16::from_le_bytes([pair[0], pair[1]]);
            if u == 0 {
                if cur.is_empty() {
                    break;
                }
                #[cfg(target_os = "windows")]
                {
                    use std::ffi::OsString;
                    use std::os::windows::ffi::OsStringExt;
                    out.push(PathBuf::from(OsString::from_wide(&cur)));
                }
                #[cfg(not(target_os = "windows"))]
                {
                    if let Ok(s) = String::from_utf16(&cur) {
                        out.push(PathBuf::from(s));
                    }
                }
                cur.clear();
                if out.len() >= MAX_OS_CLIPBOARD_READ_PATHS {
                    break;
                }
            } else {
                cur.push(u);
            }
        }
    } else {
        let mut start = 0usize;
        while start < payload.len() {
            let end = payload[start..]
                .iter()
                .position(|&b| b == 0)
                .map(|rel| start + rel)
                .unwrap_or(payload.len());
            if end == start {
                break;
            }
            let slice = &payload[start..end];
            let text = match std::str::from_utf8(slice) {
                Ok(s) => s.to_string(),
                Err(_) => slice.iter().map(|&b| b as char).collect(),
            };
            out.push(PathBuf::from(text));
            if out.len() >= MAX_OS_CLIPBOARD_READ_PATHS || end >= payload.len() {
                break;
            }
            start = end + 1;
        }
    }

    out
}

#[cfg(target_os = "windows")]
mod win_file_clipboard {
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::ptr;
    use std::sync::OnceLock;
    use std::thread;
    use std::time::Duration;

    use crate::state::{normalize_root_key, strip_verbatim_prefix};

    use super::{build_dropfiles_wide_multi, parse_all_dropfile_paths};

    const CF_HDROP: u32 = 15;
    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const OPEN_RETRIES: usize = 5;
    const OPEN_RETRY_DELAY_MS: u64 = 10;
    const MAX_HDROP_BLOCK_BYTES: usize = 32 * 1024 * 1024;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hWndNewOwner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(uFormat: u32, hMem: *mut c_void) -> *mut c_void;
        fn GetClipboardData(uFormat: u32) -> *mut c_void;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardSequenceNumber() -> u32;
        fn RegisterClipboardFormatW(lpszFormat: *const u16) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> *mut c_void;
        fn GlobalLock(hMem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(hMem: *mut c_void) -> i32;
        fn GlobalFree(hMem: *mut c_void) -> *mut c_void;
        fn GlobalSize(hMem: *mut c_void) -> usize;
    }

    struct ClipboardGuard;

    impl ClipboardGuard {
        fn open() -> Option<Self> {
            for attempt in 0..OPEN_RETRIES {
                // SAFETY: Calling Win32 OpenClipboard with null owner locks clipboard until Drop.
                let ok = unsafe { OpenClipboard(ptr::null_mut()) };
                if ok != 0 {
                    return Some(Self);
                }
                if attempt + 1 < OPEN_RETRIES {
                    thread::sleep(Duration::from_millis(OPEN_RETRY_DELAY_MS));
                }
            }
            None
        }
    }

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: ClipboardGuard is constructed only after OpenClipboard succeeded.
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn preferred_drop_effect_format() -> u32 {
        static FMT: OnceLock<u32> = OnceLock::new();
        *FMT.get_or_init(|| {
            let wide: Vec<u16> = "Preferred DropEffect\0".encode_utf16().collect();
            // SAFETY: `wide` is a valid NUL-terminated UTF-16 string.
            unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
        })
    }

    fn alloc_global_copy(bytes: &[u8]) -> Option<*mut c_void> {
        if bytes.is_empty() {
            return None;
        }
        // SAFETY: GlobalAlloc returns null on allocation failure or a valid moveable HGLOBAL.
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) };
        if hmem.is_null() {
            return None;
        }
        // SAFETY: `hmem` is a freshly allocated moveable HGLOBAL of exact size `bytes.len()`.
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return None;
        }
        // SAFETY: Non-overlapping copy of `bytes.len()` bytes into newly locked memory.
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), locked as *mut u8, bytes.len());
            let _ = GlobalUnlock(hmem);
        }
        Some(hmem)
    }

    fn set_format_bytes(format: u32, bytes: &[u8]) -> bool {
        if format == 0 {
            return false;
        }
        let Some(hmem) = alloc_global_copy(bytes) else {
            return false;
        };
        // SAFETY: Clipboard is open via ClipboardGuard; OS takes ownership of `hmem` on success.
        let res = unsafe { SetClipboardData(format, hmem) };
        if res.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            false
        } else {
            true
        }
    }

    fn read_global_bytes(hmem: *mut c_void, max_bytes: usize) -> Option<Vec<u8>> {
        if hmem.is_null() {
            return None;
        }
        // SAFETY: `hmem` belongs to the open clipboard and is never freed by the caller.
        let size = unsafe { GlobalSize(hmem) };
        if size == 0 || size > max_bytes {
            return None;
        }
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            return None;
        }
        // SAFETY: `locked` covers `size` readable bytes until GlobalUnlock.
        let out = unsafe {
            let slice = std::slice::from_raw_parts(locked as *const u8, size);
            let copied = slice.to_vec();
            let _ = GlobalUnlock(hmem);
            copied
        };
        Some(out)
    }

    pub fn current_seq() -> u32 {
        // SAFETY: Stateless Win32 query returning the global clipboard sequence counter.
        unsafe { GetClipboardSequenceNumber() }
    }

    pub fn write_files(paths: &[PathBuf], is_cut: bool) -> (bool, u32) {
        if paths.is_empty() {
            return (false, current_seq());
        }
        let drop_bytes = build_dropfiles_wide_multi(paths);
        let Some(_guard) = ClipboardGuard::open() else {
            return (false, current_seq());
        };
        // SAFETY: Clipboard is open via `_guard`.
        if unsafe { EmptyClipboard() } == 0 {
            return (false, current_seq());
        }
        let ok_drop = set_format_bytes(CF_HDROP, &drop_bytes);
        if ok_drop {
            let effect: u32 = if is_cut {
                DROPEFFECT_MOVE
            } else {
                DROPEFFECT_COPY
            };
            let _ = set_format_bytes(preferred_drop_effect_format(), &effect.to_le_bytes());
        }
        drop(_guard);
        (ok_drop, current_seq())
    }

    pub fn read_files(filter_existing: bool) -> (Vec<String>, bool, u32) {
        let seq = current_seq();
        // SAFETY: Stateless Win32 clipboard format availability probe.
        if unsafe { IsClipboardFormatAvailable(CF_HDROP) } == 0 {
            return (Vec::new(), false, seq);
        }
        let Some(_guard) = ClipboardGuard::open() else {
            return (Vec::new(), false, seq);
        };
        let seq_after = current_seq();
        // SAFETY: Clipboard is open via `_guard`.
        let hdrop = unsafe { GetClipboardData(CF_HDROP) };
        let Some(raw) = read_global_bytes(hdrop, MAX_HDROP_BLOCK_BYTES) else {
            return (Vec::new(), false, seq_after);
        };
        let mut is_cut = false;
        let eff_fmt = preferred_drop_effect_format();
        if eff_fmt != 0 && unsafe { IsClipboardFormatAvailable(eff_fmt) } != 0 {
            let heff = unsafe { GetClipboardData(eff_fmt) };
            if let Some(eff_bytes) = read_global_bytes(heff, 64) {
                if eff_bytes.len() >= 4 {
                    let eff = u32::from_le_bytes([
                        eff_bytes[0],
                        eff_bytes[1],
                        eff_bytes[2],
                        eff_bytes[3],
                    ]);
                    is_cut = (eff & DROPEFFECT_MOVE) != 0 && (eff & DROPEFFECT_COPY) == 0;
                }
            }
        }
        drop(_guard);

        let parsed = parse_all_dropfile_paths(&raw);
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(parsed.len());
        for p in parsed {
            let clean = strip_verbatim_prefix(&p);
            if filter_existing && !clean.exists() {
                continue;
            }
            let s = clean.to_string_lossy().to_string();
            let k = normalize_root_key(&s);
            if !k.is_empty() && seen.insert(k) {
                out.push(s);
            }
        }
        (out, is_cut, seq_after)
    }

    pub fn clear_if_seq(expected_seq: Option<u32>) -> bool {
        if let Some(exp) = expected_seq {
            if current_seq() != exp {
                return false;
            }
        }
        let Some(_guard) = ClipboardGuard::open() else {
            return false;
        };
        if let Some(exp) = expected_seq {
            if current_seq() != exp {
                return false;
            }
        }
        // SAFETY: Clipboard is open via `_guard`.
        unsafe { EmptyClipboard() != 0 }
    }
}

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
mod win_file_clipboard {
    use std::path::PathBuf;

    pub fn current_seq() -> u32 {
        0
    }

    pub fn write_files(_paths: &[PathBuf], _is_cut: bool) -> (bool, u32) {
        (false, 0)
    }

    pub fn read_files(_filter_existing: bool) -> (Vec<String>, bool, u32) {
        (Vec::new(), false, 0)
    }

    pub fn clear_if_seq(_expected_seq: Option<u32>) -> bool {
        false
    }
}

#[tauri::command]
pub async fn write_os_file_clipboard(
    app: AppHandle,
    items: Vec<TransferItem>,
    is_cut: bool,
) -> AmeResult<OsFileClipboardWriteResponse> {
    if is_cut
        && items.iter().any(|item| {
            matches!(
                item,
                TransferItem::MixEntry { .. } | TransferItem::BagEntry { .. }
            )
        })
    {
        // Archive cuts stay internal to AME: Windows Explorer does not notify AME after pasting CF_HDROP.
        return Ok(OsFileClipboardWriteResponse {
            synced: false,
            seq: win_file_clipboard::current_seq(),
            count: 0,
            is_cut: false,
            skipped_reason: Some("archiveCutInternalOnly".to_string()),
        });
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, items);
        return Ok(OsFileClipboardWriteResponse {
            synced: false,
            seq: 0,
            count: 0,
            is_cut,
            skipped_reason: Some("unsupportedOs".to_string()),
        });
    }

    #[cfg(target_os = "windows")]
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let my_gen = state
            .os_clipboard_write_gen
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);

        let mut disk_paths: Vec<PathBuf> = Vec::new();
        let mut archive_items: Vec<TransferItem> = Vec::new();
        for item in items {
            match item {
                TransferItem::Disk { path, .. } => {
                    let clean = strip_verbatim_prefix(&canonical_clean_path(Path::new(&path)));
                    if clean.exists() {
                        disk_paths.push(clean);
                    }
                }
                other => archive_items.push(other),
            }
        }

        let mut staged_dir: Option<PathBuf> = None;
        if !archive_items.is_empty() {
            if archive_items.len() > MAX_OS_CLIPBOARD_ARCHIVE_ITEMS {
                return Ok(OsFileClipboardWriteResponse {
                    synced: false,
                    seq: win_file_clipboard::current_seq(),
                    count: 0,
                    is_cut: false,
                    skipped_reason: Some("tooLarge".to_string()),
                });
            }

            let mut est_bytes: u64 = 0;
            for item in &archive_items {
                if let TransferItem::MixEntry {
                    root_path,
                    nested_chain,
                    entry_id,
                    ..
                } = item
                {
                    let clean_root = canonical_clean_path(Path::new(root_path));
                    if let Ok((_, size)) =
                        read_mix_entry_slice_info(&clean_root, nested_chain, *entry_id)
                    {
                        est_bytes = est_bytes.saturating_add(size);
                        if est_bytes > MAX_OS_CLIPBOARD_ARCHIVE_BYTES {
                            return Ok(OsFileClipboardWriteResponse {
                                synced: false,
                                seq: win_file_clipboard::current_seq(),
                                count: 0,
                                is_cut: false,
                                skipped_reason: Some("tooLarge".to_string()),
                            });
                        }
                    }
                }
            }

            let stage_path = env::temp_dir().join(format!(
                "ame-clip-{}-{}",
                std::process::id(),
                my_gen
            ));
            fs::create_dir_all(&stage_path)?;
            let transfer_res = fs_ops::transfer_to_disk(
                &archive_items,
                &stage_path,
                false,
                ConflictPolicy::KeepBoth,
                None,
            );
            match transfer_res {
                Ok(res) => {
                    for name in res.created_names {
                        let p = strip_verbatim_prefix(&stage_path.join(name));
                        if p.exists() {
                            disk_paths.push(p);
                        }
                    }
                    staged_dir = Some(stage_path);
                }
                Err(err) => {
                    let _ = fs::remove_dir_all(&stage_path);
                    return Err(err);
                }
            }
        }

        // Abort cleanly if a newer Copy/Cut superseded this background staging pass.
        if state.os_clipboard_write_gen.load(Ordering::SeqCst) != my_gen {
            if let Some(dir) = staged_dir {
                let _ = fs::remove_dir_all(&dir);
            }
            return Ok(OsFileClipboardWriteResponse {
                synced: false,
                seq: win_file_clipboard::current_seq(),
                count: 0,
                is_cut,
                skipped_reason: Some("superseded".to_string()),
            });
        }

        if disk_paths.is_empty() {
            if let Some(dir) = staged_dir {
                let _ = fs::remove_dir_all(&dir);
            }
            return Ok(OsFileClipboardWriteResponse {
                synced: false,
                seq: win_file_clipboard::current_seq(),
                count: 0,
                is_cut,
                skipped_reason: Some("empty".to_string()),
            });
        }

        let (synced, seq) = win_file_clipboard::write_files(&disk_paths, is_cut);
        if synced {
            state.replace_os_clipboard_staging_dir(staged_dir);
        } else if let Some(dir) = staged_dir {
            let _ = fs::remove_dir_all(&dir);
        }

        Ok(OsFileClipboardWriteResponse {
            synced,
            seq,
            count: if synced { disk_paths.len() } else { 0 },
            is_cut: synced && is_cut,
            skipped_reason: None,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn read_os_file_clipboard() -> AmeResult<OsFileClipboardReadResponse> {
    let (paths, is_cut, seq) = win_file_clipboard::read_files(true);
    let all_bag_compatible = paths_appear_bag_compatible(&paths, true);
    Ok(OsFileClipboardReadResponse {
        has_files: !paths.is_empty(),
        paths,
        is_cut,
        seq,
        all_bag_compatible,
    })
}

#[tauri::command]
pub fn probe_os_file_clipboard() -> AmeResult<OsFileClipboardProbeResponse> {
    let (paths, is_cut, seq) = win_file_clipboard::read_files(false);
    let all_bag_compatible = paths_appear_bag_compatible(&paths, false);
    Ok(OsFileClipboardProbeResponse {
        has_files: !paths.is_empty(),
        count: paths.len(),
        is_cut,
        seq,
        all_bag_compatible,
    })
}

#[tauri::command]
pub fn clear_os_file_clipboard_if_seq(expected_seq: Option<u32>) -> AmeResult<bool> {
    Ok(win_file_clipboard::clear_if_seq(expected_seq))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_http_url_allows_valid_and_rejects_unsafe() {
        assert_eq!(
            validate_http_url("https://github.com/FS-21/Advanced-MIX-Editor/releases").unwrap(),
            "https://github.com/FS-21/Advanced-MIX-Editor/releases"
        );
        assert_eq!(
            validate_http_url("  http://example.com/a?x=1&y=2  ").unwrap(),
            "http://example.com/a?x=1&y=2"
        );
        assert!(validate_http_url("").is_err());
        assert!(validate_http_url("javascript:alert(1)").is_err());
        assert!(validate_http_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_http_url("https://").is_err());
        assert!(validate_http_url("https://github.com/foo\"bar").is_err());
        assert!(validate_http_url("https://github.com/foo bar").is_err());
        assert!(validate_http_url("https://github.com/foo|calc").is_err());
    }

    #[test]
    fn test_dropfiles_wide_multi_roundtrip_and_ansi_parse() {
        let inputs = vec![
            PathBuf::from(r"\\?\C:\Games\RA2\ra2md.mix"),
            PathBuf::from(r"C:\Temp\Audio\ceva208.wav"),
            PathBuf::from(r"C:\Mods\Café\unit.shp"),
        ];
        let buf = build_dropfiles_wide_multi(&inputs);
        assert!(buf.len() >= 24);
        assert_eq!(&buf[0..4], &20u32.to_le_bytes());
        assert_eq!(&buf[16..20], &1u32.to_le_bytes());
        assert_eq!(&buf[buf.len() - 4..], &[0, 0, 0, 0]);

        let parsed = parse_all_dropfile_paths(&buf);
        assert_eq!(
            parsed,
            vec![
                PathBuf::from(r"C:\Games\RA2\ra2md.mix"),
                PathBuf::from(r"C:\Temp\Audio\ceva208.wav"),
                PathBuf::from(r"C:\Mods\Café\unit.shp"),
            ]
        );

        // ANSI DROPFILES (fWide = 0) with two files and double-NUL terminator
        let mut ansi = Vec::new();
        ansi.extend_from_slice(&20u32.to_le_bytes());
        ansi.extend_from_slice(&0i32.to_le_bytes());
        ansi.extend_from_slice(&0i32.to_le_bytes());
        ansi.extend_from_slice(&0u32.to_le_bytes());
        ansi.extend_from_slice(&0u32.to_le_bytes());
        ansi.extend_from_slice(b"C:\\a.mix\0C:\\b.shp\0\0");
        assert_eq!(
            parse_all_dropfile_paths(&ansi),
            vec![PathBuf::from(r"C:\a.mix"), PathBuf::from(r"C:\b.shp")]
        );

        // Corrupt / truncated buffers safely return empty
        assert!(parse_all_dropfile_paths(&[]).is_empty());
        assert!(parse_all_dropfile_paths(&[0u8; 19]).is_empty());
        assert_eq!(
            strip_win32_verbatim_str(r"\\?\C:\Games\RA2\ra2md.mix"),
            r"C:\Games\RA2\ra2md.mix"
        );
        assert_eq!(
            strip_win32_verbatim_str(r"\\?\UNC\server\share\a.mix"),
            r"\\server\share\a.mix"
        );
    }
}
