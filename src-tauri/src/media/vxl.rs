//! Westwood Voxel Animation (`.vxl`) parser, writer, exposed-face binary packer,
//! smooth occupancy-gradient normals, Contact & Fibonacci-Raycast ambient occlusion,
//! diagnostics, editing utilities, worst-case animation bounds, and OBJ/PLY/report exporters.

use std::collections::BTreeSet;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::hva::{
    collect_hva_diagnostics, decode_fixed_name_16, encode_fixed_name_16, matrix_all_finite,
    matrix_det_3x3, matrix_is_orthonormal, pair_hva_to_vxl, HvaDocument, HvaSectionSource,
    HvaSectionSyncPlanEntry,
};
use crate::media::pal::{encode_westwood_pal, expand_6bit_to_8bit};
use crate::media::quantize::apply_palette;
use crate::media::vxl_normals::{
    find_nearest_normal, is_normal_index_valid, lookup_normal, NORMAL_TYPE_RA2, NORMAL_TYPE_TS,
};
use crate::media::{DecodedImage, ImageInfo, PaletteApplyMode};

/// Required 16-byte magic header at offset 0 of every `.vxl` file.
pub const VXL_MAGIC: &[u8; 16] = b"Voxel Animation\0";
/// On-disk global header size (`16B magic + 4*u32 + 2*u8 + 768B palette`).
pub const VXL_HEADER_SIZE: usize = 802;
/// On-disk per-section header size (`16B name + 3*u32`).
pub const VXL_SECTION_HEADER_SIZE: usize = 28;
/// On-disk per-section tailer size (`3*u32 + f32 + 12*f32 + 3*f32 + 3*f32 + 4*u8`).
pub const VXL_SECTION_TAILER_SIZE: usize = 92;
/// Binary IPC response magic for `get_vxl_part_mesh`.
pub const VXL_MESH_WIRE_MAGIC: &[u8; 4] = b"VXLM";
/// Binary IPC wire format version for `get_vxl_part_mesh`.
pub const VXL_MESH_WIRE_VERSION: u16 = 1;
/// Safety cap on sections inside a single `.vxl` archive.
pub const MAX_VXL_SECTIONS: usize = 256;
/// Safety cap on solid voxels parsed from a single `.vxl` archive.
pub const MAX_TOTAL_VOXELS: usize = 16_000_000;

/// Ambient occlusion computation mode for [`pack_vxl_part_mesh_binary`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VxlAoMode {
    Off,
    #[default]
    Contact,
    Raycast,
}

/// Raycast ambient occlusion quality preset (`Low`: 16r/5s, `High`: 32r/8s, `Ultra`: 64r/8s).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VxlAoQuality {
    #[default]
    Low,
    High,
    Ultra,
}

impl VxlAoQuality {
    #[inline]
    fn rays_and_steps(self) -> (usize, usize) {
        match self {
            VxlAoQuality::Low => (16, 5),
            VxlAoQuality::High => (32, 8),
            VxlAoQuality::Ultra => (64, 8),
        }
    }
}

/// Validation or informational diagnostic emitted for a `.vxl` or `.hva` file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlDiagnostic {
    /// One of `"info"`, `"warn"`, or `"error"`.
    pub severity: String,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_name: Option<String>,
}

impl VxlDiagnostic {
    pub fn info(
        code: &str,
        message: impl Into<String>,
        part_name: Option<String>,
        section_name: Option<String>,
    ) -> Self {
        Self {
            severity: "info".to_string(),
            code: code.to_string(),
            message: message.into(),
            part_name,
            section_name,
        }
    }

    pub fn warn(
        code: &str,
        message: impl Into<String>,
        part_name: Option<String>,
        section_name: Option<String>,
    ) -> Self {
        Self {
            severity: "warn".to_string(),
            code: code.to_string(),
            message: message.into(),
            part_name,
            section_name,
        }
    }

    pub fn error(
        code: &str,
        message: impl Into<String>,
        part_name: Option<String>,
        section_name: Option<String>,
    ) -> Self {
        Self {
            severity: "error".to_string(),
            code: code.to_string(),
            message: message.into(),
            part_name,
            section_name,
        }
    }
}

/// Single solid voxel stored in sparse form inside a [`VxlSection`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VxlVoxel {
    pub x: u8,
    pub y: u8,
    pub z: u8,
    pub color: u8,
    pub normal: u8,
}

/// JSON metadata descriptor for one VXL section (matches `VxlAssemblyInfo` IPC contract).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlSectionInfo {
    pub index: usize,
    pub name: String,
    pub size: [u8; 3],
    pub scale: f32,
    pub min_bounds: [f32; 3],
    pub max_bounds: [f32; 3],
    pub bound_scale: [f32; 3],
    pub transform: [f32; 12],
    pub normal_type: u8,
    pub voxel_count: u32,
    pub exposed_face_count: u32,
    pub out_of_range_normals: u32,
    pub transform_det: f32,
    pub transform_orthonormal: bool,
}

/// Parsed `.vxl` section containing tailer metadata and compact sparse solid voxels.
#[derive(Debug, Clone)]
pub struct VxlSection {
    pub name: String,
    pub unknown_1: u32,
    pub unknown_2: u32,
    pub size: [u8; 3],
    pub scale: f32,
    /// Row-major `3 x 4` static affine transform used when no `.hva` bone is paired.
    pub transform: [f32; 12],
    pub min_bounds: [f32; 3],
    pub max_bounds: [f32; 3],
    /// `2` = TS 36-normal table; `4` (or any other value) = RA2/YR 244-normal table.
    pub normal_type: u8,
    pub voxels: Vec<VxlVoxel>,
    pub exposed_face_count: u32,
    pub out_of_range_normals: u32,
    pub min_occ: Option<[u8; 3]>,
    pub max_occ: Option<[u8; 3]>,
}

impl VxlSection {
    /// Computes per-axis local voxel cell size `(max_bounds - min_bounds) / size`.
    #[inline]
    pub fn bound_scale(&self) -> [f32; 3] {
        let mut bs = [0.0f32; 3];
        for i in 0..3 {
            let dim = self.size[i] as f32;
            bs[i] = if dim > 0.0 {
                (self.max_bounds[i] - self.min_bounds[i]) / dim
            } else {
                0.0
            };
        }
        bs
    }

    /// Recomputes `exposed_face_count`, `out_of_range_normals`, `min_occ`, and `max_occ`.
    pub fn recompute_stats(&mut self) {
        let occ = OccupancyBits::from_section(self);
        let mut exposed = 0u32;
        let mut oob = 0u32;
        let mut min_o = [u8::MAX; 3];
        let mut max_o = [0u8; 3];

        for v in &self.voxels {
            if !is_normal_index_valid(self.normal_type, v.normal) {
                oob += 1;
            }
            min_o[0] = min_o[0].min(v.x);
            min_o[1] = min_o[1].min(v.y);
            min_o[2] = min_o[2].min(v.z);
            max_o[0] = max_o[0].max(v.x);
            max_o[1] = max_o[1].max(v.y);
            max_o[2] = max_o[2].max(v.z);

            let xi = v.x as i32;
            let yi = v.y as i32;
            let zi = v.z as i32;
            for &(dx, dy, dz) in &FACE_NORMALS_I32 {
                if !occ.get(xi + dx, yi + dy, zi + dz) {
                    exposed += 1;
                }
            }
        }

        self.exposed_face_count = exposed;
        self.out_of_range_normals = oob;
        if self.voxels.is_empty() {
            self.min_occ = None;
            self.max_occ = None;
        } else {
            self.min_occ = Some(min_o);
            self.max_occ = Some(max_o);
        }
    }

    /// Builds the serializable [`VxlSectionInfo`] descriptor.
    pub fn to_info(&self, index: usize) -> VxlSectionInfo {
        VxlSectionInfo {
            index,
            name: self.name.clone(),
            size: self.size,
            scale: self.scale,
            min_bounds: self.min_bounds,
            max_bounds: self.max_bounds,
            bound_scale: self.bound_scale(),
            transform: self.transform,
            normal_type: self.normal_type,
            voxel_count: self.voxels.len() as u32,
            exposed_face_count: self.exposed_face_count,
            out_of_range_normals: self.out_of_range_normals,
            transform_det: matrix_det_3x3(&self.transform),
            transform_orthonormal: matrix_is_orthonormal(&self.transform),
        }
    }

    /// Approximate heap storage footprint in bytes.
    #[allow(dead_code)]
    pub fn storage_bytes(&self) -> usize {
        self.name.len() + self.voxels.len() * std::mem::size_of::<VxlVoxel>()
    }
}

/// Parsed `.vxl` voxel model document.
#[derive(Debug, Clone)]
pub struct VxlDocument {
    pub palette_count: u32,
    pub num_limbs_header_2: u32,
    pub remap_start: u8,
    pub remap_end: u8,
    /// Raw embedded 768-byte palette preserved verbatim across lossless edits.
    pub raw_palette: [u8; 768],
    pub sections: Vec<VxlSection>,
    pub parse_warnings: Vec<VxlDiagnostic>,
}

impl VxlDocument {
    /// Returns `true` if every byte of the embedded 768-byte palette is zero.
    pub fn embedded_palette_is_empty(&self) -> bool {
        self.raw_palette.iter().all(|&b| b == 0)
    }

    /// Returns `true` if every byte of the embedded 768-byte palette fits in 6-bit VGA (`<= 63`).
    pub fn embedded_palette_is_six_bit(&self) -> bool {
        self.raw_palette.iter().all(|&b| b <= 63)
    }

    /// Decodes the embedded 768-byte palette to 8-bit RGB, expanding 6-bit VGA via bit replication.
    pub fn embedded_palette_rgb8(&self) -> [[u8; 3]; 256] {
        let six_bit = self.embedded_palette_is_six_bit();
        let mut out = [[0u8; 3]; 256];
        for (i, chunk) in self.raw_palette.chunks_exact(3).enumerate() {
            out[i] = if six_bit {
                [
                    expand_6bit_to_8bit(chunk[0]),
                    expand_6bit_to_8bit(chunk[1]),
                    expand_6bit_to_8bit(chunk[2]),
                ]
            } else {
                [chunk[0], chunk[1], chunk[2]]
            };
        }
        out
    }

    /// Returns the list of section names in section index order.
    pub fn section_names(&self) -> Vec<String> {
        self.sections.iter().map(|s| s.name.clone()).collect()
    }

    /// Returns the sum of solid voxels across all sections.
    pub fn total_voxels(&self) -> u32 {
        self.sections
            .iter()
            .fold(0u32, |acc, s| acc.saturating_add(s.voxels.len() as u32))
    }

    /// Returns the sum of exposed quad faces across all sections.
    pub fn total_exposed_faces(&self) -> u32 {
        self.sections
            .iter()
            .fold(0u32, |acc, s| acc.saturating_add(s.exposed_face_count))
    }

    /// Returns the representative `normal_type` (`2` for TS, else `4`/first non-empty section).
    pub fn primary_normal_type(&self) -> u8 {
        if let Some(sec) = self.sections.iter().find(|s| !s.voxels.is_empty()) {
            sec.normal_type
        } else if let Some(sec) = self.sections.first() {
            sec.normal_type
        } else {
            NORMAL_TYPE_RA2
        }
    }

    /// Returns the smallest positive finite per-axis `bound_scale` across sections (or `1.0`).
    pub fn min_bound_scale(&self) -> f32 {
        let mut best = f32::INFINITY;
        for sec in &self.sections {
            if sec.voxels.is_empty() && self.sections.iter().any(|s| !s.voxels.is_empty()) {
                continue;
            }
            for &bs in &sec.bound_scale() {
                if bs.is_finite() && bs > 0.0 && bs < best {
                    best = bs;
                }
            }
        }
        if best.is_finite() {
            best
        } else {
            1.0
        }
    }

    /// Builds [`VxlSectionInfo`] descriptors for all sections.
    pub fn section_infos(&self) -> Vec<VxlSectionInfo> {
        self.sections
            .iter()
            .enumerate()
            .map(|(i, s)| s.to_info(i))
            .collect()
    }

    /// Approximate heap storage footprint in bytes (for LRU session cache accounting).
    #[allow(dead_code)]
    pub fn storage_bytes(&self) -> usize {
        VXL_HEADER_SIZE
            + self.sections.iter().map(|s| s.storage_bytes() + 128).sum::<usize>()
            + self.parse_warnings.len() * 96
    }
}

/// Union bounding box and bounding sphere across all parts and HVA keyframes (no-pulse auto-fit).
#[derive(Debug, Clone, Copy)]
pub struct WorstBounds {
    pub min: [f32; 3],
    pub max: [f32; 3],
    pub center: [f32; 3],
    pub radius: f32,
    pub max_hva_frames: u32,
}

/// Compact 1-bit-per-voxel occupancy grid with Z contiguous inside each `u64` word.
struct OccupancyBits {
    nx: usize,
    ny: usize,
    nz: usize,
    words: Vec<u64>,
}

impl OccupancyBits {
    fn new(nx: usize, ny: usize, nz: usize) -> Self {
        let total = nx.saturating_mul(ny).saturating_mul(nz);
        let word_count = (total + 63) / 64;
        Self {
            nx,
            ny,
            nz,
            words: vec![0u64; word_count],
        }
    }

    fn from_section(sec: &VxlSection) -> Self {
        let mut bits = Self::new(sec.size[0] as usize, sec.size[1] as usize, sec.size[2] as usize);
        for v in &sec.voxels {
            bits.set(v.x, v.y, v.z);
        }
        bits
    }

    #[inline]
    fn set(&mut self, x: u8, y: u8, z: u8) {
        let xi = x as usize;
        let yi = y as usize;
        let zi = z as usize;
        if xi < self.nx && yi < self.ny && zi < self.nz {
            let idx = (yi * self.nx + xi) * self.nz + zi;
            self.words[idx >> 6] |= 1u64 << (idx & 63);
        }
    }

    #[inline]
    fn get(&self, x: i32, y: i32, z: i32) -> bool {
        if x < 0 || y < 0 || z < 0 {
            return false;
        }
        let xi = x as usize;
        let yi = y as usize;
        let zi = z as usize;
        if xi >= self.nx || yi >= self.ny || zi >= self.nz {
            return false;
        }
        let idx = (yi * self.nx + xi) * self.nz + zi;
        ((self.words[idx >> 6] >> (idx & 63)) & 1) != 0
    }
}

/// Outward unit integer normals for `face_dir` `0..=5`: `+X, -X, +Y, -Y, +Z, -Z`.
const FACE_NORMALS_I32: [(i32, i32, i32); 6] = [
    (1, 0, 0),
    (-1, 0, 0),
    (0, 1, 0),
    (0, -1, 0),
    (0, 0, 1),
    (0, 0, -1),
];

/// Orthonormal tangent/bitangent/normal basis for each `face_dir` `0..=5`.
const FACE_BASES: [([i32; 3], [i32; 3], [i32; 3]); 6] = [
    ([0, 1, 0], [0, 0, 1], [1, 0, 0]),
    ([0, -1, 0], [0, 0, 1], [-1, 0, 0]),
    ([-1, 0, 0], [0, 0, 1], [0, 1, 0]),
    ([1, 0, 0], [0, 0, 1], [0, -1, 0]),
    ([1, 0, 0], [0, 1, 0], [0, 0, 1]),
    ([1, 0, 0], [0, -1, 0], [0, 0, -1]),
];

/// Right-handed CCW outward-facing unit voxel corner offsets `[cx, cy, cz]` for `face_dir` `0..=5`.
const FACE_QUAD_CORNERS: [[[f32; 3]; 4]; 6] = [
    // 0: +X
    [[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [1.0, 1.0, 1.0], [1.0, 0.0, 1.0]],
    // 1: -X
    [[0.0, 1.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 1.0]],
    // 2: +Y
    [[1.0, 1.0, 0.0], [0.0, 1.0, 0.0], [0.0, 1.0, 1.0], [1.0, 1.0, 1.0]],
    // 3: -Y
    [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
    // 4: +Z
    [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [1.0, 1.0, 1.0], [0.0, 1.0, 1.0]],
    // 5: -Z
    [[0.0, 1.0, 0.0], [1.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
];

#[inline]
fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

#[inline]
fn read_i32_le(bytes: &[u8], off: usize) -> i32 {
    i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

#[inline]
fn read_f32_le(bytes: &[u8], off: usize) -> f32 {
    f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

/// Parses a Westwood `.vxl` file with strict bounds checking and safety caps.
pub fn parse_vxl(bytes: &[u8]) -> AmeResult<VxlDocument> {
    if bytes.len() < VXL_HEADER_SIZE {
        return Err(AmeError::DecodeError(format!(
            "VXL file is too small ({} bytes; minimum header is {VXL_HEADER_SIZE} bytes)",
            bytes.len()
        )));
    }
    if &bytes[0..16] != VXL_MAGIC {
        return Err(AmeError::DecodeError(
            "Invalid VXL magic header (expected 'Voxel Animation')".to_string(),
        ));
    }

    let palette_count = read_u32_le(bytes, 16);
    let num_limbs_1 = read_u32_le(bytes, 20);
    let num_limbs_2 = read_u32_le(bytes, 24);
    let body_size = read_u32_le(bytes, 28) as usize;
    let remap_start = bytes[32];
    let remap_end = bytes[33];

    let mut raw_palette = [0u8; 768];
    raw_palette.copy_from_slice(&bytes[34..VXL_HEADER_SIZE]);

    let mut parse_warnings = Vec::new();
    if palette_count != 1 {
        parse_warnings.push(VxlDiagnostic::info(
            "HEADER_PALETTE_COUNT",
            format!("VXL header reports palette_count = {palette_count} (standard is 1)."),
            None,
            None,
        ));
    }
    if num_limbs_1 != num_limbs_2 {
        parse_warnings.push(VxlDiagnostic::warn(
            "HEADER_LIMB_COUNT_MISMATCH",
            format!(
                "VXL header section counts differ ({num_limbs_1} vs {num_limbs_2}); using {num_limbs_1}."
            ),
            None,
            None,
        ));
    }

    let ns = num_limbs_1 as usize;
    if ns > MAX_VXL_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VXL section count ({num_limbs_1}) exceeds safety limit ({MAX_VXL_SECTIONS})"
        )));
    }

    let headers_bytes = ns
        .checked_mul(VXL_SECTION_HEADER_SIZE)
        .ok_or_else(|| AmeError::DecodeError("VXL header table overflow".to_string()))?;
    let tailers_bytes = ns
        .checked_mul(VXL_SECTION_TAILER_SIZE)
        .ok_or_else(|| AmeError::DecodeError("VXL tailer table overflow".to_string()))?;
    let body_start = VXL_HEADER_SIZE
        .checked_add(headers_bytes)
        .ok_or_else(|| AmeError::DecodeError("VXL body offset overflow".to_string()))?;
    let body_end = body_start
        .checked_add(body_size)
        .ok_or_else(|| AmeError::DecodeError("VXL body size overflow".to_string()))?;
    let required_end = body_end
        .checked_add(tailers_bytes)
        .ok_or_else(|| AmeError::DecodeError("VXL total file size overflow".to_string()))?;

    if bytes.len() < required_end {
        return Err(AmeError::DecodeError(format!(
            "VXL file is truncated ({} bytes; expected at least {required_end} bytes for {ns} section(s) and {body_size}B body)",
            bytes.len()
        )));
    }

    let body = &bytes[body_start..body_end];
    let mut sections = Vec::with_capacity(ns);
    let mut global_voxels = 0usize;
    let mut hit_global_cap = false;

    for s in 0..ns {
        let h_off = VXL_HEADER_SIZE + s * VXL_SECTION_HEADER_SIZE;
        let name = decode_fixed_name_16(&bytes[h_off..h_off + 16]);
        let _limb_num = read_u32_le(bytes, h_off + 16);
        let unknown_1 = read_u32_le(bytes, h_off + 20);
        let unknown_2 = read_u32_le(bytes, h_off + 24);

        let t_off = body_end + s * VXL_SECTION_TAILER_SIZE;
        let span_start_off = read_u32_le(bytes, t_off) as usize;
        let span_end_off = read_u32_le(bytes, t_off + 4) as usize;
        let span_data_off = read_u32_le(bytes, t_off + 8) as usize;
        let scale = read_f32_le(bytes, t_off + 12);

        let mut transform = [0.0f32; 12];
        for (k, slot) in transform.iter_mut().enumerate() {
            *slot = read_f32_le(bytes, t_off + 16 + k * 4);
        }
        let min_bounds = [
            read_f32_le(bytes, t_off + 64),
            read_f32_le(bytes, t_off + 68),
            read_f32_le(bytes, t_off + 72),
        ];
        let max_bounds = [
            read_f32_le(bytes, t_off + 76),
            read_f32_le(bytes, t_off + 80),
            read_f32_le(bytes, t_off + 84),
        ];
        let nx = bytes[t_off + 88] as usize;
        let ny = bytes[t_off + 89] as usize;
        let nz = bytes[t_off + 90] as usize;
        let normal_type = bytes[t_off + 91];

        let mut voxels = Vec::new();
        let col_count = nx * ny;
        let col_table_bytes = col_count * 4;
        let mut invalid_span_ranges = 0usize;
        let mut truncated_spans = 0usize;

        if col_count > 0 && nz > 0 {
            let starts_ok = span_start_off
                .checked_add(col_table_bytes)
                .map_or(false, |e| e <= body.len());
            let ends_ok = span_end_off
                .checked_add(col_table_bytes)
                .map_or(false, |e| e <= body.len());
            let data_ok = span_data_off <= body.len();

            if !starts_ok || !ends_ok || !data_ok {
                parse_warnings.push(VxlDiagnostic::error(
                    "SPAN_TABLE_OOB",
                    format!(
                        "Section '{name}' span table offsets ({span_start_off}, {span_end_off}, {span_data_off}) exceed body size ({} bytes).",
                        body.len()
                    ),
                    None,
                    Some(name.clone()),
                ));
            } else {
                let span_data = &body[span_data_off..];
                'cols: for y in 0..ny {
                    for x in 0..nx {
                        let col = y * nx + x;
                        let s_rel = read_i32_le(body, span_start_off + col * 4);
                        let e_rel = read_i32_le(body, span_end_off + col * 4);
                        if s_rel < 0 || e_rel < 0 {
                            continue;
                        }
                        let start_idx = s_rel as usize;
                        let end_idx = e_rel as usize;
                        if end_idx < start_idx || start_idx >= span_data.len() {
                            invalid_span_ranges += 1;
                            continue;
                        }
                        // Westwood VXL stores span_end as the inclusive offset of the last byte.
                        // Clamping end_idx + 1 to span_data.len() also handles exclusive writers cleanly.
                        let col_limit = end_idx.saturating_add(1).min(span_data.len());
                        let mut p = start_idx;
                        let mut z = 0usize;

                        while z < nz && p < col_limit {
                            let skip = span_data[p] as usize;
                            p += 1;
                            z += skip;
                            if z >= nz {
                                break;
                            }
                            if p >= col_limit {
                                // Only flag if we stopped mid-column with invalid offset
                                if p < span_data.len() && end_idx + 1 <= span_data.len() {
                                    // Tolerate exclusive span_end offsets placed immediately after the previous run
                                    if p > end_idx {
                                        break;
                                    }
                                }
                                truncated_spans += 1;
                                break;
                            }
                            let count = span_data[p] as usize;
                            p += 1;
                            let payload_bytes = count * 2;
                            if p + payload_bytes > span_data.len() {
                                truncated_spans += 1;
                                break;
                            }
                            for _ in 0..count {
                                let color = span_data[p];
                                let normal = span_data[p + 1];
                                p += 2;
                                if z < nz {
                                    if global_voxels >= MAX_TOTAL_VOXELS {
                                        hit_global_cap = true;
                                        break 'cols;
                                    }
                                    voxels.push(VxlVoxel {
                                        x: x as u8,
                                        y: y as u8,
                                        z: z as u8,
                                        color,
                                        normal,
                                    });
                                    global_voxels += 1;
                                }
                                z += 1;
                            }
                            // Consume duplicate trailing run count byte (present after every run)
                            if p < span_data.len() {
                                p += 1;
                            } else {
                                truncated_spans += 1;
                                break;
                            }
                        }
                    }
                }
            }
        }

        if invalid_span_ranges > 0 {
            parse_warnings.push(VxlDiagnostic::warn(
                "SPAN_RANGE_INVALID",
                format!(
                    "Section '{name}' has {invalid_span_ranges} column(s) with out-of-range span offsets."
                ),
                None,
                Some(name.clone()),
            ));
        }
        if truncated_spans > 0 {
            parse_warnings.push(VxlDiagnostic::warn(
                "SPAN_TRUNCATED",
                format!(
                    "Section '{name}' has {truncated_spans} truncated voxel column span(s)."
                ),
                None,
                Some(name.clone()),
            ));
        }

        let mut sec = VxlSection {
            name,
            unknown_1,
            unknown_2,
            size: [nx as u8, ny as u8, nz as u8],
            scale,
            transform,
            min_bounds,
            max_bounds,
            normal_type,
            voxels,
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: None,
            max_occ: None,
        };
        sec.recompute_stats();
        sections.push(sec);

        if hit_global_cap {
            parse_warnings.push(VxlDiagnostic::error(
                "VOXEL_CAP_REACHED",
                format!("Stopped parsing after reaching safety cap of {MAX_TOTAL_VOXELS} solid voxels."),
                None,
                None,
            ));
            break;
        }
    }

    Ok(VxlDocument {
        palette_count,
        num_limbs_header_2: num_limbs_2,
        remap_start,
        remap_end,
        raw_palette,
        sections,
        parse_warnings,
    })
}

/// Serializes a [`VxlDocument`] into canonical Westwood `.vxl` binary bytes.
pub fn write_vxl(doc: &VxlDocument) -> AmeResult<Vec<u8>> {
    let ns = doc.sections.len();
    if ns > MAX_VXL_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VXL section count ({ns}) exceeds limit ({MAX_VXL_SECTIONS})"
        )));
    }

    let mut body: Vec<u8> = Vec::new();
    let mut tailer_offsets: Vec<(u32, u32, u32)> = Vec::with_capacity(ns);

    for sec in &doc.sections {
        let nx = sec.size[0] as usize;
        let ny = sec.size[1] as usize;
        let nz = sec.size[2] as usize;
        let col_count = nx * ny;

        let mut columns: Vec<Vec<(u8, u8, u8)>> = vec![Vec::new(); col_count];
        for v in &sec.voxels {
            let xi = v.x as usize;
            let yi = v.y as usize;
            let zi = v.z as usize;
            if xi < nx && yi < ny && zi < nz {
                columns[yi * nx + xi].push((v.z, v.color, v.normal));
            }
        }

        let mut span_starts = vec![-1i32; col_count];
        let mut span_ends = vec![-1i32; col_count];
        let mut span_data: Vec<u8> = Vec::new();

        for (col, entries) in columns.iter_mut().enumerate() {
            if entries.is_empty() {
                continue;
            }
            entries.sort_by_key(|&(z, _, _)| z);
            // Deduplicate identical z coordinates (keep last entry)
            let mut dedup: Vec<(u8, u8, u8)> = Vec::with_capacity(entries.len());
            for &(z, c, n) in entries.iter() {
                if let Some(last) = dedup.last_mut() {
                    if last.0 == z {
                        *last = (z, c, n);
                        continue;
                    }
                }
                dedup.push((z, c, n));
            }

            let start_off = i32::try_from(span_data.len()).map_err(|_| {
                AmeError::DecodeError("VXL section span data exceeds 2 GiB offset limit".to_string())
            })?;

            let mut z = 0usize;
            let mut idx = 0usize;
            while idx < dedup.len() {
                let vz = dedup[idx].0 as usize;
                let skip = (vz - z) as u8;
                let mut run_len = 1usize;
                while idx + run_len < dedup.len()
                    && run_len < 255
                    && (dedup[idx + run_len].0 as usize) == vz + run_len
                {
                    run_len += 1;
                }
                span_data.push(skip);
                span_data.push(run_len as u8);
                for j in 0..run_len {
                    let (_, c, n) = dedup[idx + j];
                    span_data.push(c);
                    span_data.push(n);
                }
                span_data.push(run_len as u8);
                z = vz + run_len;
                idx += run_len;
            }
            if z < nz {
                span_data.push((nz - z) as u8);
            }

            let end_off = i32::try_from(span_data.len() - 1).map_err(|_| {
                AmeError::DecodeError("VXL section span data exceeds 2 GiB offset limit".to_string())
            })?;
            span_starts[col] = start_off;
            span_ends[col] = end_off;
        }

        let start_table_off = u32::try_from(body.len())
            .map_err(|_| AmeError::DecodeError("VXL body exceeds 4 GiB limit".to_string()))?;
        for &v in &span_starts {
            body.extend_from_slice(&v.to_le_bytes());
        }
        let end_table_off = u32::try_from(body.len())
            .map_err(|_| AmeError::DecodeError("VXL body exceeds 4 GiB limit".to_string()))?;
        for &v in &span_ends {
            body.extend_from_slice(&v.to_le_bytes());
        }
        let data_off = u32::try_from(body.len())
            .map_err(|_| AmeError::DecodeError("VXL body exceeds 4 GiB limit".to_string()))?;
        body.extend_from_slice(&span_data);

        tailer_offsets.push((start_table_off, end_table_off, data_off));
    }

    let body_size_u32 = u32::try_from(body.len())
        .map_err(|_| AmeError::DecodeError("VXL body size exceeds u32::MAX".to_string()))?;

    let total_len =
        VXL_HEADER_SIZE + ns * VXL_SECTION_HEADER_SIZE + body.len() + ns * VXL_SECTION_TAILER_SIZE;
    let mut out = Vec::with_capacity(total_len);

    // Global 802-byte header
    out.extend_from_slice(VXL_MAGIC);
    out.extend_from_slice(&doc.palette_count.max(1).to_le_bytes());
    out.extend_from_slice(&(ns as u32).to_le_bytes());
    out.extend_from_slice(&(ns as u32).to_le_bytes());
    out.extend_from_slice(&body_size_u32.to_le_bytes());
    out.push(doc.remap_start);
    out.push(doc.remap_end);
    out.extend_from_slice(&doc.raw_palette);

    // Section headers (28 bytes each)
    for (idx, sec) in doc.sections.iter().enumerate() {
        out.extend_from_slice(&encode_fixed_name_16(&sec.name));
        out.extend_from_slice(&(idx as u32).to_le_bytes());
        out.extend_from_slice(&sec.unknown_1.to_le_bytes());
        out.extend_from_slice(&sec.unknown_2.to_le_bytes());
    }

    // Body data
    out.extend_from_slice(&body);

    // Section tailers (92 bytes each)
    for (sec, &(so, eo, doff)) in doc.sections.iter().zip(tailer_offsets.iter()) {
        out.extend_from_slice(&so.to_le_bytes());
        out.extend_from_slice(&eo.to_le_bytes());
        out.extend_from_slice(&doff.to_le_bytes());
        out.extend_from_slice(&sec.scale.to_le_bytes());
        for &m in &sec.transform {
            out.extend_from_slice(&m.to_le_bytes());
        }
        for &b in &sec.min_bounds {
            out.extend_from_slice(&b.to_le_bytes());
        }
        for &b in &sec.max_bounds {
            out.extend_from_slice(&b.to_le_bytes());
        }
        out.push(sec.size[0]);
        out.push(sec.size[1]);
        out.push(sec.size[2]);
        out.push(sec.normal_type);
    }

    Ok(out)
}

/// Computes the active world `3 x 4` transform for a VXL section at `frame_index`.
///
/// When paired with an `.hva` bone, multiplies the HVA translation column `(tx, ty, tz)`
/// by `sec.scale` (engine lepton-to-world conversion). When unpaired, uses static `sec.transform`.
#[inline]
pub fn section_world_matrix(
    sec: &VxlSection,
    hva: Option<&HvaDocument>,
    hva_sec_idx: Option<usize>,
    frame_index: usize,
) -> [f32; 12] {
    if let (Some(h), Some(hi)) = (hva, hva_sec_idx) {
        if h.num_frames > 0 && hi < h.num_sections as usize {
            let mut m = h.matrix(frame_index, hi);
            m[3] *= sec.scale;
            m[7] *= sec.scale;
            m[11] *= sec.scale;
            return m;
        }
    }
    sec.transform
}

#[inline]
fn transform_point_3x4(m: &[f32; 12], p: [f32; 3]) -> [f32; 3] {
    [
        m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
        m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
        m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
    ]
}

#[inline]
fn transform_normal_3x3(m: &[f32; 12], n: [f32; 3]) -> [f32; 3] {
    let x = m[0] * n[0] + m[1] * n[1] + m[2] * n[2];
    let y = m[4] * n[0] + m[5] * n[1] + m[6] * n[2];
    let z = m[8] * n[0] + m[9] * n[1] + m[10] * n[2];
    let len = (x * x + y * y + z * z).sqrt();
    if len.is_finite() && len > 1e-8 {
        [x / len, y / len, z / len]
    } else {
        [0.0, 0.0, 1.0]
    }
}

/// Computes the union AABB and exact bounding sphere across **all** parts and **all** HVA
/// keyframes so auto-fit camera framing never pulses during animation playback.
pub fn compute_assembly_worst_bounds(parts: &[(&VxlDocument, Option<&HvaDocument>)]) -> WorstBounds {
    let mut max_hva_frames = 0u32;
    let mut g_min = [f32::INFINITY; 3];
    let mut g_max = [f32::NEG_INFINITY; 3];
    let mut all_corners: Vec<[f32; 3]> = Vec::new();

    let any_occupied = parts
        .iter()
        .any(|(doc, _)| doc.sections.iter().any(|s| !s.voxels.is_empty()));

    for &(doc, hva) in parts {
        let nf = hva.map(|h| h.num_frames).unwrap_or(0);
        if nf > max_hva_frames {
            max_hva_frames = nf;
        }
        let pairs = hva.map(|h| pair_hva_to_vxl(&doc.section_names(), h));
        let sample_frames = (nf as usize).max(1);

        for (si, sec) in doc.sections.iter().enumerate() {
            if any_occupied && sec.voxels.is_empty() {
                continue;
            }
            let bs = sec.bound_scale();
            let (lmin, lmax) = match (sec.min_occ, sec.max_occ) {
                (Some(mn), Some(mx)) => (
                    [
                        sec.min_bounds[0] + (mn[0] as f32) * bs[0],
                        sec.min_bounds[1] + (mn[1] as f32) * bs[1],
                        sec.min_bounds[2] + (mn[2] as f32) * bs[2],
                    ],
                    [
                        sec.min_bounds[0] + ((mx[0] as usize + 1) as f32) * bs[0],
                        sec.min_bounds[1] + ((mx[1] as usize + 1) as f32) * bs[1],
                        sec.min_bounds[2] + ((mx[2] as usize + 1) as f32) * bs[2],
                    ],
                ),
                _ => (sec.min_bounds, sec.max_bounds),
            };

            let local_corners = [
                [lmin[0], lmin[1], lmin[2]],
                [lmax[0], lmin[1], lmin[2]],
                [lmin[0], lmax[1], lmin[2]],
                [lmax[0], lmax[1], lmin[2]],
                [lmin[0], lmin[1], lmax[2]],
                [lmax[0], lmin[1], lmax[2]],
                [lmin[0], lmax[1], lmax[2]],
                [lmax[0], lmax[1], lmax[2]],
            ];

            let hva_si = pairs
                .as_ref()
                .and_then(|ps| ps.get(si))
                .and_then(|p| p.hva_section_index);
            let frames_for_sec = if hva_si.is_some() { sample_frames } else { 1 };

            for f in 0..frames_for_sec {
                let mat = section_world_matrix(sec, hva, hva_si, f);
                for &lc in &local_corners {
                    let wp = transform_point_3x4(&mat, lc);
                    if !wp[0].is_finite() || !wp[1].is_finite() || !wp[2].is_finite() {
                        continue;
                    }
                    for a in 0..3 {
                        if wp[a] < g_min[a] {
                            g_min[a] = wp[a];
                        }
                        if wp[a] > g_max[a] {
                            g_max[a] = wp[a];
                        }
                    }
                    all_corners.push(wp);
                }
            }
        }
    }

    if all_corners.is_empty() || !g_min[0].is_finite() || !g_max[0].is_finite() {
        return WorstBounds {
            min: [-1.0, -1.0, -1.0],
            max: [1.0, 1.0, 1.0],
            center: [0.0, 0.0, 0.0],
            radius: 1.732_050_8,
            max_hva_frames,
        };
    }

    let center = [
        0.5 * (g_min[0] + g_max[0]),
        0.5 * (g_min[1] + g_max[1]),
        0.5 * (g_min[2] + g_max[2]),
    ];
    let mut max_r_sq = 0.0f32;
    for wp in &all_corners {
        let dx = wp[0] - center[0];
        let dy = wp[1] - center[1];
        let dz = wp[2] - center[2];
        let r_sq = dx * dx + dy * dy + dz * dz;
        if r_sq.is_finite() && r_sq > max_r_sq {
            max_r_sq = r_sq;
        }
    }
    let radius = max_r_sq.sqrt().max(1e-3);

    WorstBounds {
        min: g_min,
        max: g_max,
        center,
        radius,
        max_hva_frames,
    }
}

/// Collects validation diagnostics for one `.vxl` part and its optional paired `.hva`.
pub fn collect_vxl_diagnostics(
    doc: &VxlDocument,
    part_name: Option<&str>,
    hva: Option<&HvaDocument>,
    expect_hva: bool,
) -> Vec<VxlDiagnostic> {
    let pn = part_name.map(|s| s.to_string());
    let mut diags: Vec<VxlDiagnostic> = doc
        .parse_warnings
        .iter()
        .cloned()
        .map(|mut d| {
            if d.part_name.is_none() {
                d.part_name = pn.clone();
            }
            d
        })
        .collect();

    if doc.sections.is_empty() {
        diags.push(VxlDiagnostic::warn(
            "NO_SECTIONS",
            "VXL contains 0 sections.",
            pn.clone(),
            None,
        ));
    }

    for sec in &doc.sections {
        let sname = Some(sec.name.clone());
        let bs = sec.bound_scale();
        let mut degenerate_axis = false;
        for i in 0..3 {
            if sec.size[i] > 0 && (!bs[i].is_finite() || bs[i] <= 0.0) {
                degenerate_axis = true;
            }
        }
        if degenerate_axis {
            diags.push(VxlDiagnostic::warn(
                "DEGENERATE_BOUNDS",
                format!(
                    "Section '{}' has degenerate or inverted bounds (boundScale = [{:.4}, {:.4}, {:.4}]).",
                    sec.name, bs[0], bs[1], bs[2]
                ),
                pn.clone(),
                sname.clone(),
            ));
        }

        if !sec.scale.is_finite() || sec.scale <= 0.0 {
            diags.push(VxlDiagnostic::warn(
                "INVALID_SCALE",
                format!("Section '{}' has non-positive or non-finite scale ({}).", sec.name, sec.scale),
                pn.clone(),
                sname.clone(),
            ));
        }

        if sec.normal_type != NORMAL_TYPE_TS && sec.normal_type != NORMAL_TYPE_RA2 {
            diags.push(VxlDiagnostic::info(
                "UNKNOWN_NORMAL_TYPE",
                format!(
                    "Section '{}' uses normal_type = {} (interpreting with RA2 244-entry table).",
                    sec.name, sec.normal_type
                ),
                pn.clone(),
                sname.clone(),
            ));
        }

        if sec.out_of_range_normals > 0 {
            let max_valid = if sec.normal_type == NORMAL_TYPE_TS { 35 } else { 243 };
            diags.push(VxlDiagnostic::warn(
                "NORMAL_INDEX_OOB",
                format!(
                    "Section '{}' has {} voxel(s) with normal index > {max_valid} (clamped during shading).",
                    sec.name, sec.out_of_range_normals
                ),
                pn.clone(),
                sname.clone(),
            ));
        }

        if !matrix_all_finite(&sec.transform) {
            diags.push(VxlDiagnostic::error(
                "TRANSFORM_NON_FINITE",
                format!("Section '{}' static 3x4 transform contains NaN/Inf.", sec.name),
                pn.clone(),
                sname.clone(),
            ));
        } else {
            let det = matrix_det_3x3(&sec.transform);
            if det <= 0.0 {
                diags.push(VxlDiagnostic::warn(
                    "TRANSFORM_DET_NONPOSITIVE",
                    format!(
                        "Section '{}' static 3x4 transform has determinant {:.4} <= 0 (mirrored or degenerate).",
                        sec.name, det
                    ),
                    pn.clone(),
                    sname.clone(),
                ));
            } else if !matrix_is_orthonormal(&sec.transform) {
                diags.push(VxlDiagnostic::info(
                    "TRANSFORM_NON_ORTHONORMAL",
                    format!(
                        "Section '{}' static 3x4 transform is non-orthonormal (det = {:.4}).",
                        sec.name, det
                    ),
                    pn.clone(),
                    sname,
                ));
            }
        }
    }

    let min_bs = doc.min_bound_scale();
    if min_bs < 0.75 {
        diags.push(VxlDiagnostic::info(
            "LOCK_SIZE_HD",
            format!(
                "High-detail Lock-Size scaling detected (min boundScale = {:.4}).",
                min_bs
            ),
            pn.clone(),
            None,
        ));
    }

    if let Some(h) = hva {
        let vnames = doc.section_names();
        diags.extend(collect_hva_diagnostics(h, part_name, Some(&vnames)));
    } else if expect_hva {
        diags.push(VxlDiagnostic::warn(
            "MISSING_HVA",
            "No paired .hva animation found; using static section tailer transforms.",
            pn,
            None,
        ));
    }

    diags
}

/// Computes the weighted 3x3x3 occupancy-gradient outward normal at `(x, y, z)`.
/// Returns `None` if the local neighborhood is completely symmetric / zero gradient.
fn smooth_gradient_3x3x3(occ: &OccupancyBits, x: i32, y: i32, z: i32) -> Option<[f32; 3]> {
    let mut gx = 0.0f32;
    let mut gy = 0.0f32;
    let mut gz = 0.0f32;
    for dz in -1..=1 {
        for dy in -1..=1 {
            for dx in -1..=1 {
                if dx == 0 && dy == 0 && dz == 0 {
                    continue;
                }
                if !occ.get(x + dx, y + dy, z + dz) {
                    let d2 = dx * dx + dy * dy + dz * dz;
                    let w = match d2 {
                        1 => 4.0f32,
                        2 => 2.0f32,
                        _ => 1.0f32,
                    };
                    gx += w * (dx as f32);
                    gy += w * (dy as f32);
                    gz += w * (dz as f32);
                }
            }
        }
    }
    let len_sq = gx * gx + gy * gy + gz * gz;
    if len_sq > 1e-6 {
        let inv = 1.0 / len_sq.sqrt();
        Some([gx * inv, gy * inv, gz * inv])
    } else {
        None
    }
}

/// Computes a broader 5x5x5 occupancy-gradient normal for baking interior/thin-sheet voxels.
fn smooth_gradient_5x5x5(occ: &OccupancyBits, x: i32, y: i32, z: i32) -> Option<[f32; 3]> {
    let mut gx = 0.0f32;
    let mut gy = 0.0f32;
    let mut gz = 0.0f32;
    for dz in -2..=2 {
        for dy in -2..=2 {
            for dx in -2..=2 {
                if dx == 0 && dy == 0 && dz == 0 {
                    continue;
                }
                if !occ.get(x + dx, y + dy, z + dz) {
                    let d2 = (dx * dx + dy * dy + dz * dz) as f32;
                    let w = 1.0 / d2;
                    gx += w * (dx as f32);
                    gy += w * (dy as f32);
                    gz += w * (dz as f32);
                }
            }
        }
    }
    let len_sq = gx * gx + gy * gy + gz * gz;
    if len_sq > 1e-6 {
        let inv = 1.0 / len_sq.sqrt();
        Some([gx * inv, gy * inv, gz * inv])
    } else {
        None
    }
}

#[inline]
fn quantize_normal_i8(n: [f32; 3]) -> [i8; 3] {
    [
        (n[0].clamp(-1.0, 1.0) * 127.0).round() as i8,
        (n[1].clamp(-1.0, 1.0) * 127.0).round() as i8,
        (n[2].clamp(-1.0, 1.0) * 127.0).round() as i8,
    ]
}

/// Fast 26-neighbor hemispherical contact AO evaluated around the exterior cell of `face_dir`.
/// Returns `0` (completely open) through `255` (fully enclosed pocket).
#[inline]
fn compute_contact_ao(occ: &OccupancyBits, x: i32, y: i32, z: i32, face_dir: usize) -> u8 {
    let (t, b, n) = FACE_BASES[face_dir];
    let ex = x + n[0];
    let ey = y + n[1];
    let ez = z + n[2];

    let mut score = 0u32;
    // Coplanar ring of 8 neighbors around exterior cell (max 4*6 + 4*3 = 36)
    for db in -1..=1 {
        for dt in -1..=1 {
            if dt == 0 && db == 0 {
                continue;
            }
            let sx = ex + dt * t[0] + db * b[0];
            let sy = ey + dt * t[1] + db * b[1];
            let sz = ez + dt * t[2] + db * b[2];
            if occ.get(sx, sy, sz) {
                score += if dt == 0 || db == 0 { 6 } else { 3 };
            }
        }
    }
    // Forward cap of 9 neighbors one voxel ahead of exterior cell (max 4 + 4*2 + 4*1 = 16)
    let fx = ex + n[0];
    let fy = ey + n[1];
    let fz = ez + n[2];
    for db in -1..=1 {
        for dt in -1..=1 {
            let sx = fx + dt * t[0] + db * b[0];
            let sy = fy + dt * t[1] + db * b[1];
            let sz = fz + dt * t[2] + db * b[2];
            if occ.get(sx, sy, sz) {
                score += match dt.abs() + db.abs() {
                    0 => 4,
                    1 => 2,
                    _ => 1,
                };
            }
        }
    }
    const MAX_SCORE: u32 = 52;
    ((score * 255 + MAX_SCORE / 2) / MAX_SCORE).min(255) as u8
}

/// Precomputes cosine-weighted Fibonacci hemisphere ray directions in tangent space `(u, v, n)`.
fn build_fibonacci_hemisphere_rays(ray_count: usize) -> Vec<[f32; 3]> {
    // Golden angle = 2*pi * (1 - 1/phi)
    const GOLDEN_ANGLE: f32 = 2.399_963_2;
    let mut rays = Vec::with_capacity(ray_count);
    let inv_n = 1.0 / (ray_count.max(1) as f32);
    for i in 0..ray_count {
        let u = (i as f32 + 0.5) * inv_n;
        let r = u.sqrt();
        let theta = (i as f32) * GOLDEN_ANGLE;
        let tu = r * theta.cos();
        let tv = r * theta.sin();
        // Clamp slightly above zero so grazing rays don't skim coplanar into the source voxel
        let tn = (1.0 - u).max(0.02).sqrt();
        let inv_len = 1.0 / (tu * tu + tv * tv + tn * tn).sqrt();
        rays.push([tu * inv_len, tv * inv_len, tn * inv_len]);
    }
    rays
}

/// Evaluates Fibonacci-hemisphere ray-marched AO for an exposed face (`0=open .. 255=occluded`).
fn compute_raycast_ao(
    occ: &OccupancyBits,
    x: i32,
    y: i32,
    z: i32,
    face_dir: usize,
    rays_local: &[[f32; 3]],
    steps: usize,
) -> u8 {
    if rays_local.is_empty() || steps == 0 {
        return 0;
    }
    let (t, b, n) = FACE_BASES[face_dir];
    let ox = x as f32 + 0.5 + 0.52 * (n[0] as f32);
    let oy = y as f32 + 0.5 + 0.52 * (n[1] as f32);
    let oz = z as f32 + 0.5 + 0.52 * (n[2] as f32);

    let inv_steps = 1.0 / (steps as f32);
    let nx_i = occ.nx as i32;
    let ny_i = occ.ny as i32;
    let nz_i = occ.nz as i32;

    let mut hit_sum = 0.0f32;
    for &[tu, tv, tn] in rays_local {
        let dx = tu * (t[0] as f32) + tv * (b[0] as f32) + tn * (n[0] as f32);
        let dy = tu * (t[1] as f32) + tv * (b[1] as f32) + tn * (n[1] as f32);
        let dz = tu * (t[2] as f32) + tv * (b[2] as f32) + tn * (n[2] as f32);

        for step in 0..steps {
            let dist = if step == 0 { 0.65 } else { step as f32 + 0.5 };
            let rx = (ox + dx * dist).floor() as i32;
            let ry = (oy + dy * dist).floor() as i32;
            let rz = (oz + dz * dist).floor() as i32;
            if rx < 0 || ry < 0 || rz < 0 || rx >= nx_i || ry >= ny_i || rz >= nz_i {
                break;
            }
            if rx == x && ry == y && rz == z {
                continue;
            }
            if occ.get(rx, ry, rz) {
                hit_sum += 1.0 - 0.5 * (step as f32 * inv_steps);
                break;
            }
        }
    }

    let occ_ratio = (hit_sum / (rays_local.len() as f32)).clamp(0.0, 1.0);
    (occ_ratio * 255.0).round() as u8
}

/// Packs exposed faces of all sections of `doc` into the compact `VXLM` binary IPC wire format:
/// - **Header (16B LE)**: `b"VXLM"`, `version: u16 = 1`, `section_count: u16`, `total_faces: u32`,
///   `flags: u32` (bit 0 = AO present, bit 1 = raycast AO).
/// - **Section table (`section_count * 12`B LE)**: `[section_index: u32, face_offset: u32, face_count: u32]`.
/// - **Face records (`total_faces * 12`B)**:
///   `[x: u8, y: u8, z: u8, face_dir: u8, color_idx: u8, normal_idx: u8, ao: u8, flags: u8, cnx: i8, cny: i8, cnz: i8, pad: i8]`,
///   where `flags` bit 0 marks team-color remap band (`16..=31`) and bit 1 marks out-of-range normal index.
pub fn pack_vxl_part_mesh_binary(
    doc: &VxlDocument,
    ao_mode: VxlAoMode,
    ao_quality: VxlAoQuality,
) -> Vec<u8> {
    let section_count = doc.sections.len();
    let est_faces = doc.total_exposed_faces() as usize;
    let header_and_table = 16 + section_count * 12;
    let mut out = Vec::with_capacity(header_and_table + est_faces * 12);
    out.resize(header_and_table, 0);

    let (ray_table, ray_steps) = if ao_mode == VxlAoMode::Raycast {
        let (r, s) = ao_quality.rays_and_steps();
        (build_fibonacci_hemisphere_rays(r), s)
    } else {
        (Vec::new(), 0)
    };

    let mut total_faces = 0u32;
    for (si, sec) in doc.sections.iter().enumerate() {
        let face_offset = total_faces;
        let mut sec_faces = 0u32;
        if !sec.voxels.is_empty() {
            let occ = OccupancyBits::from_section(sec);
            for v in &sec.voxels {
                let xi = v.x as i32;
                let yi = v.y as i32;
                let zi = v.z as i32;

                let mut exposed_mask = 0u8;
                for (dir, &(dx, dy, dz)) in FACE_NORMALS_I32.iter().enumerate() {
                    if !occ.get(xi + dx, yi + dy, zi + dz) {
                        exposed_mask |= 1u8 << dir;
                    }
                }
                if exposed_mask == 0 {
                    continue;
                }

                let smooth_opt = smooth_gradient_3x3x3(&occ, xi, yi, zi).map(quantize_normal_i8);
                let mut face_flags = 0u8;
                if (16..=31).contains(&v.color) {
                    face_flags |= 1;
                }
                if !is_normal_index_valid(sec.normal_type, v.normal) {
                    face_flags |= 2;
                }

                for dir in 0..6usize {
                    if (exposed_mask & (1u8 << dir)) == 0 {
                        continue;
                    }
                    let ao = match ao_mode {
                        VxlAoMode::Off => 0,
                        VxlAoMode::Contact => compute_contact_ao(&occ, xi, yi, zi, dir),
                        VxlAoMode::Raycast => {
                            compute_raycast_ao(&occ, xi, yi, zi, dir, &ray_table, ray_steps)
                        }
                    };
                    let [cnx, cny, cnz] = smooth_opt.unwrap_or_else(|| {
                        let (fx, fy, fz) = FACE_NORMALS_I32[dir];
                        [(fx * 127) as i8, (fy * 127) as i8, (fz * 127) as i8]
                    });

                    out.push(v.x);
                    out.push(v.y);
                    out.push(v.z);
                    out.push(dir as u8);
                    out.push(v.color);
                    out.push(v.normal);
                    out.push(ao);
                    out.push(face_flags);
                    out.push(cnx as u8);
                    out.push(cny as u8);
                    out.push(cnz as u8);
                    out.push(0u8);

                    sec_faces += 1;
                }
            }
        }

        let t_pos = 16 + si * 12;
        out[t_pos..t_pos + 4].copy_from_slice(&(si as u32).to_le_bytes());
        out[t_pos + 4..t_pos + 8].copy_from_slice(&face_offset.to_le_bytes());
        out[t_pos + 8..t_pos + 12].copy_from_slice(&sec_faces.to_le_bytes());
        total_faces = total_faces.saturating_add(sec_faces);
    }

    let mut header_flags = 0u32;
    if ao_mode != VxlAoMode::Off {
        header_flags |= 1;
    }
    if ao_mode == VxlAoMode::Raycast {
        header_flags |= 2;
    }

    out[0..4].copy_from_slice(VXL_MESH_WIRE_MAGIC);
    out[4..6].copy_from_slice(&VXL_MESH_WIRE_VERSION.to_le_bytes());
    out[6..8].copy_from_slice(&(section_count as u16).to_le_bytes());
    out[8..12].copy_from_slice(&total_faces.to_le_bytes());
    out[12..16].copy_from_slice(&header_flags.to_le_bytes());
    out
}

/// One transferable VXL section bundled with its optional source HVA animation track.
#[derive(Debug, Clone)]
pub struct VxlSectionTransferItem {
    pub section: VxlSection,
    pub hva_frames: Option<Vec<[f32; 12]>>,
}

/// Produces a unique printable-ASCII section name (`1..=15` bytes) relative to `existing`.
pub fn make_unique_section_name(desired: &str, existing: &[String]) -> String {
    let cleaned: String = desired
        .trim()
        .bytes()
        .filter(|&b| (0x20..=0x7E).contains(&b))
        .take(15)
        .map(|b| b as char)
        .collect();
    let base = if cleaned.is_empty() {
        "SEC".to_string()
    } else {
        cleaned
    };

    let taken = |cand: &str| existing.iter().any(|e| e.eq_ignore_ascii_case(cand));
    if !taken(&base) {
        return base;
    }

    for n in 2usize..=9999 {
        let suffix = format!("_{n}");
        let max_stem = 15usize.saturating_sub(suffix.len());
        let stem = if base.len() > max_stem {
            &base[..max_stem]
        } else {
            &base
        };
        let cand = format!("{stem}{suffix}");
        if !taken(&cand) {
            return cand;
        }
    }
    base
}

/// Converts a single section's normal indices to `target_type` (`2` = TS 36, `4` = RA2 244).
pub fn convert_section_normal_type(sec: &mut VxlSection, target_type: u8) -> AmeResult<bool> {
    if target_type != NORMAL_TYPE_TS && target_type != NORMAL_TYPE_RA2 {
        return Err(AmeError::DecodeError(format!(
            "Unsupported VXL normal_type {target_type} (expected 2 for TS or 4 for RA2/YR)"
        )));
    }
    if sec.normal_type == target_type {
        return Ok(false);
    }
    let old_type = sec.normal_type;
    let mut lut = [0u8; 256];
    for i in 0..256usize {
        let n = lookup_normal(old_type, i as u8);
        lut[i] = find_nearest_normal(target_type, n);
    }
    for v in &mut sec.voxels {
        v.normal = lut[v.normal as usize];
    }
    sec.normal_type = target_type;
    sec.recompute_stats();
    Ok(true)
}

fn normalize_section_indices(indices: &[usize], len: usize) -> Vec<usize> {
    let mut set = BTreeSet::new();
    for &i in indices {
        if i < len {
            set.insert(i);
        }
    }
    set.into_iter().collect()
}

/// Duplicates the selected sections immediately after the last selected index, assigning unique
/// section names and returning the matching companion-HVA sync plan.
pub fn duplicate_vxl_sections(
    doc: &mut VxlDocument,
    section_indices: &[usize],
) -> AmeResult<(String, Vec<HvaSectionSyncPlanEntry>)> {
    let old_len = doc.sections.len();
    let idxs = normalize_section_indices(section_indices, old_len);
    if idxs.is_empty() {
        return Err(AmeError::DecodeError(
            "Select at least one VXL section to duplicate.".to_string(),
        ));
    }
    if old_len.saturating_add(idxs.len()) > MAX_VXL_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "Duplicating {} section(s) would exceed the maximum of {MAX_VXL_SECTIONS} sections.",
            idxs.len()
        )));
    }

    let insert_at = idxs.last().copied().unwrap_or(0) + 1;
    let mut existing_names: Vec<String> = doc.section_names();
    let mut copies: Vec<(usize, VxlSection)> = Vec::with_capacity(idxs.len());
    for &src_idx in &idxs {
        let mut clone = doc.sections[src_idx].clone();
        let new_name = make_unique_section_name(&clone.name, &existing_names);
        clone.name = new_name.clone();
        existing_names.push(new_name);
        copies.push((src_idx, clone));
    }

    let mut plan: Vec<HvaSectionSyncPlanEntry> = Vec::with_capacity(old_len + copies.len());
    let mut new_sections: Vec<VxlSection> = Vec::with_capacity(old_len + copies.len());

    for (orig_idx, sec) in doc.sections.drain(..).enumerate() {
        if orig_idx == insert_at {
            for (src_idx, dup) in copies.drain(..) {
                plan.push(HvaSectionSyncPlanEntry {
                    new_name: dup.name.clone(),
                    source: HvaSectionSource::ExistingVxlSection(src_idx),
                });
                new_sections.push(dup);
            }
        }
        plan.push(HvaSectionSyncPlanEntry {
            new_name: sec.name.clone(),
            source: HvaSectionSource::ExistingVxlSection(orig_idx),
        });
        new_sections.push(sec);
    }
    for (src_idx, dup) in copies {
        plan.push(HvaSectionSyncPlanEntry {
            new_name: dup.name.clone(),
            source: HvaSectionSource::ExistingVxlSection(src_idx),
        });
        new_sections.push(dup);
    }

    doc.sections = new_sections;
    doc.num_limbs_header_2 = doc.sections.len() as u32;
    let summary = format!(
        "Duplicated {} section(s) (now {} section(s)).",
        idxs.len(),
        doc.sections.len()
    );
    Ok((summary, plan))
}

/// Deletes the selected sections (preserving at least 1 section) and returns the companion-HVA sync plan.
pub fn delete_vxl_sections(
    doc: &mut VxlDocument,
    section_indices: &[usize],
) -> AmeResult<(String, Vec<HvaSectionSyncPlanEntry>)> {
    let old_len = doc.sections.len();
    let idxs = normalize_section_indices(section_indices, old_len);
    if idxs.is_empty() {
        return Err(AmeError::DecodeError(
            "Select at least one VXL section to delete.".to_string(),
        ));
    }
    if idxs.len() >= old_len {
        return Err(AmeError::DecodeError(
            "Cannot delete every section; a VXL file must keep at least 1 section.".to_string(),
        ));
    }

    let drop_set: BTreeSet<usize> = idxs.iter().copied().collect();
    let mut plan = Vec::with_capacity(old_len - idxs.len());
    let mut kept = Vec::with_capacity(old_len - idxs.len());

    for (orig_idx, sec) in doc.sections.drain(..).enumerate() {
        if drop_set.contains(&orig_idx) {
            continue;
        }
        plan.push(HvaSectionSyncPlanEntry {
            new_name: sec.name.clone(),
            source: HvaSectionSource::ExistingVxlSection(orig_idx),
        });
        kept.push(sec);
    }

    doc.sections = kept;
    doc.num_limbs_header_2 = doc.sections.len() as u32;
    let summary = format!(
        "Deleted {} section(s) ({} remaining).",
        idxs.len(),
        doc.sections.len()
    );
    Ok((summary, plan))
}

/// Reorders sections according to `order` (a strict permutation of `0..sections.len()`) and returns
/// the matching companion-HVA sync plan.
pub fn reorder_vxl_sections(
    doc: &mut VxlDocument,
    order: &[usize],
) -> AmeResult<(String, Vec<HvaSectionSyncPlanEntry>)> {
    let n = doc.sections.len();
    if order.len() != n {
        return Err(AmeError::DecodeError(format!(
            "Reorder permutation length ({}) does not match VXL section count ({n}).",
            order.len()
        )));
    }
    let mut seen = vec![false; n];
    for &idx in order {
        if idx >= n || seen[idx] {
            return Err(AmeError::DecodeError(
                "Section reorder list must contain each section index exactly once.".to_string(),
            ));
        }
        seen[idx] = true;
    }

    let old_sections: Vec<Option<VxlSection>> = doc.sections.drain(..).map(Some).collect();
    let mut slots = old_sections;
    let mut reordered = Vec::with_capacity(n);
    let mut plan = Vec::with_capacity(n);
    for &orig_idx in order {
        let sec = slots[orig_idx]
            .take()
            .expect("validated permutation index");
        plan.push(HvaSectionSyncPlanEntry {
            new_name: sec.name.clone(),
            source: HvaSectionSource::ExistingVxlSection(orig_idx),
        });
        reordered.push(sec);
    }

    doc.sections = reordered;
    doc.num_limbs_header_2 = doc.sections.len() as u32;
    Ok((format!("Reordered {n} VXL section(s)."), plan))
}

/// Inserts copied or imported sections at `insert_at` (clamped to `0..=sections.len()`), optionally
/// converting normals to match the destination VXL's primary normal table, and returns the matching
/// companion-HVA sync plan.
pub fn insert_vxl_sections(
    doc: &mut VxlDocument,
    items: Vec<VxlSectionTransferItem>,
    insert_at: Option<usize>,
    convert_normals: bool,
) -> AmeResult<(String, Vec<HvaSectionSyncPlanEntry>)> {
    if items.is_empty() {
        return Err(AmeError::DecodeError(
            "No VXL sections provided to insert.".to_string(),
        ));
    }
    let old_len = doc.sections.len();
    let add_count = items.len();
    if old_len.saturating_add(add_count) > MAX_VXL_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "Inserting {add_count} section(s) would exceed the maximum of {MAX_VXL_SECTIONS} sections."
        )));
    }

    let target_normal_type = if doc.primary_normal_type() == NORMAL_TYPE_TS {
        NORMAL_TYPE_TS
    } else {
        NORMAL_TYPE_RA2
    };
    let pos = insert_at.unwrap_or(old_len).min(old_len);
    let mut existing_names = doc.section_names();
    let mut converted_count = 0usize;

    let mut prepared: Vec<(VxlSection, Option<Vec<[f32; 12]>>)> = Vec::with_capacity(add_count);
    for mut item in items {
        if convert_normals && item.section.normal_type != target_normal_type {
            if convert_section_normal_type(&mut item.section, target_normal_type)? {
                converted_count += 1;
            }
        } else {
            item.section.recompute_stats();
        }
        let unique_name = make_unique_section_name(&item.section.name, &existing_names);
        item.section.name = unique_name.clone();
        existing_names.push(unique_name);
        prepared.push((item.section, item.hva_frames));
    }

    let mut new_sections = Vec::with_capacity(old_len + add_count);
    let mut plan = Vec::with_capacity(old_len + add_count);

    for (orig_idx, sec) in doc.sections.drain(..).enumerate() {
        if orig_idx == pos {
            for (inc_sec, hva_frames) in prepared.drain(..) {
                plan.push(HvaSectionSyncPlanEntry {
                    new_name: inc_sec.name.clone(),
                    source: HvaSectionSource::Imported {
                        frames: hva_frames,
                        fallback_transform: inc_sec.transform,
                        section_scale: inc_sec.scale,
                    },
                });
                new_sections.push(inc_sec);
            }
        }
        plan.push(HvaSectionSyncPlanEntry {
            new_name: sec.name.clone(),
            source: HvaSectionSource::ExistingVxlSection(orig_idx),
        });
        new_sections.push(sec);
    }
    for (inc_sec, hva_frames) in prepared {
        plan.push(HvaSectionSyncPlanEntry {
            new_name: inc_sec.name.clone(),
            source: HvaSectionSource::Imported {
                frames: hva_frames,
                fallback_transform: inc_sec.transform,
                section_scale: inc_sec.scale,
            },
        });
        new_sections.push(inc_sec);
    }

    doc.sections = new_sections;
    doc.num_limbs_header_2 = doc.sections.len() as u32;

    let summary = if converted_count > 0 {
        format!(
            "Added {add_count} section(s) (converted normals on {converted_count}; now {} section(s)).",
            doc.sections.len()
        )
    } else {
        format!(
            "Added {add_count} section(s) (now {} section(s)).",
            doc.sections.len()
        )
    };
    Ok((summary, plan))
}

/// Converts every section's normal table to `target_type` (`2` = TS 36, `4` = RA2 244),
/// either remapping existing disk normals or baking fresh smooth normals from 3D occupancy geometry.
pub fn convert_normal_type(
    doc: &mut VxlDocument,
    target_type: u8,
    bake_from_geometry: bool,
) -> AmeResult<String> {
    if target_type != NORMAL_TYPE_TS && target_type != NORMAL_TYPE_RA2 {
        return Err(AmeError::DecodeError(format!(
            "Unsupported VXL normal_type {target_type} (expected 2 for TS or 4 for RA2/YR)"
        )));
    }

    let mut total_voxels = 0usize;
    for sec in &mut doc.sections {
        if bake_from_geometry {
            let occ = OccupancyBits::from_section(sec);
            for v in &mut sec.voxels {
                let xi = v.x as i32;
                let yi = v.y as i32;
                let zi = v.z as i32;
                let dir = smooth_gradient_3x3x3(&occ, xi, yi, zi)
                    .or_else(|| smooth_gradient_5x5x5(&occ, xi, yi, zi))
                    .unwrap_or_else(|| {
                        let mut fx = 0.0f32;
                        let mut fy = 0.0f32;
                        let mut fz = 0.0f32;
                        for &(dx, dy, dz) in &FACE_NORMALS_I32 {
                            if !occ.get(xi + dx, yi + dy, zi + dz) {
                                fx += dx as f32;
                                fy += dy as f32;
                                fz += dz as f32;
                            }
                        }
                        if fx * fx + fy * fy + fz * fz > 1e-6 {
                            [fx, fy, fz]
                        } else {
                            [0.0, 0.0, 1.0]
                        }
                    });
                v.normal = find_nearest_normal(target_type, dir);
            }
        } else {
            let old_type = sec.normal_type;
            let mut lut = [0u8; 256];
            for i in 0..256usize {
                let n = lookup_normal(old_type, i as u8);
                lut[i] = find_nearest_normal(target_type, n);
            }
            for v in &mut sec.voxels {
                v.normal = lut[v.normal as usize];
            }
        }
        sec.normal_type = target_type;
        total_voxels += sec.voxels.len();
        sec.recompute_stats();
    }

    let label = if target_type == NORMAL_TYPE_TS {
        "TS (36 normals)"
    } else {
        "RA2/YR (244 normals)"
    };
    let action = if bake_from_geometry {
        "Baked geometry normals"
    } else {
        "Converted normals"
    };
    Ok(format!(
        "{action} to {label} across {} section(s) ({total_voxels} voxels).",
        doc.sections.len()
    ))
}

/// Remaps voxel palette color indices from `source_palette_rgb8` into `target_palette_rgb8`,
/// reusing [`crate::media::quantize::apply_palette`].
///
/// - When `preserve_zero` is `true`, voxels at index `0` stay `0` and index `0` is excluded as a target.
/// - When `protect_remap_band` is `true`, team-color voxels (`16..=31`) keep their exact indices
///   and indices `16..=31` are excluded as targets for non-remap voxels.
pub fn repalette_vxl(
    doc: &mut VxlDocument,
    source_palette_rgb8: &[[u8; 3]; 256],
    target_palette_rgb8: &[[u8; 3]; 256],
    mode: PaletteApplyMode,
    preserve_zero: bool,
    protect_remap_band: bool,
) -> String {
    let section_count = doc.sections.len();
    let total_voxels = doc.total_voxels() as usize;
    if mode == PaletteApplyMode::IndexSwap {
        return format!(
            "IndexSwap preserved all {total_voxels} voxel indices across {section_count} section(s)."
        );
    }

    let mut changed = 0usize;

    if mode == PaletteApplyMode::RedmeanDither {
        // Diffuse quantization error spatially across each occupied horizontal Z-slice.
        for sec in &mut doc.sections {
            let nx = sec.size[0] as usize;
            let ny = sec.size[1] as usize;
            let nz = sec.size[2] as usize;
            if nx == 0 || ny == 0 || nz == 0 || sec.voxels.is_empty() {
                continue;
            }
            let mut slices: Vec<Vec<usize>> = vec![Vec::new(); nz];
            for (vi, v) in sec.voxels.iter().enumerate() {
                let zi = v.z as usize;
                if zi < nz && (v.x as usize) < nx && (v.y as usize) < ny {
                    slices[zi].push(vi);
                }
            }
            let plane_len = nx * ny;
            for slice_indices in slices {
                if slice_indices.is_empty() {
                    continue;
                }
                let mut rgba = vec![0u8; plane_len * 4];
                let mut has_movable = false;
                for &vi in &slice_indices {
                    let v = sec.voxels[vi];
                    let protected = (preserve_zero && v.color == 0)
                        || (protect_remap_band && (16..=31).contains(&v.color));
                    if protected {
                        continue;
                    }
                    let [r, g, b] = source_palette_rgb8[v.color as usize];
                    let p = (v.y as usize * nx + v.x as usize) * 4;
                    rgba[p] = r;
                    rgba[p + 1] = g;
                    rgba[p + 2] = b;
                    rgba[p + 3] = 255;
                    has_movable = true;
                }
                if !has_movable {
                    continue;
                }
                let decoded = DecodedImage {
                    info: ImageInfo {
                        format: "VXL".to_string(),
                        width: nx as u32,
                        height: ny as u32,
                        is_indexed: false,
                        has_alpha: true,
                        has_embedded_palette: false,
                        unique_colors: None,
                        bpp: 32,
                        is_svg: false,
                        svg_text: None,
                    },
                    rgba,
                    indexed: None,
                    palette: None,
                };
                let (mapped, _) = apply_palette(
                    &decoded,
                    target_palette_rgb8,
                    PaletteApplyMode::RedmeanDither,
                    preserve_zero,
                    protect_remap_band,
                );
                for &vi in &slice_indices {
                    let v = &mut sec.voxels[vi];
                    let protected = (preserve_zero && v.color == 0)
                        || (protect_remap_band && (16..=31).contains(&v.color));
                    if protected {
                        continue;
                    }
                    let new_c = mapped[v.y as usize * nx + v.x as usize];
                    if new_c != v.color {
                        v.color = new_c;
                        changed += 1;
                    }
                }
            }
        }
    } else {
        // Exact per-color 256-entry LUT delegating directly to quantize::apply_palette
        // (1x1 per swatch avoids synthetic palette-strip neighbor bias in Exact3dNeighborhood).
        let mut lut = [0u8; 256];
        for i in 0..256usize {
            let idx = i as u8;
            if (preserve_zero && idx == 0) || (protect_remap_band && (16..=31).contains(&idx)) {
                lut[i] = idx;
                continue;
            }
            let [r, g, b] = source_palette_rgb8[i];
            let decoded = DecodedImage {
                info: ImageInfo {
                    format: "VXL".to_string(),
                    width: 1,
                    height: 1,
                    is_indexed: false,
                    has_alpha: false,
                    has_embedded_palette: false,
                    unique_colors: Some(1),
                    bpp: 24,
                    is_svg: false,
                    svg_text: None,
                },
                rgba: vec![r, g, b, 255],
                indexed: None,
                palette: None,
            };
            let (mapped, _) = apply_palette(
                &decoded,
                target_palette_rgb8,
                mode,
                preserve_zero,
                protect_remap_band,
            );
            lut[i] = mapped.first().copied().unwrap_or(idx);
        }

        for sec in &mut doc.sections {
            for v in &mut sec.voxels {
                let new_c = lut[v.color as usize];
                if new_c != v.color {
                    v.color = new_c;
                    changed += 1;
                }
            }
        }
    }

    format!("Re-paletted {total_voxels} voxels across {section_count} section(s) ({changed} changed).")
}

/// Writes an 8-bit RGB palette into the VXL's embedded 768-byte header slot (encoded as 6-bit VGA),
/// or zeroes it out when `palette_rgb8` is `None`.
pub fn set_embedded_palette(doc: &mut VxlDocument, palette_rgb8: Option<&[[u8; 3]; 256]>) -> String {
    match palette_rgb8 {
        Some(pal) => {
            doc.raw_palette = encode_westwood_pal(pal);
            "Updated embedded 6-bit VGA palette in VXL header.".to_string()
        }
        None => {
            doc.raw_palette = [0u8; 768];
            "Cleared embedded VXL header palette to zeros.".to_string()
        }
    }
}

/// Updates metadata fields (`name`, `scale`, `min_bounds`, `max_bounds`, `transform`) of one section.
pub fn update_section_meta(
    doc: &mut VxlDocument,
    section_index: usize,
    name: &str,
    scale: f32,
    min_bounds: [f32; 3],
    max_bounds: [f32; 3],
    transform: [f32; 12],
) -> AmeResult<String> {
    if section_index >= doc.sections.len() {
        return Err(AmeError::InvalidPath(format!(
            "Section index {section_index} out of range (VXL has {} section(s))",
            doc.sections.len()
        )));
    }
    if !scale.is_finite()
        || !min_bounds.iter().all(|v| v.is_finite())
        || !max_bounds.iter().all(|v| v.is_finite())
        || !matrix_all_finite(&transform)
    {
        return Err(AmeError::DecodeError(
            "Section metadata contains non-finite floating-point values".to_string(),
        ));
    }

    let clean_name = decode_fixed_name_16(&encode_fixed_name_16(name));
    let sec = &mut doc.sections[section_index];
    sec.name = clean_name.clone();
    sec.scale = scale;
    sec.min_bounds = min_bounds;
    sec.max_bounds = max_bounds;
    sec.transform = transform;
    Ok(format!(
        "Updated metadata for section #{section_index} ('{clean_name}')."
    ))
}

fn sanitize_obj_ident(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "section".to_string()
    } else {
        out
    }
}

/// Exports exposed faces of `parts` at `frame_index` as Wavefront `.obj` + `.mtl` strings.
///
/// Only palette colors actually referenced by emitted faces are written to the `.mtl` file.
/// Mirrored sections (`det < 0`) automatically flip quad winding to maintain outward normals.
pub fn export_vxl_obj_mtl(
    parts: &[(&str, &VxlDocument, Option<&HvaDocument>)],
    frame_index: usize,
    palette_rgb8: &[[u8; 3]; 256],
    mtl_file_name: &str,
) -> (String, String) {
    let mut obj = String::with_capacity(4096);
    let _ = writeln!(obj, "# Exported by Advanced MIX Editor");
    let _ = writeln!(obj, "mtllib {mtl_file_name}");

    let mut used_colors: BTreeSet<u8> = BTreeSet::new();
    let mut next_v = 1usize;
    let mut next_vn = 1usize;
    let mut current_mtl: Option<u8> = None;

    for &(part_label, doc, hva) in parts {
        let pairs = hva.map(|h| pair_hva_to_vxl(&doc.section_names(), h));
        for (si, sec) in doc.sections.iter().enumerate() {
            if sec.voxels.is_empty() {
                continue;
            }
            let hva_si = pairs
                .as_ref()
                .and_then(|ps| ps.get(si))
                .and_then(|p| p.hva_section_index);
            let mat = section_world_matrix(sec, hva, hva_si, frame_index);
            let flip_winding = matrix_det_3x3(&mat) < 0.0;
            let bs = sec.bound_scale();
            let occ = OccupancyBits::from_section(sec);

            let obj_name = sanitize_obj_ident(&format!("{part_label}_{}", sec.name));
            let _ = writeln!(obj, "o {obj_name}");

            // Emit the 6 transformed face normals once per section
            let vn_base = next_vn;
            for &(fx, fy, fz) in &FACE_NORMALS_I32 {
                let mut wn = transform_normal_3x3(&mat, [fx as f32, fy as f32, fz as f32]);
                if flip_winding {
                    wn = [-wn[0], -wn[1], -wn[2]];
                }
                let _ = writeln!(obj, "vn {:.6} {:.6} {:.6}", wn[0], wn[1], wn[2]);
                next_vn += 1;
            }

            for v in &sec.voxels {
                let xi = v.x as i32;
                let yi = v.y as i32;
                let zi = v.z as i32;
                for (dir, &(dx, dy, dz)) in FACE_NORMALS_I32.iter().enumerate() {
                    if occ.get(xi + dx, yi + dy, zi + dz) {
                        continue;
                    }
                    used_colors.insert(v.color);
                    if current_mtl != Some(v.color) {
                        let _ = writeln!(obj, "usemtl c_{}", v.color);
                        current_mtl = Some(v.color);
                    }
                    let corners = FACE_QUAD_CORNERS[dir];
                    for c in &corners {
                        let lp = [
                            sec.min_bounds[0] + (v.x as f32 + c[0]) * bs[0],
                            sec.min_bounds[1] + (v.y as f32 + c[1]) * bs[1],
                            sec.min_bounds[2] + (v.z as f32 + c[2]) * bs[2],
                        ];
                        let wp = transform_point_3x4(&mat, lp);
                        let _ = writeln!(obj, "v {:.6} {:.6} {:.6}", wp[0], wp[1], wp[2]);
                    }
                    let vn = vn_base + dir;
                    let (i0, i1, i2, i3) = if flip_winding {
                        (next_v, next_v + 3, next_v + 2, next_v + 1)
                    } else {
                        (next_v, next_v + 1, next_v + 2, next_v + 3)
                    };
                    let _ = writeln!(obj, "f {i0}//{vn} {i1}//{vn} {i2}//{vn} {i3}//{vn}");
                    next_v += 4;
                }
            }
        }
    }

    let mut mtl = String::with_capacity(64 + used_colors.len() * 64);
    let _ = writeln!(mtl, "# Exported by Advanced MIX Editor");
    for c in used_colors {
        let [r, g, b] = palette_rgb8[c as usize];
        let _ = writeln!(mtl, "newmtl c_{c}");
        let _ = writeln!(
            mtl,
            "Kd {:.6} {:.6} {:.6}",
            r as f32 / 255.0,
            g as f32 / 255.0,
            b as f32 / 255.0
        );
        let _ = writeln!(mtl, "Ks 0.000000 0.000000 0.000000");
        let _ = writeln!(mtl, "d 1.000000\n");
    }

    (obj, mtl)
}

/// Exports exposed faces of `parts` at `frame_index` as ASCII Stanford `.ply` with per-vertex
/// normals and sRGB colors.
pub fn export_vxl_ply(
    parts: &[(&str, &VxlDocument, Option<&HvaDocument>)],
    frame_index: usize,
    palette_rgb8: &[[u8; 3]; 256],
) -> String {
    let mut verts: Vec<([f32; 3], [f32; 3], [u8; 3])> = Vec::new();
    let mut quads: Vec<[usize; 4]> = Vec::new();

    for &(_, doc, hva) in parts {
        let pairs = hva.map(|h| pair_hva_to_vxl(&doc.section_names(), h));
        for (si, sec) in doc.sections.iter().enumerate() {
            if sec.voxels.is_empty() {
                continue;
            }
            let hva_si = pairs
                .as_ref()
                .and_then(|ps| ps.get(si))
                .and_then(|p| p.hva_section_index);
            let mat = section_world_matrix(sec, hva, hva_si, frame_index);
            let flip_winding = matrix_det_3x3(&mat) < 0.0;
            let bs = sec.bound_scale();
            let occ = OccupancyBits::from_section(sec);

            let mut w_normals = [[0.0f32; 3]; 6];
            for (dir, &(fx, fy, fz)) in FACE_NORMALS_I32.iter().enumerate() {
                let mut wn = transform_normal_3x3(&mat, [fx as f32, fy as f32, fz as f32]);
                if flip_winding {
                    wn = [-wn[0], -wn[1], -wn[2]];
                }
                w_normals[dir] = wn;
            }

            for v in &sec.voxels {
                let xi = v.x as i32;
                let yi = v.y as i32;
                let zi = v.z as i32;
                let rgb = palette_rgb8[v.color as usize];
                for (dir, &(dx, dy, dz)) in FACE_NORMALS_I32.iter().enumerate() {
                    if occ.get(xi + dx, yi + dy, zi + dz) {
                        continue;
                    }
                    let base = verts.len();
                    let wn = w_normals[dir];
                    for c in &FACE_QUAD_CORNERS[dir] {
                        let lp = [
                            sec.min_bounds[0] + (v.x as f32 + c[0]) * bs[0],
                            sec.min_bounds[1] + (v.y as f32 + c[1]) * bs[1],
                            sec.min_bounds[2] + (v.z as f32 + c[2]) * bs[2],
                        ];
                        let wp = transform_point_3x4(&mat, lp);
                        verts.push((wp, wn, rgb));
                    }
                    if flip_winding {
                        quads.push([base, base + 3, base + 2, base + 1]);
                    } else {
                        quads.push([base, base + 1, base + 2, base + 3]);
                    }
                }
            }
        }
    }

    let mut out = String::with_capacity(256 + verts.len() * 64 + quads.len() * 32);
    let _ = writeln!(out, "ply");
    let _ = writeln!(out, "format ascii 1.0");
    let _ = writeln!(out, "comment Exported by Advanced MIX Editor");
    let _ = writeln!(out, "element vertex {}", verts.len());
    let _ = writeln!(out, "property float x");
    let _ = writeln!(out, "property float y");
    let _ = writeln!(out, "property float z");
    let _ = writeln!(out, "property float nx");
    let _ = writeln!(out, "property float ny");
    let _ = writeln!(out, "property float nz");
    let _ = writeln!(out, "property uchar red");
    let _ = writeln!(out, "property uchar green");
    let _ = writeln!(out, "property uchar blue");
    let _ = writeln!(out, "element face {}", quads.len());
    let _ = writeln!(out, "property list uchar int vertex_indices");
    let _ = writeln!(out, "end_header");

    for (p, n, rgb) in &verts {
        let _ = writeln!(
            out,
            "{:.6} {:.6} {:.6} {:.6} {:.6} {:.6} {} {} {}",
            p[0], p[1], p[2], n[0], n[1], n[2], rgb[0], rgb[1], rgb[2]
        );
    }
    for q in &quads {
        let _ = writeln!(out, "4 {} {} {} {}", q[0], q[1], q[2], q[3]);
    }
    out
}

/// Generates a plain-text technical inspection & diagnostic report for a VXL assembly.
pub fn export_vxl_report(
    parts: &[(&str, &VxlDocument, Option<&HvaDocument>, &[VxlDiagnostic])],
) -> String {
    let mut out = String::with_capacity(2048);
    let _ = writeln!(out, "=== VXL / HVA Technical Report ===");
    let _ = writeln!(out, "Parts: {}\n", parts.len());

    let bound_inputs: Vec<(&VxlDocument, Option<&HvaDocument>)> =
        parts.iter().map(|&(_, d, h, _)| (d, h)).collect();
    let wb = compute_assembly_worst_bounds(&bound_inputs);
    let _ = writeln!(
        out,
        "Worst-case bounds: min=[{:.4}, {:.4}, {:.4}]  max=[{:.4}, {:.4}, {:.4}]",
        wb.min[0], wb.min[1], wb.min[2], wb.max[0], wb.max[1], wb.max[2]
    );
    let _ = writeln!(
        out,
        "Bounding sphere  : center=[{:.4}, {:.4}, {:.4}]  radius={:.4}  max_hva_frames={}\n",
        wb.center[0], wb.center[1], wb.center[2], wb.radius, wb.max_hva_frames
    );

    for &(part_name, doc, hva, diags) in parts {
        let ntype = doc.primary_normal_type();
        let nlabel = if ntype == NORMAL_TYPE_TS {
            "TS (36)"
        } else {
            "RA2/YR (244)"
        };
        let pal_state = if doc.embedded_palette_is_empty() {
            "empty (all zeros)"
        } else if doc.embedded_palette_is_six_bit() {
            "present (6-bit VGA)"
        } else {
            "present (8-bit RGB)"
        };

        let _ = writeln!(out, "--- Part: {part_name} ---");
        let _ = writeln!(
            out,
            "  Sections: {}  |  Total voxels: {}  |  Exposed faces: {}  |  Normals: {nlabel} (type={ntype})",
            doc.sections.len(),
            doc.total_voxels(),
            doc.total_exposed_faces()
        );
        let _ = writeln!(
            out,
            "  Remap range: {}..={}  |  Embedded palette: {pal_state}  |  Min boundScale: {:.4}",
            doc.remap_start,
            doc.remap_end,
            doc.min_bound_scale()
        );
        if doc.num_limbs_header_2 as usize != doc.sections.len() {
            let _ = writeln!(
                out,
                "  Header secondary limb count: {} (differs from {})",
                doc.num_limbs_header_2,
                doc.sections.len()
            );
        }

        for (i, sec) in doc.sections.iter().enumerate() {
            let bs = sec.bound_scale();
            let det = matrix_det_3x3(&sec.transform);
            let ortho = matrix_is_orthonormal(&sec.transform);
            let _ = writeln!(
                out,
                "  [Sec {i:02}] '{}'  size={}x{}x{}  voxels={}  faces={}  oob_normals={}  scale={:.6}  normal_type={}",
                sec.name,
                sec.size[0],
                sec.size[1],
                sec.size[2],
                sec.voxels.len(),
                sec.exposed_face_count,
                sec.out_of_range_normals,
                sec.scale,
                sec.normal_type
            );
            let _ = writeln!(
                out,
                "           min=[{:.4}, {:.4}, {:.4}]  max=[{:.4}, {:.4}, {:.4}]  boundScale=[{:.4}, {:.4}, {:.4}]  det={:.4}  orthonormal={ortho}",
                sec.min_bounds[0],
                sec.min_bounds[1],
                sec.min_bounds[2],
                sec.max_bounds[0],
                sec.max_bounds[1],
                sec.max_bounds[2],
                bs[0],
                bs[1],
                bs[2],
                det
            );
        }

        if let Some(h) = hva {
            let _ = writeln!(
                out,
                "  HVA: id='{}'  frames={}  sections={}",
                h.header_id, h.num_frames, h.num_sections
            );
            let pairs = pair_hva_to_vxl(&doc.section_names(), h);
            for p in &pairs {
                let target_desc = match (p.hva_section_index, &p.hva_name) {
                    (Some(hi), Some(hn)) => format!("#{hi} '{hn}' ({})", p.match_kind),
                    _ => "unmatched (static transform)".to_string(),
                };
                let _ = writeln!(
                    out,
                    "    pair [{}] '{}' -> {target_desc}",
                    p.vxl_section_index, p.vxl_name
                );
            }
        } else {
            let _ = writeln!(out, "  HVA: none (using static section tailer transforms)");
        }

        if diags.is_empty() {
            let _ = writeln!(out, "  Diagnostics: OK (0 issues)\n");
        } else {
            let _ = writeln!(out, "  Diagnostics ({}):", diags.len());
            for d in diags {
                let loc = d
                    .section_name
                    .as_deref()
                    .map(|s| format!(" [{s}]"))
                    .unwrap_or_default();
                let _ = writeln!(
                    out,
                    "    - [{}] {}{loc}: {}",
                    d.severity.to_ascii_uppercase(),
                    d.code,
                    d.message
                );
            }
            out.push('\n');
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::hva::IDENTITY_MATRIX_3X4;

    fn make_cube_vxl(dim: u8, normal_type: u8, color: u8, normal: u8) -> VxlDocument {
        let mut voxels = Vec::new();
        for z in 0..dim {
            for y in 0..dim {
                for x in 0..dim {
                    voxels.push(VxlVoxel {
                        x,
                        y,
                        z,
                        color,
                        normal,
                    });
                }
            }
        }
        let mut sec = VxlSection {
            name: "BODY".to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [dim, dim, dim],
            scale: 1.0 / 12.0,
            transform: IDENTITY_MATRIX_3X4,
            min_bounds: [0.0, 0.0, 0.0],
            max_bounds: [dim as f32, dim as f32, dim as f32],
            normal_type,
            voxels,
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: None,
            max_occ: None,
        };
        sec.recompute_stats();
        VxlDocument {
            palette_count: 1,
            num_limbs_header_2: 1,
            remap_start: 16,
            remap_end: 31,
            raw_palette: [0u8; 768],
            sections: vec![sec],
            parse_warnings: Vec::new(),
        }
    }

    #[test]
    fn vxl_write_and_parse_roundtrip_with_gaps_and_full_columns() {
        let mut sec = VxlSection {
            name: "HULL".to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [3, 2, 5],
            scale: 0.083333336,
            transform: IDENTITY_MATRIX_3X4,
            min_bounds: [-1.5, -1.0, 0.0],
            max_bounds: [1.5, 1.0, 5.0],
            normal_type: NORMAL_TYPE_RA2,
            voxels: vec![
                // Gap in middle + trailing empty voxels
                VxlVoxel { x: 0, y: 0, z: 0, color: 16, normal: 5 },
                VxlVoxel { x: 0, y: 0, z: 3, color: 42, normal: 100 },
                // Full column reaching z = nz - 1
                VxlVoxel { x: 2, y: 1, z: 0, color: 1, normal: 2 },
                VxlVoxel { x: 2, y: 1, z: 1, color: 2, normal: 3 },
                VxlVoxel { x: 2, y: 1, z: 2, color: 3, normal: 4 },
                VxlVoxel { x: 2, y: 1, z: 3, color: 4, normal: 5 },
                VxlVoxel { x: 2, y: 1, z: 4, color: 5, normal: 6 },
            ],
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: None,
            max_occ: None,
        };
        sec.recompute_stats();
        let doc = VxlDocument {
            palette_count: 1,
            num_limbs_header_2: 1,
            remap_start: 16,
            remap_end: 31,
            raw_palette: [0u8; 768],
            sections: vec![sec],
            parse_warnings: Vec::new(),
        };

        let bytes = write_vxl(&doc).expect("write vxl");
        assert_eq!(&bytes[0..16], VXL_MAGIC);
        let parsed = parse_vxl(&bytes).expect("parse vxl");
        assert_eq!(parsed.sections.len(), 1);
        assert!(parsed.parse_warnings.is_empty());
        assert_eq!(parsed.sections[0].name, "HULL");
        assert_eq!(parsed.sections[0].voxels, doc.sections[0].voxels);
        // Column (0,0) has 2 isolated voxels (12 faces); column (2,1) has 5 stacked (22 faces)
        assert_eq!(parsed.sections[0].exposed_face_count, 34);
    }

    #[test]
    fn pack_mesh_culls_interior_faces_and_computes_contact_and_raycast_ao() {
        // 3x3x3 solid cube: 27 voxels, 1 interior voxel culled, 6 * 9 = 54 exposed faces
        let cube = make_cube_vxl(3, NORMAL_TYPE_RA2, 20, 10);
        assert_eq!(cube.total_voxels(), 27);
        assert_eq!(cube.total_exposed_faces(), 54);

        let bin_off = pack_vxl_part_mesh_binary(&cube, VxlAoMode::Off, VxlAoQuality::Low);
        assert_eq!(&bin_off[0..4], b"VXLM");
        assert_eq!(u16::from_le_bytes([bin_off[4], bin_off[5]]), 1);
        assert_eq!(u16::from_le_bytes([bin_off[6], bin_off[7]]), 1);
        assert_eq!(
            u32::from_le_bytes([bin_off[8], bin_off[9], bin_off[10], bin_off[11]]),
            54
        );
        assert_eq!(
            u32::from_le_bytes([bin_off[12], bin_off[13], bin_off[14], bin_off[15]]),
            0
        );
        assert_eq!(bin_off.len(), 16 + 12 + 54 * 12);

        // Build concave L-corner: floor (0..3, 0..3, z=0) + back wall (x=0, 0..3, z=1..3)
        let mut voxels = Vec::new();
        for y in 0..3u8 {
            for x in 0..3u8 {
                voxels.push(VxlVoxel { x, y, z: 0, color: 50, normal: 1 });
            }
            for z in 1..3u8 {
                voxels.push(VxlVoxel { x: 0, y, z, color: 50, normal: 1 });
            }
        }
        let mut sec = VxlSection {
            name: "CORNER".to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [3, 3, 3],
            scale: 1.0,
            transform: IDENTITY_MATRIX_3X4,
            min_bounds: [0.0; 3],
            max_bounds: [3.0; 3],
            normal_type: NORMAL_TYPE_RA2,
            voxels,
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: None,
            max_occ: None,
        };
        sec.recompute_stats();
        let corner_doc = VxlDocument {
            palette_count: 1,
            num_limbs_header_2: 1,
            remap_start: 16,
            remap_end: 31,
            raw_palette: [0u8; 768],
            sections: vec![sec],
            parse_warnings: Vec::new(),
        };

        let find_top_ao = |blob: &[u8], tx: u8, ty: u8| -> u8 {
            let faces = u32::from_le_bytes([blob[8], blob[9], blob[10], blob[11]]) as usize;
            let base = 16 + 12;
            for i in 0..faces {
                let r = &blob[base + i * 12..base + (i + 1) * 12];
                if r[0] == tx && r[1] == ty && r[2] == 0 && r[3] == 4 {
                    return r[6];
                }
            }
            panic!("face ({tx},{ty},0,+Z) not found");
        };

        let contact = pack_vxl_part_mesh_binary(&corner_doc, VxlAoMode::Contact, VxlAoQuality::Low);
        assert_eq!(contact[12], 1);
        assert!(find_top_ao(&contact, 1, 1) > find_top_ao(&contact, 2, 1));

        let ray = pack_vxl_part_mesh_binary(&corner_doc, VxlAoMode::Raycast, VxlAoQuality::High);
        assert_eq!(ray[12], 3); // bit 0 | bit 1
        assert!(find_top_ao(&ray, 1, 1) > 0);
    }

    #[test]
    fn normal_conversion_repalette_bounds_and_geo_exporters() {
        let mut doc = make_cube_vxl(2, NORMAL_TYPE_RA2, 5, 250);
        // Mark one voxel in remap band (16..=31) and one at index 0
        doc.sections[0].voxels[0].color = 0;
        doc.sections[0].voxels[1].color = 18;
        doc.sections[0].recompute_stats();
        assert_eq!(doc.sections[0].out_of_range_normals, 8);

        let diags = collect_vxl_diagnostics(&doc, Some("cube.vxl"), None, true);
        assert!(diags.iter().any(|d| d.code == "NORMAL_INDEX_OOB"));
        assert!(diags.iter().any(|d| d.code == "MISSING_HVA"));

        convert_normal_type(&mut doc, NORMAL_TYPE_TS, true).expect("bake TS normals");
        assert_eq!(doc.sections[0].normal_type, NORMAL_TYPE_TS);
        assert_eq!(doc.sections[0].out_of_range_normals, 0);

        let mut src_pal = [[0u8; 3]; 256];
        src_pal[5] = [255, 0, 0];
        let mut dst_pal = [[0u8; 3]; 256];
        dst_pal[20] = [255, 0, 0]; // inside remap band (must be skipped when protected!)
        dst_pal[99] = [250, 5, 5]; // nearest non-remap red

        repalette_vxl(
            &mut doc,
            &src_pal,
            &dst_pal,
            PaletteApplyMode::PerceptualRedmean,
            true,
            true,
        );
        assert_eq!(doc.sections[0].voxels[0].color, 0);
        assert_eq!(doc.sections[0].voxels[1].color, 18);
        assert_eq!(doc.sections[0].voxels[2].color, 99);

        set_embedded_palette(&mut doc, Some(&dst_pal));
        assert!(!doc.embedded_palette_is_empty());
        assert!(doc.embedded_palette_is_six_bit());

        // HVA translation scales by section.scale (1/12): tx=120 -> world +10
        let mut m1 = IDENTITY_MATRIX_3X4;
        m1[3] = 120.0;
        let hva = HvaDocument {
            header_id: "cube.hva".to_string(),
            num_frames: 2,
            num_sections: 1,
            section_names: vec!["BODY".to_string()],
            matrices: vec![IDENTITY_MATRIX_3X4, m1],
        };
        let wb = compute_assembly_worst_bounds(&[(&doc, Some(&hva))]);
        assert_eq!(wb.max_hva_frames, 2);
        assert!((wb.min[0] - 0.0).abs() < 1e-4);
        assert!((wb.max[0] - 12.0).abs() < 1e-4);

        let (obj, mtl) = export_vxl_obj_mtl(&[("cube", &doc, Some(&hva))], 1, &dst_pal, "cube.mtl");
        assert!(obj.contains("mtllib cube.mtl"));
        assert!(obj.contains("usemtl c_99"));
        assert!(mtl.contains("newmtl c_99"));
        assert!(!mtl.contains("newmtl c_50"));

        let ply = export_vxl_ply(&[("cube", &doc, Some(&hva))], 0, &dst_pal);
        assert!(ply.contains("element vertex 96")); // 24 exposed faces * 4 verts
        assert!(ply.contains("element face 24"));

        let report = export_vxl_report(&[("cube.vxl", &doc, Some(&hva), &[])]);
        assert!(report.contains("Worst-case bounds:"));
        assert!(report.contains("'BODY'"));
    }

    #[test]
    fn structural_section_ops_duplicate_reorder_insert_and_delete() {
        let mut doc = make_cube_vxl(2, NORMAL_TYPE_RA2, 20, 10);
        assert_eq!(doc.sections.len(), 1);

        // Duplicate single section with unique name suffix
        let (dup_msg, dup_plan) = duplicate_vxl_sections(&mut doc, &[0]).expect("duplicate");
        assert!(dup_msg.contains("Duplicated 1"));
        assert_eq!(doc.section_names(), vec!["BODY", "BODY_2"]);
        assert_eq!(dup_plan.len(), 2);

        // Insert a TS-normal section with auto-conversion to RA2 normals and collision dedup
        let mut ts_doc = make_cube_vxl(2, NORMAL_TYPE_TS, 30, 5);
        ts_doc.sections[0].name = "BODY".to_string();
        let incoming = vec![VxlSectionTransferItem {
            section: ts_doc.sections.remove(0),
            hva_frames: None,
        }];
        let (ins_msg, ins_plan) =
            insert_vxl_sections(&mut doc, incoming, Some(1), true).expect("insert");
        assert!(ins_msg.contains("converted normals"));
        assert_eq!(doc.section_names(), vec!["BODY", "BODY_3", "BODY_2"]);
        assert_eq!(doc.sections[1].normal_type, NORMAL_TYPE_RA2);
        assert_eq!(ins_plan.len(), 3);

        // Reorder sections
        let (_, reo_plan) = reorder_vxl_sections(&mut doc, &[2, 0, 1]).expect("reorder");
        assert_eq!(doc.section_names(), vec!["BODY_2", "BODY", "BODY_3"]);
        assert_eq!(reo_plan.len(), 3);
        assert!(reorder_vxl_sections(&mut doc, &[0, 0, 1]).is_err());

        // Delete two sections, reject deleting all remaining
        let (_, del_plan) = delete_vxl_sections(&mut doc, &[0, 2]).expect("delete");
        assert_eq!(doc.section_names(), vec!["BODY"]);
        assert_eq!(del_plan.len(), 1);
        assert!(delete_vxl_sections(&mut doc, &[0]).is_err());

        // Round-trip binary serialization after structural edits
        let reparsed = parse_vxl(&write_vxl(&doc).expect("write")).expect("parse");
        assert_eq!(reparsed.section_names(), vec!["BODY"]);
    }
}
