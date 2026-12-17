use std::collections::HashMap;

use crate::media::{DecodedImage, PaletteApplyMode};

/// Midpoint Euclidean RGB brightness threshold: `sqrt(128^2 + 128^2 + 128^2)`.
const NEIGHBORHOOD_LUMINANCE_THRESHOLD: f64 = 221.7025033688163;

#[derive(Clone)]
enum ExactLookup {
    Single(u8),
    Tied(Vec<u8>),
}

/// Weighted perceptual redmean squared distance.
#[inline]
pub fn redmean_distance(r1: i32, g1: i32, b1: i32, r2: i32, g2: i32, b2: i32) -> i64 {
    let r_mean = ((r1 + r2) / 2) as i64;
    let dr = (r1 - r2) as i64;
    let dg = (g1 - g2) as i64;
    let db = (b1 - b2) as i64;
    (((512 + r_mean) * dr * dr) >> 8) + 4 * dg * dg + (((767 - r_mean) * db * db) >> 8)
}

#[inline]
fn rgb_sq_dist(a: [u8; 3], b: [u8; 3]) -> u32 {
    let dr = a[0] as i32 - b[0] as i32;
    let dg = a[1] as i32 - b[1] as i32;
    let db = a[2] as i32 - b[2] as i32;
    (dr * dr + dg * dg + db * db) as u32
}

#[inline]
fn rgb_norm(c: [u8; 3]) -> f64 {
    let r = c[0] as f64;
    let g = c[1] as f64;
    let b = c[2] as f64;
    (r * r + g * g + b * b).sqrt()
}

#[inline]
fn rgb_norm_sq(c: [u8; 3]) -> u32 {
    let r = c[0] as u32;
    let g = c[1] as u32;
    let b = c[2] as u32;
    r * r + g * g + b * b
}

/// Apply `target_pal` to `decoded` using `mode`, returning `(indices, preview_rgba)`.
///
/// - `IndexSwap`: preserves original `0..=255` indices when `decoded.indexed` is `Some`,
///   rendering RGBA with `target_pal` (index 0 transparent ONLY when `treat_index0_transparent`).
///   Falls back to `Exact3dNeighborhood` for non-indexed images.
/// - Index 0 is a normal opaque palette color when `!decoded.info.has_alpha && !treat_index0_transparent`
///   (uses all `0..=255`); index 0 is reserved for transparent pixels and skipped for opaque pixels
///   ONLY when `decoded.info.has_alpha || treat_index0_transparent`.
/// - When `protect_remap_band` is `true`, indices `16..=31` are excluded from target candidates.
pub fn apply_palette(
    decoded: &DecodedImage,
    target_pal: &[[u8; 3]; 256],
    mode: PaletteApplyMode,
    treat_index0_transparent: bool,
    protect_remap_band: bool,
) -> (Vec<u8>, Vec<u8>) {
    let w = decoded.info.width as usize;
    let h = decoded.info.height as usize;
    let pixel_count = w.saturating_mul(h);

    if pixel_count == 0 || decoded.rgba.len() < pixel_count * 4 {
        return (Vec::new(), Vec::new());
    }

    // IndexSwap mode: preserve exact indices on indexed images
    if mode == PaletteApplyMode::IndexSwap {
        if let Some(src_indices) = decoded.indexed.as_deref() {
            if src_indices.len() == pixel_count {
                let indices = src_indices.to_vec();
                let mut rgba = Vec::with_capacity(pixel_count * 4);
                for &idx in &indices {
                    if idx == 0 && treat_index0_transparent {
                        rgba.extend_from_slice(&[0, 0, 0, 0]);
                    } else {
                        let [r, g, b] = target_pal[idx as usize];
                        rgba.extend_from_slice(&[r, g, b, 255]);
                    }
                }
                return (indices, rgba);
            }
        }
    }

    let effective_mode = match mode {
        PaletteApplyMode::IndexSwap => PaletteApplyMode::Exact3dNeighborhood,
        other => other,
    };

    let skip_index0 = decoded.info.has_alpha || treat_index0_transparent;
    let mut allowed: Vec<u8> = Vec::with_capacity(256);
    for idx in 0u16..256 {
        if idx == 0 && skip_index0 {
            continue;
        }
        if protect_remap_band && (16..=31).contains(&idx) {
            continue;
        }
        allowed.push(idx as u8);
    }

    // Build fast per-pixel transparency mask (all false when !skip_index0)
    let src_indexed = decoded.indexed.as_deref().filter(|v| v.len() == pixel_count);
    let transparent_mask: Vec<bool> = if skip_index0 {
        let mut mask = vec![false; pixel_count];
        for p in 0..pixel_count {
            let alpha = decoded.rgba[p * 4 + 3];
            let idx0_trans = treat_index0_transparent
                && src_indexed.map_or(false, |idxs| idxs[p] == 0);
            if alpha < 128 || idx0_trans {
                mask[p] = true;
            }
        }
        mask
    } else {
        vec![false; pixel_count]
    };

    let indices = match effective_mode {
        PaletteApplyMode::Exact3dNeighborhood => quantize_exact_3d_neighborhood(
            &decoded.rgba,
            w,
            h,
            &transparent_mask,
            target_pal,
            &allowed,
        ),
        PaletteApplyMode::PerceptualRedmean => {
            quantize_redmean(&decoded.rgba, pixel_count, &transparent_mask, target_pal, &allowed)
        }
        PaletteApplyMode::RedmeanDither => quantize_redmean_dither(
            &decoded.rgba,
            w,
            h,
            &transparent_mask,
            target_pal,
            &allowed,
        ),
        PaletteApplyMode::IndexSwap => unreachable!(),
    };

    let mut preview_rgba = Vec::with_capacity(pixel_count * 4);
    for (p, &idx) in indices.iter().enumerate() {
        if skip_index0 && transparent_mask[p] {
            preview_rgba.extend_from_slice(&[0, 0, 0, 0]);
        } else {
            let [r, g, b] = target_pal[idx as usize];
            preview_rgba.extend_from_slice(&[r, g, b, 255]);
        }
    }

    (indices, preview_rgba)
}

fn find_exact_or_min_euclid(
    rgb: [u8; 3],
    target_pal: &[[u8; 3]; 256],
    allowed: &[u8],
) -> ExactLookup {
    // Exact 8-bit match
    for &idx in allowed {
        if target_pal[idx as usize] == rgb {
            return ExactLookup::Single(idx);
        }
    }

    // Exact 6-bit (& 0xFC) match
    let r6 = rgb[0] & 0xFC;
    let g6 = rgb[1] & 0xFC;
    let b6 = rgb[2] & 0xFC;
    let mut best_6bit_dist = u32::MAX;
    let mut best_6bit: Vec<u8> = Vec::new();
    for &idx in allowed {
        let p = target_pal[idx as usize];
        if (p[0] & 0xFC) == r6 && (p[1] & 0xFC) == g6 && (p[2] & 0xFC) == b6 {
            let d = rgb_sq_dist(rgb, p);
            if d < best_6bit_dist {
                best_6bit_dist = d;
                best_6bit.clear();
                best_6bit.push(idx);
            } else if d == best_6bit_dist {
                best_6bit.push(idx);
            }
        }
    }
    if !best_6bit.is_empty() {
        return if best_6bit.len() == 1 {
            ExactLookup::Single(best_6bit[0])
        } else {
            ExactLookup::Tied(best_6bit)
        };
    }

    // Minimum squared 3D RGB Euclidean distance
    let mut min_dist = u32::MAX;
    let mut tied: Vec<u8> = Vec::new();
    for &idx in allowed {
        let d = rgb_sq_dist(rgb, target_pal[idx as usize]);
        if d < min_dist {
            min_dist = d;
            tied.clear();
            tied.push(idx);
        } else if d == min_dist {
            tied.push(idx);
        }
    }

    if tied.len() == 1 {
        ExactLookup::Single(tied[0])
    } else {
        ExactLookup::Tied(tied)
    }
}

fn break_exact_tie_3x3(
    candidates: &[u8],
    rgba: &[u8],
    w: usize,
    h: usize,
    x: usize,
    y: usize,
    transparent_mask: &[bool],
    target_pal: &[[u8; 3]; 256],
) -> u8 {
    // Collect opaque neighbor pixels in the 3x3 window around (x, y)
    let mut neighbors: [[u8; 3]; 8] = [[0; 3]; 8];
    let mut n_count = 0usize;

    let y_start = y.saturating_sub(1);
    let y_end = (y + 1).min(h - 1);
    let x_start = x.saturating_sub(1);
    let x_end = (x + 1).min(w - 1);

    for ny in y_start..=y_end {
        for nx in x_start..=x_end {
            if nx == x && ny == y {
                continue;
            }
            let np = ny * w + nx;
            if transparent_mask[np] {
                continue;
            }
            neighbors[n_count] = [rgba[np * 4], rgba[np * 4 + 1], rgba[np * 4 + 2]];
            n_count += 1;
        }
    }

    // Tie-breaker A: 3x3 neighborhood Euclidean sum
    let mut narrowed: Vec<u8> = Vec::with_capacity(candidates.len());
    if n_count > 0 {
        let mut min_sum = f64::INFINITY;
        for &idx in candidates {
            let p = target_pal[idx as usize];
            let mut sum = 0.0f64;
            for nb in &neighbors[..n_count] {
                sum += (rgb_sq_dist(*nb, p) as f64).sqrt();
            }
            if sum + 1e-9 < min_sum {
                min_sum = sum;
                narrowed.clear();
                narrowed.push(idx);
            } else if (sum - min_sum).abs() <= 1e-9 {
                narrowed.push(idx);
            }
        }
    } else {
        narrowed.extend_from_slice(candidates);
    }

    if narrowed.len() == 1 {
        return narrowed[0];
    }

    // Tie-breaker B: 3x3 neighborhood luminance (>= 221.7025033688163 -> brighter, else darker)
    let avg_lum = if n_count > 0 {
        let sum_lum: f64 = neighbors[..n_count].iter().map(|&c| rgb_norm(c)).sum();
        sum_lum / (n_count as f64)
    } else {
        let cp = y * w + x;
        rgb_norm([rgba[cp * 4], rgba[cp * 4 + 1], rgba[cp * 4 + 2]])
    };

    let prefer_brighter = avg_lum >= NEIGHBORHOOD_LUMINANCE_THRESHOLD;
    let mut best_idx = narrowed[0];
    let mut best_norm_sq = rgb_norm_sq(target_pal[best_idx as usize]);

    for &idx in &narrowed[1..] {
        let nsq = rgb_norm_sq(target_pal[idx as usize]);
        if (prefer_brighter && nsq > best_norm_sq) || (!prefer_brighter && nsq < best_norm_sq) {
            best_norm_sq = nsq;
            best_idx = idx;
        }
    }

    best_idx
}

fn quantize_exact_3d_neighborhood(
    rgba: &[u8],
    w: usize,
    h: usize,
    transparent_mask: &[bool],
    target_pal: &[[u8; 3]; 256],
    allowed: &[u8],
) -> Vec<u8> {
    let pixel_count = w * h;
    let mut indices = vec![0u8; pixel_count];
    let mut cache: HashMap<u32, ExactLookup> = HashMap::with_capacity(1024);

    for y in 0..h {
        let row_off = y * w;
        for x in 0..w {
            let p = row_off + x;
            if transparent_mask[p] {
                indices[p] = 0;
                continue;
            }
            let r = rgba[p * 4];
            let g = rgba[p * 4 + 1];
            let b = rgba[p * 4 + 2];
            let key = ((r as u32) << 16) | ((g as u32) << 8) | (b as u32);

            let lookup = cache
                .entry(key)
                .or_insert_with(|| find_exact_or_min_euclid([r, g, b], target_pal, allowed));

            indices[p] = match lookup {
                ExactLookup::Single(idx) => *idx,
                ExactLookup::Tied(cands) => break_exact_tie_3x3(
                    cands,
                    rgba,
                    w,
                    h,
                    x,
                    y,
                    transparent_mask,
                    target_pal,
                ),
            };
        }
    }

    indices
}

#[inline]
fn find_best_redmean(
    r: u8,
    g: u8,
    b: u8,
    target_pal: &[[u8; 3]; 256],
    allowed: &[u8],
    cache: &mut HashMap<u32, u8>,
) -> u8 {
    let key = ((r as u32) << 16) | ((g as u32) << 8) | (b as u32);
    if let Some(&cached) = cache.get(&key) {
        return cached;
    }

    let r1 = r as i32;
    let g1 = g as i32;
    let b1 = b as i32;
    let mut best_idx = allowed[0];
    let mut best_dist = i64::MAX;

    for &idx in allowed {
        let p = target_pal[idx as usize];
        let d = redmean_distance(r1, g1, b1, p[0] as i32, p[1] as i32, p[2] as i32);
        if d < best_dist {
            best_dist = d;
            best_idx = idx;
            if d == 0 {
                break;
            }
        }
    }

    cache.insert(key, best_idx);
    best_idx
}

fn quantize_redmean(
    rgba: &[u8],
    pixel_count: usize,
    transparent_mask: &[bool],
    target_pal: &[[u8; 3]; 256],
    allowed: &[u8],
) -> Vec<u8> {
    let mut indices = vec![0u8; pixel_count];
    let mut cache: HashMap<u32, u8> = HashMap::with_capacity(1024);

    for p in 0..pixel_count {
        if transparent_mask[p] {
            indices[p] = 0;
            continue;
        }
        let r = rgba[p * 4];
        let g = rgba[p * 4 + 1];
        let b = rgba[p * 4 + 2];
        indices[p] = find_best_redmean(r, g, b, target_pal, allowed, &mut cache);
    }

    indices
}

fn quantize_redmean_dither(
    rgba: &[u8],
    w: usize,
    h: usize,
    transparent_mask: &[bool],
    target_pal: &[[u8; 3]; 256],
    allowed: &[u8],
) -> Vec<u8> {
    let pixel_count = w * h;
    let mut indices = vec![0u8; pixel_count];
    let mut cache: HashMap<u32, u8> = HashMap::with_capacity(2048);

    let mut err_curr = vec![[0.0f32; 3]; w];
    let mut err_next = vec![[0.0f32; 3]; w];

    for y in 0..h {
        for slot in err_next.iter_mut() {
            *slot = [0.0; 3];
        }

        let left_to_right = (y & 1) == 0;
        let row_off = y * w;

        for step in 0..w {
            let x = if left_to_right { step } else { w - 1 - step };
            let p = row_off + x;

            if transparent_mask[p] {
                indices[p] = 0;
                continue;
            }

            let target_r = (rgba[p * 4] as f32 + err_curr[x][0]).clamp(0.0, 255.0);
            let target_g = (rgba[p * 4 + 1] as f32 + err_curr[x][1]).clamp(0.0, 255.0);
            let target_b = (rgba[p * 4 + 2] as f32 + err_curr[x][2]).clamp(0.0, 255.0);

            let idx = find_best_redmean(
                target_r.round() as u8,
                target_g.round() as u8,
                target_b.round() as u8,
                target_pal,
                allowed,
                &mut cache,
            );
            indices[p] = idx;

            let chosen = target_pal[idx as usize];
            let er = target_r - chosen[0] as f32;
            let eg = target_g - chosen[1] as f32;
            let eb = target_b - chosen[2] as f32;

            let dir: isize = if left_to_right { 1 } else { -1 };

            // Same row forward: 7/16
            let nx_fwd = x as isize + dir;
            if nx_fwd >= 0 && (nx_fwd as usize) < w {
                let ux = nx_fwd as usize;
                if !transparent_mask[row_off + ux] {
                    err_curr[ux][0] += er * (7.0 / 16.0);
                    err_curr[ux][1] += eg * (7.0 / 16.0);
                    err_curr[ux][2] += eb * (7.0 / 16.0);
                }
            }

            // Next row: 3/16 (back), 5/16 (center), 1/16 (forward)
            if y + 1 < h {
                let next_row_off = (y + 1) * w;

                let nx_back = x as isize - dir;
                if nx_back >= 0 && (nx_back as usize) < w {
                    let ux = nx_back as usize;
                    if !transparent_mask[next_row_off + ux] {
                        err_next[ux][0] += er * (3.0 / 16.0);
                        err_next[ux][1] += eg * (3.0 / 16.0);
                        err_next[ux][2] += eb * (3.0 / 16.0);
                    }
                }

                if !transparent_mask[next_row_off + x] {
                    err_next[x][0] += er * (5.0 / 16.0);
                    err_next[x][1] += eg * (5.0 / 16.0);
                    err_next[x][2] += eb * (5.0 / 16.0);
                }

                if nx_fwd >= 0 && (nx_fwd as usize) < w {
                    let ux = nx_fwd as usize;
                    if !transparent_mask[next_row_off + ux] {
                        err_next[ux][0] += er * (1.0 / 16.0);
                        err_next[ux][1] += eg * (1.0 / 16.0);
                        err_next[ux][2] += eb * (1.0 / 16.0);
                    }
                }
            }
        }

        std::mem::swap(&mut err_curr, &mut err_next);
    }

    indices
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::ImageInfo;

    fn make_image(w: u32, h: u32, pixels: &[[u8; 4]], has_alpha: bool) -> DecodedImage {
        let mut rgba = Vec::with_capacity(pixels.len() * 4);
        for p in pixels {
            rgba.extend_from_slice(p);
        }
        DecodedImage {
            info: ImageInfo {
                format: "PNG".to_string(),
                width: w,
                height: h,
                is_indexed: false,
                has_alpha,
                has_embedded_palette: false,
                unique_colors: None,
                bpp: if has_alpha { 32 } else { 24 },
                is_svg: false,
                svg_text: None,
            },
            rgba,
            indexed: None,
            palette: None,
        }
    }

    #[test]
    fn index_zero_opaque_vs_transparent_toggle() {
        let mut pal = [[128u8, 128, 128]; 256];
        pal[0] = [255, 0, 0]; // pure red at index 0
        pal[1] = [250, 0, 0]; // slightly darker red at index 1

        let img = make_image(1, 1, &[[255, 0, 0, 255]], false);

        // Opaque image + treat_index0_transparent=false -> index 0 MUST be allowed!
        let (idx_opaque, rgba_opaque) = apply_palette(
            &img,
            &pal,
            PaletteApplyMode::Exact3dNeighborhood,
            false,
            false,
        );
        assert_eq!(idx_opaque, vec![0]);
        assert_eq!(rgba_opaque, vec![255, 0, 0, 255]);

        // With treat_index0_transparent=true -> index 0 MUST be skipped for opaque pixel!
        let (idx_trans, rgba_trans) = apply_palette(
            &img,
            &pal,
            PaletteApplyMode::Exact3dNeighborhood,
            true,
            false,
        );
        assert_eq!(idx_trans, vec![1]);
        assert_eq!(rgba_trans, vec![250, 0, 0, 255]);
    }

    #[test]
    fn remap_band_protection_skips_16_to_31() {
        let mut pal = [[0u8, 0, 0]; 256];
        for i in 16..=31 {
            pal[i] = [255, 0, 0];
        }
        pal[40] = [240, 10, 10];

        let img = make_image(1, 1, &[[255, 0, 0, 255]], false);

        // Unprotected -> picks index 16
        let (idx_unprot, _) = apply_palette(
            &img,
            &pal,
            PaletteApplyMode::Exact3dNeighborhood,
            false,
            false,
        );
        assert_eq!(idx_unprot, vec![16]);

        // Protected -> skips 16..=31 and picks index 40
        let (idx_prot, _) = apply_palette(
            &img,
            &pal,
            PaletteApplyMode::Exact3dNeighborhood,
            false,
            true,
        );
        assert_eq!(idx_prot, vec![40]);

        // Also verified for Redmean and RedmeanDither
        let (idx_rm, _) = apply_palette(&img, &pal, PaletteApplyMode::PerceptualRedmean, false, true);
        assert_eq!(idx_rm, vec![40]);
        let (idx_dt, _) = apply_palette(&img, &pal, PaletteApplyMode::RedmeanDither, false, true);
        assert_eq!(idx_dt, vec![40]);
    }

    #[test]
    fn index_swap_preserves_indices_and_toggles_alpha() {
        let mut src_pal = [[0u8; 3]; 256];
        src_pal[0] = [0, 0, 0];
        src_pal[5] = [10, 20, 30];

        let mut dst_pal = [[0u8; 3]; 256];
        dst_pal[0] = [11, 22, 33];
        dst_pal[5] = [200, 150, 100];

        let decoded = DecodedImage {
            info: ImageInfo {
                format: "PCX".to_string(),
                width: 2,
                height: 1,
                is_indexed: true,
                has_alpha: false,
                has_embedded_palette: true,
                unique_colors: Some(2),
                bpp: 8,
                is_svg: false,
                svg_text: None,
            },
            rgba: vec![0, 0, 0, 255, 10, 20, 30, 255],
            indexed: Some(vec![0, 5]),
            palette: Some(src_pal),
        };

        let (idx_a, rgba_a) = apply_palette(&decoded, &dst_pal, PaletteApplyMode::IndexSwap, false, true);
        assert_eq!(idx_a, vec![0, 5]);
        assert_eq!(rgba_a, vec![11, 22, 33, 255, 200, 150, 100, 255]);

        let (idx_b, rgba_b) = apply_palette(&decoded, &dst_pal, PaletteApplyMode::IndexSwap, true, true);
        assert_eq!(idx_b, vec![0, 5]);
        assert_eq!(rgba_b, vec![0, 0, 0, 0, 200, 150, 100, 255]);
    }

    #[test]
    fn exact3d_neighborhood_luminance_tiebreaker() {
        // Two equidistant colors around (128, 128, 128):
        // dark candidate (108, 108, 108) and bright candidate (148, 148, 148)
        let mut pal = [[0u8, 255, 0]; 256];
        pal[1] = [108, 108, 108]; // darker
        pal[2] = [148, 148, 148]; // brighter

        // 3x3 image where all 8 neighbors are pure black (0,0,0) -> closer to darker candidate!
        let dark_pixels = [
            [0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255],
            [0, 0, 0, 255], [128, 128, 128, 255], [0, 0, 0, 255],
            [0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255],
        ];
        let dark_img = make_image(3, 3, &dark_pixels, false);
        let (idx_dark, _) = apply_palette(&dark_img, &pal, PaletteApplyMode::Exact3dNeighborhood, true, false);
        assert_eq!(idx_dark[4], 1);

        // 3x3 image where all 8 neighbors are pure white (255,255,255) -> closer to brighter candidate!
        let bright_pixels = [
            [255, 255, 255, 255], [255, 255, 255, 255], [255, 255, 255, 255],
            [255, 255, 255, 255], [128, 128, 128, 255], [255, 255, 255, 255],
            [255, 255, 255, 255], [255, 255, 255, 255], [255, 255, 255, 255],
        ];
        let bright_img = make_image(3, 3, &bright_pixels, false);
        let (idx_bright, _) = apply_palette(&bright_img, &pal, PaletteApplyMode::Exact3dNeighborhood, true, false);
        assert_eq!(idx_bright[4], 2);

        // Pure luminance threshold test when neighbors are equidistant from both candidates:
        // Place candidates (109, 109, 109) and (149, 149, 149) with neighbors all equal to (129, 129, 129):
        // norm(129, 129, 129) = 223.4345... >= 221.7025033688163 -> picks brighter (index 2)!
        let mut pal_bright = [[0u8, 255, 0]; 256];
        pal_bright[1] = [109, 109, 109];
        pal_bright[2] = [149, 149, 149];
        let mid_bright = [[129, 129, 129, 255]; 9];
        let img_mb = make_image(3, 3, &mid_bright, false);
        let (idx_mb, _) = apply_palette(&img_mb, &pal_bright, PaletteApplyMode::Exact3dNeighborhood, true, false);
        assert_eq!(idx_mb[4], 2);

        // Shift center + candidates down -> (127, 127, 127): norm = 219.9704... < 221.7025033688163 -> picks darker (index 1)!
        let mut pal_dark = [[0u8, 255, 0]; 256];
        pal_dark[1] = [107, 107, 107];
        pal_dark[2] = [147, 147, 147];
        let mid_dark = [[127, 127, 127, 255]; 9];
        let img_md = make_image(3, 3, &mid_dark, false);
        let (idx_md, _) = apply_palette(&img_md, &pal_dark, PaletteApplyMode::Exact3dNeighborhood, true, false);
        assert_eq!(idx_md[4], 1);
    }

    #[test]
    fn redmean_dither_skips_transparent_and_diffuses_error() {
        let mut pal = [[0u8; 3]; 256];
        pal[0] = [255, 0, 255];
        pal[1] = [0, 0, 0];
        pal[2] = [255, 255, 255];

        // 4x2 mid-gray image with one transparent pixel at (0,0)
        let mut pixels = vec![[128, 128, 128, 255]; 8];
        pixels[0] = [128, 128, 128, 0];
        let img = make_image(4, 2, &pixels, true);

        let (indices, rgba) = apply_palette(&img, &pal, PaletteApplyMode::RedmeanDither, false, false);
        assert_eq!(indices[0], 0);
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
        // Opaque gray pixels should alternate between black (1) and white (2) due to dithering
        let has_black = indices[1..].contains(&1);
        let has_white = indices[1..].contains(&2);
        assert!(has_black && has_white, "expected dithering to alternate black & white: {indices:?}");
    }
}
