use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{self, detect_disk_is_mix, list_windows_drives};
use crate::mix::bag::list_bag;
use crate::mix::reader::list_mix;
use crate::mix::writer::available_disk_space;
use crate::mix::{BagMeta, ListEntry, Location, MixMeta};
use crate::state::{
    canonical_clean_path, location_root_key, normalize_root_key, strip_verbatim_prefix, AppState,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialPathsResponse {
    pub default_dir: String,
    pub drives: Vec<String>,
    pub cli_args: Vec<String>,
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

#[tauri::command]
pub fn get_initial_paths() -> InitialPathsResponse {
    let drives = list_windows_drives();
    let default_dir = resolve_default_dir(&drives);
    let cli_args = env::args().skip(1).collect();
    InitialPathsResponse {
        default_dir,
        drives,
        cli_args,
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

fn save_tracked_window_geometry(state: &AppState) {
    let geom = state
        .window_geometry
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(win) = geom {
        let mut cfg = crate::config::load_config();
        cfg.window = Some(win);
        let _ = crate::config::save_config(cfg);
    }
}

#[tauri::command]
pub fn force_exit_app(state: State<'_, AppState>) {
    state.cleanup_all_video_staging_dirs();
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
        save_tracked_window_geometry(&state);
        std::process::exit(0);
    })
    .await;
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
}
