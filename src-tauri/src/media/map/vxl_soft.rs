//! Pure-Rust orthographic software voxel rasterizer (`VXL` + `HVA` + `VPL`)
//! and 16-shade HSV house remap palette generator for HD isometric map rendering.

use std::f32::consts::TAU;

use crate::media::hva::{pair_hva_to_vxl, HvaDocument};
use crate::media::vpl::VplDocument;
use crate::media::vxl::{VxlDocument, VxlSection};
use crate::media::vxl_normals::lookup_normal;

/// Working scratch buffer edge length (`320x320` comfortably holds even giant voxel hulls).
const SCRATCH_DIM: usize = 320;
const SHADOW_SHIFT_X: f32 = 3.0;
const FALLBACK_AMBIENT: f32 = 0.80;
const FALLBACK_DIFFUSE: f32 = 1.15;

/// Row-vector `4x4` single-precision matrix (`v * M` convention).
#[derive(Debug, Clone, Copy)]
struct Mat4([[f32; 4]; 4]);

impl Mat4 {
    const IDENTITY: Self = Self([
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]);

    #[inline]
    fn mul(self, rhs: Self) -> Self {
        let a = self.0;
        let b = rhs.0;
        let mut out = [[0.0f32; 4]; 4];
        for r in 0..4 {
            for c in 0..4 {
                out[r][c] = a[r][0] * b[0][c]
                    + a[r][1] * b[1][c]
                    + a[r][2] * b[2][c]
                    + a[r][3] * b[3][c];
            }
        }
        Self(out)
    }

    #[inline]
    fn translate(tx: f32, ty: f32, tz: f32) -> Self {
        Self([
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [tx, ty, tz, 1.0],
        ])
    }

    #[inline]
    fn rot_x(rad: f32) -> Self {
        let (s, c) = rad.sin_cos();
        Self([
            [1.0, 0.0, 0.0, 0.0],
            [0.0, c, s, 0.0],
            [0.0, -s, c, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
    }

    #[inline]
    fn rot_y(rad: f32) -> Self {
        let (s, c) = rad.sin_cos();
        Self([
            [c, 0.0, -s, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [s, 0.0, c, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
    }

    #[inline]
    fn rot_z(rad: f32) -> Self {
        let (s, c) = rad.sin_cos();
        Self([
            [c, s, 0.0, 0.0],
            [-s, c, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
    }

    #[inline]
    fn ortho_gl(width: f32, height: f32, z_near: f32, z_far: f32) -> Self {
        let mut m = Self::IDENTITY.0;
        m[0][0] = 2.0 / width;
        m[1][1] = 2.0 / height;
        m[2][2] = -2.0 / (z_far - z_near);
        m[3][2] = -(z_far + z_near) / (z_far - z_near);
        Self(m)
    }

    #[inline]
    fn look_at_rh(eye: [f32; 3], target: [f32; 3], up: [f32; 3]) -> Self {
        let z = normalize3([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
        let x = normalize3(cross3(up, z));
        let y = cross3(z, x);
        Self([
            [x[0], y[0], z[0], 0.0],
            [x[1], y[1], z[1], 0.0],
            [x[2], y[2], z[2], 0.0],
            [-dot3(x, eye), -dot3(y, eye), -dot3(z, eye), 1.0],
        ])
    }

    /// Converts a row-major `3x4` column-vector HVA/VXL matrix into row-vector `Mat4`,
    /// scaling its translation components by `scale_xyz`.
    #[inline]
    fn from_section_3x4(m: &[f32; 12], scale_xyz: [f32; 3]) -> Self {
        Self([
            [m[0], m[4], m[8], 0.0],
            [m[1], m[5], m[9], 0.0],
            [m[2], m[6], m[10], 0.0],
            [
                m[3] * scale_xyz[0],
                m[7] * scale_xyz[1],
                m[11] * scale_xyz[2],
                1.0,
            ],
        ])
    }

    #[inline]
    fn transform_point(self, p: [f32; 3]) -> [f32; 4] {
        let m = self.0;
        [
            p[0] * m[0][0] + p[1] * m[1][0] + p[2] * m[2][0] + m[3][0],
            p[0] * m[0][1] + p[1] * m[1][1] + p[2] * m[2][1] + m[3][1],
            p[0] * m[0][2] + p[1] * m[1][2] + p[2] * m[2][2] + m[3][2],
            p[0] * m[0][3] + p[1] * m[1][3] + p[2] * m[2][3] + m[3][3],
        ]
    }

    #[inline]
    fn transform_normal(self, v: [f32; 3]) -> [f32; 3] {
        let m = self.0;
        [
            v[0] * m[0][0] + v[1] * m[1][0] + v[2] * m[2][0],
            v[0] * m[0][1] + v[1] * m[1][1] + v[2] * m[2][1],
            v[0] * m[0][2] + v[1] * m[1][2] + v[2] * m[2][2],
        ]
    }
}

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross3(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn normalize3(v: [f32; 3]) -> [f32; 3] {
    let len = dot3(v, v).sqrt();
    if len.is_finite() && len > 1e-6 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        [0.0, 0.0, 1.0]
    }
}

/// Converts engine `[Colors]` HSV `(0..=255)` triplet into RGB8 using truncating 255-based sectors.
#[inline]
pub fn engine_hsv_to_rgb(h: u8, s: u8, v: u8) -> [u8; 3] {
    let hi = h as i32;
    let si = s as i32;
    let vi = v as i32;
    let sector = (hi * 6) / 255;
    let frac = (hi * 6) % 255;
    let p = ((255 - si) * vi) / 255;
    let q = ((255 - (frac * si) / 255) * vi) / 255;
    let t = ((255 - ((255 - frac) * si) / 255) * vi) / 255;
    let (r, g, b) = match sector {
        1 => (q, vi, p),
        2 => (p, vi, t),
        3 => (p, q, vi),
        4 => (t, p, vi),
        5 => (vi, p, q),
        _ => (vi, t, p),
    };
    [
        r.clamp(0, 255) as u8,
        g.clamp(0, 255) as u8,
        b.clamp(0, 255) as u8,
    ]
}

/// Generates the 16-shade house remap band (`16..=31`) inside a 6-bit VGA palette
/// using the game's sine-saturation and cosine-value sweep.
pub fn apply_engine_hsv_remap(orig_rgb6: &[[u8; 3]; 256], hsv: [u8; 3]) -> [[u8; 3]; 256] {
    let mut out = *orig_rgb6;
    let h = hsv[0];
    let s = hsv[1] as f64;
    let v = hsv[2] as f64;
    for i in 0..16usize {
        let val_angle = if i == 0 {
            0.196_349_540_849_362_07
        } else {
            (i as f64) * 0.081_448_698_426_402_04 + 0.349_065_850_398_865_9
        };
        let sat_angle = (i as f64) * 0.046_542_113_386_515_455 + 0.872_664_625_997_164_8;
        let rs = (sat_angle.sin() * s).clamp(0.0, 255.0) as u8;
        let rv = (val_angle.cos() * v).clamp(0.0, 255.0) as u8;
        let rgb = engine_hsv_to_rgb(h, rs, rv);
        out[16 + i] = [
            ((rgb[0] as u16 * 63) / 255) as u8,
            ((rgb[1] as u16 * 63) / 255) as u8,
            ((rgb[2] as u16 * 63) / 255) as u8,
        ];
    }
    out
}

/// Parameters controlling orthographic software voxel rasterization.
#[derive(Debug, Clone, Copy)]
pub struct VxlRenderParams {
    pub direction: u8,
    pub ramp_type: u8,
    pub turret_offset: f32,
    pub is_ra2_family: bool,
    pub render_shadow: bool,
    pub shadow_section: usize,
}

/// Tightly cropped software-rendered voxel sprite with companion ground shadow mask.
#[derive(Debug, Clone)]
pub struct VxlSoftRaster {
    pub width: u32,
    pub height: u32,
    /// Top-left pixel X offset relative to the object's ground anchor center.
    pub anchor_x: i32,
    /// Top-left pixel Y offset relative to the object's ground anchor center.
    pub anchor_y: i32,
    /// Lowest projected model bounding-volume row relative to `0..height` (for standing Z).
    pub volume_bottom_row: i32,
    /// Row-major RGBA8 pixels (`width * height * 4`).
    pub rgba: Vec<u8>,
    /// Row-major ground shadow mask (`width * height`; `1` = shadow pixel).
    pub shadow_mask: Vec<u8>,
}

/// Computes `(tilt_pitch_deg, tilt_yaw_deg)` for isometric terrain ramp indices `0..=20`.
#[inline]
fn ramp_tilt_angles(ramp_type: u8) -> (f32, f32) {
    if ramp_type == 0 || ramp_type >= 17 {
        (0.0, 0.0)
    } else if ramp_type <= 4 {
        (25.0, -90.0 * (ramp_type as f32))
    } else {
        (25.0, 225.0 - 90.0 * (((ramp_type - 1) % 4) as f32))
    }
}

/// Computes `voxels.vpl` shading page indices (`0..section_count`) for all 256 normal slots
/// using the Blinn-Phong `f1 + f2` reflection model.
pub fn precompute_vpl_pages(
    normal_type: u8,
    direction: u8,
    is_ra2_family: bool,
    section_count: usize,
) -> [usize; 256] {
    let max_sec = section_count.saturating_sub(1);
    let mut pages = [16usize.min(max_sec); 256];
    if section_count == 0 {
        return pages;
    }

    let base_light = if is_ra2_family {
        Mat4::rot_z(45.0f32.to_radians()).transform_normal([-1.0, 0.0, 0.0])
    } else {
        [-1.0, 0.0, 0.0]
    };
    let rot_angle = TAU * (direction as f32) / 256.0 - 45.0f32.to_radians();
    let light = normalize3(Mat4::rot_z(rot_angle).transform_normal(base_light));
    let viewer = [0.0f32, 0.0, 1.0];
    let half = normalize3([light[0] + viewer[0], light[1] + viewer[1], light[2] + viewer[2]]);

    for i in 0..253usize {
        let n = lookup_normal(normal_type, i as u8);
        let f1 = dot3(n, light).max(0.0);
        let h_dot = dot3(n, half);
        let denom = 3.0 - 2.0 * h_dot;
        let f2 = if denom.abs() > 1e-6 {
            (h_dot / denom).max(0.0)
        } else {
            0.0
        };
        let raw = ((f1 + f2) * 16.0).clamp(0.0, max_sec as f32);
        pages[i] = raw as usize;
    }
    pages
}

fn project_to_window(p: [f32; 3], mvp: Mat4, dim: f32) -> [f32; 3] {
    let clip = mvp.transform_point(p);
    let inv_w = if clip[3].abs() > 1e-6 {
        1.0 / clip[3]
    } else {
        1.0
    };
    let half = dim * 0.5;
    [clip[0] * inv_w * half, -clip[1] * inv_w * half, clip[2] * inv_w]
}

fn section_frame_matrix(
    sec: &VxlSection,
    hva: Option<&HvaDocument>,
    hva_idx: Option<usize>,
) -> Mat4 {
    let bs = sec.bound_scale();
    let mult = if sec.scale.is_finite() && sec.scale != 0.0 {
        sec.scale
    } else {
        1.0
    };
    let (raw_3x4, use_hva) = match (hva, hva_idx) {
        (Some(h), Some(hi)) if h.num_frames > 0 && hi < h.num_sections as usize => {
            (h.matrix(0, hi), true)
        }
        _ => (sec.transform, false),
    };
    let frame_rot = if use_hva {
        Mat4::from_section_3x4(&raw_3x4, [mult * bs[0], mult * bs[1], mult * bs[2]])
    } else {
        Mat4::from_section_3x4(&raw_3x4, [1.0, 1.0, 1.0])
    };
    let frame_transl = Mat4::translate(sec.min_bounds[0], sec.min_bounds[1], sec.min_bounds[2]);
    frame_transl.mul(frame_rot)
}

/// Software-rasterizes `vxl` (optionally posed by frame 0 of `hva`) under exact orthographic
/// isometric projection (`RotX(-60) * RotZ(-45)`), returning a tightly cropped [`VxlSoftRaster`].
pub fn render_vxl_to_raster(
    vxl: &VxlDocument,
    hva: Option<&HvaDocument>,
    vpl: Option<&VplDocument>,
    palette_rgb8: &[[u8; 3]; 256],
    params: &VxlRenderParams,
) -> Option<VxlSoftRaster> {
    if vxl.sections.is_empty() {
        return None;
    }

    let dim = SCRATCH_DIM;
    let dim_f = dim as f32;
    let half_dim = (dim / 2) as i32;

    let persp = Mat4::ortho_gl(dim_f, dim_f, 1.0, dim_f);
    let look_at = Mat4::look_at_rh([0.0, 0.0, -10.0], [0.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
    let trans = Mat4::translate(0.0, 0.0, 10.0);

    // Classic isometric elevation: 30 degrees above horizontal, rotated -45 degrees in Z.
    let world = Mat4::rot_z((-45.0f32).to_radians())
        .mul(Mat4::rot_y(180.0f32.to_radians()))
        .mul(Mat4::rot_x(60.0f32.to_radians()));

    let (tilt_pitch, tilt_yaw) = ramp_tilt_angles(params.ramp_type);
    let tilt = Mat4::rot_x(tilt_pitch.to_radians()).mul(Mat4::rot_z(tilt_yaw.to_radians()));

    let dir_f = params.direction as f32;
    let object_rot_deg = 90.0 - (dir_f / 256.0) * 360.0 - tilt_yaw;
    let tur_off = if params.turret_offset.is_finite() {
        params.turret_offset
    } else {
        0.0
    };
    let obj_mat = Mat4::translate(0.18 * tur_off, 0.0, 0.0)
        .mul(Mat4::rot_z(object_rot_deg.to_radians()))
        .mul(tilt);

    let view_proj = obj_mat.mul(world).mul(trans).mul(look_at).mul(persp);

    let sec_names = vxl.section_names();
    let pairs = hva.map(|h| pair_hva_to_vxl(&sec_names, h));

    let mut sec_mvps = Vec::with_capacity(vxl.sections.len());
    let mut volume_max_y = f32::NEG_INFINITY;

    for (idx, sec) in vxl.sections.iter().enumerate() {
        let hva_idx = pairs
            .as_ref()
            .and_then(|ps| ps.get(idx))
            .and_then(|p| p.hva_section_index);
        let frame = section_frame_matrix(sec, hva, hva_idx);
        let mvp = frame.mul(view_proj);
        sec_mvps.push(mvp);

        let span = [
            sec.max_bounds[0] - sec.min_bounds[0],
            sec.max_bounds[1] - sec.min_bounds[1],
            sec.max_bounds[2] - sec.min_bounds[2],
        ];
        for c in 0..8usize {
            let corner = [
                if (c & 1) != 0 { span[0] } else { 0.0 },
                if (c & 2) != 0 { span[1] } else { 0.0 },
                if (c & 4) != 0 { span[2] } else { 0.0 },
            ];
            let p = project_to_window(corner, mvp, dim_f);
            if p[0].is_finite() && p[1].is_finite() {
                volume_max_y = volume_max_y.max(p[1]);
            }
        }
    }

    if !volume_max_y.is_finite() {
        return None;
    }

    let pixel_count = dim * dim;
    let mut rgba = vec![0u8; pixel_count * 4];
    let mut depth = vec![f32::INFINITY; pixel_count];
    let mut shadow_mask = vec![0u8; pixel_count];

    let mut used_min_x = dim as i32;
    let mut used_min_y = dim as i32;
    let mut used_max_x = -1i32;
    let mut used_max_y = -1i32;

    let fallback_light = {
        let base = if params.is_ra2_family {
            Mat4::rot_z(45.0f32.to_radians()).transform_normal([-1.0, 0.0, 0.0])
        } else {
            [-1.0, 0.0, 0.0]
        };
        let rot_angle = TAU * dir_f / 256.0 - 45.0f32.to_radians();
        let l = Mat4::rot_z(rot_angle).transform_normal(base);
        normalize3([l[0], l[1], 0.55])
    };

    let valid_vpl = vpl.filter(|v| {
        v.section_count > 0 && v.tables.len() >= (v.section_count as usize) * 256
    });

    for (sec_idx, sec) in vxl.sections.iter().enumerate() {
        if sec.size[0] == 0 || sec.size[1] == 0 || sec.size[2] == 0 || sec.voxels.is_empty() {
            continue;
        }
        let mvp = sec_mvps[sec_idx];
        let bs = sec.bound_scale();
        let vpl_pages = valid_vpl.map(|v| {
            precompute_vpl_pages(
                sec.normal_type,
                params.direction,
                params.is_ra2_family,
                v.section_count as usize,
            )
        });

        let c0 = project_to_window([0.0, 0.0, 0.0], mvp, dim_f);
        let step_x = {
            let p = project_to_window([bs[0], 0.0, 0.0], mvp, dim_f);
            [p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]]
        };
        let step_y = {
            let p = project_to_window([0.0, bs[1], 0.0], mvp, dim_f);
            [p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]]
        };
        let step_z = {
            let p = project_to_window([0.0, 0.0, bs[2]], mvp, dim_f);
            [p[0] - c0[0], p[1] - c0[1], p[2] - c0[2]]
        };

        for vx in &sec.voxels {
            if vx.color == 0 {
                continue;
            }
            let fx = vx.x as f32;
            let fy = vx.y as f32;
            let fz = vx.z as f32;
            let sx = c0[0] + fx * step_x[0] + fy * step_y[0] + fz * step_z[0];
            let sy = c0[1] + fx * step_x[1] + fy * step_y[1] + fz * step_z[1];
            let sz = c0[2] + fx * step_x[2] + fy * step_y[2] + fz * step_z[2];
            if !sx.is_finite() || !sy.is_finite() || !sz.is_finite() {
                continue;
            }
            let px = (sx + half_dim as f32).round() as i32;
            let py = (sy + half_dim as f32).round() as i32;
            if px < 0 || py < 0 || px >= dim as i32 || py >= dim as i32 {
                continue;
            }
            let p_idx = (py as usize) * dim + (px as usize);
            if sz > depth[p_idx] {
                continue;
            }
            depth[p_idx] = sz;

            let rgb = if let (Some(vpl_doc), Some(ref pages)) = (valid_vpl, &vpl_pages) {
                let page = pages[vx.normal as usize];
                let remapped = vpl_doc
                    .tables
                    .get(page * 256 + vx.color as usize)
                    .copied()
                    .unwrap_or(vx.color);
                palette_rgb8[remapped as usize]
            } else {
                let base = palette_rgb8[vx.color as usize];
                let n = lookup_normal(sec.normal_type, vx.normal);
                let mult = (FALLBACK_AMBIENT + FALLBACK_DIFFUSE * dot3(n, fallback_light).max(0.0))
                    .clamp(0.0, 2.0);
                [
                    (base[0] as f32 * mult).clamp(0.0, 255.0) as u8,
                    (base[1] as f32 * mult).clamp(0.0, 255.0) as u8,
                    (base[2] as f32 * mult).clamp(0.0, 255.0) as u8,
                ]
            };

            let off = p_idx * 4;
            rgba[off] = rgb[0];
            rgba[off + 1] = rgb[1];
            rgba[off + 2] = rgb[2];
            rgba[off + 3] = 255;

            used_min_x = used_min_x.min(px);
            used_min_y = used_min_y.min(py);
            used_max_x = used_max_x.max(px);
            used_max_y = used_max_y.max(py);
        }
    }

    if params.render_shadow {
        let shad_idx = params.shadow_section.min(vxl.sections.len() - 1);
        let sec = &vxl.sections[shad_idx];
        if sec.size[0] > 0 && sec.size[1] > 0 && !sec.voxels.is_empty() {
            let mvp = sec_mvps[shad_idx];
            let bs = sec.bound_scale();
            let c0 = project_to_window([0.0, 0.0, 0.0], mvp, dim_f);
            let step_x = {
                let p = project_to_window([bs[0], 0.0, 0.0], mvp, dim_f);
                [p[0] - c0[0], p[1] - c0[1]]
            };
            let step_y = {
                let p = project_to_window([0.0, bs[1], 0.0], mvp, dim_f);
                [p[0] - c0[0], p[1] - c0[1]]
            };
            let sx_w = sec.size[0] as usize;
            let sy_h = sec.size[1] as usize;
            let mut col_seen = vec![false; sx_w * sy_h];
            for vx in &sec.voxels {
                let ci = (vx.y as usize) * sx_w + (vx.x as usize);
                if ci >= col_seen.len() || col_seen[ci] {
                    continue;
                }
                col_seen[ci] = true;
                let fx = vx.x as f32;
                let fy = vx.y as f32;
                let sx = c0[0] + SHADOW_SHIFT_X + fx * step_x[0] + fy * step_y[0];
                let sy = c0[1] + fx * step_x[1] + fy * step_y[1];
                if !sx.is_finite() || !sy.is_finite() {
                    continue;
                }
                let px = (sx + half_dim as f32).round() as i32;
                let py = (sy + half_dim as f32).round() as i32;
                if py < 0 || py >= dim as i32 || px < -1 || px >= dim as i32 {
                    continue;
                }
                for dx in 0..=1i32 {
                    let tx = px.saturating_add(dx);
                    if tx >= 0 && tx < dim as i32 {
                        shadow_mask[(py as usize) * dim + (tx as usize)] = 1;
                        used_min_x = used_min_x.min(tx);
                        used_min_y = used_min_y.min(py);
                        used_max_x = used_max_x.max(tx);
                        used_max_y = used_max_y.max(py);
                    }
                }
            }
        }
    }

    if used_max_x < used_min_x || used_max_y < used_min_y {
        return None;
    }

    let out_w = (used_max_x - used_min_x + 1) as usize;
    let out_h = (used_max_y - used_min_y + 1) as usize;
    let mut out_rgba = vec![0u8; out_w * out_h * 4];
    let mut out_shadow = vec![0u8; out_w * out_h];

    for ry in 0..out_h {
        let sy = (used_min_y as usize) + ry;
        let src_row = sy * dim + (used_min_x as usize);
        let dst_row = ry * out_w;
        out_rgba[dst_row * 4..(dst_row + out_w) * 4]
            .copy_from_slice(&rgba[src_row * 4..(src_row + out_w) * 4]);
        out_shadow[dst_row..dst_row + out_w]
            .copy_from_slice(&shadow_mask[src_row..src_row + out_w]);
    }

    let vol_bottom_scratch = (volume_max_y + half_dim as f32)
        .floor()
        .clamp(0.0, (dim - 1) as f32) as i32;

    Some(VxlSoftRaster {
        width: out_w as u32,
        height: out_h as u32,
        anchor_x: used_min_x - half_dim,
        anchor_y: used_min_y - half_dim,
        volume_bottom_row: vol_bottom_scratch - used_min_y,
        rgba: out_rgba,
        shadow_mask: out_shadow,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::hva::IDENTITY_MATRIX_3X4;
    use crate::media::vxl::VxlVoxel;
    use crate::media::vxl_normals::NORMAL_TYPE_RA2;

    fn make_synthetic_box_vxl() -> VxlDocument {
        let mut voxels = Vec::new();
        for z in 0..6u8 {
            for y in 0..8u8 {
                for x in 0..10u8 {
                    let is_surface = x == 0 || x == 9 || y == 0 || y == 7 || z == 0 || z == 5;
                    if is_surface {
                        voxels.push(VxlVoxel {
                            x,
                            y,
                            z,
                            color: if z == 5 { 20 } else { 42 },
                            normal: if z == 5 { 0 } else { 12 },
                        });
                    }
                }
            }
        }
        let sec = VxlSection {
            name: "BODY".to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [10, 8, 6],
            scale: 1.0,
            transform: IDENTITY_MATRIX_3X4,
            min_bounds: [-5.0, -4.0, 0.0],
            max_bounds: [5.0, 4.0, 6.0],
            normal_type: NORMAL_TYPE_RA2,
            voxels,
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: Some([0, 0, 0]),
            max_occ: Some([9, 7, 5]),
        };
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
    fn engine_hsv_remap_sweeps_band_16_to_31_and_preserves_other_indices() {
        let mut pal6 = [[10u8, 20, 30]; 256];
        pal6[0] = [0, 0, 0];
        pal6[15] = [63, 63, 63];
        pal6[32] = [12, 34, 56];

        // Red house color (H=0, S=255, V=255).
        let remapped = apply_engine_hsv_remap(&pal6, [0, 255, 255]);
        assert_eq!(remapped[0], [0, 0, 0]);
        assert_eq!(remapped[15], [63, 63, 63]);
        assert_eq!(remapped[32], [12, 34, 56]);
        // Brightest shade (16) is vivid red; darkest shade (31) sweeps down to black.
        assert!(remapped[16][0] > 45);
        assert!(remapped[16][0] > remapped[16][1] && remapped[16][0] > remapped[16][2]);
        assert!(remapped[16][0] > remapped[24][0]);
        assert_eq!(remapped[31], [0, 0, 0]);
    }

    #[test]
    fn software_vxl_rasterizer_produces_opaque_pixels_depth_and_shadow() {
        let vxl = make_synthetic_box_vxl();
        let mut pal = [[80u8, 80, 90]; 256];
        pal[20] = [220, 40, 40];
        pal[42] = [140, 150, 160];

        let mut identity_tables = vec![0u8; 32 * 256];
        for s in 0..32usize {
            for i in 0..256usize {
                identity_tables[s * 256 + i] = i as u8;
            }
        }
        let vpl = VplDocument {
            remap_start: 16,
            remap_end: 31,
            section_count: 32,
            reserved: 0,
            is_six_bit: true,
            palette_rgb8: pal,
            tables: identity_tables,
        };

        let params = VxlRenderParams {
            direction: 64,
            ramp_type: 1,
            turret_offset: 0.0,
            is_ra2_family: true,
            render_shadow: true,
            shadow_section: 0,
        };
        let raster_vpl =
            render_vxl_to_raster(&vxl, None, Some(&vpl), &pal, &params).expect("vpl raster");
        assert!(raster_vpl.width > 4 && raster_vpl.height > 4);
        let opaque_count = raster_vpl
            .rgba
            .chunks_exact(4)
            .filter(|px| px[3] == 255)
            .count();
        let shadow_count = raster_vpl.shadow_mask.iter().filter(|&&b| b != 0).count();
        let top_red_count = raster_vpl
            .rgba
            .chunks_exact(4)
            .filter(|px| px[3] == 255 && px[0] == 220 && px[1] == 40)
            .count();
        assert!(opaque_count > 20);
        assert!(shadow_count > 10);
        assert!(top_red_count > 5, "top face should occlude lower voxels");

        // Fallback Lambert lighting without voxels.vpl also renders cleanly.
        let raster_lambert =
            render_vxl_to_raster(&vxl, None, None, &pal, &params).expect("lambert raster");
        assert_eq!(
            (raster_lambert.width, raster_lambert.height),
            (raster_vpl.width, raster_vpl.height)
        );

        // Zero-frame HVA falls back to unscaled sec.transform without applying HVA translation scale.
        let mut shifted_vxl = make_synthetic_box_vxl();
        shifted_vxl.sections[0].scale = 5.0;
        shifted_vxl.sections[0].transform[3] = 4.0;
        let empty_hva = HvaDocument {
            header_id: String::new(),
            num_frames: 0,
            num_sections: 1,
            section_names: vec!["BODY".to_string()],
            matrices: Vec::new(),
        };
        let without_hva =
            render_vxl_to_raster(&shifted_vxl, None, Some(&vpl), &pal, &params).expect("no hva");
        let with_empty_hva =
            render_vxl_to_raster(&shifted_vxl, Some(&empty_hva), Some(&vpl), &pal, &params)
                .expect("empty hva");
        assert_eq!(
            (with_empty_hva.anchor_x, with_empty_hva.anchor_y),
            (without_hva.anchor_x, without_hva.anchor_y)
        );

        // Extreme translation saturating shadow coordinates must not panic or overflow.
        let mut extreme_vxl = make_synthetic_box_vxl();
        extreme_vxl.sections[0].transform[3] = 1e20;
        let _ = render_vxl_to_raster(&extreme_vxl, None, None, &pal, &params);
    }
}
