use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{save_single_output, OutputSaveOptions, SwapLockBehavior};
use crate::commands::media::save_media_bytes;
use crate::commands::{check_expected_generation, stamp_path_and_parent};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{sanitize_extract_filename, suggest_disk_suffix_name, validate_filename};
use crate::media::audio::{
    convert_audio_bytes, convert_audio_reader, decode_audio_to_wav_pcm,
    decode_audio_to_wav_pcm_reader, inspect_audio_bytes, inspect_audio_reader,
    prepare_bag_entry_payload, AudioChannelMode, AudioInfo, AudioOutputFormat, BagCompressionMode,
    BoundedAudioReader,
};
use crate::media::csf::decode_cp1252;
use crate::media::{read_target_bytes, MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::bag::{
    compact_bag as bag_compact, create_bag as bag_create, delete_bag_entries as bag_delete,
    insert_into_bag as bag_insert, inspect_bag_summary as bag_inspect_summary, normalize_bag_stem,
    read_bag_entry_wav_bytes, rename_bag_entry as bag_rename, BagInsertItem,
};
use crate::mix::reader::read_mix_entry_slice_info;
use crate::mix::writer::{insert_into_mix, InsertSource};
use crate::mix::{BagMeta, ConflictPolicy, Location};
use crate::state::{
    canonical_clean_path, normalize_root_key, strip_verbatim_prefix, AppState, AudioClipboardEntry,
};

const MAX_AUDIO_READ_BYTES: u64 = 512 * 1024 * 1024;
/// Uncompressed PCM16 threshold (`48 MiB`, ~4.7 min stereo @ 44.1 kHz) above which native
/// `WAV`/`MP3`/`OGG`/`FLAC` files attach an `amemedia://` HTTP Range stream URL for instant,
/// constant-memory playback & scrubbing instead of sending giant WAV buffers over IPC.
const STREAM_PLAYBACK_PCM_THRESHOLD_BYTES: u64 = 48 * 1024 * 1024;
const MAX_AUDIO_CLIP_BYTES: usize = 64 * 1024 * 1024;
const AUDIO_CLIP_DIR_NAME: &str = "ame-audio-clip";

const AUDIO_EDIT_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Audio clips require a folder, MIX archive, or BAG audio bank.",
    stage_prefix: "ame-audio-edit",
    swap_lock: SwapLockBehavior::ReturnResult,
};

static AUDIO_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempStageGuard(PathBuf);

impl Drop for TempStageGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchAudioConvertResult {
    pub converted: usize,
    pub failed: Vec<String>,
    pub created_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBagResponse {
    pub bag_name: String,
    pub idx_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioClipboardInfo {
    pub has_clip: bool,
    pub duration_sec: f64,
    pub sample_rate: u32,
    pub channels: u16,
    pub size_bytes: u64,
    pub copied_to_os: bool,
}

fn resolve_bag_location(
    location: Location,
    cmd_name: &str,
) -> AmeResult<(Location, String, String)> {
    match location {
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => Ok((*parent, bag_name, idx_name)),
        _ => Err(AmeError::InvalidPath(format!(
            "{} requires a BAG audio bank location.",
            cmd_name
        ))),
    }
}

fn output_extension_for_format(format: AudioOutputFormat) -> &'static str {
    match format {
        AudioOutputFormat::WavPcm16 | AudioOutputFormat::WavImaAdpcm => "wav",
        AudioOutputFormat::AudImaAdpcm => "aud",
    }
}

fn build_converted_output_name(source_name: &str, ext: &str) -> String {
    let clean = sanitize_extract_filename(source_name);
    let stem = match clean.rfind('.') {
        Some(idx) if idx > 0 => &clean[..idx],
        _ => clean.as_str(),
    };
    let candidate = format!("{}.{}", stem, ext);
    validate_filename(&candidate).unwrap_or_else(|_| format!("audio.{}", ext))
}

fn derive_bag_batch_stem(source_name: &str) -> AmeResult<String> {
    if let Ok(valid) = normalize_bag_stem(source_name) {
        return Ok(valid);
    }
    let clean = sanitize_extract_filename(source_name);
    let stem = match clean.rfind('.') {
        Some(idx) if idx > 0 => &clean[..idx],
        _ => clean.as_str(),
    };
    let mut ascii = String::with_capacity(15);
    for ch in stem.chars() {
        if ch.is_ascii()
            && !ch.is_ascii_control()
            && !matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            ascii.push(ch);
            if ascii.len() >= 15 {
                break;
            }
        }
    }
    let trimmed = ascii.trim();
    if trimmed.is_empty() {
        normalize_bag_stem("sound")
    } else {
        normalize_bag_stem(trimmed)
    }
}

fn reject_builtin_palette_audio(target: &MediaTarget) -> AmeResult<()> {
    if matches!(target, MediaTarget::BuiltinPalette { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Built-in palettes cannot be inspected or converted as audio.".to_string(),
        ));
    }
    Ok(())
}

fn open_audio_target_reader(target: &MediaTarget) -> AmeResult<Option<BoundedAudioReader>> {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let meta = fs::metadata(p).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    AmeError::NotFound(format!("File not found: {path}"))
                } else {
                    AmeError::Io(e.to_string())
                }
            })?;
            if !meta.is_file() {
                return Err(AmeError::InvalidPath(format!(
                    "Target is not a regular file: {path}"
                )));
            }
            let file = fs::File::open(p)?;
            Ok(Some(BoundedAudioReader::new(file, 0, meta.len())?))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let root = Path::new(root_path);
            let (abs_offset, total) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            let file = fs::File::open(root)?;
            Ok(Some(BoundedAudioReader::new(file, abs_offset, total)?))
        }
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => Ok(None),
    }
}

fn convert_target_audio(
    target: &MediaTarget,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    clean_rate: Option<u32>,
) -> AmeResult<Vec<u8>> {
    let disp = target.display_name();
    if let Some(reader) = open_audio_target_reader(target)? {
        convert_audio_reader(&disp, reader, output_format, channel_mode, clean_rate)
    } else {
        let raw = read_target_bytes(target, MAX_AUDIO_READ_BYTES)?;
        convert_audio_bytes(&disp, &raw, output_format, channel_mode, clean_rate)
    }
}

#[tauri::command]
pub async fn inspect_audio(app: AppHandle, target: MediaTarget) -> AmeResult<AudioInfo> {
    tauri::async_runtime::spawn_blocking(move || match target {
        MediaTarget::BagEntry {
            parent,
            bag_name,
            idx_name,
            entry_name,
        } => {
            let (wav_bytes, bag_extra) =
                read_bag_entry_wav_bytes(&parent, &bag_name, &idx_name, &entry_name)?;
            inspect_audio_bytes(&entry_name, &wav_bytes, bag_extra)
        }
        MediaTarget::BuiltinPalette { .. } => Err(AmeError::UnsupportedFormat(
            "Built-in palettes cannot be inspected or converted as audio.".to_string(),
        )),
        other => {
            let name = other.display_name();
            let mut info = if let Some(reader) = open_audio_target_reader(&other)? {
                inspect_audio_reader(&name, reader)?
            } else {
                let bytes = read_target_bytes(&other, MAX_AUDIO_READ_BYTES)?;
                inspect_audio_bytes(&name, &bytes, None)?
            };

            let uncompressed_pcm_bytes = info
                .sample_frames
                .saturating_mul(info.channels.max(1) as u64)
                .saturating_mul(2);
            let can_stream_html5 =
                matches!(info.format.as_str(), "WAV" | "MP3" | "OGG" | "FLAC")
                    && !(info.format == "WAV" && info.is_compressed);
            if can_stream_html5 && uncompressed_pcm_bytes > STREAM_PLAYBACK_PCM_THRESHOLD_BYTES {
                let state = app.state::<AppState>();
                let token = state.register_media_stream_token(other);
                info.stream_url = Some(crate::commands::video::build_stream_url(&token));
            }
            Ok(info)
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn decode_audio_wav(target: MediaTarget) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_audio(&target)?;
        let name = target.display_name();
        let wav_bytes = if let Some(reader) = open_audio_target_reader(&target)? {
            decode_audio_to_wav_pcm_reader(&name, reader)?
        } else {
            let bytes = read_target_bytes(&target, MAX_AUDIO_READ_BYTES)?;
            decode_audio_to_wav_pcm(&name, &bytes)?
        };
        Ok(IpcResponse::new(wav_bytes))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn convert_audio(
    app: AppHandle,
    target: MediaTarget,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    target_sample_rate: Option<u32>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_audio(&target)?;
        let state = app.state::<AppState>();
        let clean_rate = target_sample_rate.filter(|&r| r > 0);
        let converted = convert_target_audio(&target, output_format, channel_mode, clean_rate)?;
        save_media_bytes(
            &state,
            &converted,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "audioConverted",
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn batch_convert_audio(
    app: AppHandle,
    targets: Vec<MediaTarget>,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    target_sample_rate: Option<u32>,
    dest_location: Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<BatchAudioConvertResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if targets.is_empty() {
            return Ok(BatchAudioConvertResult {
                converted: 0,
                failed: Vec::new(),
                created_names: Vec::new(),
            });
        }

        let state = app.state::<AppState>();
        let clean_rate = target_sample_rate.filter(|&r| r > 0);
        let ext = output_extension_for_format(output_format);
        let mut failed: Vec<String> = Vec::new();

        match dest_location {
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
                state.stamp_internal_write(&dir_key);

                let mut converted = 0usize;
                let mut created_names: Vec<String> = Vec::new();
                let mut reserved_lower: HashSet<String> = HashSet::new();

                for target in targets {
                    let disp = target.display_name();
                    if let Err(e) = reject_builtin_palette_audio(&target) {
                        failed.push(format!("{}: {}", disp, e));
                        continue;
                    }
                    let out_bytes = match convert_target_audio(
                        &target,
                        output_format,
                        channel_mode,
                        clean_rate,
                    ) {
                        Ok(b) => b,
                        Err(e) => {
                            failed.push(format!("{}: {}", disp, e));
                            continue;
                        }
                    };

                    let base_name = build_converted_output_name(&disp, ext);
                    let final_name = if !overwrite
                        && (reserved_lower.contains(&base_name.to_lowercase())
                            || clean_dir.join(&base_name).exists())
                    {
                        suggest_disk_suffix_name(&clean_dir, &base_name, false, &reserved_lower)
                    } else {
                        base_name
                    };

                    let seq = AUDIO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                    let final_path = clean_dir.join(&final_name);
                    let tmp_path = clean_dir.join(format!(
                        "{}.ame-tmp.{}.{}",
                        final_name,
                        std::process::id(),
                        seq
                    ));

                    let write_res = (|| -> AmeResult<()> {
                        let mut f = fs::File::create(&tmp_path)?;
                        f.write_all(&out_bytes)?;
                        f.sync_all()?;
                        Ok(())
                    })();
                    if let Err(e) = write_res {
                        let _ = fs::remove_file(&tmp_path);
                        failed.push(format!("{}: {}", disp, e));
                        continue;
                    }

                    if let Err(_rename_err) = fs::rename(&tmp_path, &final_path) {
                        if overwrite && final_path.exists() {
                            let _ = fs::remove_file(&final_path);
                        }
                        if let Err(e) = fs::rename(&tmp_path, &final_path) {
                            let _ = fs::remove_file(&tmp_path);
                            failed.push(format!("{}: {}", disp, e));
                            continue;
                        }
                    }

                    reserved_lower.insert(final_name.to_lowercase());
                    converted += 1;
                    created_names.push(final_name);
                }

                if converted > 0 {
                    state.bump_and_notify(
                        &dir_key,
                        source_pane_id.as_deref(),
                        "audioBatchConverted",
                    );
                }

                Ok(BatchAudioConvertResult {
                    converted,
                    failed,
                    created_names,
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
                let root_key = normalize_root_key(&clean_root.to_string_lossy());

                let lock = state.root_lock(&root_key);
                let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                check_expected_generation(&state, &root_key, expected_dest_generation)?;

                let mut stage_guards: Vec<TempStageGuard> = Vec::new();
                let mut sources: Vec<InsertSource> = Vec::new();

                for target in targets {
                    let disp = target.display_name();
                    if let Err(e) = reject_builtin_palette_audio(&target) {
                        failed.push(format!("{}: {}", disp, e));
                        continue;
                    }
                    let out_bytes = match convert_target_audio(
                        &target,
                        output_format,
                        channel_mode,
                        clean_rate,
                    ) {
                        Ok(b) => b,
                        Err(e) => {
                            failed.push(format!("{}: {}", disp, e));
                            continue;
                        }
                    };

                    let out_name = build_converted_output_name(&disp, ext);
                    let seq = AUDIO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                    let stage_path = env::temp_dir().join(format!(
                        "ame-audio-stage-{}-{}.tmp",
                        std::process::id(),
                        seq
                    ));
                    let guard = TempStageGuard(stage_path.clone());
                    let write_res = (|| -> AmeResult<()> {
                        let mut f = fs::File::create(&stage_path)?;
                        f.write_all(&out_bytes)?;
                        f.sync_all()?;
                        Ok(())
                    })();
                    if let Err(e) = write_res {
                        failed.push(format!("{}: {}", disp, e));
                        continue;
                    }
                    stage_guards.push(guard);
                    sources.push(InsertSource::DiskFile {
                        path: stage_path,
                        target_name: out_name,
                    });
                }

                if sources.is_empty() {
                    return Ok(BatchAudioConvertResult {
                        converted: 0,
                        failed,
                        created_names: Vec::new(),
                    });
                }

                stamp_path_and_parent(&state, &clean_root);
                let policy = if overwrite {
                    ConflictPolicy::Overwrite
                } else {
                    ConflictPolicy::KeepBoth
                };
                let res = insert_into_mix(&clean_root, &nested_chain, sources, policy, None)?;
                drop(stage_guards);

                if res.status == "swapLocked" {
                    if let Some(ref p) = res.pending_temp_path {
                        let _ = fs::remove_file(p);
                    }
                    return Err(AmeError::Io(res.lock_message.unwrap_or_else(|| {
                        "Target MIX archive is locked by another process.".to_string()
                    })));
                }
                if res.status == "ok" && res.transferred > 0 {
                    state.bump_and_notify_path(
                        &clean_root,
                        source_pane_id.as_deref(),
                        "audioBatchConverted",
                    );
                }

                Ok(BatchAudioConvertResult {
                    converted: res.transferred,
                    failed,
                    created_names: res.created_names,
                })
            }
            Location::Bag {
                parent,
                bag_name,
                idx_name,
            } => {
                let bag_mode = match output_format {
                    AudioOutputFormat::WavPcm16 => BagCompressionMode::Pcm16,
                    AudioOutputFormat::WavImaAdpcm | AudioOutputFormat::AudImaAdpcm => {
                        BagCompressionMode::ImaAdpcm
                    }
                };

                let mut bag_items: Vec<BagInsertItem> = Vec::new();
                for target in targets {
                    let disp = target.display_name();
                    if let Err(e) = reject_builtin_palette_audio(&target) {
                        failed.push(format!("{}: {}", disp, e));
                        continue;
                    }
                    let wav_fmt = match output_format {
                        AudioOutputFormat::WavPcm16 => AudioOutputFormat::WavPcm16,
                        AudioOutputFormat::WavImaAdpcm | AudioOutputFormat::AudImaAdpcm => {
                            AudioOutputFormat::WavImaAdpcm
                        }
                    };
                    let converted_bytes = match convert_target_audio(
                        &target,
                        wav_fmt,
                        channel_mode,
                        clean_rate,
                    ) {
                        Ok(b) => b,
                        Err(e) => {
                            failed.push(format!("{}: {}", disp, e));
                            continue;
                        }
                    };
                    let wav_name = build_converted_output_name(&disp, "wav");
                    let prepared =
                        match prepare_bag_entry_payload(&wav_name, &converted_bytes, bag_mode) {
                            Ok(p) => p,
                            Err(e) => {
                                failed.push(format!("{}: {}", disp, e));
                                continue;
                            }
                        };
                    let stem_name = match derive_bag_batch_stem(&disp) {
                        Ok(s) => s,
                        Err(e) => {
                            failed.push(format!("{}: {}", disp, e));
                            continue;
                        }
                    };
                    bag_items.push(BagInsertItem {
                        stem_name,
                        raw_data: prepared.raw_data,
                        sample_rate: prepared.sample_rate,
                        flags: prepared.flags,
                        chunk_size: prepared.chunk_size,
                    });
                }

                if bag_items.is_empty() {
                    return Ok(BatchAudioConvertResult {
                        converted: 0,
                        failed,
                        created_names: Vec::new(),
                    });
                }

                let policy = if overwrite {
                    ConflictPolicy::Overwrite
                } else {
                    ConflictPolicy::KeepBoth
                };
                let res = bag_insert(
                    &state,
                    &parent,
                    &bag_name,
                    &idx_name,
                    bag_items,
                    policy,
                    None,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                )?;
                if res.status == "swapLocked" {
                    if let Some(ref p) = res.pending_temp_path {
                        let _ = fs::remove_file(p);
                    }
                    return Err(AmeError::Io(res.lock_message.unwrap_or_else(|| {
                        "Target audio bank is locked by another process.".to_string()
                    })));
                }

                Ok(BatchAudioConvertResult {
                    converted: res.transferred,
                    failed,
                    created_names: res.created_names,
                })
            }
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn inspect_bag_summary(parent: Location, file_name: String) -> AmeResult<BagMeta> {
    tauri::async_runtime::spawn_blocking(move || bag_inspect_summary(&parent, &file_name))
        .await
        .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn create_bag(
    app: AppHandle,
    parent: Location,
    base_name: String,
    source_pane_id: Option<String>,
) -> AmeResult<CreateBagResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (bag_name, idx_name) =
            bag_create(&state, &parent, &base_name, source_pane_id.as_deref())?;
        Ok(CreateBagResponse { bag_name, idx_name })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn rename_bag_entry(
    app: AppHandle,
    location: Location,
    entry_name: String,
    new_name: String,
    expected_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (parent, bag_name, idx_name) = resolve_bag_location(location, "rename_bag_entry")?;
        let state = app.state::<AppState>();
        bag_rename(
            &state,
            &parent,
            &bag_name,
            &idx_name,
            &entry_name,
            &new_name,
            expected_generation,
            source_pane_id.as_deref(),
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn delete_bag_entries(
    app: AppHandle,
    location: Location,
    entry_names: Vec<String>,
    expected_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let (parent, bag_name, idx_name) = resolve_bag_location(location, "delete_bag_entries")?;
        let state = app.state::<AppState>();
        bag_delete(
            &state,
            &parent,
            &bag_name,
            &idx_name,
            &entry_names,
            expected_generation,
            source_pane_id.as_deref(),
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn compact_bag(
    app: AppHandle,
    location: Location,
    expected_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<BagMeta> {
    tauri::async_runtime::spawn_blocking(move || {
        let (parent, bag_name, idx_name) = resolve_bag_location(location, "compact_bag")?;
        let state = app.state::<AppState>();
        bag_compact(
            &state,
            &parent,
            &bag_name,
            &idx_name,
            expected_generation,
            source_pane_id.as_deref(),
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Strictly decodes standard or URL-safe Base64 (optional `data:...;base64,` prefix),
/// aborting immediately if the decoded payload would exceed `max_bytes`.
fn decode_base64_bounded(input: &str, max_bytes: usize) -> AmeResult<Vec<u8>> {
    let body = match input.find(";base64,") {
        Some(pos) => &input[pos + 8..],
        None => input,
    };

    #[inline]
    fn b64_val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }

    let est_cap = (body.len() / 4)
        .saturating_mul(3)
        .saturating_add(3)
        .min(max_bytes);
    let mut out = Vec::with_capacity(est_cap);
    let mut quad = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;
    let mut seen_pad = false;

    let push_checked = |dst: &mut Vec<u8>, byte: u8| -> AmeResult<()> {
        if dst.len() >= max_bytes {
            return Err(AmeError::DecodeError(format!(
                "Audio WAV payload exceeds maximum allowed size ({max_bytes} bytes)."
            )));
        }
        dst.push(byte);
        Ok(())
    };

    for &b in body.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            if seen_pad {
                return Err(AmeError::DecodeError(
                    "Invalid base64 padding.".to_string(),
                ));
            }
            pad += 1;
            quad[count] = 0;
            count += 1;
        } else {
            if pad > 0 || seen_pad {
                return Err(AmeError::DecodeError(
                    "Invalid base64 data after padding.".to_string(),
                ));
            }
            let v = b64_val(b).ok_or_else(|| {
                AmeError::DecodeError(format!("Invalid base64 character byte 0x{:02X}.", b))
            })?;
            quad[count] = v;
            count += 1;
        }

        if count == 4 {
            if pad > 2 {
                return Err(AmeError::DecodeError(
                    "Invalid base64 padding.".to_string(),
                ));
            }
            push_checked(&mut out, (quad[0] << 2) | (quad[1] >> 4))?;
            if pad < 2 {
                push_checked(&mut out, (quad[1] << 4) | (quad[2] >> 2))?;
            }
            if pad == 0 {
                push_checked(&mut out, (quad[2] << 6) | quad[3])?;
            }
            if pad > 0 {
                seen_pad = true;
            }
            count = 0;
            pad = 0;
        }
    }

    if count == 1 || (count > 0 && pad > 0) {
        return Err(AmeError::DecodeError(
            "Truncated base64 input length.".to_string(),
        ));
    } else if count == 2 {
        push_checked(&mut out, (quad[0] << 2) | (quad[1] >> 4))?;
    } else if count == 3 {
        push_checked(&mut out, (quad[0] << 2) | (quad[1] >> 4))?;
        push_checked(&mut out, (quad[1] << 4) | (quad[2] >> 2))?;
    }

    if out.is_empty() {
        return Err(AmeError::DecodeError(
            "Audio WAV payload is empty.".to_string(),
        ));
    }

    Ok(out)
}

#[inline]
fn is_riff_wave_header(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Trims trailing allocator rounding bytes past the declared RIFF container length.
fn trim_riff_wave_heap_slack(bytes: &mut Vec<u8>) {
    if is_riff_wave_header(bytes) {
        let riff_payload = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
        if let Some(declared_total) = riff_payload.checked_add(8) {
            if declared_total >= 12 && declared_total < bytes.len() {
                bytes.truncate(declared_total);
            }
        }
    }
}

/// Validates a RIFF WAVE payload against size cap and audio metadata parser.
fn validate_audio_wav_clip(bytes: &[u8]) -> AmeResult<(AudioInfo, f64)> {
    if bytes.len() > MAX_AUDIO_CLIP_BYTES {
        return Err(AmeError::DecodeError(format!(
            "Audio WAV payload ({} bytes) exceeds maximum allowed size ({MAX_AUDIO_CLIP_BYTES} bytes).",
            bytes.len()
        )));
    }
    if !is_riff_wave_header(bytes) {
        return Err(AmeError::DecodeError(
            "Audio clip payload is not a valid RIFF WAVE file.".to_string(),
        ));
    }
    let info = inspect_audio_bytes("clip.wav", bytes, None)?;
    if info.sample_rate == 0 || info.channels == 0 {
        return Err(AmeError::DecodeError(
            "Audio WAV clip declares invalid sample rate or channel count.".to_string(),
        ));
    }
    let duration_sec = if info.sample_frames > 0 {
        info.sample_frames as f64 / info.sample_rate as f64
    } else {
        info.duration_ms as f64 / 1000.0
    };
    Ok((info, duration_sec))
}

fn is_supported_drop_audio_ext(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "wav" | "aud" | "voc" | "mp3" | "ogg" | "flac"
    )
}

/// Builds a Win32 `DROPFILES` UTF-16LE buffer (`CF_HDROP`) containing a single file path
/// terminated by a double wide NUL (`\0\0`).
fn build_dropfiles_wide(path: &Path) -> Vec<u8> {
    let clean = strip_verbatim_prefix(path);
    #[cfg(target_os = "windows")]
    let wide_units: Vec<u16> = {
        use std::os::windows::ffi::OsStrExt;
        clean
            .as_os_str()
            .encode_wide()
            .filter(|&u| u != 0)
            .collect()
    };
    #[cfg(not(target_os = "windows"))]
    let wide_units: Vec<u16> = clean
        .to_string_lossy()
        .encode_utf16()
        .filter(|&u| u != 0)
        .collect();

    let mut out = Vec::with_capacity(20 + (wide_units.len() + 2) * 2);
    // DROPFILES header: pFiles = 20, pt = (0, 0), fNC = 0, fWide = 1.
    out.extend_from_slice(&20u32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.extend_from_slice(&0i32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    for u in wide_units {
        out.extend_from_slice(&u.to_le_bytes());
    }
    // Single path NUL terminator + double-NUL file list terminator.
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

/// Extracts the first file path from a raw Win32 `DROPFILES` (`CF_HDROP`) memory block.
fn parse_first_dropfile_path(raw: &[u8]) -> Option<PathBuf> {
    if raw.len() < 20 {
        return None;
    }
    let p_files = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    if p_files < 20 || p_files >= raw.len() {
        return None;
    }
    let f_wide = u32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]) != 0;
    let payload = &raw[p_files..];

    if f_wide {
        let mut units = Vec::new();
        for pair in payload.chunks_exact(2) {
            let u = u16::from_le_bytes([pair[0], pair[1]]);
            if u == 0 {
                break;
            }
            units.push(u);
        }
        if units.is_empty() {
            return None;
        }
        #[cfg(target_os = "windows")]
        {
            use std::ffi::OsString;
            use std::os::windows::ffi::OsStringExt;
            Some(PathBuf::from(OsString::from_wide(&units)))
        }
        #[cfg(not(target_os = "windows"))]
        {
            String::from_utf16(&units).ok().map(PathBuf::from)
        }
    } else {
        let end = payload.iter().position(|&b| b == 0).unwrap_or(payload.len());
        if end == 0 {
            return None;
        }
        let slice = &payload[..end];
        let text = match std::str::from_utf8(slice) {
            Ok(s) => s.to_string(),
            Err(_) => decode_cp1252(slice),
        };
        Some(PathBuf::from(text))
    }
}

fn sanitize_clip_temp_filename(suggested_name: Option<&str>, seq: u64) -> String {
    let raw_stem = suggested_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_extract_filename)
        .unwrap_or_default();
    let stripped = match raw_stem.rfind('.') {
        Some(idx) if idx > 0 => &raw_stem[..idx],
        _ => raw_stem.as_str(),
    };
    let mut clean_stem = String::new();
    for ch in stripped.chars() {
        if !ch.is_control()
            && !matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            clean_stem.push(ch);
            if clean_stem.chars().count() >= 48 {
                break;
            }
        }
    }
    let trimmed = clean_stem.trim_matches(|c: char| c.is_whitespace() || c == '.');
    let base = if trimmed.is_empty() { "clip" } else { trimmed };
    let candidate = format!("{}_{}_{}.wav", base, std::process::id(), seq);
    validate_filename(&candidate)
        .unwrap_or_else(|_| format!("clip_{}_{}.wav", std::process::id(), seq))
}

fn write_managed_clip_temp_file(
    base_dir: &Path,
    wav_bytes: &[u8],
    suggested_name: Option<&str>,
) -> Option<PathBuf> {
    fs::create_dir_all(base_dir).ok()?;
    let seq = AUDIO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = sanitize_clip_temp_filename(suggested_name, seq);
    let final_path = base_dir.join(file_name);
    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&final_path)?;
        f.write_all(wav_bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&final_path);
        return None;
    }
    Some(strip_verbatim_prefix(&final_path))
}

enum OsAudioClipboardData {
    WaveBytes(Vec<u8>),
    FilePath(PathBuf),
}

#[cfg(target_os = "windows")]
mod win_audio_clipboard {
    use std::ffi::c_void;
    use std::path::Path;
    use std::ptr;
    use std::thread;
    use std::time::Duration;

    use super::{
        build_dropfiles_wide, parse_first_dropfile_path, trim_riff_wave_heap_slack,
        OsAudioClipboardData, MAX_AUDIO_CLIP_BYTES,
    };

    const CF_WAVE: u32 = 12;
    const CF_HDROP: u32 = 15;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const OPEN_RETRIES: usize = 5;
    const OPEN_RETRY_DELAY_MS: u64 = 10;
    const MAX_DROP_BLOCK_BYTES: usize = 1024 * 1024;
    const HEAP_SLACK_BYTES: usize = 4096;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hWndNewOwner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(uFormat: u32, hMem: *mut c_void) -> *mut c_void;
        fn GetClipboardData(uFormat: u32) -> *mut c_void;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardSequenceNumber() -> u32;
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
                // SAFETY: Calling Win32 OpenClipboard with a null owner associates the handle
                // with the current task until CloseClipboard runs in Drop.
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

    fn alloc_global_copy(bytes: &[u8]) -> Option<*mut c_void> {
        if bytes.is_empty() {
            return None;
        }
        // SAFETY: GlobalAlloc returns null on allocation failure or a valid moveable HGLOBAL.
        let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) };
        if hmem.is_null() {
            return None;
        }
        // SAFETY: hmem is a newly allocated unlocked HGLOBAL of exact size `bytes.len()`.
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            unsafe {
                let _ = GlobalFree(hmem);
            }
            return None;
        }
        // SAFETY: `bytes` and `locked` do not overlap and both cover `bytes.len()` valid bytes.
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), locked as *mut u8, bytes.len());
            let _ = GlobalUnlock(hmem);
        }
        Some(hmem)
    }

    fn set_clipboard_format_bytes(format: u32, bytes: &[u8]) -> bool {
        let Some(hmem) = alloc_global_copy(bytes) else {
            return false;
        };
        // SAFETY: Clipboard is currently open via ClipboardGuard; on non-null return the OS
        // assumes ownership of `hmem`, whereas on null return we must free it ourselves.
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
        // SAFETY: `hmem` is owned by the OS clipboard while ClipboardGuard is alive; never freed.
        let size = unsafe { GlobalSize(hmem) };
        if size == 0 || size > max_bytes {
            return None;
        }
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            return None;
        }
        // SAFETY: `locked` points to `size` readable bytes until GlobalUnlock.
        let copied = unsafe {
            let slice = std::slice::from_raw_parts(locked as *const u8, size);
            let out = slice.to_vec();
            let _ = GlobalUnlock(hmem);
            out
        };
        Some(copied)
    }

    pub fn current_sequence_number() -> u32 {
        // SAFETY: Stateless Win32 query returning the global clipboard change counter.
        unsafe { GetClipboardSequenceNumber() }
    }

    pub fn set_audio_clipboard(wav_bytes: &[u8], temp_wav_path: Option<&Path>) -> (bool, u32) {
        let Some(_guard) = ClipboardGuard::open() else {
            return (false, current_sequence_number());
        };
        // SAFETY: Clipboard is open via `_guard`.
        if unsafe { EmptyClipboard() } == 0 {
            return (false, current_sequence_number());
        }
        let set_wave = set_clipboard_format_bytes(CF_WAVE, wav_bytes);
        let set_drop = match temp_wav_path {
            Some(path) => {
                let drop_bytes = build_dropfiles_wide(path);
                set_clipboard_format_bytes(CF_HDROP, &drop_bytes)
            }
            None => false,
        };
        // Capture sequence number while still holding the open clipboard handle.
        let seq = current_sequence_number();
        (set_wave || set_drop, seq)
    }

    pub fn read_external_audio_clipboard() -> Option<OsAudioClipboardData> {
        // Fast check without taking the global clipboard lock when neither format is present.
        // SAFETY: Stateless Win32 format availability queries.
        let has_wave = unsafe { IsClipboardFormatAvailable(CF_WAVE) } != 0;
        let has_drop = unsafe { IsClipboardFormatAvailable(CF_HDROP) } != 0;
        if !has_wave && !has_drop {
            return None;
        }

        let _guard = ClipboardGuard::open()?;
        if has_wave {
            // SAFETY: Clipboard is open; returned handle remains OS-owned.
            let h_wave = unsafe { GetClipboardData(CF_WAVE) };
            if let Some(mut raw) = read_global_bytes(
                h_wave,
                MAX_AUDIO_CLIP_BYTES.saturating_add(HEAP_SLACK_BYTES),
            ) {
                trim_riff_wave_heap_slack(&mut raw);
                if raw.len() <= MAX_AUDIO_CLIP_BYTES {
                    return Some(OsAudioClipboardData::WaveBytes(raw));
                }
            }
        }
        if has_drop {
            // SAFETY: Clipboard is open; returned handle remains OS-owned.
            let h_drop = unsafe { GetClipboardData(CF_HDROP) };
            if let Some(raw) = read_global_bytes(h_drop, MAX_DROP_BLOCK_BYTES) {
                if let Some(path) = parse_first_dropfile_path(&raw) {
                    return Some(OsAudioClipboardData::FilePath(path));
                }
            }
        }
        None
    }
}

#[cfg(not(target_os = "windows"))]
mod win_audio_clipboard {
    use std::path::Path;

    use super::OsAudioClipboardData;

    pub fn current_sequence_number() -> u32 {
        0
    }

    pub fn set_audio_clipboard(_wav_bytes: &[u8], _temp_wav_path: Option<&Path>) -> (bool, u32) {
        (false, 0)
    }

    pub fn read_external_audio_clipboard() -> Option<OsAudioClipboardData> {
        None
    }
}

fn try_decode_external_os_audio(data: OsAudioClipboardData) -> Option<Vec<u8>> {
    match data {
        OsAudioClipboardData::WaveBytes(raw_wav) => {
            let (info, _) = validate_audio_wav_clip(&raw_wav).ok()?;
            if !info.is_compressed && info.bits_per_sample == 16 && (1..=2).contains(&info.channels)
            {
                Some(raw_wav)
            } else {
                let pcm = decode_audio_to_wav_pcm("clipboard.wav", &raw_wav).ok()?;
                (pcm.len() <= MAX_AUDIO_CLIP_BYTES).then_some(pcm)
            }
        }
        OsAudioClipboardData::FilePath(path) => {
            if !is_supported_drop_audio_ext(&path) {
                return None;
            }
            let meta = fs::metadata(&path).ok()?;
            if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_AUDIO_CLIP_BYTES as u64 {
                return None;
            }
            let file = fs::File::open(&path).ok()?;
            let mut raw = Vec::with_capacity(meta.len() as usize);
            file.take(MAX_AUDIO_CLIP_BYTES as u64 + 1)
                .read_to_end(&mut raw)
                .ok()?;
            if raw.len() > MAX_AUDIO_CLIP_BYTES {
                return None;
            }
            let name = path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "clipboard.wav".to_string());
            let pcm = decode_audio_to_wav_pcm(&name, &raw).ok()?;
            (pcm.len() <= MAX_AUDIO_CLIP_BYTES).then_some(pcm)
        }
    }
}

fn encode_edited_audio_wav(
    wav_base64: &str,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    sample_rate: Option<u32>,
) -> AmeResult<Vec<u8>> {
    let wav_bytes = decode_base64_bounded(wav_base64, MAX_AUDIO_CLIP_BYTES)?;
    let (info, _) = validate_audio_wav_clip(&wav_bytes)?;
    let clean_rate = sample_rate.filter(|&r| r > 0);

    let can_passthrough = output_format == AudioOutputFormat::WavPcm16
        && channel_mode == AudioChannelMode::Keep
        && clean_rate.map_or(true, |r| r == info.sample_rate)
        && !info.is_compressed
        && info.bits_per_sample == 16
        && (1..=2).contains(&info.channels);

    if can_passthrough {
        Ok(wav_bytes)
    } else {
        convert_audio_bytes("clip.wav", &wav_bytes, output_format, channel_mode, clean_rate)
    }
}

fn prepare_bag_item_from_pcm_wav(
    pcm_wav: &[u8],
    bag_mode: BagCompressionMode,
    valid_name: &str,
) -> AmeResult<BagInsertItem> {
    let prepared = prepare_bag_entry_payload("clip.wav", pcm_wav, bag_mode)?;
    let stem_name = derive_bag_batch_stem(valid_name)?;
    Ok(BagInsertItem {
        stem_name,
        raw_data: prepared.raw_data,
        sample_rate: prepared.sample_rate,
        flags: prepared.flags,
        chunk_size: prepared.chunk_size,
    })
}

#[allow(clippy::too_many_arguments)]
fn insert_prepared_bag_item(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    item: BagInsertItem,
    policy: ConflictPolicy,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<MediaSaveResult> {
    let fallback_name = format!("{}.wav", item.stem_name);
    let transfer_result = bag_insert(
        state,
        parent,
        bag_name,
        idx_name,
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
    let saved_path = match parent {
        Location::Dir { path } => canonical_clean_path(Path::new(path))
            .join(bag_name)
            .to_string_lossy()
            .to_string(),
        Location::Mix { root_path, .. } => format!(
            "{} > {}",
            canonical_clean_path(Path::new(root_path)).to_string_lossy(),
            bag_name
        ),
        Location::Bag { .. } => bag_name.to_string(),
    };
    Ok(MediaSaveResult {
        saved_name,
        saved_path,
        transfer_result: Some(transfer_result),
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_wav_bytes_into_bag(
    state: &AppState,
    parent: &Location,
    bag_name: &str,
    idx_name: &str,
    pcm_wav: &[u8],
    bag_mode: BagCompressionMode,
    valid_name: &str,
    policy: ConflictPolicy,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
) -> AmeResult<MediaSaveResult> {
    let item = prepare_bag_item_from_pcm_wav(pcm_wav, bag_mode, valid_name)?;
    insert_prepared_bag_item(
        state,
        parent,
        bag_name,
        idx_name,
        item,
        policy,
        expected_dest_generation,
        source_pane_id,
    )
}

fn prepare_edited_bag_item(
    wav_base64: &str,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    sample_rate: Option<u32>,
    valid_name: &str,
) -> AmeResult<BagInsertItem> {
    // Convert via lossless PCM16 intermediate so IMA-ADPCM blocks are encoded only once.
    let pcm_wav = encode_edited_audio_wav(
        wav_base64,
        AudioOutputFormat::WavPcm16,
        channel_mode,
        sample_rate,
    )?;
    let bag_mode = match output_format {
        AudioOutputFormat::WavPcm16 => BagCompressionMode::Pcm16,
        AudioOutputFormat::WavImaAdpcm | AudioOutputFormat::AudImaAdpcm => {
            BagCompressionMode::ImaAdpcm
        }
    };
    prepare_bag_item_from_pcm_wav(&pcm_wav, bag_mode, valid_name)
}

#[tauri::command]
pub async fn copy_audio_clip_to_clipboard(
    app: AppHandle,
    wav_base64: String,
    suggested_name: Option<String>,
) -> AmeResult<AudioClipboardInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let wav_bytes = decode_base64_bounded(&wav_base64, MAX_AUDIO_CLIP_BYTES)?;
        let (info, duration_sec) = validate_audio_wav_clip(&wav_bytes)?;
        let size_bytes = wav_bytes.len() as u64;

        let clip_dir = env::temp_dir().join(AUDIO_CLIP_DIR_NAME);
        let temp_path =
            write_managed_clip_temp_file(&clip_dir, &wav_bytes, suggested_name.as_deref());
        let (copied_to_os, win_clip_seq) =
            win_audio_clipboard::set_audio_clipboard(&wav_bytes, temp_path.as_deref());

        let entry = AudioClipboardEntry {
            wav_bytes,
            sample_rate: info.sample_rate,
            channels: info.channels,
            duration_sec,
            temp_path: temp_path.clone(),
            win_clip_seq,
        };

        let state = app.state::<AppState>();
        let prev_temp = {
            let mut guard = state
                .audio_clipboard
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let prev = guard.replace(entry);
            prev.and_then(|old| old.temp_path)
        };
        if let Some(old_path) = prev_temp {
            if temp_path.as_deref() != Some(old_path.as_path()) {
                let _ = fs::remove_file(old_path);
            }
        }

        Ok(AudioClipboardInfo {
            has_clip: true,
            duration_sec,
            sample_rate: info.sample_rate,
            channels: info.channels,
            size_bytes,
            copied_to_os,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn read_audio_clip_from_clipboard(app: AppHandle) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let current_seq = win_audio_clipboard::current_sequence_number();
        let saved_seq = {
            let guard = state
                .audio_clipboard
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|e| e.win_clip_seq)
        };

        let should_probe_os = match saved_seq {
            None => true,
            Some(0) => true,
            Some(seq) => current_seq != seq,
        };

        if should_probe_os {
            if let Some(os_data) = win_audio_clipboard::read_external_audio_clipboard() {
                if let Some(pcm_wav) = try_decode_external_os_audio(os_data) {
                    return Ok(IpcResponse::new(pcm_wav));
                }
            }
        }

        let internal_bytes = {
            let guard = state
                .audio_clipboard
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|e| e.wav_bytes.clone())
        };

        match internal_bytes {
            Some(bytes) => Ok(IpcResponse::new(bytes)),
            None => Err(AmeError::NotFound(
                "No audio clip in clipboard.".to_string(),
            )),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_edited_audio_wav(
    app: AppHandle,
    wav_base64: String,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    sample_rate: Option<u32>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let valid_name = validate_filename(&dest.file_name)?;
        let policy = if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };
        let state = app.state::<AppState>();

        match dest.location {
            Location::Bag {
                parent,
                bag_name,
                idx_name,
            } => {
                let item = prepare_edited_bag_item(
                    &wav_base64,
                    output_format,
                    channel_mode,
                    sample_rate,
                    &valid_name,
                )?;
                insert_prepared_bag_item(
                    &state,
                    &parent,
                    &bag_name,
                    &idx_name,
                    item,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                )
            }
            dir_or_mix => {
                let encoded = encode_edited_audio_wav(
                    &wav_base64,
                    output_format,
                    channel_mode,
                    sample_rate,
                )?;
                save_single_output(
                    &state,
                    &encoded,
                    dir_or_mix,
                    valid_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "audioSaved",
                    AUDIO_EDIT_SAVE_OPTS,
                )
            }
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::audio::wav::encode_wav_pcm16;
    use crate::media::map::lzo::encode_base64;
    use crate::mix::hash::compute_id_ts;
    use crate::mix::writer::{create_empty_mix, MixWriteOptions};
    use crate::mix::MixGame;

    fn sample_pcm16_wav(sample_rate: u32, channels: u16, frames: usize) -> Vec<u8> {
        let mut samples = Vec::with_capacity(frames * channels as usize);
        for f in 0..frames {
            let v = (((f * 97) % 2000) as i32 - 1000) as i16;
            for _ in 0..channels {
                samples.push(v);
            }
        }
        encode_wav_pcm16(&samples, sample_rate, channels)
    }

    #[test]
    fn dropfiles_wide_header_terminator_and_roundtrip() {
        let p = Path::new(r"C:\Temp\ame-audio-clip\tank_clip.wav");
        let buf = build_dropfiles_wide(p);
        assert_eq!(u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]), 20);
        assert_eq!(i32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]), 0);
        assert_eq!(i32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]), 0);
        assert_eq!(u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]), 0);
        assert_eq!(u32::from_le_bytes([buf[16], buf[17], buf[18], buf[19]]), 1);
        assert_eq!(&buf[buf.len() - 4..], &[0, 0, 0, 0]);
        assert_eq!(parse_first_dropfile_path(&buf), Some(p.to_path_buf()));

        // Unicode path preserves UTF-16LE characters losslessly.
        let uni = PathBuf::from("C:\\Temp\\Caf\u{00E9}_\u{0416}.wav");
        let uni_buf = build_dropfiles_wide(&uni);
        assert_eq!(&uni_buf[uni_buf.len() - 4..], &[0, 0, 0, 0]);
        assert_eq!(parse_first_dropfile_path(&uni_buf), Some(uni));

        #[cfg(target_os = "windows")]
        {
            let verb = Path::new(r"\\?\C:\Temp\unit.wav");
            let verb_buf = build_dropfiles_wide(verb);
            assert_eq!(
                parse_first_dropfile_path(&verb_buf),
                Some(PathBuf::from(r"C:\Temp\unit.wav"))
            );
        }

        // Legacy ANSI DROPFILES (fWide = 0) with two paths returns only the first path.
        let mut ansi = Vec::new();
        ansi.extend_from_slice(&20u32.to_le_bytes());
        ansi.extend_from_slice(&[0u8; 16]);
        ansi.extend_from_slice(b"C:\\first.wav\0C:\\second.wav\0\0");
        assert_eq!(
            parse_first_dropfile_path(&ansi),
            Some(PathBuf::from(r"C:\first.wav"))
        );

        // Reject truncated or invalid header offsets.
        assert_eq!(parse_first_dropfile_path(&[0u8; 10]), None);
        let mut bad_off = vec![0u8; 24];
        bad_off[0..4].copy_from_slice(&12u32.to_le_bytes());
        assert_eq!(parse_first_dropfile_path(&bad_off), None);
        let mut oob_off = vec![0u8; 24];
        oob_off[0..4].copy_from_slice(&40u32.to_le_bytes());
        assert_eq!(parse_first_dropfile_path(&oob_off), None);
    }

    #[test]
    fn base64_and_wav_validation_enforce_format_and_size_cap() {
        let wav = sample_pcm16_wav(22_050, 1, 2205);
        let b64 = encode_base64(&wav);
        let with_uri = format!("data:audio/wav;base64,\r\n  {}\n", b64);
        let decoded = decode_base64_bounded(&with_uri, MAX_AUDIO_CLIP_BYTES).expect("decode uri");
        assert_eq!(decoded, wav);

        // Unpadded base64 also decodes cleanly.
        let unpadded = b64.trim_end_matches('=');
        assert_eq!(
            decode_base64_bounded(unpadded, MAX_AUDIO_CLIP_BYTES).expect("unpadded"),
            wav
        );

        let (info, dur_sec) = validate_audio_wav_clip(&decoded).expect("validate wav");
        assert_eq!(info.sample_rate, 22_050);
        assert_eq!(info.channels, 1);
        assert!((dur_sec - 0.1).abs() < 1e-6);

        // Trailing GlobalSize allocator slack trims back to exact RIFF size.
        let mut padded = wav.clone();
        padded.extend_from_slice(&[0u8; 16]);
        trim_riff_wave_heap_slack(&mut padded);
        assert_eq!(padded.len(), wav.len());

        // Size cap, invalid base64, and non-WAV bytes are rejected.
        assert!(decode_base64_bounded(&b64, wav.len() - 1).is_err());
        assert!(decode_base64_bounded("", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(decode_base64_bounded("A", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(decode_base64_bounded("Zm$v", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(decode_base64_bounded("Z=9v", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(decode_base64_bounded("AA==AA==", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(decode_base64_bounded("AA=", MAX_AUDIO_CLIP_BYTES).is_err());
        assert!(validate_audio_wav_clip(b"NOT_A_WAV_HEADER_123456").is_err());
        assert!(validate_audio_wav_clip(&wav[..20]).is_err());

        assert!(is_supported_drop_audio_ext(Path::new("boom.WAV")));
        assert!(is_supported_drop_audio_ext(Path::new("eva.aud")));
        assert!(is_supported_drop_audio_ext(Path::new("track.flac")));
        assert!(!is_supported_drop_audio_ext(Path::new("rules.ini")));
        assert!(!is_supported_drop_audio_ext(Path::new("noext")));
    }

    #[test]
    fn save_edited_audio_wav_roundtrips_disk_mix_and_bag_prep() {
        let dir = env::temp_dir().join(format!("ame-audio-edit-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let wav = sample_pcm16_wav(22_050, 1, 1024);
        let b64 = encode_base64(&wav);

        // Pass-through returns identical bytes when format/channels/rate already match.
        let passthrough = encode_edited_audio_wav(
            &b64,
            AudioOutputFormat::WavPcm16,
            AudioChannelMode::Keep,
            Some(22_050),
        )
        .expect("passthrough");
        assert_eq!(passthrough, wav);

        // Channel remix + resampling converts cleanly.
        let stereo_11k = encode_edited_audio_wav(
            &b64,
            AudioOutputFormat::WavPcm16,
            AudioChannelMode::Stereo,
            Some(11_025),
        )
        .expect("remix+resample");
        let stereo_info = inspect_audio_bytes("out.wav", &stereo_11k, None).expect("inspect stereo");
        assert_eq!(stereo_info.channels, 2);
        assert_eq!(stereo_info.sample_rate, 11_025);

        // AUD IMA-ADPCM conversion writes cleanly to disk and re-inspects as AUD.
        let aud_bytes = encode_edited_audio_wav(
            &b64,
            AudioOutputFormat::AudImaAdpcm,
            AudioChannelMode::Mono,
            Some(22_050),
        )
        .expect("aud encode");
        let disk_wav = dir.join("edited_clip.wav");
        let disk_aud = dir.join("edited_clip.aud");
        fs::write(&disk_wav, &passthrough).expect("write disk wav");
        fs::write(&disk_aud, &aud_bytes).expect("write disk aud");
        let disk_read = read_target_bytes(
            &MediaTarget::Disk {
                path: disk_wav.to_string_lossy().to_string(),
            },
            MAX_AUDIO_READ_BYTES,
        )
        .expect("read disk wav");
        assert_eq!(disk_read, wav);
        let aud_info = inspect_audio_bytes("edited_clip.aud", &aud_bytes, None).expect("inspect aud");
        assert_eq!(aud_info.sample_rate, 22_050);

        // Atomic MIX round-trip for edited WAV and AUD entries.
        let mix_path = dir.join("audio_test.mix");
        create_empty_mix(
            &mix_path,
            &MixWriteOptions {
                game: MixGame::Yr,
                encrypted: false,
                checksum: false,
                include_lmd: true,
            },
        )
        .expect("create mix");
        let ins = insert_into_mix(
            &mix_path,
            &[],
            vec![InsertSource::DiskFile {
                path: disk_wav.clone(),
                target_name: "edited_clip.wav".to_string(),
            }],
            ConflictPolicy::Overwrite,
            None,
        )
        .expect("insert into mix");
        assert_eq!(ins.status, "ok");
        assert_eq!(ins.transferred, 1);

        let mix_read = read_target_bytes(
            &MediaTarget::MixEntry {
                root_path: mix_path.to_string_lossy().to_string(),
                nested_chain: Vec::new(),
                entry_id: compute_id_ts("edited_clip.wav"),
                entry_name: "edited_clip.wav".to_string(),
            },
            MAX_AUDIO_READ_BYTES,
        )
        .expect("read mix wav");
        assert_eq!(mix_read, wav);

        // BAG preparation supports PCM16 and single-pass IMA-ADPCM cleanly.
        let bag_pcm = prepare_edited_bag_item(
            &b64,
            AudioOutputFormat::WavPcm16,
            AudioChannelMode::Keep,
            None,
            "edited_clip.wav",
        )
        .expect("bag pcm");
        assert_eq!(bag_pcm.sample_rate, 22_050);
        assert_eq!(bag_pcm.chunk_size, 0);
        let bag_ima = prepare_edited_bag_item(
            &b64,
            AudioOutputFormat::WavImaAdpcm,
            AudioChannelMode::Keep,
            None,
            "edited_clip.wav",
        )
        .expect("bag ima");
        assert_eq!(bag_ima.sample_rate, 22_050);
        assert_eq!(bag_ima.chunk_size, 512);

        // Managed temp clip writer strips traversal names and writes valid WAV bytes.
        let clip_dir = dir.join(AUDIO_CLIP_DIR_NAME);
        let clip_file =
            write_managed_clip_temp_file(&clip_dir, &wav, Some("../evil:clip?.wav"))
                .expect("write managed clip");
        assert!(clip_file.starts_with(&clip_dir));
        assert_eq!(fs::read(&clip_file).expect("read clip"), wav);

        let _ = fs::remove_dir_all(&dir);
    }
}
