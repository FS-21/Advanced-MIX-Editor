//! Tauri v2 IPC command and pure-Rust blank-file encoders for creating valid empty
//! or starter C&C assets (MIX, Text/INI, Palette, SHP, TMP, Image, Audio, VXL, HVA, Binary)
//! directly inside disk folders, MIX archives (including nested MIX), and BAG audio banks.

use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::audio::insert_wav_bytes_into_bag;
use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_single_output, OutputSaveOptions, SwapLockBehavior,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::audio::wav::encode_wav_pcm16;
use crate::media::audio::{
    convert_audio_bytes, AudioChannelMode, AudioOutputFormat, BagCompressionMode,
};
use crate::media::csf::encode_cp1252_lossy;
use crate::media::fnt::{create_blank_fnt_document, serialize_fnt, FntFormat};
use crate::media::hva::{write_hva, HvaDocument, IDENTITY_MATRIX_3X4};
use crate::media::images::encode_indexed_image;
use crate::media::pal::{encode_jasc_pal, encode_westwood_pal, parse_palette};
use crate::media::shp::{encode_shp, ShpDocument, ShpFormat, ShpFrame, ShpFrameCompression};
use crate::media::tmp::{
    encode_tmp, is_valid_isometric_block_size, TmpDocument, TmpTile, TmpVariant,
    MAX_ISO_BLOCK_HEIGHT, MAX_ISO_BLOCK_WIDTH, MIN_ISO_BLOCK_HEIGHT, MIN_ISO_BLOCK_WIDTH,
};
use crate::media::vxl::{write_vxl, VxlDocument, VxlSection};
use crate::media::{
    read_target_bytes, MediaSaveResult, MediaTarget, OutputImageFormat, PaletteInfo,
};
use crate::mix::writer::{create_empty_mix, MixWriteOptions};
use crate::mix::{Location, MixGame};
use crate::state::AppState;

const MAX_PALETTE_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEXT_INITIAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_SHP_DIM: u16 = 1024;
const MAX_SHP_FRAMES: u16 = 256;
const MAX_SHP_TOTAL_PIXELS: u64 = 64 * 1024 * 1024;
const MAX_TMP_GRID_DIM: u16 = 16;
const MAX_IMAGE_DIM: u16 = 4096;
const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const MIN_AUDIO_SAMPLE_RATE: u32 = 8_000;
const MAX_AUDIO_SAMPLE_RATE: u32 = 48_000;
const MIN_AUDIO_DURATION_MS: u32 = 50;
const MAX_AUDIO_DURATION_MS: u32 = 60_000;
const MAX_VXL_DIM: u8 = 128;
const MAX_HVA_FRAMES: u32 = 256;
const MAX_BINARY_BYTES: u32 = 16_777_216;

const CREATE_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Only audio files can be created inside .bag audio banks.",
    stage_prefix: "ame-create",
    swap_lock: SwapLockBehavior::ReturnResult,
};

static CREATE_MIX_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Specification of a blank or starter asset created by `create_blank_file`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BlankFileSpec {
    #[serde(rename_all = "camelCase")]
    Mix {
        game: MixGame,
        encrypted: bool,
        checksum: bool,
        include_lmd: bool,
    },
    #[serde(rename_all = "camelCase")]
    Text {
        encoding: String,
        line_ending: String,
        #[serde(default)]
        initial_text: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Palette {
        format: String,
        preset: String,
        #[serde(default)]
        palette_target: Option<MediaTarget>,
    },
    #[serde(rename_all = "camelCase")]
    Shp {
        format: String,
        width: u16,
        height: u16,
        frame_count: u16,
        fill_index: u8,
    },
    #[serde(rename_all = "camelCase")]
    Tmp {
        variant: String,
        grid_width: u16,
        grid_height: u16,
        fill_index: u8,
        #[serde(default)]
        block_width: Option<u32>,
        #[serde(default)]
        block_height: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    Image {
        format: String,
        width: u16,
        height: u16,
        fill_index: u8,
        palette_preset: String,
        #[serde(default)]
        palette_target: Option<MediaTarget>,
    },
    #[serde(rename_all = "camelCase")]
    Audio {
        format: String,
        sample_rate: u32,
        channels: u16,
        duration_ms: u32,
    },
    #[serde(rename_all = "camelCase")]
    Vxl {
        section_name: String,
        size_x: u8,
        size_y: u8,
        size_z: u8,
        normal_mode: u8,
        palette_preset: String,
        #[serde(default)]
        palette_target: Option<MediaTarget>,
    },
    #[serde(rename_all = "camelCase")]
    Hva {
        section_name: String,
        frame_count: u32,
    },
    #[serde(rename_all = "camelCase")]
    Fnt {
        format: String,
        font_width: u32,
        font_height: u32,
        #[serde(default = "default_true_fnt")]
        include_ascii_slots: bool,
    },
    #[serde(rename_all = "camelCase")]
    Binary { size_bytes: u32, fill_byte: u8 },
}

fn default_true_fnt() -> bool {
    true
}

fn validate_ascii_section_name(raw: &str) -> AmeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 15 {
        return Err(AmeError::InvalidName(
            "Section name must be 1 to 15 ASCII characters.".to_string(),
        ));
    }
    if !trimmed.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
        return Err(AmeError::InvalidName(
            "Section name must contain only printable ASCII characters.".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

fn build_preset_palette(preset: &str) -> AmeResult<[[u8; 3]; 256]> {
    match preset.trim().to_ascii_lowercase().as_str() {
        "black" => Ok([[0, 0, 0]; 256]),
        "grayscale" => {
            let mut pal = [[0u8; 3]; 256];
            for (i, slot) in pal.iter_mut().enumerate() {
                let v = i as u8;
                *slot = [v, v, v];
            }
            Ok(pal)
        }
        "rgb" => {
            let mut pal = [[0u8; 3]; 256];
            pal[0] = [0, 0, 0];
            // Indices 1..=15 provide neutral grays.
            for i in 1..=15usize {
                let v = ((i * 255) / 16) as u8;
                pal[i] = [v, v, v];
            }
            // Indices 16..=31 provide a classic bright-to-dark red remap ramp.
            for i in 0..16usize {
                let v = (255usize.saturating_sub(i * 15)) as u8;
                pal[16 + i] = [v, (v / 8), (v / 8)];
            }
            // Indices 32..=247 form a uniform 6x6x6 RGB color cube (216 colors).
            const STEPS: [u8; 6] = [0, 51, 102, 153, 204, 255];
            let mut idx = 32usize;
            for &r in &STEPS {
                for &g in &STEPS {
                    for &b in &STEPS {
                        pal[idx] = [r, g, b];
                        idx += 1;
                    }
                }
            }
            // Indices 248..=255 provide crisp highlight grays up to pure white.
            for i in 0..8usize {
                let v = (180 + (i * 75) / 7) as u8;
                pal[248 + i] = [v, v, v];
            }
            Ok(pal)
        }
        other => Err(AmeError::InvalidName(format!(
            "Unsupported palette preset '{}'. Expected 'black', 'grayscale', or 'rgb'.",
            other
        ))),
    }
}

fn palette_info_to_rgb8_array(info: &PaletteInfo) -> [[u8; 3]; 256] {
    let mut out = [[0u8; 3]; 256];
    for (dst, src) in out.iter_mut().zip(info.colors_rgb8.iter()) {
        *dst = *src;
    }
    out
}

fn resolve_initial_palette(
    preset: &str,
    palette_target: Option<&MediaTarget>,
) -> AmeResult<[[u8; 3]; 256]> {
    if let Some(target) = palette_target {
        let bytes = read_target_bytes(target, MAX_PALETTE_READ_BYTES)?;
        let info = parse_palette(&bytes)?;
        return Ok(palette_info_to_rgb8_array(&info));
    }
    build_preset_palette(preset)
}

fn normalize_line_endings(text: &str, line_ending: &str) -> AmeResult<String> {
    let eol = match line_ending.trim().to_ascii_lowercase().as_str() {
        "crlf" => "\r\n",
        "lf" => "\n",
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported line ending '{}'. Expected 'crlf' or 'lf'.",
                other
            )));
        }
    };
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str(eol);
            }
            '\n' => out.push_str(eol),
            other => out.push(other),
        }
    }
    Ok(out)
}

fn encode_blank_mix(
    game: MixGame,
    encrypted: bool,
    checksum: bool,
    include_lmd: bool,
) -> AmeResult<Vec<u8>> {
    let seq = CREATE_MIX_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = env::temp_dir().join(format!(
        "ame-blank-mix-{}-{}.mix",
        std::process::id(),
        seq
    ));
    let _guard = TempFileGuard(tmp_path.clone());
    let opts = MixWriteOptions {
        game,
        encrypted,
        checksum,
        include_lmd,
    };
    create_empty_mix(&tmp_path, &opts)?;
    let bytes = fs::read(&tmp_path)?;
    Ok(bytes)
}

fn encode_blank_text(
    encoding: &str,
    line_ending: &str,
    initial_text: Option<&str>,
) -> AmeResult<Vec<u8>> {
    let enc = encoding.trim().to_ascii_lowercase();
    if enc != "cp1252" && enc != "utf8" {
        return Err(AmeError::UnsupportedFormat(format!(
            "Unsupported text encoding '{}'. Expected 'cp1252' or 'utf8'.",
            encoding
        )));
    }
    let raw = initial_text.unwrap_or("");
    if raw.len() > MAX_TEXT_INITIAL_BYTES {
        return Err(AmeError::InvalidPath(format!(
            "Initial text exceeds maximum allowed size ({MAX_TEXT_INITIAL_BYTES} bytes)."
        )));
    }
    let normalized = normalize_line_endings(raw, line_ending)?;
    if enc == "cp1252" {
        Ok(encode_cp1252_lossy(&normalized).0)
    } else {
        Ok(normalized.into_bytes())
    }
}

fn encode_blank_palette(
    format: &str,
    preset: &str,
    palette_target: Option<&MediaTarget>,
) -> AmeResult<Vec<u8>> {
    let colors = resolve_initial_palette(preset, palette_target)?;
    match format.trim().to_ascii_lowercase().as_str() {
        "westwood6" => Ok(encode_westwood_pal(&colors).to_vec()),
        "jasc" => Ok(encode_jasc_pal(&colors)),
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported palette format '{}'. Expected 'westwood6' or 'jasc'.",
            other
        ))),
    }
}

fn encode_blank_shp(
    format: &str,
    width: u16,
    height: u16,
    frame_count: u16,
    fill_index: u8,
) -> AmeResult<Vec<u8>> {
    if width == 0 || width > MAX_SHP_DIM || height == 0 || height > MAX_SHP_DIM {
        return Err(AmeError::InvalidPath(format!(
            "SHP dimensions must be within 1..={MAX_SHP_DIM} (got {width}x{height})."
        )));
    }
    if frame_count == 0 || frame_count > MAX_SHP_FRAMES {
        return Err(AmeError::InvalidPath(format!(
            "SHP frame count must be within 1..={MAX_SHP_FRAMES} (got {frame_count})."
        )));
    }
    let shp_format = match format.trim().to_ascii_lowercase().as_str() {
        "ts" => ShpFormat::Ts,
        "td" => ShpFormat::Td,
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported SHP format '{}'. Expected 'ts' or 'td'.",
                other
            )));
        }
    };

    let frame_pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| AmeError::DecodeError("SHP frame pixel count overflow.".to_string()))?;
    let total_pixels = (frame_pixels as u64)
        .checked_mul(frame_count as u64)
        .ok_or_else(|| AmeError::DecodeError("SHP total pixel count overflow.".to_string()))?;
    if (fill_index != 0 || shp_format == ShpFormat::Td) && total_pixels > MAX_SHP_TOTAL_PIXELS {
        return Err(AmeError::InvalidPath(format!(
            "SHP pixel allocation exceeds safety limit ({MAX_SHP_TOTAL_PIXELS} pixels)."
        )));
    }

    let mut frames = Vec::with_capacity(frame_count as usize);
    for _ in 0..frame_count {
        if fill_index == 0 {
            frames.push(ShpFrame::empty([0, 0, 0]));
        } else {
            frames.push(ShpFrame {
                cx: 0,
                cy: 0,
                cw: width,
                ch: height,
                compression: ShpFrameCompression::Raw,
                radar_color: [0, 0, 0],
                flags: 0,
                ref_frame: None,
                indices: vec![fill_index; frame_pixels],
            });
        }
    }

    let doc = ShpDocument {
        format: shp_format,
        width,
        height,
        frames,
    };
    encode_shp(&doc, shp_format, true, false, false, None)
}

fn encode_blank_tmp(
    variant: &str,
    grid_width: u16,
    grid_height: u16,
    fill_index: u8,
    custom_block_width: Option<u32>,
    custom_block_height: Option<u32>,
) -> AmeResult<Vec<u8>> {
    match variant.trim().to_ascii_lowercase().as_str() {
        "iso_ra2" | "iso_ts" | "iso_custom" => {
            if grid_width == 0
                || grid_width > MAX_TMP_GRID_DIM
                || grid_height == 0
                || grid_height > MAX_TMP_GRID_DIM
            {
                return Err(AmeError::InvalidPath(format!(
                    "Isometric TMP grid dimensions must be within 1..={MAX_TMP_GRID_DIM} (got {grid_width}x{grid_height})."
                )));
            }
            let norm_var = variant.trim().to_ascii_lowercase();
            let (tmp_variant, block_width, block_height) = match norm_var.as_str() {
                "iso_ra2" => (TmpVariant::Ra2, 60u32, 30u32),
                "iso_ts" => (TmpVariant::Ts, 48u32, 24u32),
                _ => {
                    let bw = custom_block_width.unwrap_or(96);
                    let bh = custom_block_height.unwrap_or(bw / 2);
                    if !is_valid_isometric_block_size(bw, bh) {
                        return Err(AmeError::InvalidPath(format!(
                            "Custom isometric TMP cell size ({bw}x{bh}) must be 2:1 within {MIN_ISO_BLOCK_WIDTH}x{MIN_ISO_BLOCK_HEIGHT}..={MAX_ISO_BLOCK_WIDTH}x{MAX_ISO_BLOCK_HEIGHT} with width divisible by 4."
                        )));
                    }
                    let tv = match (bw, bh) {
                        (48, 24) => TmpVariant::Ts,
                        (60, 30) => TmpVariant::Ra2,
                        _ => TmpVariant::Custom,
                    };
                    (tv, bw, bh)
                }
            };
            let half_bw = (block_width / 2) as i32;
            let half_bh = (block_height / 2) as i32;
            let base_pixels = ((block_width as usize) * (block_height as usize)) / 2;
            let slot_count = (grid_width as usize)
                .checked_mul(grid_height as usize)
                .ok_or_else(|| AmeError::DecodeError("TMP slot count overflow.".to_string()))?;

            let mut tiles = Vec::with_capacity(slot_count);
            for gy in 0..grid_height as i32 {
                for gx in 0..grid_width as i32 {
                    tiles.push(Some(TmpTile {
                        x: half_bw * (gx - gy),
                        y: half_bh * (gx + gy),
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
                        pixels: vec![fill_index; base_pixels],
                        z_data: None,
                        extra_pixels: None,
                        extra_z_data: None,
                    }));
                }
            }

            let doc = TmpDocument {
                variant: tmp_variant,
                blocks_x: grid_width as u32,
                blocks_y: grid_height as u32,
                block_width,
                block_height,
                tiles,
            };
            doc.compute_bounds()?;
            encode_tmp(&doc)
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported TMP variant '{}'. Expected 'iso_ra2', 'iso_ts', or 'iso_custom'.",
            other
        ))),
    }
}

fn encode_blank_image(
    format: &str,
    width: u16,
    height: u16,
    fill_index: u8,
    palette_preset: &str,
    palette_target: Option<&MediaTarget>,
) -> AmeResult<Vec<u8>> {
    if width == 0 || width > MAX_IMAGE_DIM || height == 0 || height > MAX_IMAGE_DIM {
        return Err(AmeError::InvalidPath(format!(
            "Image dimensions must be within 1..={MAX_IMAGE_DIM} (got {width}x{height})."
        )));
    }
    let total_pixels = (width as u64)
        .checked_mul(height as u64)
        .ok_or_else(|| AmeError::DecodeError("Image pixel count overflow.".to_string()))?;
    if total_pixels > MAX_IMAGE_PIXELS {
        return Err(AmeError::InvalidPath(format!(
            "Image pixel count ({total_pixels}) exceeds safety limit ({MAX_IMAGE_PIXELS})."
        )));
    }
    let out_fmt = match format.trim().to_ascii_lowercase().as_str() {
        "pcx" => OutputImageFormat::Pcx,
        "png" => OutputImageFormat::Png,
        "bmp" => OutputImageFormat::Bmp,
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported image format '{}'. Expected 'pcx', 'png', or 'bmp'.",
                other
            )));
        }
    };
    let palette = resolve_initial_palette(palette_preset, palette_target)?;
    let indices = vec![fill_index; total_pixels as usize];
    encode_indexed_image(
        width as u32,
        height as u32,
        &indices,
        &palette,
        out_fmt,
        fill_index == 0,
    )
}

fn parse_blank_audio_format(format: &str) -> AmeResult<AudioOutputFormat> {
    match format.trim().to_ascii_lowercase().as_str() {
        "wav_pcm16" => Ok(AudioOutputFormat::WavPcm16),
        "wav_ima" => Ok(AudioOutputFormat::WavImaAdpcm),
        "aud_ima" => Ok(AudioOutputFormat::AudImaAdpcm),
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported audio format '{}'. Expected 'wav_pcm16', 'wav_ima', or 'aud_ima'.",
            other
        ))),
    }
}

fn encode_silent_pcm16_wav(sample_rate: u32, channels: u16, duration_ms: u32) -> AmeResult<Vec<u8>> {
    if !(MIN_AUDIO_SAMPLE_RATE..=MAX_AUDIO_SAMPLE_RATE).contains(&sample_rate) {
        return Err(AmeError::InvalidPath(format!(
            "Audio sample rate must be within {MIN_AUDIO_SAMPLE_RATE}..={MAX_AUDIO_SAMPLE_RATE} Hz (got {sample_rate})."
        )));
    }
    if channels != 1 && channels != 2 {
        return Err(AmeError::InvalidPath(format!(
            "Audio channels must be 1 or 2 (got {channels})."
        )));
    }
    if !(MIN_AUDIO_DURATION_MS..=MAX_AUDIO_DURATION_MS).contains(&duration_ms) {
        return Err(AmeError::InvalidPath(format!(
            "Audio duration must be within {MIN_AUDIO_DURATION_MS}..={MAX_AUDIO_DURATION_MS} ms (got {duration_ms})."
        )));
    }
    let frames_u64 = (sample_rate as u64)
        .checked_mul(duration_ms as u64)
        .ok_or_else(|| AmeError::DecodeError("Audio frame count overflow.".to_string()))?
        / 1000;
    let frames = usize::try_from(frames_u64.max(1))
        .map_err(|_| AmeError::DecodeError("Audio frame count overflow.".to_string()))?;
    let total_samples = frames
        .checked_mul(channels as usize)
        .ok_or_else(|| AmeError::DecodeError("Audio sample count overflow.".to_string()))?;
    let samples = vec![0i16; total_samples];
    Ok(encode_wav_pcm16(&samples, sample_rate, channels))
}

fn encode_blank_audio(
    format: &str,
    sample_rate: u32,
    channels: u16,
    duration_ms: u32,
) -> AmeResult<Vec<u8>> {
    let out_fmt = parse_blank_audio_format(format)?;
    let pcm_wav = encode_silent_pcm16_wav(sample_rate, channels, duration_ms)?;
    if out_fmt == AudioOutputFormat::WavPcm16 {
        Ok(pcm_wav)
    } else {
        convert_audio_bytes(
            "blank.wav",
            &pcm_wav,
            out_fmt,
            AudioChannelMode::Keep,
            Some(sample_rate),
        )
    }
}

fn encode_blank_vxl(
    section_name: &str,
    size_x: u8,
    size_y: u8,
    size_z: u8,
    normal_mode: u8,
    palette_preset: &str,
    palette_target: Option<&MediaTarget>,
) -> AmeResult<Vec<u8>> {
    let clean_name = validate_ascii_section_name(section_name)?;
    if size_x == 0
        || size_x > MAX_VXL_DIM
        || size_y == 0
        || size_y > MAX_VXL_DIM
        || size_z == 0
        || size_z > MAX_VXL_DIM
    {
        return Err(AmeError::InvalidPath(format!(
            "VXL section dimensions must be within 1..={MAX_VXL_DIM} (got {size_x}x{size_y}x{size_z})."
        )));
    }
    if normal_mode != 2 && normal_mode != 4 {
        return Err(AmeError::InvalidPath(format!(
            "VXL normal mode must be 2 or 4 (got {normal_mode})."
        )));
    }

    let palette_rgb8 = resolve_initial_palette(palette_preset, palette_target)?;
    let raw_palette = encode_westwood_pal(&palette_rgb8);

    let sx = size_x as f32;
    let sy = size_y as f32;
    let sz = size_z as f32;
    let section = VxlSection {
        name: clean_name,
        unknown_1: 1,
        unknown_2: 0,
        size: [size_x, size_y, size_z],
        scale: 1.0,
        transform: IDENTITY_MATRIX_3X4,
        min_bounds: [-sx * 0.5, -sy * 0.5, 0.0],
        max_bounds: [sx * 0.5, sy * 0.5, sz],
        normal_type: normal_mode,
        voxels: Vec::new(),
        exposed_face_count: 0,
        out_of_range_normals: 0,
        min_occ: None,
        max_occ: None,
    };

    let doc = VxlDocument {
        palette_count: 1,
        num_limbs_header_2: 1,
        remap_start: 16,
        remap_end: 31,
        raw_palette,
        sections: vec![section],
        parse_warnings: Vec::new(),
    };
    write_vxl(&doc)
}

fn encode_blank_hva(section_name: &str, frame_count: u32) -> AmeResult<Vec<u8>> {
    let clean_name = validate_ascii_section_name(section_name)?;
    if frame_count == 0 || frame_count > MAX_HVA_FRAMES {
        return Err(AmeError::InvalidPath(format!(
            "HVA frame count must be within 1..={MAX_HVA_FRAMES} (got {frame_count})."
        )));
    }
    let doc = HvaDocument {
        header_id: String::new(),
        num_frames: frame_count,
        num_sections: 1,
        section_names: vec![clean_name],
        matrices: vec![IDENTITY_MATRIX_3X4; frame_count as usize],
    };
    write_hva(&doc)
}

fn encode_blank_fnt(
    format: &str,
    font_width: u32,
    font_height: u32,
    include_ascii_slots: bool,
) -> AmeResult<Vec<u8>> {
    let fmt = FntFormat::from_id(format)?;
    let doc = create_blank_fnt_document(fmt, font_width, font_height, include_ascii_slots)?;
    serialize_fnt(&doc)
}

fn encode_blank_binary(size_bytes: u32, fill_byte: u8) -> AmeResult<Vec<u8>> {
    if size_bytes > MAX_BINARY_BYTES {
        return Err(AmeError::InvalidPath(format!(
            "Binary file size ({size_bytes} bytes) exceeds maximum allowed ({MAX_BINARY_BYTES} bytes)."
        )));
    }
    Ok(vec![fill_byte; size_bytes as usize])
}

fn encode_blank_spec(spec: &BlankFileSpec) -> AmeResult<Vec<u8>> {
    match spec {
        BlankFileSpec::Mix {
            game,
            encrypted,
            checksum,
            include_lmd,
        } => encode_blank_mix(*game, *encrypted, *checksum, *include_lmd),
        BlankFileSpec::Text {
            encoding,
            line_ending,
            initial_text,
        } => encode_blank_text(encoding, line_ending, initial_text.as_deref()),
        BlankFileSpec::Palette {
            format,
            preset,
            palette_target,
        } => encode_blank_palette(format, preset, palette_target.as_ref()),
        BlankFileSpec::Shp {
            format,
            width,
            height,
            frame_count,
            fill_index,
        } => encode_blank_shp(format, *width, *height, *frame_count, *fill_index),
        BlankFileSpec::Tmp {
            variant,
            grid_width,
            grid_height,
            fill_index,
            block_width,
            block_height,
        } => encode_blank_tmp(
            variant,
            *grid_width,
            *grid_height,
            *fill_index,
            *block_width,
            *block_height,
        ),
        BlankFileSpec::Image {
            format,
            width,
            height,
            fill_index,
            palette_preset,
            palette_target,
        } => encode_blank_image(
            format,
            *width,
            *height,
            *fill_index,
            palette_preset,
            palette_target.as_ref(),
        ),
        BlankFileSpec::Audio {
            format,
            sample_rate,
            channels,
            duration_ms,
        } => encode_blank_audio(format, *sample_rate, *channels, *duration_ms),
        BlankFileSpec::Vxl {
            section_name,
            size_x,
            size_y,
            size_z,
            normal_mode,
            palette_preset,
            palette_target,
        } => encode_blank_vxl(
            section_name,
            *size_x,
            *size_y,
            *size_z,
            *normal_mode,
            palette_preset,
            palette_target.as_ref(),
        ),
        BlankFileSpec::Hva {
            section_name,
            frame_count,
        } => encode_blank_hva(section_name, *frame_count),
        BlankFileSpec::Fnt {
            format,
            font_width,
            font_height,
            include_ascii_slots,
        } => encode_blank_fnt(format, *font_width, *font_height, *include_ascii_slots),
        BlankFileSpec::Binary {
            size_bytes,
            fill_byte,
        } => encode_blank_binary(*size_bytes, *fill_byte),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_blank_file(
    app: AppHandle,
    dest_location: Location,
    file_name: String,
    spec: BlankFileSpec,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let valid_name = validate_filename(&file_name)?;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let state = app.state::<AppState>();

        if let Location::Bag {
            parent,
            bag_name,
            idx_name,
        } = dest_location
        {
            let BlankFileSpec::Audio {
                format,
                sample_rate,
                channels,
                duration_ms,
            } = spec
            else {
                return Err(AmeError::UnsupportedFormat(
                    CREATE_SAVE_OPTS.bag_unsupported_msg.to_string(),
                ));
            };
            let out_fmt = parse_blank_audio_format(&format)?;
            let pcm_wav = encode_silent_pcm16_wav(sample_rate, channels, duration_ms)?;
            let bag_mode = match out_fmt {
                AudioOutputFormat::WavPcm16 => BagCompressionMode::Pcm16,
                AudioOutputFormat::WavImaAdpcm | AudioOutputFormat::AudImaAdpcm => {
                    BagCompressionMode::ImaAdpcm
                }
            };
            return insert_wav_bytes_into_bag(
                &state,
                &parent,
                &bag_name,
                &idx_name,
                &pcm_wav,
                bag_mode,
                &valid_name,
                policy,
                expected_dest_generation,
                source_pane_id.as_deref(),
            );
        }

        let payload = encode_blank_spec(&spec)?;
        save_single_output(
            &state,
            &payload,
            dest_location,
            valid_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "blankFileCreated",
            CREATE_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::audio::inspect_audio_bytes;
    use crate::media::hva::parse_hva;
    use crate::media::images::inspect_image;
    use crate::media::shp::{parse_shp_td, parse_shp_ts};
    use crate::media::tmp::{parse_tmp, render_tmp_composite, TmpRenderOptions, TmpViewMode};
    use crate::media::vxl::parse_vxl;
    use crate::mix::reader::list_mix;

    #[test]
    fn blank_file_spec_serde_matches_camel_case_contract() {
        let cases = [
            r#"{"kind":"mix","game":"ra2","encrypted":false,"checksum":true,"includeLmd":true}"#,
            r#"{"kind":"text","encoding":"cp1252","lineEnding":"crlf","initialText":"[General]\n"}"#,
            r#"{"kind":"palette","format":"westwood6","preset":"rgb"}"#,
            r#"{"kind":"shp","format":"ts","width":32,"height":32,"frameCount":4,"fillIndex":0}"#,
            r#"{"kind":"tmp","variant":"iso_ra2","gridWidth":2,"gridHeight":2,"fillIndex":1}"#,
            r#"{"kind":"tmp","variant":"iso_custom","gridWidth":1,"gridHeight":2,"fillIndex":0,"blockWidth":96,"blockHeight":48}"#,
            r#"{"kind":"image","format":"pcx","width":60,"height":48,"fillIndex":0,"palettePreset":"grayscale"}"#,
            r#"{"kind":"audio","format":"wav_pcm16","sampleRate":22050,"channels":1,"durationMs":500}"#,
            r#"{"kind":"vxl","sectionName":"BODY","sizeX":16,"sizeY":16,"sizeZ":12,"normalMode":4,"palettePreset":"rgb"}"#,
            r#"{"kind":"hva","sectionName":"BODY","frameCount":8}"#,
            r#"{"kind":"binary","sizeBytes":64,"fillByte":0}"#,
        ];
        for raw in cases {
            let parsed: BlankFileSpec = serde_json::from_str(raw).expect(raw);
            let round = serde_json::to_string(&parsed).expect("serialize");
            assert!(round.contains("\"kind\""));
        }
    }

    #[test]
    fn blank_mix_text_palette_and_binary_roundtrip() {
        // MIX (TS/RA2 with LMD and TD plain)
        let mix_ts = encode_blank_spec(&BlankFileSpec::Mix {
            game: MixGame::Ra2,
            encrypted: false,
            checksum: true,
            include_lmd: true,
        })
        .expect("mix ts");
        let tmp_mix = env::temp_dir().join(format!(
            "ame-create-test-mix-{}.mix",
            std::process::id()
        ));
        let _guard = TempFileGuard(tmp_mix.clone());
        fs::write(&tmp_mix, &mix_ts).expect("write mix");
        let (meta, entries) = list_mix(&tmp_mix, &[], true).expect("list mix");
        assert_eq!(meta.checksum_valid, Some(true));
        assert!(entries.len() <= 1);

        let mix_td = encode_blank_spec(&BlankFileSpec::Mix {
            game: MixGame::Td,
            encrypted: false,
            checksum: false,
            include_lmd: false,
        })
        .expect("mix td");
        assert!(!mix_td.is_empty());

        // Text (empty and starter INI, UTF-8 without BOM and Windows-1252)
        let empty_txt = encode_blank_spec(&BlankFileSpec::Text {
            encoding: "utf8".to_string(),
            line_ending: "lf".to_string(),
            initial_text: None,
        })
        .expect("empty text");
        assert!(empty_txt.is_empty());

        let ini_cp = encode_blank_spec(&BlankFileSpec::Text {
            encoding: "cp1252".to_string(),
            line_ending: "crlf".to_string(),
            initial_text: Some("[General]\nName=Caf\u{00E9}\r\n".to_string()),
        })
        .expect("cp1252 text");
        assert!(!ini_cp.starts_with(&[0xEF, 0xBB, 0xBF]));
        assert!(ini_cp.ends_with(b"\r\n"));
        assert!(ini_cp.contains(&0xE9));

        // Palettes (all presets + builtin target, Westwood 6-bit and JASC)
        for preset in ["black", "grayscale", "rgb"] {
            let ww = encode_blank_spec(&BlankFileSpec::Palette {
                format: "westwood6".to_string(),
                preset: preset.to_string(),
                palette_target: None,
            })
            .expect("westwood pal");
            assert_eq!(ww.len(), 768);
            let info = parse_palette(&ww).expect("parse westwood pal");
            assert_eq!(info.entry_count, 256);

            let jasc = encode_blank_spec(&BlankFileSpec::Palette {
                format: "jasc".to_string(),
                preset: preset.to_string(),
                palette_target: None,
            })
            .expect("jasc pal");
            let jinfo = parse_palette(&jasc).expect("parse jasc pal");
            assert_eq!(jinfo.entry_count, 256);
        }

        let from_builtin = encode_blank_spec(&BlankFileSpec::Palette {
            format: "westwood6".to_string(),
            preset: "black".to_string(),
            palette_target: Some(MediaTarget::BuiltinPalette {
                id: "ra2/unittem.pal".to_string(),
            }),
        })
        .expect("copy builtin palette");
        assert_eq!(from_builtin.len(), 768);
        assert!(from_builtin.iter().any(|&b| b != 0));

        // Binary (empty and filled)
        assert!(encode_blank_spec(&BlankFileSpec::Binary {
            size_bytes: 0,
            fill_byte: 0xFF,
        })
        .expect("empty bin")
        .is_empty());
        let bin = encode_blank_spec(&BlankFileSpec::Binary {
            size_bytes: 128,
            fill_byte: 0xAA,
        })
        .expect("filled bin");
        assert_eq!(bin.len(), 128);
        assert!(bin.iter().all(|&b| b == 0xAA));
    }

    #[test]
    fn blank_shp_tmp_image_audio_vxl_and_hva_roundtrip() {
        // SHP TS and TD (transparent empty frames and filled frames)
        for fmt in ["ts", "td"] {
            for fill in [0u8, 12u8] {
                let bytes = encode_blank_spec(&BlankFileSpec::Shp {
                    format: fmt.to_string(),
                    width: 24,
                    height: 16,
                    frame_count: 3,
                    fill_index: fill,
                })
                .expect("encode shp");
                let parsed = if fmt == "ts" {
                    parse_shp_ts(&bytes).expect("parse shp ts")
                } else {
                    parse_shp_td(&bytes).expect("parse shp td")
                };
                assert_eq!(parsed.width, 24);
                assert_eq!(parsed.height, 16);
                assert_eq!(parsed.frames.len(), 3);
            }
        }

        // TMP isometric RA2, TS, and custom 2:1 sizes
        let pal = build_preset_palette("rgb").expect("rgb pal");
        for (variant, expected_var, bw, bh) in [
            ("iso_ra2", TmpVariant::Ra2, 60u32, 30u32),
            ("iso_ts", TmpVariant::Ts, 48u32, 24u32),
        ] {
            let bytes = encode_blank_spec(&BlankFileSpec::Tmp {
                variant: variant.to_string(),
                grid_width: 2,
                grid_height: 3,
                fill_index: 5,
                block_width: None,
                block_height: None,
            })
            .expect("encode iso tmp");
            let doc = parse_tmp(&bytes).expect("parse iso tmp");
            assert_eq!(doc.variant, expected_var);
            assert_eq!(doc.block_width, bw);
            assert_eq!(doc.block_height, bh);
            assert_eq!(doc.valid_tile_count(), 6);
            let comp = render_tmp_composite(&doc, Some(&pal), TmpViewMode::Normal, &TmpRenderOptions::default())
                .expect("render blank iso tmp");
            assert!(comp.width > 0 && comp.height > 0);
        }

        // Custom 2:1 isometric TMP sizes (including min 4x2, 96x48, 120x60, and canonical 48x24 fallback).
        for (bw, bh, expected_var) in [
            (4u32, 2u32, TmpVariant::Custom),
            (96u32, 48u32, TmpVariant::Custom),
            (120u32, 60u32, TmpVariant::Custom),
            (48u32, 24u32, TmpVariant::Ts),
            (60u32, 30u32, TmpVariant::Ra2),
        ] {
            let bytes = encode_blank_spec(&BlankFileSpec::Tmp {
                variant: "iso_custom".to_string(),
                grid_width: 1,
                grid_height: 2,
                fill_index: 3,
                block_width: Some(bw),
                block_height: Some(bh),
            })
            .expect("encode custom iso tmp");
            let doc = parse_tmp(&bytes).expect("parse custom iso tmp");
            assert_eq!(doc.variant, expected_var);
            assert_eq!(doc.block_width, bw);
            assert_eq!(doc.block_height, bh);
            assert_eq!(doc.valid_tile_count(), 2);
        }

        // Images (PCX, PNG, BMP)
        for (fmt, ext) in [("pcx", "blank.pcx"), ("png", "blank.png"), ("bmp", "blank.bmp")] {
            let bytes = encode_blank_spec(&BlankFileSpec::Image {
                format: fmt.to_string(),
                width: 32,
                height: 24,
                fill_index: 3,
                palette_preset: "grayscale".to_string(),
                palette_target: None,
            })
            .expect("encode image");
            let info = inspect_image(ext, &bytes).expect("inspect image");
            assert_eq!(info.width, 32);
            assert_eq!(info.height, 24);
            assert!(info.is_indexed);
        }

        // Audio (WAV PCM16, WAV IMA-ADPCM, Westwood AUD IMA-ADPCM)
        for (fmt, name, channels) in [
            ("wav_pcm16", "blank.wav", 1u16),
            ("wav_ima", "blank.wav", 2u16),
            ("aud_ima", "blank.aud", 1u16),
        ] {
            let bytes = encode_blank_spec(&BlankFileSpec::Audio {
                format: fmt.to_string(),
                sample_rate: 22_050,
                channels,
                duration_ms: 250,
            })
            .expect("encode audio");
            let info = inspect_audio_bytes(name, &bytes, None).expect("inspect audio");
            assert_eq!(info.sample_rate, 22_050);
            assert_eq!(info.channels, channels);
        }

        // VXL (RA2 mode 4 and TS mode 2)
        for normal_mode in [4u8, 2u8] {
            let bytes = encode_blank_spec(&BlankFileSpec::Vxl {
                section_name: "BODY".to_string(),
                size_x: 16,
                size_y: 20,
                size_z: 12,
                normal_mode,
                palette_preset: "rgb".to_string(),
                palette_target: None,
            })
            .expect("encode vxl");
            let doc = parse_vxl(&bytes).expect("parse vxl");
            assert_eq!(doc.sections.len(), 1);
            assert_eq!(doc.sections[0].name, "BODY");
            assert_eq!(doc.sections[0].size, [16, 20, 12]);
            assert_eq!(doc.sections[0].normal_type, normal_mode);
            assert_eq!(doc.sections[0].transform, IDENTITY_MATRIX_3X4);
            assert!(doc.embedded_palette_is_six_bit());
        }

        // HVA
        let hva_bytes = encode_blank_spec(&BlankFileSpec::Hva {
            section_name: "TURRET".to_string(),
            frame_count: 10,
        })
        .expect("encode hva");
        let hva = parse_hva(&hva_bytes).expect("parse hva");
        assert_eq!(hva.num_sections, 1);
        assert_eq!(hva.num_frames, 10);
        assert_eq!(hva.section_names, vec!["TURRET".to_string()]);
        assert_eq!(hva.matrix(9, 0), IDENTITY_MATRIX_3X4);
    }

    #[test]
    fn blank_file_caps_and_invalid_inputs_are_rejected() {
        assert!(encode_blank_spec(&BlankFileSpec::Shp {
            format: "ts".to_string(),
            width: 0,
            height: 16,
            frame_count: 1,
            fill_index: 0,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Shp {
            format: "ts".to_string(),
            width: 1025,
            height: 16,
            frame_count: 1,
            fill_index: 0,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Shp {
            format: "ts".to_string(),
            width: 16,
            height: 16,
            frame_count: 257,
            fill_index: 0,
        })
        .is_err());

        assert!(encode_blank_spec(&BlankFileSpec::Tmp {
            variant: "iso_ra2".to_string(),
            grid_width: 17,
            grid_height: 1,
            fill_index: 0,
            block_width: None,
            block_height: None,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Tmp {
            variant: "iso_custom".to_string(),
            grid_width: 1,
            grid_height: 1,
            fill_index: 0,
            block_width: Some(95),
            block_height: Some(48),
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Tmp {
            variant: "iso_custom".to_string(),
            grid_width: 16,
            grid_height: 16,
            fill_index: 0,
            block_width: Some(4096),
            block_height: Some(2048),
        })
        .is_err());
        for classic_var in ["classic_ra", "classic_td"] {
            assert!(encode_blank_spec(&BlankFileSpec::Tmp {
                variant: classic_var.to_string(),
                grid_width: 1,
                grid_height: 1,
                fill_index: 0,
                block_width: None,
                block_height: None,
            })
            .is_err());
        }

        assert!(encode_blank_spec(&BlankFileSpec::Image {
            format: "png".to_string(),
            width: 4097,
            height: 4,
            fill_index: 0,
            palette_preset: "black".to_string(),
            palette_target: None,
        })
        .is_err());

        assert!(encode_blank_spec(&BlankFileSpec::Audio {
            format: "wav_pcm16".to_string(),
            sample_rate: 4_000,
            channels: 1,
            duration_ms: 500,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Audio {
            format: "wav_pcm16".to_string(),
            sample_rate: 22_050,
            channels: 3,
            duration_ms: 500,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Audio {
            format: "wav_pcm16".to_string(),
            sample_rate: 22_050,
            channels: 1,
            duration_ms: 10,
        })
        .is_err());

        assert!(encode_blank_spec(&BlankFileSpec::Vxl {
            section_name: "TOO_LONG_SECTION".to_string(),
            size_x: 8,
            size_y: 8,
            size_z: 8,
            normal_mode: 4,
            palette_preset: "black".to_string(),
            palette_target: None,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Vxl {
            section_name: "BODY".to_string(),
            size_x: 129,
            size_y: 8,
            size_z: 8,
            normal_mode: 4,
            palette_preset: "black".to_string(),
            palette_target: None,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Vxl {
            section_name: "BODY".to_string(),
            size_x: 8,
            size_y: 8,
            size_z: 8,
            normal_mode: 3,
            palette_preset: "black".to_string(),
            palette_target: None,
        })
        .is_err());

        assert!(encode_blank_spec(&BlankFileSpec::Hva {
            section_name: "".to_string(),
            frame_count: 1,
        })
        .is_err());
        assert!(encode_blank_spec(&BlankFileSpec::Hva {
            section_name: "BODY".to_string(),
            frame_count: 257,
        })
        .is_err());

        assert!(encode_blank_spec(&BlankFileSpec::Binary {
            size_bytes: MAX_BINARY_BYTES + 1,
            fill_byte: 0,
        })
        .is_err());

        let fnt_json = r#"{"kind":"fnt","format":"bitfontUnicode","fontWidth":12,"fontHeight":16,"includeAsciiSlots":true}"#;
        let fnt_spec: BlankFileSpec = serde_json::from_str(fnt_json).expect("deserialize fnt spec");
        let fnt_bytes = encode_blank_spec(&fnt_spec).expect("encode blank fnt");
        assert!(fnt_bytes.starts_with(b"fonT"));
    }
}
