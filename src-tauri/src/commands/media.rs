use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::commands::{check_expected_generation, stamp_path_and_parent};
use crate::config::load_config;
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{suggest_disk_suffix_name, validate_filename};
use crate::media::audio::{prepare_bag_entry_payload, BagCompressionMode};
use crate::media::images::{
    decode_image_rgba, encode_indexed_image, inspect_image as media_inspect_image,
    pack_rgba_response,
};
use crate::media::pal::{
    clear_palette_discovery_cache, discover_palettes_extended, encode_jasc_pal,
    encode_westwood_pal, encode_westwood_pal_8bit, extract_palette_from_decoded,
    palette_source_from_disk_file, parse_palette,
};
use crate::media::quantize::apply_palette;
use crate::media::{
    read_target_bytes, DecodedImage, ImageInfo, MediaSaveDest, MediaSaveResult, MediaTarget,
    OutputImageFormat, PaletteApplyMode, PaletteFormat, PaletteInfo, PaletteSource,
};
use crate::mix::bag::{insert_into_bag, sanitize_bag_stem, BagInsertItem};
use crate::mix::writer::{insert_into_mix, InsertSource};
use crate::mix::{ConflictPolicy, Location};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

const MAX_MEDIA_READ_BYTES: u64 = 64 * 1024 * 1024;
static MEDIA_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempStageGuard(PathBuf);

impl Drop for TempStageGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn target_display_name(target: &MediaTarget) -> String {
    match target {
        MediaTarget::Disk { path } => Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone()),
        MediaTarget::MixEntry { entry_name, .. } => entry_name.clone(),
        MediaTarget::BagEntry { entry_name, .. } => entry_name.clone(),
        MediaTarget::BuiltinPalette { id } => {
            id.rsplit(['/', '\\']).next().unwrap_or(id).to_string()
        }
    }
}

fn palette_info_to_array(info: &PaletteInfo) -> [[u8; 3]; 256] {
    let mut arr = [[0u8; 3]; 256];
    for (i, rgb) in info.colors_rgb8.iter().take(256).enumerate() {
        arr[i] = *rgb;
    }
    arr
}

fn encode_palette_by_format(colors_rgb8: &[[u8; 3]; 256], format: PaletteFormat) -> Vec<u8> {
    match format {
        PaletteFormat::Westwood6Bit => encode_westwood_pal(colors_rgb8).to_vec(),
        PaletteFormat::Westwood8Bit => encode_westwood_pal_8bit(colors_rgb8).to_vec(),
        PaletteFormat::JascPal => encode_jasc_pal(colors_rgb8),
    }
}

fn encode_edited_palette_colors(
    colors_rgb8: &[[u8; 3]],
    target_format: PaletteFormat,
) -> AmeResult<Vec<u8>> {
    if colors_rgb8.len() != 256 {
        return Err(AmeError::DecodeError(format!(
            "Expected exactly 256 palette colors, got {}.",
            colors_rgb8.len()
        )));
    }
    let mut arr = [[0u8; 3]; 256];
    arr.copy_from_slice(colors_rgb8);
    Ok(encode_palette_by_format(&arr, target_format))
}

pub(crate) fn save_media_bytes(
    state: &AppState,
    bytes: &[u8],
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
    reason: &str,
) -> AmeResult<MediaSaveResult> {
    let valid_name = validate_filename(&dest.file_name)?;
    let seq = MEDIA_TMP_SEQ.fetch_add(1, Ordering::Relaxed);

    match dest.location {
        Location::Dir { path } => {
            let dir = Path::new(&path);
            if !dir.exists() {
                return Err(AmeError::NotFound(path));
            }
            if !dir.is_dir() {
                return Err(AmeError::InvalidPath(format!(
                    "'{}' is not a directory.",
                    dir.display()
                )));
            }

            let clean_dir = canonical_clean_path(dir);
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            let final_name = if !dest.overwrite && clean_dir.join(&valid_name).exists() {
                suggest_disk_suffix_name(&clean_dir, &valid_name, false, &HashSet::new())
            } else {
                valid_name
            };

            let final_path = clean_dir.join(&final_name);
            let tmp_path = clean_dir.join(format!(
                "{}.ame-tmp.{}.{}",
                final_name,
                std::process::id(),
                seq
            ));

            state.stamp_internal_write(&dir_key);
            {
                let mut f = fs::File::create(&tmp_path)?;
                f.write_all(bytes)?;
                f.sync_all()?;
            }

            if let Err(_rename_err) = fs::rename(&tmp_path, &final_path) {
                if dest.overwrite && final_path.exists() {
                    let _ = fs::remove_file(&final_path);
                }
                if let Err(e) = fs::rename(&tmp_path, &final_path) {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(e.into());
                }
            }

            state.bump_and_notify(&dir_key, source_pane_id, reason);

            Ok(MediaSaveResult {
                saved_name: final_name,
                saved_path: canonical_clean_path(&final_path)
                    .to_string_lossy()
                    .to_string(),
                transfer_result: None,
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
            let root_key = normalize_root_key(&clean_root_str);

            let lock = state.root_lock(&root_key);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

            check_expected_generation(state, &root_key, expected_dest_generation)?;

            let stage_path = env::temp_dir().join(format!(
                "ame-media-stage-{}-{}.tmp",
                std::process::id(),
                seq
            ));
            let stage_guard = TempStageGuard(stage_path);
            {
                let mut f = fs::File::create(&stage_guard.0)?;
                f.write_all(bytes)?;
                f.sync_all()?;
            }

            stamp_path_and_parent(state, &clean_root);

            let policy = if dest.overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };

            let transfer_result = insert_into_mix(
                &clean_root,
                &nested_chain,
                vec![InsertSource::DiskFile {
                    path: stage_guard.0.clone(),
                    target_name: valid_name.clone(),
                }],
                policy,
                None,
            )?;

            if transfer_result.status == "ok" && transfer_result.transferred > 0 {
                state.bump_and_notify_path(&clean_root, source_pane_id, reason);
            }

            let saved_name = transfer_result
                .created_names
                .first()
                .cloned()
                .unwrap_or(valid_name);

            Ok(MediaSaveResult {
                saved_name,
                saved_path: clean_root_str,
                transfer_result: Some(transfer_result),
            })
        }
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => {
            let prepared =
                prepare_bag_entry_payload(&valid_name, bytes, BagCompressionMode::KeepOrIma)?;
            let stem_name = sanitize_bag_stem(&valid_name)?;
            let fallback_name = format!("{stem_name}.wav");
            let policy = if dest.overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };

            let item = BagInsertItem {
                stem_name,
                raw_data: prepared.raw_data,
                sample_rate: prepared.sample_rate,
                flags: prepared.flags,
                chunk_size: prepared.chunk_size,
            };

            let transfer_result = insert_into_bag(
                state,
                &parent,
                &bag_name,
                &idx_name,
                vec![item],
                policy,
                None,
                expected_dest_generation,
                source_pane_id,
            )?;

            let saved_name = transfer_result
                .created_names
                .first()
                .cloned()
                .unwrap_or(fallback_name);

            let saved_path = match parent.as_ref() {
                Location::Dir { path } => canonical_clean_path(Path::new(path))
                    .join(&bag_name)
                    .to_string_lossy()
                    .to_string(),
                Location::Mix { root_path, .. } => format!(
                    "{} > {}",
                    canonical_clean_path(Path::new(root_path)).to_string_lossy(),
                    bag_name
                ),
                Location::Bag { .. } => bag_name,
            };

            Ok(MediaSaveResult {
                saved_name,
                saved_path,
                transfer_result: Some(transfer_result),
            })
        }
    }
}

#[tauri::command]
pub async fn inspect_image(target: MediaTarget) -> AmeResult<ImageInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = target_display_name(&target);
        let bytes = read_target_bytes(&target, MAX_MEDIA_READ_BYTES)?;
        media_inspect_image(&name, &bytes)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn preview_image_rgba(
    target: MediaTarget,
    treat_index0_transparent: Option<bool>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = target_display_name(&target);
        let bytes = read_target_bytes(&target, MAX_MEDIA_READ_BYTES)?;
        let decoded = decode_image_rgba(&name, &bytes, treat_index0_transparent.unwrap_or(false))?;
        let packed = pack_rgba_response(&decoded);
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn read_palette(target: MediaTarget) -> AmeResult<PaletteInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_target_bytes(&target, MAX_MEDIA_READ_BYTES)?;
        parse_palette(&bytes)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn discover_context_palettes(
    location: Location,
    profile_dir: Option<String>,
    partner_location: Option<Location>,
    force_refresh: Option<bool>,
) -> AmeResult<Vec<PaletteSource>> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = load_config();
        let prof_path = profile_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(Path::new);
        let extra_profile_dirs: Vec<(String, PathBuf)> = cfg
            .game_profiles
            .iter()
            .filter(|p| !p.path.trim().is_empty())
            .map(|p| (p.name.clone(), PathBuf::from(p.path.trim())))
            .collect();
        Ok(discover_palettes_extended(
            &location,
            prof_path,
            partner_location.as_ref(),
            &extra_profile_dirs,
            &cfg.favorite_palettes,
            force_refresh.unwrap_or(false),
        ))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn pick_palette_file() -> AmeResult<Option<PaletteSource>> {
    tauri::async_runtime::spawn_blocking(|| {
        let picked = rfd::FileDialog::new()
            .set_title("Open Palette File")
            .add_filter("Palette files (*.pal)", &["pal"])
            .pick_file();
        match picked {
            Some(path) => palette_source_from_disk_file(&path).map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn convert_palette(
    app: AppHandle,
    source: MediaTarget,
    target_format: PaletteFormat,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let bytes = read_target_bytes(&source, MAX_MEDIA_READ_BYTES)?;
        let pal_info = parse_palette(&bytes)?;
        let colors = palette_info_to_array(&pal_info);
        let encoded = encode_palette_by_format(&colors, target_format);
        let res = save_media_bytes(
            &state,
            &encoded,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "paletteConverted",
        )?;
        clear_palette_discovery_cache();
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn save_edited_palette(
    app: AppHandle,
    colors_rgb8: Vec<[u8; 3]>,
    target_format: PaletteFormat,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                "Palette files cannot be saved inside .bag audio banks.".to_string(),
            ));
        }
        let state = app.state::<AppState>();
        let encoded = encode_edited_palette_colors(&colors_rgb8, target_format)?;
        let res = save_media_bytes(
            &state,
            &encoded,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "paletteEdited",
        )?;
        clear_palette_discovery_cache();
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn extract_palette_from_image(
    app: AppHandle,
    source: MediaTarget,
    target_format: PaletteFormat,
    treat_index0_transparent: bool,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let name = target_display_name(&source);
        let bytes = read_target_bytes(&source, MAX_MEDIA_READ_BYTES)?;
        let decoded = decode_image_rgba(&name, &bytes, treat_index0_transparent)?;
        let colors = extract_palette_from_decoded(&decoded, treat_index0_transparent)?;
        let encoded = encode_palette_by_format(&colors, target_format);
        let res = save_media_bytes(
            &state,
            &encoded,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "paletteExtracted",
        )?;
        clear_palette_discovery_cache();
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn preview_image_with_palette(
    image_target: MediaTarget,
    palette_target: MediaTarget,
    mode: PaletteApplyMode,
    treat_index0_transparent: bool,
    protect_remap_band: bool,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let img_name = target_display_name(&image_target);
        let img_bytes = read_target_bytes(&image_target, MAX_MEDIA_READ_BYTES)?;
        let pal_bytes = read_target_bytes(&palette_target, MAX_MEDIA_READ_BYTES)?;

        let decoded = decode_image_rgba(&img_name, &img_bytes, treat_index0_transparent)?;
        let pal_info = parse_palette(&pal_bytes)?;
        let pal_colors = palette_info_to_array(&pal_info);

        let (indices, preview_rgba) = apply_palette(
            &decoded,
            &pal_colors,
            mode,
            treat_index0_transparent,
            protect_remap_band,
        );

        let mut preview_info = decoded.info;
        preview_info.is_indexed = true;
        preview_info.has_embedded_palette = true;
        preview_info.has_alpha = preview_info.has_alpha || treat_index0_transparent;

        let preview_decoded = DecodedImage {
            info: preview_info,
            rgba: preview_rgba,
            indexed: Some(indices),
            palette: Some(pal_colors),
        };
        let packed = pack_rgba_response(&preview_decoded);
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn save_image_with_palette(
    app: AppHandle,
    image_target: MediaTarget,
    palette_target: MediaTarget,
    mode: PaletteApplyMode,
    output_format: OutputImageFormat,
    treat_index0_transparent: bool,
    protect_remap_band: bool,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let img_name = target_display_name(&image_target);
        let img_bytes = read_target_bytes(&image_target, MAX_MEDIA_READ_BYTES)?;
        let pal_bytes = read_target_bytes(&palette_target, MAX_MEDIA_READ_BYTES)?;

        let decoded = decode_image_rgba(&img_name, &img_bytes, treat_index0_transparent)?;
        let pal_info = parse_palette(&pal_bytes)?;
        let pal_colors = palette_info_to_array(&pal_info);

        let (indices, _preview_rgba) = apply_palette(
            &decoded,
            &pal_colors,
            mode,
            treat_index0_transparent,
            protect_remap_band,
        );

        let transparent_index0 = decoded.info.has_alpha || treat_index0_transparent;
        let encoded = encode_indexed_image(
            decoded.info.width,
            decoded.info.height,
            &indices,
            &pal_colors,
            output_format,
            transparent_index0,
        )?;

        save_media_bytes(
            &state,
            &encoded,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "imageConverted",
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Pins or unpins an active backend viewer session (`video`, `shp`, `vxl`, `tmp`, or `map`)
/// against LRU eviction for the calling window.
#[tauri::command]
pub fn set_viewer_session_pinned(
    app: AppHandle,
    window: WebviewWindow,
    kind: String,
    session_id: String,
    pinned: bool,
) -> AmeResult<bool> {
    let state = app.state::<AppState>();
    state.pin_viewer_session_for_window(window.label(), &kind, &session_id, pinned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palette_format_serde_and_encoding_round_trip_all_three_formats() {
        let f6: PaletteFormat = serde_json::from_str(r#""westwood6Bit""#).unwrap();
        let f8: PaletteFormat = serde_json::from_str(r#""westwood8Bit""#).unwrap();
        let fj: PaletteFormat = serde_json::from_str(r#""jascPal""#).unwrap();
        assert_eq!(f6, PaletteFormat::Westwood6Bit);
        assert_eq!(f8, PaletteFormat::Westwood8Bit);
        assert_eq!(fj, PaletteFormat::JascPal);

        let mut colors = [[0u8; 3]; 256];
        for (i, slot) in colors.iter_mut().enumerate() {
            *slot = [i as u8, 255 - (i as u8), ((i * 3) & 0xFF) as u8];
        }

        // 6-bit Westwood PAL quantizes via v >> 2 and expands back as 6-bit.
        let b6 = encode_palette_by_format(&colors, PaletteFormat::Westwood6Bit);
        assert_eq!(b6.len(), 768);
        assert!(b6.iter().all(|&b| b <= 63));
        let p6 = parse_palette(&b6).expect("parse 6-bit pal");
        assert_eq!(p6.format, "Westwood 6-bit");
        assert!(p6.is_six_bit);

        // 8-bit Westwood PAL preserves exact 8-bit RGB values without 6-bit quantization.
        let b8 = encode_palette_by_format(&colors, PaletteFormat::Westwood8Bit);
        assert_eq!(b8.len(), 768);
        let p8 = parse_palette(&b8).expect("parse 8-bit pal");
        assert_eq!(p8.format, "Westwood 8-bit");
        assert!(!p8.is_six_bit);
        assert_eq!(p8.colors_rgb8.as_slice(), colors.as_slice());

        // JASC-PAL text preserves exact 8-bit RGB values.
        let bj = encode_palette_by_format(&colors, PaletteFormat::JascPal);
        let pj = parse_palette(&bj).expect("parse jasc pal");
        assert_eq!(pj.format, "JASC-PAL");
        assert!(!pj.is_six_bit);
        assert_eq!(pj.colors_rgb8.as_slice(), colors.as_slice());
    }

    #[test]
    fn save_edited_palette_validation_requires_exact_256_colors() {
        assert!(encode_edited_palette_colors(&[], PaletteFormat::Westwood6Bit).is_err());
        assert!(encode_edited_palette_colors(&[[0, 0, 0]; 255], PaletteFormat::Westwood8Bit).is_err());
        assert!(encode_edited_palette_colors(&[[0, 0, 0]; 257], PaletteFormat::JascPal).is_err());

        let mut colors = vec![[10u8, 20, 30]; 256];
        colors[255] = [250, 125, 77];
        let encoded =
            encode_edited_palette_colors(&colors, PaletteFormat::Westwood8Bit).expect("256 ok");
        assert_eq!(encoded.len(), 768);
        assert_eq!(&encoded[765..768], &[250, 125, 77]);
    }
}
