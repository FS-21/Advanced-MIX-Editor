//! Indexed-color sprite resizing, canvas transforms, palette remapping, external image fitting,
//! and 4-digit contiguous frame sequence helpers for SHP assets.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::media::quantize::{apply_palette, redmean_distance};
use crate::media::{DecodedImage, ImageInfo, PaletteApplyMode};

/// First index (inclusive) of the house-color remap band in standard 256-color palettes.
const REMAP_START: u8 = 16;
/// Last index (inclusive) of the house-color remap band in standard 256-color palettes.
const REMAP_END: u8 = 31;
/// Sentinel perceptual distance separating transparent or cross-band indices in discrete scalers.
const BARRIER_DIST: f64 = 10_000.0;
/// Maximum intermediate dimension allowed for fixed-factor discrete upscalers before falling back
/// to area-box `Smart` resampling.
const MAX_UPSCALE_DIM: usize = 4096;

/// Supported indexed-frame resize algorithms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShpResizeAlgorithm {
    Nearest,
    Smart,
    Scale2x,
    Xbr4x,
    Hq4x,
    Xbrz,
    OmniScale,
    ScaleFx,
    SuperXbr,
    ReloadedRa2,
}

/// 3x3 anchor positions for canvas resize placement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CanvasAnchor {
    TopLeft,
    TopCenter,
    TopRight,
    MiddleLeft,
    Center,
    MiddleRight,
    BottomLeft,
    BottomCenter,
    BottomRight,
}

/// Strategy for fitting an imported external image onto a target SHP canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImageFitMode {
    Center,
    TopLeft,
    Crop,
    ExpandCanvas,
    ScaleToFit,
    ScaleStretch,
}

/// Optional color-key transparency mode applied when importing external images.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ColorKeyMode {
    None,
    TopLeftPixel,
    Magenta,
    PaletteZero,
    Custom { rgb: [u8; 3] },
}

#[inline]
fn is_remap(idx: u8) -> bool {
    (REMAP_START..=REMAP_END).contains(&idx)
}

#[inline]
fn normalize_indexed(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    let needed = w.saturating_mul(h);
    let mut buf = vec![0u8; needed];
    let copy_len = src.len().min(needed);
    buf[..copy_len].copy_from_slice(&src[..copy_len]);
    buf
}

#[inline]
fn clamp_idx(sw: usize, sh: usize, x: usize, y: usize, dx: isize, dy: isize) -> usize {
    let nx = (x as isize + dx).clamp(0, sw as isize - 1) as usize;
    let ny = (y as isize + dy).clamp(0, sh as isize - 1) as usize;
    ny * sw + nx
}

#[inline]
fn redmean_dist_f64(
    c1: u8,
    c2: u8,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> f64 {
    if c1 == c2 {
        return 0.0;
    }
    if preserve_zero && (c1 == 0 || c2 == 0) {
        return BARRIER_DIST;
    }
    if protect_remap_band && is_remap(c1) != is_remap(c2) {
        return BARRIER_DIST;
    }
    let p1 = pal[c1 as usize];
    let p2 = pal[c2 as usize];
    let sq = redmean_distance(
        p1[0] as i32,
        p1[1] as i32,
        p1[2] as i32,
        p2[0] as i32,
        p2[1] as i32,
        p2[2] as i32,
    );
    (sq.max(0) as f64).sqrt()
}

#[inline]
fn luma_dist_f64(
    c1: u8,
    c2: u8,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> f64 {
    if c1 == c2 {
        return 0.0;
    }
    if preserve_zero && (c1 == 0 || c2 == 0) {
        return BARRIER_DIST;
    }
    if protect_remap_band && is_remap(c1) != is_remap(c2) {
        return BARRIER_DIST;
    }
    let p1 = pal[c1 as usize];
    let p2 = pal[c2 as usize];
    let dr = p1[0] as f64 - p2[0] as f64;
    let dg = p1[1] as f64 - p2[1] as f64;
    let db = p1[2] as f64 - p2[2] as f64;
    (dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114).sqrt()
}

fn nearest_palette_index_in_band(
    rgb: [u8; 3],
    pal: &[[u8; 3]; 256],
    start: u8,
    end: u8,
) -> u8 {
    let mut best_idx = start;
    let mut best_dist = i64::MAX;
    for i in start..=end {
        let c = pal[i as usize];
        if c == rgb {
            return i;
        }
        let d = redmean_distance(
            rgb[0] as i32,
            rgb[1] as i32,
            rgb[2] as i32,
            c[0] as i32,
            c[1] as i32,
            c[2] as i32,
        );
        if d < best_dist {
            best_dist = d;
            best_idx = i;
        }
    }
    best_idx
}

fn nearest_palette_index_allowed(
    rgb: [u8; 3],
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> u8 {
    let start: usize = if preserve_zero { 1 } else { 0 };
    let mut best_idx = start as u8;
    let mut best_dist = i64::MAX;
    for (i, c) in pal.iter().enumerate().skip(start) {
        let idx = i as u8;
        if protect_remap_band && is_remap(idx) {
            continue;
        }
        if *c == rgb {
            return idx;
        }
        let d = redmean_distance(
            rgb[0] as i32,
            rgb[1] as i32,
            rgb[2] as i32,
            c[0] as i32,
            c[1] as i32,
            c[2] as i32,
        );
        if d < best_dist {
            best_dist = d;
            best_idx = idx;
        }
    }
    best_idx
}

fn resize_nearest(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh];
    let xr = sw as f64 / dw as f64;
    let yr = sh as f64 / dh as f64;
    for y in 0..dh {
        let sy = ((y as f64 * yr).floor() as usize).min(sh - 1);
        let src_row = sy * sw;
        let dst_row = y * dw;
        for x in 0..dw {
            let sx = ((x as f64 * xr).floor() as usize).min(sw - 1);
            out[dst_row + x] = src[src_row + sx];
        }
    }
    out
}

fn resize_smart(
    src: &[u8],
    sw: usize,
    sh: usize,
    dw: usize,
    dh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh];
    let xr = sw as f64 / dw as f64;
    let yr = sh as f64 / dh as f64;

    for y in 0..dh {
        let sy1 = ((y as f64 * yr).floor() as usize).min(sh - 1);
        let sy2 = (((y + 1) as f64 * yr).ceil() as usize).clamp(sy1 + 1, sh);
        let dst_row = y * dw;

        for x in 0..dw {
            let sx1 = ((x as f64 * xr).floor() as usize).min(sw - 1);
            let sx2 = (((x + 1) as f64 * xr).ceil() as usize).clamp(sx1 + 1, sw);

            let mut transparent_count: u64 = 0;

            let mut r_norm: u64 = 0;
            let mut g_norm: u64 = 0;
            let mut b_norm: u64 = 0;
            let mut count_norm: u64 = 0;
            let mut single_norm: Option<u8> = None;
            let mut uniform_norm = true;

            let mut r_remap: u64 = 0;
            let mut g_remap: u64 = 0;
            let mut b_remap: u64 = 0;
            let mut count_remap: u64 = 0;
            let mut single_remap: Option<u8> = None;
            let mut uniform_remap = true;

            for sy in sy1..sy2 {
                let row = sy * sw;
                for sx in sx1..sx2 {
                    let c_idx = src[row + sx];
                    if preserve_zero && c_idx == 0 {
                        transparent_count += 1;
                    } else if protect_remap_band && is_remap(c_idx) {
                        let c = pal[c_idx as usize];
                        r_remap += c[0] as u64;
                        g_remap += c[1] as u64;
                        b_remap += c[2] as u64;
                        count_remap += 1;
                        match single_remap {
                            None => single_remap = Some(c_idx),
                            Some(prev) if prev != c_idx => uniform_remap = false,
                            _ => {}
                        }
                    } else {
                        let c = pal[c_idx as usize];
                        r_norm += c[0] as u64;
                        g_norm += c[1] as u64;
                        b_norm += c[2] as u64;
                        count_norm += 1;
                        match single_norm {
                            None => single_norm = Some(c_idx),
                            Some(prev) if prev != c_idx => uniform_norm = false,
                            _ => {}
                        }
                    }
                }
            }

            let opaque_count = count_norm + count_remap;
            if opaque_count > 0 && (!preserve_zero || opaque_count >= transparent_count) {
                if protect_remap_band && count_remap > 0 && count_remap >= count_norm {
                    if uniform_remap {
                        if let Some(idx) = single_remap {
                            out[dst_row + x] = idx;
                            continue;
                        }
                    }
                    let avg = [
                        ((r_remap + count_remap / 2) / count_remap).min(255) as u8,
                        ((g_remap + count_remap / 2) / count_remap).min(255) as u8,
                        ((b_remap + count_remap / 2) / count_remap).min(255) as u8,
                    ];
                    out[dst_row + x] =
                        nearest_palette_index_in_band(avg, pal, REMAP_START, REMAP_END);
                } else {
                    if uniform_norm {
                        if let Some(idx) = single_norm {
                            out[dst_row + x] = idx;
                            continue;
                        }
                    }
                    let avg = [
                        ((r_norm + count_norm / 2) / count_norm).min(255) as u8,
                        ((g_norm + count_norm / 2) / count_norm).min(255) as u8,
                        ((b_norm + count_norm / 2) / count_norm).min(255) as u8,
                    ];
                    out[dst_row + x] =
                        nearest_palette_index_allowed(avg, pal, preserve_zero, protect_remap_band);
                }
            } else {
                out[dst_row + x] = 0;
            }
        }
    }

    out
}

/// Discrete 2x corner-smoothing scaler (EPX / Scale2x rules).
fn upscale_scale2x(src: &[u8], sw: usize, sh: usize) -> Vec<u8> {
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    for y in 0..sh {
        let yu = y.saturating_sub(1);
        let yd = (y + 1).min(sh - 1);
        for x in 0..sw {
            let xl = x.saturating_sub(1);
            let xr = (x + 1).min(sw - 1);

            let p = src[y * sw + x];
            let p_u = src[yu * sw + x];
            let p_d = src[yd * sw + x];
            let p_l = src[y * sw + xl];
            let p_r = src[y * sw + xr];

            let e0 = if p_l == p_u && p_l != p_d && p_u != p_r {
                p_l
            } else {
                p
            };
            let e1 = if p_u == p_r && p_u != p_l && p_r != p_d {
                p_r
            } else {
                p
            };
            let e2 = if p_l == p_d && p_l != p_u && p_d != p_r {
                p_l
            } else {
                p
            };
            let e3 = if p_d == p_r && p_d != p_l && p_r != p_u {
                p_r
            } else {
                p
            };

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

/// Single discrete 2x edge-directed pass for xBR 4x.
fn xbr2x_pass(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    let df = |c1: u8, c2: u8| redmean_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band);

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let e = src[y * sw + x];
            let a = gp(-1, -1);
            let b = gp(0, -1);
            let c = gp(1, -1);
            let d = gp(-1, 0);
            let f = gp(1, 0);
            let g = gp(-1, 1);
            let h = gp(0, 1);
            let i = gp(1, 1);

            let dist_hb = df(h, b);
            let dist_df = df(d, f);

            let mut e0 = e;
            let mut e1 = e;
            let mut e2 = e;
            let mut e3 = e;

            let d_db = df(d, b);
            if d_db < BARRIER_DIST && d_db < dist_hb && d_db < dist_df && df(e, a) > d_db {
                e0 = d;
            }
            let d_bf = df(b, f);
            if d_bf < BARRIER_DIST && d_bf < dist_hb && d_bf < dist_df && df(e, c) > d_bf {
                e1 = f;
            }
            let d_dh = df(d, h);
            if d_dh < BARRIER_DIST && d_dh < dist_hb && d_dh < dist_df && df(e, g) > d_dh {
                e2 = d;
            }
            let d_hf = df(h, f);
            if d_hf < BARRIER_DIST && d_hf < dist_hb && d_hf < dist_df && df(e, i) > d_hf {
                e3 = f;
            }

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

fn upscale_xbr4x(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let pass1 = xbr2x_pass(src, sw, sh, pal, preserve_zero, protect_remap_band);
    xbr2x_pass(
        &pass1,
        sw * 2,
        sh * 2,
        pal,
        preserve_zero,
        protect_remap_band,
    )
}

/// Direct 4x discrete index-safe macroblock scaler (HQ4x).
fn upscale_hq4x(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    const THRES: f64 = 120.0;
    let tw = sw * 4;
    let mut out = vec![0u8; tw * (sh * 4)];
    let sim = |c1: u8, c2: u8| {
        redmean_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band) < THRES
    };

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let c = src[y * sw + x];
            let tl = gp(-1, -1);
            let t = gp(0, -1);
            let tr = gp(1, -1);
            let l = gp(-1, 0);
            let r = gp(1, 0);
            let bl = gp(-1, 1);
            let b = gp(0, 1);
            let br = gp(1, 1);

            let mut block = [c; 16];

            // Top-left quadrant
            if sim(tl, t) && sim(tl, l) && !sim(l, t) {
                block[0] = tl;
                block[1] = t;
                block[4] = l;
            } else if sim(l, t) && !sim(l, c) && !sim(t, c) {
                block[0] = l;
            }

            // Top-right quadrant
            if sim(tr, t) && sim(tr, r) && !sim(r, t) {
                block[3] = tr;
                block[2] = t;
                block[7] = r;
            } else if sim(r, t) && !sim(r, c) && !sim(t, c) {
                block[3] = r;
            }

            // Bottom-left quadrant
            if sim(bl, b) && sim(bl, l) && !sim(l, b) {
                block[12] = bl;
                block[13] = b;
                block[8] = l;
            } else if sim(l, b) && !sim(l, c) && !sim(b, c) {
                block[12] = l;
            }

            // Bottom-right quadrant
            if sim(br, b) && sim(br, r) && !sim(r, b) {
                block[15] = br;
                block[14] = b;
                block[11] = r;
            } else if sim(r, b) && !sim(r, c) && !sim(b, c) {
                block[15] = r;
            }

            let tx = x * 4;
            let ty = y * 4;
            for dy in 0..4 {
                let row = (ty + dy) * tw + tx;
                let brow = dy * 4;
                out[row..row + 4].copy_from_slice(&block[brow..brow + 4]);
            }
        }
    }
    out
}

/// 5x5 extended diagonal-dominance discrete 2x pass (Super-xBR).
fn superxbr2x_pass(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    let df = |c1: u8, c2: u8| redmean_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band);

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let e = src[y * sw + x];

            let a = gp(-1, -1);
            let b = gp(0, -1);
            let c = gp(1, -1);
            let d = gp(-1, 0);
            let f = gp(1, 0);
            let g = gp(-1, 1);
            let h = gp(0, 1);
            let i = gp(1, 1);

            let a1 = gp(-1, -2);
            let b1 = gp(0, -2);
            let c1 = gp(1, -2);
            let a0 = gp(-2, -1);
            let d0 = gp(-2, 0);
            let g0 = gp(-2, 1);
            let c4 = gp(2, -1);
            let f4 = gp(2, 0);
            let i4 = gp(2, 1);
            let g5 = gp(-1, 2);
            let h5 = gp(0, 2);
            let i5 = gp(1, 2);

            let d_ai = df(a, b)
                + df(a, d)
                + df(i, f)
                + df(i, h)
                + df(a1, b1)
                + df(a0, d0)
                + df(i4, f4)
                + df(i5, h5)
                + 4.0 * df(a, i);

            let d_cg = df(c, b)
                + df(c, f)
                + df(g, d)
                + df(g, h)
                + df(c1, b1)
                + df(c4, f4)
                + df(g0, d0)
                + df(g5, h5)
                + 4.0 * df(c, g);

            let mut e0 = e;
            let mut e1 = e;
            let mut e2 = e;
            let mut e3 = e;

            if d_ai < d_cg {
                let d_ea = df(e, a);
                if d_ea < BARRIER_DIST && (d_ea < df(e, b) || d_ea < df(e, d)) {
                    e0 = a;
                }
                let d_ei = df(e, i);
                if d_ei < BARRIER_DIST && (d_ei < df(e, f) || d_ei < df(e, h)) {
                    e3 = i;
                }
            } else if d_cg < d_ai {
                let d_ec = df(e, c);
                if d_ec < BARRIER_DIST && (d_ec < df(e, b) || d_ec < df(e, f)) {
                    e1 = c;
                }
                let d_eg = df(e, g);
                if d_eg < BARRIER_DIST && (d_eg < df(e, d) || d_eg < df(e, h)) {
                    e2 = g;
                }
            }

            // Orthogonal edge fallback for undecided corners.
            let dist_hb = df(h, b);
            let dist_df = df(d, f);
            let d_db = df(d, b);
            if e0 == e && d_db < BARRIER_DIST && d_db < dist_hb && d_db < dist_df {
                e0 = if df(d, e) < df(b, e) { d } else { b };
            }
            let d_bf = df(b, f);
            if e1 == e && d_bf < BARRIER_DIST && d_bf < dist_hb && d_bf < dist_df {
                e1 = if df(b, e) < df(f, e) { b } else { f };
            }
            let d_dh = df(d, h);
            if e2 == e && d_dh < BARRIER_DIST && d_dh < dist_hb && d_dh < dist_df {
                e2 = if df(d, e) < df(h, e) { d } else { h };
            }
            let d_hf = df(h, f);
            if e3 == e && d_hf < BARRIER_DIST && d_hf < dist_hb && d_hf < dist_df {
                e3 = if df(h, e) < df(f, e) { h } else { f };
            }

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

fn upscale_superxbr(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let pass1 = superxbr2x_pass(src, sw, sh, pal, preserve_zero, protect_remap_band);
    superxbr2x_pass(
        &pass1,
        sw * 2,
        sh * 2,
        pal,
        preserve_zero,
        protect_remap_band,
    )
}

/// 8-way discrete 2x edge-preserving pass (OmniScale).
fn omniscale2x_pass(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    const THRES: f64 = 100.0;
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    let df = |c1: u8, c2: u8| redmean_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band);
    let sim = |c1: u8, c2: u8| df(c1, c2) < THRES;

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let e = src[y * sw + x];
            let a = gp(-1, -1);
            let b = gp(0, -1);
            let c = gp(1, -1);
            let d = gp(-1, 0);
            let f = gp(1, 0);
            let g = gp(-1, 1);
            let h = gp(0, 1);
            let i = gp(1, 1);

            let mut e0 = e;
            let mut e1 = e;
            let mut e2 = e;
            let mut e3 = e;

            if sim(d, b) && !sim(d, h) && !sim(b, f) {
                e0 = if df(d, e) < df(b, e) { d } else { b };
            }
            if sim(b, f) && !sim(b, d) && !sim(f, h) {
                e1 = if df(b, e) < df(f, e) { b } else { f };
            }
            if sim(d, h) && !sim(d, b) && !sim(h, f) {
                e2 = if df(d, e) < df(h, e) { d } else { h };
            }
            if sim(h, f) && !sim(h, d) && !sim(f, b) {
                e3 = if df(h, e) < df(f, e) { h } else { f };
            }

            if sim(a, d) && sim(a, b) && sim(d, b) {
                e0 = a;
            }
            if sim(c, b) && sim(c, f) && sim(b, f) {
                e1 = c;
            }
            if sim(g, d) && sim(g, h) && sim(d, h) {
                e2 = g;
            }
            if sim(i, f) && sim(i, h) && sim(f, h) {
                e3 = i;
            }

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

fn upscale_omniscale(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let pass1 = omniscale2x_pass(src, sw, sh, pal, preserve_zero, protect_remap_band);
    omniscale2x_pass(
        &pass1,
        sw * 2,
        sh * 2,
        pal,
        preserve_zero,
        protect_remap_band,
    )
}

/// Luma-weighted discrete 2x pass with diagonal corner refinement (xBRZ).
fn xbrz2x_pass(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    let df = |c1: u8, c2: u8| luma_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band);

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let e = src[y * sw + x];
            let a = gp(-1, -1);
            let b = gp(0, -1);
            let c = gp(1, -1);
            let d = gp(-1, 0);
            let f = gp(1, 0);
            let g = gp(-1, 1);
            let h = gp(0, 1);
            let i = gp(1, 1);

            let mut e0 = e;
            let mut e1 = e;
            let mut e2 = e;
            let mut e3 = e;

            let d_db = df(d, b);
            let d_dh = df(d, h);
            let d_fh = df(f, h);
            let d_fb = df(f, b);

            if d_db < BARRIER_DIST && d_db < d_fb && d_db < d_dh {
                e0 = if df(d, e) < df(b, e) { d } else { b };
            }
            if d_fb < BARRIER_DIST && d_fb < d_db && d_fb < d_fh {
                e1 = if df(f, e) < df(b, e) { f } else { b };
            }
            if d_dh < BARRIER_DIST && d_dh < d_db && d_dh < d_fh {
                e2 = if df(d, e) < df(h, e) { d } else { h };
            }
            if d_fh < BARRIER_DIST && d_fh < d_fb && d_fh < d_dh {
                e3 = if df(f, e) < df(h, e) { f } else { h };
            }

            let d_ai = df(a, i);
            let d_cg = df(c, g);
            if d_ai < d_cg {
                if df(e, b) + df(e, d) < df(e, f) + df(e, h) {
                    let d_ae = df(a, e);
                    if d_ae < BARRIER_DIST && d_ae < df(a, b) && d_ae < df(a, d) {
                        e0 = a;
                    }
                }
            } else if d_cg < d_ai && df(e, b) + df(e, f) < df(e, d) + df(e, h) {
                let d_ce = df(c, e);
                if d_ce < BARRIER_DIST && d_ce < df(c, b) && d_ce < df(c, f) {
                    e1 = c;
                }
            }

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

fn upscale_xbrz(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let pass1 = xbrz2x_pass(src, sw, sh, pal, preserve_zero, protect_remap_band);
    xbrz2x_pass(
        &pass1,
        sw * 2,
        sh * 2,
        pal,
        preserve_zero,
        protect_remap_band,
    )
}

/// 5x5 corner-strength and shallow-slope discrete 2x pass (ScaleFX).
fn scalefx2x_pass(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let tw = sw * 2;
    let mut out = vec![0u8; tw * (sh * 2)];
    let df = |c1: u8, c2: u8| luma_dist_f64(c1, c2, pal, preserve_zero, protect_remap_band);
    let strength = |p1: u8, p2: u8, p3: u8| -> u8 {
        if df(p1, p2) < 20.0 && df(p2, p3) < 20.0 {
            2
        } else if df(p1, p3) < 30.0 {
            1
        } else {
            0
        }
    };

    for y in 0..sh {
        for x in 0..sw {
            let gp = |dx: isize, dy: isize| src[clamp_idx(sw, sh, x, y, dx, dy)];
            let e = src[y * sw + x];
            let a = gp(-1, -1);
            let b = gp(0, -1);
            let c = gp(1, -1);
            let d = gp(-1, 0);
            let f = gp(1, 0);
            let g = gp(-1, 1);
            let h = gp(0, 1);
            let i = gp(1, 1);

            let mut e0 = e;
            let mut e1 = e;
            let mut e2 = e;
            let mut e3 = e;

            let s_tl = strength(d, a, b);
            let s_tr = strength(b, c, f);
            let s_bl_hgd = strength(h, g, d);
            let s_bl_gdh = strength(g, d, h);
            let s_br_hif = strength(h, i, f);
            let s_br_ifh = strength(i, f, h);
            let s_br_fih = strength(f, i, h);
            let s_tr_fcb = strength(f, c, b);
            let s_bl_dgh = strength(d, g, h);

            if s_tl > s_bl_hgd && s_tl > s_tr_fcb {
                e0 = if df(d, e) < df(b, e) { d } else { b };
            }
            if s_tr > s_tl && s_tr > s_br_hif {
                e1 = if df(b, e) < df(f, e) { b } else { f };
            }
            if s_bl_gdh > s_tl && s_bl_gdh > s_br_ifh {
                e2 = if df(d, e) < df(h, e) { d } else { h };
            }
            if s_br_fih > s_tr && s_br_fih > s_bl_dgh {
                e3 = if df(f, e) < df(h, e) { f } else { h };
            }

            // Shallow 1:2 and 2:1 slope check
            let d_db = df(d, b);
            if d_db < BARRIER_DIST && d_db < df(f, h) {
                if df(gp(-2, -1), b) < 20.0 {
                    e0 = b;
                }
                if df(gp(-1, -2), d) < 20.0 {
                    e0 = d;
                }
            }

            let tx = x * 2;
            let ty = y * 2;
            out[ty * tw + tx] = e0;
            out[ty * tw + tx + 1] = e1;
            out[(ty + 1) * tw + tx] = e2;
            out[(ty + 1) * tw + tx + 1] = e3;
        }
    }
    out
}

fn upscale_scalefx(
    src: &[u8],
    sw: usize,
    sh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let pass1 = scalefx2x_pass(src, sw, sh, pal, preserve_zero, protect_remap_band);
    scalefx2x_pass(
        &pass1,
        sw * 2,
        sh * 2,
        pal,
        preserve_zero,
        protect_remap_band,
    )
}

fn finish_upscale(
    inter: Vec<u8>,
    iw: usize,
    ih: usize,
    dw: usize,
    dh: usize,
    pal: &[[u8; 3]; 256],
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    if iw == dw && ih == dh {
        inter
    } else {
        resize_smart(&inter, iw, ih, dw, dh, pal, preserve_zero, protect_remap_band)
    }
}

/// Resize an indexed 8-bit frame from `(src_w, src_h)` to `(dst_w, dst_h)`.
///
/// - Discrete upscalers (`Scale2x`, `Xbr4x`, `Hq4x`, `Xbrz`, `OmniScale`, `ScaleFx`, `SuperXbr`,
///   `ReloadedRa2`) preserve crisp pixel-art edges without muddy alpha halos. When the target
///   size differs from the fixed intermediate size, the intermediate buffer is resampled with
///   `Smart` area-box majority voting.
/// - `ReloadedRa2` runs `Xbr4x` followed by `Smart` resampling to `(dst_w, dst_h)`.
/// - If a fixed-factor intermediate dimension would exceed `4096`, the scaler falls back safely
///   to `Smart` resampling directly.
/// - When `preserve_zero` is `true`, index `0` is treated as transparent background and opaque
///   pixels are never snapped to index `0`.
/// - When `protect_remap_band` is `true`, house-color remap indices `16..=31` stay separated from
///   non-remap indices.
#[allow(clippy::too_many_arguments)]
pub fn resize_indexed_frame(
    src: &[u8],
    src_w: u16,
    src_h: u16,
    dst_w: u16,
    dst_h: u16,
    pal: &[[u8; 3]; 256],
    alg: ShpResizeAlgorithm,
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;

    if dw == 0 || dh == 0 {
        return Vec::new();
    }
    if sw == 0 || sh == 0 {
        return vec![0u8; dw * dh];
    }

    let normalized = normalize_indexed(src, sw, sh);
    if sw == dw && sh == dh {
        return normalized;
    }

    match alg {
        ShpResizeAlgorithm::Nearest => resize_nearest(&normalized, sw, sh, dw, dh),
        ShpResizeAlgorithm::Smart => {
            resize_smart(&normalized, sw, sh, dw, dh, pal, preserve_zero, protect_remap_band)
        }
        ShpResizeAlgorithm::Scale2x => {
            let iw = sw.saturating_mul(2);
            let ih = sh.saturating_mul(2);
            if iw > MAX_UPSCALE_DIM || ih > MAX_UPSCALE_DIM {
                return resize_smart(
                    &normalized,
                    sw,
                    sh,
                    dw,
                    dh,
                    pal,
                    preserve_zero,
                    protect_remap_band,
                );
            }
            let inter = upscale_scale2x(&normalized, sw, sh);
            finish_upscale(inter, iw, ih, dw, dh, pal, preserve_zero, protect_remap_band)
        }
        ShpResizeAlgorithm::Xbr4x
        | ShpResizeAlgorithm::Hq4x
        | ShpResizeAlgorithm::Xbrz
        | ShpResizeAlgorithm::OmniScale
        | ShpResizeAlgorithm::ScaleFx
        | ShpResizeAlgorithm::SuperXbr
        | ShpResizeAlgorithm::ReloadedRa2 => {
            let iw = sw.saturating_mul(4);
            let ih = sh.saturating_mul(4);
            if iw > MAX_UPSCALE_DIM || ih > MAX_UPSCALE_DIM {
                return resize_smart(
                    &normalized,
                    sw,
                    sh,
                    dw,
                    dh,
                    pal,
                    preserve_zero,
                    protect_remap_band,
                );
            }
            let inter = match alg {
                ShpResizeAlgorithm::Xbr4x | ShpResizeAlgorithm::ReloadedRa2 => {
                    upscale_xbr4x(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                ShpResizeAlgorithm::Hq4x => {
                    upscale_hq4x(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                ShpResizeAlgorithm::Xbrz => {
                    upscale_xbrz(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                ShpResizeAlgorithm::OmniScale => {
                    upscale_omniscale(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                ShpResizeAlgorithm::ScaleFx => {
                    upscale_scalefx(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                ShpResizeAlgorithm::SuperXbr => {
                    upscale_superxbr(&normalized, sw, sh, pal, preserve_zero, protect_remap_band)
                }
                _ => unreachable!(),
            };
            finish_upscale(inter, iw, ih, dw, dh, pal, preserve_zero, protect_remap_band)
        }
    }
}

/// Resize the canvas of an indexed frame without scaling pixels, positioning the source via
/// `anchor` plus `(offset_x, offset_y)`. Uncovered pixels are filled with transparent index `0`.
#[allow(clippy::too_many_arguments)]
pub fn resize_canvas_indexed(
    src: &[u8],
    src_w: u16,
    src_h: u16,
    dst_w: u16,
    dst_h: u16,
    anchor: CanvasAnchor,
    offset_x: i32,
    offset_y: i32,
) -> Vec<u8> {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let mut out = vec![0u8; dw * dh];

    if sw == 0 || sh == 0 || dw == 0 || dh == 0 {
        return out;
    }

    let diff_x = dw as i64 - sw as i64;
    let diff_y = dh as i64 - sh as i64;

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

    let dst_x0 = place_x.max(0).min(dw as i64) as usize;
    let dst_y0 = place_y.max(0).min(dh as i64) as usize;
    let dst_x1 = (place_x + sw as i64).max(0).min(dw as i64) as usize;
    let dst_y1 = (place_y + sh as i64).max(0).min(dh as i64) as usize;

    if dst_x0 >= dst_x1 || dst_y0 >= dst_y1 {
        return out;
    }

    let copy_w = dst_x1 - dst_x0;
    let src_x0 = (dst_x0 as i64 - place_x) as usize;
    let src_y0 = (dst_y0 as i64 - place_y) as usize;

    for row in 0..(dst_y1 - dst_y0) {
        let sy = src_y0 + row;
        let dy = dst_y0 + row;
        let s_start = sy * sw + src_x0;
        let d_start = dy * dw + dst_x0;
        if s_start >= src.len() {
            break;
        }
        let avail = (src.len() - s_start).min(copy_w);
        out[d_start..d_start + avail].copy_from_slice(&src[s_start..s_start + avail]);
    }

    out
}

/// Shift an indexed frame by `(dx, dy)` pixels without wrapping; exposed edges become index `0`.
pub fn shift_frame_indexed(src: &[u8], w: u16, h: u16, dx: i32, dy: i32) -> Vec<u8> {
    resize_canvas_indexed(src, w, h, w, h, CanvasAnchor::TopLeft, dx, dy)
}

/// Flip an indexed frame horizontally and/or vertically.
pub fn flip_frame_indexed(
    src: &[u8],
    w: u16,
    h: u16,
    horizontal: bool,
    vertical: bool,
) -> Vec<u8> {
    let width = w as usize;
    let height = h as usize;
    if width == 0 || height == 0 {
        return Vec::new();
    }

    let mut out = vec![0u8; width * height];
    for y in 0..height {
        let sy = if vertical { height - 1 - y } else { y };
        let dst_row = y * width;
        let src_row = sy * width;
        if !horizontal {
            if src_row < src.len() {
                let avail = (src.len() - src_row).min(width);
                out[dst_row..dst_row + avail].copy_from_slice(&src[src_row..src_row + avail]);
            }
        } else {
            for x in 0..width {
                let sx = width - 1 - x;
                out[dst_row + x] = src.get(src_row + sx).copied().unwrap_or(0);
            }
        }
    }
    out
}

/// Center the tight non-zero bounding box of an indexed frame inside `(w, h)`.
/// Empty (all-zero) frames return an all-zero buffer.
pub fn center_frame_indexed(src: &[u8], w: u16, h: u16) -> Vec<u8> {
    let width = w as usize;
    let height = h as usize;
    if width == 0 || height == 0 {
        return Vec::new();
    }

    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut found = false;

    for y in 0..height {
        let row = y * width;
        if row >= src.len() {
            break;
        }
        let row_end = (src.len() - row).min(width);
        for x in 0..row_end {
            if src[row + x] != 0 {
                found = true;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }

    if !found {
        return vec![0u8; width * height];
    }

    let bw = max_x - min_x + 1;
    let bh = max_y - min_y + 1;
    let target_x = (width - bw) / 2;
    let target_y = (height - bh) / 2;
    let dx = target_x as i32 - min_x as i32;
    let dy = target_y as i32 - min_y as i32;

    shift_frame_indexed(src, w, h, dx, dy)
}

fn build_decoded_image(
    width: u32,
    height: u32,
    rgba: Vec<u8>,
    has_alpha: bool,
    indexed: Option<Vec<u8>>,
    palette: Option<[[u8; 3]; 256]>,
) -> DecodedImage {
    let is_indexed = indexed.is_some();
    let has_embedded_palette = palette.is_some();
    DecodedImage {
        info: ImageInfo {
            format: if is_indexed {
                "SHP".to_string()
            } else {
                "RGBA".to_string()
            },
            width,
            height,
            is_indexed,
            has_alpha,
            has_embedded_palette,
            unique_colors: None,
            bpp: if is_indexed { 8 } else { 32 },
            is_svg: false,
            svg_text: None,
        },
        rgba,
        indexed,
        palette,
    }
}

/// Remap an indexed frame from `src_pal` to `dst_pal` reusing `crate::media::quantize::apply_palette`.
///
/// - When `preserve_zero` is `true`, source index `0` remains `0` and opaque pixels never map to `0`.
/// - When `protect_remap_band` is `true`, source indices in `16..=31` stay inside `16..=31` and
///   source indices outside `16..=31` stay outside `16..=31`.
pub fn remap_indexed_frame(
    src: &[u8],
    src_pal: &[[u8; 3]; 256],
    dst_pal: &[[u8; 3]; 256],
    mode: PaletteApplyMode,
    preserve_zero: bool,
    protect_remap_band: bool,
) -> Vec<u8> {
    if src.is_empty() {
        return Vec::new();
    }

    let mut rgba = Vec::with_capacity(src.len() * 4);
    let mut has_alpha = false;
    for &idx in src {
        let c = src_pal[idx as usize];
        let a = if preserve_zero && idx == 0 {
            has_alpha = true;
            0
        } else {
            255
        };
        rgba.extend_from_slice(&[c[0], c[1], c[2], a]);
    }

    let decoded = build_decoded_image(
        src.len() as u32,
        1,
        rgba,
        has_alpha,
        Some(src.to_vec()),
        Some(*src_pal),
    );
    let (mut out, _) = apply_palette(&decoded, dst_pal, mode, preserve_zero, protect_remap_band);

    if protect_remap_band && mode != PaletteApplyMode::IndexSwap {
        for (i, &src_idx) in src.iter().enumerate() {
            if is_remap(src_idx) {
                out[i] = nearest_palette_index_in_band(
                    src_pal[src_idx as usize],
                    dst_pal,
                    REMAP_START,
                    REMAP_END,
                );
            }
        }
    }

    if preserve_zero {
        for (i, &src_idx) in src.iter().enumerate() {
            if src_idx == 0 {
                out[i] = 0;
            }
        }
    }

    out
}

#[inline]
fn matches_color_key(rgb: [u8; 3], key: [u8; 3], tol: u8) -> bool {
    let t = tol as i16;
    (rgb[0] as i16 - key[0] as i16).abs() <= t
        && (rgb[1] as i16 - key[1] as i16).abs() <= t
        && (rgb[2] as i16 - key[2] as i16).abs() <= t
}

/// Convert and fit an external RGBA (plus optional original indexed payload/palette) image onto
/// a `(dst_w, dst_h)` indexed SHP frame using `dst_pal`.
///
/// Returns `(out_w, out_h, indices)`. `out_w` and `out_h` only grow beyond `(dst_w, dst_h)` when
/// `fit_mode == ImageFitMode::ExpandCanvas`.
#[allow(clippy::too_many_arguments)]
pub fn fit_external_image_to_indexed(
    rgba: &[u8],
    indexed_opt: Option<(&[u8], &[[u8; 3]; 256])>,
    src_w: u16,
    src_h: u16,
    dst_w: u16,
    dst_h: u16,
    dst_pal: &[[u8; 3]; 256],
    fit_mode: ImageFitMode,
    resize_alg: ShpResizeAlgorithm,
    apply_mode: PaletteApplyMode,
    alpha_threshold: u8,
    color_key: ColorKeyMode,
    color_key_tolerance: u8,
    protect_remap_band: bool,
) -> (u16, u16, Vec<u8>) {
    let sw = src_w as usize;
    let sh = src_h as usize;

    if sw == 0 || sh == 0 {
        return (dst_w, dst_h, vec![0u8; dst_w as usize * dst_h as usize]);
    }
    if (dst_w == 0 || dst_h == 0) && fit_mode != ImageFitMode::ExpandCanvas {
        return (dst_w, dst_h, vec![0u8; dst_w as usize * dst_h as usize]);
    }

    let src_count = sw * sh;
    let mut norm_rgba = vec![0u8; src_count * 4];
    let copy_bytes = rgba.len().min(norm_rgba.len());
    norm_rgba[..copy_bytes].copy_from_slice(&rgba[..copy_bytes]);

    let valid_indexed = indexed_opt.filter(|(idxs, _)| idxs.len() >= src_count);

    let key_rgb: Option<[u8; 3]> = match color_key {
        ColorKeyMode::None => None,
        ColorKeyMode::TopLeftPixel => {
            if norm_rgba[3] >= alpha_threshold {
                Some([norm_rgba[0], norm_rgba[1], norm_rgba[2]])
            } else {
                None
            }
        }
        ColorKeyMode::Magenta => Some([255, 0, 255]),
        ColorKeyMode::PaletteZero => {
            if valid_indexed.is_some() {
                None
            } else {
                Some(dst_pal[0])
            }
        }
        ColorKeyMode::Custom { rgb } => Some(rgb),
    };

    let mut transparent_mask = vec![false; src_count];
    let mut any_transparent = false;
    for p in 0..src_count {
        let base = p * 4;
        let rgb = [norm_rgba[base], norm_rgba[base + 1], norm_rgba[base + 2]];
        let a = norm_rgba[base + 3];

        let mut is_trans = a < alpha_threshold;
        if !is_trans && color_key == ColorKeyMode::PaletteZero {
            if let Some((src_idx, _)) = valid_indexed {
                if src_idx[p] == 0 {
                    is_trans = true;
                }
            }
        }
        if !is_trans {
            if let Some(k) = key_rgb {
                if matches_color_key(rgb, k, color_key_tolerance) {
                    is_trans = true;
                }
            }
        }

        if is_trans {
            transparent_mask[p] = true;
            any_transparent = true;
            norm_rgba[base + 3] = 0;
        } else {
            norm_rgba[base + 3] = 255;
        }
    }

    let mut mapped = if let Some((src_idx, src_pal)) = valid_indexed {
        let src_slice = &src_idx[..src_count];
        let decoded = build_decoded_image(
            src_w as u32,
            src_h as u32,
            norm_rgba,
            any_transparent,
            Some(src_slice.to_vec()),
            Some(*src_pal),
        );
        let (mut out_idx, _) =
            apply_palette(&decoded, dst_pal, apply_mode, true, protect_remap_band);

        if protect_remap_band && apply_mode != PaletteApplyMode::IndexSwap {
            for p in 0..src_count {
                if !transparent_mask[p] && is_remap(src_slice[p]) {
                    out_idx[p] = nearest_palette_index_in_band(
                        src_pal[src_slice[p] as usize],
                        dst_pal,
                        REMAP_START,
                        REMAP_END,
                    );
                }
            }
        }
        out_idx
    } else {
        let decoded = build_decoded_image(
            src_w as u32,
            src_h as u32,
            norm_rgba,
            any_transparent,
            None,
            None,
        );
        let (out_idx, _) = apply_palette(&decoded, dst_pal, apply_mode, true, protect_remap_band);
        out_idx
    };

    for (p, &is_trans) in transparent_mask.iter().enumerate() {
        if is_trans {
            mapped[p] = 0;
        }
    }

    match fit_mode {
        ImageFitMode::Center => (
            dst_w,
            dst_h,
            resize_canvas_indexed(&mapped, src_w, src_h, dst_w, dst_h, CanvasAnchor::Center, 0, 0),
        ),
        ImageFitMode::TopLeft | ImageFitMode::Crop => (
            dst_w,
            dst_h,
            resize_canvas_indexed(
                &mapped,
                src_w,
                src_h,
                dst_w,
                dst_h,
                CanvasAnchor::TopLeft,
                0,
                0,
            ),
        ),
        ImageFitMode::ExpandCanvas => {
            let out_w = dst_w.max(src_w);
            let out_h = dst_h.max(src_h);
            (
                out_w,
                out_h,
                resize_canvas_indexed(
                    &mapped,
                    src_w,
                    src_h,
                    out_w,
                    out_h,
                    CanvasAnchor::Center,
                    0,
                    0,
                ),
            )
        }
        ImageFitMode::ScaleToFit => {
            let sx = dst_w as f64 / src_w as f64;
            let sy = dst_h as f64 / src_h as f64;
            let scale = sx.min(sy);
            let fit_w = ((src_w as f64 * scale).round() as u32).clamp(1, dst_w as u32) as u16;
            let fit_h = ((src_h as f64 * scale).round() as u32).clamp(1, dst_h as u32) as u16;
            let scaled = resize_indexed_frame(
                &mapped,
                src_w,
                src_h,
                fit_w,
                fit_h,
                dst_pal,
                resize_alg,
                true,
                protect_remap_band,
            );
            (
                dst_w,
                dst_h,
                resize_canvas_indexed(
                    &scaled,
                    fit_w,
                    fit_h,
                    dst_w,
                    dst_h,
                    CanvasAnchor::Center,
                    0,
                    0,
                ),
            )
        }
        ImageFitMode::ScaleStretch => {
            let scaled = resize_indexed_frame(
                &mapped,
                src_w,
                src_h,
                dst_w,
                dst_h,
                dst_pal,
                resize_alg,
                true,
                protect_remap_band,
            );
            (dst_w, dst_h, scaled)
        }
    }
}

/// Parse a 4-digit numbered frame filename of the form `<stem><sep><4-digits>.<ext>`, where
/// `sep` is one of `""`, `" "`, `"_"`, or `"-"`, and `digits.len() == 4` (not preceded by a
/// fifth ASCII digit or a dot separator).
///
/// Returns `Some((stem, sep, number, width, ext))` with `width == 4`.
pub fn parse_sequence_filename(name: &str) -> Option<(String, String, u32, usize, String)> {
    const DIGIT_WIDTH: usize = 4;
    let leaf = name.rsplit(['/', '\\']).next()?;
    let (base, ext) = leaf.rsplit_once('.')?;
    if ext.is_empty() || base.len() < DIGIT_WIDTH {
        return None;
    }

    let split_pos = base.len() - DIGIT_WIDTH;
    let tail_bytes = &base.as_bytes()[split_pos..];
    if !tail_bytes.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }

    let prefix = &base[..split_pos];
    if let Some(&last_b) = prefix.as_bytes().last() {
        if last_b.is_ascii_digit() || last_b == b'.' {
            return None;
        }
    }

    let (stem, sep) = match prefix.as_bytes().last().copied() {
        Some(b' ') => (&prefix[..prefix.len() - 1], " "),
        Some(b'_') => (&prefix[..prefix.len() - 1], "_"),
        Some(b'-') => (&prefix[..prefix.len() - 1], "-"),
        _ => (prefix, ""),
    };

    let digits = &base[split_pos..];
    let number: u32 = digits.parse().ok()?;
    Some((
        stem.to_string(),
        sep.to_string(),
        number,
        DIGIT_WIDTH,
        ext.to_string(),
    ))
}

/// Find the contiguous ascending sequence starting at `anchor_name`'s 4-digit number among
/// `sibling_names`, matching `stem` and `ext` case-insensitively and requiring the exact same
/// separator and 4-digit width.
///
/// Returns an empty `Vec` if `anchor_name` is not a valid 4-digit sequence filename.
pub fn collect_contiguous_sequence(anchor_name: &str, sibling_names: &[String]) -> Vec<String> {
    let Some((a_stem, a_sep, a_num, a_width, a_ext)) = parse_sequence_filename(anchor_name) else {
        return Vec::new();
    };

    let mut by_num: BTreeMap<u32, String> = BTreeMap::new();
    for sib in sibling_names {
        if let Some((stem, sep, num, width, ext)) = parse_sequence_filename(sib) {
            if width == a_width
                && sep == a_sep
                && stem.eq_ignore_ascii_case(&a_stem)
                && ext.eq_ignore_ascii_case(&a_ext)
            {
                let replace = match by_num.get(&num) {
                    None => true,
                    Some(_) => num == a_num && sib == anchor_name,
                };
                if replace {
                    by_num.insert(num, sib.clone());
                }
            }
        }
    }

    by_num
        .entry(a_num)
        .or_insert_with(|| anchor_name.to_string());

    let mut result = Vec::new();
    let mut current = a_num;
    while let Some(name) = by_num.get(&current) {
        result.push(name.clone());
        match current.checked_add(1) {
            Some(next) if next <= 9999 => current = next,
            _ => break,
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_palette() -> [[u8; 3]; 256] {
        let mut pal = [[0u8; 3]; 256];
        // Transparent index 0 deliberately shares dark magenta to verify preserve_zero.
        pal[0] = [255, 0, 255];
        // Remap band 16..=31: red ramp brightest (16) -> darkest (31).
        for i in 0..16u8 {
            let v = 255u8.saturating_sub(i * 15);
            pal[(16 + i) as usize] = [v, 0, 0];
        }
        // Distinct non-remap colors.
        pal[1] = [16, 16, 16];
        pal[2] = [240, 240, 240];
        pal[3] = [0, 200, 0];
        pal[4] = [0, 0, 220];
        pal[5] = [220, 220, 0];
        pal[6] = [0, 200, 200];
        pal[7] = [128, 128, 128];
        // Color whose RGB matches midpoint of remap/other checks.
        pal[40] = [40, 180, 40];
        pal[41] = [80, 220, 80];
        pal[42] = [60, 200, 60];
        // Color close to pal[0] magenta to catch index-0 snapping.
        pal[50] = [255, 0, 255];
        // Color intentionally matching remap red [255, 0, 0] outside the remap band.
        pal[60] = [250, 10, 10];
        // Fill remainder with varied muted shades avoiding magenta and pure red.
        for (i, slot) in pal.iter_mut().enumerate().skip(64) {
            let t = (i - 64) as u8;
            *slot = [20 + (t / 4), 40 + (t % 128), 80 + (t / 2)];
        }
        pal
    }

    fn all_algorithms() -> [ShpResizeAlgorithm; 10] {
        [
            ShpResizeAlgorithm::Nearest,
            ShpResizeAlgorithm::Smart,
            ShpResizeAlgorithm::Scale2x,
            ShpResizeAlgorithm::Xbr4x,
            ShpResizeAlgorithm::Hq4x,
            ShpResizeAlgorithm::Xbrz,
            ShpResizeAlgorithm::OmniScale,
            ShpResizeAlgorithm::ScaleFx,
            ShpResizeAlgorithm::SuperXbr,
            ShpResizeAlgorithm::ReloadedRa2,
        ]
    }

    #[test]
    fn serde_enum_names_match_contract() {
        let algs: Vec<String> = all_algorithms()
            .iter()
            .map(|a| serde_json::to_string(a).unwrap())
            .collect();
        assert_eq!(
            algs,
            vec![
                "\"nearest\"",
                "\"smart\"",
                "\"scale2x\"",
                "\"xbr4x\"",
                "\"hq4x\"",
                "\"xbrz\"",
                "\"omniScale\"",
                "\"scaleFx\"",
                "\"superXbr\"",
                "\"reloadedRa2\"",
            ]
        );
        assert_eq!(
            serde_json::to_string(&ColorKeyMode::Custom { rgb: [1, 2, 3] }).unwrap(),
            "{\"kind\":\"custom\",\"rgb\":[1,2,3]}"
        );
        assert_eq!(
            serde_json::to_string(&ImageFitMode::ExpandCanvas).unwrap(),
            "\"expandCanvas\""
        );
        assert_eq!(
            serde_json::to_string(&CanvasAnchor::BottomRight).unwrap(),
            "\"bottomRight\""
        );
    }

    #[test]
    fn all_ten_resize_algorithms_handle_exact_non_exact_and_downscale() {
        let pal = test_palette();
        // 4x4 diagonal pixel-art pattern with background 0, normal 3/4, and remap 18.
        let src: Vec<u8> = vec![
            0, 0, 3, 3,
            0, 3, 3, 4,
            3, 3, 18, 4,
            3, 18, 18, 0,
        ];

        for alg in all_algorithms() {
            // Exact 2x
            let r2 = resize_indexed_frame(&src, 4, 4, 8, 8, &pal, alg, true, true);
            assert_eq!(r2.len(), 64, "{alg:?} 2x len");
            assert!(r2.iter().any(|&p| p != 0), "{alg:?} 2x non-empty");

            // Exact 4x
            let r4 = resize_indexed_frame(&src, 4, 4, 16, 16, &pal, alg, true, true);
            assert_eq!(r4.len(), 256, "{alg:?} 4x len");
            assert!(r4.iter().any(|&p| p != 0), "{alg:?} 4x non-empty");

            // Non-exact 1.25x-like target (4 -> 5)
            let r5 = resize_indexed_frame(&src, 4, 4, 5, 5, &pal, alg, true, true);
            assert_eq!(r5.len(), 25, "{alg:?} 5x5 len");

            // Downscale (4 -> 2)
            let rd = resize_indexed_frame(&src, 4, 4, 2, 2, &pal, alg, true, true);
            assert_eq!(rd.len(), 4, "{alg:?} 2x2 len");

            // Identity copy
            let same = resize_indexed_frame(&src, 4, 4, 4, 4, &pal, alg, true, true);
            assert_eq!(same, src, "{alg:?} identity");
        }
    }

    #[test]
    fn scale2x_and_xbr4x_preserve_crisp_diagonal_indices() {
        let pal = test_palette();
        let src = vec![
            0, 0, 3,
            0, 3, 3,
            3, 3, 3,
        ];
        let s2 = resize_indexed_frame(&src, 3, 3, 6, 6, &pal, ShpResizeAlgorithm::Scale2x, true, true);
        // Only source indices {0, 3} should appear — zero muddy halo colors!
        assert!(s2.iter().all(|&p| p == 0 || p == 3));
        // Center pixel (1,1)=3 has pL=0, pU=0, pD=3, pR=3 -> e0 becomes 0 (smoothed step).
        assert_eq!(s2[2 * 6 + 2], 0);
        assert_eq!(s2[2 * 6 + 3], 3);

        let x4 = resize_indexed_frame(&src, 3, 3, 12, 12, &pal, ShpResizeAlgorithm::Xbr4x, true, true);
        assert!(x4.iter().all(|&p| p == 0 || p == 3));
    }

    #[test]
    fn preserve_zero_and_protect_remap_band_enforced() {
        let mut pal = test_palette();
        // Make pal[20] (inside remap band) the exact midpoint between pal[40] and pal[41].
        pal[20] = [60, 200, 60];
        // Move pal[42] slightly away so pal[20] would win if remap protection failed.
        pal[42] = [62, 198, 60];

        // Pure non-remap checkerboard (indices 40, 41) downscaled 4x4 -> 2x2.
        let non_remap_src = vec![
            40, 41, 40, 41,
            41, 40, 41, 40,
            40, 41, 40, 41,
            41, 40, 41, 40,
        ];
        for alg in all_algorithms() {
            let out = resize_indexed_frame(&non_remap_src, 4, 4, 2, 2, &pal, alg, true, true);
            assert!(
                out.iter().all(|&p| p != 0 && !is_remap(p)),
                "{alg:?} leaked into 0 or remap band: {out:?}"
            );
        }

        // Pure remap frame (indices 16, 18) must stay strictly inside 16..=31.
        let remap_src = vec![
            16, 18, 16, 18,
            18, 16, 18, 16,
            16, 18, 16, 18,
            18, 16, 18, 16,
        ];
        for alg in all_algorithms() {
            let out = resize_indexed_frame(&remap_src, 4, 4, 3, 3, &pal, alg, true, true);
            assert!(
                out.iter().all(|&p| is_remap(p)),
                "{alg:?} escaped remap band: {out:?}"
            );
        }

        // Opaque pixels matching pal[0] RGB ([255, 0, 255] = index 50) must never snap to 0
        // when preserve_zero == true.
        let mag_src = vec![50u8; 16];
        let out_mag =
            resize_indexed_frame(&mag_src, 4, 4, 2, 2, &pal, ShpResizeAlgorithm::Smart, true, true);
        assert!(out_mag.iter().all(|&p| p == 50));

        // When preserve_zero == false, index 0 participates as a normal palette color.
        let zero_src = vec![0u8; 16];
        let out_z = resize_indexed_frame(
            &zero_src,
            4,
            4,
            2,
            2,
            &pal,
            ShpResizeAlgorithm::Smart,
            false,
            false,
        );
        assert_eq!(out_z, vec![0, 0, 0, 0]);
    }

    #[test]
    fn buffer_cap_falls_back_cleanly_without_oversized_alloc() {
        let pal = test_palette();
        // 1025 * 4 = 4100 > MAX_UPSCALE_DIM (4096) -> falls back safely to Smart.
        let src = vec![3u8; 1025];
        let out = resize_indexed_frame(
            &src,
            1025,
            1,
            10,
            1,
            &pal,
            ShpResizeAlgorithm::ReloadedRa2,
            true,
            true,
        );
        assert_eq!(out, vec![3u8; 10]);

        // Zero-dimension guards.
        assert!(resize_indexed_frame(&[], 0, 0, 0, 0, &pal, ShpResizeAlgorithm::Smart, true, true).is_empty());
        assert_eq!(
            resize_indexed_frame(&[], 0, 4, 3, 2, &pal, ShpResizeAlgorithm::Nearest, true, true),
            vec![0u8; 6]
        );
    }

    #[test]
    fn canvas_resize_all_nine_anchors_and_offsets() {
        // 1x1 pixel placed onto a 3x3 canvas verifies every single anchor unambiguously.
        let src = vec![9u8];
        let cases = [
            (CanvasAnchor::TopLeft, (0, 0)),
            (CanvasAnchor::TopCenter, (1, 0)),
            (CanvasAnchor::TopRight, (2, 0)),
            (CanvasAnchor::MiddleLeft, (0, 1)),
            (CanvasAnchor::Center, (1, 1)),
            (CanvasAnchor::MiddleRight, (2, 1)),
            (CanvasAnchor::BottomLeft, (0, 2)),
            (CanvasAnchor::BottomCenter, (1, 2)),
            (CanvasAnchor::BottomRight, (2, 2)),
        ];
        for (anchor, (ex, ey)) in cases {
            let out = resize_canvas_indexed(&src, 1, 1, 3, 3, anchor, 0, 0);
            for y in 0..3 {
                for x in 0..3 {
                    let expected = if (x, y) == (ex, ey) { 9 } else { 0 };
                    assert_eq!(out[y * 3 + x], expected, "{anchor:?} at ({x},{y})");
                }
            }
        }

        // Offset + extreme overflow safety.
        let shifted = resize_canvas_indexed(&src, 1, 1, 3, 3, CanvasAnchor::Center, 1, -1);
        assert_eq!(shifted[2], 9);
        let far = resize_canvas_indexed(&src, 1, 1, 3, 3, CanvasAnchor::Center, i32::MAX, i32::MIN);
        assert_eq!(far, vec![0u8; 9]);

        // Crop smaller canvas with Center anchor.
        let big = vec![
            1, 2, 3, 4,
            5, 6, 7, 8,
            9, 10, 11, 12,
            13, 14, 15, 16,
        ];
        let cropped = resize_canvas_indexed(&big, 4, 4, 2, 2, CanvasAnchor::Center, 0, 0);
        assert_eq!(cropped, vec![6, 7, 10, 11]);
    }

    #[test]
    fn shift_flip_and_center_transforms() {
        let src = vec![
            1, 2, 0,
            3, 0, 0,
            0, 0, 0,
        ];

        // Shift right by 1, down by 2 (non-wrapping).
        assert_eq!(
            shift_frame_indexed(&src, 3, 3, 1, 2),
            vec![
                0, 0, 0,
                0, 0, 0,
                0, 1, 2,
            ]
        );

        // Shift negative.
        assert_eq!(
            shift_frame_indexed(&src, 3, 3, -1, 0),
            vec![
                2, 0, 0,
                0, 0, 0,
                0, 0, 0,
            ]
        );

        // Horizontal flip.
        assert_eq!(
            flip_frame_indexed(&src, 3, 3, true, false),
            vec![
                0, 2, 1,
                0, 0, 3,
                0, 0, 0,
            ]
        );

        // Vertical flip.
        assert_eq!(
            flip_frame_indexed(&src, 3, 3, false, true),
            vec![
                0, 0, 0,
                3, 0, 0,
                1, 2, 0,
            ]
        );

        // Both flips.
        assert_eq!(
            flip_frame_indexed(&src, 3, 3, true, true),
            vec![
                0, 0, 0,
                0, 0, 3,
                0, 2, 1,
            ]
        );

        // Center 1x1 pixel from (0, 0) in 5x5 -> (2, 2).
        let mut dot = vec![0u8; 25];
        dot[0] = 7;
        let centered = center_frame_indexed(&dot, 5, 5);
        assert_eq!(centered[2 * 5 + 2], 7);
        assert_eq!(centered.iter().filter(|&&p| p != 0).count(), 1);
        // Idempotent when already centered.
        assert_eq!(center_frame_indexed(&centered, 5, 5), centered);

        // Empty frame remains empty.
        assert_eq!(center_frame_indexed(&vec![0u8; 9], 3, 3), vec![0u8; 9]);
    }

    #[test]
    fn remap_indexed_frame_respects_zero_and_remap_band() {
        let src_pal = test_palette();
        let mut dst_pal = test_palette();
        // Reverse remap ramp in dst_pal and put exact [0, 200, 0] at index 99.
        for i in 0..16u8 {
            dst_pal[(16 + i) as usize] = src_pal[(31 - i) as usize];
        }
        dst_pal[3] = [10, 10, 10];
        dst_pal[99] = [0, 200, 0];
        // Put non-remap green [0, 200, 0] also inside remap slot to ensure non-remap avoids it.
        dst_pal[17] = [0, 200, 0];

        let src = vec![0, 16, 31, 3, 50];

        let swap = remap_indexed_frame(
            &src,
            &src_pal,
            &dst_pal,
            PaletteApplyMode::IndexSwap,
            true,
            true,
        );
        assert_eq!(swap, src);

        let perc = remap_indexed_frame(
            &src,
            &src_pal,
            &dst_pal,
            PaletteApplyMode::PerceptualRedmean,
            true,
            true,
        );
        assert_eq!(perc[0], 0);
        assert_eq!(perc[1], 31); // brightest red flipped to index 31 in dst_pal
        assert_eq!(perc[2], 16); // darkest red flipped to index 16 in dst_pal
        assert_eq!(perc[3], 99); // green stays outside remap band (not 17)
        assert_ne!(perc[4], 0); // opaque magenta does not snap to transparent 0
        assert!(!is_remap(perc[4]));
    }

    #[test]
    fn fit_external_image_modes_and_color_keys() {
        let pal = test_palette();
        // 4x2 RGBA image: magenta corners, green body, blue pixel.
        let rgba: Vec<u8> = vec![
            255, 0, 255, 255,   0, 200, 0, 255,     0, 200, 0, 255,     0, 0, 220, 100,
            0, 200, 0, 255,     0, 0, 220, 255,     252, 2, 253, 255,   0, 200, 0, 255,
        ];

        // Magenta color key with tolerance 5 keys out both (0,0) and (2,1); alpha<128 keys (3,0).
        let (ow, oh, out_crop) = fit_external_image_to_indexed(
            &rgba,
            None,
            4,
            2,
            2,
            2,
            &pal,
            ImageFitMode::Crop,
            ShpResizeAlgorithm::Nearest,
            PaletteApplyMode::PerceptualRedmean,
            128,
            ColorKeyMode::Magenta,
            5,
            true,
        );
        assert_eq!((ow, oh), (2, 2)); // Crop does NOT grow canvas.
        assert_eq!(out_crop[0], 0); // magenta keyed
        assert_eq!(out_crop[1], 3); // green
        assert_eq!(out_crop[2], 3); // green
        assert_eq!(out_crop[3], 4); // blue

        // ExpandCanvas DOES grow beyond (2, 2) to (4, 2).
        let (ew, eh, out_exp) = fit_external_image_to_indexed(
            &rgba,
            None,
            4,
            2,
            2,
            2,
            &pal,
            ImageFitMode::ExpandCanvas,
            ShpResizeAlgorithm::Nearest,
            PaletteApplyMode::PerceptualRedmean,
            128,
            ColorKeyMode::TopLeftPixel,
            5,
            true,
        );
        assert_eq!((ew, eh), (4, 2));
        assert_eq!(out_exp[0], 0); // top-left pixel keyed
        assert_eq!(out_exp[3], 0); // alpha 100 < 128
        assert_eq!(out_exp[6], 0); // near-magenta within tol 5

        // ScaleToFit keeps aspect ratio (4x2 -> 4x2 centered inside 4x4) without growing canvas.
        let (fw, fh, out_fit) = fit_external_image_to_indexed(
            &rgba,
            None,
            4,
            2,
            4,
            4,
            &pal,
            ImageFitMode::ScaleToFit,
            ShpResizeAlgorithm::Nearest,
            PaletteApplyMode::PerceptualRedmean,
            128,
            ColorKeyMode::Custom { rgb: [255, 0, 255] },
            0,
            true,
        );
        assert_eq!((fw, fh), (4, 4));
        assert!(out_fit[0..4].iter().all(|&p| p == 0)); // top letterbox bar
        assert!(out_fit[12..16].iter().all(|&p| p == 0)); // bottom letterbox bar
        assert_eq!(out_fit[4 + 1], 3);

        // ScaleStretch fills full (2, 4).
        let (sw, sh, out_stretch) = fit_external_image_to_indexed(
            &rgba,
            None,
            4,
            2,
            2,
            4,
            &pal,
            ImageFitMode::ScaleStretch,
            ShpResizeAlgorithm::Smart,
            PaletteApplyMode::PerceptualRedmean,
            128,
            ColorKeyMode::None,
            0,
            true,
        );
        assert_eq!((sw, sh), (2, 4));
        assert!(out_stretch.iter().any(|&p| p != 0));

        // Indexed input with PaletteZero and protect_remap_band preserves remap band.
        let src_idx = vec![0u8, 16, 3, 22];
        let mut idx_rgba = Vec::with_capacity(16);
        for &i in &src_idx {
            let c = pal[i as usize];
            idx_rgba.extend_from_slice(&[c[0], c[1], c[2], 255]);
        }
        let (iw, ih, out_idx) = fit_external_image_to_indexed(
            &idx_rgba,
            Some((&src_idx, &pal)),
            2,
            2,
            2,
            2,
            &pal,
            ImageFitMode::TopLeft,
            ShpResizeAlgorithm::Nearest,
            PaletteApplyMode::PerceptualRedmean,
            128,
            ColorKeyMode::PaletteZero,
            0,
            true,
        );
        assert_eq!((iw, ih), (2, 2));
        assert_eq!(out_idx[0], 0);
        assert!(is_remap(out_idx[1]));
        assert_eq!(out_idx[2], 3);
        assert!(is_remap(out_idx[3]));
    }

    #[test]
    fn sequence_filename_parsing_and_contiguous_collection() {
        assert_eq!(
            parse_sequence_filename("tank 0000.png"),
            Some(("tank".into(), " ".into(), 0, 4, "png".into()))
        );
        assert_eq!(
            parse_sequence_filename("tank_0042.PNG"),
            Some(("tank".into(), "_".into(), 42, 4, "PNG".into()))
        );
        assert_eq!(
            parse_sequence_filename("tank-0007.bmp"),
            Some(("tank".into(), "-".into(), 7, 4, "bmp".into()))
        );
        assert_eq!(
            parse_sequence_filename("tank0001.pcx"),
            Some(("tank".into(), "".into(), 1, 4, "pcx".into()))
        );
        assert_eq!(
            parse_sequence_filename("0000.png"),
            Some(("".into(), "".into(), 0, 4, "png".into()))
        );
        assert_eq!(
            parse_sequence_filename("folder/sub/my.unit_0003.png"),
            Some(("my.unit".into(), "_".into(), 3, 4, "png".into()))
        );

        // Reject invalid digit widths, missing extensions, and dot separator.
        assert_eq!(parse_sequence_filename("tank_000.png"), None);
        assert_eq!(parse_sequence_filename("tank_00001.png"), None);
        assert_eq!(parse_sequence_filename("tank00001.png"), None);
        assert_eq!(parse_sequence_filename("tank.0000.png"), None);
        assert_eq!(parse_sequence_filename("tank_0000"), None);
        assert_eq!(parse_sequence_filename("tank_0000."), None);
        assert_eq!(parse_sequence_filename("single.png"), None);

        let siblings: Vec<String> = [
            "tank_0000.png",
            "TANK_0001.PNG",
            "Tank_0002.png",
            "tank-0003.png", // wrong separator -> breaks sequence!
            "tank_0004.png", // after gap
            "tank 0001.png", // wrong separator
            "tank_0001.bmp", // wrong extension
            "other_0001.png",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();

        assert_eq!(
            collect_contiguous_sequence("tank_0000.png", &siblings),
            vec!["tank_0000.png", "TANK_0001.PNG", "Tank_0002.png"]
        );
        // Starting mid-sequence only returns ascending frames from anchor number.
        assert_eq!(
            collect_contiguous_sequence("TANK_0001.PNG", &siblings),
            vec!["TANK_0001.PNG", "Tank_0002.png"]
        );
        // Anchor missing from sibling slice is still included at anchor number.
        assert_eq!(
            collect_contiguous_sequence("tank_0000.png", &["tank_0001.png".to_string()]),
            vec!["tank_0000.png", "tank_0001.png"]
        );
        // Non-sequence anchor yields empty result.
        assert!(collect_contiguous_sequence("single.png", &siblings).is_empty());
        // Upper bound 9999 stops without overflow.
        assert_eq!(
            collect_contiguous_sequence(
                "end_9998.png",
                &[
                    "end_9998.png".to_string(),
                    "end_9999.png".to_string(),
                    "end_10000.png".to_string(),
                ],
            ),
            vec!["end_9998.png", "end_9999.png"]
        );
    }
}
