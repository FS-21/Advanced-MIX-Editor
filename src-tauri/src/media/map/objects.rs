//! Z-buffered HD isometric map object compositor rendering buildings (bibs, anims, upgrades,
//! SHP/VXL turrets), terrain/trees, infantry, vehicles, aircraft (SHP and software VXL),
//! house color remaps (`16..=31`), ground shadows, and deferred alpha-light post-passes.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::{AmeError, AmeResult};
use crate::media::hva::{parse_hva, HvaDocument};
use crate::media::map::parser::{IniDocument, MapDocument, MapLighting};
use crate::media::map::terrain::{
    apply_new_theater_char, build_lit_palette_rgb8, MapAssetSource, MapRenderRequest,
};
use crate::media::map::vxl_soft::{
    apply_engine_hsv_remap, render_vxl_to_raster, VxlRenderParams, VxlSoftRaster,
};
use crate::media::pal::parse_palette;
use crate::media::shp::{detect_and_parse_shp, ShpDocument};
use crate::media::vpl::{parse_vpl, VplDocument};
use crate::media::vxl::{parse_vxl, VxlDocument};

const LEVEL_LEPTONS: i32 = 104;
const MAX_VXL_RASTER_CACHE_ENTRIES: usize = 1024;
const MAX_VXL_RASTER_CACHE_BYTES: usize = 64 * 1024 * 1024;

/// Height above the cell's stored elevation at cell center, in half-levels (`0`, `1`, or `2`).
const RAMP_HALF_LEVELS: [i32; 21] = [
    0, // 0: flat
    1, 1, 1, 1, // 1..=4: single-direction slopes
    0, 0, 0, 0, // 5..=8: opposing corner pairs (cancel at center)
    2, 2, 2, 2, // 9..=12: raised corner pairs
    2, 2, 2, 2, // 13..=16: double-height variants
    1, 1, 1, 1, // 17..=20: flat-topped halves
];

const BUILDING_ANIM_SLOTS: [&str; 6] = [
    "IdleAnim",
    "SuperAnim",
    "ActiveAnimFour",
    "ActiveAnimThree",
    "ActiveAnimTwo",
    "ActiveAnim",
];

/// Counters returned by [`render_map_objects`] and merged into `MapRenderStats`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ObjectRenderCounts {
    pub rendered_buildings: usize,
    pub rendered_terrain_objects: usize,
    pub rendered_units: usize,
    pub rendered_infantry: usize,
    pub rendered_aircraft: usize,
    pub missing_objects: usize,
}

/// Shared rendering context passed from `terrain.rs` into the object compositor.
pub struct ObjectCanvas<'a> {
    pub rgba: &'a mut [u8],
    pub zbuf: &'a mut [i16],
    pub buf_w: i32,
    pub buf_h: i32,
    pub crop_left: i32,
    pub crop_top: i32,
    pub crop_width: u32,
    pub crop_height: u32,
    pub step: i32,
    pub tile_w: i32,
    pub tile_h: i32,
    pub engine: &'a str,
    pub extension: &'a str,
    pub new_theater_char: char,
    pub lighting: MapLighting,
    pub apply_lighting: bool,
    pub iso_rgb6: &'a [[u8; 3]; 256],
    pub unit_rgb6: &'a [[u8; 3]; 256],
    pub anim_rgb6: &'a [[u8; 3]; 256],
    pub ramp_by_cell: &'a HashMap<(u16, u16), u8>,
}

/// Computes vertical pixel lift for an object standing on the center of a sloped cell.
#[inline]
pub fn ramp_pixel_lift(ramp_type: u8, cell_height: u8, tile_w: i32, is_ra2_family: bool) -> i32 {
    let idx = ramp_type as usize;
    if idx == 0 || idx >= RAMP_HALF_LEVELS.len() {
        return 0;
    }
    let half = RAMP_HALF_LEVELS[idx];
    if half == 0 {
        return 0;
    }
    let z_px = |leptons: i32| -> i32 {
        let per_lepton =
            (std::f64::consts::PI / 3.0).sin() * (tile_w as f64) / (256.0 * std::f64::consts::SQRT_2);
        let fudge_above = if is_ra2_family {
            7 * LEVEL_LEPTONS
        } else {
            9 * LEVEL_LEPTONS
        };
        let fudge = if leptons >= fudge_above { 1.0 } else { 0.0 };
        ((leptons as f64) * per_lepton + fudge + 0.5) as i32
    };
    let ground = LEVEL_LEPTONS * (cell_height as i32);
    z_px(ground + half * (LEVEL_LEPTONS / 2)) - z_px(ground)
}

/// Built-in HSV `(0..=255)` fallback colors for common named colors and classic factions.
fn builtin_named_hsv(name: &str) -> Option<[u8; 3]> {
    match name.trim().to_ascii_lowercase().as_str() {
        "gold" | "yellow" | "gdi" | "multi0" => Some([33, 215, 240]),
        "darkred" | "crimson" => Some([0, 235, 175]),
        "red" | "nod" | "russians" | "soviet" | "confederation" | "multi1" => Some([0, 225, 225]),
        "blue" | "darkblue" | "americans" | "allies" | "alliance" | "multi2" => Some([158, 210, 230]),
        "green" | "darkgreen" | "multi3" | "libya" | "mutant" => Some([85, 200, 200]),
        "orange" | "iraq" | "multi4" => Some([20, 235, 240]),
        "lightblue" | "skyblue" | "cyan" | "neonblue" | "french" | "multi5" => Some([138, 175, 240]),
        "purple" | "magenta" | "violet" | "yuricountry" | "yuri" | "multi6" => Some([206, 200, 225]),
        "pink" | "korea" | "multi7" => Some([232, 165, 240]),
        "teal" | "germans" => Some([118, 185, 210]),
        "brown" | "cuba" => Some([18, 180, 145]),
        "british" => Some([148, 150, 215]),
        "cabal" => Some([152, 190, 210]),
        "white" => Some([0, 0, 245]),
        "black" => Some([0, 0, 32]),
        "grey" | "gray" | "lightgrey" | "lightgray" | "darkgrey" | "darkgray" | "neutral"
        | "special" | "civilian" => Some([0, 0, 175]),
        _ => None,
    }
}

fn parse_hsv_triplet(raw: &str) -> Option<[u8; 3]> {
    let mut parts = raw.split(',');
    let h = parts.next()?.trim().parse::<i32>().ok()?.clamp(0, 255) as u8;
    let s = parts.next()?.trim().parse::<i32>().ok()?.clamp(0, 255) as u8;
    let v = parts.next()?.trim().parse::<i32>().ok()?.clamp(0, 255) as u8;
    Some([h, s, v])
}

/// Resolves an owner/house name into `(canonical_key, hsv)` using `[Colors]`, map `[Houses]`,
/// rules country definitions, and classic faction fallbacks.
fn resolve_house_hsv(
    doc: &MapDocument,
    rules: Option<&IniDocument>,
    named_colors: &HashMap<String, [u8; 3]>,
    owner: &str,
) -> (String, [u8; 3]) {
    let key = owner.trim().to_ascii_lowercase();
    if key.is_empty() {
        return ("neutral".to_string(), [0, 0, 175]);
    }

    let lookup_color = |cname: &str| -> Option<[u8; 3]> {
        let cl = cname.trim().to_ascii_lowercase();
        if cl.is_empty() {
            return None;
        }
        named_colors
            .get(&cl)
            .copied()
            .or_else(|| builtin_named_hsv(&cl))
    };

    if let Some(house) = doc
        .houses
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(owner.trim()))
    {
        if let Some(hsv) = lookup_color(&house.color) {
            return (key, hsv);
        }
        if !house.country.is_empty() {
            if let Some(r) = rules {
                if let Some(sec) = r.get_section(&house.country) {
                    if let Some(hsv) = lookup_color(&sec.read_string("Color")) {
                        return (key, hsv);
                    }
                }
            }
            if let Some(hsv) = lookup_color(&house.country) {
                return (key, hsv);
            }
        }
    }

    if let Some(r) = rules {
        if let Some(sec) = r.get_section(owner.trim()) {
            if let Some(hsv) = lookup_color(&sec.read_string("Color")) {
                return (key, hsv);
            }
            let country = sec.read_string("Country");
            if !country.is_empty() {
                if let Some(csec) = r.get_section(&country) {
                    if let Some(hsv) = lookup_color(&csec.read_string("Color")) {
                        return (key, hsv);
                    }
                }
            }
        }
    }

    if let Some(hsv) = lookup_color(&key) {
        return (key, hsv);
    }

    // Deterministic readable hue fallback for custom mod house names.
    let mut hash = 2166136261u32;
    for b in key.bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(16777619);
    }
    (key, [(hash & 0xFF) as u8, 175, 220])
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum PalKind {
    Iso,
    Unit,
    Anim,
    Custom(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PalCacheKey {
    kind: PalKind,
    house_key: String,
    remap: bool,
    z_level: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct VxlCacheKey {
    name: String,
    pal_kind: PalKind,
    direction: u8,
    ramp_type: u8,
    turret_offset_q: i32,
    house_key: String,
    remap: bool,
    z_level: u8,
    shadow: bool,
    shadow_section: usize,
}

struct ObjectAssetCache<'a> {
    vfs: &'a dyn MapAssetSource,
    engine: &'a str,
    extension: &'a str,
    new_theater_char: char,
    shps: HashMap<String, Option<ShpDocument>>,
    vxls: HashMap<String, Option<VxlDocument>>,
    hvas: HashMap<String, Option<HvaDocument>>,
    vpl: Option<VplDocument>,
    custom_pals: HashMap<String, Option<[[u8; 3]; 256]>>,
    lit_pals: HashMap<PalCacheKey, [[u8; 3]; 256]>,
    vxl_rasters: HashMap<VxlCacheKey, Option<Rc<VxlSoftRaster>>>,
    vxl_raster_bytes: usize,
}

impl<'a> ObjectAssetCache<'a> {
    fn new(
        vfs: &'a dyn MapAssetSource,
        engine: &'a str,
        extension: &'a str,
        new_theater_char: char,
    ) -> Self {
        let vpl = vfs
            .read_file("voxels.vpl")
            .and_then(|bytes| parse_vpl(&bytes).ok());
        Self {
            vfs,
            engine,
            extension,
            new_theater_char,
            shps: HashMap::new(),
            vxls: HashMap::new(),
            hvas: HashMap::new(),
            vpl,
            custom_pals: HashMap::new(),
            lit_pals: HashMap::new(),
            vxl_rasters: HashMap::new(),
            vxl_raster_bytes: 0,
        }
    }

    fn load_shp(
        &mut self,
        art_name: &str,
        image_name: &str,
        new_theater: bool,
        prefer_theater_ext: bool,
    ) -> Option<&ShpDocument> {
        let mapped = if new_theater {
            apply_new_theater_char(self.engine, art_name, image_name, self.new_theater_char)
        } else {
            image_name.to_string()
        };
        let key = format!(
            "{}|{}|{}|{}",
            mapped.to_ascii_lowercase(),
            image_name.to_ascii_lowercase(),
            self.extension,
            prefer_theater_ext as u8
        );
        if !self.shps.contains_key(&key) {
            let low = mapped.to_ascii_lowercase();
            let orig = image_name.to_ascii_lowercase();
            let mut cands = Vec::with_capacity(6);
            if low.ends_with(".shp") || low.ends_with(self.extension) {
                cands.push(low.clone());
            } else if prefer_theater_ext {
                cands.push(format!("{low}{}", self.extension));
                cands.push(format!("{low}.shp"));
            } else {
                cands.push(format!("{low}.shp"));
                cands.push(format!("{low}{}", self.extension));
            }
            if orig != low && !orig.is_empty() {
                if prefer_theater_ext {
                    cands.push(format!("{orig}{}", self.extension));
                    cands.push(format!("{orig}.shp"));
                } else {
                    cands.push(format!("{orig}.shp"));
                    cands.push(format!("{orig}{}", self.extension));
                }
            }
            let mut found = None;
            for cand in cands {
                if let Some(bytes) = self.vfs.read_file(&cand) {
                    if let Ok(doc) = detect_and_parse_shp(&bytes) {
                        found = Some(doc);
                        break;
                    }
                }
            }
            self.shps.insert(key.clone(), found);
        }
        self.shps.get(&key).and_then(|o| o.as_ref())
    }

    fn load_custom_pal6(&mut self, pal_stem: &str) -> Option<[[u8; 3]; 256]> {
        let low = pal_stem.trim().to_ascii_lowercase();
        if low.is_empty() {
            return None;
        }
        if !self.custom_pals.contains_key(&low) {
            let ext_code = self.extension.trim_start_matches('.');
            let mut cands = Vec::with_capacity(3);
            if low.ends_with(".pal") {
                cands.push(low.clone());
            } else {
                cands.push(format!("{low}{ext_code}.pal"));
                cands.push(format!("{low}.pal"));
            }
            let mut parsed = None;
            for cand in cands {
                if let Some(bytes) = self.vfs.read_file(&cand) {
                    if let Ok(info) = parse_palette(&bytes) {
                        let mut arr = [[0u8; 3]; 256];
                        for (i, c) in info.colors_rgb6.iter().take(256).enumerate() {
                            arr[i] = *c;
                        }
                        parsed = Some(arr);
                        break;
                    }
                }
            }
            self.custom_pals.insert(low.clone(), parsed);
        }
        self.custom_pals.get(&low).copied().flatten()
    }

    #[allow(clippy::too_many_arguments)]
    fn get_lit_palette(
        &mut self,
        kind: PalKind,
        house_key: &str,
        house_hsv: [u8; 3],
        remap: bool,
        z_level: u8,
        lighting: MapLighting,
        apply_lighting: bool,
        iso_rgb6: &[[u8; 3]; 256],
        unit_rgb6: &[[u8; 3]; 256],
        anim_rgb6: &[[u8; 3]; 256],
    ) -> [[u8; 3]; 256] {
        let clamped_z = z_level.min(31);
        let cache_key = PalCacheKey {
            kind: kind.clone(),
            house_key: if remap {
                house_key.to_string()
            } else {
                String::new()
            },
            remap,
            z_level: if apply_lighting { clamped_z } else { 0 },
        };
        if let Some(pal) = self.lit_pals.get(&cache_key) {
            return *pal;
        }
        let is_object_pal = matches!(kind, PalKind::Unit | PalKind::Custom(_));
        let base6 = match &kind {
            PalKind::Iso => *iso_rgb6,
            PalKind::Unit => *unit_rgb6,
            PalKind::Anim => *anim_rgb6,
            PalKind::Custom(name) => self.load_custom_pal6(name).unwrap_or(*unit_rgb6),
        };
        let remapped6 = if remap {
            apply_engine_hsv_remap(&base6, house_hsv)
        } else {
            base6
        };
        let lit = build_lit_palette_rgb8(
            &remapped6,
            lighting,
            clamped_z as i32,
            apply_lighting,
            is_object_pal,
        );
        self.lit_pals.insert(cache_key, lit);
        lit
    }

    fn ensure_vxl_hva(&mut self, stem_lower: &str) -> bool {
        if !self.vxls.contains_key(stem_lower) {
            let vxl_name = format!("{stem_lower}.vxl");
            let parsed = self
                .vfs
                .read_file(&vxl_name)
                .and_then(|b| parse_vxl(&b).ok());
            self.vxls.insert(stem_lower.to_string(), parsed);
        }
        if !self.hvas.contains_key(stem_lower) {
            let hva_name = format!("{stem_lower}.hva");
            let parsed = self
                .vfs
                .read_file(&hva_name)
                .and_then(|b| parse_hva(&b).ok());
            self.hvas.insert(stem_lower.to_string(), parsed);
        }
        self.vxls.get(stem_lower).and_then(|o| o.as_ref()).is_some()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_vxl_cached(
        &mut self,
        stem: &str,
        pal_kind: &PalKind,
        params: VxlRenderParams,
        house_key: &str,
        remap: bool,
        z_level: u8,
        palette_rgb8: &[[u8; 3]; 256],
    ) -> Option<Rc<VxlSoftRaster>> {
        let low = stem.trim().to_ascii_lowercase();
        let stem_lower = low.strip_suffix(".vxl").unwrap_or(&low).to_string();
        if stem_lower.is_empty() {
            return None;
        }
        let cache_key = VxlCacheKey {
            name: stem_lower.clone(),
            pal_kind: pal_kind.clone(),
            direction: params.direction,
            ramp_type: params.ramp_type,
            turret_offset_q: (params.turret_offset * 10.0).round() as i32,
            house_key: if remap {
                house_key.to_string()
            } else {
                String::new()
            },
            remap,
            z_level: z_level.min(31),
            shadow: params.render_shadow,
            shadow_section: params.shadow_section,
        };
        if let Some(cached) = self.vxl_rasters.get(&cache_key) {
            return cached.clone();
        }
        let has = self.ensure_vxl_hva(&stem_lower);
        let rendered = if has {
            let vxl = self.vxls.get(&stem_lower).and_then(|o| o.as_ref());
            let hva = self.hvas.get(&stem_lower).and_then(|o| o.as_ref());
            vxl.and_then(|v| {
                render_vxl_to_raster(v, hva, self.vpl.as_ref(), palette_rgb8, &params)
            })
            .map(Rc::new)
        } else {
            None
        };
        let entry_bytes = rendered
            .as_ref()
            .map_or(0, |r| r.rgba.len().saturating_add(r.shadow_mask.len()));
        if self.vxl_rasters.len() < MAX_VXL_RASTER_CACHE_ENTRIES
            && self.vxl_raster_bytes.saturating_add(entry_bytes) <= MAX_VXL_RASTER_CACHE_BYTES
        {
            self.vxl_raster_bytes = self.vxl_raster_bytes.saturating_add(entry_bytes);
            self.vxl_rasters.insert(cache_key, rendered.clone());
        }
        rendered
    }
}

/// Deferred alpha-light sprite rendered multiplicatively after all opaque objects.
struct AlphaLightItem {
    image_name: String,
    tile_wx: i64,
    tile_wy: i64,
    direction: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ItemKind {
    Terrain(usize),
    Structure(usize),
    Infantry(usize),
    Unit(usize),
    Aircraft(usize),
}

struct SortedItem {
    depth_sum: i64,
    layer_rank: u8,
    anchor_rx: i64,
    seq: usize,
    kind: ItemKind,
}

fn parse_foundation(art_sec: Option<&crate::media::map::parser::IniSection>) -> (i32, i32) {
    let Some(sec) = art_sec else {
        return (1, 1);
    };
    let raw = sec.read_string("Foundation");
    if raw.is_empty() {
        return (1, 1);
    }
    if raw.eq_ignore_ascii_case("custom") {
        let fx = sec.read_i32("Foundation.X", 1).clamp(1, 16);
        let fy = sec.read_i32("Foundation.Y", 1).clamp(1, 16);
        return (fx, fy);
    }
    let lower = raw.to_ascii_lowercase();
    if let Some((a, b)) = lower.split_once('x') {
        if let (Ok(fx), Ok(fy)) = (a.trim().parse::<i32>(), b.trim().parse::<i32>()) {
            return (fx.clamp(1, 16), fy.clamp(1, 16));
        }
    }
    (1, 1)
}

fn parse_percent(raw: &str, default_pct: f64) -> f64 {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return default_pct;
    }
    if let Some(num) = trimmed.strip_suffix('%') {
        num.trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .unwrap_or(default_pct)
    } else if let Ok(v) = trimmed.parse::<f64>() {
        if v.is_finite() {
            if v <= 1.0 { v * 100.0 } else { v }
        } else {
            default_pct
        }
    } else {
        default_pct
    }
}

fn near_crop_64(canvas: &ObjectCanvas<'_>, wx: i64, wy: i64, margin: i64) -> bool {
    let cl = canvas.crop_left as i64;
    let ct = canvas.crop_top as i64;
    let cr = cl + canvas.crop_width as i64;
    let cb = ct + canvas.crop_height as i64;
    wx + margin >= cl && wx - margin < cr && wy + margin >= ct && wy - margin < cb
}

/// Blits one SHP sprite frame into the strided terrain canvas with standing/flat Z-testing.
#[allow(clippy::too_many_arguments)]
fn blit_shp_object(
    canvas: &mut ObjectCanvas<'_>,
    shp: &ShpDocument,
    frame_idx: usize,
    anchor_wx: i64,
    anchor_wy: i64,
    cell_bottom_y: i64,
    z_base: i32,
    z_lift: i32,
    z_adjust: i32,
    ramp_lift: i32,
    is_flat: bool,
    write_z: bool,
    pal_rgb8: &[[u8; 3]; 256],
) -> bool {
    if shp.frames.is_empty() || frame_idx >= shp.frames.len() {
        return false;
    }
    let frame = &shp.frames[frame_idx];
    let fw = frame.cw as i64;
    let fh = frame.ch as i64;
    if fw <= 0 || fh <= 0 || frame.indices.len() < (fw as usize).saturating_mul(fh as usize) {
        return false;
    }

    let draw_x = anchor_wx - (shp.width as i64) / 2 + (frame.cx as i64);
    let draw_y = anchor_wy - (shp.height as i64) / 2 + (frame.cy as i64);
    let cl = canvas.crop_left as i64;
    let ct = canvas.crop_top as i64;
    let cw = canvas.buf_w as i64;
    let ch = canvas.buf_h as i64;
    let step = canvas.step.max(1) as i64;

    if draw_x + fw <= cl || draw_y + fh <= ct || draw_x >= cl + cw * step || draw_y >= ct + ch * step
    {
        return false;
    }

    let bottom_row_wy = draw_y + fh - 1;
    let mut drew = false;
    for fy in 0..fh {
        let wy = draw_y + fy;
        let rel_y = wy - ct;
        if rel_y < 0 || rel_y % step != 0 {
            continue;
        }
        let sy = rel_y / step;
        if sy >= ch {
            continue;
        }

        let z_row: i64 = if is_flat {
            (z_base as i64)
                .saturating_add(wy.saturating_add(ramp_lift as i64).saturating_sub(cell_bottom_y))
                .saturating_add(z_lift as i64)
                .saturating_sub(z_adjust as i64)
        } else {
            let anchor_delta = bottom_row_wy
                .saturating_add(ramp_lift as i64)
                .saturating_sub(cell_bottom_y);
            let recede = bottom_row_wy.saturating_sub(wy) / 3;
            (z_base as i64)
                .saturating_add(anchor_delta)
                .saturating_add(z_lift as i64)
                .saturating_sub(z_adjust as i64)
                .saturating_sub(recede)
        };
        let z_val = z_row.clamp(i16::MIN as i64 + 1, i16::MAX as i64) as i16;

        let start_wx = draw_x;
        let end_wx = draw_x + fw;
        let base_wx = start_wx.max(cl);
        let rem = (base_wx - cl).rem_euclid(step);
        let mut wx = if rem == 0 {
            base_wx
        } else {
            base_wx + (step - rem)
        };
        let src_row = (fy as usize) * (fw as usize);
        let dst_row = (sy as usize) * (canvas.buf_w as usize);

        while wx < end_wx {
            let sx = (wx - cl) / step;
            if sx >= cw {
                break;
            }
            let fx = (wx - draw_x) as usize;
            let c_idx = frame.indices[src_row + fx];
            if c_idx != 0 {
                let p_idx = dst_row + (sx as usize);
                if z_val >= canvas.zbuf[p_idx] {
                    if write_z {
                        canvas.zbuf[p_idx] = z_val;
                    }
                    let rgb = pal_rgb8[c_idx as usize];
                    let off = p_idx * 4;
                    canvas.rgba[off] = rgb[0];
                    canvas.rgba[off + 1] = rgb[1];
                    canvas.rgba[off + 2] = rgb[2];
                    canvas.rgba[off + 3] = 255;
                    drew = true;
                }
            }
            wx += step;
        }
    }
    drew
}

/// Blits an SHP shadow frame by halving RGB brightness where the shadow plane is in front of Z.
#[allow(clippy::too_many_arguments)]
fn blit_shp_shadow(
    canvas: &mut ObjectCanvas<'_>,
    shp: &ShpDocument,
    shadow_frame_idx: usize,
    anchor_wx: i64,
    anchor_wy: i64,
    cell_bottom_y: i64,
    z_base: i32,
    shadow_lift: i32,
    ramp_lift: i32,
    write_z: bool,
) {
    if shp.frames.is_empty() || shadow_frame_idx >= shp.frames.len() {
        return;
    }
    let frame = &shp.frames[shadow_frame_idx];
    let fw = frame.cw as i64;
    let fh = frame.ch as i64;
    if fw <= 0 || fh <= 0 || frame.indices.len() < (fw as usize).saturating_mul(fh as usize) {
        return;
    }

    let draw_x = anchor_wx - (shp.width as i64) / 2 + (frame.cx as i64);
    let draw_y = anchor_wy - (shp.height as i64) / 2 + (frame.cy as i64);
    let cl = canvas.crop_left as i64;
    let ct = canvas.crop_top as i64;
    let cw = canvas.buf_w as i64;
    let ch = canvas.buf_h as i64;
    let step = canvas.step.max(1) as i64;

    if draw_x + fw <= cl || draw_y + fh <= ct || draw_x >= cl + cw * step || draw_y >= ct + ch * step
    {
        return;
    }

    for fy in 0..fh {
        let wy = draw_y + fy;
        let rel_y = wy - ct;
        if rel_y < 0 || rel_y % step != 0 {
            continue;
        }
        let sy = rel_y / step;
        if sy >= ch {
            continue;
        }
        let z_val = (z_base as i64)
            .saturating_add(wy.saturating_add(ramp_lift as i64).saturating_sub(cell_bottom_y))
            .saturating_add(shadow_lift as i64)
            .clamp(i16::MIN as i64 + 1, i16::MAX as i64) as i16;

        let base_wx = draw_x.max(cl);
        let rem = (base_wx - cl).rem_euclid(step);
        let mut wx = if rem == 0 {
            base_wx
        } else {
            base_wx + (step - rem)
        };
        let end_wx = draw_x + fw;
        let src_row = (fy as usize) * (fw as usize);
        let dst_row = (sy as usize) * (canvas.buf_w as usize);
        while wx < end_wx {
            let sx = (wx - cl) / step;
            if sx >= cw {
                break;
            }
            let fx = (wx - draw_x) as usize;
            if frame.indices[src_row + fx] != 0 {
                let p_idx = dst_row + (sx as usize);
                if z_val > canvas.zbuf[p_idx] {
                    let off = p_idx * 4;
                    canvas.rgba[off] >>= 1;
                    canvas.rgba[off + 1] >>= 1;
                    canvas.rgba[off + 2] >>= 1;
                    if write_z {
                        canvas.zbuf[p_idx] = z_val;
                    }
                }
            }
            wx += step;
        }
    }
}

/// Blits a cached [`VxlSoftRaster`] body and optional ground shadow onto the strided canvas.
#[allow(clippy::too_many_arguments)]
fn blit_vxl_raster(
    canvas: &mut ObjectCanvas<'_>,
    raster: &VxlSoftRaster,
    anchor_wx: i64,
    anchor_wy: i64,
    cell_bottom_y: i64,
    z_base_cell: i32,
    z_adjust: i32,
    on_bridge_lift_z: i32,
    flight_height: i64,
    draw_shadow: bool,
) -> bool {
    let rw = raster.width as i64;
    let rh = raster.height as i64;
    if rw <= 0 || rh <= 0 {
        return false;
    }
    let dx = anchor_wx + (raster.anchor_x as i64);
    let dy = anchor_wy + (raster.anchor_y as i64);
    let cl = canvas.crop_left as i64;
    let ct = canvas.crop_top as i64;
    let cw = canvas.buf_w as i64;
    let ch = canvas.buf_h as i64;
    let step = canvas.step.max(1) as i64;

    let vol_bottom_wy = dy.saturating_add(raster.volume_bottom_row as i64);
    let z_body_base: i64 = (z_base_cell as i64)
        .saturating_add(vol_bottom_wy.saturating_sub(cell_bottom_y))
        .saturating_add(2)
        .saturating_sub(z_adjust as i64)
        .saturating_add(on_bridge_lift_z as i64);
    let z_shadow_base: i64 = (z_base_cell as i64)
        .saturating_add(2)
        .saturating_add(on_bridge_lift_z as i64);

    let mut drew = false;
    for ry in 0..rh {
        let src_row = (ry as usize) * (rw as usize);

        // Ground shadow pass (not lifted by flight_height).
        if draw_shadow {
            let swy = dy.saturating_add(ry);
            let rel_sy = swy.saturating_sub(ct);
            if rel_sy >= 0 && rel_sy % step == 0 {
                let sy = rel_sy / step;
                if sy < ch {
                    let z_shad = z_shadow_base
                        .saturating_add(swy.saturating_sub(cell_bottom_y))
                        .clamp(i16::MIN as i64 + 1, i16::MAX as i64)
                        as i16;
                    let base_wx = dx.max(cl);
                    let rem = (base_wx - cl).rem_euclid(step);
                    let mut wx = if rem == 0 {
                        base_wx
                    } else {
                        base_wx + (step - rem)
                    };
                    let end_wx = dx + rw;
                    let dst_row = (sy as usize) * (canvas.buf_w as usize);
                    while wx < end_wx {
                        let sx = (wx - cl) / step;
                        if sx >= cw {
                            break;
                        }
                        let rx = (wx - dx) as usize;
                        let s_idx = src_row + rx;
                        let body_here = flight_height == 0 && raster.rgba[s_idx * 4 + 3] > 0;
                        if !body_here && raster.shadow_mask[s_idx] != 0 {
                            let p_idx = dst_row + (sx as usize);
                            if z_shad > canvas.zbuf[p_idx] {
                                let off = p_idx * 4;
                                canvas.rgba[off] >>= 1;
                                canvas.rgba[off + 1] >>= 1;
                                canvas.rgba[off + 2] >>= 1;
                            }
                        }
                        wx += step;
                    }
                }
            }
        }

        // Body pass (lifted by flight_height for aircraft).
        let bwy = dy + ry - flight_height;
        let rel_by = bwy - ct;
        if rel_by < 0 || rel_by % step != 0 {
            continue;
        }
        let sy = rel_by / step;
        if sy >= ch {
            continue;
        }
        let z_body = z_body_base
            .saturating_add(vol_bottom_wy.saturating_sub(bwy) / 3)
            .clamp(i16::MIN as i64 + 1, i16::MAX as i64) as i16;
        let base_wx = dx.max(cl);
        let rem = (base_wx - cl).rem_euclid(step);
        let mut wx = if rem == 0 {
            base_wx
        } else {
            base_wx + (step - rem)
        };
        let end_wx = dx + rw;
        let dst_row = (sy as usize) * (canvas.buf_w as usize);
        while wx < end_wx {
            let sx = (wx - cl) / step;
            if sx >= cw {
                break;
            }
            let rx = (wx - dx) as usize;
            let soff = (src_row + rx) * 4;
            if raster.rgba[soff + 3] > 0 {
                let p_idx = dst_row + (sx as usize);
                if z_body > canvas.zbuf[p_idx] {
                    let doff = p_idx * 4;
                    canvas.rgba[doff] = raster.rgba[soff];
                    canvas.rgba[doff + 1] = raster.rgba[soff + 1];
                    canvas.rgba[doff + 2] = raster.rgba[soff + 2];
                    canvas.rgba[doff + 3] = 255;
                    drew = true;
                }
            }
            wx += step;
        }
    }
    drew
}

/// Blits a multiplicative `AlphaImage` SHP light map (`rgb *= idx / 127.0`).
fn blit_alpha_light(
    canvas: &mut ObjectCanvas<'_>,
    shp: &ShpDocument,
    direction: u8,
    tile_wx: i64,
    tile_wy: i64,
) {
    if shp.frames.is_empty() {
        return;
    }
    let frame_idx = if shp.frames.len() % 8 == 0 {
        ((shp.frames.len() / 8) * ((direction as usize) / 32)).min(shp.frames.len() - 1)
    } else {
        0
    };
    let frame = &shp.frames[frame_idx];
    let fw = frame.cw as i64;
    let fh = frame.ch as i64;
    if fw <= 0 || fh <= 0 || frame.indices.len() < (fw as usize).saturating_mul(fh as usize) {
        return;
    }
    let draw_x = tile_wx + (canvas.tile_w as i64) / 2 - (shp.width as i64) / 2 + (frame.cx as i64);
    let draw_y = tile_wy + 15 - (shp.height as i64) / 2 + (frame.cy as i64);
    let cl = canvas.crop_left as i64;
    let ct = canvas.crop_top as i64;
    let cw = canvas.buf_w as i64;
    let ch = canvas.buf_h as i64;
    let step = canvas.step.max(1) as i64;

    if draw_x + fw <= cl || draw_y + fh <= ct || draw_x >= cl + cw * step || draw_y >= ct + ch * step
    {
        return;
    }
    for fy in 0..fh {
        let wy = draw_y + fy;
        let rel_y = wy - ct;
        if rel_y < 0 || rel_y % step != 0 {
            continue;
        }
        let sy = rel_y / step;
        if sy >= ch {
            continue;
        }
        let base_wx = draw_x.max(cl);
        let rem = (base_wx - cl).rem_euclid(step);
        let mut wx = if rem == 0 {
            base_wx
        } else {
            base_wx + (step - rem)
        };
        let end_wx = draw_x + fw;
        let src_row = (fy as usize) * (fw as usize);
        let dst_row = (sy as usize) * (canvas.buf_w as usize);
        while wx < end_wx {
            let sx = (wx - cl) / step;
            if sx >= cw {
                break;
            }
            let val = frame.indices[src_row + (wx - draw_x) as usize];
            if val != 0 && val != 127 {
                let mult = (val as f32) / 127.0;
                let off = (dst_row + (sx as usize)) * 4;
                canvas.rgba[off] = ((canvas.rgba[off] as f32) * mult).clamp(0.0, 255.0) as u8;
                canvas.rgba[off + 1] =
                    ((canvas.rgba[off + 1] as f32) * mult).clamp(0.0, 255.0) as u8;
                canvas.rgba[off + 2] =
                    ((canvas.rgba[off + 2] as f32) * mult).clamp(0.0, 255.0) as u8;
            }
            wx += step;
        }
    }
}

fn read_alpha_image(
    rules_sec: Option<&crate::media::map::parser::IniSection>,
    art_sec: Option<&crate::media::map::parser::IniSection>,
) -> Option<String> {
    let name = rules_sec
        .map(|s| s.read_string("AlphaImage"))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            art_sec
                .map(|s| s.read_string("AlphaImage"))
                .filter(|s| !s.is_empty())
        })?;
    if name.eq_ignore_ascii_case("none") {
        None
    } else {
        Some(name)
    }
}

fn select_custom_or_default_pal(
    art_sec: Option<&crate::media::map::parser::IniSection>,
    default_kind: PalKind,
) -> PalKind {
    if let Some(sec) = art_sec {
        let p = sec.read_string("Palette");
        let p_trim = p.trim();
        if !p_trim.is_empty() && !p_trim.eq_ignore_ascii_case("none") {
            return PalKind::Custom(p_trim.to_ascii_lowercase());
        }
        if sec.read_bool("TerrainPalette", false) {
            return PalKind::Iso;
        }
        if sec.read_bool("AnimPalette", false) {
            return PalKind::Anim;
        }
    }
    default_kind
}

fn shp_vehicle_frame(
    direction: u8,
    art_sec: Option<&crate::media::map::parser::IniSection>,
    is_ra2_family: bool,
) -> usize {
    let dir = direction as usize;
    let facings = art_sec.map_or(32, |s| s.read_i32("Facings", 32));
    let start_stand = art_sec.map_or(0, |s| s.read_i32("StartStandFrame", 0).max(0) as usize);
    let standing = art_sec.map_or(1, |s| s.read_i32("StandingFrames", 0).max(0) as usize);
    let start_walk = art_sec.map_or(0, |s| s.read_i32("StartWalkFrame", 0).max(0) as usize);
    let walk = art_sec.map_or(0, |s| s.read_i32("WalkFrames", 0).max(0) as usize);

    let f_off = if facings == 8 {
        ((dir / 32) + 1) % 8
    } else if is_ra2_family {
        ((dir / 8) + 5) % 32
    } else {
        ((dir / 8) + 1) % 32
    };

    if standing == 0 && start_stand == 0 && walk > 0 {
        start_walk.saturating_add(f_off.saturating_mul(walk))
    } else if standing == 0 && start_stand == 0 {
        start_walk.saturating_add(f_off)
    } else if standing == 0 {
        start_stand.saturating_add(f_off)
    } else {
        start_stand.saturating_add(f_off.saturating_mul(standing))
    }
}

#[inline]
fn check_objects_cancelled(cancel_flag: Option<&AtomicBool>) -> AmeResult<()> {
    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }
    }
    Ok(())
}

/// Renders all enabled map object categories into `canvas` in back-to-front isometric order
/// with per-pixel Z-testing, shadows, and deferred `AlphaImage` lights.
#[allow(dead_code)]
pub fn render_map_objects(
    doc: &MapDocument,
    request: &MapRenderRequest,
    vfs: &dyn MapAssetSource,
    rules: Option<&IniDocument>,
    art: Option<&IniDocument>,
    canvas: &mut ObjectCanvas<'_>,
) -> ObjectRenderCounts {
    render_map_objects_with_progress(doc, request, vfs, rules, art, canvas, None, None)
        .unwrap_or_default()
}

/// Renders all enabled map object categories with cooperative cancellation and progress callbacks.
#[allow(clippy::too_many_arguments)]
pub fn render_map_objects_with_progress<'a, 'b>(
    doc: &MapDocument,
    request: &MapRenderRequest,
    vfs: &dyn MapAssetSource,
    rules: Option<&IniDocument>,
    art: Option<&IniDocument>,
    canvas: &mut ObjectCanvas<'_>,
    cancel_flag: Option<&AtomicBool>,
    mut on_progress: Option<&'a mut (dyn FnMut(f32, &str) + 'b)>,
) -> AmeResult<ObjectRenderCounts> {
    check_objects_cancelled(cancel_flag)?;
    let mut counts = ObjectRenderCounts::default();
    if !request.show_objects {
        return Ok(counts);
    }

    let is_ra2 = matches!(canvas.engine, "ra2" | "yr");
    let half_tw = (canvas.tile_w / 2) as i64;
    let half_th = (canvas.tile_h / 2) as i64;

    // Gather named HSV colors from rules [Colors] and map overrides.
    let mut named_colors: HashMap<String, [u8; 3]> = HashMap::new();
    if let Some(r) = rules {
        if let Some(sec) = r.get_section("Colors") {
            for (k, v) in &sec.entries {
                if let Some(hsv) = parse_hsv_triplet(v) {
                    named_colors.insert(k.trim().to_ascii_lowercase(), hsv);
                }
            }
        }
    }
    if let Some(sec) = doc.map_ini_overrides.get_section("Colors") {
        for (k, v) in &sec.entries {
            if let Some(hsv) = parse_hsv_triplet(v) {
                named_colors.insert(k.trim().to_ascii_lowercase(), hsv);
            }
        }
    }

    let cond_yellow = rules
        .and_then(|r| r.get_section("AudioVisual"))
        .and_then(|s| s.get("ConditionYellow"))
        .map(|raw| (256.0 * parse_percent(raw, 50.0) / 100.0).round() as i16)
        .unwrap_or(128);
    let cond_red = rules
        .and_then(|r| r.get_section("AudioVisual"))
        .and_then(|s| s.get("ConditionRed"))
        .map(|raw| (256.0 * parse_percent(raw, 25.0) / 100.0).round() as i16)
        .unwrap_or(64);

    let mut items: Vec<SortedItem> = Vec::new();
    let mut seq = 0usize;

    if request.show_terrain_objects {
        for (idx, t) in doc.terrain_objects.iter().enumerate() {
            items.push(SortedItem {
                depth_sum: (t.rx as i64) + (t.ry as i64),
                layer_rank: 0,
                anchor_rx: t.rx as i64,
                seq,
                kind: ItemKind::Terrain(idx),
            });
            seq += 1;
        }
    }

    if request.show_buildings {
        for (idx, s) in doc.structures.iter().enumerate() {
            let r_sec = rules.and_then(|r| r.get_section(&s.name));
            let r_img = r_sec
                .map(|sec| sec.read_string("Image"))
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| s.name.clone());
            let a_sec = art.and_then(|a| a.get_section(&r_img));
            let (fw, fh) = parse_foundation(a_sec);
            let brx = (s.rx as i64) + (fw as i64) - 1;
            let bry = (s.ry as i64) + (fh as i64) - 1;
            items.push(SortedItem {
                depth_sum: brx + bry,
                layer_rank: 1,
                anchor_rx: brx,
                seq,
                kind: ItemKind::Structure(idx),
            });
            seq += 1;
        }
    }

    if request.show_units {
        for (idx, u) in doc.units.iter().enumerate() {
            items.push(SortedItem {
                depth_sum: (u.rx as i64) + (u.ry as i64),
                layer_rank: 2,
                anchor_rx: u.rx as i64,
                seq,
                kind: ItemKind::Unit(idx),
            });
            seq += 1;
        }
    }

    if request.show_infantry {
        for (idx, inf) in doc.infantry.iter().enumerate() {
            items.push(SortedItem {
                depth_sum: (inf.rx as i64) + (inf.ry as i64),
                layer_rank: 3,
                anchor_rx: inf.rx as i64,
                seq,
                kind: ItemKind::Infantry(idx),
            });
            seq += 1;
        }
    }

    if request.show_aircraft {
        for (idx, ac) in doc.aircraft.iter().enumerate() {
            items.push(SortedItem {
                depth_sum: (ac.rx as i64) + (ac.ry as i64),
                layer_rank: 4,
                anchor_rx: ac.rx as i64,
                seq,
                kind: ItemKind::Aircraft(idx),
            });
            seq += 1;
        }
    }

    items.sort_by_key(|it| (it.depth_sum, it.layer_rank, it.anchor_rx, it.seq));
    check_objects_cancelled(cancel_flag)?;

    let mut cache = ObjectAssetCache::new(vfs, canvas.engine, canvas.extension, canvas.new_theater_char);
    let mut alpha_lights: Vec<AlphaLightItem> = Vec::new();
    let total_items = items.len();
    let item_span: f32 = if request.show_alpha_lights { 18.0 } else { 22.0 };

    for (item_idx, item) in items.into_iter().enumerate() {
        check_objects_cancelled(cancel_flag)?;
        if total_items > 0 && (item_idx & 15) == 0 {
            if let Some(cb) = on_progress.as_deref_mut() {
                let pct = 62.0 + (item_idx as f32 / total_items as f32) * item_span;
                cb(pct, "objects");
            }
        }
        match item.kind {
            ItemKind::Terrain(idx) => {
                let obj = &doc.terrain_objects[idx];
                let Some(tile) = doc.tile_at_r(obj.rx, obj.ry) else {
                    continue;
                };
                let tile_wx = (tile.dx as i64) * half_tw;
                let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;
                if !near_crop_64(canvas, tile_wx, tile_wy, 256) {
                    continue;
                }
                let r_sec = rules.and_then(|r| r.get_section(&obj.name));
                if r_sec.map_or(false, |s| s.read_bool("InvisibleInGame", false)) {
                    continue;
                }
                let r_img = r_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| obj.name.clone());
                let a_sec = art.and_then(|a| a.get_section(&r_img));
                let a_img = a_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| r_img.clone());
                let new_th = a_sec.map_or(false, |s| s.read_bool("NewTheater", false));
                let has_shadow = a_sec.map_or(true, |s| s.read_bool("Shadow", true));
                let pal_kind = select_custom_or_default_pal(a_sec, PalKind::Iso);

                if request.show_alpha_lights {
                    if let Some(ai) = read_alpha_image(r_sec, a_sec) {
                        alpha_lights.push(AlphaLightItem {
                            image_name: ai,
                            tile_wx,
                            tile_wy,
                            direction: 0,
                        });
                    }
                }

                let ramp = canvas.ramp_by_cell.get(&(tile.rx, tile.ry)).copied().unwrap_or(0);
                let lift = ramp_pixel_lift(ramp, tile.z, canvas.tile_w, is_ra2);
                let anchor_x = tile_wx + half_tw;
                let anchor_y = tile_wy + half_th - (lift as i64);
                let cell_bottom_y = tile_wy + (canvas.tile_h as i64) - 1;
                let z_base = ((tile.rx as i32) + (tile.ry as i32)) * (half_th as i32);

                let pal = cache.get_lit_palette(
                    pal_kind,
                    "",
                    [0, 0, 175],
                    false,
                    tile.z,
                    canvas.lighting,
                    canvas.apply_lighting,
                    canvas.iso_rgb6,
                    canvas.unit_rgb6,
                    canvas.anim_rgb6,
                );
                if let Some(shp) = cache.load_shp(&r_img, &a_img, new_th, true) {
                    let n_frames = shp.frames.len();
                    if request.show_shadows && has_shadow && n_frames >= 2 {
                        let sh_frame = n_frames / 2;
                        blit_shp_shadow(
                            canvas,
                            shp,
                            sh_frame,
                            anchor_x,
                            anchor_y,
                            cell_bottom_y,
                            z_base,
                            2,
                            lift,
                            true,
                        );
                    }
                    blit_shp_object(
                        canvas,
                        shp,
                        0,
                        anchor_x,
                        anchor_y,
                        cell_bottom_y,
                        z_base,
                        12,
                        0,
                        lift,
                        false,
                        true,
                        &pal,
                    );
                    counts.rendered_terrain_objects += 1;
                } else {
                    counts.missing_objects += 1;
                }
            }
            ItemKind::Structure(idx) => {
                let obj = &doc.structures[idx];
                let Some(tile) = doc.tile_at_r(obj.rx, obj.ry) else {
                    continue;
                };
                let tile_wx = (tile.dx as i64) * half_tw;
                let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;
                if !near_crop_64(canvas, tile_wx, tile_wy, 420) {
                    continue;
                }

                let r_sec = rules.and_then(|r| r.get_section(&obj.name));
                let r_img = r_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| obj.name.clone());
                let a_sec = art.and_then(|a| a.get_section(&r_img));
                let a_img = a_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| r_img.clone());

                if request.show_alpha_lights {
                    if let Some(ai) = read_alpha_image(r_sec, a_sec) {
                        alpha_lights.push(AlphaLightItem {
                            image_name: ai,
                            tile_wx,
                            tile_wy,
                            direction: obj.direction,
                        });
                    }
                }

                if r_sec.map_or(false, |s| s.read_bool("InvisibleInGame", false)) {
                    continue;
                }

                let (fw, fh) = parse_foundation(a_sec);
                let new_th = a_sec.map_or(false, |s| s.read_bool("NewTheater", false));
                let theater_ext = a_sec.map_or(false, |s| s.read_bool("Theater", false));
                let remapable = a_sec.map_or(true, |s| s.read_bool("Remapable", true));
                let has_shadow = a_sec.map_or(true, |s| s.read_bool("Shadow", true));
                let norm_ysort = a_sec.map_or(0, |s| s.read_i32("NormalYSort", 0));
                let norm_zadj = a_sec.map_or(0, |s| s.read_i32("NormalZAdjust", 0));
                let body_sort = norm_ysort.saturating_sub(norm_zadj);
                let is_damaged = obj.health <= cond_yellow;
                let is_critical = obj.health <= cond_red;

                let (house_key, house_hsv) =
                    resolve_house_hsv(doc, rules, &named_colors, &obj.owner);
                let pal_kind = select_custom_or_default_pal(a_sec, PalKind::Unit);
                let base_pal = cache.get_lit_palette(
                    pal_kind.clone(),
                    &house_key,
                    house_hsv,
                    remapable,
                    tile.z,
                    canvas.lighting,
                    canvas.apply_lighting,
                    canvas.iso_rgb6,
                    canvas.unit_rgb6,
                    canvas.anim_rgb6,
                );

                // Anchor Z against the bottom-most foundation corner so tall footprints depth-sort cleanly.
                let z_rx = (tile.rx as i32) + fw - 1;
                let z_ry = (tile.ry as i32) + fh - 1;
                let z_base = (z_rx + z_ry) * (half_th as i32);
                let anchor_x = tile_wx + half_tw;
                let anchor_y = tile_wy;
                let cell_bottom_y =
                    tile_wy + ((fw + fh - 1) as i64) * half_th + half_th - 1;

                // Bib renders flat underneath the main structure body.
                if let Some(bib_name) = a_sec
                    .map(|s| s.read_string("BibShape"))
                    .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"))
                {
                    if let Some(bib_shp) = cache.load_shp(&bib_name, &bib_name, new_th, theater_ext) {
                        let bib_frame = if is_damaged && bib_shp.frames.len() >= 2 { 1 } else { 0 };
                        blit_shp_object(
                            canvas,
                            bib_shp,
                            bib_frame,
                            anchor_x,
                            anchor_y,
                            cell_bottom_y,
                            z_base,
                            1,
                            0,
                            0,
                            true,
                            true,
                            &base_pal,
                        );
                    }
                }

                // Collect body + anims + upgrades sorted by YSort/ZAdjust order.
                struct SubShp {
                    sort: i32,
                    art_name: String,
                    img_name: String,
                    ox: i64,
                    oy: i64,
                    z_adj: i32,
                    frame_hint: Option<usize>,
                    is_body: bool,
                    has_shadow: bool,
                    new_th: bool,
                    theater_ext: bool,
                    pal: [[u8; 3]; 256],
                }
                let mut parts: Vec<SubShp> = Vec::with_capacity(8);
                parts.push(SubShp {
                    sort: body_sort,
                    art_name: r_img.clone(),
                    img_name: a_img.clone(),
                    ox: 0,
                    oy: 0,
                    z_adj: norm_zadj,
                    frame_hint: None,
                    is_body: true,
                    has_shadow,
                    new_th,
                    theater_ext,
                    pal: base_pal,
                });

                if let Some(asec) = a_sec {
                    for slot_key in BUILDING_ANIM_SLOTS {
                        let dmg_key = format!("{slot_key}Damaged");
                        let chosen_key = if is_damaged && !asec.read_string(&dmg_key).is_empty() {
                            dmg_key.as_str()
                        } else {
                            slot_key
                        };
                        let anim_sec_name = asec.read_string(chosen_key);
                        if anim_sec_name.is_empty() || anim_sec_name.eq_ignore_ascii_case("none") {
                            continue;
                        }
                        let anim_art = art.and_then(|a| a.get_section(&anim_sec_name));
                        let anim_img = anim_art
                            .map(|s| s.read_string("Image"))
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| anim_sec_name.clone());
                        let ox = asec.read_i32(&format!("{chosen_key}X"), asec.read_i32(&format!("{slot_key}X"), 0)) as i64;
                        let oy = asec.read_i32(&format!("{chosen_key}Y"), asec.read_i32(&format!("{slot_key}Y"), 0)) as i64;
                        let z_adj = asec.read_i32(&format!("{chosen_key}ZAdjust"), asec.read_i32(&format!("{slot_key}ZAdjust"), 0));
                        let ysort = anim_art
                            .and_then(|s| s.get("YSortAdjust").and_then(|v| v.trim().parse::<i32>().ok()))
                            .unwrap_or_else(|| asec.read_i32(&format!("{slot_key}YSort"), 0));
                        let a_pal_kind = select_custom_or_default_pal(anim_art, PalKind::Unit);
                        let a_remap = anim_art.map_or(remapable, |s| s.read_bool("Remapable", remapable));
                        let a_pal = cache.get_lit_palette(
                            a_pal_kind,
                            &house_key,
                            house_hsv,
                            a_remap,
                            tile.z,
                            canvas.lighting,
                            canvas.apply_lighting,
                            canvas.iso_rgb6,
                            canvas.unit_rgb6,
                            canvas.anim_rgb6,
                        );
                        let a_shadow = anim_art.map_or(false, |s| s.read_bool("Shadow", false));
                        let a_new_th = anim_art.map_or(new_th, |s| s.read_bool("NewTheater", new_th));
                        parts.push(SubShp {
                            sort: ysort.saturating_sub(z_adj),
                            art_name: anim_sec_name,
                            img_name: anim_img,
                            ox,
                            oy,
                            z_adj,
                            frame_hint: Some(0),
                            is_body: false,
                            has_shadow: a_shadow,
                            new_th: a_new_th,
                            theater_ext: false,
                            pal: a_pal,
                        });
                    }

                    // Building powerup upgrades (up to 3 slots).
                    let upgrades = [&obj.upgrade1, &obj.upgrade2, &obj.upgrade3];
                    for (ui, upg_raw) in upgrades.iter().enumerate() {
                        let upg = upg_raw.trim();
                        if upg.is_empty() || upg.eq_ignore_ascii_case("none") {
                            continue;
                        }
                        let upg_r_img = rules
                            .and_then(|r| r.get_section(upg))
                            .map(|s| s.read_string("Image"))
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| upg.to_string());
                        let upg_art = art.and_then(|a| a.get_section(&upg_r_img));
                        let upg_img = upg_art
                            .map(|s| s.read_string("Image"))
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| upg_r_img.clone());
                        let slot_n = ui + 1;
                        let ox = asec.read_i32(&format!("PowerUp{slot_n}LocXX"), 0) as i64;
                        let oy = asec.read_i32(&format!("PowerUp{slot_n}LocYY"), 0) as i64;
                        let oz = asec.read_i32(&format!("PowerUp{slot_n}LocZZ"), 0);
                        let oys = asec.read_i32(&format!("PowerUp{slot_n}LocYSort"), 10);
                        parts.push(SubShp {
                            sort: oys.saturating_sub(oz),
                            art_name: upg_r_img,
                            img_name: upg_img,
                            ox,
                            oy,
                            z_adj: oz,
                            frame_hint: Some(0),
                            is_body: false,
                            has_shadow: false,
                            new_th,
                            theater_ext: false,
                            pal: base_pal,
                        });
                    }
                }

                parts.sort_by_key(|p| (p.sort, !p.is_body));

                let mut body_found = false;
                for part in &parts {
                    if let Some(shp) =
                        cache.load_shp(&part.art_name, &part.img_name, part.new_th, part.theater_ext)
                    {
                        let n = shp.frames.len();
                        if n == 0 {
                            continue;
                        }
                        let body_count = if part.has_shadow && n >= 2 { n / 2 } else { n };
                        let frame_idx = match part.frame_hint {
                            Some(f) => f.min(body_count.saturating_sub(1)),
                            None => {
                                if is_critical && body_count >= 3 {
                                    (body_count - 1).min(2)
                                } else if is_damaged && body_count >= 2 {
                                    1
                                } else {
                                    0
                                }
                            }
                        };
                        if request.show_shadows && part.has_shadow && n >= 2 {
                            let sh_idx = (frame_idx + n / 2).min(n - 1);
                            blit_shp_shadow(
                                canvas,
                                shp,
                                sh_idx,
                                anchor_x + part.ox,
                                anchor_y + part.oy,
                                cell_bottom_y,
                                z_base,
                                3,
                                0,
                                part.is_body,
                            );
                        }
                        blit_shp_object(
                            canvas,
                            shp,
                            frame_idx,
                            anchor_x + part.ox,
                            anchor_y + part.oy,
                            cell_bottom_y,
                            z_base,
                            if part.is_body { 4 } else { 6 },
                            part.z_adj,
                            0,
                            false,
                            part.is_body,
                            &part.pal,
                        );
                        if part.is_body {
                            body_found = true;
                        }
                    }
                }

                // Building turret (SHP or VXL + optional barrel companion).
                if let Some(rsec) = r_sec {
                    if rsec.read_bool("Turret", false) {
                        let raw_tur = rsec.read_string("TurretAnim");
                        if !raw_tur.is_empty() && !raw_tur.eq_ignore_ascii_case("none") {
                            let tur_img = art
                                .and_then(|a| a.get_section(&raw_tur))
                                .map(|s| s.read_string("Image"))
                                .filter(|v| !v.is_empty())
                                .unwrap_or_else(|| raw_tur.clone());
                            let tox = rsec.read_i32("TurretAnimX", 0) as i64;
                            let toy = rsec.read_i32("TurretAnimY", 0) as i64;
                            let tz = rsec.read_i32("TurretAnimZAdjust", -4);
                            let tur_shadow =
                                request.show_shadows && rsec.read_bool("UseTurretShadow", false);
                            let is_vxl_tur = rsec.read_bool("TurretAnimIsVoxel", false);
                            if is_vxl_tur {
                                let params = VxlRenderParams {
                                    direction: obj.direction,
                                    ramp_type: 0,
                                    turret_offset: 0.0,
                                    is_ra2_family: is_ra2,
                                    render_shadow: tur_shadow,
                                    shadow_section: 0,
                                };
                                if let Some(raster) = cache.render_vxl_cached(
                                    &tur_img,
                                    &pal_kind,
                                    params,
                                    &house_key,
                                    remapable,
                                    tile.z,
                                    &base_pal,
                                ) {
                                    blit_vxl_raster(
                                        canvas,
                                        &raster,
                                        anchor_x.saturating_add(tox),
                                        anchor_y.saturating_add(toy),
                                        cell_bottom_y,
                                        z_base,
                                        tz,
                                        0,
                                        0,
                                        tur_shadow,
                                    );
                                    body_found = true;
                                }
                                let up = tur_img.to_ascii_uppercase();
                                if up.contains("TUR") {
                                    let barl_name = up.replace("TUR", "BARL");
                                    if let Some(raster) = cache.render_vxl_cached(
                                        &barl_name,
                                        &pal_kind,
                                        params,
                                        &house_key,
                                        remapable,
                                        tile.z,
                                        &base_pal,
                                    ) {
                                        blit_vxl_raster(
                                            canvas,
                                            &raster,
                                            anchor_x.saturating_add(tox),
                                            anchor_y.saturating_add(toy),
                                            cell_bottom_y,
                                            z_base,
                                            tz.saturating_sub(1),
                                            0,
                                            0,
                                            false,
                                        );
                                    }
                                }
                            } else if let Some(tur_shp) =
                                cache.load_shp(&raw_tur, &tur_img, new_th, false)
                            {
                                let n = tur_shp.frames.len();
                                let body_n = if tur_shadow && n >= 2 { n / 2 } else { n };
                                let t_frame = if body_n >= 32 {
                                    (((obj.direction as usize) / 8) + 4) % 32
                                } else if body_n >= 8 {
                                    ((obj.direction as usize) / 32) % 8
                                } else {
                                    0
                                }
                                .min(body_n.saturating_sub(1));
                                blit_shp_object(
                                    canvas,
                                    tur_shp,
                                    t_frame,
                                    anchor_x + tox,
                                    anchor_y + toy,
                                    cell_bottom_y,
                                    z_base,
                                    10,
                                    tz,
                                    0,
                                    false,
                                    false,
                                    &base_pal,
                                );
                                body_found = true;
                            }
                        }
                    }
                }

                if body_found {
                    counts.rendered_buildings += 1;
                } else {
                    counts.missing_objects += 1;
                }
            }
            ItemKind::Infantry(idx) => {
                let obj = &doc.infantry[idx];
                let Some(tile) = doc.tile_at_r(obj.rx, obj.ry) else {
                    continue;
                };
                let tile_wx = (tile.dx as i64) * half_tw;
                let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;
                if !near_crop_64(canvas, tile_wx, tile_wy, 160) {
                    continue;
                }
                let r_sec = rules.and_then(|r| r.get_section(&obj.name));
                if r_sec.map_or(false, |s| s.read_bool("InvisibleInGame", false)) {
                    continue;
                }
                // Infantry sprites always resolve from rules' Image= key (ignoring Image= inside art).
                let art_key = r_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| obj.name.clone());
                let a_sec = art.and_then(|a| a.get_section(&art_key));
                let has_shadow = a_sec.map_or(true, |s| s.read_bool("Shadow", true));
                let remapable = a_sec.map_or(true, |s| s.read_bool("Remapable", true));

                if request.show_alpha_lights {
                    if let Some(ai) = read_alpha_image(r_sec, a_sec) {
                        alpha_lights.push(AlphaLightItem {
                            image_name: ai,
                            tile_wx,
                            tile_wy,
                            direction: obj.direction,
                        });
                    }
                }

                let (sub_lx, sub_ly) = match obj.sub_cell {
                    1 if !is_ra2 => (-64i64, -64i64),
                    2 => (64, -64),
                    3 => (-64, 64),
                    4 => (64, 64),
                    _ => (0, 0),
                };
                let sub_ox = (sub_lx - sub_ly) * (canvas.tile_w as i64) / 512;
                let sub_oy = (sub_lx + sub_ly) * (canvas.tile_h as i64) / 512;
                let ramp = canvas.ramp_by_cell.get(&(tile.rx, tile.ry)).copied().unwrap_or(0);
                let lift = ramp_pixel_lift(ramp, tile.z, canvas.tile_w, is_ra2);
                let bridge_px = if obj.on_bridge { 4 * half_th } else { 0 };
                let bridge_z = if obj.on_bridge { 4 * (half_th as i32) } else { 0 };

                let anchor_x = tile_wx + half_tw + sub_ox;
                let anchor_y = tile_wy + half_th + sub_oy - (lift as i64) - bridge_px;
                let cell_bottom_y = tile_wy + (canvas.tile_h as i64) - 1;
                let z_base = ((tile.rx as i32) + (tile.ry as i32)) * (half_th as i32) + bridge_z;

                let seq_name = a_sec.map(|s| s.read_string("Sequence")).unwrap_or_default();
                let (ready_start, ready_count, ready_next) = art
                    .and_then(|a| a.get_section(&seq_name))
                    .and_then(|s| s.get("Ready"))
                    .map(|raw| {
                        let p: Vec<usize> = raw
                            .split(',')
                            .filter_map(|v| v.trim().parse::<usize>().ok())
                            .collect();
                        (
                            p.first().copied().unwrap_or(0),
                            p.get(1).copied().unwrap_or(1),
                            p.get(2).copied().unwrap_or(1),
                        )
                    })
                    .unwrap_or((0, 1, 1));
                let facing_slot = 7usize.saturating_sub((obj.direction as usize) / 32);
                let raw_frame = if ready_count > 0 {
                    ready_start.saturating_add(ready_next.saturating_mul(facing_slot))
                } else {
                    0
                };

                let (house_key, house_hsv) =
                    resolve_house_hsv(doc, rules, &named_colors, &obj.owner);
                let pal_kind = select_custom_or_default_pal(a_sec, PalKind::Unit);
                let pal = cache.get_lit_palette(
                    pal_kind,
                    &house_key,
                    house_hsv,
                    remapable,
                    tile.z,
                    canvas.lighting,
                    canvas.apply_lighting,
                    canvas.iso_rgb6,
                    canvas.unit_rgb6,
                    canvas.anim_rgb6,
                );

                if let Some(shp) = cache.load_shp(&art_key, &art_key, false, false) {
                    let n = shp.frames.len();
                    if n > 0 {
                        let body_n = if has_shadow && n >= 2 { n / 2 } else { n };
                        let frame_idx = raw_frame.min(body_n.saturating_sub(1));
                        if request.show_shadows && has_shadow && n >= 2 {
                            let sh_idx = (frame_idx + n / 2).min(n - 1);
                            blit_shp_shadow(
                                canvas,
                                shp,
                                sh_idx,
                                anchor_x,
                                anchor_y,
                                cell_bottom_y,
                                z_base,
                                3,
                                lift,
                                false,
                            );
                        }
                        blit_shp_object(
                            canvas,
                            shp,
                            frame_idx,
                            anchor_x,
                            anchor_y,
                            cell_bottom_y,
                            z_base,
                            2,
                            0,
                            lift,
                            false,
                            false,
                            &pal,
                        );
                        counts.rendered_infantry += 1;
                    } else {
                        counts.missing_objects += 1;
                    }
                } else {
                    counts.missing_objects += 1;
                }
            }
            ItemKind::Unit(idx) => {
                let obj = &doc.units[idx];
                let Some(tile) = doc.tile_at_r(obj.rx, obj.ry) else {
                    continue;
                };
                let tile_wx = (tile.dx as i64) * half_tw;
                let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;
                if !near_crop_64(canvas, tile_wx, tile_wy, 220) {
                    continue;
                }
                match draw_vehicle_or_aircraft(
                    doc,
                    request,
                    rules,
                    art,
                    &named_colors,
                    &mut cache,
                    &mut alpha_lights,
                    canvas,
                    tile,
                    &obj.owner,
                    &obj.name,
                    obj.direction,
                    obj.on_bridge,
                    false,
                    is_ra2,
                ) {
                    Some(true) => counts.rendered_units += 1,
                    Some(false) => counts.missing_objects += 1,
                    None => {}
                }
            }
            ItemKind::Aircraft(idx) => {
                let obj = &doc.aircraft[idx];
                let Some(tile) = doc.tile_at_r(obj.rx, obj.ry) else {
                    continue;
                };
                let tile_wx = (tile.dx as i64) * half_tw;
                let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;
                if !near_crop_64(canvas, tile_wx, tile_wy, 240) {
                    continue;
                }
                match draw_vehicle_or_aircraft(
                    doc,
                    request,
                    rules,
                    art,
                    &named_colors,
                    &mut cache,
                    &mut alpha_lights,
                    canvas,
                    tile,
                    &obj.owner,
                    &obj.name,
                    obj.direction,
                    obj.on_bridge,
                    true,
                    is_ra2,
                ) {
                    Some(true) => counts.rendered_aircraft += 1,
                    Some(false) => counts.missing_objects += 1,
                    None => {}
                }
            }
        }
    }

    // Deferred multiplicative AlphaImage light post-pass.
    if request.show_alpha_lights {
        let total_lights = alpha_lights.len();
        for (light_idx, light) in alpha_lights.iter().enumerate() {
            check_objects_cancelled(cancel_flag)?;
            if let Some(shp) = cache.load_shp(&light.image_name, &light.image_name, false, false) {
                blit_alpha_light(canvas, shp, light.direction, light.tile_wx, light.tile_wy);
            }
            if total_lights > 0 && (light_idx & 15) == 0 {
                if let Some(cb) = on_progress.as_deref_mut() {
                    let pct = 80.0 + ((light_idx + 1) as f32 / total_lights as f32) * 4.0;
                    cb(pct, "objects");
                }
            }
        }
    }

    if let Some(cb) = on_progress.as_deref_mut() {
        cb(84.0, "objects");
    }

    Ok(counts)
}

#[allow(clippy::too_many_arguments)]
fn draw_vehicle_or_aircraft(
    doc: &MapDocument,
    request: &MapRenderRequest,
    rules: Option<&IniDocument>,
    art: Option<&IniDocument>,
    named_colors: &HashMap<String, [u8; 3]>,
    cache: &mut ObjectAssetCache<'_>,
    alpha_lights: &mut Vec<AlphaLightItem>,
    canvas: &mut ObjectCanvas<'_>,
    tile: &crate::media::map::parser::MapIsoTile,
    owner: &str,
    name: &str,
    direction: u8,
    on_bridge: bool,
    is_aircraft: bool,
    is_ra2: bool,
) -> Option<bool> {
    let half_tw = (canvas.tile_w / 2) as i64;
    let half_th = (canvas.tile_h / 2) as i64;
    let tile_wx = (tile.dx as i64) * half_tw;
    let tile_wy = ((tile.dy as i64) - (tile.z as i64)) * half_th;

    let r_sec = rules.and_then(|r| r.get_section(name));
    if r_sec.map_or(false, |s| s.read_bool("InvisibleInGame", false)) {
        return None;
    }
    let r_img = r_sec
        .map(|s| s.read_string("Image"))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| name.to_string());
    let a_sec = art.and_then(|a| a.get_section(&r_img));
    let a_img = a_sec
        .map(|s| s.read_string("Image"))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| r_img.clone());

    if request.show_alpha_lights {
        if let Some(ai) = read_alpha_image(r_sec, a_sec) {
            alpha_lights.push(AlphaLightItem {
                image_name: ai,
                tile_wx,
                tile_wy,
                direction,
            });
        }
    }

    let is_voxel = a_sec.map_or(false, |s| s.read_bool("Voxel", false));
    let remapable = a_sec.map_or(true, |s| s.read_bool("Remapable", true));
    let has_shadow = a_sec.map_or(true, |s| s.read_bool("Shadow", true));
    let has_turret = !is_aircraft && r_sec.map_or(false, |s| s.read_bool("Turret", false));
    let turret_offset = r_sec
        .and_then(|s| s.get("TurretOffset"))
        .and_then(|v| v.trim().parse::<f32>().ok())
        .or_else(|| {
            a_sec
                .and_then(|s| s.get("TurretOffset"))
                .and_then(|v| v.trim().parse::<f32>().ok())
        })
        .unwrap_or(0.0);
    let shadow_section = a_sec.map_or(0, |s| s.read_i32("ShadowIndex", 0).max(0) as usize);

    let ramp = if is_aircraft {
        0
    } else {
        canvas
            .ramp_by_cell
            .get(&(tile.rx, tile.ry))
            .copied()
            .unwrap_or(0)
    };
    let lift = ramp_pixel_lift(ramp, tile.z, canvas.tile_w, is_ra2);
    let bridge_px = if on_bridge { 4 * half_th } else { 0 };
    let bridge_z = if on_bridge { 4 * (half_th as i32) } else { 0 };
    let anchor_x = tile_wx + half_tw;
    let anchor_y = tile_wy + half_th - (lift as i64) - bridge_px;
    let cell_bottom_y = tile_wy + (canvas.tile_h as i64) - 1;
    let z_base = ((tile.rx as i32) + (tile.ry as i32)) * (half_th as i32);

    let (house_key, house_hsv) = resolve_house_hsv(doc, rules, named_colors, owner);
    let pal_kind = select_custom_or_default_pal(a_sec, PalKind::Unit);
    let pal = cache.get_lit_palette(
        pal_kind.clone(),
        &house_key,
        house_hsv,
        remapable,
        tile.z,
        canvas.lighting,
        canvas.apply_lighting,
        canvas.iso_rgb6,
        canvas.unit_rgb6,
        canvas.anim_rgb6,
    );

    if is_voxel {
        let body_params = VxlRenderParams {
            direction,
            ramp_type: ramp,
            turret_offset: 0.0,
            is_ra2_family: is_ra2,
            render_shadow: request.show_shadows && has_shadow,
            shadow_section,
        };
        let mut drew_any = false;
        if let Some(raster) = cache.render_vxl_cached(
            &a_img,
            &pal_kind,
            body_params,
            &house_key,
            remapable,
            tile.z,
            &pal,
        ) {
            blit_vxl_raster(
                canvas,
                &raster,
                anchor_x,
                anchor_y,
                cell_bottom_y,
                z_base,
                0,
                bridge_z,
                0,
                request.show_shadows && has_shadow,
            );
            drew_any = true;
        }
        if has_turret {
            let tur_params = VxlRenderParams {
                direction,
                ramp_type: ramp,
                turret_offset,
                is_ra2_family: is_ra2,
                render_shadow: false,
                shadow_section: 0,
            };
            let tur_stem = format!("{a_img}tur");
            if let Some(raster) = cache.render_vxl_cached(
                &tur_stem,
                &pal_kind,
                tur_params,
                &house_key,
                remapable,
                tile.z,
                &pal,
            ) {
                blit_vxl_raster(
                    canvas,
                    &raster,
                    anchor_x,
                    anchor_y,
                    cell_bottom_y,
                    z_base,
                    -2,
                    bridge_z,
                    0,
                    false,
                );
                drew_any = true;
            }
            let barl_stem = format!("{a_img}barl");
            if let Some(raster) = cache.render_vxl_cached(
                &barl_stem,
                &pal_kind,
                tur_params,
                &house_key,
                remapable,
                tile.z,
                &pal,
            ) {
                blit_vxl_raster(
                    canvas,
                    &raster,
                    anchor_x,
                    anchor_y,
                    cell_bottom_y,
                    z_base,
                    -3,
                    bridge_z,
                    0,
                    false,
                );
                drew_any = true;
            }
        }
        if drew_any {
            return Some(true);
        }
    }

    // SHP fallback (native SHP vehicles/aircraft or when VXL file is absent).
    if let Some(shp) = cache.load_shp(&r_img, &a_img, false, false) {
        let n = shp.frames.len();
        if n > 0 {
            let body_n = if has_shadow && n >= 2 { n / 2 } else { n };
            let f_idx = shp_vehicle_frame(direction, a_sec, is_ra2).min(body_n.saturating_sub(1));
            if request.show_shadows && has_shadow && n >= 2 {
                let sh_idx = (f_idx + n / 2).min(n - 1);
                blit_shp_shadow(
                    canvas,
                    shp,
                    sh_idx,
                    anchor_x,
                    anchor_y,
                    cell_bottom_y,
                    z_base + bridge_z,
                    3,
                    lift,
                    false,
                );
            }
            blit_shp_object(
                canvas,
                shp,
                f_idx,
                anchor_x,
                anchor_y,
                cell_bottom_y,
                z_base + bridge_z,
                2,
                0,
                lift,
                false,
                false,
                &pal,
            );
            return Some(true);
        }
    }

    // Also try VXL silently when art.ini was omitted but `<name>.vxl` exists in VFS.
    if !is_voxel {
        let body_params = VxlRenderParams {
            direction,
            ramp_type: ramp,
            turret_offset: 0.0,
            is_ra2_family: is_ra2,
            render_shadow: request.show_shadows && has_shadow,
            shadow_section,
        };
        if let Some(raster) = cache.render_vxl_cached(
            &a_img,
            &pal_kind,
            body_params,
            &house_key,
            remapable,
            tile.z,
            &pal,
        ) {
            blit_vxl_raster(
                canvas,
                &raster,
                anchor_x,
                anchor_y,
                cell_bottom_y,
                z_base,
                0,
                bridge_z,
                0,
                request.show_shadows && has_shadow,
            );
            return Some(true);
        }
    }

    Some(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::hva::IDENTITY_MATRIX_3X4;
    use crate::media::map::lzo::{encode_base64_lines, encode_format5};
    use crate::media::map::parser::parse_map;
    use crate::media::shp::{encode_shp_ts, ShpFormat, ShpFrame, ShpFrameCompression};
    use crate::media::vxl::{write_vxl, VxlSection, VxlVoxel};
    use crate::media::vxl_normals::NORMAL_TYPE_RA2;
    use crate::mix::vfs::VfsSummary;

    struct MemVfs(HashMap<String, Vec<u8>>);

    impl MapAssetSource for MemVfs {
        fn has_file(&self, name: &str) -> bool {
            self.0.contains_key(&name.to_ascii_lowercase())
        }
        fn find_origin(&self, name: &str) -> Option<String> {
            self.has_file(name).then(|| "mem".to_string())
        }
        fn read_file(&self, name: &str) -> Option<Vec<u8>> {
            self.0.get(&name.to_ascii_lowercase()).cloned()
        }
        fn read_file_with_origin(&self, name: &str) -> Option<(Vec<u8>, String)> {
            self.read_file(name).map(|b| (b, "mem".to_string()))
        }
        fn vfs_summary(&self) -> VfsSummary {
            VfsSummary {
                roots: vec!["mem".to_string()],
                loaded_archives: Vec::new(),
                indexed_entries: self.0.len(),
                warnings: Vec::new(),
            }
        }
    }

    fn make_solid_shp(w: u16, h: u16, color_idx: u8, with_shadow: bool) -> Vec<u8> {
        let len = (w as usize) * (h as usize);
        let mut frames = vec![ShpFrame::from_canvas(
            w,
            h,
            &vec![color_idx; len],
            ShpFrameCompression::Raw,
            [0, 0, 0],
            0,
            None,
        )];
        if with_shadow {
            frames.push(ShpFrame::from_canvas(
                w,
                h,
                &vec![1u8; len],
                ShpFrameCompression::Raw,
                [0, 0, 0],
                0,
                None,
            ));
        }
        let doc = ShpDocument {
            format: ShpFormat::Ts,
            width: w,
            height: h,
            frames,
        };
        encode_shp_ts(&doc, false, false, false, None).expect("encode shp")
    }

    fn make_tiny_vxl(color: u8) -> Vec<u8> {
        let mut voxels = Vec::new();
        for z in 0..4u8 {
            for y in 0..4u8 {
                for x in 0..4u8 {
                    voxels.push(VxlVoxel {
                        x,
                        y,
                        z,
                        color,
                        normal: 0,
                    });
                }
            }
        }
        let sec = VxlSection {
            name: "BODY".to_string(),
            unknown_1: 1,
            unknown_2: 0,
            size: [4, 4, 4],
            scale: 1.0,
            transform: IDENTITY_MATRIX_3X4,
            min_bounds: [-2.0, -2.0, 0.0],
            max_bounds: [2.0, 2.0, 4.0],
            normal_type: NORMAL_TYPE_RA2,
            voxels,
            exposed_face_count: 0,
            out_of_range_normals: 0,
            min_occ: Some([0, 0, 0]),
            max_occ: Some([3, 3, 3]),
        };
        let doc = VxlDocument {
            palette_count: 1,
            num_limbs_header_2: 1,
            remap_start: 16,
            remap_end: 31,
            raw_palette: [0u8; 768],
            sections: vec![sec],
            parse_warnings: Vec::new(),
        };
        write_vxl(&doc).expect("write vxl")
    }

    #[test]
    fn object_compositor_depth_sorts_remaps_renders_vxl_and_counts_missing() {
        let mut raw_tiles = Vec::new();
        for ry in 1u16..=10 {
            for rx in 1u16..=10 {
                raw_tiles.extend_from_slice(&rx.to_le_bytes());
                raw_tiles.extend_from_slice(&ry.to_le_bytes());
                raw_tiles.extend_from_slice(&0u32.to_le_bytes());
                raw_tiles.push(0);
                raw_tiles.push(0);
                raw_tiles.push(0);
            }
        }
        let iso = encode_base64_lines(&encode_format5(&raw_tiles), 70);
        let mut map_text = String::from(
            "[Basic]\nName=ObjTest\nNewINIFormat=4\nMultiplayerOnly=yes\n\n\
             [Map]\nTheater=TEMPERATE\nSize=0,0,6,6\nLocalSize=0,0,6,6\n\n\
             [Houses]\n0=Americans\n1=Russians\n\n\
             [Americans]\nColor=Blue\n\n\
             [Russians]\nColor=Red\n\n\
             [Terrain]\n4005=TREE01\n\n\
             [Structures]\n\
             0=Russians,BLDA,256,4,4,0,None,1,0,0,0,1,None,None,None,0\n\
             1=Americans,BLDB,256,5,5,0,None,1,0,0,0,1,None,None,None,0\n\
             2=Americans,MISSINGBLD,256,4,5,0,None,1,0,0,0,1,None,None,None,0\n\n\
             [Units]\n\
             0=Russians,MTNK,256,4,6,64,Guard,None,0,0,0,0\n\
             1=Russians,INVISUNIT,256,5,6,64,Guard,None,0,0,0,0\n\n\
             [Infantry]\n\
             0=Americans,GI,256,6,4,0,Guard,64,None,0,0,0\n\n\
             [IsoMapPack5]\n",
        );
        for (i, l) in iso.iter().enumerate() {
            map_text.push_str(&format!("{}={l}\n", i + 1));
        }
        let doc = parse_map("obj.mpr", map_text.as_bytes());

        let rules = IniDocument::parse(
            "[Colors]\nRed=0,255,255\nBlue=160,255,255\n\n\
             [BLDA]\nImage=BLDA\n[BLDB]\nImage=BLDB\n[MTNK]\nImage=MTNK\n\
             [INVISUNIT]\nInvisibleInGame=yes\n[GI]\nImage=GI\n",
        );
        let art = IniDocument::parse(
            "[BLDA]\nFoundation=1x1\n[BLDB]\nFoundation=1x1\n[MTNK]\nVoxel=yes\n[GI]\nSequence=GISeq\n[GISeq]\nReady=0,1,1\n",
        );

        let mut files = HashMap::new();
        // Both buildings use remap index 16 (brightest house shade) and overlap around screen midpoint.
        files.insert("blda.shp".to_string(), make_solid_shp(20, 40, 16, true));
        files.insert("bldb.shp".to_string(), make_solid_shp(20, 40, 16, true));
        files.insert("tree01.tem".to_string(), make_solid_shp(12, 16, 40, true));
        files.insert("gi.shp".to_string(), make_solid_shp(8, 12, 16, false));
        files.insert("mtnk.vxl".to_string(), make_tiny_vxl(16));
        let vfs = MemVfs(files);

        let cw = 360i32;
        let ch = 180i32;
        let mut rgba = vec![80u8; (cw * ch * 4) as usize];
        let mut zbuf = vec![0i16; (cw * ch) as usize];
        let mut pal6 = [[30u8, 30, 30]; 256];
        pal6[40] = [10, 50, 12];
        let ramps = HashMap::new();

        let mut canvas = ObjectCanvas {
            rgba: &mut rgba,
            zbuf: &mut zbuf,
            buf_w: cw,
            buf_h: ch,
            crop_left: 0,
            crop_top: 0,
            crop_width: cw as u32,
            crop_height: ch as u32,
            step: 1,
            tile_w: 60,
            tile_h: 30,
            engine: "ra2",
            extension: ".tem",
            new_theater_char: 'T',
            lighting: MapLighting::default(),
            apply_lighting: false,
            iso_rgb6: &pal6,
            unit_rgb6: &pal6,
            anim_rgb6: &pal6,
            ramp_by_cell: &ramps,
        };

        let req = MapRenderRequest::default();
        let counts = render_map_objects(&doc, &req, &vfs, Some(&rules), Some(&art), &mut canvas);
        assert_eq!(counts.rendered_buildings, 2);
        assert_eq!(counts.rendered_terrain_objects, 1);
        assert_eq!(counts.rendered_units, 1);
        assert_eq!(counts.rendered_infantry, 1);
        assert_eq!(counts.missing_objects, 1);

        // Building B (5,5, closer to camera, Blue) must sit in front of Building A (4,4, Red) at overlap.
        let t_a = doc.tile_at_r(4, 4).unwrap();
        let t_b = doc.tile_at_r(5, 5).unwrap();
        let ov_x = ((t_b.dx as i32) * 30 + 30) as usize;
        let ov_y = ((t_a.dy as i32) * 15 + 15) as usize;
        let off = (ov_y * cw as usize + ov_x) * 4;
        assert!(
            canvas.rgba[off + 2] > canvas.rgba[off],
            "closer blue building should occlude farther red building at ({ov_x},{ov_y}): {:?}",
            &canvas.rgba[off..off + 4]
        );

        // Extreme unclamped INI values must saturate without panic, and distinct palettes must not alias in VXL cache.
        let extreme_rules = IniDocument::parse(
            "[BLDA]\nImage=BLDA\nTurret=yes\nTurretAnim=MTNKTUR\nTurretAnimIsVoxel=yes\nTurretAnimZAdjust=-2147483648\n\
             [GI]\nImage=GI\n",
        );
        let extreme_art = IniDocument::parse(
            "[BLDA]\nFoundation=1x1\nNormalYSort=2147483647\nNormalZAdjust=-2147483648\n\
             IdleAnim=BLDA\nIdleAnimZAdjust=-2147483648\nIdleAnimYSort=2147483647\n\
             [GI]\nSequence=BigSeq\n[BigSeq]\nReady=18446744073709551615,1,18446744073709551615\n",
        );
        let _ = render_map_objects(&doc, &req, &vfs, Some(&extreme_rules), Some(&extreme_art), &mut canvas);

        let mut pal_a = [[0u8; 3]; 256];
        let mut pal_b = [[0u8; 3]; 256];
        pal_a[16] = [240, 20, 20];
        pal_b[16] = [20, 240, 20];
        let mut cache = ObjectAssetCache::new(&vfs, "ra2", ".tem", 'T');
        let vp = VxlRenderParams {
            direction: 64,
            ramp_type: 0,
            turret_offset: 0.0,
            is_ra2_family: true,
            render_shadow: false,
            shadow_section: 0,
        };
        let ra = cache
            .render_vxl_cached("mtnk", &PalKind::Unit, vp, "red", false, 0, &pal_a)
            .expect("unit pal raster");
        let rb = cache
            .render_vxl_cached("mtnk", &PalKind::Iso, vp, "red", false, 0, &pal_b)
            .expect("iso pal raster");
        assert_ne!(ra.rgba, rb.rgba, "distinct PalKind entries must not alias in VxlCacheKey");
    }
}
