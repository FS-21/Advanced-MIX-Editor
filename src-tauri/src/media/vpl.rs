//! Westwood Voxel Palette Lookup (`.vpl`, e.g. `voxels.vpl`) parser and binary IPC packer.
//!
//! On-disk format:
//! - 16-byte header: `[remap_start: u32, remap_end: u32, section_count: u32, reserved: u32]` (LE)
//! - 768-byte embedded palette (`256 * 3` RGB, auto-detected 6-bit VGA vs 8-bit)
//! - `section_count * 256` bytes of palette index remap tables (section-major)

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::pal::{compress_8bit_to_6bit, expand_6bit_to_8bit};

/// On-disk VPL header size in bytes.
pub const VPL_HEADER_SIZE: usize = 16;
/// On-disk embedded palette size in bytes (`256 * 3`).
pub const VPL_PALETTE_SIZE: usize = 768;
/// Safety upper bound on VPL shading table sections (stock `voxels.vpl` has 32).
pub const VPL_MAX_SECTIONS: usize = 1024;
/// Binary IPC response magic for `read_vpl_binary`.
pub const VPL_WIRE_MAGIC: &[u8; 4] = b"VPL1";

/// Parsed `.vpl` shading lookup document.
#[derive(Debug, Clone)]
pub struct VplDocument {
    pub remap_start: u32,
    pub remap_end: u32,
    pub section_count: u16,
    pub reserved: u32,
    pub is_six_bit: bool,
    pub palette_rgb8: [[u8; 3]; 256],
    /// Flat section-major remap lookup tables: `tables[section * 256 + color_idx]`.
    pub tables: Vec<u8>,
}

/// Parses a Westwood `.vpl` file with strict bounds checking and 6-bit/8-bit palette detection.
pub fn parse_vpl(bytes: &[u8]) -> AmeResult<VplDocument> {
    let min_size = VPL_HEADER_SIZE + VPL_PALETTE_SIZE;
    if bytes.len() < min_size {
        return Err(AmeError::DecodeError(format!(
            "VPL file is too small ({} bytes; minimum header + palette is {min_size} bytes)",
            bytes.len()
        )));
    }

    let remap_start = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let remap_end = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let section_count_u32 = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let reserved = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);

    if section_count_u32 == 0 {
        return Err(AmeError::DecodeError(
            "VPL file declares 0 shading sections".to_string(),
        ));
    }
    let section_count_usize = section_count_u32 as usize;
    if section_count_usize > VPL_MAX_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VPL section count ({section_count_u32}) exceeds safety limit ({VPL_MAX_SECTIONS})"
        )));
    }

    let table_bytes = section_count_usize
        .checked_mul(256)
        .ok_or_else(|| AmeError::DecodeError("VPL table size overflow".to_string()))?;
    let required_bytes = min_size
        .checked_add(table_bytes)
        .ok_or_else(|| AmeError::DecodeError("VPL file size overflow".to_string()))?;
    if bytes.len() < required_bytes {
        return Err(AmeError::DecodeError(format!(
            "VPL file is truncated ({} bytes; expected at least {required_bytes} bytes for {section_count_u32} sections)",
            bytes.len()
        )));
    }

    let pal_slice = &bytes[VPL_HEADER_SIZE..min_size];
    let is_six_bit = pal_slice.iter().all(|&b| b <= 63);
    let mut palette_rgb8 = [[0u8; 3]; 256];
    for (i, chunk) in pal_slice.chunks_exact(3).enumerate() {
        palette_rgb8[i] = if is_six_bit {
            [
                expand_6bit_to_8bit(chunk[0]),
                expand_6bit_to_8bit(chunk[1]),
                expand_6bit_to_8bit(chunk[2]),
            ]
        } else {
            [chunk[0], chunk[1], chunk[2]]
        };
    }

    let tables = bytes[min_size..required_bytes].to_vec();

    Ok(VplDocument {
        remap_start,
        remap_end,
        section_count: section_count_u32 as u16,
        reserved,
        is_six_bit,
        palette_rgb8,
        tables,
    })
}

/// Packs a [`VplDocument`] into the compact `VPL1` binary IPC format:
/// - 16-byte LE header: `b"VPL1"`, `remap_start: u32`, `remap_end: u32`,
///   `section_count: u16`, `is_six_bit: u8`, `pad: u8`
/// - 768 bytes RGB8 palette (`256 * 3`)
/// - `section_count * 256` bytes remap lookup tables
pub fn pack_vpl_binary(doc: &VplDocument) -> Vec<u8> {
    let expected_tables = (doc.section_count as usize) * 256;
    let mut out = Vec::with_capacity(16 + VPL_PALETTE_SIZE + expected_tables);
    out.extend_from_slice(VPL_WIRE_MAGIC);
    out.extend_from_slice(&doc.remap_start.to_le_bytes());
    out.extend_from_slice(&doc.remap_end.to_le_bytes());
    out.extend_from_slice(&doc.section_count.to_le_bytes());
    out.push(if doc.is_six_bit { 1 } else { 0 });
    out.push(0u8);

    for [r, g, b] in &doc.palette_rgb8 {
        out.push(*r);
        out.push(*g);
        out.push(*b);
    }

    if doc.tables.len() >= expected_tables {
        out.extend_from_slice(&doc.tables[..expected_tables]);
    } else {
        out.extend_from_slice(&doc.tables);
        out.resize(16 + VPL_PALETTE_SIZE + expected_tables, 0);
    }
    out
}

/// Serializes a [`VplDocument`] back to on-disk `.vpl` bytes.
pub fn write_vpl(doc: &VplDocument) -> Vec<u8> {
    let expected_tables = (doc.section_count as usize) * 256;
    let mut out = Vec::with_capacity(VPL_HEADER_SIZE + VPL_PALETTE_SIZE + expected_tables);
    out.extend_from_slice(&doc.remap_start.to_le_bytes());
    out.extend_from_slice(&doc.remap_end.to_le_bytes());
    out.extend_from_slice(&(doc.section_count as u32).to_le_bytes());
    out.extend_from_slice(&doc.reserved.to_le_bytes());

    for [r, g, b] in &doc.palette_rgb8 {
        if doc.is_six_bit {
            out.push(compress_8bit_to_6bit(*r));
            out.push(compress_8bit_to_6bit(*g));
            out.push(compress_8bit_to_6bit(*b));
        } else {
            out.push(*r);
            out.push(*g);
            out.push(*b);
        }
    }

    if doc.tables.len() >= expected_tables {
        out.extend_from_slice(&doc.tables[..expected_tables]);
    } else {
        out.extend_from_slice(&doc.tables);
        out.resize(VPL_HEADER_SIZE + VPL_PALETTE_SIZE + expected_tables, 0);
    }
    out
}

/// Distance metric used when matching scaled RGB values to palette indices.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VplDistanceMetric {
    /// Perceptual Redmean weighted squared RGB distance.
    #[default]
    Redmean,
    /// Unweighted Euclidean squared RGB distance.
    Rgb,
}

/// Built-in shading curve presets for creating new `.vpl` lookup files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VplPreset {
    #[serde(alias = "vanillaRa2")]
    VanillaRa2,
    #[serde(alias = "highContrast")]
    HighContrast,
    #[serde(alias = "brightMatte")]
    BrightMatte,
    #[serde(alias = "metallicGloss")]
    MetallicGloss,
    #[serde(alias = "unlitGlow")]
    UnlitGlow,
    Identity,
}

impl VplPreset {
    /// Parses a preset identifier (`"vanilla_ra2"`, `"high_contrast"`, `"bright_matte"`,
    /// `"metallic_gloss"`, `"unlit_glow"`, or `"identity"`).
    pub fn parse_str(raw: &str) -> AmeResult<Self> {
        let norm: String = raw
            .trim()
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .map(|c| if c == '-' { '_' } else { c.to_ascii_lowercase() })
            .collect();
        match norm.as_str() {
            "vanilla_ra2" | "vanillara2" => Ok(VplPreset::VanillaRa2),
            "high_contrast" | "highcontrast" => Ok(VplPreset::HighContrast),
            "bright_matte" | "brightmatte" => Ok(VplPreset::BrightMatte),
            "metallic_gloss" | "metallicgloss" => Ok(VplPreset::MetallicGloss),
            "unlit_glow" | "unlitglow" => Ok(VplPreset::UnlitGlow),
            "identity" => Ok(VplPreset::Identity),
            _ => Err(AmeError::DecodeError(format!(
                "Unsupported VPL preset: '{}'. Expected vanilla_ra2, high_contrast, bright_matte, metallic_gloss, unlit_glow, or identity.",
                raw.trim()
            ))),
        }
    }

    /// Returns `(ambient, diffuse, specular)` curve parameters, or `None` for exact identity.
    #[inline]
    pub fn curve_params(self) -> Option<(f64, f64, f64)> {
        match self {
            VplPreset::VanillaRa2 => Some((0.6, 0.8, 1.2)),
            VplPreset::HighContrast => Some((0.35, 0.95, 1.5)),
            VplPreset::BrightMatte => Some((0.75, 0.75, 0.35)),
            VplPreset::MetallicGloss => Some((0.45, 0.85, 1.8)),
            VplPreset::UnlitGlow => Some((1.0, 0.0, 0.0)),
            VplPreset::Identity => None,
        }
    }
}

/// Lighting curve and target-mask specification for a contiguous palette index range (`start..=end`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VplColorSetSpec {
    pub start: u8,
    pub end: u8,
    #[serde(default)]
    pub ambient: f64,
    #[serde(default)]
    pub diffuse: f64,
    #[serde(default)]
    pub specular: f64,
    #[serde(default)]
    pub self_restricted: bool,
    #[serde(default)]
    pub allowed_mask: Option<Vec<bool>>,
    #[serde(default)]
    pub distance_metric: Option<VplDistanceMetric>,
    #[serde(default)]
    pub custom_curve: Option<Vec<f64>>,
}

/// Allocates identity shading tables (`tables[s * 256 + i] = i`) for `section_count` sections.
pub fn identity_vpl_tables(section_count: usize) -> Vec<u8> {
    let mut tables = Vec::with_capacity(section_count.saturating_mul(256));
    for _ in 0..section_count {
        for idx in 0u8..=255u8 {
            tables.push(idx);
        }
    }
    tables
}

/// Evaluates the piecewise voxel lighting intensity curve at `section_idx` out of `section_count`.
#[inline]
pub fn compute_vpl_section_effector(
    section_idx: usize,
    section_count: usize,
    ambient: f64,
    diffuse: f64,
    specular: f64,
) -> f64 {
    if section_count == 0 {
        return ambient;
    }
    let f = section_idx as f64 / (section_count as f64 / 2.0);
    if f < 1.0 {
        ambient + f * diffuse
    } else {
        ambient + diffuse + (f - 1.0) * (diffuse + specular)
    }
}

/// Computes integer perceptual Redmean squared distance between two RGB8 colors.
#[inline]
pub fn redmean_distance_sq(a: [u8; 3], b: [u8; 3]) -> u64 {
    let rmean = (a[0] as i64 + b[0] as i64) >> 1;
    let dr = a[0] as i64 - b[0] as i64;
    let dg = a[1] as i64 - b[1] as i64;
    let db = a[2] as i64 - b[2] as i64;
    let r_term = ((512 + rmean) * dr * dr) >> 8;
    let g_term = 4 * dg * dg;
    let b_term = ((767 - rmean) * db * db) >> 8;
    (r_term + g_term + b_term) as u64
}

/// Computes unweighted Euclidean squared distance between two RGB8 colors.
#[inline]
pub fn rgb_distance_sq(a: [u8; 3], b: [u8; 3]) -> u64 {
    let dr = a[0] as i64 - b[0] as i64;
    let dg = a[1] as i64 - b[1] as i64;
    let db = a[2] as i64 - b[2] as i64;
    (dr * dr + dg * dg + db * db) as u64
}

#[inline]
fn scale_rgb_by_effector(rgb: [u8; 3], effector: f64) -> [u8; 3] {
    let e = if effector.is_finite() {
        effector.max(0.0)
    } else {
        0.0
    };
    [
        (rgb[0] as f64 * e).round().clamp(0.0, 255.0) as u8,
        (rgb[1] as f64 * e).round().clamp(0.0, 255.0) as u8,
        (rgb[2] as f64 * e).round().clamp(0.0, 255.0) as u8,
    ]
}

fn find_nearest_palette_index(
    palette_rgb8: &[[u8; 3]; 256],
    target_rgb: [u8; 3],
    candidates: &[u8],
    prefer_idx: u8,
    metric: VplDistanceMetric,
) -> u8 {
    let mut best_idx = candidates[0];
    let mut best_dist = u64::MAX;
    for &cand in candidates {
        let pal_rgb = palette_rgb8[cand as usize];
        let dist = match metric {
            VplDistanceMetric::Redmean => redmean_distance_sq(target_rgb, pal_rgb),
            VplDistanceMetric::Rgb => rgb_distance_sq(target_rgb, pal_rgb),
        };
        if dist < best_dist || (dist == best_dist && cand == prefer_idx) {
            best_dist = dist;
            best_idx = cand;
        }
    }
    best_idx
}

/// Applies one or more [`VplColorSetSpec`] lighting curves sequentially into `tables`.
///
/// Candidate lookups search `1..=255` (filtered by `self_restricted` and `allowed_mask`) so
/// opaque palette entries never remap into transparent index `0`. Source index `0` stays `0`
/// unless explicitly excluded from `0` by keeping it untouched (`0 -> 0` safe by default).
pub fn apply_vpl_color_sets(
    palette_rgb8: &[[u8; 3]; 256],
    section_count: usize,
    tables: &mut [u8],
    color_sets: &[VplColorSetSpec],
) -> AmeResult<()> {
    if section_count == 0 || section_count > VPL_MAX_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VPL section count ({section_count}) must be between 1 and {VPL_MAX_SECTIONS}."
        )));
    }
    let expected_len = section_count
        .checked_mul(256)
        .ok_or_else(|| AmeError::DecodeError("VPL table size overflow.".to_string()))?;
    if tables.len() != expected_len {
        return Err(AmeError::DecodeError(format!(
            "VPL table length mismatch: got {} bytes, expected {expected_len} for {section_count} sections.",
            tables.len()
        )));
    }

    for (set_idx, spec) in color_sets.iter().enumerate() {
        if spec.start > spec.end {
            return Err(AmeError::DecodeError(format!(
                "VPL color set {set_idx}: start index ({}) exceeds end index ({}).",
                spec.start, spec.end
            )));
        }
        if !spec.ambient.is_finite() || !spec.diffuse.is_finite() || !spec.specular.is_finite() {
            return Err(AmeError::DecodeError(format!(
                "VPL color set {set_idx}: ambient, diffuse, and specular values must be finite."
            )));
        }
        if let Some(ref mask) = spec.allowed_mask {
            if mask.len() != 256 {
                return Err(AmeError::DecodeError(format!(
                    "VPL color set {set_idx}: allowedMask must contain exactly 256 entries (got {}).",
                    mask.len()
                )));
            }
        }
        if let Some(ref curve) = spec.custom_curve {
            if curve.len() != section_count {
                return Err(AmeError::DecodeError(format!(
                    "VPL color set {set_idx}: customCurve length ({}) must equal sectionCount ({section_count}).",
                    curve.len()
                )));
            }
            if curve.iter().any(|v| !v.is_finite()) {
                return Err(AmeError::DecodeError(format!(
                    "VPL color set {set_idx}: customCurve entries must be finite numbers."
                )));
            }
        }
    }

    let mut candidates = Vec::with_capacity(255);
    for spec in color_sets {
        candidates.clear();
        for idx in 1u8..=255u8 {
            if spec.self_restricted && (idx < spec.start || idx > spec.end) {
                continue;
            }
            if let Some(ref mask) = spec.allowed_mask {
                if !mask[idx as usize] {
                    continue;
                }
            }
            candidates.push(idx);
        }

        let metric = spec.distance_metric.unwrap_or_default();
        for section_idx in 0..section_count {
            let row_off = section_idx * 256;
            if spec.start == 0 {
                tables[row_off] = 0;
            }
            if candidates.is_empty() {
                continue;
            }
            let effector = match spec.custom_curve.as_ref() {
                Some(curve) => curve[section_idx],
                None => compute_vpl_section_effector(
                    section_idx,
                    section_count,
                    spec.ambient,
                    spec.diffuse,
                    spec.specular,
                ),
            };
            let first_src = (spec.start as usize).max(1);
            let last_src = spec.end as usize;
            if first_src > last_src {
                continue;
            }
            for src in first_src..=last_src {
                let target_rgb = scale_rgb_by_effector(palette_rgb8[src], effector);
                tables[row_off + src] = find_nearest_palette_index(
                    palette_rgb8,
                    target_rgb,
                    &candidates,
                    src as u8,
                    metric,
                );
            }
        }
    }

    Ok(())
}

/// Generates a complete [`VplDocument`] from `palette_rgb8` and a [`VplPreset`].
///
/// Classic non-identity presets keep the active house remap range (`remap_start..=remap_end`,
/// such as `16..=31`) self-restricted while keeping non-remap colors outside the remap band.
pub fn generate_preset_vpl(
    palette_rgb8: [[u8; 3]; 256],
    preset: VplPreset,
    section_count: u16,
    remap_start: u32,
    remap_end: u32,
    is_six_bit: bool,
) -> AmeResult<VplDocument> {
    let sec_usize = section_count as usize;
    if sec_usize == 0 || sec_usize > VPL_MAX_SECTIONS {
        return Err(AmeError::DecodeError(format!(
            "VPL section count ({section_count}) must be between 1 and {VPL_MAX_SECTIONS}."
        )));
    }

    let mut tables = identity_vpl_tables(sec_usize);
    if let Some((ambient, diffuse, specular)) = preset.curve_params() {
        let mut color_sets = Vec::with_capacity(3);
        let has_remap_band = remap_start <= remap_end && remap_end > 0 && remap_end <= 255;
        if has_remap_band {
            let rs = (remap_start as u8).max(1);
            let re = remap_end as u8;
            let mut non_remap_mask = vec![true; 256];
            non_remap_mask[0] = false;
            for slot in (rs as usize)..=(re as usize) {
                non_remap_mask[slot] = false;
            }
            if rs > 1 {
                color_sets.push(VplColorSetSpec {
                    start: 1,
                    end: rs - 1,
                    ambient,
                    diffuse,
                    specular,
                    self_restricted: false,
                    allowed_mask: Some(non_remap_mask.clone()),
                    distance_metric: Some(VplDistanceMetric::Redmean),
                    custom_curve: None,
                });
            }
            color_sets.push(VplColorSetSpec {
                start: rs,
                end: re,
                ambient,
                diffuse,
                specular,
                self_restricted: true,
                allowed_mask: None,
                distance_metric: Some(VplDistanceMetric::Redmean),
                custom_curve: None,
            });
            if re < 255 {
                color_sets.push(VplColorSetSpec {
                    start: re + 1,
                    end: 255,
                    ambient,
                    diffuse,
                    specular,
                    self_restricted: false,
                    allowed_mask: Some(non_remap_mask),
                    distance_metric: Some(VplDistanceMetric::Redmean),
                    custom_curve: None,
                });
            }
        } else {
            color_sets.push(VplColorSetSpec {
                start: 1,
                end: 255,
                ambient,
                diffuse,
                specular,
                self_restricted: false,
                allowed_mask: None,
                distance_metric: Some(VplDistanceMetric::Redmean),
                custom_curve: None,
            });
        }
        apply_vpl_color_sets(&palette_rgb8, sec_usize, &mut tables, &color_sets)?;
    }

    Ok(VplDocument {
        remap_start,
        remap_end,
        section_count,
        reserved: 0,
        is_six_bit,
        palette_rgb8,
        tables,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_sample_vpl(sections: u32, six_bit: bool) -> Vec<u8> {
        let mut raw = Vec::new();
        raw.extend_from_slice(&16u32.to_le_bytes());
        raw.extend_from_slice(&31u32.to_le_bytes());
        raw.extend_from_slice(&sections.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        for i in 0..256u32 {
            if six_bit {
                raw.push((i % 64) as u8);
                raw.push(((i / 4) % 64) as u8);
                raw.push((63 - (i % 64)) as u8);
            } else {
                raw.push(i as u8);
                raw.push((255 - i) as u8);
                raw.push(((i * 3) % 256) as u8);
            }
        }
        for s in 0..sections {
            for c in 0..256u32 {
                raw.push(((c + s) % 256) as u8);
            }
        }
        raw
    }

    #[test]
    fn parse_and_pack_vpl_6bit_and_8bit() {
        let raw6 = build_sample_vpl(32, true);
        let doc6 = parse_vpl(&raw6).expect("parse 6-bit vpl");
        assert_eq!(doc6.remap_start, 16);
        assert_eq!(doc6.remap_end, 31);
        assert_eq!(doc6.section_count, 32);
        assert!(doc6.is_six_bit);
        assert_eq!(doc6.palette_rgb8[63], [255, 60, 0]);
        assert_eq!(doc6.tables.len(), 32 * 256);
        assert_eq!(doc6.tables[5 * 256 + 10], 15);
        assert_eq!(write_vpl(&doc6), raw6);

        let wire = pack_vpl_binary(&doc6);
        assert_eq!(wire.len(), 16 + 768 + 32 * 256);
        assert_eq!(&wire[0..4], b"VPL1");
        assert_eq!(u32::from_le_bytes([wire[4], wire[5], wire[6], wire[7]]), 16);
        assert_eq!(u32::from_le_bytes([wire[8], wire[9], wire[10], wire[11]]), 31);
        assert_eq!(u16::from_le_bytes([wire[12], wire[13]]), 32);
        assert_eq!(wire[14], 1);
        assert_eq!(wire[15], 0);
        assert_eq!(&wire[16 + 63 * 3..16 + 64 * 3], &[255, 60, 0]);
        assert_eq!(wire[16 + 768 + 5 * 256 + 10], 15);

        let raw8 = build_sample_vpl(4, false);
        let doc8 = parse_vpl(&raw8).expect("parse 8-bit vpl");
        assert!(!doc8.is_six_bit);
        assert_eq!(doc8.palette_rgb8[200], [200, 55, 88]);
        assert_eq!(write_vpl(&doc8), raw8);
    }

    #[test]
    fn reject_truncated_and_invalid_vpl() {
        assert!(parse_vpl(&[0u8; 100]).is_err());
        let zero_sec = build_sample_vpl(0, true);
        assert!(parse_vpl(&zero_sec).is_err());
        let mut trunc = build_sample_vpl(32, true);
        trunc.pop();
        assert!(parse_vpl(&trunc).is_err());
    }

    fn build_test_palette() -> [[u8; 3]; 256] {
        let mut pal = [[0u8; 3]; 256];
        // Transparent slot 0 uses bright magenta to verify non-zero colors never remap into it.
        pal[0] = [255, 0, 255];
        // Indices 1..=15: dark-to-bright neutral grayscale ramp.
        for i in 1..=15usize {
            let v = (i * 17) as u8;
            pal[i] = [v, v, v];
        }
        // Indices 16..=31: house remap red ramp (bright at 16 -> dark at 31, matching classic order).
        for i in 0..16usize {
            let r = (255 - i * 15) as u8;
            let g = (40u8).saturating_sub((i * 2) as u8);
            pal[16 + i] = [r, g, g];
        }
        // Indices 32..=255: varied green/blue/gray gradient.
        for i in 32..=255usize {
            let t = i - 32;
            pal[i] = [
                ((t * 3) % 256) as u8,
                ((t * 5 + 20) % 256) as u8,
                ((t * 7 + 40) % 256) as u8,
            ];
        }
        pal
    }

    #[test]
    fn piecewise_lighting_curve_and_redmean_distance_math() {
        // Vanilla RA2 (0.6, 0.8, 1.2) across 32 sections (midpoint at section 16).
        let e0 = compute_vpl_section_effector(0, 32, 0.6, 0.8, 1.2);
        let e8 = compute_vpl_section_effector(8, 32, 0.6, 0.8, 1.2);
        let e16 = compute_vpl_section_effector(16, 32, 0.6, 0.8, 1.2);
        let e24 = compute_vpl_section_effector(24, 32, 0.6, 0.8, 1.2);
        let e31 = compute_vpl_section_effector(31, 32, 0.6, 0.8, 1.2);
        assert!((e0 - 0.6).abs() < 1e-12);
        assert!((e8 - 1.0).abs() < 1e-12);
        assert!((e16 - 1.4).abs() < 1e-12);
        assert!((e24 - 2.4).abs() < 1e-12);
        assert!((e31 - 3.275).abs() < 1e-12);

        // Exact integer Redmean formula check vs manual computation.
        let a = [200u8, 100, 50];
        let b = [140u8, 130, 90];
        let rmean = (200i64 + 140) >> 1; // 170
        let expected =
            (((512 + rmean) * 60 * 60) >> 8) + 4 * 30 * 30 + (((767 - rmean) * 40 * 40) >> 8);
        assert_eq!(redmean_distance_sq(a, b), expected as u64);
        assert_eq!(redmean_distance_sq(a, b), redmean_distance_sq(b, a));
        assert_eq!(redmean_distance_sq(a, a), 0);
        assert_eq!(rgb_distance_sq(a, b), 60 * 60 + 30 * 30 + 40 * 40);
        assert_eq!(rgb_distance_sq(a, a), 0);
    }

    #[test]
    fn color_sets_respect_self_restriction_allowed_mask_custom_curve_and_slot_zero() {
        let pal = build_test_palette();
        let mut tables = identity_vpl_tables(8);

        // Self-restricted house remap 16..=31 must stay strictly inside 16..=31.
        let remap_spec = VplColorSetSpec {
            start: 16,
            end: 31,
            ambient: 0.35,
            diffuse: 0.95,
            specular: 1.5,
            self_restricted: true,
            allowed_mask: None,
            distance_metric: Some(VplDistanceMetric::Redmean),
            custom_curve: None,
        };
        // Full 0..=15 allowed only into indices 1..=5 using custom curve and Euclidean RGB metric.
        let mut mask = vec![false; 256];
        mask[0] = true; // Must still never be selected as a target for opaque indices.
        for slot in 1..=5 {
            mask[slot] = true;
        }
        let custom_spec = VplColorSetSpec {
            start: 0,
            end: 15,
            ambient: 0.0,
            diffuse: 0.0,
            specular: 0.0,
            self_restricted: false,
            allowed_mask: Some(mask),
            distance_metric: Some(VplDistanceMetric::Rgb),
            custom_curve: Some(vec![0.1, 0.3, 0.5, 0.8, 1.0, 1.2, 1.5, 2.0]),
        };

        apply_vpl_color_sets(&pal, 8, &mut tables, &[remap_spec, custom_spec])
            .expect("apply color sets");

        for s in 0..8usize {
            assert_eq!(tables[s * 256], 0, "index 0 must stay 0 in section {s}");
            for idx in 1..=15usize {
                let mapped = tables[s * 256 + idx];
                assert!(
                    (1..=5).contains(&mapped),
                    "index {idx} mapped to {mapped} outside mask 1..=5"
                );
            }
            for idx in 16..=31usize {
                let mapped = tables[s * 256 + idx];
                assert!(
                    (16..=31).contains(&mapped),
                    "remap index {idx} escaped band 16..=31 -> {mapped}"
                );
            }
            // Untouched range 32..=255 remains exact identity.
            for idx in 32..=255usize {
                assert_eq!(tables[s * 256 + idx], idx as u8);
            }
        }

        // Validation guards reject reversed range, wrong mask size, and wrong custom curve size.
        let bad_range = VplColorSetSpec {
            start: 40,
            end: 20,
            ambient: 0.6,
            diffuse: 0.8,
            specular: 1.2,
            self_restricted: false,
            allowed_mask: None,
            distance_metric: None,
            custom_curve: None,
        };
        assert!(apply_vpl_color_sets(&pal, 8, &mut tables, &[bad_range]).is_err());

        let bad_mask = VplColorSetSpec {
            start: 1,
            end: 10,
            ambient: 0.6,
            diffuse: 0.8,
            specular: 1.2,
            self_restricted: false,
            allowed_mask: Some(vec![true; 10]),
            distance_metric: None,
            custom_curve: None,
        };
        assert!(apply_vpl_color_sets(&pal, 8, &mut tables, &[bad_mask]).is_err());

        let bad_curve = VplColorSetSpec {
            start: 1,
            end: 10,
            ambient: 0.6,
            diffuse: 0.8,
            specular: 1.2,
            self_restricted: false,
            allowed_mask: None,
            distance_metric: None,
            custom_curve: Some(vec![1.0; 4]),
        };
        assert!(apply_vpl_color_sets(&pal, 8, &mut tables, &[bad_curve]).is_err());
    }

    #[test]
    fn all_six_presets_generate_preserve_remap_and_roundtrip_on_disk() {
        let pal = build_test_palette();
        let presets = [
            ("vanilla_ra2", VplPreset::VanillaRa2),
            ("high_contrast", VplPreset::HighContrast),
            ("bright_matte", VplPreset::BrightMatte),
            ("metallic_gloss", VplPreset::MetallicGloss),
            ("unlit_glow", VplPreset::UnlitGlow),
            ("identity", VplPreset::Identity),
        ];

        for (name, expected_preset) in presets {
            assert_eq!(VplPreset::parse_str(name).unwrap(), expected_preset);
            let doc = generate_preset_vpl(pal, expected_preset, 32, 16, 31, false)
                .expect("generate preset vpl");
            assert_eq!(doc.section_count, 32);
            assert_eq!(doc.tables.len(), 32 * 256);

            for s in 0..32usize {
                assert_eq!(doc.tables[s * 256], 0);
                for idx in 16..=31usize {
                    let mapped = doc.tables[s * 256 + idx];
                    assert!(
                        (16..=31).contains(&mapped),
                        "preset {name} sec {s}: remap {idx} -> {mapped}"
                    );
                }
                for idx in 1..=255usize {
                    let mapped = doc.tables[s * 256 + idx];
                    assert_ne!(mapped, 0, "preset {name} sec {s}: opaque {idx} -> 0");
                    if !(16..=31).contains(&idx) {
                        assert!(
                            !(16..=31).contains(&mapped),
                            "preset {name} sec {s}: non-remap {idx} leaked into remap {mapped}"
                        );
                    }
                    if matches!(expected_preset, VplPreset::Identity | VplPreset::UnlitGlow) {
                        assert_eq!(mapped, idx as u8, "preset {name} must stay identity");
                    }
                }
            }

            let encoded = write_vpl(&doc);
            let reparsed = parse_vpl(&encoded).expect("roundtrip parse_vpl");
            assert_eq!(reparsed.remap_start, 16);
            assert_eq!(reparsed.remap_end, 31);
            assert_eq!(reparsed.section_count, 32);
            assert!(!reparsed.is_six_bit);
            assert_eq!(reparsed.palette_rgb8, pal);
            assert_eq!(reparsed.tables, doc.tables);
        }

        // 6-bit VGA write/parse roundtrip preserves lookup tables and quantizes RGB cleanly.
        let doc6 = generate_preset_vpl(pal, VplPreset::VanillaRa2, 16, 16, 31, true)
            .expect("generate 6-bit vpl");
        let reparsed6 = parse_vpl(&write_vpl(&doc6)).expect("reparse 6-bit vpl");
        assert!(reparsed6.is_six_bit);
        assert_eq!(reparsed6.tables, doc6.tables);

        assert!(VplPreset::parse_str("unknown_preset").is_err());
        assert!(generate_preset_vpl(pal, VplPreset::VanillaRa2, 0, 16, 31, true).is_err());
    }
}
