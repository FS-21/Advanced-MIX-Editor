use std::env;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::config::{load_config, save_config_guarded, AppConfig};
use crate::error::AmeResult;
use crate::state::{is_pip_window_label, strip_verbatim_prefix, AppState};

#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::fs;
#[cfg(target_os = "windows")]
use crate::error::AmeError;
#[cfg(target_os = "windows")]
use crate::state::{canonical_clean_path, normalize_root_key};

#[allow(dead_code)]
const MIX_ASSOC_EXTS: &[&str] = &["mix", "mmx", "yro"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedGameInstall {
    pub name: String,
    pub path: String,
    pub game: String,
    pub source: String,
}

#[tauri::command]
pub fn register_file_associations() -> AmeResult<bool> {
    let current_exe = env::current_exe()?;
    let exe_path = strip_verbatim_prefix(&current_exe)
        .to_string_lossy()
        .to_string();
    let _ = &exe_path;

    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let classes = hkcu
            .open_subkey_with_flags("Software\\Classes", KEY_ALL_ACCESS)
            .map_err(|e| AmeError::Io(format!("Failed to open HKCU\\Software\\Classes: {}", e)))?;

        for ext in MIX_ASSOC_EXTS {
            let prog_id = format!("AdvancedMIXEditor.{}", ext);

            let (ext_key, _) = classes
                .create_subkey(format!(".{}", ext))
                .map_err(|e| AmeError::Io(format!("Failed to create .{} subkey: {}", ext, e)))?;
            ext_key
                .set_value("", &prog_id)
                .map_err(|e| AmeError::Io(format!("Failed to set .{} ProgID: {}", ext, e)))?;

            let (prog_key, _) = classes
                .create_subkey(&prog_id)
                .map_err(|e| AmeError::Io(format!("Failed to create {}: {}", prog_id, e)))?;
            let desc = format!("Command & Conquer {} Archive", ext.to_uppercase());
            let _ = prog_key.set_value("", &desc);

            if let Ok((icon_key, _)) = prog_key.create_subkey("DefaultIcon") {
                let _ = icon_key.set_value("", &format!("\"{}\",0", exe_path));
            }

            let (cmd_key, _) = prog_key
                .create_subkey("shell\\open\\command")
                .map_err(|e| AmeError::Io(format!("Failed to create open command key: {}", e)))?;
            cmd_key
                .set_value("", &format!("\"{}\" \"%1\"", exe_path))
                .map_err(|e| AmeError::Io(format!("Failed to set open command: {}", e)))?;
        }

        return Ok(true);
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::Command;

        let home = env::var("HOME").unwrap_or_else(|_| ".".into());
        let apps_dir = format!("{}/.local/share/applications", home);
        let _ = fs::create_dir_all(&apps_dir);

        let desktop_content = format!(
            "[Desktop Entry]\n\
            Name=Advanced MIX Editor\n\
            Comment=Advanced MIX Archive Editor for Command & Conquer\n\
            Exec=\"{}\" %U\n\
            Terminal=false\n\
            Type=Application\n\
            Icon=advanced-mix-editor\n\
            Categories=Utility;Archiving;\n\
            MimeType=application/x-wwn-mix;application/x-wwn-mmx;application/x-wwn-yro;\n",
            exe_path
        );

        let desktop_file = format!("{}/advanced-mix-editor.desktop", apps_dir);
        fs::write(&desktop_file, desktop_content)?;

        for ext in MIX_ASSOC_EXTS {
            let mime = format!("application/x-wwn-{}", ext);
            let _ = Command::new("xdg-mime")
                .args(["default", "advanced-mix-editor.desktop", &mime])
                .status();
        }
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn unregister_file_associations() -> AmeResult<bool> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(classes) = hkcu.open_subkey_with_flags("Software\\Classes", KEY_ALL_ACCESS) {
            for ext in MIX_ASSOC_EXTS {
                let prog_id = format!("AdvancedMIXEditor.{}", ext);
                let dot_ext = format!(".{}", ext);
                if let Ok(ext_key) = classes.open_subkey(&dot_ext) {
                    if let Ok(current_val) = ext_key.get_value::<String, _>("") {
                        if current_val.starts_with("AdvancedMIXEditor.") {
                            let _ = classes.delete_subkey_all(&dot_ext);
                        }
                    }
                }
                let _ = classes.delete_subkey_all(&prog_id);
            }
        }
        return Ok(true);
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(home) = env::var("HOME") {
            let desktop_file =
                format!("{}/.local/share/applications/advanced-mix-editor.desktop", home);
            let _ = fs::remove_file(desktop_file);
        }
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn check_file_associations() -> AmeResult<bool> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(classes) = hkcu.open_subkey_with_flags("Software\\Classes", KEY_READ) else {
            return Ok(false);
        };

        for ext in MIX_ASSOC_EXTS {
            let Ok(ext_key) = classes.open_subkey(format!(".{}", ext)) else {
                return Ok(false);
            };
            let Ok(val) = ext_key.get_value::<String, _>("") else {
                return Ok(false);
            };
            if !val.starts_with("AdvancedMIXEditor.") {
                return Ok(false);
            }
        }
        return Ok(true);
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(home) = env::var("HOME") {
            let desktop_file =
                format!("{}/.local/share/applications/advanced-mix-editor.desktop", home);
            return Ok(Path::new(&desktop_file).exists());
        }
        return Ok(false);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Ok(false)
    }
}

const EVENT_CONFIG_CHANGED: &str = "ame:config-changed";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigChangedEvent {
    source_label: String,
    revision: u64,
    config: AppConfig,
}

#[tauri::command]
pub fn load_app_config(state: State<'_, AppState>) -> AmeResult<AppConfig> {
    let mut cfg = load_config();
    cfg.revision = state.config_revision.load(Ordering::SeqCst).max(1);
    Ok(cfg)
}

#[tauri::command]
pub fn save_app_config(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    mut config: AppConfig,
) -> AmeResult<AppConfig> {
    let source_label = window.label().to_string();
    if is_pip_window_label(&source_label) {
        return load_app_config(state);
    }

    let live_geom = if !window.is_minimized().unwrap_or(false) {
        let is_max = window.is_maximized().unwrap_or(false);
        if is_max {
            state
                .get_live_window_geometry(&source_label)
                .map(|mut g| {
                    g.maximized = true;
                    g
                })
                .or_else(|| {
                    let pos = window.outer_position().ok()?;
                    let sz = window.inner_size().ok()?;
                    (sz.width > 0 && sz.height > 0).then_some(crate::config::WindowGeometry {
                        x: pos.x,
                        y: pos.y,
                        width: sz.width,
                        height: sz.height,
                        maximized: true,
                    })
                })
        } else {
            match (window.outer_position(), window.inner_size()) {
                (Ok(pos), Ok(sz)) if sz.width > 0 && sz.height > 0 => {
                    Some(crate::config::WindowGeometry {
                        x: pos.x,
                        y: pos.y,
                        width: sz.width,
                        height: sz.height,
                        maximized: false,
                    })
                }
                _ => state.get_live_window_geometry(&source_label),
            }
        }
    } else {
        state.get_live_window_geometry(&source_label)
    };

    if !config.session.tabs.is_empty() {
        state.upsert_live_window_session(
            &source_label,
            config.session.active_tab_index,
            config.session.tabs.clone(),
            live_geom.clone(),
        );
    } else if let Some(ref g) = live_geom {
        state.update_live_window_geometry(&source_label, g.clone());
    }

    let live_labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|lbl| !is_pip_window_label(lbl))
        .cloned()
        .collect();
    let (composed_primary_geom, composed_session) =
        state.compose_multi_window_session(&live_labels, false);

    let preserve_session =
        composed_session.tabs.is_empty() && composed_session.extra_windows.is_empty();
    if !preserve_session {
        config.session = composed_session;
    }

    if let Some(pg) = composed_primary_geom {
        config.window = Some(pg.clone());
        let mut guard = state
            .window_geometry
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(pg);
    } else if config.window.is_none() {
        config.window = state
            .window_geometry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
    } else if source_label == "main" || live_labels.len() <= 1 {
        let mut guard = state
            .window_geometry
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = config.window.clone();
    }

    state.stamp_config_write();
    let (saved, wrote_to_disk) =
        save_config_guarded(config, &state.config_revision, preserve_session)?;

    if wrote_to_disk {
        let payload = ConfigChangedEvent {
            source_label: source_label.clone(),
            revision: saved.revision,
            config: saved.clone(),
        };
        for target_label in app.webview_windows().keys() {
            if target_label.as_str() != source_label.as_str() && !is_pip_window_label(target_label) {
                let _ = app.emit_to(target_label.as_str(), EVENT_CONFIG_CHANGED, payload.clone());
            }
        }
    }

    Ok(saved)
}

#[allow(dead_code)]
fn parse_steam_libraryfolders_vdf(vdf_content: &str) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let bytes = vdf_content.as_bytes();
    let needle = b"\"path\"";
    let mut i = 0usize;

    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            i += needle.len();
            // Find opening quote of value
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            i += 1; // skip opening quote
            let start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= bytes.len() {
                break;
            }
            let raw = &vdf_content[start..i];
            let unescaped = raw.replace("\\\\", "\\");
            if !unescaped.trim().is_empty() {
                roots.push(PathBuf::from(unescaped.trim()));
            }
            i = i.saturating_add(1);
        } else {
            i += 1;
        }
    }

    roots
}

#[allow(dead_code)]
fn resolve_registry_dir(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = PathBuf::from(trimmed);
    if p.is_dir() {
        return Some(p);
    }
    // Only walk up to parent() when the registry value points to a file path
    // (such as "...\RA2.exe" or "...\SUN.EXE"), never when a folder simply does not exist.
    let looks_like_file = p.is_file()
        || p.extension()
            .and_then(|e| e.to_str())
            .map(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "exe" | "dll" | "dat" | "ico" | "bat" | "cmd" | "mix"
                )
            })
            .unwrap_or(false);
    if looks_like_file {
        if let Some(parent) = p.parent() {
            if parent.is_dir() {
                return Some(parent.to_path_buf());
            }
        }
    }
    None
}

#[allow(dead_code)]
fn resolve_ts_game_dir(dir: PathBuf) -> PathBuf {
    if !dir.join("tibsun.mix").exists() && !dir.join("SUN.EXE").exists() {
        let sun_sub = dir.join("SUN");
        if sun_sub.is_dir()
            && (sun_sub.join("tibsun.mix").exists() || sun_sub.join("SUN.EXE").exists())
        {
            return sun_sub;
        }
    }
    dir
}

#[allow(dead_code)]
fn classify_ra2_yr(dir: &Path, origin_tag: &str) -> (&'static str, String) {
    let has_yr = dir.join("ra2md.mix").exists()
        || dir.join("gamemd.exe").exists()
        || dir.join("RA2MD.EXE").exists();
    let has_ra2 = dir.join("ra2.mix").exists()
        || dir.join("game.exe").exists()
        || dir.join("RA2.exe").exists();
    if has_yr && has_ra2 {
        ("yr", format!("Red Alert 2 & Yuri's Revenge ({origin_tag})"))
    } else if has_yr {
        ("yr", format!("Yuri's Revenge ({origin_tag})"))
    } else {
        ("ra2", format!("Red Alert 2 ({origin_tag})"))
    }
}

/// Optional, on-demand detection of locally installed C&C games via Windows Registry
/// (Steam, Westwood Retail, EA App / Origin / Ultimate Collection, and The First Decade).
/// Never runs automatically on boot; returns only existing directories (empty Vec on non-Windows).
#[tauri::command]
pub fn detect_installed_games() -> AmeResult<Vec<DetectedGameInstall>> {
    #[cfg(target_os = "windows")]
    {
        use std::collections::HashSet;
        use winreg::enums::*;
        use winreg::RegKey;

        let mut results: Vec<DetectedGameInstall> = Vec::new();
        let mut seen_keys: HashSet<String> = HashSet::new();

        let mut record = |name: &str, dir: PathBuf, game: &str| {
            let final_dir = if game == "ts" {
                resolve_ts_game_dir(dir)
            } else {
                dir
            };
            if !final_dir.is_dir() {
                return;
            }
            let clean = canonical_clean_path(&final_dir);
            let clean_str = clean.to_string_lossy().to_string();
            let key = normalize_root_key(&clean_str);
            if !key.is_empty() && seen_keys.insert(key) {
                results.push(DetectedGameInstall {
                    name: name.to_string(),
                    path: clean_str,
                    game: game.to_string(),
                    source: "detected".to_string(),
                });
            }
        };

        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let reg_views: [u32; 2] = [KEY_READ | KEY_WOW64_32KEY, KEY_READ | KEY_WOW64_64KEY];

        let query_first_str = |key: &RegKey, value_names: &[&str]| -> Option<String> {
            for name in value_names {
                if let Ok(val) = key.get_value::<String, _>(name) {
                    if !val.trim().is_empty() {
                        return Some(val);
                    }
                }
            }
            None
        };

        // Steam libraries (HKCU\Software\Valve\Steam\SteamPath + HKLM fallback + libraryfolders.vdf)
        // Checked first so Steam installs that also write Westwood Retail keys keep their "(Steam)" label.
        let mut steam_roots: Vec<PathBuf> = Vec::new();
        let mut seen_steam_roots: HashSet<String> = HashSet::new();
        let mut add_steam_root = |raw: &str| {
            if let Some(root) = resolve_registry_dir(raw) {
                let k = normalize_root_key(&root.to_string_lossy());
                if !k.is_empty() && seen_steam_roots.insert(k) {
                    steam_roots.push(root);
                }
            }
        };

        if let Ok(steam_key) = hkcu.open_subkey_with_flags("Software\\Valve\\Steam", KEY_READ) {
            if let Some(val) = query_first_str(&steam_key, &["SteamPath", "InstallPath"]) {
                add_steam_root(&val);
            }
        }
        for flags in reg_views {
            if let Ok(steam_key) = hklm.open_subkey_with_flags("SOFTWARE\\Valve\\Steam", flags) {
                if let Some(val) = query_first_str(&steam_key, &["InstallPath", "SteamPath"]) {
                    add_steam_root(&val);
                }
            }
        }

        let mut lib_roots: Vec<PathBuf> = Vec::new();
        let mut seen_libs: HashSet<String> = HashSet::new();
        for steam_root in &steam_roots {
            let root_key = normalize_root_key(&steam_root.to_string_lossy());
            if !root_key.is_empty() && seen_libs.insert(root_key) {
                lib_roots.push(steam_root.clone());
            }
            let vdf_path = steam_root.join("steamapps").join("libraryfolders.vdf");
            if let Ok(vdf_text) = fs::read_to_string(&vdf_path) {
                for extra in parse_steam_libraryfolders_vdf(&vdf_text) {
                    let k = normalize_root_key(&extra.to_string_lossy());
                    if !k.is_empty() && seen_libs.insert(k) {
                        lib_roots.push(extra);
                    }
                }
            }
        }

        let steam_apps: &[(&str, &str, &str)] = &[
            ("Command & Conquer Red Alert II", "ra2", "Red Alert 2 (Steam)"),
            ("Command & Conquer Tiberian Sun", "ts", "Tiberian Sun (Steam)"),
            ("Command & Conquer Red Alert", "ra1", "Red Alert 1 (Steam)"),
            ("Command & Conquer", "td", "Tiberian Dawn (Steam)"),
        ];

        for (folder_name, game, label) in steam_apps {
            for lib in &lib_roots {
                let candidate = lib.join("steamapps").join("common").join(folder_name);
                if candidate.is_dir() {
                    if *game == "ra2" {
                        let (g, resolved_label) = classify_ra2_yr(&candidate, "Steam");
                        record(&resolved_label, candidate, g);
                    } else {
                        record(label, candidate, game);
                    }
                    break;
                }
            }
        }

        // Westwood Retail keys (HKLM + HKCU, 32-bit WOW6432Node & 64-bit registry views)
        let westwood_entries: &[(&str, &str, &str)] = &[
            ("Yuri's Revenge", "yr", "Yuri's Revenge (Retail)"),
            ("Red Alert 2", "ra2", "Red Alert 2 (Retail)"),
            ("Tiberian Sun", "ts", "Tiberian Sun (Retail)"),
            ("Red Alert Windows 95 Edition", "ra1", "Red Alert 1 (Retail)"),
            ("Command & Conquer Windows 95 Edition", "td", "Tiberian Dawn (Retail)"),
        ];

        for root in [&hklm, &hkcu] {
            for flags in reg_views {
                for (sub, game, label) in westwood_entries {
                    let full_key = format!("SOFTWARE\\Westwood\\{sub}");
                    if let Ok(key) = root.open_subkey_with_flags(&full_key, flags) {
                        if let Some(val) = query_first_str(&key, &["InstallPath", "Install Dir"]) {
                            if let Some(dir) = resolve_registry_dir(&val) {
                                if *game == "ra2" || *game == "yr" {
                                    let (g, resolved_label) = classify_ra2_yr(&dir, "Retail");
                                    record(&resolved_label, dir, g);
                                } else {
                                    record(label, dir, game);
                                }
                            }
                        }
                    }
                }
            }
        }

        // EA App / Origin / The Ultimate Collection keys
        let ea_entries: &[(&str, &str, &str)] = &[
            ("Command and Conquer Red Alert II", "ra2", "Red Alert 2 / YR (EA)"),
            ("Command and Conquer Tiberian Sun", "ts", "Tiberian Sun (EA)"),
            ("Command and Conquer Red Alert", "ra1", "Red Alert 1 (EA)"),
            ("Command and Conquer", "td", "Tiberian Dawn (EA)"),
        ];

        for root in [&hklm, &hkcu] {
            for flags in reg_views {
                for prefix in ["SOFTWARE\\EA Games", "SOFTWARE\\Electronic Arts\\EA Games"] {
                    for (sub, game, label) in ea_entries {
                        let full_key = format!("{prefix}\\{sub}");
                        if let Ok(key) = root.open_subkey_with_flags(&full_key, flags) {
                            if let Some(val) =
                                query_first_str(&key, &["Install Dir", "InstallPath"])
                            {
                                if let Some(dir) = resolve_registry_dir(&val) {
                                    if *game == "ra2" {
                                        let (g, resolved_label) = classify_ra2_yr(&dir, "EA");
                                        record(&resolved_label, dir, g);
                                    } else {
                                        record(label, dir, game);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Command & Conquer: The First Decade (TFD)
        let tfd_subfolders: &[(&str, &str, &str)] = &[
            ("Command & Conquer Red Alert(tm) II", "ra2", "Red Alert 2 (TFD)"),
            ("Command & Conquer(tm) Tiberian Sun(tm)", "ts", "Tiberian Sun (TFD)"),
            ("Command & Conquer Red Alert(tm)", "ra1", "Red Alert 1 (TFD)"),
            ("Command & Conquer(tm)", "td", "Tiberian Dawn (TFD)"),
        ];

        for flags in reg_views {
            for key_path in [
                "SOFTWARE\\Electronic Arts\\EA Games\\Command and Conquer The First Decade",
                "SOFTWARE\\EA Games\\Command and Conquer The First Decade",
            ] {
                if let Ok(key) = hklm.open_subkey_with_flags(key_path, flags) {
                    if let Some(val) =
                        query_first_str(&key, &["InstallFolder", "Install Dir", "InstallPath"])
                    {
                        if let Some(tfd_root) = resolve_registry_dir(&val) {
                            for (sub_dir, game, label) in tfd_subfolders {
                                let candidate = tfd_root.join(sub_dir);
                                if candidate.is_dir() {
                                    if *game == "ra2" {
                                        let (g, resolved_label) =
                                            classify_ra2_yr(&candidate, "TFD");
                                        record(&resolved_label, candidate, g);
                                    } else {
                                        record(label, candidate, game);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(results)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_steam_libraryfolders_vdf() {
        let sample = r#"
        "libraryfolders"
        {
            "0"
            {
                "path"      "C:\\Program Files (x86)\\Steam"
            }
            "1"
            {
                "path"      "D:\\SteamLibrary"
            }
        }
        "#;
        let roots = parse_steam_libraryfolders_vdf(sample);
        assert_eq!(roots.len(), 2);
        assert_eq!(roots[0], PathBuf::from(r"C:\Program Files (x86)\Steam"));
        assert_eq!(roots[1], PathBuf::from(r"D:\SteamLibrary"));
    }

    #[test]
    fn test_resolve_registry_dir_avoids_missing_folder_parent_fallback() {
        let base = env::temp_dir().join(format!("ame_reg_dir_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let game_dir = base.join("Red Alert 2");
        std::fs::create_dir_all(&game_dir).unwrap();

        // Direct existing folder (with quotes & trailing whitespace)
        let quoted = format!("  \"{}\"  ", game_dir.display());
        assert_eq!(resolve_registry_dir(&quoted), Some(game_dir.clone()));

        // File path inside existing folder (e.g. Westwood InstallPath -> RA2MD.EXE)
        let exe_path = game_dir.join("RA2MD.EXE");
        assert_eq!(
            resolve_registry_dir(&exe_path.to_string_lossy()),
            Some(game_dir.clone())
        );

        // Missing directory whose parent exists MUST return None, never the parent!
        let missing_dir = base.join("Deleted Tiberian Sun");
        assert_eq!(resolve_registry_dir(&missing_dir.to_string_lossy()), None);

        // TS SUN subfolder resolution (The First Decade layout)
        let ts_outer = base.join("Tiberian Sun");
        let ts_sun = ts_outer.join("SUN");
        std::fs::create_dir_all(&ts_sun).unwrap();
        std::fs::write(ts_sun.join("tibsun.mix"), b"dummy").unwrap();
        assert_eq!(resolve_ts_game_dir(ts_outer.clone()), ts_sun);

        // RA2 vs RA2+YR classification
        std::fs::write(game_dir.join("ra2.mix"), b"dummy").unwrap();
        let (g1, l1) = classify_ra2_yr(&game_dir, "Steam");
        assert_eq!(g1, "ra2");
        assert_eq!(l1, "Red Alert 2 (Steam)");

        std::fs::write(game_dir.join("ra2md.mix"), b"dummy").unwrap();
        let (g2, l2) = classify_ra2_yr(&game_dir, "Steam");
        assert_eq!(g2, "yr");
        assert_eq!(l2, "Red Alert 2 & Yuri's Revenge (Steam)");

        let _ = std::fs::remove_dir_all(&base);
    }
}
