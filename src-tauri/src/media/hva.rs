//! Westwood Hierarchical Voxel Animation (`.hva`) parser, writer, matrix math,
//! section pairing, SLERP interpolation, editing operations, and CSV/JSON import/export.
//!
//! Matrices are stored strictly in **frame-major** order:
//! `matrices[frame * num_sections + section]`, each a row-major `3 x 4` affine transform
//! `[r00, r01, r02, tx, r10, r11, r12, ty, r20, r21, r22, tz]`.

use std::collections::HashMap;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::vxl::VxlDiagnostic;

/// On-disk HVA header size (`16B id + u32 num_frames + u32 num_sections`).
pub const HVA_HEADER_SIZE: usize = 24;
/// Fixed ASCII section name length in both `.hva` and `.vxl` files.
pub const HVA_SECTION_NAME_LEN: usize = 16;
/// Byte size of one row-major `3 x 4` `f32` matrix (`12 * 4`).
pub const HVA_MATRIX_BYTES: usize = 48;
/// Safety cap on section count per HVA file.
pub const MAX_HVA_SECTIONS: usize = 1024;
/// Safety cap on keyframe count per HVA file.
pub const MAX_HVA_FRAMES: usize = 16_384;
/// Safety cap on total `3 x 4` matrices (`1_048_576 * 48 B = 48 MiB`).
pub const MAX_HVA_MATRICES: usize = 1_048_576;

/// Canonical row-major `3 x 4` identity transform.
pub const IDENTITY_MATRIX_3X4: [f32; 12] = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
];

/// Decodes a 16-byte NUL-terminated fixed ASCII name buffer.
pub fn decode_fixed_name_16(raw: &[u8]) -> String {
    let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
    String::from_utf8_lossy(&raw[..end]).into_owned()
}

/// Encodes a string into a 16-byte NUL-padded fixed ASCII buffer (stripping embedded NULs).
pub fn encode_fixed_name_16(name: &str) -> [u8; 16] {
    let mut out = [0u8; 16];
    let mut i = 0usize;
    for b in name.bytes() {
        if b == 0 {
            continue;
        }
        if i >= 16 {
            break;
        }
        out[i] = b;
        i += 1;
    }
    out
}

/// Parsed `.hva` animation document.
#[derive(Debug, Clone)]
pub struct HvaDocument {
    pub header_id: String,
    pub num_frames: u32,
    pub num_sections: u32,
    pub section_names: Vec<String>,
    /// Frame-major transforms: `matrices[frame * num_sections + section]`.
    pub matrices: Vec<[f32; 12]>,
}

impl HvaDocument {
    /// Returns the transform for `(frame, section)`, clamping `frame` to the last keyframe
    /// when a shorter animation is sampled on a longer multi-part timeline.
    #[inline]
    pub fn matrix(&self, frame: usize, section: usize) -> [f32; 12] {
        let nf = self.num_frames as usize;
        let ns = self.num_sections as usize;
        if nf == 0 || ns == 0 || section >= ns {
            return IDENTITY_MATRIX_3X4;
        }
        let clamped_frame = frame.min(nf - 1);
        self.matrices
            .get(clamped_frame * ns + section)
            .copied()
            .unwrap_or(IDENTITY_MATRIX_3X4)
    }

    /// Samples an interpolated transform at fractional keyframe `frame_f` using polar-decomposed
    /// quaternion SLERP + linear scale/translation LERP.
    #[allow(dead_code)]
    pub fn matrix_interp(&self, frame_f: f32, section: usize) -> [f32; 12] {
        let nf = self.num_frames as usize;
        if nf <= 1 || !frame_f.is_finite() || frame_f <= 0.0 {
            return self.matrix(0, section);
        }
        let max_f = (nf - 1) as f32;
        if frame_f >= max_f {
            return self.matrix(nf - 1, section);
        }
        let f0 = frame_f.floor() as usize;
        let f1 = (f0 + 1).min(nf - 1);
        let t = frame_f - (f0 as f32);
        let a = self.matrix(f0, section);
        let b = self.matrix(f1, section);
        interp_matrix_3x4(&a, &b, t)
    }

    /// Approximate heap storage footprint in bytes (for session cache accounting).
    #[allow(dead_code)]
    pub fn storage_bytes(&self) -> usize {
        self.header_id.len()
            + self.section_names.iter().map(|s| s.len() + 24).sum::<usize>()
            + self.matrices.len() * std::mem::size_of::<[f32; 12]>()
    }
}

/// Pairing record linking one VXL section to its matched HVA bone (if any).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HvaSectionPair {
    pub vxl_section_index: usize,
    pub hva_section_index: Option<usize>,
    /// One of `"name"`, `"positional"`, or `"none"`.
    pub match_kind: String,
    pub vxl_name: String,
    pub hva_name: Option<String>,
}

/// Per-section animation statistics extracted from an `.hva` file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HvaSectionSummary {
    pub index: usize,
    pub name: String,
    pub is_animated: bool,
    pub max_translation_delta: f32,
    pub min_translation: [f32; 3],
    pub max_translation: [f32; 3],
}

/// Human-readable polar decomposition of a row-major `3 x 4` affine matrix.
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecomposedMatrix3x4 {
    pub translation: [f32; 3],
    /// Unit quaternion `[x, y, z, w]`.
    pub rotation_quat: [f32; 4],
    /// Intrinsic XYZ Euler angles `[roll_x, pitch_y, yaw_z]` in degrees.
    pub euler_deg: [f32; 3],
    pub scale: [f32; 3],
    pub det: f32,
    pub is_orthonormal: bool,
}

/// Parses a Westwood `.hva` file with strict bounds checking and frame-major matrix ordering.
pub fn parse_hva(bytes: &[u8]) -> AmeResult<HvaDocument> {
    if bytes.len() < HVA_HEADER_SIZE {
        return Err(AmeError::DecodeError(format!(
            "HVA file is too small ({} bytes; minimum header is {HVA_HEADER_SIZE} bytes)",
            bytes.len()
        )));
    }

    let header_id = decode_fixed_name_16(&bytes[0..16]);
    let num_frames = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let num_sections = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

    let nf = num_frames as usize;
    let ns = num_sections as usize;
    if ns > MAX_HVA_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "HVA section count ({num_sections}) exceeds safety limit ({MAX_HVA_SECTIONS})"
        )));
    }
    if nf > MAX_HVA_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "HVA frame count ({num_frames}) exceeds safety limit ({MAX_HVA_FRAMES})"
        )));
    }
    let total_matrices = nf
        .checked_mul(ns)
        .ok_or_else(|| AmeError::DecodeError("HVA matrix count overflow".to_string()))?;
    if total_matrices > MAX_HVA_MATRICES {
        return Err(AmeError::DecodeError(format!(
            "HVA matrix count ({total_matrices}) exceeds safety limit ({MAX_HVA_MATRICES})"
        )));
    }

    let names_bytes = ns
        .checked_mul(HVA_SECTION_NAME_LEN)
        .ok_or_else(|| AmeError::DecodeError("HVA section name table overflow".to_string()))?;
    let mat_bytes = total_matrices
        .checked_mul(HVA_MATRIX_BYTES)
        .ok_or_else(|| AmeError::DecodeError("HVA matrix table overflow".to_string()))?;
    let required = HVA_HEADER_SIZE
        .checked_add(names_bytes)
        .and_then(|v| v.checked_add(mat_bytes))
        .ok_or_else(|| AmeError::DecodeError("HVA total size overflow".to_string()))?;

    if bytes.len() < required {
        return Err(AmeError::DecodeError(format!(
            "HVA file is truncated ({} bytes; expected at least {required} bytes for {num_frames} frames x {num_sections} sections)",
            bytes.len()
        )));
    }

    let mut section_names = Vec::with_capacity(ns);
    let mut cursor = HVA_HEADER_SIZE;
    for _ in 0..ns {
        section_names.push(decode_fixed_name_16(&bytes[cursor..cursor + HVA_SECTION_NAME_LEN]));
        cursor += HVA_SECTION_NAME_LEN;
    }

    let mut matrices = Vec::with_capacity(total_matrices);
    for _ in 0..total_matrices {
        let mut m = [0.0f32; 12];
        for slot in &mut m {
            *slot = f32::from_le_bytes([
                bytes[cursor],
                bytes[cursor + 1],
                bytes[cursor + 2],
                bytes[cursor + 3],
            ]);
            cursor += 4;
        }
        matrices.push(m);
    }

    Ok(HvaDocument {
        header_id,
        num_frames,
        num_sections,
        section_names,
        matrices,
    })
}

/// Serializes an [`HvaDocument`] back to binary frame-major `.hva` bytes.
pub fn write_hva(doc: &HvaDocument) -> AmeResult<Vec<u8>> {
    let nf = doc.num_frames as usize;
    let ns = doc.num_sections as usize;
    if ns > MAX_HVA_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "HVA section count ({ns}) exceeds limit ({MAX_HVA_SECTIONS})"
        )));
    }
    if nf > MAX_HVA_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "HVA frame count ({nf}) exceeds limit ({MAX_HVA_FRAMES})"
        )));
    }
    if doc.section_names.len() != ns {
        return Err(AmeError::DecodeError(format!(
            "HVA section_names length ({}) does not match num_sections ({ns})",
            doc.section_names.len()
        )));
    }
    let total_matrices = nf
        .checked_mul(ns)
        .ok_or_else(|| AmeError::DecodeError("HVA matrix count overflow".to_string()))?;
    if doc.matrices.len() != total_matrices {
        return Err(AmeError::DecodeError(format!(
            "HVA matrices length ({}) does not match frames x sections ({total_matrices})",
            doc.matrices.len()
        )));
    }

    let total_bytes = HVA_HEADER_SIZE + ns * HVA_SECTION_NAME_LEN + total_matrices * HVA_MATRIX_BYTES;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&encode_fixed_name_16(&doc.header_id));
    out.extend_from_slice(&doc.num_frames.to_le_bytes());
    out.extend_from_slice(&doc.num_sections.to_le_bytes());

    for name in &doc.section_names {
        out.extend_from_slice(&encode_fixed_name_16(name));
    }
    for m in &doc.matrices {
        for &v in m {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    Ok(out)
}

/// Pairs VXL sections to HVA bones:
/// - Exact case-insensitive section name match (non-empty names, claiming each HVA bone once).
/// - Positional fallback (`vxl_idx < hva.num_sections`) for unmatched sections when that HVA slot is free.
pub fn pair_hva_to_vxl(vxl_section_names: &[String], hva: &HvaDocument) -> Vec<HvaSectionPair> {
    let ns = hva.section_names.len();
    let mut used_hva = vec![false; ns];
    let mut pairs: Vec<HvaSectionPair> = vxl_section_names
        .iter()
        .enumerate()
        .map(|(vxl_idx, vname)| HvaSectionPair {
            vxl_section_index: vxl_idx,
            hva_section_index: None,
            match_kind: "none".to_string(),
            vxl_name: vname.clone(),
            hva_name: None,
        })
        .collect();

    // Exact case-insensitive name match
    for pair in &mut pairs {
        if pair.vxl_name.is_empty() {
            continue;
        }
        if let Some((hi, hname)) = hva
            .section_names
            .iter()
            .enumerate()
            .find(|(hi, hn)| !used_hva[*hi] && !hn.is_empty() && hn.eq_ignore_ascii_case(&pair.vxl_name))
        {
            used_hva[hi] = true;
            pair.hva_section_index = Some(hi);
            pair.match_kind = "name".to_string();
            pair.hva_name = Some(hname.clone());
        }
    }

    // Positional fallback for remaining unmatched sections
    for pair in &mut pairs {
        if pair.hva_section_index.is_some() {
            continue;
        }
        let idx = pair.vxl_section_index;
        if idx < ns && !used_hva[idx] {
            used_hva[idx] = true;
            pair.hva_section_index = Some(idx);
            pair.match_kind = "positional".to_string();
            pair.hva_name = Some(hva.section_names[idx].clone());
        }
    }

    pairs
}

/// Summarizes whether each HVA section varies across keyframes and its translation range.
pub fn summarize_hva_sections(hva: &HvaDocument) -> Vec<HvaSectionSummary> {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    let mut out = Vec::with_capacity(ns);

    for s in 0..ns {
        let name = hva.section_names.get(s).cloned().unwrap_or_default();
        if nf == 0 {
            out.push(HvaSectionSummary {
                index: s,
                name,
                is_animated: false,
                max_translation_delta: 0.0,
                min_translation: [0.0; 3],
                max_translation: [0.0; 3],
            });
            continue;
        }

        let m0 = hva.matrix(0, s);
        let t0 = [m0[3], m0[7], m0[11]];
        let mut min_t = t0;
        let mut max_t = t0;
        let mut is_animated = false;
        let mut max_delta = 0.0f32;

        for f in 1..nf {
            let mf = hva.matrix(f, s);
            if !is_animated {
                for k in 0..12 {
                    if (mf[k] - m0[k]).abs() > 1e-5 {
                        is_animated = true;
                        break;
                    }
                }
            }
            let tf = [mf[3], mf[7], mf[11]];
            for axis in 0..3 {
                if tf[axis].is_finite() {
                    if !min_t[axis].is_finite() || tf[axis] < min_t[axis] {
                        min_t[axis] = tf[axis];
                    }
                    if !max_t[axis].is_finite() || tf[axis] > max_t[axis] {
                        max_t[axis] = tf[axis];
                    }
                }
            }
            let dx = tf[0] - t0[0];
            let dy = tf[1] - t0[1];
            let dz = tf[2] - t0[2];
            let d = (dx * dx + dy * dy + dz * dz).sqrt();
            if d.is_finite() && d > max_delta {
                max_delta = d;
            }
        }

        out.push(HvaSectionSummary {
            index: s,
            name,
            is_animated,
            max_translation_delta: max_delta,
            min_translation: min_t,
            max_translation: max_t,
        });
    }

    out
}

/// Returns `true` if all 12 entries of `m` are finite floats.
#[inline]
pub fn matrix_all_finite(m: &[f32; 12]) -> bool {
    m.iter().all(|v| v.is_finite())
}

/// Computes the determinant of the upper-left `3 x 3` linear part of a row-major `3 x 4` matrix.
#[inline]
pub fn matrix_det_3x3(m: &[f32; 12]) -> f32 {
    let a = m[0] as f64;
    let b = m[1] as f64;
    let c = m[2] as f64;
    let d = m[4] as f64;
    let e = m[5] as f64;
    let f = m[6] as f64;
    let g = m[8] as f64;
    let h = m[9] as f64;
    let i = m[10] as f64;
    (a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)) as f32
}

/// Returns `true` if the upper-left `3 x 3` block is a proper right-handed orthonormal rotation
/// within a practical tolerance (`1e-2`) suitable for binary `f32` engine transforms.
pub fn matrix_is_orthonormal(m: &[f32; 12]) -> bool {
    if !matrix_all_finite(m) {
        return false;
    }
    let det = matrix_det_3x3(m);
    if (det - 1.0).abs() > 1e-2 {
        return false;
    }
    let cols = [
        [m[0] as f64, m[4] as f64, m[8] as f64],
        [m[1] as f64, m[5] as f64, m[9] as f64],
        [m[2] as f64, m[6] as f64, m[10] as f64],
    ];
    for c in &cols {
        let len_sq = c[0] * c[0] + c[1] * c[1] + c[2] * c[2];
        if (len_sq - 1.0).abs() > 2e-2 {
            return false;
        }
    }
    let d01 = cols[0][0] * cols[1][0] + cols[0][1] * cols[1][1] + cols[0][2] * cols[1][2];
    let d02 = cols[0][0] * cols[2][0] + cols[0][1] * cols[2][1] + cols[0][2] * cols[2][2];
    let d12 = cols[1][0] * cols[2][0] + cols[1][1] * cols[2][1] + cols[1][2] * cols[2][2];
    d01.abs() <= 1e-2 && d02.abs() <= 1e-2 && d12.abs() <= 1e-2
}

#[inline]
fn mat3_from_3x4(m: &[f32; 12]) -> [[f64; 3]; 3] {
    [
        [m[0] as f64, m[1] as f64, m[2] as f64],
        [m[4] as f64, m[5] as f64, m[6] as f64],
        [m[8] as f64, m[9] as f64, m[10] as f64],
    ]
}

#[inline]
fn mat3_det(a: &[[f64; 3]; 3]) -> f64 {
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
}

#[inline]
fn mat3_mul(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut out = [[0.0f64; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c];
        }
    }
    out
}

#[inline]
fn mat3_transpose(a: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    [
        [a[0][0], a[1][0], a[2][0]],
        [a[0][1], a[1][1], a[2][1]],
        [a[0][2], a[1][2], a[2][2]],
    ]
}

fn mat3_inv_transpose(a: &[[f64; 3]; 3]) -> Option<[[f64; 3]; 3]> {
    let det = mat3_det(a);
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;
    // Cofactor matrix divided by det is exactly (A^-1)^T
    Some([
        [
            (a[1][1] * a[2][2] - a[1][2] * a[2][1]) * inv_det,
            (a[1][2] * a[2][0] - a[1][0] * a[2][2]) * inv_det,
            (a[1][0] * a[2][1] - a[1][1] * a[2][0]) * inv_det,
        ],
        [
            (a[0][2] * a[2][1] - a[0][1] * a[2][2]) * inv_det,
            (a[0][0] * a[2][2] - a[0][2] * a[2][0]) * inv_det,
            (a[0][1] * a[2][0] - a[0][0] * a[2][1]) * inv_det,
        ],
        [
            (a[0][1] * a[1][2] - a[0][2] * a[1][1]) * inv_det,
            (a[0][2] * a[1][0] - a[0][0] * a[1][2]) * inv_det,
            (a[0][0] * a[1][1] - a[0][1] * a[1][0]) * inv_det,
        ],
    ])
}

fn mat3_frobenius_norm(a: &[[f64; 3]; 3]) -> f64 {
    let mut s = 0.0;
    for row in a {
        for &v in row {
            s += v * v;
        }
    }
    s.sqrt()
}

fn gram_schmidt_so3(a: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let norm = |v: [f64; 3]| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    let dot = |u: [f64; 3], v: [f64; 3]| u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    let cross = |u: [f64; 3], v: [f64; 3]| {
        [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
        ]
    };

    let mut c0 = [a[0][0], a[1][0], a[2][0]];
    let l0 = norm(c0);
    if !l0.is_finite() || l0 < 1e-12 {
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    }
    c0 = [c0[0] / l0, c0[1] / l0, c0[2] / l0];

    let mut c1 = [a[0][1], a[1][1], a[2][1]];
    let p01 = dot(c0, c1);
    c1 = [c1[0] - p01 * c0[0], c1[1] - p01 * c0[1], c1[2] - p01 * c0[2]];
    let l1 = norm(c1);
    if !l1.is_finite() || l1 < 1e-12 {
        let ref_axis = if c0[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        c1 = cross(c0, ref_axis);
        let lr = norm(c1).max(1e-12);
        c1 = [c1[0] / lr, c1[1] / lr, c1[2] / lr];
    } else {
        c1 = [c1[0] / l1, c1[1] / l1, c1[2] / l1];
    }

    let c2 = cross(c0, c1);
    [
        [c0[0], c1[0], c2[0]],
        [c0[1], c1[1], c2[1]],
        [c0[2], c1[2], c2[2]],
    ]
}

/// Extracts the closest proper rotation `Q in SO(3)` and symmetric factor `S = Q^T * M`
/// using Higham's scaled Newton polar iteration (handles scale, mild shear, and reflections).
fn polar_decompose_3x3(m: [[f64; 3]; 3]) -> ([[f64; 3]; 3], [[f64; 3]; 3]) {
    let raw_det = mat3_det(&m);
    if !raw_det.is_finite() || raw_det.abs() < 1e-12 {
        let q = gram_schmidt_so3(&m);
        let s = mat3_mul(&mat3_transpose(&q), &m);
        return (q, s);
    }

    let mut q = if raw_det < 0.0 {
        [
            [-m[0][0], -m[0][1], -m[0][2]],
            [-m[1][0], -m[1][1], -m[1][2]],
            [-m[2][0], -m[2][1], -m[2][2]],
        ]
    } else {
        m
    };

    for _ in 0..16 {
        let Some(q_it) = mat3_inv_transpose(&q) else {
            q = gram_schmidt_so3(&q);
            break;
        };
        let n_q = mat3_frobenius_norm(&q);
        let n_qit = mat3_frobenius_norm(&q_it);
        let gamma = if n_q > 1e-12 && n_qit > 1e-12 {
            (n_qit / n_q).sqrt()
        } else {
            1.0
        };
        let inv_gamma = 1.0 / gamma;

        let mut next = [[0.0f64; 3]; 3];
        let mut diff_sq = 0.0;
        for r in 0..3 {
            for c in 0..3 {
                let v = 0.5 * (gamma * q[r][c] + inv_gamma * q_it[r][c]);
                let d = v - q[r][c];
                diff_sq += d * d;
                next[r][c] = v;
            }
        }
        q = next;
        if diff_sq < 1e-22 {
            break;
        }
    }

    if mat3_det(&q) < 0.0 {
        q = gram_schmidt_so3(&q);
    }
    let s = mat3_mul(&mat3_transpose(&q), &m);
    (q, s)
}

fn rot3_to_quat(q: &[[f64; 3]; 3]) -> [f64; 4] {
    let trace = q[0][0] + q[1][1] + q[2][2];
    let (x, y, z, w) = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        (
            (q[2][1] - q[1][2]) / s,
            (q[0][2] - q[2][0]) / s,
            (q[1][0] - q[0][1]) / s,
            0.25 * s,
        )
    } else if q[0][0] > q[1][1] && q[0][0] > q[2][2] {
        let s = (1.0 + q[0][0] - q[1][1] - q[2][2]).sqrt() * 2.0;
        (
            0.25 * s,
            (q[0][1] + q[1][0]) / s,
            (q[0][2] + q[2][0]) / s,
            (q[2][1] - q[1][2]) / s,
        )
    } else if q[1][1] > q[2][2] {
        let s = (1.0 + q[1][1] - q[0][0] - q[2][2]).sqrt() * 2.0;
        (
            (q[0][1] + q[1][0]) / s,
            0.25 * s,
            (q[1][2] + q[2][1]) / s,
            (q[0][2] - q[2][0]) / s,
        )
    } else {
        let s = (1.0 + q[2][2] - q[0][0] - q[1][1]).sqrt() * 2.0;
        (
            (q[0][2] + q[2][0]) / s,
            (q[1][2] + q[2][1]) / s,
            0.25 * s,
            (q[1][0] - q[0][1]) / s,
        )
    };
    let len = (x * x + y * y + z * z + w * w).sqrt();
    if !len.is_finite() || len < 1e-12 {
        [0.0, 0.0, 0.0, 1.0]
    } else {
        [x / len, y / len, z / len, w / len]
    }
}

fn quat_to_rot3(quat: [f64; 4]) -> [[f64; 3]; 3] {
    let [x, y, z, w] = quat;
    let xx = x * x;
    let yy = y * y;
    let zz = z * z;
    let xy = x * y;
    let xz = x * z;
    let yz = y * z;
    let wx = w * x;
    let wy = w * y;
    let wz = w * z;
    [
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy)],
        [2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx)],
        [2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy)],
    ]
}

fn quat_slerp(a: [f64; 4], mut b: [f64; 4], t: f64) -> [f64; 4] {
    let mut dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    if dot < 0.0 {
        b = [-b[0], -b[1], -b[2], -b[3]];
        dot = -dot;
    }
    let dot = dot.clamp(-1.0, 1.0);
    let out = if dot > 0.99995 {
        [
            a[0] + t * (b[0] - a[0]),
            a[1] + t * (b[1] - a[1]),
            a[2] + t * (b[2] - a[2]),
            a[3] + t * (b[3] - a[3]),
        ]
    } else {
        let theta = dot.acos();
        let sin_theta = theta.sin();
        let w0 = ((1.0 - t) * theta).sin() / sin_theta;
        let w1 = (t * theta).sin() / sin_theta;
        [
            w0 * a[0] + w1 * b[0],
            w0 * a[1] + w1 * b[1],
            w0 * a[2] + w1 * b[2],
            w0 * a[3] + w1 * b[3],
        ]
    };
    let len = (out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]).sqrt();
    if !len.is_finite() || len < 1e-12 {
        [0.0, 0.0, 0.0, 1.0]
    } else {
        [out[0] / len, out[1] / len, out[2] / len, out[3] / len]
    }
}

/// Decomposes a row-major `3 x 4` affine matrix into translation, quaternion, Euler degrees
/// (`[roll_x, pitch_y, yaw_z]`, ZYX / intrinsic XYZ convention), diagonal scale, determinant,
/// and orthonormality flag.
#[allow(dead_code)]
pub fn decompose_matrix_3x4(m: &[f32; 12]) -> DecomposedMatrix3x4 {
    let det = matrix_det_3x3(m);
    let is_orthonormal = matrix_is_orthonormal(m);
    let lin = mat3_from_3x4(m);
    let (q, s) = polar_decompose_3x3(lin);
    let quat = rot3_to_quat(&q);

    // Intrinsic XYZ (R = Rz(yaw) * Ry(pitch) * Rx(roll))
    let sp = (-q[2][0]).clamp(-1.0, 1.0);
    let pitch = sp.asin();
    let (roll, yaw) = if sp.abs() < 0.999999 {
        (q[2][1].atan2(q[2][2]), q[1][0].atan2(q[0][0]))
    } else {
        ((-q[1][2]).atan2(q[1][1]), 0.0)
    };
    let rad_to_deg = 180.0 / std::f64::consts::PI;

    DecomposedMatrix3x4 {
        translation: [m[3], m[7], m[11]],
        rotation_quat: [quat[0] as f32, quat[1] as f32, quat[2] as f32, quat[3] as f32],
        euler_deg: [
            (roll * rad_to_deg) as f32,
            (pitch * rad_to_deg) as f32,
            (yaw * rad_to_deg) as f32,
        ],
        scale: [s[0][0] as f32, s[1][1] as f32, s[2][2] as f32],
        det,
        is_orthonormal,
    }
}

/// Smoothly interpolates two row-major `3 x 4` matrices using polar-decomposed quaternion SLERP
/// on rotation, linear interpolation on the symmetric scale/shear factor, and translation LERP.
pub fn interp_matrix_3x4(a: &[f32; 12], b: &[f32; 12], t: f32) -> [f32; 12] {
    if !t.is_finite() || t <= 0.0 {
        return *a;
    }
    if t >= 1.0 {
        return *b;
    }
    let tf = t as f64;
    let (qa, sa) = polar_decompose_3x3(mat3_from_3x4(a));
    let (qb, sb) = polar_decompose_3x3(mat3_from_3x4(b));
    let q_interp = quat_to_rot3(quat_slerp(rot3_to_quat(&qa), rot3_to_quat(&qb), tf));

    let mut s_interp = [[0.0f64; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            s_interp[r][c] = sa[r][c] + tf * (sb[r][c] - sa[r][c]);
        }
    }
    let lin = mat3_mul(&q_interp, &s_interp);
    let tx = (a[3] as f64 + tf * (b[3] as f64 - a[3] as f64)) as f32;
    let ty = (a[7] as f64 + tf * (b[7] as f64 - a[7] as f64)) as f32;
    let tz = (a[11] as f64 + tf * (b[11] as f64 - a[11] as f64)) as f32;

    [
        lin[0][0] as f32,
        lin[0][1] as f32,
        lin[0][2] as f32,
        tx,
        lin[1][0] as f32,
        lin[1][1] as f32,
        lin[1][2] as f32,
        ty,
        lin[2][0] as f32,
        lin[2][1] as f32,
        lin[2][2] as f32,
        tz,
    ]
}

/// Validates an `.hva` animation (and optionally its pairing with VXL section names).
pub fn collect_hva_diagnostics(
    hva: &HvaDocument,
    part_name: Option<&str>,
    vxl_section_names: Option<&[String]>,
) -> Vec<VxlDiagnostic> {
    let mut diags = Vec::new();
    let pn = part_name.map(|s| s.to_string());

    if hva.num_frames == 0 {
        diags.push(VxlDiagnostic::warn(
            "HVA_EMPTY_FRAMES",
            "HVA contains 0 keyframes; identity transforms will be used.",
            pn.clone(),
            None,
        ));
    }
    if hva.num_sections == 0 {
        diags.push(VxlDiagnostic::warn(
            "HVA_EMPTY_SECTIONS",
            "HVA contains 0 sections.",
            pn.clone(),
            None,
        ));
    }

    // Check duplicate non-empty section names
    let mut name_counts: HashMap<String, usize> = HashMap::new();
    for sname in &hva.section_names {
        if !sname.is_empty() {
            *name_counts.entry(sname.to_ascii_lowercase()).or_insert(0) += 1;
        }
    }
    for (lname, count) in name_counts {
        if count > 1 {
            diags.push(VxlDiagnostic::warn(
                "HVA_DUPLICATE_SECTION_NAME",
                format!("HVA section name '{lname}' appears {count} times."),
                pn.clone(),
                Some(lname),
            ));
        }
    }

    // Aggregate per-section matrix health across all keyframes
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    for s in 0..ns {
        let sname = hva.section_names.get(s).cloned();
        let mut non_finite = 0usize;
        let mut non_positive_det = 0usize;
        let mut non_orthonormal = 0usize;

        for f in 0..nf {
            let m = hva.matrix(f, s);
            if !matrix_all_finite(&m) {
                non_finite += 1;
                continue;
            }
            let det = matrix_det_3x3(&m);
            if det <= 0.0 {
                non_positive_det += 1;
            } else if !matrix_is_orthonormal(&m) {
                non_orthonormal += 1;
            }
        }

        if non_finite > 0 {
            diags.push(VxlDiagnostic::error(
                "HVA_NON_FINITE",
                format!("HVA section has {non_finite}/{nf} keyframe(s) with NaN/Inf matrix values."),
                pn.clone(),
                sname.clone(),
            ));
        }
        if non_positive_det > 0 {
            diags.push(VxlDiagnostic::warn(
                "HVA_DET_NONPOSITIVE",
                format!(
                    "HVA section has {non_positive_det}/{nf} keyframe(s) with determinant <= 0 (mirrored or degenerate)."
                ),
                pn.clone(),
                sname.clone(),
            ));
        }
        if non_orthonormal > 0 {
            diags.push(VxlDiagnostic::info(
                "HVA_NON_ORTHONORMAL",
                format!(
                    "HVA section has {non_orthonormal}/{nf} keyframe(s) with non-orthonormal 3x3 rotation (scale or shear present)."
                ),
                pn.clone(),
                sname,
            ));
        }
    }

    if let Some(vnames) = vxl_section_names {
        if vnames.len() != ns {
            diags.push(VxlDiagnostic::warn(
                "HVA_SECTION_COUNT_MISMATCH",
                format!(
                    "Section count mismatch: VXL has {} section(s), HVA has {ns} section(s).",
                    vnames.len()
                ),
                pn.clone(),
                None,
            ));
        }

        let pairs = pair_hva_to_vxl(vnames, hva);
        let mut matched_hva = vec![false; ns];
        for p in &pairs {
            if let Some(hi) = p.hva_section_index {
                matched_hva[hi] = true;
            }
            match p.match_kind.as_str() {
                "positional" => {
                    let hlabel = p.hva_name.as_deref().unwrap_or("");
                    diags.push(VxlDiagnostic::warn(
                        "HVA_POSITIONAL_MATCH",
                        format!(
                            "VXL section '{}' (#{}) matched HVA section '{}' by index fallback (names differ).",
                            p.vxl_name, p.vxl_section_index, hlabel
                        ),
                        pn.clone(),
                        Some(p.vxl_name.clone()),
                    ));
                }
                "none" => {
                    diags.push(VxlDiagnostic::warn(
                        "HVA_UNMATCHED_SECTION",
                        format!(
                            "VXL section '{}' (#{}) has no corresponding HVA bone; using static tailer transform.",
                            p.vxl_name, p.vxl_section_index
                        ),
                        pn.clone(),
                        Some(p.vxl_name.clone()),
                    ));
                }
                _ => {}
            }
        }

        for (hi, used) in matched_hva.iter().enumerate() {
            if !used {
                let hname = hva.section_names.get(hi).cloned().unwrap_or_default();
                diags.push(VxlDiagnostic::info(
                    "HVA_ORPHAN_SECTION",
                    format!("HVA bone '{hname}' (#{hi}) is unused by the paired VXL."),
                    pn.clone(),
                    Some(hname),
                ));
            }
        }
    }

    diags
}

/// Generates a valid 1-frame identity `.hva` matching `vxl_section_names`.
pub fn generate_identity_hva_from_vxl(
    header_id: &str,
    vxl_section_names: &[String],
) -> HvaDocument {
    let ns = vxl_section_names.len();
    let section_names: Vec<String> = vxl_section_names
        .iter()
        .map(|s| decode_fixed_name_16(&encode_fixed_name_16(s)))
        .collect();
    HvaDocument {
        header_id: decode_fixed_name_16(&encode_fixed_name_16(header_id)),
        num_frames: 1,
        num_sections: ns as u32,
        section_names,
        matrices: vec![IDENTITY_MATRIX_3X4; ns],
    }
}

/// Rebuilds `hva` so its section list matches `vxl_section_names` exactly, preserving existing
/// animation tracks for name-matched (and fallback position-matched) sections and inserting
/// identity matrices for newly added sections.
pub fn sync_hva_sections_to_vxl(
    hva: &HvaDocument,
    vxl_section_names: &[String],
) -> (HvaDocument, String) {
    let pairs = pair_hva_to_vxl(vxl_section_names, hva);
    let nf = (hva.num_frames as usize).max(1);
    let ns = vxl_section_names.len();
    let mut matrices = Vec::with_capacity(nf * ns);

    let mut preserved_name = 0usize;
    let mut preserved_pos = 0usize;
    let mut added_identity = 0usize;
    for p in &pairs {
        match p.match_kind.as_str() {
            "name" => preserved_name += 1,
            "positional" => preserved_pos += 1,
            _ => added_identity += 1,
        }
    }
    let dropped = (hva.num_sections as usize).saturating_sub(preserved_name + preserved_pos);

    for f in 0..nf {
        for p in &pairs {
            let m = match p.hva_section_index {
                Some(hi) if hva.num_frames > 0 => hva.matrix(f, hi),
                _ => IDENTITY_MATRIX_3X4,
            };
            matrices.push(m);
        }
    }

    let section_names: Vec<String> = vxl_section_names
        .iter()
        .map(|s| decode_fixed_name_16(&encode_fixed_name_16(s)))
        .collect();

    let synced = HvaDocument {
        header_id: hva.header_id.clone(),
        num_frames: nf as u32,
        num_sections: ns as u32,
        section_names,
        matrices,
    };

    let summary = format!(
        "Synced HVA to {ns} section(s) x {nf} frame(s): {preserved_name} matched by name, {preserved_pos} by index, {added_identity} initialized to identity, {dropped} orphan(s) removed."
    );
    (synced, summary)
}

/// Origin of one output section column when structurally synchronizing an `.hva` with a `.vxl`.
#[derive(Debug, Clone)]
pub enum HvaSectionSource {
    /// Preserve the existing HVA track paired with original VXL section index `old_index`.
    ExistingVxlSection(usize),
    /// Use an incoming HVA frame track (SLERP-resampled to destination frame count), or derive a
    /// static transform from the section tailer (`transform` translation divided by `scale`).
    Imported {
        frames: Option<Vec<[f32; 12]>>,
        fallback_transform: [f32; 12],
        section_scale: f32,
    },
}

/// One output section entry for [`apply_hva_section_sync_plan`].
#[derive(Debug, Clone)]
pub struct HvaSectionSyncPlanEntry {
    pub new_name: String,
    pub source: HvaSectionSource,
}

/// Extracts per-VXL-section animation tracks from `hva` using canonical section pairing.
pub fn extract_vxl_section_hva_tracks(
    vxl_section_names: &[String],
    hva: &HvaDocument,
) -> Vec<Option<Vec<[f32; 12]>>> {
    let pairs = pair_hva_to_vxl(vxl_section_names, hva);
    let nf = hva.num_frames as usize;
    pairs
        .into_iter()
        .map(|p| {
            let hi = p.hva_section_index?;
            if nf == 0 {
                return None;
            }
            let mut track = Vec::with_capacity(nf);
            for f in 0..nf {
                track.push(hva.matrix(f, hi));
            }
            Some(track)
        })
        .collect()
}

fn fallback_hva_matrix_from_vxl_transform(transform: &[f32; 12], section_scale: f32) -> [f32; 12] {
    if !matrix_all_finite(transform) {
        return IDENTITY_MATRIX_3X4;
    }
    let mut m = *transform;
    if section_scale.is_finite() && section_scale.abs() > 1e-6 {
        m[3] /= section_scale;
        m[7] /= section_scale;
        m[11] /= section_scale;
    } else {
        m[3] = 0.0;
        m[7] = 0.0;
        m[11] = 0.0;
    }
    if matrix_all_finite(&m) {
        m
    } else {
        IDENTITY_MATRIX_3X4
    }
}

fn resample_single_track(src: &[[f32; 12]], dst_frames: usize) -> Vec<[f32; 12]> {
    if dst_frames == 0 {
        return Vec::new();
    }
    let src_len = src.len();
    if src_len == 0 {
        return vec![IDENTITY_MATRIX_3X4; dst_frames];
    }
    if src_len == dst_frames {
        return src.to_vec();
    }
    if src_len == 1 || dst_frames == 1 {
        return vec![src[0]; dst_frames];
    }
    let mut out = Vec::with_capacity(dst_frames);
    for i in 0..dst_frames {
        let u = (i as f64) * ((src_len - 1) as f64) / ((dst_frames - 1) as f64);
        let f0 = (u.floor() as usize).min(src_len - 1);
        let f1 = (f0 + 1).min(src_len - 1);
        let frac = (u - f0 as f64) as f32;
        out.push(if f0 == f1 {
            src[f0]
        } else {
            interp_matrix_3x4(&src[f0], &src[f1], frac)
        });
    }
    out
}

/// Rebuilds `hva` so its sections and per-frame matrices follow `plan` exactly while preserving
/// existing bone animation tracks and SLERP-fitting imported tracks to the destination frame count.
pub fn apply_hva_section_sync_plan(
    hva: &HvaDocument,
    old_vxl_names: &[String],
    plan: &[HvaSectionSyncPlanEntry],
) -> AmeResult<HvaDocument> {
    let new_ns = plan.len();
    if new_ns == 0 || new_ns > MAX_HVA_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "Synced HVA section count ({new_ns}) must be between 1 and {MAX_HVA_SECTIONS}"
        )));
    }
    let nf = (hva.num_frames as usize).max(1);
    let total = nf
        .checked_mul(new_ns)
        .filter(|&n| n <= MAX_HVA_MATRICES)
        .ok_or_else(|| {
            AmeError::DecodeError("Synced HVA dimensions exceed maximum matrix safety limit".to_string())
        })?;

    let pairs = pair_hva_to_vxl(old_vxl_names, hva);
    let mut columns: Vec<Vec<[f32; 12]>> = Vec::with_capacity(new_ns);
    let mut section_names = Vec::with_capacity(new_ns);

    for entry in plan {
        section_names.push(decode_fixed_name_16(&encode_fixed_name_16(&entry.new_name)));
        let col = match &entry.source {
            HvaSectionSource::ExistingVxlSection(old_idx) => {
                match pairs.get(*old_idx).and_then(|p| p.hva_section_index) {
                    Some(hi) if hva.num_frames > 0 => {
                        (0..nf).map(|f| hva.matrix(f, hi)).collect()
                    }
                    _ => vec![IDENTITY_MATRIX_3X4; nf],
                }
            }
            HvaSectionSource::Imported {
                frames,
                fallback_transform,
                section_scale,
            } => match frames.as_deref() {
                Some(track) if !track.is_empty() => resample_single_track(track, nf),
                _ => vec![
                    fallback_hva_matrix_from_vxl_transform(fallback_transform, *section_scale);
                    nf
                ],
            },
        };
        columns.push(col);
    }

    let mut matrices = Vec::with_capacity(total);
    for f in 0..nf {
        for col in &columns {
            matrices.push(col[f]);
        }
    }

    Ok(HvaDocument {
        header_id: hva.header_id.clone(),
        num_frames: nf as u32,
        num_sections: new_ns as u32,
        section_names,
        matrices,
    })
}

/// Scales and offsets the translation column `(tx, ty, tz)` of every keyframe for either one
/// section (`Some(idx)`) or all sections (`None`).
pub fn transform_hva_translations(
    hva: &mut HvaDocument,
    scale: [f32; 3],
    offset: [f32; 3],
    section_index: Option<usize>,
) -> AmeResult<String> {
    if !scale.iter().all(|v| v.is_finite()) || !offset.iter().all(|v| v.is_finite()) {
        return Err(AmeError::DecodeError(
            "Translation scale and offset values must be finite numbers".to_string(),
        ));
    }
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if let Some(si) = section_index {
        if si >= ns {
            return Err(AmeError::InvalidPath(format!(
                "Section index {si} out of range (HVA has {ns} section(s))"
            )));
        }
    }

    let mut touched = 0usize;
    for f in 0..nf {
        for s in 0..ns {
            if section_index.map_or(false, |target| target != s) {
                continue;
            }
            let m = &mut hva.matrices[f * ns + s];
            m[3] = m[3] * scale[0] + offset[0];
            m[7] = m[7] * scale[1] + offset[1];
            m[11] = m[11] * scale[2] + offset[2];
            touched += 1;
        }
    }

    let scope = match section_index {
        Some(si) => format!("section #{si} ('{}')", hva.section_names[si]),
        None => format!("all {ns} section(s)"),
    };
    Ok(format!(
        "Updated translation on {touched} matrix entries ({scope})."
    ))
}

/// Trims keyframes to the **0-based inclusive** range `start..=end`.
pub fn trim_hva_frames(hva: &mut HvaDocument, start: usize, end: usize) -> AmeResult<String> {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if nf == 0 {
        return Err(AmeError::DecodeError("HVA has no frames to trim".to_string()));
    }
    if start > end || end >= nf {
        return Err(AmeError::DecodeError(format!(
            "Invalid trim range {start}..={end} for HVA with {nf} frame(s)"
        )));
    }
    let new_nf = end - start + 1;
    let slice_start = start * ns;
    let slice_end = (end + 1) * ns;
    hva.matrices = hva.matrices[slice_start..slice_end].to_vec();
    hva.num_frames = new_nf as u32;
    Ok(format!(
        "Trimmed HVA from {nf} to {new_nf} frame(s) (range {start}..={end})."
    ))
}

/// Reverses the keyframe order in place while keeping each frame's section order intact.
pub fn reverse_hva_frames(hva: &mut HvaDocument) -> String {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if nf > 1 && ns > 0 {
        for f in 0..(nf / 2) {
            let opp = nf - 1 - f;
            for s in 0..ns {
                hva.matrices.swap(f * ns + s, opp * ns + s);
            }
        }
    }
    format!("Reversed {nf} frame(s) in HVA.")
}

/// Duplicates keyframe `index`, inserting the copy immediately after `index`.
pub fn duplicate_hva_frame(hva: &mut HvaDocument, index: usize) -> AmeResult<String> {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if index >= nf {
        return Err(AmeError::DecodeError(format!(
            "Frame index {index} out of range (HVA has {nf} frame(s))"
        )));
    }
    if nf + 1 > MAX_HVA_FRAMES || (nf + 1).saturating_mul(ns) > MAX_HVA_MATRICES {
        return Err(AmeError::DecodeError(
            "Duplicating frame would exceed HVA safety limit".to_string(),
        ));
    }
    let src_start = index * ns;
    let copy: Vec<[f32; 12]> = hva.matrices[src_start..src_start + ns].to_vec();
    let insert_at = (index + 1) * ns;
    hva.matrices.splice(insert_at..insert_at, copy);
    hva.num_frames = (nf + 1) as u32;
    Ok(format!(
        "Duplicated frame #{index} (now {} frame(s)).",
        hva.num_frames
    ))
}

/// Deletes keyframe `index` (requires at least 2 frames so the HVA remains valid).
pub fn delete_hva_frame(hva: &mut HvaDocument, index: usize) -> AmeResult<String> {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if nf <= 1 {
        return Err(AmeError::DecodeError(
            "Cannot delete the only remaining frame in an HVA".to_string(),
        ));
    }
    if index >= nf {
        return Err(AmeError::DecodeError(format!(
            "Frame index {index} out of range (HVA has {nf} frame(s))"
        )));
    }
    let rm_start = index * ns;
    hva.matrices.drain(rm_start..rm_start + ns);
    hva.num_frames = (nf - 1) as u32;
    Ok(format!(
        "Deleted frame #{index} (now {} frame(s)).",
        hva.num_frames
    ))
}

/// Resamples `hva` to `target_frames` keyframes by baking polar-decomposed quaternion SLERP
/// + linear scale/translation interpolation across the full timeline `[0 .. num_frames - 1]`.
pub fn resample_hva_slerp(hva: &HvaDocument, target_frames: usize) -> AmeResult<HvaDocument> {
    let src_nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    if src_nf == 0 {
        return Err(AmeError::DecodeError(
            "Cannot resample an HVA with 0 frames".to_string(),
        ));
    }
    if target_frames == 0 || target_frames > MAX_HVA_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "Target frame count ({target_frames}) must be between 1 and {MAX_HVA_FRAMES}"
        )));
    }
    if target_frames.saturating_mul(ns) > MAX_HVA_MATRICES {
        return Err(AmeError::DecodeError(
            "Resampled HVA exceeds maximum matrix safety limit".to_string(),
        ));
    }

    let mut out_matrices = Vec::with_capacity(target_frames * ns);
    for i in 0..target_frames {
        let u = if target_frames == 1 || src_nf == 1 {
            0.0f64
        } else {
            (i as f64) * ((src_nf - 1) as f64) / ((target_frames - 1) as f64)
        };
        let f0 = (u.floor() as usize).min(src_nf - 1);
        let f1 = (f0 + 1).min(src_nf - 1);
        let frac = (u - f0 as f64) as f32;
        for s in 0..ns {
            let a = hva.matrix(f0, s);
            let b = hva.matrix(f1, s);
            out_matrices.push(if f0 == f1 { a } else { interp_matrix_3x4(&a, &b, frac) });
        }
    }

    Ok(HvaDocument {
        header_id: hva.header_id.clone(),
        num_frames: target_frames as u32,
        num_sections: hva.num_sections,
        section_names: hva.section_names.clone(),
        matrices: out_matrices,
    })
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('"');
        for ch in s.chars() {
            if ch == '"' {
                out.push('"');
            }
            out.push(ch);
        }
        out.push('"');
        out
    } else {
        s.to_string()
    }
}

/// Exports all HVA keyframe matrices to UTF-8 CSV (RFC-4180 compliant).
pub fn export_hva_csv(hva: &HvaDocument) -> String {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    let mut out = String::with_capacity(128 + nf * ns * 110);
    out.push_str("frame,section_index,section_name,m00,m01,m02,tx,m10,m11,m12,ty,m20,m21,m22,tz\n");
    for f in 0..nf {
        for s in 0..ns {
            let m = hva.matrix(f, s);
            let name = csv_escape(hva.section_names.get(s).map(|v| v.as_str()).unwrap_or(""));
            let _ = writeln!(
                out,
                "{f},{s},{name},{},{},{},{},{},{},{},{},{},{},{},{}",
                m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]
            );
        }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HvaJsonFrameSection<'a> {
    section_index: usize,
    section_name: &'a str,
    matrix: [f32; 12],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HvaJsonExport<'a> {
    header_id: &'a str,
    num_frames: u32,
    num_sections: u32,
    section_names: &'a [String],
    frames: Vec<Vec<HvaJsonFrameSection<'a>>>,
}

/// Exports an `.hva` document as pretty-printed JSON.
pub fn export_hva_json(hva: &HvaDocument) -> AmeResult<String> {
    let nf = hva.num_frames as usize;
    let ns = hva.num_sections as usize;
    let mut frames = Vec::with_capacity(nf);
    for f in 0..nf {
        let mut row = Vec::with_capacity(ns);
        for s in 0..ns {
            let sname = hva.section_names.get(s).map(|v| v.as_str()).unwrap_or("");
            row.push(HvaJsonFrameSection {
                section_index: s,
                section_name: sname,
                matrix: hva.matrix(f, s),
            });
        }
        frames.push(row);
    }
    let payload = HvaJsonExport {
        header_id: &hva.header_id,
        num_frames: hva.num_frames,
        num_sections: hva.num_sections,
        section_names: &hva.section_names,
        frames,
    };
    serde_json::to_string_pretty(&payload)
        .map_err(|e| AmeError::DecodeError(format!("Failed to serialize HVA JSON: {e}")))
}

fn split_csv_line(line: &str, delim: char) -> Vec<String> {
    let mut fields = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    cur.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                cur.push(ch);
            }
        } else if ch == '"' && cur.is_empty() {
            in_quotes = true;
        } else if ch == delim {
            fields.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    fields.push(cur);
    fields
}

fn detect_csv_delimiter(line: &str) -> char {
    let commas = line.matches(',').count();
    let tabs = line.matches('\t').count();
    let semis = line.matches(';').count();
    if tabs >= commas && tabs >= semis && tabs > 0 {
        '\t'
    } else if semis > commas && semis > 0 {
        ';'
    } else {
        ','
    }
}

/// Imports HVA matrices from CSV/TSV text produced by [`export_hva_csv`] (supports `,`, `;`, `\t`,
/// optional UTF-8 BOM, quoted section names, and sparse missing slots filled with identity).
pub fn import_hva_csv(csv_text: &str, base_header_id: &str) -> AmeResult<HvaDocument> {
    let stripped = csv_text.strip_prefix('\u{FEFF}').unwrap_or(csv_text);
    let mut delim: Option<char> = None;
    let mut rows: Vec<(usize, usize, String, [f32; 12])> = Vec::new();
    let mut max_frame = 0usize;
    let mut max_sec = 0usize;

    for (line_idx, raw_line) in stripped.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let d = *delim.get_or_insert_with(|| detect_csv_delimiter(line));
        let cols = split_csv_line(line, d);
        // Skip header row automatically when first column is non-numeric
        if rows.is_empty() && cols.first().map_or(false, |c| c.trim().parse::<usize>().is_err()) {
            continue;
        }
        if cols.len() < 15 {
            return Err(AmeError::DecodeError(format!(
                "CSV line {} has {} column(s); expected 15 (frame,section_index,section_name,12 matrix floats)",
                line_idx + 1,
                cols.len()
            )));
        }
        let frame: usize = cols[0].trim().parse().map_err(|_| {
            AmeError::DecodeError(format!(
                "CSV line {}: invalid frame index '{}'",
                line_idx + 1,
                cols[0].trim()
            ))
        })?;
        let sec: usize = cols[1].trim().parse().map_err(|_| {
            AmeError::DecodeError(format!(
                "CSV line {}: invalid section_index '{}'",
                line_idx + 1,
                cols[1].trim()
            ))
        })?;
        if frame >= MAX_HVA_FRAMES {
            return Err(AmeError::DecodeError(format!(
                "CSV line {}: frame index {frame} exceeds limit ({MAX_HVA_FRAMES})",
                line_idx + 1
            )));
        }
        if sec >= MAX_HVA_SECTIONS {
            return Err(AmeError::DecodeError(format!(
                "CSV line {}: section index {sec} exceeds limit ({MAX_HVA_SECTIONS})",
                line_idx + 1
            )));
        }
        let sname = decode_fixed_name_16(&encode_fixed_name_16(cols[2].trim()));
        let mut m = [0.0f32; 12];
        for k in 0..12 {
            let val: f32 = cols[3 + k].trim().parse().map_err(|_| {
                AmeError::DecodeError(format!(
                    "CSV line {}: invalid matrix float '{}' at column {}",
                    line_idx + 1,
                    cols[3 + k].trim(),
                    4 + k
                ))
            })?;
            if !val.is_finite() {
                return Err(AmeError::DecodeError(format!(
                    "CSV line {}: non-finite float at column {}",
                    line_idx + 1,
                    4 + k
                )));
            }
            m[k] = val;
        }
        max_frame = max_frame.max(frame);
        max_sec = max_sec.max(sec);
        rows.push((frame, sec, sname, m));
    }

    if rows.is_empty() {
        return Err(AmeError::DecodeError(
            "CSV file contains no HVA matrix rows".to_string(),
        ));
    }

    let nf = max_frame + 1;
    let ns = max_sec + 1;
    let total = nf
        .checked_mul(ns)
        .filter(|&n| n <= MAX_HVA_MATRICES)
        .ok_or_else(|| {
            AmeError::DecodeError("Imported HVA dimensions exceed safety matrix limit".to_string())
        })?;

    let mut section_names = vec![String::new(); ns];
    let mut matrices = vec![IDENTITY_MATRIX_3X4; total];
    for (f, s, sname, m) in rows {
        if section_names[s].is_empty() && !sname.is_empty() {
            section_names[s] = sname;
        }
        matrices[f * ns + s] = m;
    }
    for (s, name) in section_names.iter_mut().enumerate() {
        if name.is_empty() {
            *name = format!("SEC{s}");
        }
    }

    Ok(HvaDocument {
        header_id: decode_fixed_name_16(&encode_fixed_name_16(base_header_id)),
        num_frames: nf as u32,
        num_sections: ns as u32,
        section_names,
        matrices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rot_z_matrix(angle_rad: f32, tx: f32, ty: f32, tz: f32) -> [f32; 12] {
        let c = angle_rad.cos();
        let s = angle_rad.sin();
        [c, -s, 0.0, tx, s, c, 0.0, ty, 0.0, 0.0, 1.0, tz]
    }

    #[test]
    fn frame_major_parse_and_write_roundtrip() {
        let m_f0_s0 = rot_z_matrix(0.0, 1.0, 2.0, 3.0);
        let m_f0_s1 = rot_z_matrix(0.5, 4.0, 5.0, 6.0);
        let m_f1_s0 = rot_z_matrix(1.0, 7.0, 8.0, 9.0);
        let m_f1_s1 = rot_z_matrix(1.5, 10.0, 11.0, 12.0);
        let doc = HvaDocument {
            header_id: "tank.hva".to_string(),
            num_frames: 2,
            num_sections: 2,
            section_names: vec!["BODY".to_string(), "TURRET".to_string()],
            matrices: vec![m_f0_s0, m_f0_s1, m_f1_s0, m_f1_s1],
        };

        let raw = write_hva(&doc).expect("write hva");
        assert_eq!(raw.len(), 24 + 2 * 16 + 4 * 48);
        let parsed = parse_hva(&raw).expect("parse hva");
        assert_eq!(parsed.header_id, "tank.hva");
        assert_eq!(parsed.num_frames, 2);
        assert_eq!(parsed.num_sections, 2);
        assert_eq!(parsed.matrix(0, 1), m_f0_s1);
        assert_eq!(parsed.matrix(1, 0), m_f1_s0);
        assert_eq!(parsed.matrix(99, 1), m_f1_s1); // clamps to last frame
    }

    #[test]
    fn pair_hva_prefers_case_insensitive_name_then_positional() {
        let hva = HvaDocument {
            header_id: "unit.hva".to_string(),
            num_frames: 1,
            num_sections: 3,
            section_names: vec!["wheel_l".to_string(), "RENAMED".to_string(), "body".to_string()],
            matrices: vec![IDENTITY_MATRIX_3X4; 3],
        };
        let vxl_names = vec![
            "BODY".to_string(),
            "CHASSIS".to_string(),
            "WHEEL_L".to_string(),
            "EXTRA".to_string(),
        ];
        let pairs = pair_hva_to_vxl(&vxl_names, &hva);
        assert_eq!(pairs[0].match_kind, "name");
        assert_eq!(pairs[0].hva_section_index, Some(2));
        assert_eq!(pairs[1].match_kind, "positional");
        assert_eq!(pairs[1].hva_section_index, Some(1));
        assert_eq!(pairs[2].match_kind, "name");
        assert_eq!(pairs[2].hva_section_index, Some(0));
        assert_eq!(pairs[3].match_kind, "none");
        assert_eq!(pairs[3].hva_section_index, None);
    }

    #[test]
    fn slerp_interpolation_and_decomposition_are_accurate() {
        let a = rot_z_matrix(0.0, 0.0, 10.0, -2.0);
        let b = rot_z_matrix(std::f32::consts::FRAC_PI_2, 20.0, 30.0, 6.0);
        let mid = interp_matrix_3x4(&a, &b, 0.5);
        let expected = rot_z_matrix(std::f32::consts::FRAC_PI_4, 10.0, 20.0, 2.0);
        for k in 0..12 {
            assert!(
                (mid[k] - expected[k]).abs() < 1e-4,
                "mid[{k}] = {}, expected {}",
                mid[k],
                expected[k]
            );
        }
        let dec = decompose_matrix_3x4(&mid);
        assert!(dec.is_orthonormal);
        assert!((dec.det - 1.0).abs() < 1e-4);
        assert!((dec.euler_deg[2] - 45.0).abs() < 0.05);
        assert!((dec.translation[0] - 10.0).abs() < 1e-4);
    }

    #[test]
    fn editing_ops_and_csv_roundtrip() {
        let mut doc = HvaDocument {
            header_id: "anim.hva".to_string(),
            num_frames: 2,
            num_sections: 1,
            section_names: vec!["BASE".to_string()],
            matrices: vec![
                rot_z_matrix(0.0, 0.0, 0.0, 0.0),
                rot_z_matrix(std::f32::consts::FRAC_PI_2, 10.0, 0.0, 0.0),
            ],
        };

        let resampled = resample_hva_slerp(&doc, 5).expect("resample");
        assert_eq!(resampled.num_frames, 5);
        assert!((resampled.matrix(2, 0)[3] - 5.0).abs() < 1e-4);

        transform_hva_translations(&mut doc, [2.0, 1.0, 1.0], [1.0, 2.0, 3.0], Some(0)).unwrap();
        assert!((doc.matrix(1, 0)[3] - 21.0).abs() < 1e-4);

        duplicate_hva_frame(&mut doc, 0).unwrap();
        assert_eq!(doc.num_frames, 3);
        reverse_hva_frames(&mut doc);
        assert!((doc.matrix(0, 0)[3] - 21.0).abs() < 1e-4);
        trim_hva_frames(&mut doc, 0, 1).unwrap();
        assert_eq!(doc.num_frames, 2);
        delete_hva_frame(&mut doc, 1).unwrap();
        assert_eq!(doc.num_frames, 1);
        assert!(delete_hva_frame(&mut doc, 0).is_err());

        let (synced, _) = sync_hva_sections_to_vxl(
            &resampled,
            &["BASE".to_string(), "NEW_BONE".to_string()],
        );
        assert_eq!(synced.num_sections, 2);
        assert_eq!(synced.num_frames, 5);
        assert_eq!(synced.matrix(2, 1), IDENTITY_MATRIX_3X4);

        let csv = export_hva_csv(&synced);
        let reimported = import_hva_csv(&csv, "anim.hva").expect("import csv");
        assert_eq!(reimported.num_frames, 5);
        assert_eq!(reimported.num_sections, 2);
        assert_eq!(reimported.section_names, vec!["BASE", "NEW_BONE"]);
        assert!((reimported.matrix(2, 0)[3] - 5.0).abs() < 1e-4);

        let json = export_hva_json(&synced).expect("export json");
        assert!(json.contains("\"numFrames\": 5"));
    }

    #[test]
    fn apply_section_sync_plan_preserves_duplicates_reorders_and_resamples_imports() {
        let f0_a = rot_z_matrix(0.0, 1.0, 0.0, 0.0);
        let f0_b = rot_z_matrix(0.0, 10.0, 0.0, 0.0);
        let f1_a = rot_z_matrix(0.0, 5.0, 0.0, 0.0);
        let f1_b = rot_z_matrix(0.0, 20.0, 0.0, 0.0);
        let f2_a = rot_z_matrix(0.0, 9.0, 0.0, 0.0);
        let f2_b = rot_z_matrix(0.0, 30.0, 0.0, 0.0);
        let hva = HvaDocument {
            header_id: "unit.hva".to_string(),
            num_frames: 3,
            num_sections: 2,
            section_names: vec!["BODY".to_string(), "TURRET".to_string()],
            matrices: vec![f0_a, f0_b, f1_a, f1_b, f2_a, f2_b],
        };
        let old_names = vec!["BODY".to_string(), "TURRET".to_string()];

        let imp_track = vec![
            rot_z_matrix(0.0, 0.0, 4.0, 0.0),
            rot_z_matrix(0.0, 0.0, 8.0, 0.0),
        ];
        let mut static_xf = IDENTITY_MATRIX_3X4;
        static_xf[3] = 2.0;
        let plan = vec![
            HvaSectionSyncPlanEntry {
                new_name: "TURRET".to_string(),
                source: HvaSectionSource::ExistingVxlSection(1),
            },
            HvaSectionSyncPlanEntry {
                new_name: "TURRET_2".to_string(),
                source: HvaSectionSource::ExistingVxlSection(1),
            },
            HvaSectionSyncPlanEntry {
                new_name: "WHEEL".to_string(),
                source: HvaSectionSource::Imported {
                    frames: Some(imp_track),
                    fallback_transform: IDENTITY_MATRIX_3X4,
                    section_scale: 0.083333336,
                },
            },
            HvaSectionSyncPlanEntry {
                new_name: "STATIC".to_string(),
                source: HvaSectionSource::Imported {
                    frames: None,
                    fallback_transform: static_xf,
                    section_scale: 0.5,
                },
            },
        ];

        let synced = apply_hva_section_sync_plan(&hva, &old_names, &plan).expect("sync plan");
        assert_eq!(synced.num_frames, 3);
        assert_eq!(synced.num_sections, 4);
        assert_eq!(synced.section_names, vec!["TURRET", "TURRET_2", "WHEEL", "STATIC"]);
        // Reordered & duplicated TURRET keeps exact original frames
        assert_eq!(synced.matrix(1, 0), f1_b);
        assert_eq!(synced.matrix(2, 1), f2_b);
        // 2-frame imported track SLERP-resampled onto 3 destination frames: mid-frame y == 6.0
        assert!((synced.matrix(1, 2)[7] - 6.0).abs() < 1e-4);
        // Static fallback divides translation by section_scale (2.0 / 0.5 == 4.0)
        assert!((synced.matrix(0, 3)[3] - 4.0).abs() < 1e-4);

        let tracks = extract_vxl_section_hva_tracks(&synced.section_names, &synced);
        assert_eq!(tracks.len(), 4);
        assert_eq!(tracks[0].as_ref().unwrap().len(), 3);
    }
}
