//! Tauri v2 IPC commands for VXL / HVA / VPL 3D inspection, capture, export, and editing.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_batch_outputs, save_single_output, OutputSaveOptions,
    SwapLockBehavior,
};
use crate::config::load_config;
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::builtin_palettes::lookup_builtin_palette;
use crate::media::gif_enc::{encode_gif89a_indexed, GifIndexedFrame};
use crate::media::hva::{
    apply_hva_section_sync_plan, collect_hva_diagnostics, delete_hva_frame, duplicate_hva_frame,
    export_hva_csv, export_hva_json, extract_vxl_section_hva_tracks,
    generate_identity_hva_from_vxl, import_hva_csv, pair_hva_to_vxl, resample_hva_slerp,
    reverse_hva_frames, summarize_hva_sections, sync_hva_sections_to_vxl,
    transform_hva_translations, trim_hva_frames, HvaDocument, HvaSectionPair, HvaSectionSource,
    HvaSectionSyncPlanEntry,
};
use crate::media::pal::{
    encode_jasc_pal, encode_westwood_pal, encode_westwood_pal_8bit, palette_info_to_array,
    parse_palette, MAX_PALETTE_BYTES,
};
use crate::media::quantize::apply_palette;
use crate::media::shp::{
    compute_radar_color, encode_shp, ShpDocument, ShpFormat, ShpFrame, ShpFrameCompression,
};
use crate::media::video::encode_rgba_to_png;
use crate::media::vpl::{
    apply_vpl_color_sets, generate_preset_vpl, identity_vpl_tables, pack_vpl_binary, parse_vpl,
    write_vpl, VplColorSetSpec, VplDocument, VplPreset, VPL_MAX_SECTIONS,
};
use crate::media::vxl::{
    collect_vxl_diagnostics, compute_assembly_worst_bounds, convert_normal_type,
    delete_vxl_sections, duplicate_vxl_sections, export_vxl_obj_mtl, export_vxl_ply,
    export_vxl_report, insert_vxl_sections, pack_vxl_part_mesh_binary, parse_vxl,
    reorder_vxl_sections, repalette_vxl, set_embedded_palette, update_section_meta, write_vxl,
    VxlAoMode, VxlAoQuality, VxlDiagnostic, VxlDocument, VxlSectionInfo, VxlSectionTransferItem,
};
use crate::media::vxl_normals::{normal_tables_payload, VxlNormalTables};
use crate::media::{
    read_target_bytes, DecodedImage, ImageInfo, MediaSaveDest, MediaSaveResult, MediaTarget,
    PaletteApplyMode, PaletteFormat,
};
use crate::mix::companion::{
    discover_turret_offset, discover_vxl_assembly, find_vxl_for_hva, DiscoveredCompanion,
    TurretOffsetLookup,
};
use crate::mix::{ConflictPolicy, Location, TransferResult};
use crate::state::{
    canonical_clean_path, normalize_root_key, strip_verbatim_prefix, AppState, VxlCaptureBuffer,
    VxlCaptureFrame, VxlSectionClipboardPayload, VxlSession, VxlSessionPart,
    MAX_VXL_CAPTURE_TOTAL_BYTES,
};

const MAX_VXL_READ_BYTES: u64 = 128 * 1024 * 1024;
const MAX_HVA_READ_BYTES: u64 = 64 * 1024 * 1024;
const MAX_VPL_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CSV_READ_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CAPTURE_DIM: u32 = 8192;
const MAX_CAPTURE_FRAMES: u32 = 4096;
const MAX_SHEET_DIMENSION: u32 = 16_384;
const MAX_SHP_DIM: u32 = 4096;
const MAX_AUDIT_TARGETS: usize = 4096;

const VXL_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg:
        "VXL, HVA, image, and geometry files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-vxl",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const DEFAULT_VPL_BUILTIN_PALETTE_ID: &str = "ra2/unittem.pal";

const VPL_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "VPL files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-vpl",
    swap_lock: SwapLockBehavior::ReturnResult,
};

// ============================================================================
// IPC Response & Request Types
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlPartHvaInfo {
    pub name: String,
    pub origin_label: String,
    pub target: MediaTarget,
    pub header_id: String,
    pub num_frames: u32,
    pub num_sections: u32,
    pub section_names: Vec<String>,
    pub section_mapping: Vec<HvaSectionPair>,
    pub matrices: Vec<[f32; 12]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlPartInfo {
    pub index: usize,
    pub role: String,
    pub name: String,
    pub origin_label: String,
    pub target: MediaTarget,
    pub default_visible: bool,
    pub file_size: u64,
    pub total_voxels: u32,
    pub total_exposed_faces: u32,
    pub normal_type: u8,
    pub min_bound_scale: f32,
    pub sections: Vec<VxlSectionInfo>,
    pub hva: Option<VxlPartHvaInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlAssemblyInfo {
    pub session_id: String,
    pub primary_name: String,
    pub file_size: u64,
    pub part_role: String,
    pub parent_body_target: Option<MediaTarget>,
    pub parent_body_name: Option<String>,
    pub embedded_palette_rgb8: Option<Vec<[u8; 3]>>,
    pub embedded_palette_is_empty: bool,
    pub embedded_palette_is_six_bit: bool,
    pub parts: Vec<VxlPartInfo>,
    pub default_vpl: Option<DiscoveredCompanion>,
    pub available_vpls: Vec<DiscoveredCompanion>,
    pub available_hvas: Vec<DiscoveredCompanion>,
    pub diagnostics: Vec<VxlDiagnostic>,
    pub max_hva_frames: u32,
    pub worst_bounds_min: [f32; 3],
    pub worst_bounds_max: [f32; 3],
    pub worst_center: [f32; 3],
    pub worst_radius: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HvaInspectSectionInfo {
    pub index: usize,
    pub name: String,
    pub is_animated: bool,
    pub max_translation_delta: f32,
    pub min_translation: [f32; 3],
    pub max_translation: [f32; 3],
    pub pair_status: String,
    pub paired_vxl_index: Option<usize>,
    pub paired_vxl_name: Option<String>,
    pub vxl_scale: Option<f32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HvaInspectInfo {
    pub file_name: String,
    pub header_id: String,
    pub num_frames: u32,
    pub num_sections: u32,
    pub file_size: u64,
    pub paired_vxl_target: Option<MediaTarget>,
    pub paired_vxl_name: Option<String>,
    pub paired_vxl_origin: Option<String>,
    pub sections: Vec<HvaInspectSectionInfo>,
    pub matrices: Vec<[f32; 12]>,
    pub diagnostics: Vec<VxlDiagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindVxlHvaResponse {
    pub part_index: usize,
    pub hva: Option<VxlPartHvaInfo>,
    pub max_hva_frames: u32,
    pub worst_bounds_min: [f32; 3],
    pub worst_bounds_max: [f32; 3],
    pub worst_center: [f32; 3],
    pub worst_radius: f32,
    pub diagnostics: Vec<VxlDiagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginVxlCaptureResponse {
    pub capture_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushVxlCaptureFrameResponse {
    pub stored: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishVxlCaptureResponse {
    pub saved_name: String,
    pub saved_names: Vec<String>,
    pub frame_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_result: Option<TransferResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportVxlGeometryResponse {
    pub saved_name: String,
    pub extra_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_result: Option<TransferResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportHvaDataResponse {
    pub saved_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_result: Option<TransferResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditVxlOrHvaResponse {
    pub saved_name: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_result: Option<TransferResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hva_synced: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hva_saved_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlSectionClipboardSummary {
    pub source_name: String,
    pub source_normal_type: u8,
    pub section_count: usize,
    pub total_voxels: u32,
    pub has_hva_tracks: bool,
    pub section_names: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VxlEditOp {
    ConvertNormals {
        #[serde(rename = "targetType")]
        target_type: u8,
        #[serde(rename = "bakeFromGeometry", default)]
        bake_from_geometry: bool,
    },
    Repalette {
        #[serde(rename = "sourcePaletteRgb8")]
        source_palette_rgb8: Vec<[u8; 3]>,
        #[serde(rename = "targetPaletteRgb8")]
        target_palette_rgb8: Vec<[u8; 3]>,
        #[serde(rename = "applyMode")]
        apply_mode: PaletteApplyMode,
        #[serde(rename = "preserveZero", default = "default_true")]
        preserve_zero: bool,
        #[serde(rename = "protectRemapBand", default = "default_true")]
        protect_remap_band: bool,
    },
    SetEmbeddedPalette {
        #[serde(rename = "paletteRgb8")]
        palette_rgb8: Option<Vec<[u8; 3]>>,
    },
    UpdateSectionMeta {
        #[serde(rename = "sectionIndex")]
        section_index: usize,
        name: String,
        scale: f32,
        #[serde(rename = "minBounds")]
        min_bounds: [f32; 3],
        #[serde(rename = "maxBounds")]
        max_bounds: [f32; 3],
        transform: [f32; 12],
    },
    /// Updates metadata for multiple sections atomically within a single write.
    BatchUpdateSectionMeta {
        updates: Vec<SectionMetaUpdate>,
    },
    /// Renames every VXL section atomically within a single write (`1..=15` printable ASCII each).
    RenameSections {
        names: Vec<String>,
    },
    /// Duplicates one or more sections in place (preserving relative order).
    DuplicateSections {
        #[serde(rename = "sectionIndices")]
        section_indices: Vec<usize>,
    },
    /// Deletes one or more sections while guaranteeing at least 1 section remains.
    DeleteSections {
        #[serde(rename = "sectionIndices")]
        section_indices: Vec<usize>,
    },
    /// Reorders all sections according to a strict permutation of `0..sections.len()`.
    ReorderSections {
        order: Vec<usize>,
    },
    /// Pastes sections stored in the in-memory VXL section clipboard.
    PasteSections {
        #[serde(rename = "insertAt", default)]
        insert_at: Option<usize>,
        #[serde(rename = "convertNormals", default = "default_true")]
        convert_normals: bool,
    },
    /// Imports selected sections directly from another VXL file (and optional companion HVA).
    ImportSections {
        #[serde(rename = "sourceTarget")]
        source_target: MediaTarget,
        #[serde(rename = "sourceHvaTarget", default)]
        source_hva_target: Option<MediaTarget>,
        #[serde(rename = "sectionIndices")]
        section_indices: Vec<usize>,
        #[serde(rename = "insertAt", default)]
        insert_at: Option<usize>,
        #[serde(rename = "convertNormals", default = "default_true")]
        convert_normals: bool,
    },
    GenerateIdentityHva {},
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionMetaUpdate {
    pub section_index: usize,
    pub name: String,
    pub scale: f32,
    pub min_bounds: [f32; 3],
    pub max_bounds: [f32; 3],
    pub transform: [f32; 12],
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HvaEditOp {
    SyncSectionsFromVxl {
        #[serde(rename = "vxlTarget")]
        vxl_target: MediaTarget,
    },
    TransformTranslations {
        scale: [f32; 3],
        offset: [f32; 3],
        #[serde(rename = "sectionIndex", default)]
        section_index: Option<usize>,
    },
    TrimFrames {
        start: usize,
        end: usize,
    },
    ReverseFrames {},
    DuplicateFrame {
        index: usize,
    },
    DeleteFrame {
        index: usize,
    },
    ResampleSlerp {
        #[serde(rename = "targetFrames")]
        target_frames: usize,
    },
    ImportCsv {
        #[serde(rename = "csvPath")]
        csv_path: String,
    },
    /// Replaces every animation frame with caller-supplied row-major `3 x 4` matrices
    /// (`[m00, m01, m02, tx, m10, m11, m12, ty, m20, m21, m22, tz]`), one entry per section,
    /// optionally renaming the section name table atomically.
    ReplaceFrames {
        matrices: Vec<Vec<[f32; 12]>>,
        #[serde(rename = "sectionNames", default)]
        section_names: Option<Vec<String>>,
    },
    /// Renames every HVA section atomically without modifying animation matrices (`1..=15` printable ASCII each).
    RenameSections {
        names: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlBatchAuditItem {
    pub name: String,
    pub file_type: String,
    pub ok: bool,
    pub summary: String,
    pub diagnostics: Vec<VxlDiagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlBatchAuditResponse {
    pub checked_count: usize,
    pub error_count: usize,
    pub warn_count: usize,
    pub items: Vec<VxlBatchAuditItem>,
}

fn default_true() -> bool {
    true
}

// ============================================================================
// Pure Helpers (Base64, Palette, Quantization, Atomic I/O, Assembly Builders)
// ============================================================================

fn collect_extra_profiles() -> Vec<(String, PathBuf)> {
    let cfg = load_config();
    cfg.game_profiles
        .into_iter()
        .filter(|p| !p.path.trim().is_empty())
        .map(|p| (p.name, PathBuf::from(p.path.trim())))
        .collect()
}

fn grayscale_palette() -> [[u8; 3]; 256] {
    let mut pal = [[0u8; 3]; 256];
    for (i, slot) in pal.iter_mut().enumerate() {
        let g = i as u8;
        *slot = [g, g, g];
    }
    pal
}

fn vec_to_palette(raw: &[[u8; 3]]) -> [[u8; 3]; 256] {
    let mut pal = if raw.is_empty() {
        grayscale_palette()
    } else {
        [[0u8; 3]; 256]
    };
    for (i, rgb) in raw.iter().take(256).enumerate() {
        pal[i] = *rgb;
    }
    pal
}

fn strip_file_extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(idx) if idx > 0 => &name[..idx],
        _ => name,
    }
}

fn decode_base64_str(input: &str) -> AmeResult<Vec<u8>> {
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

    let mut out = Vec::with_capacity((body.len() / 4).saturating_mul(3) + 3);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;

    for &b in body.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            buf[count] = 0;
            count += 1;
        } else {
            if pad > 0 {
                return Err(AmeError::DecodeError(
                    "Invalid base64 data after padding.".to_string(),
                ));
            }
            let v = b64_val(b).ok_or_else(|| {
                AmeError::DecodeError(format!("Invalid base64 character byte 0x{:02X}.", b))
            })?;
            buf[count] = v;
            count += 1;
        }

        if count == 4 {
            if pad > 2 {
                return Err(AmeError::DecodeError("Invalid base64 padding.".to_string()));
            }
            out.push((buf[0] << 2) | (buf[1] >> 4));
            if pad < 2 {
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            if pad == 0 {
                out.push((buf[2] << 6) | buf[3]);
            }
            count = 0;
            pad = 0;
        }
    }

    if count == 1 {
        return Err(AmeError::DecodeError(
            "Truncated base64 input length.".to_string(),
        ));
    } else if count == 2 {
        out.push((buf[0] << 2) | (buf[1] >> 4));
    } else if count == 3 {
        out.push((buf[0] << 2) | (buf[1] >> 4));
        out.push((buf[1] << 4) | (buf[2] >> 2));
    }

    Ok(out)
}

/// Builds a compact adaptive 256-color palette via median-cut across captured RGBA frames.
/// When `reserve_zero_transparent` is `true`, slot `0` is reserved for transparency (`bg_rgb`).
fn build_adaptive_gif_palette(
    frames: &[&[u8]],
    reserve_zero_transparent: bool,
    bg_rgb: [u8; 3],
) -> [[u8; 3]; 256] {
    // 5-5-5 RGB histogram (32,768 buckets) keeps sampling bounded and O(N) fast.
    let mut hist_count = vec![0u64; 32_768];
    let mut hist_r = vec![0u64; 32_768];
    let mut hist_g = vec![0u64; 32_768];
    let mut hist_b = vec![0u64; 32_768];

    let total_px: usize = frames.iter().map(|f| f.len() / 4).sum();
    let stride = (total_px / 262_144).max(1);

    for rgba in frames {
        for (pi, px) in rgba.chunks_exact(4).enumerate() {
            if pi % stride != 0 {
                continue;
            }
            let a = px[3];
            if reserve_zero_transparent && a < 128 {
                continue;
            }
            let (r, g, b) = if !reserve_zero_transparent && a < 255 {
                let af = a as u32;
                let inv = 255 - af;
                (
                    ((px[0] as u32 * af + bg_rgb[0] as u32 * inv + 127) / 255) as u8,
                    ((px[1] as u32 * af + bg_rgb[1] as u32 * inv + 127) / 255) as u8,
                    ((px[2] as u32 * af + bg_rgb[2] as u32 * inv + 127) / 255) as u8,
                )
            } else {
                (px[0], px[1], px[2])
            };
            let key = (((r as usize) >> 3) << 10) | (((g as usize) >> 3) << 5) | ((b as usize) >> 3);
            hist_count[key] += 1;
            hist_r[key] += r as u64;
            hist_g[key] += g as u64;
            hist_b[key] += b as u64;
        }
    }

    #[derive(Clone, Copy)]
    struct ColorBin {
        r: u8,
        g: u8,
        b: u8,
        count: u64,
        sr: u64,
        sg: u64,
        sb: u64,
    }

    let mut bins: Vec<ColorBin> = Vec::new();
    for i in 0..32_768 {
        let c = hist_count[i];
        if c > 0 {
            bins.push(ColorBin {
                r: (hist_r[i] / c) as u8,
                g: (hist_g[i] / c) as u8,
                b: (hist_b[i] / c) as u8,
                count: c,
                sr: hist_r[i],
                sg: hist_g[i],
                sb: hist_b[i],
            });
        }
    }

    let start_slot = if reserve_zero_transparent { 1usize } else { 0usize };
    let max_colors = 256 - start_slot;
    let mut pal = [[0u8; 3]; 256];
    pal[0] = bg_rgb;

    if bins.is_empty() {
        return pal;
    }

    if bins.len() <= max_colors {
        for (i, bin) in bins.iter().enumerate() {
            pal[start_slot + i] = [bin.r, bin.g, bin.b];
        }
        return pal;
    }

    struct ColorBox {
        start: usize,
        end: usize,
        total: u64,
        range: u8,
        channel: u8,
    }

    let make_box = |slice: &[ColorBin], start: usize, end: usize| -> ColorBox {
        let (mut rmin, mut rmax) = (255u8, 0u8);
        let (mut gmin, mut gmax) = (255u8, 0u8);
        let (mut bmin, mut bmax) = (255u8, 0u8);
        let mut total = 0u64;
        for b in &slice[start..end] {
            rmin = rmin.min(b.r);
            rmax = rmax.max(b.r);
            gmin = gmin.min(b.g);
            gmax = gmax.max(b.g);
            bmin = bmin.min(b.b);
            bmax = bmax.max(b.b);
            total = total.saturating_add(b.count);
        }
        let rr = rmax.saturating_sub(rmin);
        let gr = gmax.saturating_sub(gmin);
        let br = bmax.saturating_sub(bmin);
        let (channel, range) = if gr >= rr && gr >= br {
            (1, gr)
        } else if rr >= br {
            (0, rr)
        } else {
            (2, br)
        };
        ColorBox {
            start,
            end,
            total,
            range,
            channel,
        }
    };

    let mut boxes = vec![make_box(&bins, 0, bins.len())];
    while boxes.len() < max_colors {
        let best_idx = boxes
            .iter()
            .enumerate()
            .filter(|(_, bx)| bx.end - bx.start > 1 && bx.range > 0)
            .max_by_key(|(_, bx)| (bx.range as u64).saturating_mul(bx.total.max(1)))
            .map(|(i, _)| i);
        let Some(idx) = best_idx else {
            break;
        };
        let bx = boxes.swap_remove(idx);
        let ch = bx.channel;
        bins[bx.start..bx.end].sort_unstable_by_key(|b| match ch {
            0 => b.r,
            1 => b.g,
            _ => b.b,
        });
        let half = bx.total / 2;
        let mut acc = 0u64;
        let mut mid = bx.start + 1;
        for i in bx.start..bx.end - 1 {
            acc += bins[i].count;
            mid = i + 1;
            if acc >= half {
                break;
            }
        }
        boxes.push(make_box(&bins, bx.start, mid));
        boxes.push(make_box(&bins, mid, bx.end));
    }

    for (i, bx) in boxes.iter().take(max_colors).enumerate() {
        let (mut sr, mut sg, mut sb, mut sc) = (0u64, 0u64, 0u64, 0u64);
        for b in &bins[bx.start..bx.end] {
            sr += b.sr;
            sg += b.sg;
            sb += b.sb;
            sc += b.count;
        }
        if sc > 0 {
            pal[start_slot + i] = [(sr / sc) as u8, (sg / sc) as u8, (sb / sc) as u8];
        }
    }

    pal
}

fn composite_rgba_onto_bg(rgba: &[u8], bg_rgb: [u8; 3]) -> Vec<u8> {
    let mut out = vec![0u8; rgba.len()];
    for (src, dst) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        let a = src[3] as u32;
        if a == 255 {
            dst.copy_from_slice(src);
        } else if a == 0 {
            dst[0] = bg_rgb[0];
            dst[1] = bg_rgb[1];
            dst[2] = bg_rgb[2];
            dst[3] = 255;
        } else {
            let inv = 255 - a;
            dst[0] = ((src[0] as u32 * a + bg_rgb[0] as u32 * inv + 127) / 255) as u8;
            dst[1] = ((src[1] as u32 * a + bg_rgb[1] as u32 * inv + 127) / 255) as u8;
            dst[2] = ((src[2] as u32 * a + bg_rgb[2] as u32 * inv + 127) / 255) as u8;
            dst[3] = 255;
        }
    }
    out
}

fn quantize_rgba_frame(
    width: u32,
    height: u32,
    rgba: &[u8],
    pal: &[[u8; 3]; 256],
    mode: PaletteApplyMode,
    transparent_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let mut norm = rgba.to_vec();
    if transparent_zero {
        for px in norm.chunks_exact_mut(4) {
            if px[3] < 128 {
                px[0] = 0;
                px[1] = 0;
                px[2] = 0;
                px[3] = 0;
            } else {
                px[3] = 255;
            }
        }
    }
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
        rgba: norm,
        indexed: None,
        palette: None,
    };
    let (mut indices, _) = apply_palette(&decoded, pal, mode, transparent_zero, protect_remap_band);
    if transparent_zero {
        for (i, px) in rgba.chunks_exact(4).enumerate() {
            if px[3] < 128 {
                indices[i] = 0;
            }
        }
    }
    indices
}

fn build_part_hva_info(
    vxl: &VxlDocument,
    hva: &HvaDocument,
    meta: &DiscoveredCompanion,
) -> VxlPartHvaInfo {
    let vxl_names = vxl.section_names();
    let section_mapping = pair_hva_to_vxl(&vxl_names, hva);
    VxlPartHvaInfo {
        name: meta.name.clone(),
        origin_label: meta.origin_label.clone(),
        target: meta.target.clone(),
        header_id: hva.header_id.clone(),
        num_frames: hva.num_frames,
        num_sections: hva.num_sections,
        section_names: hva.section_names.clone(),
        section_mapping,
        matrices: hva.matrices.clone(),
    }
}

fn build_part_info(index: usize, part: &VxlSessionPart) -> VxlPartInfo {
    let hva_info = match (&part.hva, &part.hva_meta) {
        (Some(h), Some(m)) => Some(build_part_hva_info(&part.doc, h, m)),
        _ => None,
    };
    VxlPartInfo {
        index,
        role: part.role.clone(),
        name: part.name.clone(),
        origin_label: part.origin_label.clone(),
        target: part.target.clone(),
        default_visible: part.default_visible,
        file_size: part.file_size,
        total_voxels: part.doc.total_voxels(),
        total_exposed_faces: part.doc.total_exposed_faces(),
        normal_type: part.doc.primary_normal_type(),
        min_bound_scale: part.doc.min_bound_scale(),
        sections: part.doc.section_infos(),
        hva: hva_info,
    }
}

fn collect_session_diagnostics(sess: &VxlSession) -> Vec<VxlDiagnostic> {
    let mut diags = sess.load_diagnostics.clone();
    for part in &sess.parts {
        diags.extend(collect_vxl_diagnostics(
            &part.doc,
            Some(&part.name),
            part.hva.as_ref(),
            true,
        ));
    }
    diags
}

fn compute_session_worst_bounds(sess: &VxlSession) -> crate::media::vxl::WorstBounds {
    let refs: Vec<(&VxlDocument, Option<&HvaDocument>)> = sess
        .parts
        .iter()
        .map(|p| (&p.doc, p.hva.as_ref()))
        .collect();
    compute_assembly_worst_bounds(&refs)
}

fn targets_match(a: &MediaTarget, b: &MediaTarget) -> bool {
    match (a, b) {
        (MediaTarget::Disk { path: pa }, MediaTarget::Disk { path: pb }) => {
            normalize_root_key(&canonical_clean_path(Path::new(pa)).to_string_lossy())
                == normalize_root_key(&canonical_clean_path(Path::new(pb)).to_string_lossy())
        }
        (
            MediaTarget::MixEntry {
                root_path: ra,
                nested_chain: ca,
                entry_id: ida,
                entry_name: na,
            },
            MediaTarget::MixEntry {
                root_path: rb,
                nested_chain: cb,
                entry_id: idb,
                entry_name: nb,
            },
        ) => {
            ida == idb
                && na.eq_ignore_ascii_case(nb)
                && ca.len() == cb.len()
                && ca.iter().zip(cb.iter()).all(|(x, y)| x.id == y.id)
                && normalize_root_key(&canonical_clean_path(Path::new(ra)).to_string_lossy())
                    == normalize_root_key(&canonical_clean_path(Path::new(rb)).to_string_lossy())
        }
        (
            MediaTarget::BuiltinPalette { id: ia },
            MediaTarget::BuiltinPalette { id: ib },
        ) => ia.eq_ignore_ascii_case(ib),
        _ => false,
    }
}

fn reject_builtin_palette_vxl(target: &MediaTarget) -> AmeResult<()> {
    if matches!(target, MediaTarget::BuiltinPalette { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Built-in palettes cannot be opened or edited as VXL, HVA, or VPL assets.".to_string(),
        ));
    }
    Ok(())
}

// ============================================================================
// VXL / HVA / VPL Tauri IPC Commands
// ============================================================================

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn inspect_vxl_assembly(
    app: AppHandle,
    target: MediaTarget,
    location: Location,
    partner_location: Option<Location>,
    profile_dir: Option<String>,
    include_parent_body: Option<bool>,
    ao_mode: Option<VxlAoMode>,
    ao_quality: Option<VxlAoQuality>,
) -> AmeResult<VxlAssemblyInfo> {
    let _ = (ao_mode, ao_quality);
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let state = app.state::<AppState>();
        let extra_profiles = collect_extra_profiles();
        let prof_path = profile_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(Path::new);

        let discovery = discover_vxl_assembly(
            &target,
            &location,
            partner_location.as_ref(),
            prof_path,
            &extra_profiles,
            include_parent_body.unwrap_or(false),
        );

        let mut parts: Vec<VxlSessionPart> = Vec::with_capacity(discovery.parts.len());
        let mut load_diagnostics: Vec<VxlDiagnostic> = Vec::new();
        let mut primary_part_idx: Option<usize> = None;

        for dp in discovery.parts {
            let is_primary = targets_match(&dp.target, &target);
            let raw_vxl = match read_target_bytes(&dp.target, MAX_VXL_READ_BYTES) {
                Ok(b) => b,
                Err(e) if is_primary => return Err(e),
                Err(e) => {
                    load_diagnostics.push(VxlDiagnostic {
                        severity: "warn".to_string(),
                        code: "COMPANION_READ_ERROR".to_string(),
                        message: format!("Could not read companion VXL '{}': {}", dp.name, e),
                        part_name: Some(dp.name.clone()),
                        section_name: None,
                    });
                    continue;
                }
            };
            let file_size = raw_vxl.len() as u64;
            let doc = match parse_vxl(&raw_vxl) {
                Ok(d) => d,
                Err(e) if is_primary => return Err(e),
                Err(e) => {
                    load_diagnostics.push(VxlDiagnostic {
                        severity: "warn".to_string(),
                        code: "COMPANION_PARSE_ERROR".to_string(),
                        message: format!("Could not parse companion VXL '{}': {}", dp.name, e),
                        part_name: Some(dp.name.clone()),
                        section_name: None,
                    });
                    continue;
                }
            };

            let (hva, hva_meta) = if let Some(hm) = dp.hva {
                match read_target_bytes(&hm.target, MAX_HVA_READ_BYTES)
                    .and_then(|hb| parse_hva_bytes(&hb))
                {
                    Ok(h) => (Some(h), Some(hm)),
                    Err(e) => {
                        load_diagnostics.push(VxlDiagnostic {
                            severity: "warn".to_string(),
                            code: "HVA_PARSE_ERROR".to_string(),
                            message: format!("Could not load paired HVA '{}': {}", hm.name, e),
                            part_name: Some(dp.name.clone()),
                            section_name: None,
                        });
                        (None, None)
                    }
                }
            } else {
                (None, None)
            };

            if is_primary && primary_part_idx.is_none() {
                primary_part_idx = Some(parts.len());
            }
            parts.push(VxlSessionPart {
                role: dp.role.as_str().to_string(),
                name: dp.name,
                origin_label: dp.origin_label,
                target: dp.target,
                default_visible: dp.default_visible,
                file_size,
                doc,
                hva,
                hva_meta,
                cached_mesh: None,
            });
        }

        if parts.is_empty() {
            let raw = read_target_bytes(&target, MAX_VXL_READ_BYTES)?;
            let file_size = raw.len() as u64;
            let doc = parse_vxl(&raw)?;
            let name = target.display_name();
            primary_part_idx = Some(0);
            parts.push(VxlSessionPart {
                role: discovery.primary_role.as_str().to_string(),
                name,
                origin_label: "selected".to_string(),
                target: target.clone(),
                default_visible: true,
                file_size,
                doc,
                hva: None,
                hva_meta: None,
                cached_mesh: None,
            });
        }

        let session = VxlSession {
            parts,
            load_diagnostics,
        };
        let p_idx = primary_part_idx.unwrap_or(0);
        let primary = &session.parts[p_idx];
        let emb_empty = primary.doc.embedded_palette_is_empty();
        let emb_six = primary.doc.embedded_palette_is_six_bit();
        let emb_pal = if emb_empty {
            None
        } else {
            Some(primary.doc.embedded_palette_rgb8().to_vec())
        };
        let primary_file_size = primary.file_size;

        let part_infos: Vec<VxlPartInfo> = session
            .parts
            .iter()
            .enumerate()
            .map(|(i, p)| build_part_info(i, p))
            .collect();
        let diagnostics = collect_session_diagnostics(&session);
        let worst = compute_session_worst_bounds(&session);

        let (parent_body_target, parent_body_name) = match discovery.parent_body {
            Some(pb) => (Some(pb.target), Some(pb.name)),
            None => (None, None),
        };

        let session_id = state.insert_vxl_session(session);

        Ok(VxlAssemblyInfo {
            session_id,
            primary_name: discovery.primary_name,
            file_size: primary_file_size,
            part_role: discovery.primary_role.as_str().to_string(),
            parent_body_target,
            parent_body_name,
            embedded_palette_rgb8: emb_pal,
            embedded_palette_is_empty: emb_empty,
            embedded_palette_is_six_bit: emb_six,
            parts: part_infos,
            default_vpl: discovery.default_vpl,
            available_vpls: discovery.available_vpls,
            available_hvas: discovery.available_hvas,
            diagnostics,
            max_hva_frames: worst.max_hva_frames,
            worst_bounds_min: worst.min,
            worst_bounds_max: worst.max,
            worst_center: worst.center,
            worst_radius: worst.radius,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn parse_hva_bytes(bytes: &[u8]) -> AmeResult<HvaDocument> {
    crate::media::hva::parse_hva(bytes)
}

#[tauri::command]
pub async fn close_vxl_session(app: AppHandle, session_id: String) -> AmeResult<()> {
    let state = app.state::<AppState>();
    state.remove_vxl_session(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn get_vxl_part_mesh(
    app: AppHandle,
    session_id: String,
    part_index: usize,
    ao_mode: Option<VxlAoMode>,
    ao_quality: Option<VxlAoQuality>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_vxl_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("VXL session '{}' not found or expired.", session_id))
        })?;
        let mode = ao_mode.unwrap_or_default();
        let quality = ao_quality.unwrap_or_default();

        let doc_clone = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let part = sess.parts.get(part_index).ok_or_else(|| {
                AmeError::InvalidName(format!(
                    "VXL part index {} out of range (0..{}).",
                    part_index,
                    sess.parts.len()
                ))
            })?;
            if let Some((cm, cq, ref cached)) = part.cached_mesh {
                if cm == mode && cq == quality {
                    return Ok(IpcResponse::new(cached.clone()));
                }
            }
            part.doc.clone()
        };

        let packed = pack_vxl_part_mesh_binary(&doc_clone, mode, quality);
        {
            let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(part) = sess.parts.get_mut(part_index) {
                part.cached_mesh = Some((mode, quality, packed.clone()));
            }
        }
        state.trim_vxl_sessions_budget();
        Ok(IpcResponse::new(packed))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn get_vxl_normal_tables() -> AmeResult<VxlNormalTables> {
    Ok(normal_tables_payload())
}

#[tauri::command]
pub async fn read_vpl_binary(target: MediaTarget) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let bytes = read_target_bytes(&target, MAX_VPL_READ_BYTES)?;
        let doc = parse_vpl(&bytes)?;
        Ok(IpcResponse::new(pack_vpl_binary(&doc)))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn validate_vpl_section_count(section_count: u16) -> AmeResult<usize> {
    let count = section_count as usize;
    if count == 0 || count > VPL_MAX_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VPL section count ({section_count}) must be between 1 and {VPL_MAX_SECTIONS}."
        )));
    }
    Ok(count)
}

fn load_default_vpl_palette_rgb8() -> AmeResult<([[u8; 3]; 256], bool)> {
    let asset = lookup_builtin_palette(DEFAULT_VPL_BUILTIN_PALETTE_ID).ok_or_else(|| {
        AmeError::NotFound(format!(
            "Default built-in palette '{}' is unavailable.",
            DEFAULT_VPL_BUILTIN_PALETTE_ID
        ))
    })?;
    let info = parse_palette(asset.bytes)?;
    Ok((palette_info_to_array(&info), info.is_six_bit))
}

fn load_vpl_palette_rgb8(target: &MediaTarget) -> AmeResult<([[u8; 3]; 256], bool)> {
    let raw = read_target_bytes(target, MAX_PALETTE_BYTES)?;
    let info = parse_palette(&raw)?;
    Ok((palette_info_to_array(&info), info.is_six_bit))
}

fn build_validated_vpl_bytes(
    remap_start: u32,
    remap_end: u32,
    section_count: u16,
    is_six_bit: bool,
    palette_rgb8: &[[u8; 3]],
    tables: Vec<u8>,
    dest: &MediaSaveDest,
) -> AmeResult<(Vec<u8>, String)> {
    if matches!(dest.location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            VPL_SAVE_OPTS.bag_unsupported_msg.to_string(),
        ));
    }
    let valid_name = validate_filename(&dest.file_name)?;
    let sec_usize = validate_vpl_section_count(section_count)?;
    if palette_rgb8.len() != 256 {
        return Err(AmeError::DecodeError(format!(
            "VPL palette must contain exactly 256 RGB entries (got {}).",
            palette_rgb8.len()
        )));
    }
    let expected_tables = sec_usize
        .checked_mul(256)
        .ok_or_else(|| AmeError::DecodeError("VPL table size overflow.".to_string()))?;
    if tables.len() != expected_tables {
        return Err(AmeError::DecodeError(format!(
            "VPL tables must contain exactly {expected_tables} bytes for {section_count} sections (got {}).",
            tables.len()
        )));
    }
    let mut pal_arr = [[0u8; 3]; 256];
    pal_arr.copy_from_slice(palette_rgb8);
    let doc = VplDocument {
        remap_start,
        remap_end,
        section_count,
        reserved: 0,
        is_six_bit,
        palette_rgb8: pal_arr,
        tables,
    };
    Ok((write_vpl(&doc), valid_name))
}

#[allow(clippy::too_many_arguments)]
fn build_generated_vpl_wire(
    base_vpl_target: Option<&MediaTarget>,
    palette_target: Option<&MediaTarget>,
    section_count: u16,
    remap_start: u32,
    remap_end: u32,
    is_six_bit: bool,
    color_sets: &[VplColorSetSpec],
    existing_tables: Option<Vec<u8>>,
) -> AmeResult<Vec<u8>> {
    let sec_usize = validate_vpl_section_count(section_count)?;
    let expected_tables = sec_usize
        .checked_mul(256)
        .ok_or_else(|| AmeError::DecodeError("VPL table size overflow.".to_string()))?;

    if let Some(ref tbl) = existing_tables {
        if tbl.len() != expected_tables {
            return Err(AmeError::DecodeError(format!(
                "existingTables length ({}) must equal sectionCount * 256 ({expected_tables}).",
                tbl.len()
            )));
        }
    }

    let base_vpl = if let Some(vpl_t) = base_vpl_target {
        reject_builtin_palette_vxl(vpl_t)?;
        let raw = read_target_bytes(vpl_t, MAX_VPL_READ_BYTES)?;
        Some(parse_vpl(&raw)?)
    } else {
        None
    };

    let palette_rgb8 = if let Some(pal_t) = palette_target {
        load_vpl_palette_rgb8(pal_t)?.0
    } else if let Some(ref base) = base_vpl {
        base.palette_rgb8
    } else {
        load_default_vpl_palette_rgb8()?.0
    };

    let mut tables = if let Some(tbl) = existing_tables {
        tbl
    } else if let Some(ref base) = base_vpl {
        let mut seeded = identity_vpl_tables(sec_usize);
        let copy_len = base.tables.len().min(expected_tables);
        seeded[..copy_len].copy_from_slice(&base.tables[..copy_len]);
        seeded
    } else {
        identity_vpl_tables(sec_usize)
    };

    apply_vpl_color_sets(&palette_rgb8, sec_usize, &mut tables, color_sets)?;

    let doc = VplDocument {
        remap_start,
        remap_end,
        section_count,
        reserved: base_vpl.map_or(0, |d| d.reserved),
        is_six_bit,
        palette_rgb8,
        tables,
    };
    Ok(pack_vpl_binary(&doc))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn generate_vpl_tables(
    base_vpl_target: Option<MediaTarget>,
    palette_target: Option<MediaTarget>,
    section_count: u16,
    remap_start: u32,
    remap_end: u32,
    is_six_bit: bool,
    color_sets: Vec<VplColorSetSpec>,
    existing_tables: Option<Vec<u8>>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let wire = build_generated_vpl_wire(
            base_vpl_target.as_ref(),
            palette_target.as_ref(),
            section_count,
            remap_start,
            remap_end,
            is_six_bit,
            &color_sets,
            existing_tables,
        )?;
        Ok(IpcResponse::new(wire))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_vpl_file(
    app: AppHandle,
    remap_start: u32,
    remap_end: u32,
    section_count: u16,
    is_six_bit: bool,
    palette_rgb8: Vec<[u8; 3]>,
    tables: Vec<u8>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (encoded, valid_name) = build_validated_vpl_bytes(
            remap_start,
            remap_end,
            section_count,
            is_six_bit,
            &palette_rgb8,
            tables,
            &dest,
        )?;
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
            valid_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "vplSaved",
            VPL_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_new_vpl_file(
    app: AppHandle,
    palette_target: Option<MediaTarget>,
    preset: String,
    section_count: u16,
    remap_start: u32,
    remap_end: u32,
    is_six_bit: Option<bool>,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(dest.location, Location::Bag { .. }) {
            return Err(AmeError::UnsupportedFormat(
                VPL_SAVE_OPTS.bag_unsupported_msg.to_string(),
            ));
        }
        let valid_name = validate_filename(&dest.file_name)?;
        validate_vpl_section_count(section_count)?;
        let parsed_preset = VplPreset::parse_str(&preset)?;
        let (palette_rgb8, detected_six_bit) = match palette_target.as_ref() {
            Some(pal_t) => load_vpl_palette_rgb8(pal_t)?,
            None => load_default_vpl_palette_rgb8()?,
        };
        let six_bit = is_six_bit.unwrap_or(detected_six_bit);
        let doc = generate_preset_vpl(
            palette_rgb8,
            parsed_preset,
            section_count,
            remap_start,
            remap_end,
            six_bit,
        )?;
        let encoded = write_vpl(&doc);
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
            valid_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "vplCreated",
            VPL_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn inspect_hva(
    target: MediaTarget,
    location: Location,
    partner_location: Option<Location>,
    profile_dir: Option<String>,
    override_vxl_target: Option<MediaTarget>,
) -> AmeResult<HvaInspectInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let file_name = target.display_name();
        let raw_hva = read_target_bytes(&target, MAX_HVA_READ_BYTES)?;
        let file_size = raw_hva.len() as u64;
        let hva = parse_hva_bytes(&raw_hva)?;

        let paired = if let Some(ov) = override_vxl_target {
            Some(DiscoveredCompanion {
                name: ov.display_name(),
                origin_label: ov.full_tooltip(),
                target: ov,
            })
        } else {
            let extra_profiles = collect_extra_profiles();
            let prof_path = profile_dir
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(Path::new);
            find_vxl_for_hva(
                &target,
                &location,
                partner_location.as_ref(),
                prof_path,
                &extra_profiles,
            )
        };

        let mut diagnostics = Vec::new();
        let mut parsed_vxl: Option<VxlDocument> = None;
        if let Some(ref pv) = paired {
            match read_target_bytes(&pv.target, MAX_VXL_READ_BYTES).and_then(|vb| parse_vxl(&vb)) {
                Ok(v) => parsed_vxl = Some(v),
                Err(e) => diagnostics.push(VxlDiagnostic {
                    severity: "warn".to_string(),
                    code: "PAIRED_VXL_ERROR".to_string(),
                    message: format!("Could not parse paired VXL '{}': {}", pv.name, e),
                    part_name: Some(pv.name.clone()),
                    section_name: None,
                }),
            }
        }

        let vxl_names = parsed_vxl.as_ref().map(VxlDocument::section_names);
        let pairs = vxl_names
            .as_deref()
            .map(|names| pair_hva_to_vxl(names, &hva));
        let summaries = summarize_hva_sections(&hva);

        let sections: Vec<HvaInspectSectionInfo> = summaries
            .into_iter()
            .map(|sum| {
                if let (Some(ref vxl), Some(ref pair_list)) = (&parsed_vxl, &pairs) {
                    if let Some(p) = pair_list
                        .iter()
                        .find(|p| p.hva_section_index == Some(sum.index))
                    {
                        let scale = vxl.sections.get(p.vxl_section_index).map(|s| s.scale);
                        return HvaInspectSectionInfo {
                            index: sum.index,
                            name: sum.name,
                            is_animated: sum.is_animated,
                            max_translation_delta: sum.max_translation_delta,
                            min_translation: sum.min_translation,
                            max_translation: sum.max_translation,
                            pair_status: p.match_kind.clone(),
                            paired_vxl_index: Some(p.vxl_section_index),
                            paired_vxl_name: Some(p.vxl_name.clone()),
                            vxl_scale: scale,
                        };
                    }
                    HvaInspectSectionInfo {
                        index: sum.index,
                        name: sum.name,
                        is_animated: sum.is_animated,
                        max_translation_delta: sum.max_translation_delta,
                        min_translation: sum.min_translation,
                        max_translation: sum.max_translation,
                        pair_status: "orphan".to_string(),
                        paired_vxl_index: None,
                        paired_vxl_name: None,
                        vxl_scale: None,
                    }
                } else {
                    HvaInspectSectionInfo {
                        index: sum.index,
                        name: sum.name,
                        is_animated: sum.is_animated,
                        max_translation_delta: sum.max_translation_delta,
                        min_translation: sum.min_translation,
                        max_translation: sum.max_translation,
                        pair_status: "unpaired".to_string(),
                        paired_vxl_index: None,
                        paired_vxl_name: None,
                        vxl_scale: None,
                    }
                }
            })
            .collect();

        diagnostics.extend(collect_hva_diagnostics(
            &hva,
            Some(&file_name),
            vxl_names.as_deref(),
        ));

        let (paired_vxl_target, paired_vxl_name, paired_vxl_origin) = match paired {
            Some(pv) => (Some(pv.target), Some(pv.name), Some(pv.origin_label)),
            None => (None, None, None),
        };

        Ok(HvaInspectInfo {
            file_name,
            header_id: hva.header_id,
            num_frames: hva.num_frames,
            num_sections: hva.num_sections,
            file_size,
            paired_vxl_target,
            paired_vxl_name,
            paired_vxl_origin,
            sections,
            matrices: hva.matrices,
            diagnostics,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn bind_vxl_hva(
    app: AppHandle,
    session_id: String,
    part_index: usize,
    hva_target: Option<MediaTarget>,
) -> AmeResult<BindVxlHvaResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_vxl_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("VXL session '{}' not found or expired.", session_id))
        })?;

        let loaded = if let Some(ht) = hva_target {
            let bytes = read_target_bytes(&ht, MAX_HVA_READ_BYTES)?;
            let doc = parse_hva_bytes(&bytes)?;
            let meta = DiscoveredCompanion {
                name: ht.display_name(),
                origin_label: ht.full_tooltip(),
                target: ht,
            };
            Some((doc, meta))
        } else {
            None
        };

        let mut sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
        if part_index >= sess.parts.len() {
            return Err(AmeError::InvalidName(format!(
                "VXL part index {} out of range (0..{}).",
                part_index,
                sess.parts.len()
            )));
        }

        let target_part_name = sess.parts[part_index].name.clone();
        sess.load_diagnostics.retain(|d| {
            !(d.code == "HVA_PARSE_ERROR" && d.part_name.as_deref() == Some(target_part_name.as_str()))
        });

        let hva_info = {
            let part = &mut sess.parts[part_index];
            match loaded {
                Some((h, m)) => {
                    let info = build_part_hva_info(&part.doc, &h, &m);
                    part.hva = Some(h);
                    part.hva_meta = Some(m);
                    Some(info)
                }
                None => {
                    part.hva = None;
                    part.hva_meta = None;
                    None
                }
            }
        };

        let diagnostics = collect_session_diagnostics(&sess);
        let worst = compute_session_worst_bounds(&sess);
        drop(sess);
        state.trim_vxl_sessions_budget();

        Ok(BindVxlHvaResponse {
            part_index,
            hva: hva_info,
            max_hva_frames: worst.max_hva_frames,
            worst_bounds_min: worst.min,
            worst_bounds_max: worst.max,
            worst_center: worst.center,
            worst_radius: worst.radius,
            diagnostics,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn pick_vxl_companion_file(kind: String) -> AmeResult<Option<MediaTarget>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (title, label, exts): (&str, &str, &[&str]) =
            match kind.trim().to_ascii_lowercase().as_str() {
                "vxl" => ("Select VXL Voxel File", "Voxel models (*.vxl)", &["vxl"]),
                "hva" => ("Select HVA Animation File", "HVA animations (*.hva)", &["hva"]),
                "vpl" => ("Select VPL Lookup File", "Voxel palette lookup (*.vpl)", &["vpl"]),
                "csv" => ("Select HVA Matrix CSV File", "CSV files (*.csv)", &["csv"]),
                other => {
                    return Err(AmeError::InvalidName(format!(
                        "Unsupported companion file kind '{}'.",
                        other
                    )));
                }
            };

        let picked = rfd::FileDialog::new()
            .set_title(title)
            .add_filter(label, exts)
            .pick_file();
        Ok(picked.map(|p| MediaTarget::Disk {
            path: strip_verbatim_prefix(&p).to_string_lossy().to_string(),
        }))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn begin_vxl_capture(
    app: AppHandle,
    width: u32,
    height: u32,
    expected_frames: u32,
) -> AmeResult<BeginVxlCaptureResponse> {
    if width == 0 || height == 0 || width > MAX_CAPTURE_DIM || height > MAX_CAPTURE_DIM {
        return Err(AmeError::InvalidName(format!(
            "Capture dimensions {}x{} must be within 1..={}.",
            width, height, MAX_CAPTURE_DIM
        )));
    }
    if expected_frames == 0 || expected_frames > MAX_CAPTURE_FRAMES {
        return Err(AmeError::InvalidName(format!(
            "Capture frame count {} must be within 1..={}.",
            expected_frames, MAX_CAPTURE_FRAMES
        )));
    }
    let frame_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| AmeError::InvalidName("Capture frame size overflow.".to_string()))?;
    if frame_bytes > MAX_VXL_CAPTURE_TOTAL_BYTES {
        return Err(AmeError::InvalidName(
            "Single capture frame exceeds maximum 256 MiB capture buffer.".to_string(),
        ));
    }

    let state = app.state::<AppState>();
    let mut frames = Vec::with_capacity(expected_frames as usize);
    frames.resize_with(expected_frames as usize, || None);
    let capture_id = state.insert_vxl_capture(VxlCaptureBuffer {
        width,
        height,
        expected_frames,
        frames,
    });
    Ok(BeginVxlCaptureResponse { capture_id })
}

#[tauri::command]
pub async fn push_vxl_capture_frame(
    app: AppHandle,
    capture_id: String,
    frame_index: u32,
    rgba_base64: String,
    shadow_alpha_base64: Option<String>,
) -> AmeResult<PushVxlCaptureFrameResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let buf_arc = state.get_vxl_capture(&capture_id).ok_or_else(|| {
            AmeError::NotFound(format!(
                "VXL capture session '{}' not found or expired.",
                capture_id
            ))
        })?;

        let rgba = decode_base64_str(&rgba_base64)?;
        let raw_shadow = match shadow_alpha_base64 {
            Some(ref s) if !s.trim().is_empty() => Some(decode_base64_str(s)?),
            _ => None,
        };

        let other_bytes = state.vxl_other_captures_bytes(&capture_id);
        let mut buf = buf_arc.lock().unwrap_or_else(|e| e.into_inner());
        let fidx = frame_index as usize;
        if fidx >= buf.expected_frames as usize {
            return Err(AmeError::InvalidName(format!(
                "Capture frame index {} out of range (0..{}).",
                frame_index, buf.expected_frames
            )));
        }

        let px_count = (buf.width as usize) * (buf.height as usize);
        let expected_rgba = px_count * 4;
        if rgba.len() != expected_rgba {
            return Err(AmeError::DecodeError(format!(
                "Capture frame {} RGBA byte length {} does not match {}x{} ({}).",
                frame_index,
                rgba.len(),
                buf.width,
                buf.height,
                expected_rgba
            )));
        }

        let shadow_alpha = match raw_shadow {
            Some(s) if s.len() == px_count => Some(s),
            Some(s) if s.len() == expected_rgba => {
                Some(s.chunks_exact(4).map(|px| px[3]).collect())
            }
            Some(s) => {
                return Err(AmeError::DecodeError(format!(
                    "Capture frame {} shadow alpha length {} does not match {} pixels.",
                    frame_index,
                    s.len(),
                    px_count
                )));
            }
            None => None,
        };

        let new_frame = VxlCaptureFrame { rgba, shadow_alpha };
        let prev_slot_bytes = buf.frames[fidx]
            .as_ref()
            .map_or(0, VxlCaptureFrame::storage_bytes);
        let next_buf_bytes = buf
            .storage_bytes()
            .saturating_sub(prev_slot_bytes)
            .saturating_add(new_frame.storage_bytes());
        if other_bytes.saturating_add(next_buf_bytes) > MAX_VXL_CAPTURE_TOTAL_BYTES {
            return Err(AmeError::Io(
                "VXL capture buffer exceeded 256 MiB RAM limit; reduce resolution or frame count."
                    .to_string(),
            ));
        }

        buf.frames[fidx] = Some(new_frame);
        Ok(PushVxlCaptureFrameResponse {
            stored: buf.stored_count(),
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn finish_vxl_capture(
    app: AppHandle,
    capture_id: String,
    format: String,
    dest_location: Location,
    file_name: String,
    separator: Option<String>,
    layout: Option<String>,
    columns: Option<usize>,
    padding: Option<u32>,
    fps: Option<u16>,
    loop_count: Option<u16>,
    palette_colors_rgb8: Option<Vec<[u8; 3]>>,
    apply_mode: Option<PaletteApplyMode>,
    preserve_zero: Option<bool>,
    protect_remap_band: Option<bool>,
    include_shadows: Option<bool>,
    use_compression: Option<bool>,
    auto_trim: Option<bool>,
    auto_radar: Option<bool>,
    transparent_bg: Option<bool>,
    bg_rgb: Option<[u8; 3]>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<FinishVxlCaptureResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let buf_arc = state.take_vxl_capture(&capture_id).ok_or_else(|| {
            AmeError::NotFound(format!(
                "VXL capture session '{}' not found or expired.",
                capture_id
            ))
        })?;
        let (width, height, frames) = {
            let mut guard = buf_arc.lock().unwrap_or_else(|e| e.into_inner());
            let collected: Vec<VxlCaptureFrame> =
                guard.frames.drain(..).flatten().collect();
            (guard.width, guard.height, collected)
        };
        if frames.is_empty() {
            return Err(AmeError::InvalidName(
                "No frames were pushed to the VXL capture session.".to_string(),
            ));
        }

        let frame_count = frames.len();
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let transp = transparent_bg.unwrap_or(true);
        let bg = bg_rgb.unwrap_or([0, 0, 0]);
        let fmt_norm = format.trim().to_ascii_lowercase();

        match fmt_norm.as_str() {
            "png" => {
                let first = &frames[0].rgba;
                let png_rgba = if transp {
                    first.clone()
                } else {
                    composite_rgba_onto_bg(first, bg)
                };
                let encoded = encode_rgba_to_png(&png_rgba, width, height)?;
                let res = save_single_output(
                    &state,
                    &encoded,
                    dest_location,
                    file_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlCaptured",
                    VXL_SAVE_OPTS,
                )?;
                let saved_name = res.saved_name;
                Ok(FinishVxlCaptureResponse {
                    saved_names: vec![saved_name.clone()],
                    saved_name,
                    frame_count: 1,
                    transfer_result: res.transfer_result,
                })
            }
            "pngseq" | "png_seq" => {
                let base_valid = validate_filename(&file_name)?;
                let stem = strip_file_extension(&base_valid).to_string();
                let sep = separator.unwrap_or_else(|| " ".to_string());
                let mut outputs = Vec::with_capacity(frame_count);
                for (idx, fr) in frames.iter().enumerate() {
                    let out_name = format!("{}{}{:04}.png", stem, sep, idx);
                    let png_bytes = if transp {
                        encode_rgba_to_png(&fr.rgba, width, height)?
                    } else {
                        let comp = composite_rgba_onto_bg(&fr.rgba, bg);
                        encode_rgba_to_png(&comp, width, height)?
                    };
                    outputs.push((out_name, png_bytes));
                }
                let (created, tr) = save_batch_outputs(
                    &state,
                    outputs,
                    &dest_location,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlCaptured",
                    VXL_SAVE_OPTS,
                )?;
                let saved_name = created.first().cloned().unwrap_or(base_valid);
                Ok(FinishVxlCaptureResponse {
                    saved_name,
                    saved_names: created,
                    frame_count,
                    transfer_result: tr,
                })
            }
            "spritesheet" | "sprite_sheet" => {
                let lay = layout
                    .unwrap_or_else(|| "grid".to_string())
                    .to_ascii_lowercase();
                let (cols, rows) = match lay.as_str() {
                    "horizontal" => (frame_count, 1usize),
                    "vertical" => (1usize, frame_count),
                    _ => {
                        let c = columns.unwrap_or(8).clamp(1, frame_count.max(1));
                        let r = frame_count.div_ceil(c);
                        (c, r)
                    }
                };
                let pad = padding.unwrap_or(0).min(128);
                let sheet_w = (cols as u32)
                    .checked_mul(width)
                    .and_then(|v| {
                        v.checked_add(pad.saturating_mul((cols as u32).saturating_sub(1)))
                    })
                    .ok_or_else(|| AmeError::InvalidName("Sprite sheet width overflow.".into()))?;
                let sheet_h = (rows as u32)
                    .checked_mul(height)
                    .and_then(|v| {
                        v.checked_add(pad.saturating_mul((rows as u32).saturating_sub(1)))
                    })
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
                let sheet_px = (sheet_w as usize)
                    .checked_mul(sheet_h as usize)
                    .and_then(|v| v.checked_mul(4))
                    .ok_or_else(|| AmeError::InvalidName("Sprite sheet allocation overflow.".into()))?;
                let mut sheet_rgba = vec![0u8; sheet_px];
                if !transp {
                    let fill = [bg[0], bg[1], bg[2], 255];
                    for px in sheet_rgba.chunks_exact_mut(4) {
                        px.copy_from_slice(&fill);
                    }
                }
                let row_bytes = (width as usize) * 4;
                for (slot, fr) in frames.iter().enumerate() {
                    let c = (slot % cols) as u32;
                    let r = (slot / cols) as u32;
                    let ox = c * (width + pad);
                    let oy = r * (height + pad);
                    let src_owned;
                    let src: &[u8] = if transp {
                        &fr.rgba
                    } else {
                        src_owned = composite_rgba_onto_bg(&fr.rgba, bg);
                        &src_owned
                    };
                    for y in 0..height {
                        let srow = (y as usize) * row_bytes;
                        let drow = ((oy + y) * sheet_w + ox) as usize * 4;
                        sheet_rgba[drow..drow + row_bytes]
                            .copy_from_slice(&src[srow..srow + row_bytes]);
                    }
                }
                let encoded = encode_rgba_to_png(&sheet_rgba, sheet_w, sheet_h)?;
                let res = save_single_output(
                    &state,
                    &encoded,
                    dest_location,
                    file_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlCaptured",
                    VXL_SAVE_OPTS,
                )?;
                let saved_name = res.saved_name;
                Ok(FinishVxlCaptureResponse {
                    saved_names: vec![saved_name.clone()],
                    saved_name,
                    frame_count,
                    transfer_result: res.transfer_result,
                })
            }
            "gif" => {
                if width > u16::MAX as u32 || height > u16::MAX as u32 {
                    return Err(AmeError::InvalidName(format!(
                        "GIF dimensions {}x{} exceed maximum 65535x65535.",
                        width, height
                    )));
                }
                let pal = match palette_colors_rgb8.as_deref() {
                    Some(raw) if !raw.is_empty() => vec_to_palette(raw),
                    _ => {
                        let refs: Vec<&[u8]> = frames.iter().map(|f| f.rgba.as_slice()).collect();
                        build_adaptive_gif_palette(&refs, transp, bg)
                    }
                };
                let mode = apply_mode.unwrap_or(PaletteApplyMode::PerceptualRedmean);
                let protect = protect_remap_band.unwrap_or(false) && palette_colors_rgb8.is_some();
                let fps_val = fps.unwrap_or(15).clamp(1, 60);
                let delay_cs = (100.0 / fps_val as f64).round().clamp(2.0, 65535.0) as u16;
                let disposal = if transp { 2 } else { 1 };

                let mut gif_frames = Vec::with_capacity(frame_count);
                for fr in &frames {
                    let indices = if transp {
                        quantize_rgba_frame(width, height, &fr.rgba, &pal, mode, true, protect)
                    } else {
                        let comp = composite_rgba_onto_bg(&fr.rgba, bg);
                        quantize_rgba_frame(width, height, &comp, &pal, mode, false, protect)
                    };
                    gif_frames.push(GifIndexedFrame {
                        indices,
                        delay_cs,
                        disposal,
                    });
                }

                let encoded = encode_gif89a_indexed(
                    width as u16,
                    height as u16,
                    &pal,
                    if transp { Some(0) } else { None },
                    loop_count,
                    &gif_frames,
                )?;
                let res = save_single_output(
                    &state,
                    &encoded,
                    dest_location,
                    file_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlCaptured",
                    VXL_SAVE_OPTS,
                )?;
                let saved_name = res.saved_name;
                Ok(FinishVxlCaptureResponse {
                    saved_names: vec![saved_name.clone()],
                    saved_name,
                    frame_count,
                    transfer_result: res.transfer_result,
                })
            }
            "shpts" | "shp_ts" | "shptd" | "shp_td" => {
                if width > MAX_SHP_DIM || height > MAX_SHP_DIM {
                    return Err(AmeError::InvalidName(format!(
                        "SHP dimensions {}x{} exceed maximum {}x{}.",
                        width, height, MAX_SHP_DIM, MAX_SHP_DIM
                    )));
                }
                let shp_fmt = if fmt_norm.contains("td") {
                    ShpFormat::Td
                } else {
                    ShpFormat::Ts
                };
                let pal = match palette_colors_rgb8.as_deref() {
                    Some(raw) if !raw.is_empty() => vec_to_palette(raw),
                    _ => grayscale_palette(),
                };
                let mode = apply_mode.unwrap_or(PaletteApplyMode::PerceptualRedmean);
                let pres0 = preserve_zero.unwrap_or(true);
                let protect = protect_remap_band.unwrap_or(true);
                let do_comp = use_compression.unwrap_or(true);
                let do_trim = auto_trim.unwrap_or(true);
                let do_radar = auto_radar.unwrap_or(true);
                let with_shadows = include_shadows.unwrap_or(false);

                let w16 = width as u16;
                let h16 = height as u16;
                let def_comp = if shp_fmt == ShpFormat::Td {
                    ShpFrameCompression::Lcw
                } else {
                    ShpFrameCompression::RleZero
                };
                let def_flags = if shp_fmt == ShpFormat::Ts { 2 } else { 0 };

                let mut shp_frames =
                    Vec::with_capacity(if with_shadows { frame_count * 2 } else { frame_count });
                for fr in &frames {
                    let indices =
                        quantize_rgba_frame(width, height, &fr.rgba, &pal, mode, pres0, protect);
                    let mut sf = ShpFrame::from_canvas(
                        w16,
                        h16,
                        &indices,
                        def_comp,
                        [0, 0, 0],
                        def_flags,
                        None,
                    );
                    if sf.cw == 0 || sf.ch == 0 {
                        sf.compression = ShpFrameCompression::Empty;
                        sf.flags = 0;
                    } else if do_radar {
                        sf.radar_color = compute_radar_color(&sf.indices, &pal);
                    }
                    shp_frames.push(sf);
                }

                if with_shadows {
                    for fr in &frames {
                        if let Some(ref sa) = fr.shadow_alpha {
                            let mask: Vec<u8> =
                                sa.iter().map(|&a| if a >= 64 { 1 } else { 0 }).collect();
                            let mut sf = ShpFrame::from_canvas(
                                w16,
                                h16,
                                &mask,
                                def_comp,
                                [0, 0, 0],
                                def_flags,
                                None,
                            );
                            if sf.cw == 0 || sf.ch == 0 {
                                sf.compression = ShpFrameCompression::Empty;
                                sf.flags = 0;
                            }
                            shp_frames.push(sf);
                        } else {
                            shp_frames.push(ShpFrame::empty([0, 0, 0]));
                        }
                    }
                }

                let total_out_frames = shp_frames.len();
                let doc = ShpDocument {
                    format: shp_fmt,
                    width: w16,
                    height: h16,
                    frames: shp_frames,
                };
                let encoded = encode_shp(&doc, shp_fmt, do_comp, do_trim, do_radar, Some(&pal))?;
                let res = save_single_output(
                    &state,
                    &encoded,
                    dest_location,
                    file_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlRenderedToShp",
                    VXL_SAVE_OPTS,
                )?;
                let saved_name = res.saved_name;
                Ok(FinishVxlCaptureResponse {
                    saved_names: vec![saved_name.clone()],
                    saved_name,
                    frame_count: total_out_frames,
                    transfer_result: res.transfer_result,
                })
            }
            other => Err(AmeError::UnsupportedFormat(format!(
                "Unsupported VXL capture export format '{}'.",
                other
            ))),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn cancel_vxl_capture(app: AppHandle, capture_id: String) -> AmeResult<()> {
    let state = app.state::<AppState>();
    state.remove_vxl_capture(&capture_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_vxl_geometry(
    app: AppHandle,
    session_id: String,
    format: String,
    frame_index: Option<u32>,
    part_indices: Option<Vec<usize>>,
    palette_colors_rgb8: Option<Vec<[u8; 3]>>,
    pal_format: Option<PaletteFormat>,
    dest_location: Location,
    file_name: String,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<ExportVxlGeometryResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_vxl_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("VXL session '{}' not found or expired.", session_id))
        })?;

        let selected: Vec<(String, VxlDocument, Option<HvaDocument>)> = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let total = sess.parts.len();
            let idxs: Vec<usize> = match part_indices {
                Some(ref raw) if !raw.is_empty() => {
                    let mut seen = HashSet::new();
                    raw.iter()
                        .copied()
                        .filter(|&i| i < total && seen.insert(i))
                        .collect()
                }
                _ => (0..total).collect(),
            };
            if idxs.is_empty() {
                return Err(AmeError::InvalidName(
                    "No valid VXL parts selected for export.".to_string(),
                ));
            }
            idxs.into_iter()
                .map(|i| {
                    let p = &sess.parts[i];
                    (p.name.clone(), p.doc.clone(), p.hva.clone())
                })
                .collect()
        };

        let pal = match palette_colors_rgb8.as_deref() {
            Some(raw) if !raw.is_empty() => vec_to_palette(raw),
            _ => {
                if !selected[0].1.embedded_palette_is_empty() {
                    selected[0].1.embedded_palette_rgb8()
                } else {
                    grayscale_palette()
                }
            }
        };
        let frame_idx = frame_index.unwrap_or(0) as usize;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let valid_name = validate_filename(&file_name)?;
        let fmt_norm = format.trim().to_ascii_lowercase();

        match fmt_norm.as_str() {
            "obj" => {
                let mtl_name = format!("{}.mtl", strip_file_extension(&valid_name));
                let refs: Vec<(&str, &VxlDocument, Option<&HvaDocument>)> = selected
                    .iter()
                    .map(|(n, d, h)| (n.as_str(), d, h.as_ref()))
                    .collect();
                let (obj_text, mtl_text) =
                    export_vxl_obj_mtl(&refs, frame_idx, &pal, &mtl_name);
                let (created, tr) = save_batch_outputs(
                    &state,
                    vec![
                        (valid_name.clone(), obj_text.into_bytes()),
                        (mtl_name.clone(), mtl_text.into_bytes()),
                    ],
                    &dest_location,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlGeometryExported",
                    VXL_SAVE_OPTS,
                )?;
                let saved_obj = created.first().cloned().unwrap_or(valid_name);
                let extra = if created.len() > 1 {
                    created[1..].to_vec()
                } else {
                    Vec::new()
                };
                Ok(ExportVxlGeometryResponse {
                    saved_name: saved_obj,
                    extra_files: extra,
                    transfer_result: tr,
                })
            }
            "ply" => {
                let refs: Vec<(&str, &VxlDocument, Option<&HvaDocument>)> = selected
                    .iter()
                    .map(|(n, d, h)| (n.as_str(), d, h.as_ref()))
                    .collect();
                let ply_text = export_vxl_ply(&refs, frame_idx, &pal);
                let res = save_single_output(
                    &state,
                    ply_text.as_bytes(),
                    dest_location,
                    valid_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlGeometryExported",
                    VXL_SAVE_OPTS,
                )?;
                Ok(ExportVxlGeometryResponse {
                    saved_name: res.saved_name,
                    extra_files: Vec::new(),
                    transfer_result: res.transfer_result,
                })
            }
            "report" | "txt" => {
                let diags_vec: Vec<Vec<VxlDiagnostic>> = selected
                    .iter()
                    .map(|(n, d, h)| collect_vxl_diagnostics(d, Some(n), h.as_ref(), true))
                    .collect();
                let refs: Vec<(&str, &VxlDocument, Option<&HvaDocument>, &[VxlDiagnostic])> =
                    selected
                        .iter()
                        .zip(diags_vec.iter())
                        .map(|((n, d, h), ds)| (n.as_str(), d, h.as_ref(), ds.as_slice()))
                        .collect();
                let report = export_vxl_report(&refs);
                let res = save_single_output(
                    &state,
                    report.as_bytes(),
                    dest_location,
                    valid_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "vxlReportExported",
                    VXL_SAVE_OPTS,
                )?;
                Ok(ExportVxlGeometryResponse {
                    saved_name: res.saved_name,
                    extra_files: Vec::new(),
                    transfer_result: res.transfer_result,
                })
            }
            "embeddedpal" | "embedded_pal" | "pal" => {
                let emb_rgb8 = selected
                    .iter()
                    .find(|(_, d, _)| !d.embedded_palette_is_empty())
                    .map(|(_, d, _)| d.embedded_palette_rgb8())
                    .ok_or_else(|| {
                        AmeError::NotFound(
                            "Selected VXL part has an empty embedded palette.".to_string(),
                        )
                    })?;
                let bytes = match pal_format.unwrap_or(PaletteFormat::Westwood6Bit) {
                    PaletteFormat::Westwood6Bit => encode_westwood_pal(&emb_rgb8).to_vec(),
                    PaletteFormat::Westwood8Bit => encode_westwood_pal_8bit(&emb_rgb8).to_vec(),
                    PaletteFormat::JascPal => encode_jasc_pal(&emb_rgb8),
                };
                let res = save_single_output(
                    &state,
                    &bytes,
                    dest_location,
                    valid_name,
                    policy,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    "paletteExtracted",
                    VXL_SAVE_OPTS,
                )?;
                Ok(ExportVxlGeometryResponse {
                    saved_name: res.saved_name,
                    extra_files: Vec::new(),
                    transfer_result: res.transfer_result,
                })
            }
            other => Err(AmeError::UnsupportedFormat(format!(
                "Unsupported VXL geometry export format '{}'.",
                other
            ))),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_hva_data(
    app: AppHandle,
    target: MediaTarget,
    format: String,
    dest_location: Location,
    file_name: String,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<ExportHvaDataResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let bytes = read_target_bytes(&target, MAX_HVA_READ_BYTES)?;
        let hva = parse_hva_bytes(&bytes)?;
        let out_text = match format.trim().to_ascii_lowercase().as_str() {
            "csv" => export_hva_csv(&hva),
            "json" => export_hva_json(&hva)?,
            other => {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported HVA export format '{}'.",
                    other
                )));
            }
        };
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let res = save_single_output(
            &state,
            out_text.as_bytes(),
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "hvaExported",
            VXL_SAVE_OPTS,
        )?;
        Ok(ExportHvaDataResponse {
            saved_name: res.saved_name,
            transfer_result: res.transfer_result,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn vxl_clipboard_summary(clip: &VxlSectionClipboardPayload) -> VxlSectionClipboardSummary {
    let total_voxels = clip
        .items
        .iter()
        .fold(0u32, |acc, it| acc.saturating_add(it.section.voxels.len() as u32));
    let has_hva_tracks = clip.items.iter().any(|it| it.hva_frames.is_some());
    let section_names = clip.items.iter().map(|it| it.section.name.clone()).collect();
    VxlSectionClipboardSummary {
        source_name: clip.source_name.clone(),
        source_normal_type: clip.source_normal_type,
        section_count: clip.items.len(),
        total_voxels,
        has_hva_tracks,
        section_names,
    }
}

fn target_to_writable_dest(target: &MediaTarget) -> Option<(Location, String)> {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let parent = p.parent()?;
            let name = p.file_name()?.to_str()?.to_string();
            Some((
                Location::Dir {
                    path: parent.to_string_lossy().into_owned(),
                },
                name,
            ))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_name,
            ..
        } => Some((
            Location::Mix {
                root_path: root_path.clone(),
                nested_chain: nested_chain.clone(),
            },
            entry_name.clone(),
        )),
        MediaTarget::BuiltinPalette { .. } | MediaTarget::BagEntry { .. } => None,
    }
}

fn locations_same_dest(a: &Location, b: &Location) -> bool {
    match (a, b) {
        (Location::Dir { path: pa }, Location::Dir { path: pb }) => {
            normalize_root_key(&canonical_clean_path(Path::new(pa)).to_string_lossy())
                == normalize_root_key(&canonical_clean_path(Path::new(pb)).to_string_lossy())
        }
        (
            Location::Mix {
                root_path: ra,
                nested_chain: ca,
            },
            Location::Mix {
                root_path: rb,
                nested_chain: cb,
            },
        ) => {
            ca.len() == cb.len()
                && ca.iter().zip(cb.iter()).all(|(x, y)| x.id == y.id)
                && normalize_root_key(&canonical_clean_path(Path::new(ra)).to_string_lossy())
                    == normalize_root_key(&canonical_clean_path(Path::new(rb)).to_string_lossy())
        }
        _ => false,
    }
}

#[tauri::command]
pub async fn vxl_clipboard_copy(
    app: AppHandle,
    session_id: String,
    part_index: Option<usize>,
    section_indices: Vec<usize>,
    source_name: Option<String>,
) -> AmeResult<VxlSectionClipboardSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sess_arc = state.get_vxl_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("VXL session '{}' not found or expired.", session_id))
        })?;

        let payload = {
            let sess = sess_arc.lock().unwrap_or_else(|e| e.into_inner());
            let p_idx = part_index.unwrap_or(0);
            let part = sess.parts.get(p_idx).ok_or_else(|| {
                AmeError::InvalidName(format!(
                    "VXL part index {} out of range (0..{}).",
                    p_idx,
                    sess.parts.len()
                ))
            })?;

            let total = part.doc.sections.len();
            let mut seen = HashSet::new();
            let idxs: Vec<usize> = section_indices
                .iter()
                .copied()
                .filter(|&i| i < total && seen.insert(i))
                .collect();
            if idxs.is_empty() {
                return Err(AmeError::InvalidName(
                    "Select at least one valid VXL section to copy.".to_string(),
                ));
            }

            let hva_tracks = part.hva.as_ref().map(|h| {
                let names = part.doc.section_names();
                extract_vxl_section_hva_tracks(&names, h)
            });

            let items: Vec<VxlSectionTransferItem> = idxs
                .into_iter()
                .map(|si| VxlSectionTransferItem {
                    section: part.doc.sections[si].clone(),
                    hva_frames: hva_tracks
                        .as_ref()
                        .and_then(|tracks| tracks.get(si).cloned().flatten()),
                })
                .collect();

            VxlSectionClipboardPayload {
                source_name: source_name
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| part.name.clone()),
                source_normal_type: part.doc.primary_normal_type(),
                items,
            }
        };

        let summary = vxl_clipboard_summary(&payload);
        let mut guard = state
            .vxl_section_clipboard
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(payload);
        Ok(summary)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn vxl_clipboard_info(app: AppHandle) -> AmeResult<Option<VxlSectionClipboardSummary>> {
    let state = app.state::<AppState>();
    let guard = state
        .vxl_section_clipboard
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    Ok(guard.as_ref().map(vxl_clipboard_summary))
}

#[tauri::command]
pub fn vxl_clipboard_clear(app: AppHandle) -> AmeResult<()> {
    let state = app.state::<AppState>();
    let mut guard = state
        .vxl_section_clipboard
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = None;
    Ok(())
}

#[tauri::command]
pub async fn lookup_vxl_turret_offset(
    target: MediaTarget,
    location: Location,
    partner_location: Option<Location>,
    profile_dir: Option<String>,
    is_ts_hint: Option<bool>,
) -> AmeResult<Option<TurretOffsetLookup>> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let extra_profiles = collect_extra_profiles();
        let prof_path = profile_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(Path::new);
        Ok(discover_turret_offset(
            &target,
            &location,
            partner_location.as_ref(),
            prof_path,
            &extra_profiles,
            is_ts_hint.unwrap_or(false),
        ))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn edit_vxl_file(
    app: AppHandle,
    target: MediaTarget,
    dest_location: Location,
    file_name: String,
    op: VxlEditOp,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
    hva_sync_target: Option<MediaTarget>,
) -> AmeResult<EditVxlOrHvaResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let state = app.state::<AppState>();
        let raw = read_target_bytes(&target, MAX_VXL_READ_BYTES)?;
        let mut doc = parse_vxl(&raw)?;
        let old_vxl_names = doc.section_names();
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());

        let (out_bytes, summary, reason, hva_plan): (
            Vec<u8>,
            String,
            &'static str,
            Option<Vec<HvaSectionSyncPlanEntry>>,
        ) = match op {
            VxlEditOp::ConvertNormals {
                target_type,
                bake_from_geometry,
            } => {
                let msg = convert_normal_type(&mut doc, target_type, bake_from_geometry)?;
                (write_vxl(&doc)?, msg, "vxlEdited", None)
            }
            VxlEditOp::Repalette {
                source_palette_rgb8,
                target_palette_rgb8,
                apply_mode,
                preserve_zero,
                protect_remap_band,
            } => {
                let sp = vec_to_palette(&source_palette_rgb8);
                let dp = vec_to_palette(&target_palette_rgb8);
                let msg = repalette_vxl(
                    &mut doc,
                    &sp,
                    &dp,
                    apply_mode,
                    preserve_zero,
                    protect_remap_band,
                );
                (write_vxl(&doc)?, msg, "vxlEdited", None)
            }
            VxlEditOp::SetEmbeddedPalette { palette_rgb8 } => {
                let pal_arr = palette_rgb8.as_deref().map(vec_to_palette);
                let msg = set_embedded_palette(&mut doc, pal_arr.as_ref());
                (write_vxl(&doc)?, msg, "vxlEdited", None)
            }
            VxlEditOp::UpdateSectionMeta {
                section_index,
                name,
                scale,
                min_bounds,
                max_bounds,
                transform,
            } => {
                let msg = update_section_meta(
                    &mut doc,
                    section_index,
                    &name,
                    scale,
                    min_bounds,
                    max_bounds,
                    transform,
                )?;
                (write_vxl(&doc)?, msg, "vxlEdited", None)
            }
            VxlEditOp::BatchUpdateSectionMeta { updates } => {
                if updates.is_empty() {
                    return Err(AmeError::DecodeError(
                        "Batch section metadata update list cannot be empty.".to_string(),
                    ));
                }
                let count = updates.len();
                for upd in updates {
                    update_section_meta(
                        &mut doc,
                        upd.section_index,
                        &upd.name,
                        upd.scale,
                        upd.min_bounds,
                        upd.max_bounds,
                        upd.transform,
                    )?;
                }
                let msg = format!("Updated metadata for {count} section(s).");
                (write_vxl(&doc)?, msg, "vxlEdited", None)
            }
            VxlEditOp::RenameSections { names } => {
                let msg = rename_vxl_sections(&mut doc, names)?;
                let plan: Vec<HvaSectionSyncPlanEntry> = doc
                    .sections
                    .iter()
                    .enumerate()
                    .map(|(idx, s)| HvaSectionSyncPlanEntry {
                        new_name: s.name.clone(),
                        source: HvaSectionSource::ExistingVxlSection(idx),
                    })
                    .collect();
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::DuplicateSections { section_indices } => {
                let (msg, plan) = duplicate_vxl_sections(&mut doc, &section_indices)?;
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::DeleteSections { section_indices } => {
                let (msg, plan) = delete_vxl_sections(&mut doc, &section_indices)?;
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::ReorderSections { order } => {
                let (msg, plan) = reorder_vxl_sections(&mut doc, &order)?;
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::PasteSections {
                insert_at,
                convert_normals,
            } => {
                let items = {
                    let guard = state
                        .vxl_section_clipboard
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    guard
                        .as_ref()
                        .map(|c| c.items.clone())
                        .ok_or_else(|| {
                            AmeError::InvalidName("VXL section clipboard is empty.".to_string())
                        })?
                };
                let (msg, plan) =
                    insert_vxl_sections(&mut doc, items, insert_at, convert_normals)?;
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::ImportSections {
                source_target,
                source_hva_target,
                section_indices,
                insert_at,
                convert_normals,
            } => {
                reject_builtin_palette_vxl(&source_target)?;
                let src_raw = read_target_bytes(&source_target, MAX_VXL_READ_BYTES)?;
                let src_doc = parse_vxl(&src_raw)?;
                let src_hva_tracks = if let Some(ref ht) = source_hva_target {
                    reject_builtin_palette_vxl(ht)?;
                    match read_target_bytes(ht, MAX_HVA_READ_BYTES)
                        .and_then(|hb| parse_hva_bytes(&hb))
                    {
                        Ok(h) => Some(extract_vxl_section_hva_tracks(&src_doc.section_names(), &h)),
                        Err(_) => None,
                    }
                } else {
                    None
                };

                let src_total = src_doc.sections.len();
                let mut seen = HashSet::new();
                let idxs: Vec<usize> = section_indices
                    .iter()
                    .copied()
                    .filter(|&i| i < src_total && seen.insert(i))
                    .collect();
                if idxs.is_empty() {
                    return Err(AmeError::DecodeError(
                        "Select at least one valid section from the source VXL to import."
                            .to_string(),
                    ));
                }

                let items: Vec<VxlSectionTransferItem> = idxs
                    .into_iter()
                    .map(|si| VxlSectionTransferItem {
                        section: src_doc.sections[si].clone(),
                        hva_frames: src_hva_tracks
                            .as_ref()
                            .and_then(|tracks| tracks.get(si).cloned().flatten()),
                    })
                    .collect();
                let (msg, plan) =
                    insert_vxl_sections(&mut doc, items, insert_at, convert_normals)?;
                (write_vxl(&doc)?, msg, "vxlEdited", Some(plan))
            }
            VxlEditOp::GenerateIdentityHva {} => {
                let names = doc.section_names();
                let header_id = strip_file_extension(&file_name);
                let hva = generate_identity_hva_from_vxl(header_id, &names);
                let encoded = crate::media::hva::write_hva(&hva)?;
                let msg = format!(
                    "Generated identity HVA with {} section(s), 1 frame.",
                    names.len()
                );
                (encoded, msg, "hvaGenerated", None)
            }
        };

        let synced_hva_payload: Option<(Location, String, Vec<u8>)> =
            if let (Some(ref h_target), Some(ref plan)) = (&hva_sync_target, &hva_plan) {
                reject_builtin_palette_vxl(h_target)?;
                let (hva_loc, hva_name) = target_to_writable_dest(h_target).ok_or_else(|| {
                    AmeError::UnsupportedFormat(
                        "Companion HVA destination is not writable.".to_string(),
                    )
                })?;
                let h_raw = read_target_bytes(h_target, MAX_HVA_READ_BYTES)?;
                let h_doc = parse_hva_bytes(&h_raw)?;
                let synced_hva = apply_hva_section_sync_plan(&h_doc, &old_vxl_names, plan)?;
                let h_bytes = crate::media::hva::write_hva(&synced_hva)?;
                Some((hva_loc, hva_name, h_bytes))
            } else {
                None
            };

        if let Some((hva_loc, hva_name, hva_bytes)) = synced_hva_payload {
            if locations_same_dest(&hva_loc, &dest_location) && policy == ConflictPolicy::Overwrite
            {
                let (created, tr) = save_batch_outputs(
                    &state,
                    vec![(file_name.clone(), out_bytes), (hva_name.clone(), hva_bytes)],
                    &dest_location,
                    ConflictPolicy::Overwrite,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    reason,
                    VXL_SAVE_OPTS,
                )?;
                let is_locked = tr
                    .as_ref()
                    .map_or(false, |t| t.status == "swapLocked");
                let saved_vxl = created.first().cloned().unwrap_or(file_name);
                return Ok(EditVxlOrHvaResponse {
                    saved_name: saved_vxl,
                    summary,
                    transfer_result: tr,
                    hva_synced: if is_locked { None } else { Some(true) },
                    hva_saved_name: if is_locked { None } else { Some(hva_name) },
                });
            }

            let res = save_single_output(
                &state,
                &out_bytes,
                dest_location,
                file_name,
                policy,
                expected_dest_generation,
                source_pane_id.as_deref(),
                reason,
                VXL_SAVE_OPTS,
            )?;
            let is_locked = res
                .transfer_result
                .as_ref()
                .map_or(false, |t| t.status == "swapLocked");
            if is_locked {
                return Ok(EditVxlOrHvaResponse {
                    saved_name: res.saved_name,
                    summary,
                    transfer_result: res.transfer_result,
                    hva_synced: None,
                    hva_saved_name: None,
                });
            }
            let h_res = save_single_output(
                &state,
                &hva_bytes,
                hva_loc,
                hva_name,
                ConflictPolicy::Overwrite,
                None,
                source_pane_id.as_deref(),
                "hvaEdited",
                VXL_SAVE_OPTS,
            )?;
            return Ok(EditVxlOrHvaResponse {
                saved_name: res.saved_name,
                summary,
                transfer_result: res.transfer_result,
                hva_synced: Some(true),
                hva_saved_name: Some(h_res.saved_name),
            });
        }

        let res = save_single_output(
            &state,
            &out_bytes,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            reason,
            VXL_SAVE_OPTS,
        )?;
        Ok(EditVxlOrHvaResponse {
            saved_name: res.saved_name,
            summary,
            transfer_result: res.transfer_result,
            hva_synced: None,
            hva_saved_name: None,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Maximum number of frames accepted by [`HvaEditOp::ReplaceFrames`].
const MAX_REPLACE_HVA_FRAMES: usize = 4096;

/// Validates an atomic replacement list of section names (`1..=15` printable ASCII each).
fn validate_section_names(
    names: Vec<String>,
    expected_count: usize,
    label: &str,
) -> AmeResult<Vec<String>> {
    if expected_count == 0 {
        return Err(AmeError::DecodeError(format!(
            "{label} has no sections to rename."
        )));
    }
    if names.len() != expected_count {
        return Err(AmeError::DecodeError(format!(
            "Section name count ({}) does not match {label} section count ({expected_count}).",
            names.len()
        )));
    }
    let mut cleaned = Vec::with_capacity(expected_count);
    for (si, raw) in names.into_iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.len() > 15
            || !trimmed.bytes().all(|b| (0x20..=0x7E).contains(&b))
        {
            return Err(AmeError::DecodeError(format!(
                "Section #{si} name must be 1 to 15 printable ASCII characters."
            )));
        }
        cleaned.push(trimmed.to_string());
    }
    Ok(cleaned)
}

/// Atomically renames all sections in `doc` after validating every name upfront.
fn rename_vxl_sections(doc: &mut VxlDocument, names: Vec<String>) -> AmeResult<String> {
    let cleaned = validate_section_names(names, doc.sections.len(), "VXL")?;
    let count = cleaned.len();
    for (sec, name) in doc.sections.iter_mut().zip(cleaned) {
        sec.name = name;
    }
    Ok(format!("Renamed {count} VXL section(s)."))
}

/// Atomically renames all sections in `hva` without modifying its animation matrices.
fn rename_hva_sections(hva: &mut HvaDocument, names: Vec<String>) -> AmeResult<String> {
    let cleaned = validate_section_names(names, hva.section_names.len(), "HVA")?;
    let count = cleaned.len();
    hva.section_names = cleaned;
    Ok(format!("Renamed {count} HVA section(s)."))
}

/// Replaces all frames (and optionally section names) of `hva`, validating counts, ASCII name
/// bounds, and finiteness of every matrix component before mutating the document.
fn replace_hva_frames(
    hva: &mut HvaDocument,
    frames: Vec<Vec<[f32; 12]>>,
    section_names: Option<Vec<String>>,
) -> AmeResult<String> {
    let ns = hva.section_names.len();
    if frames.is_empty() || frames.len() > MAX_REPLACE_HVA_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "Frame count ({}) must be between 1 and {MAX_REPLACE_HVA_FRAMES}.",
            frames.len()
        )));
    }
    if ns == 0 {
        return Err(AmeError::DecodeError(
            "HVA has no sections to animate.".to_string(),
        ));
    }
    let validated_names = if let Some(names) = section_names {
        Some(validate_section_names(names, ns, "HVA")?)
    } else {
        None
    };
    if frames.len().saturating_mul(ns) > crate::media::hva::MAX_HVA_MATRICES {
        return Err(AmeError::DecodeError(
            "Replacement frames would exceed the HVA matrix safety limit.".to_string(),
        ));
    }
    for (fi, frame) in frames.iter().enumerate() {
        if frame.len() != ns {
            return Err(AmeError::DecodeError(format!(
                "Frame #{fi} has {} matrices but the HVA has {ns} section(s).",
                frame.len()
            )));
        }
        if frame.iter().any(|m| m.iter().any(|v| !v.is_finite())) {
            return Err(AmeError::DecodeError(format!(
                "Frame #{fi} contains a non-finite matrix value."
            )));
        }
    }
    let num_frames = frames.len();
    if let Some(names) = validated_names {
        hva.section_names = names;
    }
    hva.matrices = frames.into_iter().flatten().collect();
    hva.num_frames = num_frames as u32;
    hva.num_sections = ns as u32;
    Ok(format!(
        "Replaced animation with {num_frames} frame(s) x {ns} section(s)."
    ))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn edit_hva_file(
    app: AppHandle,
    target: MediaTarget,
    dest_location: Location,
    file_name: String,
    op: HvaEditOp,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<EditVxlOrHvaResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_builtin_palette_vxl(&target)?;
        let state = app.state::<AppState>();
        let raw = read_target_bytes(&target, MAX_HVA_READ_BYTES)?;
        let mut hva = parse_hva_bytes(&raw)?;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());

        let summary = match op {
            HvaEditOp::SyncSectionsFromVxl { vxl_target } => {
                reject_builtin_palette_vxl(&vxl_target)?;
                let vb = read_target_bytes(&vxl_target, MAX_VXL_READ_BYTES)?;
                let vxl = parse_vxl(&vb)?;
                let vxl_names = vxl.section_names();
                let (synced, msg) = sync_hva_sections_to_vxl(&hva, &vxl_names);
                hva = synced;
                msg
            }
            HvaEditOp::TransformTranslations {
                scale,
                offset,
                section_index,
            } => transform_hva_translations(&mut hva, scale, offset, section_index)?,
            HvaEditOp::TrimFrames { start, end } => trim_hva_frames(&mut hva, start, end)?,
            HvaEditOp::ReverseFrames {} => reverse_hva_frames(&mut hva),
            HvaEditOp::DuplicateFrame { index } => duplicate_hva_frame(&mut hva, index)?,
            HvaEditOp::DeleteFrame { index } => delete_hva_frame(&mut hva, index)?,
            HvaEditOp::ResampleSlerp { target_frames } => {
                let old_frames = hva.num_frames;
                hva = resample_hva_slerp(&hva, target_frames)?;
                format!("Resampled {} -> {} frame(s) via SLERP.", old_frames, hva.num_frames)
            }
            HvaEditOp::ImportCsv { csv_path } => {
                let p = Path::new(&csv_path);
                let meta = fs::metadata(p)?;
                if meta.len() > MAX_CSV_READ_BYTES {
                    return Err(AmeError::Io(
                        "CSV file exceeds maximum 32 MiB size limit.".to_string(),
                    ));
                }
                let csv_text = fs::read_to_string(p)?;
                hva = import_hva_csv(&csv_text, &hva.header_id)?;
                format!(
                    "Imported CSV ({} section(s), {} frame(s)).",
                    hva.num_sections, hva.num_frames
                )
            }
            HvaEditOp::ReplaceFrames {
                matrices,
                section_names,
            } => replace_hva_frames(&mut hva, matrices, section_names)?,
            HvaEditOp::RenameSections { names } => rename_hva_sections(&mut hva, names)?,
        };

        let out_bytes = crate::media::hva::write_hva(&hva)?;
        let res = save_single_output(
            &state,
            &out_bytes,
            dest_location,
            file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "hvaEdited",
            VXL_SAVE_OPTS,
        )?;
        Ok(EditVxlOrHvaResponse {
            saved_name: res.saved_name,
            summary,
            transfer_result: res.transfer_result,
            hva_synced: None,
            hva_saved_name: None,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn audit_vxl_batch(
    targets: Vec<MediaTarget>,
    location: Location,
    partner_location: Option<Location>,
    profile_dir: Option<String>,
) -> AmeResult<VxlBatchAuditResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let extra_profiles = collect_extra_profiles();
        let prof_path = profile_dir
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(Path::new);

        let mut items: Vec<VxlBatchAuditItem> = Vec::with_capacity(targets.len().min(MAX_AUDIT_TARGETS));
        let mut error_count = 0usize;
        let mut warn_count = 0usize;

        for target in targets.into_iter().take(MAX_AUDIT_TARGETS) {
            let name = target.display_name();
            let ext = Path::new(&name)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();

            let (file_type, summary, diagnostics) = match ext.as_str() {
                "hva" => match read_target_bytes(&target, MAX_HVA_READ_BYTES)
                    .and_then(|b| parse_hva_bytes(&b))
                {
                    Ok(hva) => {
                        let mut ds = Vec::new();
                        let paired = find_vxl_for_hva(
                            &target,
                            &location,
                            partner_location.as_ref(),
                            prof_path,
                            &extra_profiles,
                        );
                        let vxl_names = if let Some(ref pv) = paired {
                            match read_target_bytes(&pv.target, MAX_VXL_READ_BYTES)
                                .and_then(|vb| parse_vxl(&vb))
                            {
                                Ok(v) => Some(v.section_names()),
                                Err(e) => {
                                    ds.push(VxlDiagnostic {
                                        severity: "warn".to_string(),
                                        code: "PAIRED_VXL_ERROR".to_string(),
                                        message: format!(
                                            "Could not parse paired VXL '{}': {}",
                                            pv.name, e
                                        ),
                                        part_name: Some(pv.name.clone()),
                                        section_name: None,
                                    });
                                    None
                                }
                            }
                        } else {
                            ds.push(VxlDiagnostic {
                                severity: "warn".to_string(),
                                code: "MISSING_VXL".to_string(),
                                message: "No matching .vxl model found in context.".to_string(),
                                part_name: Some(name.clone()),
                                section_name: None,
                            });
                            None
                        };
                        ds.extend(collect_hva_diagnostics(
                            &hva,
                            Some(&name),
                            vxl_names.as_deref(),
                        ));
                        let pair_note = paired
                            .as_ref()
                            .map(|p| format!("paired {}", p.name))
                            .unwrap_or_else(|| "no paired VXL".to_string());
                        let summary = format!(
                            "{} sec, {} frames ({})",
                            hva.num_sections, hva.num_frames, pair_note
                        );
                        ("hva".to_string(), summary, ds)
                    }
                    Err(e) => (
                        "hva".to_string(),
                        "Parse error".to_string(),
                        vec![VxlDiagnostic {
                            severity: "error".to_string(),
                            code: "PARSE_ERROR".to_string(),
                            message: e.to_string(),
                            part_name: Some(name.clone()),
                            section_name: None,
                        }],
                    ),
                },
                "vpl" => match read_target_bytes(&target, MAX_VPL_READ_BYTES)
                    .and_then(|b| parse_vpl(&b))
                {
                    Ok(vpl) => {
                        let summary = format!(
                            "{} sections, remap {}..={}, {}",
                            vpl.section_count,
                            vpl.remap_start,
                            vpl.remap_end,
                            if vpl.is_six_bit { "6-bit" } else { "8-bit" }
                        );
                        ("vpl".to_string(), summary, Vec::new())
                    }
                    Err(e) => (
                        "vpl".to_string(),
                        "Parse error".to_string(),
                        vec![VxlDiagnostic {
                            severity: "error".to_string(),
                            code: "PARSE_ERROR".to_string(),
                            message: e.to_string(),
                            part_name: Some(name.clone()),
                            section_name: None,
                        }],
                    ),
                },
                _ => match read_target_bytes(&target, MAX_VXL_READ_BYTES)
                    .and_then(|b| parse_vxl(&b))
                {
                    Ok(doc) => {
                        let mut ds = Vec::new();
                        let disc = discover_vxl_assembly(
                            &target,
                            &location,
                            partner_location.as_ref(),
                            prof_path,
                            &extra_profiles,
                            false,
                        );
                        let primary_hva = disc
                            .parts
                            .iter()
                            .find(|p| targets_match(&p.target, &target))
                            .or_else(|| disc.parts.first())
                            .and_then(|p| p.hva.as_ref());
                        let parsed_hva = if let Some(hm) = primary_hva {
                            match read_target_bytes(&hm.target, MAX_HVA_READ_BYTES)
                                .and_then(|hb| parse_hva_bytes(&hb))
                            {
                                Ok(h) => Some(h),
                                Err(e) => {
                                    ds.push(VxlDiagnostic {
                                        severity: "warn".to_string(),
                                        code: "HVA_PARSE_ERROR".to_string(),
                                        message: format!(
                                            "Could not parse paired HVA '{}': {}",
                                            hm.name, e
                                        ),
                                        part_name: Some(name.clone()),
                                        section_name: None,
                                    });
                                    None
                                }
                            }
                        } else {
                            None
                        };
                        ds.extend(collect_vxl_diagnostics(
                            &doc,
                            Some(&name),
                            parsed_hva.as_ref(),
                            true,
                        ));
                        let hva_note = parsed_hva
                            .as_ref()
                            .map(|h| format!("HVA {}f", h.num_frames))
                            .unwrap_or_else(|| "no HVA".to_string());
                        let summary = format!(
                            "{} sec, {} voxels ({})",
                            doc.sections.len(),
                            doc.total_voxels(),
                            hva_note
                        );
                        ("vxl".to_string(), summary, ds)
                    }
                    Err(e) => (
                        "vxl".to_string(),
                        "Parse error".to_string(),
                        vec![VxlDiagnostic {
                            severity: "error".to_string(),
                            code: "PARSE_ERROR".to_string(),
                            message: e.to_string(),
                            part_name: Some(name.clone()),
                            section_name: None,
                        }],
                    ),
                },
            };

            let item_errs = diagnostics.iter().filter(|d| d.severity == "error").count();
            let item_warns = diagnostics.iter().filter(|d| d.severity == "warn").count();
            error_count += item_errs;
            warn_count += item_warns;

            items.push(VxlBatchAuditItem {
                name,
                file_type,
                ok: item_errs == 0,
                summary,
                diagnostics,
            });
        }

        Ok(VxlBatchAuditResponse {
            checked_count: items.len(),
            error_count,
            warn_count,
            items,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decoder_handles_standard_padding_whitespace_and_data_uri() {
        assert_eq!(decode_base64_str("").unwrap(), b"");
        assert_eq!(decode_base64_str("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64_str("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64_str("Zm9v").unwrap(), b"foo");
        assert_eq!(decode_base64_str("Zm9vYg==").unwrap(), b"foob");
        assert_eq!(decode_base64_str("Zm9v\r\nYmFy").unwrap(), b"foobar");
        assert_eq!(
            decode_base64_str("data:application/octet-stream;base64,AAEC//8=").unwrap(),
            vec![0, 1, 2, 255, 255]
        );
        // Unpadded base64
        assert_eq!(decode_base64_str("Zm8").unwrap(), b"fo");
        // Reject invalid characters and bad lengths
        assert!(decode_base64_str("A").is_err());
        assert!(decode_base64_str("Zm$v").is_err());
        assert!(decode_base64_str("Z=9v").is_err());
    }

    #[test]
    fn adaptive_gif_palette_preserves_transparent_slot_zero() {
        let frame = vec![
            0, 0, 0, 0, // transparent
            255, 0, 0, 255, // red
            0, 200, 50, 255, // green
            10, 40, 240, 255, // blue
        ];
        let pal = build_adaptive_gif_palette(&[frame.as_slice()], true, [12, 34, 56]);
        assert_eq!(pal[0], [12, 34, 56]);
        assert!(pal[1..].contains(&[255, 0, 0]));
        assert!(pal[1..].contains(&[0, 200, 50]));
        assert!(pal[1..].contains(&[10, 40, 240]));
    }

    #[test]
    fn vxl_and_hva_edit_ops_deserialize_contract_tags() {
        let v_op: VxlEditOp =
            serde_json::from_str(r#"{"kind":"convertNormals","targetType":4,"bakeFromGeometry":true}"#)
                .unwrap();
        assert!(matches!(
            v_op,
            VxlEditOp::ConvertNormals {
                target_type: 4,
                bake_from_geometry: true
            }
        ));

        let v_id: VxlEditOp = serde_json::from_str(r#"{"kind":"generateIdentityHva"}"#).unwrap();
        assert!(matches!(v_id, VxlEditOp::GenerateIdentityHva {}));

        let h_op: HvaEditOp =
            serde_json::from_str(r#"{"kind":"resampleSlerp","targetFrames":32}"#).unwrap();
        assert!(matches!(h_op, HvaEditOp::ResampleSlerp { target_frames: 32 }));

        let h_rev: HvaEditOp = serde_json::from_str(r#"{"kind":"reverseFrames"}"#).unwrap();
        assert!(matches!(h_rev, HvaEditOp::ReverseFrames {}));

        let h_replace: HvaEditOp = serde_json::from_str(
            r#"{"kind":"replaceFrames","matrices":[[[1,0,0,2,0,1,0,3,0,0,1,4]]]}"#,
        )
        .unwrap();
        match h_replace {
            HvaEditOp::ReplaceFrames {
                matrices,
                section_names,
            } => {
                assert_eq!(matrices.len(), 1);
                assert_eq!(matrices[0][0][3], 2.0);
                assert_eq!(matrices[0][0][11], 4.0);
                assert!(section_names.is_none());
            }
            _ => panic!("expected ReplaceFrames"),
        }

        let v_ren: VxlEditOp =
            serde_json::from_str(r#"{"kind":"renameSections","names":["HULL","TURRET"]}"#)
                .unwrap();
        assert!(matches!(v_ren, VxlEditOp::RenameSections { ref names } if names == &["HULL", "TURRET"]));

        let h_ren: HvaEditOp =
            serde_json::from_str(r#"{"kind":"renameSections","names":["HULL","TURRET"]}"#)
                .unwrap();
        assert!(matches!(h_ren, HvaEditOp::RenameSections { ref names } if names == &["HULL", "TURRET"]));
    }

    #[test]
    fn rename_vxl_and_hva_sections_round_trip_and_reject_invalid() {
        let ident = crate::media::hva::IDENTITY_MATRIX_3X4;
        let make_sec = |name: &str| crate::media::vxl::VxlSection {
            name: name.to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [2, 2, 2],
            scale: 1.0,
            transform: ident,
            min_bounds: [-1.0, -1.0, 0.0],
            max_bounds: [1.0, 1.0, 2.0],
            normal_type: 4,
            voxels: vec![crate::media::vxl::VxlVoxel {
                x: 0,
                y: 0,
                z: 0,
                color: 16,
                normal: 0,
            }],
            exposed_face_count: 6,
            out_of_range_normals: 0,
            min_occ: Some([0, 0, 0]),
            max_occ: Some([0, 0, 0]),
        };

        let mut vxl = VxlDocument {
            palette_count: 1,
            num_limbs_header_2: 2,
            remap_start: 16,
            remap_end: 31,
            raw_palette: [0u8; 768],
            sections: vec![make_sec("OLD_A"), make_sec("OLD_B")],
            parse_warnings: Vec::new(),
        };

        let msg = rename_vxl_sections(
            &mut vxl,
            vec!["  HULL  ".to_string(), "TURRET_1".to_string()],
        )
        .expect("valid vxl rename");
        assert!(msg.contains("2 VXL"));
        let reparsed_vxl = parse_vxl(&write_vxl(&vxl).expect("write vxl")).expect("reparse vxl");
        assert_eq!(reparsed_vxl.section_names(), vec!["HULL", "TURRET_1"]);
        assert_eq!(reparsed_vxl.sections[0].voxels.len(), 1);

        // Reject invalid VXL rename inputs without mutating existing names.
        assert!(rename_vxl_sections(&mut vxl, vec!["ONLY_ONE".to_string()]).is_err());
        assert!(rename_vxl_sections(&mut vxl, vec!["   ".to_string(), "OK".to_string()]).is_err());
        assert!(rename_vxl_sections(
            &mut vxl,
            vec!["OK".to_string(), "SIXTEEN_CHAR_NAM".to_string()],
        )
        .is_err());
        assert!(rename_vxl_sections(
            &mut vxl,
            vec!["OK".to_string(), "BAD\x07NAME".to_string()],
        )
        .is_err());
        assert!(rename_vxl_sections(
            &mut vxl,
            vec!["OK".to_string(), "CAF\u{00E9}".to_string()],
        )
        .is_err());
        assert_eq!(vxl.section_names(), vec!["HULL", "TURRET_1"]);

        let mut moved = ident;
        moved[3] = 3.25;
        let mut hva = HvaDocument {
            header_id: "TANK".to_string(),
            num_frames: 2,
            num_sections: 2,
            section_names: vec!["OLD_A".to_string(), "OLD_B".to_string()],
            matrices: vec![ident, ident, moved, ident],
        };
        let mats_before = hva.matrices.clone();
        let h_msg = rename_hva_sections(
            &mut hva,
            vec![" HULL ".to_string(), "TURRET_1".to_string()],
        )
        .expect("valid hva rename");
        assert!(h_msg.contains("2 HVA"));
        assert_eq!(hva.matrices, mats_before);
        let reparsed_hva = crate::media::hva::parse_hva(
            &crate::media::hva::write_hva(&hva).expect("write hva"),
        )
        .expect("reparse hva");
        assert_eq!(reparsed_hva.section_names, vec!["HULL", "TURRET_1"]);
        assert_eq!(reparsed_hva.matrices, mats_before);

        // Reject invalid HVA rename inputs without mutating names or matrices.
        assert!(rename_hva_sections(&mut hva, vec!["A".to_string()]).is_err());
        assert!(rename_hva_sections(&mut hva, vec!["".to_string(), "B".to_string()]).is_err());
        assert!(rename_hva_sections(
            &mut hva,
            vec!["A".to_string(), "NAME_OVER_15_CHARS".to_string()],
        )
        .is_err());
        assert!(rename_hva_sections(
            &mut hva,
            vec!["A".to_string(), "BAD\nNAME".to_string()],
        )
        .is_err());
        assert_eq!(hva.section_names, vec!["HULL", "TURRET_1"]);
        assert_eq!(hva.matrices, mats_before);
    }

    #[test]
    fn replace_hva_frames_round_trips_and_rejects_invalid_input() {
        let ident = crate::media::hva::IDENTITY_MATRIX_3X4;
        let mut hva = HvaDocument {
            header_id: "TEST".to_string(),
            num_frames: 1,
            num_sections: 2,
            section_names: vec!["BODY".to_string(), "TURRET".to_string()],
            matrices: vec![ident, ident],
        };

        let mut moved = ident;
        moved[3] = 5.5;
        moved[7] = -2.0;
        moved[11] = 9.25;
        let msg = replace_hva_frames(
            &mut hva,
            vec![vec![ident, ident], vec![moved, ident], vec![ident, moved]],
            Some(vec!["HULL".to_string(), "TURR".to_string()]),
        )
        .expect("valid replacement");
        assert!(msg.contains("3 frame(s)"));
        assert_eq!((hva.num_frames, hva.num_sections), (3, 2));
        assert_eq!(hva.section_names, vec!["HULL", "TURR"]);
        assert_eq!(hva.matrices.len(), 6);
        assert_eq!(hva.matrices[2], moved);
        assert_eq!(hva.matrices[5], moved);

        let reparsed = crate::media::hva::parse_hva(&crate::media::hva::write_hva(&hva).unwrap())
            .expect("round-trip parse");
        assert_eq!(reparsed.num_frames, 3);
        assert_eq!(reparsed.section_names, vec!["HULL", "TURR"]);
        assert_eq!(reparsed.matrix(1, 0), moved);
        assert_eq!(reparsed.matrix(2, 1), moved);

        let before = hva.matrices.clone();
        assert!(replace_hva_frames(&mut hva, Vec::new(), None).is_err());
        assert!(replace_hva_frames(&mut hva, vec![vec![ident]], None).is_err());
        assert!(replace_hva_frames(&mut hva, vec![vec![ident, ident, ident]], None).is_err());
        assert!(replace_hva_frames(
            &mut hva,
            vec![vec![ident, ident]],
            Some(vec!["ONLY_ONE".to_string()]),
        )
        .is_err());
        assert!(replace_hva_frames(
            &mut hva,
            vec![vec![ident, ident]],
            Some(vec!["HULL".to_string(), "NAME_OVER_15_CHARS".to_string()]),
        )
        .is_err());
        let mut nan = ident;
        nan[0] = f32::NAN;
        assert!(replace_hva_frames(&mut hva, vec![vec![ident, nan]], None).is_err());
        let mut inf = ident;
        inf[11] = f32::INFINITY;
        assert!(replace_hva_frames(&mut hva, vec![vec![inf, ident]], None).is_err());
        let too_many = vec![vec![ident, ident]; MAX_REPLACE_HVA_FRAMES + 1];
        assert!(replace_hva_frames(&mut hva, too_many, None).is_err());
        assert_eq!(hva.section_names, vec!["HULL", "TURR"]);
        assert_eq!(hva.matrices, before, "rejected edits must not mutate the document");
        assert_eq!(hva.num_frames, 3);
    }

    #[test]
    fn vpl_color_set_serde_and_save_validation() {
        let json = r#"{
            "start": 16,
            "end": 31,
            "ambient": 0.6,
            "diffuse": 0.8,
            "specular": 1.2,
            "selfRestricted": true,
            "distanceMetric": "rgb",
            "customCurve": [0.5, 1.0, 1.5, 2.0]
        }"#;
        let spec: VplColorSetSpec = serde_json::from_str(json).expect("deserialize camelCase spec");
        assert_eq!(spec.start, 16);
        assert_eq!(spec.end, 31);
        assert!(spec.self_restricted);
        assert_eq!(
            spec.distance_metric,
            Some(crate::media::vpl::VplDistanceMetric::Rgb)
        );
        assert_eq!(spec.custom_curve.as_deref(), Some(&[0.5, 1.0, 1.5, 2.0][..]));
        assert!(spec.allowed_mask.is_none());

        // Nullable/omitted optional fields deserialize cleanly with Redmean default.
        let minimal: VplColorSetSpec = serde_json::from_str(
            r#"{"start":1,"end":255,"ambient":0.6,"diffuse":0.8,"specular":1.2,"selfRestricted":false,"distanceMetric":null}"#,
        )
        .expect("deserialize minimal spec");
        assert_eq!(minimal.distance_metric, None);

        // Default built-in palette ra2/unittem.pal loads and packs VPL1 cleanly.
        let (default_pal, default_six_bit) =
            load_default_vpl_palette_rgb8().expect("load ra2/unittem.pal");
        assert!(default_six_bit);
        let wire = build_generated_vpl_wire(
            None,
            None,
            4,
            16,
            31,
            true,
            &[spec],
            None,
        )
        .expect("generate VPL1 wire");
        assert_eq!(&wire[0..4], b"VPL1");
        assert_eq!(wire.len(), 16 + 768 + 4 * 256);

        let dir_dest = MediaSaveDest {
            location: Location::Dir {
                path: "C:/temp".to_string(),
            },
            file_name: "voxels.vpl".to_string(),
            overwrite: true,
        };
        let bag_dest = MediaSaveDest {
            location: Location::Bag {
                parent: Box::new(Location::Dir {
                    path: "C:/temp".to_string(),
                }),
                bag_name: "audio.bag".to_string(),
                idx_name: "audio.idx".to_string(),
            },
            file_name: "voxels.vpl".to_string(),
            overwrite: true,
        };
        let valid_pal = default_pal.to_vec();
        let valid_tables = identity_vpl_tables(4);

        // Reject .bag destination, bad section counts, bad palette len, bad tables len, bad filename.
        assert!(build_validated_vpl_bytes(16, 31, 4, true, &valid_pal, valid_tables.clone(), &bag_dest).is_err());
        assert!(build_validated_vpl_bytes(16, 31, 0, true, &valid_pal, Vec::new(), &dir_dest).is_err());
        assert!(build_validated_vpl_bytes(
            16,
            31,
            (VPL_MAX_SECTIONS + 1) as u16,
            true,
            &valid_pal,
            vec![0u8; (VPL_MAX_SECTIONS + 1) * 256],
            &dir_dest
        )
        .is_err());
        assert!(build_validated_vpl_bytes(16, 31, 4, true, &valid_pal[..200], valid_tables.clone(), &dir_dest).is_err());
        assert!(build_validated_vpl_bytes(16, 31, 4, true, &valid_pal, vec![0u8; 512], &dir_dest).is_err());

        let (encoded, clean_name) =
            build_validated_vpl_bytes(16, 31, 4, true, &valid_pal, valid_tables, &dir_dest)
                .expect("valid vpl save bytes");
        assert_eq!(clean_name, "voxels.vpl");
        let parsed = parse_vpl(&encoded).expect("reparse saved vpl");
        assert_eq!(parsed.section_count, 4);
        assert_eq!(parsed.remap_start, 16);
        assert_eq!(parsed.remap_end, 31);
        assert!(parsed.is_six_bit);
    }
}
