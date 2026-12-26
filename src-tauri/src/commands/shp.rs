use std::collections::HashSet;
use std::fs;
use std::io::Cursor;
use std::path::Path;

use image::codecs::bmp::BmpEncoder;
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, ExtendedColorType};
use serde::{Deserialize, Serialize};
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_batch_outputs, save_single_output, OutputSaveOptions,
    SwapLockBehavior,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::sanitize_extract_filename;
use crate::media::gif_enc::encode_gif_from_shp_frames;
use crate::media::images::{decode_image_rgba, encode_indexed_image, pack_rgba_parts};
use crate::media::quantize::apply_palette;
use crate::media::shp::{
    apply_remap_to_palette, build_shp_info, compute_radar_color, compute_tight_bbox,
    detect_and_parse_shp, encode_shp, render_shp_frame_rgba, ShpDocument, ShpFormat, ShpFrame,
    ShpFrameCompression, ShpInfo, ShpRenderOptions, ShpShadowMode,
};
use crate::media::shp_resize::{
    center_frame_indexed, collect_contiguous_sequence, fit_external_image_to_indexed,
    flip_frame_indexed, parse_sequence_filename, remap_indexed_frame, resize_canvas_indexed,
    resize_indexed_frame, shift_frame_indexed, CanvasAnchor, ColorKeyMode, ImageFitMode,
    ShpResizeAlgorithm,
};
use crate::media::video::encode_rgba_to_png;
use crate::media::wsa::parse_wsa;
use crate::media::{
    read_target_bytes, DecodedImage, ImageInfo, MediaSaveResult, MediaTarget, OutputImageFormat,
    PaletteApplyMode,
};
use crate::mix::reader::list_mix;
use crate::mix::Location;
use crate::state::{
    canonical_clean_path, normalize_root_key, strip_verbatim_prefix, AppState, ShpClipboardPayload,
    ShpSession,
};

const MAX_SHP_READ_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SHP_DIMENSION: u16 = 4096;
const MAX_SHP_FRAMES: usize = 65_535;
const MAX_GIF_EXPAND_FRAMES: usize = 4096;
const MAX_SHEET_DIMENSION: u32 = 16_384;

const SHP_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "SHP and image files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-shp",
    swap_lock: SwapLockBehavior::Error,
};

fn default_one() -> usize {
    1
}

fn default_true() -> bool {
    true
}

fn default_shadow_index() -> u8 {
    1
}

fn default_center_anchor() -> CanvasAnchor {
    CanvasAnchor::Center
}

fn default_nearest_alg() -> ShpResizeAlgorithm {
    ShpResizeAlgorithm::Nearest
}

fn default_redmean_mode() -> PaletteApplyMode {
    PaletteApplyMode::PerceptualRedmean
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShpSessionInfo {
    #[serde(flatten)]
    pub info: ShpInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedded_palette_rgb8: Option<Vec<[u8; 3]>>,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenShpSessionResponse {
    pub session_id: String,
    pub info: ShpSessionInfo,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShpClipboardSummary {
    pub width: u16,
    pub height: u16,
    pub frame_count: usize,
    pub has_shadows: bool,
    pub source_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportShpFramesResponse {
    pub exported_count: usize,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageSequenceInfo {
    pub anchor_name: String,
    pub stem: String,
    pub separator: String,
    pub digit_width: usize,
    pub ext: String,
    pub start_number: u32,
    pub end_number: u32,
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchConvertShpResponse {
    pub converted: usize,
    pub failed: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShpPaletteMode {
    DirectIndex,
    IndexSwap,
    Exact3dNeighborhood,
    PerceptualRedmean,
    RedmeanDither,
}

impl ShpPaletteMode {
    fn to_apply_mode(self) -> Option<PaletteApplyMode> {
        match self {
            ShpPaletteMode::DirectIndex => None,
            ShpPaletteMode::IndexSwap => Some(PaletteApplyMode::IndexSwap),
            ShpPaletteMode::Exact3dNeighborhood => Some(PaletteApplyMode::Exact3dNeighborhood),
            ShpPaletteMode::PerceptualRedmean => Some(PaletteApplyMode::PerceptualRedmean),
            ShpPaletteMode::RedmeanDither => Some(PaletteApplyMode::RedmeanDither),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpriteSheetSliceOptions {
    pub mode: String, // "tileSize" | "grid"
    #[serde(default)]
    pub tile_width: Option<u32>,
    #[serde(default)]
    pub tile_height: Option<u32>,
    #[serde(default)]
    pub columns: Option<u32>,
    #[serde(default)]
    pub rows: Option<u32>,
    #[serde(default)]
    pub padding: u32,
    #[serde(default)]
    pub max_frames: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ShpEditOp {
    #[serde(rename_all = "camelCase")]
    Reorder {
        #[serde(alias = "order", default)]
        new_order: Option<Vec<usize>>,
        #[serde(default)]
        from_indices: Option<Vec<usize>>,
        #[serde(default)]
        to_index: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Duplicate {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
        #[serde(default)]
        insert_after: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
    },
    #[serde(rename_all = "camelCase")]
    InsertEmpty {
        #[serde(alias = "index", default)]
        insert_at: usize,
        #[serde(default = "default_one")]
        count: usize,
    },
    #[serde(rename_all = "camelCase")]
    Shift {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
        dx: i32,
        dy: i32,
    },
    #[serde(rename_all = "camelCase")]
    Center {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
    },
    #[serde(rename_all = "camelCase")]
    Flip {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
        #[serde(default)]
        horizontal: bool,
        #[serde(default)]
        vertical: bool,
    },
    #[serde(rename_all = "camelCase")]
    SetRadarColor {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
        #[serde(alias = "color")]
        rgb: [u8; 3],
    },
    #[serde(rename_all = "camelCase")]
    AutoRadarColor {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
    },
    #[serde(rename_all = "camelCase")]
    AutoTrimCanvas {
        #[serde(default)]
        padding: u16,
    },
    #[serde(rename_all = "camelCase")]
    ResizeCanvas {
        width: u16,
        height: u16,
        #[serde(default = "default_center_anchor")]
        anchor: CanvasAnchor,
        #[serde(default)]
        offset_x: i32,
        #[serde(default)]
        offset_y: i32,
    },
    #[serde(rename_all = "camelCase")]
    ResizeImage {
        width: u16,
        height: u16,
        #[serde(alias = "alg", default = "default_nearest_alg")]
        algorithm: ShpResizeAlgorithm,
        #[serde(alias = "indices", default)]
        frame_indices: Option<Vec<usize>>,
        #[serde(default = "default_true")]
        preserve_zero: bool,
        #[serde(default = "default_true")]
        protect_remap_band: bool,
    },
    GenerateEmptyShadows,
    StripShadowHalf,
    #[serde(rename_all = "camelCase")]
    ConvertToShadowMask {
        #[serde(alias = "indices", default)]
        frame_indices: Vec<usize>,
        #[serde(default = "default_shadow_index")]
        shadow_index: u8,
    },
    #[serde(rename_all = "camelCase")]
    SwapPaletteIndex {
        #[serde(alias = "indices", default)]
        frame_indices: Option<Vec<usize>>,
        #[serde(alias = "fromIndex")]
        from: u8,
        #[serde(alias = "toIndex")]
        to: u8,
        #[serde(default)]
        replace_only: bool,
    },
    #[serde(rename_all = "camelCase")]
    RemapPalette {
        #[serde(alias = "indices", default)]
        frame_indices: Option<Vec<usize>>,
        #[serde(alias = "sourcePalette")]
        source_palette_rgb8: Vec<[u8; 3]>,
        #[serde(alias = "targetPalette")]
        target_palette_rgb8: Vec<[u8; 3]>,
        #[serde(alias = "applyMode", default = "default_redmean_mode")]
        mode: PaletteApplyMode,
        #[serde(default = "default_true")]
        preserve_zero: bool,
        #[serde(default = "default_true")]
        protect_remap_band: bool,
    },
    #[serde(rename_all = "camelCase")]
    SetFormat {
        format: ShpFormat,
    },
}

fn vec_to_palette(colors: &[[u8; 3]]) -> [[u8; 3]; 256] {
    let mut pal = [[0u8; 3]; 256];
    if colors.is_empty() {
        for (i, slot) in pal.iter_mut().enumerate() {
            let v = i as u8;
            *slot = [v, v, v];
        }
        return pal;
    }
    for (i, rgb) in colors.iter().take(256).enumerate() {
        pal[i] = *rgb;
    }
    pal
}

fn ensure_writable_format(fmt: ShpFormat) -> AmeResult<()> {
    if fmt == ShpFormat::Dune2 {
        return Err(AmeError::UnsupportedFormat(
            "Dune II SHP files are read-only and cannot be modified or saved directly. Export or convert to SHP (TS/RA2/YR) or SHP (TD/RA1) instead.".to_string(),
        ));
    }
    if fmt == ShpFormat::Wsa {
        return Err(AmeError::UnsupportedFormat(
            "WSA animations are read-only and cannot be modified or saved directly. Export frames as PNG, Sprite Sheet, or GIF instead.".to_string(),
        ));
    }
    Ok(())
}

fn build_session_info(session: &ShpSession) -> ShpSessionInfo {
    let info = build_shp_info(
        &session.doc,
        session.file_size,
        &session.file_name,
        session.game_hint.as_deref(),
    );
    ShpSessionInfo {
        info,
        embedded_palette_rgb8: session.embedded_palette.clone(),
        can_undo: !session.undo_stack.is_empty(),
        can_redo: !session.redo_stack.is_empty(),
    }
}

fn default_compression_for_format(fmt: ShpFormat) -> ShpFrameCompression {
    if fmt == ShpFormat::Td {
        ShpFrameCompression::Lcw
    } else {
        ShpFrameCompression::RleZero
    }
}

fn make_empty_frame() -> ShpFrame {
    ShpFrame::empty([0, 0, 0])
}

fn make_frame_from_canvas(full: &[u8], width: u16, height: u16, fmt: ShpFormat) -> ShpFrame {
    let compression = default_compression_for_format(fmt);
    let flags = if fmt == ShpFormat::Ts { 2 } else { 0 };
    let mut frame = ShpFrame::from_canvas(width, height, full, compression, [0, 0, 0], flags, None);
    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
        frame.cx = 0;
        frame.cy = 0;
        frame.cw = 0;
        frame.ch = 0;
        frame.indices.clear();
        frame.compression = ShpFrameCompression::Empty;
        frame.flags = 0;
    }
    frame
}

fn sync_frame_format_meta(frame: &mut ShpFrame, fmt: ShpFormat) {
    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
        frame.cx = 0;
        frame.cy = 0;
        frame.cw = 0;
        frame.ch = 0;
        frame.indices.clear();
        frame.compression = ShpFrameCompression::Empty;
        frame.flags = 0;
    } else {
        if frame.compression == ShpFrameCompression::Empty {
            frame.compression = default_compression_for_format(fmt);
        }
        if fmt == ShpFormat::Ts {
            frame.flags = if frame.compression == ShpFrameCompression::Raw {
                0
            } else {
                2
            };
        } else {
            frame.flags = 0;
        }
    }
}

fn set_frame_from_canvas_with_fmt(
    frame: &mut ShpFrame,
    width: u16,
    height: u16,
    full: &[u8],
    fmt: ShpFormat,
) {
    let was_empty = frame.compression == ShpFrameCompression::Empty;
    frame.set_from_canvas(width, height, full);
    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
        frame.cx = 0;
        frame.cy = 0;
        frame.cw = 0;
        frame.ch = 0;
        frame.indices.clear();
        frame.compression = ShpFrameCompression::Empty;
        frame.flags = 0;
    } else {
        if was_empty || frame.compression == ShpFrameCompression::Empty {
            frame.compression = default_compression_for_format(fmt);
        }
        sync_frame_format_meta(frame, fmt);
    }
}

fn retrim_subrect_in_place(frame: &mut ShpFrame, fmt: ShpFormat) {
    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
        sync_frame_format_meta(frame, fmt);
        return;
    }
    let (rx, ry, rw, rh) = compute_tight_bbox(&frame.indices, frame.cw, frame.ch);
    if rw == 0 || rh == 0 {
        frame.cx = 0;
        frame.cy = 0;
        frame.cw = 0;
        frame.ch = 0;
        frame.indices.clear();
        sync_frame_format_meta(frame, fmt);
        return;
    }
    if rx != 0 || ry != 0 || rw != frame.cw || rh != frame.ch {
        let old_w = frame.cw as usize;
        let new_w = rw as usize;
        let new_h = rh as usize;
        let mut trimmed = vec![0u8; new_w * new_h];
        for row in 0..new_h {
            let s = (ry as usize + row) * old_w + rx as usize;
            let d = row * new_w;
            if s >= frame.indices.len() {
                break;
            }
            let avail = (frame.indices.len() - s).min(new_w);
            trimmed[d..d + avail].copy_from_slice(&frame.indices[s..s + avail]);
        }
        frame.cx = frame.cx.saturating_add(rx);
        frame.cy = frame.cy.saturating_add(ry);
        frame.cw = rw;
        frame.ch = rh;
        frame.indices = trimmed;
    }
    sync_frame_format_meta(frame, fmt);
}

#[allow(clippy::too_many_arguments)]
fn resize_frame_canvas(
    frame: &mut ShpFrame,
    old_w: u16,
    old_h: u16,
    new_w: u16,
    new_h: u16,
    anchor: CanvasAnchor,
    offset_x: i32,
    offset_y: i32,
    fmt: ShpFormat,
) {
    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
        sync_frame_format_meta(frame, fmt);
        return;
    }
    let diff_x = new_w as i64 - old_w as i64;
    let diff_y = new_h as i64 - old_h as i64;
    let base_x = match anchor {
        CanvasAnchor::TopLeft | CanvasAnchor::MiddleLeft | CanvasAnchor::BottomLeft => 0,
        CanvasAnchor::TopCenter | CanvasAnchor::Center | CanvasAnchor::BottomCenter => {
            diff_x.div_euclid(2)
        }
        CanvasAnchor::TopRight | CanvasAnchor::MiddleRight | CanvasAnchor::BottomRight => diff_x,
    };
    let base_y = match anchor {
        CanvasAnchor::TopLeft | CanvasAnchor::TopCenter | CanvasAnchor::TopRight => 0,
        CanvasAnchor::MiddleLeft | CanvasAnchor::Center | CanvasAnchor::MiddleRight => {
            diff_y.div_euclid(2)
        }
        CanvasAnchor::BottomLeft | CanvasAnchor::BottomCenter | CanvasAnchor::BottomRight => diff_y,
    };
    let place_x = base_x + offset_x as i64;
    let place_y = base_y + offset_y as i64;
    let src_in_bounds = frame.cx as i64 + frame.cw as i64 <= old_w as i64
        && frame.cy as i64 + frame.ch as i64 <= old_h as i64;
    let dst_x = frame.cx as i64 + place_x;
    let dst_y = frame.cy as i64 + place_y;
    if src_in_bounds
        && dst_x >= 0
        && dst_y >= 0
        && dst_x + frame.cw as i64 <= new_w as i64
        && dst_y + frame.ch as i64 <= new_h as i64
    {
        frame.cx = dst_x as u16;
        frame.cy = dst_y as u16;
        sync_frame_format_meta(frame, fmt);
    } else {
        let full = frame.expand_canvas(old_w, old_h);
        let resized =
            resize_canvas_indexed(&full, old_w, old_h, new_w, new_h, anchor, offset_x, offset_y);
        set_frame_from_canvas_with_fmt(frame, new_w, new_h, &resized, fmt);
    }
}

fn validate_dims(width: u16, height: u16) -> AmeResult<()> {
    if width == 0 || height == 0 || width > MAX_SHP_DIMENSION || height > MAX_SHP_DIMENSION {
        return Err(AmeError::InvalidName(format!(
            "SHP canvas dimensions {}x{} must be within 1..={}.",
            width, height, MAX_SHP_DIMENSION
        )));
    }
    Ok(())
}

fn normalize_selected_indices(raw: &[usize], total: usize) -> Vec<usize> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for &idx in raw {
        if idx < total && seen.insert(idx) {
            out.push(idx);
        }
    }
    out
}

fn normalize_export_indices(raw: &[usize], total: usize) -> AmeResult<Vec<usize>> {
    if total == 0 {
        return Err(AmeError::InvalidName("SHP contains no frames.".to_string()));
    }
    let indices: Vec<usize> = if raw.is_empty() {
        (0..total).collect()
    } else {
        raw.iter().copied().filter(|&i| i < total).collect()
    };
    if indices.is_empty() {
        return Err(AmeError::InvalidName(
            "No valid SHP frame indices selected.".to_string(),
        ));
    }
    Ok(indices)
}

fn ext_for_image_format(fmt: OutputImageFormat) -> &'static str {
    match fmt {
        OutputImageFormat::Png => "png",
        OutputImageFormat::Pcx => "pcx",
        OutputImageFormat::Bmp => "bmp",
    }
}

fn encode_rgba_by_format(
    width: u32,
    height: u32,
    rgba: &[u8],
    format: OutputImageFormat,
    fallback_pal: &[[u8; 3]; 256],
    transparent_zero: bool,
) -> AmeResult<Vec<u8>> {
    match format {
        OutputImageFormat::Png => encode_rgba_to_png(rgba, width, height),
        OutputImageFormat::Bmp => {
            let mut out = Vec::new();
            let mut enc = BmpEncoder::new(&mut out);
            enc.encode(rgba, width, height, ExtendedColorType::Rgba8)
                .map_err(|e| AmeError::DecodeError(format!("BMP encode error: {e}")))?;
            Ok(out)
        }
        OutputImageFormat::Pcx => {
            let decoded = DecodedImage {
                info: ImageInfo {
                    format: "RGBA".to_string(),
                    width,
                    height,
                    is_indexed: false,
                    has_alpha: transparent_zero,
                    has_embedded_palette: false,
                    unique_colors: None,
                    bpp: 32,
                    is_svg: false,
                    svg_text: None,
                },
                rgba: rgba.to_vec(),
                indexed: None,
                palette: None,
            };
            let (indices, _) = apply_palette(
                &decoded,
                fallback_pal,
                PaletteApplyMode::PerceptualRedmean,
                transparent_zero,
                false,
            );
            encode_indexed_image(
                width,
                height,
                &indices,
                fallback_pal,
                OutputImageFormat::Pcx,
                transparent_zero,
            )
        }
    }
}

struct LoadedSourceFrame {
    width: u16,
    height: u16,
    rgba: Vec<u8>,
    indexed: Option<(Vec<u8>, [[u8; 3]; 256])>,
}

fn load_source_image_frames(
    target: &MediaTarget,
    expand_gif: bool,
) -> AmeResult<Vec<LoadedSourceFrame>> {
    let name = target.display_name();
    let bytes = read_target_bytes(target, MAX_SHP_READ_BYTES)?;
    let is_gif = bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a");

    if is_gif && expand_gif {
        let dec = GifDecoder::new(Cursor::new(&bytes))
            .map_err(|e| AmeError::DecodeError(format!("Failed to decode GIF '{name}': {e}")))?;
        let mut out = Vec::new();
        for frame_res in dec.into_frames() {
            if out.len() >= MAX_GIF_EXPAND_FRAMES {
                break;
            }
            let frame = frame_res.map_err(|e| {
                AmeError::DecodeError(format!("Failed to decode GIF frame in '{name}': {e}"))
            })?;
            let buf = frame.into_buffer();
            let w = u16::try_from(buf.width()).map_err(|_| {
                AmeError::DecodeError(format!("GIF frame width {} exceeds maximum.", buf.width()))
            })?;
            let h = u16::try_from(buf.height()).map_err(|_| {
                AmeError::DecodeError(format!("GIF frame height {} exceeds maximum.", buf.height()))
            })?;
            validate_dims(w, h)?;
            out.push(LoadedSourceFrame {
                width: w,
                height: h,
                rgba: buf.into_raw(),
                indexed: None,
            });
        }
        if !out.is_empty() {
            return Ok(out);
        }
    }

    let decoded = decode_image_rgba(&name, &bytes, false)?;
    let w = u16::try_from(decoded.info.width).map_err(|_| {
        AmeError::DecodeError(format!(
            "Image '{name}' width {} exceeds maximum SHP dimension.",
            decoded.info.width
        ))
    })?;
    let h = u16::try_from(decoded.info.height).map_err(|_| {
        AmeError::DecodeError(format!(
            "Image '{name}' height {} exceeds maximum SHP dimension.",
            decoded.info.height
        ))
    })?;
    validate_dims(w, h)?;
    let indexed = match (decoded.indexed, decoded.palette) {
        (Some(idx), Some(pal)) => Some((idx, pal)),
        _ => None,
    };
    Ok(vec![LoadedSourceFrame {
        width: w,
        height: h,
        rgba: decoded.rgba,
        indexed,
    }])
}

fn slice_sprite_sheet_frame(
    src: &LoadedSourceFrame,
    spec: &SpriteSheetSliceOptions,
) -> AmeResult<Vec<LoadedSourceFrame>> {
    let sw = src.width as u32;
    let sh = src.height as u32;
    let pad = spec.padding;

    let (tw, th, cols, rows) = if spec.mode.eq_ignore_ascii_case("grid") {
        let cols = spec.columns.unwrap_or(1).max(1);
        let rows = spec.rows.unwrap_or(1).max(1);
        let avail_w = sw.saturating_sub(pad.saturating_mul(cols.saturating_sub(1)));
        let avail_h = sh.saturating_sub(pad.saturating_mul(rows.saturating_sub(1)));
        let tw = avail_w / cols;
        let th = avail_h / rows;
        if tw == 0 || th == 0 {
            return Err(AmeError::InvalidName(
                "Sprite sheet grid dimensions exceed source image size.".to_string(),
            ));
        }
        (tw, th, cols, rows)
    } else {
        let tw = spec.tile_width.unwrap_or(sw).max(1);
        let th = spec.tile_height.unwrap_or(sh).max(1);
        if tw > sw || th > sh {
            return Err(AmeError::InvalidName(format!(
                "Tile size {}x{} exceeds source image size {}x{}.",
                tw, th, sw, sh
            )));
        }
        let step_x = tw.saturating_add(pad).max(1);
        let step_y = th.saturating_add(pad).max(1);
        let cols = (sw.saturating_add(pad)) / step_x;
        let rows = (sh.saturating_add(pad)) / step_y;
        (tw, th, cols.max(1), rows.max(1))
    };

    let tw_u16 = u16::try_from(tw).map_err(|_| {
        AmeError::InvalidName(format!("Tile width {} exceeds maximum SHP dimension.", tw))
    })?;
    let th_u16 = u16::try_from(th).map_err(|_| {
        AmeError::InvalidName(format!("Tile height {} exceeds maximum SHP dimension.", th))
    })?;
    validate_dims(tw_u16, th_u16)?;

    let total_tiles = (cols as usize)
        .saturating_mul(rows as usize)
        .min(spec.max_frames.unwrap_or(MAX_SHP_FRAMES))
        .min(MAX_SHP_FRAMES);
    let mut tiles = Vec::with_capacity(total_tiles);
    let step_x = tw.saturating_add(pad);
    let step_y = th.saturating_add(pad);

    for r in 0..rows {
        for c in 0..cols {
            if tiles.len() >= total_tiles {
                break;
            }
            let ox = c.saturating_mul(step_x);
            let oy = r.saturating_mul(step_y);
            if ox.saturating_add(tw) > sw || oy.saturating_add(th) > sh {
                continue;
            }
            let mut tile_rgba = vec![0u8; (tw as usize) * (th as usize) * 4];
            for y in 0..th {
                let src_row = ((oy + y) * sw + ox) as usize * 4;
                let dst_row = (y * tw) as usize * 4;
                let row_bytes = (tw as usize) * 4;
                tile_rgba[dst_row..dst_row + row_bytes]
                    .copy_from_slice(&src.rgba[src_row..src_row + row_bytes]);
            }
            let tile_indexed = src.indexed.as_ref().map(|(src_idx, pal)| {
                let mut sub = vec![0u8; (tw as usize) * (th as usize)];
                for y in 0..th {
                    let src_row = ((oy + y) * sw + ox) as usize;
                    let dst_row = (y * tw) as usize;
                    sub[dst_row..dst_row + (tw as usize)]
                        .copy_from_slice(&src_idx[src_row..src_row + (tw as usize)]);
                }
                (sub, *pal)
            });
            tiles.push(LoadedSourceFrame {
                width: tw_u16,
                height: th_u16,
                rgba: tile_rgba,
                indexed: tile_indexed,
            });
        }
    }

    if tiles.is_empty() {
        return Err(AmeError::InvalidName(
            "No sprite sheet tiles could be extracted with the given settings.".to_string(),
        ));
    }
    Ok(tiles)
}

fn expand_doc_canvas_centered(doc: &mut ShpDocument, new_w: u16, new_h: u16) {
    if doc.width == new_w && doc.height == new_h {
        return;
    }
    let old_w = doc.width;
    let old_h = doc.height;
    let fmt = doc.format;
    for frame in &mut doc.frames {
        resize_frame_canvas(frame, old_w, old_h, new_w, new_h, CanvasAnchor::Center, 0, 0, fmt);
    }
    doc.width = new_w;
    doc.height = new_h;
}

fn downsample_rgba_nearest(src: &[u8], sw: u32, sh: u32, max_dim: u32) -> (u32, u32, Vec<u8>) {
    if sw == 0 || sh == 0 {
        return (1, 1, vec![0, 0, 0, 0]);
    }
    let cap = max_dim.clamp(8, 128);
    let (tw, th) = if sw <= cap && sh <= cap {
        (sw, sh)
    } else if sw >= sh {
        let th = ((sh as u64 * cap as u64 + (sw as u64 / 2)) / sw as u64).max(1) as u32;
        (cap, th)
    } else {
        let tw = ((sw as u64 * cap as u64 + (sh as u64 / 2)) / sh as u64).max(1) as u32;
        (tw, cap)
    };
    if tw == sw && th == sh {
        return (tw, th, src.to_vec());
    }
    let mut dst = vec![0u8; (tw as usize) * (th as usize) * 4];
    for y in 0..th {
        let sy = ((y as u64 * sh as u64) / th as u64).min((sh - 1) as u64) as usize;
        for x in 0..tw {
            let sx = ((x as u64 * sw as u64) / tw as u64).min((sw - 1) as u64) as usize;
            let si = (sy * sw as usize + sx) * 4;
            let di = (y as usize * tw as usize + x as usize) * 4;
            dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    (tw, th, dst)
}

fn adapt_clipboard_frame(
    src_frame: &ShpFrame,
    src_w: u16,
    src_h: u16,
    src_pal: &[[u8; 3]; 256],
    dst_w: u16,
    dst_h: u16,
    dst_pal: &[[u8; 3]; 256],
    fit_mode: ImageFitMode,
    resize_alg: ShpResizeAlgorithm,
    palette_mode: ShpPaletteMode,
    protect_remap_band: bool,
    target_fmt: ShpFormat,
) -> (u16, u16, ShpFrame) {
    // Fast path: identical dimensions keep compact sub-rect storage without expanding canvas.
    if src_w == dst_w && src_h == dst_h {
        let mut frame = src_frame.clone();
        if let Some(apply_mode) = palette_mode.to_apply_mode() {
            if frame.cw > 0 && frame.ch > 0 && !frame.indices.is_empty() {
                frame.indices = remap_indexed_frame(
                    &frame.indices,
                    src_pal,
                    dst_pal,
                    apply_mode,
                    true,
                    protect_remap_band,
                );
                retrim_subrect_in_place(&mut frame, target_fmt);
            } else {
                sync_frame_format_meta(&mut frame, target_fmt);
            }
        } else {
            sync_frame_format_meta(&mut frame, target_fmt);
        }
        return (dst_w, dst_h, frame);
    }

    // Optional palette remapping first while preserving transparency index 0.
    let expanded = src_frame.expand_canvas(src_w, src_h);
    let mut indices = if let Some(apply_mode) = palette_mode.to_apply_mode() {
        remap_indexed_frame(
            &expanded,
            src_pal,
            dst_pal,
            apply_mode,
            true,
            protect_remap_band,
        )
    } else {
        expanded
    };

    let pal_for_resize = if palette_mode == ShpPaletteMode::DirectIndex {
        src_pal
    } else {
        dst_pal
    };

    // Fit or resize to target dimensions.
    let (out_w, out_h) = if src_w == dst_w && src_h == dst_h {
        (dst_w, dst_h)
    } else {
        match fit_mode {
            ImageFitMode::Center => {
                indices = resize_canvas_indexed(
                    &indices,
                    src_w,
                    src_h,
                    dst_w,
                    dst_h,
                    CanvasAnchor::Center,
                    0,
                    0,
                );
                (dst_w, dst_h)
            }
            ImageFitMode::TopLeft | ImageFitMode::Crop => {
                indices = resize_canvas_indexed(
                    &indices,
                    src_w,
                    src_h,
                    dst_w,
                    dst_h,
                    CanvasAnchor::TopLeft,
                    0,
                    0,
                );
                (dst_w, dst_h)
            }
            ImageFitMode::ExpandCanvas => {
                let ow = dst_w.max(src_w);
                let oh = dst_h.max(src_h);
                indices = resize_canvas_indexed(
                    &indices,
                    src_w,
                    src_h,
                    ow,
                    oh,
                    CanvasAnchor::Center,
                    0,
                    0,
                );
                (ow, oh)
            }
            ImageFitMode::ScaleStretch => {
                indices = resize_indexed_frame(
                    &indices,
                    src_w,
                    src_h,
                    dst_w,
                    dst_h,
                    pal_for_resize,
                    resize_alg,
                    true,
                    protect_remap_band,
                );
                (dst_w, dst_h)
            }
            ImageFitMode::ScaleToFit => {
                let scale_x = dst_w as f64 / src_w.max(1) as f64;
                let scale_y = dst_h as f64 / src_h.max(1) as f64;
                let scale = scale_x.min(scale_y);
                let sw = ((src_w as f64 * scale).round() as u16).clamp(1, dst_w);
                let sh = ((src_h as f64 * scale).round() as u16).clamp(1, dst_h);
                let scaled = resize_indexed_frame(
                    &indices,
                    src_w,
                    src_h,
                    sw,
                    sh,
                    pal_for_resize,
                    resize_alg,
                    true,
                    protect_remap_band,
                );
                indices = resize_canvas_indexed(
                    &scaled,
                    sw,
                    sh,
                    dst_w,
                    dst_h,
                    CanvasAnchor::Center,
                    0,
                    0,
                );
                (dst_w, dst_h)
            }
        }
    };

    let mut frame = make_frame_from_canvas(&indices, out_w, out_h, target_fmt);
    frame.radar_color = src_frame.radar_color;
    (out_w, out_h, frame)
}

fn splice_frames(frames: &mut Vec<ShpFrame>, incoming: Vec<ShpFrame>, insert_at: usize, mode: &str) {
    let len = frames.len();
    match mode {
        "insertBefore" | "before" => {
            let pos = insert_at.min(len);
            frames.splice(pos..pos, incoming);
        }
        "replace" => {
            if len == 0 {
                frames.extend(incoming);
            } else {
                let pos = insert_at.min(len);
                let end = pos.saturating_add(incoming.len()).min(len);
                frames.splice(pos..end, incoming);
            }
        }
        _ => {
            // Default: insertAfter
            let pos = if len == 0 {
                0
            } else {
                insert_at.saturating_add(1).min(len)
            };
            frames.splice(pos..pos, incoming);
        }
    }
}

fn apply_edit_op(
    doc: &mut ShpDocument,
    op: ShpEditOp,
    pal_opt: Option<&[[u8; 3]; 256]>,
) -> AmeResult<()> {
    ensure_writable_format(doc.format)?;
    let fmt = doc.format;
    let w = doc.width;
    let h = doc.height;
    let n = doc.frames.len();

    match op {
        ShpEditOp::Reorder {
            new_order,
            from_indices,
            to_index,
        } => {
            if let Some(order) = new_order {
                if order.len() != n {
                    return Err(AmeError::InvalidName(format!(
                        "Reorder permutation length ({}) does not match frame count ({}).",
                        order.len(),
                        n
                    )));
                }
                let mut seen = vec![false; n];
                for &idx in &order {
                    if idx >= n || seen[idx] {
                        return Err(AmeError::InvalidName(
                            "Invalid frame reorder permutation.".to_string(),
                        ));
                    }
                    seen[idx] = true;
                }
                let old = std::mem::take(&mut doc.frames);
                let mut slots: Vec<Option<ShpFrame>> = old.into_iter().map(Some).collect();
                doc.frames = order
                    .into_iter()
                    .filter_map(|i| slots[i].take())
                    .collect();
            } else if let (Some(from_raw), Some(target_idx)) = (from_indices, to_index) {
                let mut moving = normalize_selected_indices(&from_raw, n);
                if moving.is_empty() {
                    return Ok(());
                }
                moving.sort_unstable();
                let moving_set: HashSet<usize> = moving.iter().copied().collect();
                let before_count = moving.iter().filter(|&&i| i < target_idx).count();
                let mut moved_frames = Vec::with_capacity(moving.len());
                let mut kept_frames = Vec::with_capacity(n - moving.len());
                for (i, f) in doc.frames.drain(..).enumerate() {
                    if moving_set.contains(&i) {
                        moved_frames.push(f);
                    } else {
                        kept_frames.push(f);
                    }
                }
                let insert_pos = target_idx.saturating_sub(before_count).min(kept_frames.len());
                kept_frames.splice(insert_pos..insert_pos, moved_frames);
                doc.frames = kept_frames;
            } else {
                return Err(AmeError::InvalidName(
                    "Reorder requires either newOrder or fromIndices + toIndex.".to_string(),
                ));
            }
        }
        ShpEditOp::Duplicate {
            frame_indices,
            insert_after,
        } => {
            let mut idxs = normalize_selected_indices(&frame_indices, n);
            if idxs.is_empty() {
                return Ok(());
            }
            idxs.sort_unstable();
            if n.saturating_add(idxs.len()) > MAX_SHP_FRAMES {
                return Err(AmeError::InvalidName(format!(
                    "SHP frame count cannot exceed {}.",
                    MAX_SHP_FRAMES
                )));
            }
            let clones: Vec<ShpFrame> = idxs.iter().map(|&i| doc.frames[i].clone()).collect();
            let pos = if insert_after.unwrap_or(true) {
                idxs.last().copied().unwrap_or(0) + 1
            } else {
                idxs.first().copied().unwrap_or(0)
            };
            doc.frames.splice(pos..pos, clones);
        }
        ShpEditOp::Delete { frame_indices } => {
            let idxs = normalize_selected_indices(&frame_indices, n);
            if idxs.is_empty() {
                return Ok(());
            }
            if idxs.len() >= n {
                return Err(AmeError::InvalidName(
                    "Cannot delete all frames from an SHP file (at least 1 frame must remain)."
                        .to_string(),
                ));
            }
            let del_set: HashSet<usize> = idxs.into_iter().collect();
            let mut i = 0usize;
            doc.frames.retain(|_| {
                let keep = !del_set.contains(&i);
                i += 1;
                keep
            });
        }
        ShpEditOp::InsertEmpty { insert_at, count } => {
            let cnt = count.clamp(1, 512);
            if n.saturating_add(cnt) > MAX_SHP_FRAMES {
                return Err(AmeError::InvalidName(format!(
                    "SHP frame count cannot exceed {}.",
                    MAX_SHP_FRAMES
                )));
            }
            let pos = insert_at.min(n);
            let empties = (0..cnt).map(|_| make_empty_frame()).collect::<Vec<_>>();
            doc.frames.splice(pos..pos, empties);
        }
        ShpEditOp::Shift {
            frame_indices,
            dx,
            dy,
        } => {
            for idx in normalize_selected_indices(&frame_indices, n) {
                let frame = &mut doc.frames[idx];
                if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                    continue;
                }
                let src_in_bounds = frame.cx as i64 + frame.cw as i64 <= w as i64
                    && frame.cy as i64 + frame.ch as i64 <= h as i64;
                let dst_x = frame.cx as i64 + dx as i64;
                let dst_y = frame.cy as i64 + dy as i64;
                if src_in_bounds
                    && dst_x >= 0
                    && dst_y >= 0
                    && dst_x + frame.cw as i64 <= w as i64
                    && dst_y + frame.ch as i64 <= h as i64
                {
                    frame.cx = dst_x as u16;
                    frame.cy = dst_y as u16;
                    sync_frame_format_meta(frame, fmt);
                } else {
                    let full = frame.expand_canvas(w, h);
                    let shifted = shift_frame_indexed(&full, w, h, dx, dy);
                    set_frame_from_canvas_with_fmt(frame, w, h, &shifted, fmt);
                }
            }
        }
        ShpEditOp::Center { frame_indices } => {
            for idx in normalize_selected_indices(&frame_indices, n) {
                let frame = &mut doc.frames[idx];
                if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                    continue;
                }
                let full = frame.expand_canvas(w, h);
                let centered = center_frame_indexed(&full, w, h);
                set_frame_from_canvas_with_fmt(frame, w, h, &centered, fmt);
            }
        }
        ShpEditOp::Flip {
            frame_indices,
            horizontal,
            vertical,
        } => {
            if !horizontal && !vertical {
                return Ok(());
            }
            for idx in normalize_selected_indices(&frame_indices, n) {
                let frame = &mut doc.frames[idx];
                if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                    continue;
                }
                let full = frame.expand_canvas(w, h);
                let flipped = flip_frame_indexed(&full, w, h, horizontal, vertical);
                set_frame_from_canvas_with_fmt(frame, w, h, &flipped, fmt);
            }
        }
        ShpEditOp::SetRadarColor { frame_indices, rgb } => {
            for idx in normalize_selected_indices(&frame_indices, n) {
                doc.frames[idx].radar_color = rgb;
            }
        }
        ShpEditOp::AutoRadarColor { frame_indices } => {
            let pal = pal_opt.ok_or_else(|| {
                AmeError::InvalidName("Palette is required to auto-compute radar color.".into())
            })?;
            let targets = if frame_indices.is_empty() {
                (0..n).collect()
            } else {
                normalize_selected_indices(&frame_indices, n)
            };
            for idx in targets {
                doc.frames[idx].radar_color = compute_radar_color(&doc.frames[idx].indices, pal);
            }
        }
        ShpEditOp::AutoTrimCanvas { padding } => {
            let mut min_x = u16::MAX;
            let mut min_y = u16::MAX;
            let mut max_x = 0u16;
            let mut max_y = 0u16;
            let mut any = false;
            for frame in &doc.frames {
                if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                    continue;
                }
                let (rx, ry, rw, rh) = compute_tight_bbox(&frame.indices, frame.cw, frame.ch);
                if rw > 0 && rh > 0 {
                    any = true;
                    let fx = frame.cx.saturating_add(rx);
                    let fy = frame.cy.saturating_add(ry);
                    min_x = min_x.min(fx);
                    min_y = min_y.min(fy);
                    max_x = max_x.max(fx.saturating_add(rw));
                    max_y = max_y.max(fy.saturating_add(rh));
                }
            }
            if !any {
                return Ok(());
            }
            let crop_x = min_x.saturating_sub(padding);
            let crop_y = min_y.saturating_sub(padding);
            let end_x = max_x.saturating_add(padding).min(w);
            let end_y = max_y.saturating_add(padding).min(h);
            let new_w = end_x.saturating_sub(crop_x).max(1);
            let new_h = end_y.saturating_sub(crop_y).max(1);
            if new_w == w && new_h == h {
                return Ok(());
            }
            let ox = -(crop_x as i32);
            let oy = -(crop_y as i32);
            for frame in &mut doc.frames {
                retrim_subrect_in_place(frame, fmt);
                resize_frame_canvas(frame, w, h, new_w, new_h, CanvasAnchor::TopLeft, ox, oy, fmt);
            }
            doc.width = new_w;
            doc.height = new_h;
        }
        ShpEditOp::ResizeCanvas {
            width,
            height,
            anchor,
            offset_x,
            offset_y,
        } => {
            validate_dims(width, height)?;
            for frame in &mut doc.frames {
                resize_frame_canvas(frame, w, h, width, height, anchor, offset_x, offset_y, fmt);
            }
            doc.width = width;
            doc.height = height;
        }
        ShpEditOp::ResizeImage {
            width,
            height,
            algorithm,
            frame_indices,
            preserve_zero,
            protect_remap_band,
        } => {
            validate_dims(width, height)?;
            let fallback_pal = vec_to_palette(&[]);
            let pal = pal_opt.unwrap_or(&fallback_pal);

            let selected_set: Option<HashSet<usize>> = frame_indices
                .as_deref()
                .map(|raw| normalize_selected_indices(raw, n).into_iter().collect());
            let resize_all = match &selected_set {
                None => true,
                Some(set) => set.is_empty() || set.len() == n,
            };

            if resize_all {
                for frame in &mut doc.frames {
                    if preserve_zero && (frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty()) {
                        sync_frame_format_meta(frame, fmt);
                        continue;
                    }
                    let full = frame.expand_canvas(w, h);
                    let resized = resize_indexed_frame(
                        &full,
                        w,
                        h,
                        width,
                        height,
                        pal,
                        algorithm,
                        preserve_zero,
                        protect_remap_band,
                    );
                    set_frame_from_canvas_with_fmt(frame, width, height, &resized, fmt);
                }
                doc.width = width;
                doc.height = height;
            } else if let Some(set) = selected_set {
                let out_w = w.max(width);
                let out_h = h.max(height);
                for (idx, frame) in doc.frames.iter_mut().enumerate() {
                    if set.contains(&idx) {
                        if preserve_zero
                            && (frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty())
                        {
                            sync_frame_format_meta(frame, fmt);
                            continue;
                        }
                        let full = frame.expand_canvas(w, h);
                        let resized = resize_indexed_frame(
                            &full,
                            w,
                            h,
                            width,
                            height,
                            pal,
                            algorithm,
                            preserve_zero,
                            protect_remap_band,
                        );
                        let final_buf = if width == out_w && height == out_h {
                            resized
                        } else {
                            resize_canvas_indexed(
                                &resized,
                                width,
                                height,
                                out_w,
                                out_h,
                                CanvasAnchor::Center,
                                0,
                                0,
                            )
                        };
                        set_frame_from_canvas_with_fmt(frame, out_w, out_h, &final_buf, fmt);
                    } else if w != out_w || h != out_h {
                        resize_frame_canvas(
                            frame,
                            w,
                            h,
                            out_w,
                            out_h,
                            CanvasAnchor::Center,
                            0,
                            0,
                            fmt,
                        );
                    }
                }
                doc.width = out_w;
                doc.height = out_h;
            }
        }
        ShpEditOp::GenerateEmptyShadows => {
            if n == 0 {
                return Ok(());
            }
            if n.saturating_mul(2) > MAX_SHP_FRAMES {
                return Err(AmeError::InvalidName(format!(
                    "Generating shadows would exceed maximum frame count ({}).",
                    MAX_SHP_FRAMES
                )));
            }
            let shadows = (0..n).map(|_| make_empty_frame()).collect::<Vec<_>>();
            doc.frames.extend(shadows);
        }
        ShpEditOp::StripShadowHalf => {
            if n < 2 || n % 2 != 0 {
                return Err(AmeError::InvalidName(
                    "Stripping shadow half requires an even number of frames (at least 2)."
                        .to_string(),
                ));
            }
            doc.frames.truncate(n / 2);
        }
        ShpEditOp::ConvertToShadowMask {
            frame_indices,
            shadow_index,
        } => {
            for idx in normalize_selected_indices(&frame_indices, n) {
                let frame = &mut doc.frames[idx];
                if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                    continue;
                }
                for px in &mut frame.indices {
                    if *px != 0 {
                        *px = shadow_index;
                    }
                }
                retrim_subrect_in_place(frame, fmt);
            }
        }
        ShpEditOp::SwapPaletteIndex {
            frame_indices,
            from,
            to,
            replace_only,
        } => {
            if from == to {
                return Ok(());
            }
            let targets = match frame_indices {
                Some(ref raw) if !raw.is_empty() => normalize_selected_indices(raw, n),
                _ => (0..n).collect(),
            };
            let touches_exterior_zero = from == 0 || (!replace_only && to == 0);
            for idx in targets {
                let frame = &mut doc.frames[idx];
                if touches_exterior_zero {
                    let mut full = frame.expand_canvas(w, h);
                    for px in &mut full {
                        if *px == from {
                            *px = to;
                        } else if !replace_only && *px == to {
                            *px = from;
                        }
                    }
                    set_frame_from_canvas_with_fmt(frame, w, h, &full, fmt);
                } else {
                    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                        continue;
                    }
                    for px in &mut frame.indices {
                        if *px == from {
                            *px = to;
                        } else if !replace_only && *px == to {
                            *px = from;
                        }
                    }
                    retrim_subrect_in_place(frame, fmt);
                }
            }
        }
        ShpEditOp::RemapPalette {
            frame_indices,
            source_palette_rgb8,
            target_palette_rgb8,
            mode,
            preserve_zero,
            protect_remap_band,
        } => {
            let src_pal = vec_to_palette(&source_palette_rgb8);
            let dst_pal = vec_to_palette(&target_palette_rgb8);
            let targets = match frame_indices {
                Some(ref raw) if !raw.is_empty() => normalize_selected_indices(raw, n),
                _ => (0..n).collect(),
            };
            for idx in targets {
                let frame = &mut doc.frames[idx];
                if preserve_zero {
                    if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                        continue;
                    }
                    frame.indices = remap_indexed_frame(
                        &frame.indices,
                        &src_pal,
                        &dst_pal,
                        mode,
                        true,
                        protect_remap_band,
                    );
                    retrim_subrect_in_place(frame, fmt);
                } else {
                    let full = frame.expand_canvas(w, h);
                    let remapped = remap_indexed_frame(
                        &full,
                        &src_pal,
                        &dst_pal,
                        mode,
                        false,
                        protect_remap_band,
                    );
                    set_frame_from_canvas_with_fmt(frame, w, h, &remapped, fmt);
                }
            }
        }
        ShpEditOp::SetFormat { format } => {
            ensure_writable_format(format)?;
            doc.format = format;
            for frame in &mut doc.frames {
                sync_frame_format_meta(frame, format);
            }
        }
    }

    Ok(())
}

// ============================================================================
// SHP Tauri IPC Commands
// ============================================================================

fn format_mix_location_identity_key(
    root_path: &str,
    nested_chain: &[crate::mix::NestedMixStep],
) -> String {
    let clean = canonical_clean_path(Path::new(root_path));
    let mut key = format!("mix:{}", normalize_root_key(&clean.to_string_lossy()));
    for step in nested_chain {
        key.push('|');
        key.push_str(&format!("{:08x}", step.id));
    }
    key
}

fn shp_location_identity_key(loc: &Location) -> Option<String> {
    match loc {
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
        } => Some(format_mix_location_identity_key(root_path, nested_chain)),
        Location::Bag { .. } => None,
    }
}

fn shp_target_parent_identity_key(target: &MediaTarget) -> Option<String> {
    match target {
        MediaTarget::Disk { path } => {
            let parent = Path::new(path).parent()?;
            let clean = canonical_clean_path(parent);
            Some(format!(
                "dir:{}",
                normalize_root_key(&clean.to_string_lossy())
            ))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            ..
        } => Some(format_mix_location_identity_key(root_path, nested_chain)),
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => None,
    }
}

fn should_update_shp_session_after_save(
    sess: &ShpSession,
    dest_location_key: Option<&str>,
    res: &MediaSaveResult,
) -> bool {
    if matches!(sess.doc.format, ShpFormat::Dune2 | ShpFormat::Wsa) {
        return false;
    }
    let committed = res
        .transfer_result
        .as_ref()
        .map_or(true, |tr| tr.status == "ok" && tr.transferred > 0);
    if !committed {
        return false;
    }
    let same_location = match (sess.source_location_key.as_deref(), dest_location_key) {
        (Some(src), Some(dst)) => src == dst,
        _ => false,
    };
    same_location && res.saved_name.eq_ignore_ascii_case(&sess.file_name)
}

#[tauri::command]
pub async fn open_shp_session(
    app: AppHandle,
    target: MediaTarget,
    game_hint: Option<String>,
) -> AmeResult<OpenShpSessionResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(target, MediaTarget::BuiltinPalette { .. }) {
            return Err(AmeError::UnsupportedFormat(
                "Built-in palettes cannot be opened as SHP sprites.".to_string(),
            ));
        }
        let state = app.state::<AppState>();
        let file_name = target.display_name();
        let source_location_key = shp_target_parent_identity_key(&target);
        let bytes = read_target_bytes(&target, MAX_SHP_READ_BYTES)?;
        let file_size = bytes.len() as u64;
        let is_wsa_ext = Path::new(&file_name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("wsa"))
            .unwrap_or(false);
        let (doc, embedded_palette) = if is_wsa_ext {
            match parse_wsa(&bytes) {
                Ok(parsed) => (parsed.doc, parsed.embedded_palette),
                Err(wsa_err) => match detect_and_parse_shp(&bytes) {
                    Ok(shp_doc) => (shp_doc, None),
                    Err(_) => return Err(wsa_err),
                },
            }
        } else {
            match detect_and_parse_shp(&bytes) {
                Ok(shp_doc) => (shp_doc, None),
                Err(shp_err) => match parse_wsa(&bytes) {
                    Ok(parsed) => (parsed.doc, parsed.embedded_palette),
                    Err(_) => return Err(shp_err),
                },
            }
        };

        let session = ShpSession {
            doc,
            file_size,
            file_name,
            source_location_key,
            game_hint,
            embedded_palette,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        };
        let info = build_session_info(&session);
        let session_id = state.insert_shp_session(session);
        Ok(OpenShpSessionResponse { session_id, info })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn close_shp_session(app: AppHandle, session_id: String) -> AmeResult<()> {
    let state = app.state::<AppState>();
    state.remove_shp_session(&session_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn render_shp_frame(
    app: AppHandle,
    session_id: String,
    frame_index: usize,
    palette_colors_rgb8: Vec<[u8; 3]>,
    transparent_zero: Option<bool>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: Option<ShpShadowMode>,
    bg_rgba: Option<[u8; 4]>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        if frame_index >= sess.doc.frames.len() {
            return Err(AmeError::InvalidName(format!(
                "Frame index {} out of range (0..{}).",
                frame_index,
                sess.doc.frames.len()
            )));
        }

        let pal = vec_to_palette(&palette_colors_rgb8);
        let opts = ShpRenderOptions {
            transparent_zero: transparent_zero.unwrap_or(true),
            remap_rgb,
            shadow_mode: shadow_mode.unwrap_or(ShpShadowMode::Normal),
            bg_rgba: bg_rgba.unwrap_or([0, 0, 0, 0]),
        };
        let rgba = render_shp_frame_rgba(&sess.doc, frame_index, &pal, &opts);
        let packed = pack_rgba_parts(
            sess.doc.width as u32,
            sess.doc.height as u32,
            true,
            opts.transparent_zero || opts.shadow_mode == ShpShadowMode::Composite,
            false,
            None,
            &rgba,
        );
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn pack_shp_frame_indices(canvas_w: u16, canvas_h: u16, frame: &ShpFrame) -> Vec<u8> {
    let is_empty = frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty();
    let (cx, cy, cw, ch) = if is_empty {
        (0u16, 0u16, 0u16, 0u16)
    } else {
        (frame.cx, frame.cy, frame.cw, frame.ch)
    };
    let payload_len = (cw as usize).saturating_mul(ch as usize);
    let mut out = Vec::with_capacity(12 + payload_len);
    out.extend_from_slice(&canvas_w.to_le_bytes());
    out.extend_from_slice(&canvas_h.to_le_bytes());
    out.extend_from_slice(&cx.to_le_bytes());
    out.extend_from_slice(&cy.to_le_bytes());
    out.extend_from_slice(&cw.to_le_bytes());
    out.extend_from_slice(&ch.to_le_bytes());
    if payload_len > 0 {
        let copy_len = payload_len.min(frame.indices.len());
        out.extend_from_slice(&frame.indices[..copy_len]);
        if copy_len < payload_len {
            out.resize(12 + payload_len, 0);
        }
    }
    out
}

#[tauri::command]
pub async fn get_shp_frame_indices(
    app: AppHandle,
    session_id: String,
    frame_index: usize,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        if frame_index >= sess.doc.frames.len() {
            return Err(AmeError::InvalidName(format!(
                "Frame index {} out of range (0..{}).",
                frame_index,
                sess.doc.frames.len()
            )));
        }
        let packed = pack_shp_frame_indices(
            sess.doc.width,
            sess.doc.height,
            &sess.doc.frames[frame_index],
        );
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn render_shp_thumbnails(
    app: AppHandle,
    session_id: String,
    start_index: Option<usize>,
    count: Option<usize>,
    thumb_size: Option<u32>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    transparent_zero: Option<bool>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: Option<ShpShadowMode>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        let total = sess.doc.frames.len();
        let start = start_index.unwrap_or(0).min(total);
        let limit = count.unwrap_or(64).clamp(0, 512);
        let end = start.saturating_add(limit).min(total);
        let max_dim = thumb_size.unwrap_or(48).clamp(8, 128);

        let pal = vec_to_palette(&palette_colors_rgb8);
        let opts = ShpRenderOptions {
            transparent_zero: transparent_zero.unwrap_or(true),
            remap_rgb,
            shadow_mode: shadow_mode.unwrap_or(ShpShadowMode::Normal),
            bg_rgba: [0, 0, 0, 0],
        };

        let sw = sess.doc.width as u32;
        let sh = sess.doc.height as u32;
        let actual_count = (end - start) as u32;
        let mut out = Vec::with_capacity(4 + (actual_count as usize) * (12 + (max_dim * max_dim * 4) as usize));
        out.extend_from_slice(&actual_count.to_le_bytes());

        for idx in start..end {
            let full_rgba = render_shp_frame_rgba(&sess.doc, idx, &pal, &opts);
            let (tw, th, thumb_rgba) = downsample_rgba_nearest(&full_rgba, sw, sh, max_dim);
            out.extend_from_slice(&(idx as u32).to_le_bytes());
            out.extend_from_slice(&tw.to_le_bytes());
            out.extend_from_slice(&th.to_le_bytes());
            out.extend_from_slice(&thumb_rgba);
        }

        Ok(IpcResponse::new(out))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn shp_clipboard_copy(
    app: AppHandle,
    session_id: String,
    frame_indices: Vec<usize>,
    include_paired_shadows: Option<bool>,
    source_palette_rgb8: Vec<[u8; 3]>,
    source_name: String,
) -> AmeResult<ShpClipboardSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        let total = sess.doc.frames.len();
        let idxs = normalize_selected_indices(&frame_indices, total);
        if idxs.is_empty() {
            return Err(AmeError::InvalidName(
                "No valid frames selected to copy.".to_string(),
            ));
        }

        let frames: Vec<ShpFrame> = idxs.iter().map(|&i| sess.doc.frames[i].clone()).collect();
        let want_shadows = include_paired_shadows.unwrap_or(false);
        let shadow_frames = if want_shadows && total >= 2 && total % 2 == 0 {
            let half = total / 2;
            if idxs.iter().all(|&i| i < half) {
                Some(
                    idxs.iter()
                        .map(|&i| sess.doc.frames[i + half].clone())
                        .collect(),
                )
            } else {
                None
            }
        } else {
            None
        };

        let summary = ShpClipboardSummary {
            width: sess.doc.width,
            height: sess.doc.height,
            frame_count: frames.len(),
            has_shadows: shadow_frames.is_some(),
            source_name: source_name.clone(),
        };

        let payload = ShpClipboardPayload {
            width: sess.doc.width,
            height: sess.doc.height,
            source_palette_rgb8: vec_to_palette(&source_palette_rgb8),
            source_name,
            frames,
            shadow_frames,
        };
        drop(sess);

        let mut clip_guard = state.shp_clipboard.lock().unwrap_or_else(|e| e.into_inner());
        *clip_guard = Some(payload);
        Ok(summary)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn shp_clipboard_info(app: AppHandle) -> AmeResult<Option<ShpClipboardSummary>> {
    let state = app.state::<AppState>();
    let guard = state.shp_clipboard.lock().unwrap_or_else(|e| e.into_inner());
    Ok(guard.as_ref().map(|c| ShpClipboardSummary {
        width: c.width,
        height: c.height,
        frame_count: c.frames.len(),
        has_shadows: c.shadow_frames.is_some(),
        source_name: c.source_name.clone(),
    }))
}

#[tauri::command]
pub fn shp_clipboard_clear(app: AppHandle) -> AmeResult<()> {
    let state = app.state::<AppState>();
    let mut guard = state.shp_clipboard.lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shp_clipboard_paste(
    app: AppHandle,
    session_id: String,
    insert_at: usize,
    mode: Option<String>,
    fit_mode: Option<ImageFitMode>,
    resize_alg: Option<ShpResizeAlgorithm>,
    palette_mode: Option<ShpPaletteMode>,
    target_palette_rgb8: Vec<[u8; 3]>,
    protect_remap_band: Option<bool>,
    paste_paired_shadows: Option<bool>,
) -> AmeResult<ShpSessionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let clip = {
            let guard = state.shp_clipboard.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone().ok_or_else(|| {
                AmeError::InvalidName("SHP frame clipboard is empty.".to_string())
            })?
        };

        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        ensure_writable_format(sess.doc.format)?;

        let fit = fit_mode.unwrap_or(ImageFitMode::Center);
        let alg = resize_alg.unwrap_or(ShpResizeAlgorithm::Nearest);
        let pmode = palette_mode.unwrap_or(ShpPaletteMode::DirectIndex);
        let dst_pal = vec_to_palette(&target_palette_rgb8);
        let protect = protect_remap_band.unwrap_or(true);
        let paste_mode = mode.as_deref().unwrap_or("insertAfter");
        let with_shadows = paste_paired_shadows.unwrap_or(false) && clip.shadow_frames.is_some();

        let add_count = clip.frames.len() * if with_shadows { 2 } else { 1 };
        if paste_mode != "replace" && sess.doc.frames.len().saturating_add(add_count) > MAX_SHP_FRAMES
        {
            return Err(AmeError::InvalidName(format!(
                "Pasting would exceed maximum SHP frame count ({}).",
                MAX_SHP_FRAMES
            )));
        }

        let target_w = sess.doc.width;
        let target_h = sess.doc.height;
        let target_fmt = sess.doc.format;
        let mut new_canvas_w = target_w;
        let mut new_canvas_h = target_h;

        let mut adapted_frames = Vec::with_capacity(clip.frames.len());
        for f in &clip.frames {
            let (ow, oh, af) = adapt_clipboard_frame(
                f,
                clip.width,
                clip.height,
                &clip.source_palette_rgb8,
                target_w,
                target_h,
                &dst_pal,
                fit,
                alg,
                pmode,
                protect,
                target_fmt,
            );
            new_canvas_w = new_canvas_w.max(ow);
            new_canvas_h = new_canvas_h.max(oh);
            adapted_frames.push(af);
        }

        let adapted_shadows = if with_shadows {
            let src_shadows = clip.shadow_frames.as_ref().unwrap();
            let mut out_s = Vec::with_capacity(src_shadows.len());
            for sf in src_shadows {
                let (ow, oh, asf) = adapt_clipboard_frame(
                    sf,
                    clip.width,
                    clip.height,
                    &clip.source_palette_rgb8,
                    target_w,
                    target_h,
                    &dst_pal,
                    fit,
                    alg,
                    ShpPaletteMode::DirectIndex,
                    false,
                    target_fmt,
                );
                new_canvas_w = new_canvas_w.max(ow);
                new_canvas_h = new_canvas_h.max(oh);
                out_s.push(asf);
            }
            Some(out_s)
        } else {
            None
        };

        sess.push_undo();
        if new_canvas_w != sess.doc.width || new_canvas_h != sess.doc.height {
            expand_doc_canvas_centered(&mut sess.doc, new_canvas_w, new_canvas_h);
        }

        if let Some(shadows) = adapted_shadows {
            let cur_len = sess.doc.frames.len();
            if cur_len >= 2 && cur_len % 2 == 0 {
                let half = cur_len / 2;
                let mut shadow_half = sess.doc.frames.split_off(half);
                let sprite_pos = insert_at.min(half.saturating_sub(1));
                splice_frames(&mut sess.doc.frames, adapted_frames, sprite_pos, paste_mode);
                splice_frames(&mut shadow_half, shadows, sprite_pos, paste_mode);
                sess.doc.frames.extend(shadow_half);
            } else {
                splice_frames(&mut sess.doc.frames, adapted_frames, insert_at, paste_mode);
                sess.doc.frames.extend(shadows);
            }
        } else {
            splice_frames(&mut sess.doc.frames, adapted_frames, insert_at, paste_mode);
        }

        Ok(build_session_info(&sess))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_shp_frames(
    app: AppHandle,
    session_id: String,
    frame_indices: Vec<usize>,
    format: Option<OutputImageFormat>,
    dest_location: Location,
    base_name: String,
    separator: Option<String>,
    indexed: Option<bool>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    transparent_zero: Option<bool>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: Option<ShpShadowMode>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<ExportShpFramesResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let doc = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            sess.doc.clone()
        };

        let indices = normalize_export_indices(&frame_indices, doc.frames.len())?;
        let img_fmt = format.unwrap_or(OutputImageFormat::Png);
        let ext = ext_for_image_format(img_fmt);
        let sep = separator.unwrap_or_else(|| " ".to_string());
        let stem = sanitize_extract_filename(base_name.trim());
        let stem = if stem.is_empty() {
            "frame".to_string()
        } else {
            stem
        };
        let want_indexed = indexed.unwrap_or(true);
        let transp0 = transparent_zero.unwrap_or(true);
        let smode = shadow_mode.unwrap_or(ShpShadowMode::Normal);
        let base_pal = vec_to_palette(&palette_colors_rgb8);
        let eff_pal = apply_remap_to_palette(&base_pal, remap_rgb);
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());

        let mut outputs: Vec<(String, Vec<u8>)> = Vec::with_capacity(indices.len());
        let render_opts = ShpRenderOptions {
            transparent_zero: transp0,
            remap_rgb,
            shadow_mode: smode,
            bg_rgba: [0, 0, 0, 0],
        };

        for idx in indices {
            let out_name = format!("{}{}{:04}.{}", stem, sep, idx, ext);
            let encoded = if want_indexed && smode == ShpShadowMode::Normal {
                let full = doc.frames[idx].expand_canvas(doc.width, doc.height);
                encode_indexed_image(
                    doc.width as u32,
                    doc.height as u32,
                    &full,
                    &eff_pal,
                    img_fmt,
                    transp0,
                )?
            } else {
                let rgba = render_shp_frame_rgba(&doc, idx, &base_pal, &render_opts);
                encode_rgba_by_format(
                    doc.width as u32,
                    doc.height as u32,
                    &rgba,
                    img_fmt,
                    &eff_pal,
                    transp0,
                )?
            };
            outputs.push((out_name, encoded));
        }

        let (created, _) = save_batch_outputs(
            &state,
            outputs,
            &dest_location,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpFramesExported",
            SHP_SAVE_OPTS,
        )?;
        Ok(ExportShpFramesResponse {
            exported_count: created.len(),
            files: created,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_shp_sprite_sheet(
    app: AppHandle,
    session_id: String,
    frame_indices: Vec<usize>,
    format: Option<OutputImageFormat>,
    dest_location: Location,
    file_name: String,
    layout: Option<String>,
    columns: Option<usize>,
    padding: Option<u32>,
    indexed: Option<bool>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    transparent_zero: Option<bool>,
    bg_rgba: Option<[u8; 4]>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: Option<ShpShadowMode>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let doc = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            sess.doc.clone()
        };

        let indices = normalize_export_indices(&frame_indices, doc.frames.len())?;
        let count = indices.len();
        let lay = layout.unwrap_or_else(|| "grid".to_string()).to_ascii_lowercase();
        let (cols, rows) = match lay.as_str() {
            "horizontal" => (count, 1usize),
            "vertical" => (1usize, count),
            _ => {
                let c = columns.unwrap_or(8).clamp(1, count.max(1));
                let r = count.div_ceil(c);
                (c, r)
            }
        };

        let pad = padding.unwrap_or(0).min(128);
        let fw = doc.width as u32;
        let fh = doc.height as u32;
        let sheet_w = (cols as u32)
            .checked_mul(fw)
            .and_then(|v| v.checked_add(pad.saturating_mul((cols as u32).saturating_sub(1))))
            .ok_or_else(|| AmeError::InvalidName("Sprite sheet width overflow.".into()))?;
        let sheet_h = (rows as u32)
            .checked_mul(fh)
            .and_then(|v| v.checked_add(pad.saturating_mul((rows as u32).saturating_sub(1))))
            .ok_or_else(|| AmeError::InvalidName("Sprite sheet height overflow.".into()))?;
        if sheet_w == 0
            || sheet_h == 0
            || sheet_w > MAX_SHEET_DIMENSION
            || sheet_h > MAX_SHEET_DIMENSION
        {
            return Err(AmeError::InvalidName(format!(
                "Sprite sheet dimensions {}x{} exceed maximum {}x{}.",
                sheet_w, sheet_h, MAX_SHEET_DIMENSION, MAX_SHEET_DIMENSION
            )));
        }

        let img_fmt = format.unwrap_or(OutputImageFormat::Png);
        let want_indexed = indexed.unwrap_or(false);
        let transp0 = transparent_zero.unwrap_or(true);
        let bg = bg_rgba.unwrap_or([0, 0, 0, 0]);
        let smode = shadow_mode.unwrap_or(ShpShadowMode::Normal);
        let base_pal = vec_to_palette(&palette_colors_rgb8);
        let eff_pal = apply_remap_to_palette(&base_pal, remap_rgb);
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());

        let encoded = if want_indexed && smode == ShpShadowMode::Normal {
            let mut sheet = vec![0u8; (sheet_w as usize) * (sheet_h as usize)];
            for (slot, &fidx) in indices.iter().enumerate() {
                let c = (slot % cols) as u32;
                let r = (slot / cols) as u32;
                let ox = c * (fw + pad);
                let oy = r * (fh + pad);
                let frame = &doc.frames[fidx];
                if frame.cw > 0 && frame.ch > 0 && !frame.indices.is_empty() {
                    let scw = frame.cw as usize;
                    let sch = frame.ch as usize;
                    let fcx = frame.cx as u32;
                    let fcy = frame.cy as u32;
                    let max_y = (sch as u32).min(fh.saturating_sub(fcy)) as usize;
                    let max_x = (scw as u32).min(fw.saturating_sub(fcx)) as usize;
                    for y in 0..max_y {
                        let srow = y * scw;
                        if srow + max_x > frame.indices.len() {
                            break;
                        }
                        let drow = ((oy + fcy + y as u32) * sheet_w + ox + fcx) as usize;
                        sheet[drow..drow + max_x]
                            .copy_from_slice(&frame.indices[srow..srow + max_x]);
                    }
                }
            }
            encode_indexed_image(sheet_w, sheet_h, &sheet, &eff_pal, img_fmt, transp0)?
        } else {
            let mut sheet_rgba = vec![0u8; (sheet_w as usize) * (sheet_h as usize) * 4];
            if bg != [0, 0, 0, 0] {
                for px in sheet_rgba.chunks_exact_mut(4) {
                    px.copy_from_slice(&bg);
                }
            }
            let opts = ShpRenderOptions {
                transparent_zero: transp0,
                remap_rgb,
                shadow_mode: smode,
                bg_rgba: bg,
            };
            for (slot, &fidx) in indices.iter().enumerate() {
                let c = (slot % cols) as u32;
                let r = (slot / cols) as u32;
                let ox = c * (fw + pad);
                let oy = r * (fh + pad);
                let frame_rgba = render_shp_frame_rgba(&doc, fidx, &base_pal, &opts);
                for y in 0..fh {
                    let srow = (y * fw) as usize * 4;
                    let drow = ((oy + y) * sheet_w + ox) as usize * 4;
                    let rlen = (fw as usize) * 4;
                    sheet_rgba[drow..drow + rlen]
                        .copy_from_slice(&frame_rgba[srow..srow + rlen]);
                }
            }
            encode_rgba_by_format(sheet_w, sheet_h, &sheet_rgba, img_fmt, &eff_pal, transp0)?
        };

        save_single_output(
            &state,
            &encoded,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpSpriteSheetExported",
            SHP_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_shp_gif(
    app: AppHandle,
    session_id: String,
    frame_indices: Vec<usize>,
    dest_location: Location,
    file_name: String,
    fps: Option<u16>,
    loop_count: Option<u16>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: Option<ShpShadowMode>,
    transparent_bg: Option<bool>,
    bg_rgb: Option<[u8; 3]>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let doc = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            sess.doc.clone()
        };

        let indices = normalize_export_indices(&frame_indices, doc.frames.len())?;
        let pal = vec_to_palette(&palette_colors_rgb8);
        let gif_bytes = encode_gif_from_shp_frames(
            &doc,
            &indices,
            &pal,
            fps.unwrap_or(15).clamp(1, 100),
            loop_count,
            remap_rgb,
            shadow_mode.unwrap_or(ShpShadowMode::Normal),
            transparent_bg.unwrap_or(true),
            bg_rgb.unwrap_or([0, 0, 0]),
        )?;

        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        save_single_output(
            &state,
            &gif_bytes,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpGifExported",
            SHP_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn detect_image_sequence(
    location: Location,
    anchor_name: String,
) -> AmeResult<Option<ImageSequenceInfo>> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some((stem, separator, start_number, digit_width, ext)) =
            parse_sequence_filename(&anchor_name)
        else {
            return Ok(None);
        };

        let siblings: Vec<String> = match location {
            Location::Dir { path } => {
                let dir = Path::new(&path);
                if !dir.is_dir() {
                    return Ok(None);
                }
                let mut names = Vec::new();
                for entry in fs::read_dir(dir)?.flatten() {
                    if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        names.push(entry.file_name().to_string_lossy().to_string());
                    }
                }
                names
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                let (_, entries) = list_mix(Path::new(&root_path), &nested_chain, false)?;
                entries.into_iter().map(|e| e.name).collect()
            }
            Location::Bag { .. } => return Ok(None),
        };

        let names = collect_contiguous_sequence(&anchor_name, &siblings);
        if names.is_empty() {
            return Ok(None);
        }
        let end_number = start_number.saturating_add((names.len() - 1) as u32);
        Ok(Some(ImageSequenceInfo {
            anchor_name,
            stem,
            separator,
            digit_width,
            ext,
            start_number,
            end_number,
            names,
        }))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_shp_from_images(
    app: AppHandle,
    sources: Vec<MediaTarget>,
    sprite_sheet: Option<SpriteSheetSliceOptions>,
    output_format: Option<ShpFormat>,
    use_compression: Option<bool>,
    auto_trim: Option<bool>,
    auto_radar: Option<bool>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    apply_mode: Option<PaletteApplyMode>,
    fit_mode: Option<ImageFitMode>,
    resize_alg: Option<ShpResizeAlgorithm>,
    target_width: Option<u16>,
    target_height: Option<u16>,
    alpha_threshold: Option<u8>,
    color_key: Option<ColorKeyMode>,
    color_key_tolerance: Option<u8>,
    protect_remap_band: Option<bool>,
    append_empty_shadows: Option<bool>,
    dest_location: Location,
    file_name: String,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if sources.is_empty() {
            return Err(AmeError::InvalidName(
                "No source images provided to create SHP.".to_string(),
            ));
        }
        let out_fmt = output_format.unwrap_or(ShpFormat::Ts);
        ensure_writable_format(out_fmt)?;

        let mut loaded: Vec<LoadedSourceFrame> = Vec::new();
        if let Some(ref sheet_spec) = sprite_sheet {
            let first = load_source_image_frames(&sources[0], false)?;
            let first_img = first.into_iter().next().ok_or_else(|| {
                AmeError::DecodeError("Failed to read sprite sheet source image.".into())
            })?;
            loaded = slice_sprite_sheet_frame(&first_img, sheet_spec)?;
        } else {
            for src in &sources {
                let frames = load_source_image_frames(src, true)?;
                loaded.extend(frames);
                if loaded.len() > MAX_SHP_FRAMES {
                    return Err(AmeError::InvalidName(format!(
                        "Source frame count exceeds maximum ({}).",
                        MAX_SHP_FRAMES
                    )));
                }
            }
        }
        if loaded.is_empty() {
            return Err(AmeError::InvalidName(
                "No valid image frames could be decoded.".to_string(),
            ));
        }

        let fit = fit_mode.unwrap_or(ImageFitMode::Center);
        let (mut canvas_w, mut canvas_h) = match (target_width, target_height) {
            (Some(tw), Some(th)) => (tw, th),
            (Some(tw), None) => (tw, loaded[0].height),
            (None, Some(th)) => (loaded[0].width, th),
            (None, None) => {
                if fit == ImageFitMode::ExpandCanvas {
                    let mw = loaded.iter().map(|f| f.width).max().unwrap_or(1);
                    let mh = loaded.iter().map(|f| f.height).max().unwrap_or(1);
                    (mw, mh)
                } else {
                    (loaded[0].width, loaded[0].height)
                }
            }
        };
        validate_dims(canvas_w, canvas_h)?;

        let dst_pal = vec_to_palette(&palette_colors_rgb8);
        let amode = apply_mode.unwrap_or(PaletteApplyMode::PerceptualRedmean);
        let alg = resize_alg.unwrap_or(ShpResizeAlgorithm::Nearest);
        let a_thresh = alpha_threshold.unwrap_or(128);
        let ckey = color_key.unwrap_or(ColorKeyMode::None);
        let ckey_tol = color_key_tolerance.unwrap_or(8);
        let protect = protect_remap_band.unwrap_or(true);
        let do_radar = auto_radar.unwrap_or(true);

        let mut doc = ShpDocument {
            format: out_fmt,
            width: canvas_w,
            height: canvas_h,
            frames: Vec::with_capacity(loaded.len()),
        };

        for img in &loaded {
            let idx_ref = img
                .indexed
                .as_ref()
                .map(|(idx, pal)| (idx.as_slice(), pal));
            let (ow, oh, indices) = fit_external_image_to_indexed(
                &img.rgba,
                idx_ref,
                img.width,
                img.height,
                canvas_w,
                canvas_h,
                &dst_pal,
                fit,
                alg,
                amode,
                a_thresh,
                ckey,
                ckey_tol,
                protect,
            );
            if ow != canvas_w || oh != canvas_h {
                validate_dims(ow, oh)?;
                expand_doc_canvas_centered(&mut doc, ow, oh);
                canvas_w = ow;
                canvas_h = oh;
            }
            let mut frame = make_frame_from_canvas(&indices, canvas_w, canvas_h, out_fmt);
            if do_radar {
                frame.radar_color = compute_radar_color(&frame.indices, &dst_pal);
            }
            doc.frames.push(frame);
        }

        if append_empty_shadows.unwrap_or(false) {
            let cnt = doc.frames.len();
            if cnt.saturating_mul(2) > MAX_SHP_FRAMES {
                return Err(AmeError::InvalidName(format!(
                    "Appending empty shadows exceeds maximum frame count ({}).",
                    MAX_SHP_FRAMES
                )));
            }
            for _ in 0..cnt {
                doc.frames.push(make_empty_frame());
            }
        }

        let encoded = encode_shp(
            &doc,
            out_fmt,
            use_compression.unwrap_or(true),
            auto_trim.unwrap_or(true),
            do_radar,
            Some(&dst_pal),
        )?;

        let state = app.state::<AppState>();
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        save_single_output(
            &state,
            &encoded,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpCreated",
            SHP_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn batch_convert_shp(
    app: AppHandle,
    targets: Vec<MediaTarget>,
    output_format: Option<ShpFormat>,
    use_compression: Option<bool>,
    auto_trim: Option<bool>,
    auto_radar: Option<bool>,
    source_palette_rgb8: Option<Vec<[u8; 3]>>,
    target_palette_rgb8: Option<Vec<[u8; 3]>>,
    apply_mode: Option<ShpPaletteMode>,
    protect_remap_band: Option<bool>,
    dest_location: Location,
    suffix: Option<String>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<BatchConvertShpResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let out_fmt = output_format.unwrap_or(ShpFormat::Ts);
        ensure_writable_format(out_fmt)?;
        if targets.is_empty() {
            return Ok(BatchConvertShpResponse {
                converted: 0,
                failed: 0,
                errors: Vec::new(),
            });
        }

        let do_comp = use_compression.unwrap_or(true);
        let do_trim = auto_trim.unwrap_or(true);
        let do_radar = auto_radar.unwrap_or(true);
        let pmode = apply_mode.unwrap_or(ShpPaletteMode::DirectIndex);
        let protect = protect_remap_band.unwrap_or(true);
        let sfx = suffix.unwrap_or_default();
        let src_pal = source_palette_rgb8.as_deref().map(vec_to_palette);
        let dst_pal = target_palette_rgb8.as_deref().map(vec_to_palette);
        let radar_pal = dst_pal.as_ref().or(src_pal.as_ref());

        let mut prepared: Vec<(String, Vec<u8>)> = Vec::with_capacity(targets.len());
        let mut errors: Vec<String> = Vec::new();

        for target in &targets {
            let disp = target.display_name();
            let res: AmeResult<(String, Vec<u8>)> = (|| {
                let raw = read_target_bytes(target, MAX_SHP_READ_BYTES)?;
                let mut doc = detect_and_parse_shp(&raw)?;

                if let (Some(amode), Some(ref sp), Some(ref dp)) =
                    (pmode.to_apply_mode(), src_pal, dst_pal)
                {
                    for frame in &mut doc.frames {
                        if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
                            sync_frame_format_meta(frame, out_fmt);
                            continue;
                        }
                        frame.indices = remap_indexed_frame(
                            &frame.indices,
                            sp,
                            dp,
                            amode,
                            true,
                            protect,
                        );
                        retrim_subrect_in_place(frame, out_fmt);
                    }
                }

                doc.format = out_fmt;
                let encoded = encode_shp(&doc, out_fmt, do_comp, do_trim, do_radar, radar_pal)?;

                let clean = sanitize_extract_filename(&disp);
                let stem = match clean.rfind('.') {
                    Some(i) if i > 0 => &clean[..i],
                    _ => clean.as_str(),
                };
                let out_name = format!("{}{}.shp", stem, sfx);
                Ok((out_name, encoded))
            })();

            match res {
                Ok(pair) => prepared.push(pair),
                Err(e) => errors.push(format!("{}: {}", disp, e)),
            }
        }

        let failed = errors.len();
        if prepared.is_empty() {
            return Ok(BatchConvertShpResponse {
                converted: 0,
                failed,
                errors,
            });
        }

        let state = app.state::<AppState>();
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let (created, _) = save_batch_outputs(
            &state,
            prepared,
            &dest_location,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpBatchConverted",
            SHP_SAVE_OPTS,
        )?;

        Ok(BatchConvertShpResponse {
            converted: created.len(),
            failed,
            errors,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn shp_edit_frames(
    app: AppHandle,
    session_id: String,
    op: ShpEditOp,
    palette_colors_rgb8: Option<Vec<[u8; 3]>>,
) -> AmeResult<ShpSessionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        ensure_writable_format(sess.doc.format)?;

        let pal = palette_colors_rgb8.as_deref().map(vec_to_palette);
        let mut next_doc = sess.doc.clone();
        apply_edit_op(&mut next_doc, op, pal.as_ref())?;

        sess.push_undo();
        sess.doc = next_doc;
        Ok(build_session_info(&sess))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shp_insert_external_images(
    app: AppHandle,
    session_id: String,
    sources: Vec<MediaTarget>,
    insert_at: usize,
    replace: Option<bool>,
    expand_gif: Option<bool>,
    palette_colors_rgb8: Vec<[u8; 3]>,
    apply_mode: Option<PaletteApplyMode>,
    fit_mode: Option<ImageFitMode>,
    resize_alg: Option<ShpResizeAlgorithm>,
    alpha_threshold: Option<u8>,
    color_key: Option<ColorKeyMode>,
    color_key_tolerance: Option<u8>,
    protect_remap_band: Option<bool>,
) -> AmeResult<ShpSessionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        if sources.is_empty() {
            return Err(AmeError::InvalidName(
                "No external images selected to insert.".to_string(),
            ));
        }

        let do_expand_gif = expand_gif.unwrap_or(true);
        let mut loaded: Vec<LoadedSourceFrame> = Vec::new();
        for src in &sources {
            loaded.extend(load_source_image_frames(src, do_expand_gif)?);
            if loaded.len() > MAX_SHP_FRAMES {
                return Err(AmeError::InvalidName(format!(
                    "Imported frame count exceeds maximum ({}).",
                    MAX_SHP_FRAMES
                )));
            }
        }
        if loaded.is_empty() {
            return Err(AmeError::InvalidName(
                "No image frames decoded from selected files.".to_string(),
            ));
        }

        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        ensure_writable_format(sess.doc.format)?;

        let is_replace = replace.unwrap_or(false);
        if !is_replace && sess.doc.frames.len().saturating_add(loaded.len()) > MAX_SHP_FRAMES {
            return Err(AmeError::InvalidName(format!(
                "Inserting frames would exceed maximum SHP frame count ({}).",
                MAX_SHP_FRAMES
            )));
        }

        let dst_pal = vec_to_palette(&palette_colors_rgb8);
        let amode = apply_mode.unwrap_or(PaletteApplyMode::PerceptualRedmean);
        let fit = fit_mode.unwrap_or(ImageFitMode::Center);
        let alg = resize_alg.unwrap_or(ShpResizeAlgorithm::Nearest);
        let a_thresh = alpha_threshold.unwrap_or(128);
        let ckey = color_key.unwrap_or(ColorKeyMode::None);
        let ckey_tol = color_key_tolerance.unwrap_or(8);
        let protect = protect_remap_band.unwrap_or(true);

        let mut next_doc = sess.doc.clone();
        let fmt = next_doc.format;
        let mut incoming: Vec<ShpFrame> = Vec::with_capacity(loaded.len());

        for img in &loaded {
            let idx_ref = img
                .indexed
                .as_ref()
                .map(|(idx, pal)| (idx.as_slice(), pal));
            let (ow, oh, indices) = fit_external_image_to_indexed(
                &img.rgba,
                idx_ref,
                img.width,
                img.height,
                next_doc.width,
                next_doc.height,
                &dst_pal,
                fit,
                alg,
                amode,
                a_thresh,
                ckey,
                ckey_tol,
                protect,
            );
            if ow != next_doc.width || oh != next_doc.height {
                validate_dims(ow, oh)?;
                let old_w = next_doc.width;
                let old_h = next_doc.height;
                expand_doc_canvas_centered(&mut next_doc, ow, oh);
                for prev in &mut incoming {
                    resize_frame_canvas(prev, old_w, old_h, ow, oh, CanvasAnchor::Center, 0, 0, fmt);
                }
            }
            let mut frame = make_frame_from_canvas(&indices, next_doc.width, next_doc.height, fmt);
            frame.radar_color = compute_radar_color(&frame.indices, &dst_pal);
            incoming.push(frame);
        }

        let mode_str = if is_replace { "replace" } else { "insertBefore" };
        splice_frames(&mut next_doc.frames, incoming, insert_at, mode_str);

        sess.push_undo();
        sess.doc = next_doc;
        Ok(build_session_info(&sess))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shp_save_session(
    app: AppHandle,
    session_id: String,
    dest_location: Location,
    file_name: String,
    output_format: Option<ShpFormat>,
    use_compression: Option<bool>,
    auto_trim: Option<bool>,
    auto_radar: Option<bool>,
    palette_colors_rgb8: Option<Vec<[u8; 3]>>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let (doc, target_fmt) = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let fmt = output_format.unwrap_or(sess.doc.format);
            ensure_writable_format(fmt)?;
            (sess.doc.clone(), fmt)
        };

        let pal = palette_colors_rgb8.as_deref().map(vec_to_palette);
        let encoded = encode_shp(
            &doc,
            target_fmt,
            use_compression.unwrap_or(true),
            auto_trim.unwrap_or(true),
            auto_radar.unwrap_or(true),
            pal.as_ref(),
        )?;
        let saved_len = encoded.len() as u64;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref().or(Some("overwrite")));

        let dest_location_key = shp_location_identity_key(&dest_location);
        let res = save_single_output(
            &state,
            &encoded,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "shpSaved",
            SHP_SAVE_OPTS,
        )?;

        {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if should_update_shp_session_after_save(&sess, dest_location_key.as_deref(), &res) {
                sess.doc.format = target_fmt;
                sess.file_size = saved_len;
                sess.file_name = res.saved_name.clone();
            }
        }
        Ok(res)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn shp_pick_external_images() -> AmeResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(|| {
        let files = rfd::FileDialog::new()
            .set_title("Select Image(s) to Insert into SHP")
            .add_filter(
                "Supported Images (*.png, *.pcx, *.bmp, *.tga, *.dds, *.jpg, *.webp, *.gif, *.cps)",
                &[
                    "png", "pcx", "bmp", "tga", "dds", "jpg", "jpeg", "webp", "gif", "cps",
                ],
            )
            .add_filter("All Files", &["*"])
            .pick_files()
            .unwrap_or_default();

        Ok(files
            .into_iter()
            .map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string())
            .collect())
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn shp_session_undo(app: AppHandle, session_id: String) -> AmeResult<ShpSessionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        sess.undo();
        Ok(build_session_info(&sess))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn shp_session_redo(app: AppHandle, session_id: String) -> AmeResult<ShpSessionInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_shp_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("SHP session '{}' not found or expired.", session_id))
        })?;
        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        sess.redo();
        Ok(build_session_info(&sess))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ts_doc() -> ShpDocument {
        let mut b0 = vec![0u8; 8 * 8];
        b0[2 * 8 + 3] = 20;
        let f0 = make_frame_from_canvas(&b0, 8, 8, ShpFormat::Ts);

        let mut b1 = vec![0u8; 8 * 8];
        b1[5 * 8 + 1] = 42;
        let f1 = make_frame_from_canvas(&b1, 8, 8, ShpFormat::Ts);

        ShpDocument {
            format: ShpFormat::Ts,
            width: 8,
            height: 8,
            frames: vec![f0, f1],
        }
    }

    #[test]
    fn shp_session_info_flattens_can_undo_and_can_redo() {
        let mut sess = ShpSession {
            doc: sample_ts_doc(),
            file_size: 256,
            file_name: "mtnk.shp".to_string(),
            source_location_key: Some("dir:c:/mods".to_string()),
            game_hint: Some("ra2".to_string()),
            embedded_palette: None,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        };
        let v0 = serde_json::to_value(build_session_info(&sess)).unwrap();
        assert_eq!(v0["format"], "ts");
        assert_eq!(v0["frameCount"], 2);
        assert_eq!(v0["canUndo"], false);
        assert_eq!(v0["canRedo"], false);

        sess.push_undo();
        sess.doc.frames.push(make_empty_frame());
        let v1 = serde_json::to_value(build_session_info(&sess)).unwrap();
        assert_eq!(v1["frameCount"], 3);
        assert_eq!(v1["canUndo"], true);
        assert_eq!(v1["canRedo"], false);

        assert!(sess.undo());
        assert_eq!(sess.doc.frames.len(), 2);
        assert!(sess.redo());
        assert_eq!(sess.doc.frames.len(), 3);
    }

    #[test]
    fn shp_edit_ops_reorder_trim_shadows_and_dune2_readonly() {
        let mut doc = sample_ts_doc();
        apply_edit_op(
            &mut doc,
            ShpEditOp::Reorder {
                new_order: Some(vec![1, 0]),
                from_indices: None,
                to_index: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(doc.frames[0].pixel_at(1, 5), 42);
        assert_eq!(doc.frames[1].pixel_at(3, 2), 20);
        assert_eq!(doc.storage_bytes(), 2);

        apply_edit_op(&mut doc, ShpEditOp::GenerateEmptyShadows, None).unwrap();
        assert_eq!(doc.frames.len(), 4);
        assert_eq!(doc.frames[2].storage_bytes(), 0);
        assert_eq!(doc.frames[3].storage_bytes(), 0);

        apply_edit_op(&mut doc, ShpEditOp::StripShadowHalf, None).unwrap();
        assert_eq!(doc.frames.len(), 2);

        apply_edit_op(&mut doc, ShpEditOp::AutoTrimCanvas { padding: 0 }, None).unwrap();
        assert_eq!(doc.width, 3);
        assert_eq!(doc.height, 4);
        assert_eq!(doc.frames[0].pixel_at(0, 3), 42);
        assert_eq!(doc.frames[1].pixel_at(2, 0), 20);

        // Non-zero SwapPaletteIndex keeps compact sub-rect storage.
        apply_edit_op(
            &mut doc,
            ShpEditOp::SwapPaletteIndex {
                frame_indices: Some(vec![0]),
                from: 42,
                to: 55,
                replace_only: true,
            },
            None,
        )
        .unwrap();
        assert_eq!(doc.frames[0].pixel_at(0, 3), 55);
        assert_eq!(doc.frames[0].storage_bytes(), 1);

        // Swapping index 0 MUST expand and fill exterior canvas pixels too.
        apply_edit_op(
            &mut doc,
            ShpEditOp::SwapPaletteIndex {
                frame_indices: Some(vec![0]),
                from: 0,
                to: 7,
                replace_only: true,
            },
            None,
        )
        .unwrap();
        assert_eq!(doc.frames[0].pixel_at(0, 0), 7);
        assert_eq!(doc.frames[0].pixel_at(0, 3), 55);
        assert_eq!(doc.frames[0].storage_bytes(), 3 * 4);

        // Dune II must strictly reject mutations and SetFormat(Dune2)
        assert!(apply_edit_op(
            &mut doc,
            ShpEditOp::SetFormat {
                format: ShpFormat::Dune2
            },
            None
        )
        .is_err());

        doc.format = ShpFormat::Dune2;
        assert!(apply_edit_op(&mut doc, ShpEditOp::GenerateEmptyShadows, None).is_err());
    }

    #[test]
    fn shp_downsample_thumbnail_preserves_aspect() {
        let rgba = vec![255u8; 200 * 100 * 4];
        let (tw, th, out) = downsample_rgba_nearest(&rgba, 200, 100, 48);
        assert_eq!((tw, th), (48, 24));
        assert_eq!(out.len(), (tw * th * 4) as usize);
    }

    #[test]
    fn shp_save_session_update_guard_handles_save_as_dune2_skip_and_swap_locked() {
        use crate::mix::TransferResult;
        let loc = Some("mix:c:/mods/ra2.mix|0123abcd");
        let mut sess = ShpSession {
            doc: sample_ts_doc(),
            file_size: 256,
            file_name: "mtnk.shp".to_string(),
            source_location_key: loc.map(|s| s.to_string()),
            game_hint: Some("ra2".to_string()),
            embedded_palette: None,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        };

        let make_res = |name: &str, tr: Option<TransferResult>| MediaSaveResult {
            saved_name: name.to_string(),
            saved_path: "c:/mods/ra2.mix".to_string(),
            transfer_result: tr,
        };

        // In-place disk commit (transfer_result: None) and MIX commit (ok, transferred > 0)
        assert!(should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("MTNK.SHP", None)
        ));
        assert!(should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("mtnk.shp", Some(TransferResult::ok(1, 0, vec!["mtnk.shp".into()])))
        ));

        // Save As to different filename OR different location must NOT mutate live session
        assert!(!should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("mtnk_td.shp", Some(TransferResult::ok(1, 0, vec!["mtnk_td.shp".into()])))
        ));
        assert!(!should_update_shp_session_after_save(
            &sess,
            Some("mix:c:/mods/other.mix"),
            &make_res("mtnk.shp", Some(TransferResult::ok(1, 0, vec!["mtnk.shp".into()])))
        ));

        // Skipped (transferred == 0) or swapLocked must NOT mutate live session
        assert!(!should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("mtnk.shp", Some(TransferResult::ok(0, 1, Vec::new())))
        ));
        let mut locked = TransferResult::ok(0, 0, Vec::new());
        locked.status = "swapLocked".to_string();
        assert!(!should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("mtnk.shp", Some(locked))
        ));

        // Read-only Dune II session must NEVER drop its Dune II guard
        sess.doc.format = ShpFormat::Dune2;
        assert!(!should_update_shp_session_after_save(
            &sess,
            loc,
            &make_res("mtnk.shp", Some(TransferResult::ok(1, 0, vec!["mtnk.shp".into()])))
        ));
    }

    #[test]
    fn shp_pack_frame_indices_wire_header_and_empty_frame() {
        let mut full = vec![0u8; 640 * 480];
        full[10 * 640 + 20] = 17;
        full[11 * 640 + 21] = 200;
        let frame = make_frame_from_canvas(&full, 640, 480, ShpFormat::Ts);
        let packed = pack_shp_frame_indices(640, 480, &frame);
        assert_eq!(packed.len(), 12 + 4);
        let rd = |off: usize| u16::from_le_bytes([packed[off], packed[off + 1]]);
        assert_eq!((rd(0), rd(2), rd(4), rd(6), rd(8), rd(10)), (640, 480, 20, 10, 2, 2));
        assert_eq!(&packed[12..], &[17, 0, 0, 200]);

        let empty = make_empty_frame();
        let packed_empty = pack_shp_frame_indices(640, 480, &empty);
        assert_eq!(packed_empty.len(), 12);
        let rde = |off: usize| u16::from_le_bytes([packed_empty[off], packed_empty[off + 1]]);
        assert_eq!((rde(0), rde(2), rde(4), rde(6), rde(8), rde(10)), (640, 480, 0, 0, 0, 0));
    }
}
