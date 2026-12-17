use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::commands::{resolve_mix_location, stamp_path_and_parent};
use crate::error::{AmeError, AmeResult};
use crate::mix::repair::{
    analyze_mix_health as mix_analyze_health, repair_mix_to_copy as mix_repair_to_copy,
    MixDiagnostics, RepairOptions, RepairResult,
};
use crate::mix::Location;
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

#[tauri::command]
pub async fn analyze_mix_health(location: Location) -> AmeResult<MixDiagnostics> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "analyze_mix_health")?;
        mix_analyze_health(&clean_root, &nested_chain)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn repair_mix_to_copy(
    app: AppHandle,
    location: Location,
    dest_path: String,
    options: RepairOptions,
) -> AmeResult<RepairResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (clean_root, nested_chain) = resolve_mix_location(location, "repair_mix_to_copy")?;
        let dest = PathBuf::from(&dest_path);
        let clean_dest = canonical_clean_path(&dest);

        if normalize_root_key(&clean_root.to_string_lossy())
            == normalize_root_key(&clean_dest.to_string_lossy())
        {
            return Err(AmeError::InvalidPath(
                "Destination path must be a new copy, different from the source MIX archive."
                    .to_string(),
            ));
        }

        let state = app.state::<AppState>();
        stamp_path_and_parent(&state, &clean_dest);

        let result = mix_repair_to_copy(&clean_root, &nested_chain, &clean_dest, &options)?;
        state.bump_and_notify_path(Path::new(&result.output_path), None, "mixRepaired");
        Ok(result)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}
