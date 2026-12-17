//! Theater INI tileset catalog, VFS probe helper, embedded `[PreviewPack]` renderer,
//! HD isometric TMP/SHP terrain renderer, image scaling/encoding helpers, and binary wire packing.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::builtin_palettes::lookup_builtin_palette;
use crate::media::map::parser::{IniDocument, MapDocument, MapLighting, MapSmudge};
use crate::media::pal::parse_palette;
use crate::media::shp::{detect_and_parse_shp, ShpDocument};
use crate::media::tmp::{parse_tmp, TmpDocument};
use crate::mix::vfs::{MapVfs, VfsSummary};

/// Hard output dimension cap (width or height) applied to rendered map previews.
pub const MAX_MAP_OUTPUT_DIM: u32 = 8192;
/// Hard working pixel-buffer memory cap (128 MiB) protecting against oversized canvases.
pub const MAX_MAP_SURFACE_BYTES: usize = 128 * 1024 * 1024;

/// Static 4x4 Latin square used for deterministic variant selection on small tile sets
/// and high-bridge deck spans.
const VARIANT_PATTERN_4: [usize; 16] = [
    0, 1, 2, 3,
    3, 2, 1, 0,
    2, 3, 0, 1,
    1, 0, 3, 2,
];

/// High-contrast player colors assigned to spawn markers `1..=8`.
const SPAWN_MARKER_COLORS: [[u8; 3]; 8] = [
    [255, 214, 48],  // Gold
    [239, 68, 68],   // Red
    [59, 130, 246],  // Blue
    [34, 197, 94],   // Green
    [249, 115, 22],  // Orange
    [6, 182, 212],   // Cyan
    [192, 132, 252], // Purple
    [244, 114, 182], // Pink
];

/// 5x7 monochrome bitmap glyphs for spawn digits `'1'..='8'`.
const DIGIT_GLYPHS_5X7: [[u8; 7]; 8] = [
    [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
    [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110], // 3
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
    [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110], // 6
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
];

/// Abstraction over read-only map asset lookup (`MapVfs` in production or in-memory test fixtures).
pub trait MapAssetSource {
    fn has_file(&self, name: &str) -> bool;
    fn find_origin(&self, name: &str) -> Option<String>;
    fn read_file(&self, name: &str) -> Option<Vec<u8>>;
    fn read_file_with_origin(&self, name: &str) -> Option<(Vec<u8>, String)>;
    fn vfs_summary(&self) -> VfsSummary;
}

impl MapAssetSource for MapVfs {
    fn has_file(&self, name: &str) -> bool {
        MapVfs::has_file(self, name)
    }

    fn find_origin(&self, name: &str) -> Option<String> {
        MapVfs::find_origin(self, name)
    }

    fn read_file(&self, name: &str) -> Option<Vec<u8>> {
        MapVfs::read_file(self, name)
    }

    fn read_file_with_origin(&self, name: &str) -> Option<(Vec<u8>, String)> {
        MapVfs::read_file_with_origin(self, name)
    }

    fn vfs_summary(&self) -> VfsSummary {
        MapVfs::summary(self)
    }
}

fn default_mode() -> String {
    "terrain".to_string()
}

/// Normalizes a map render mode string to `"embedded"` or `"terrain"`, coercing legacy
/// `"minimap"` and `"hd_terrain"` / `"hd-terrain"` aliases to `"terrain"`.
pub fn normalize_map_render_mode(raw: &str) -> AmeResult<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "embedded" => Ok("embedded"),
        "" | "terrain" | "hd_terrain" | "hd-terrain" | "minimap" => Ok("terrain"),
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported map render mode '{other}' (expected 'embedded' or 'terrain')."
        ))),
    }
}

fn default_crop_mode() -> String {
    "local".to_string()
}

fn default_max_dimension() -> u32 {
    2048
}

fn default_true() -> bool {
    true
}

/// Request options accepted by `render_map_preview`, `inject_map_preview`, and `export_map_image`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapRenderRequest {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub custom_game_dir: Option<String>,
    #[serde(default = "default_crop_mode")]
    pub crop_mode: String,
    #[serde(default = "default_max_dimension")]
    pub max_dimension: u32,
    #[serde(default, rename = "maxWidth")]
    pub max_width: Option<u32>,
    #[serde(default, rename = "maxHeight")]
    pub max_height: Option<u32>,
    #[serde(default = "default_true")]
    pub show_markers: bool,
    #[serde(default = "default_true")]
    pub show_lighting: bool,
    #[serde(default)]
    pub ion_lighting: bool,
    #[serde(default = "default_true")]
    pub show_overlays: bool,
    #[serde(default = "default_true")]
    pub show_ore: bool,
    #[serde(default = "default_true")]
    pub show_smudges: bool,
    #[serde(default)]
    pub show_grid: bool,
    #[serde(default)]
    pub show_local_border: bool,
    #[serde(default = "default_true")]
    pub draw_bridges: bool,
    #[serde(default)]
    pub prefer_builtin_palette: bool,
    #[serde(default = "default_true")]
    pub show_objects: bool,
    #[serde(default = "default_true")]
    pub show_buildings: bool,
    #[serde(default = "default_true")]
    pub show_terrain_objects: bool,
    #[serde(default = "default_true")]
    pub show_infantry: bool,
    #[serde(default = "default_true")]
    pub show_units: bool,
    #[serde(default = "default_true")]
    pub show_aircraft: bool,
    #[serde(default = "default_true")]
    pub show_shadows: bool,
    #[serde(default = "default_true")]
    pub show_alpha_lights: bool,
}

impl Default for MapRenderRequest {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            engine: None,
            profile_id: None,
            custom_game_dir: None,
            crop_mode: default_crop_mode(),
            max_dimension: default_max_dimension(),
            max_width: None,
            max_height: None,
            show_markers: true,
            show_lighting: true,
            ion_lighting: false,
            show_overlays: true,
            show_ore: true,
            show_smudges: true,
            show_grid: false,
            show_local_border: false,
            draw_bridges: true,
            prefer_builtin_palette: false,
            show_objects: true,
            show_buildings: true,
            show_terrain_objects: true,
            show_infantry: true,
            show_units: true,
            show_aircraft: true,
            show_shadows: true,
            show_alpha_lights: true,
        }
    }
}

/// Metadata JSON header returned alongside rendered map RGBA8 pixels.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapRenderStats {
    pub mode: String,
    pub engine: String,
    pub theater: String,
    pub width: u32,
    pub height: u32,
    pub full_width: u32,
    pub full_height: u32,
    pub scale_factor: f64,
    pub rendered_tiles: usize,
    pub missing_tiles: usize,
    pub rendered_overlays: usize,
    pub rendered_smudges: usize,
    #[serde(default)]
    pub rendered_buildings: usize,
    #[serde(default)]
    pub rendered_terrain_objects: usize,
    #[serde(default)]
    pub rendered_units: usize,
    #[serde(default)]
    pub rendered_infantry: usize,
    #[serde(default)]
    pub rendered_aircraft: usize,
    #[serde(default)]
    pub missing_objects: usize,
    pub loaded_archives: usize,
    pub used_builtin_palette: bool,
    pub palette_source: String,
    pub render_ms: u64,
    pub warnings: Vec<String>,
}

/// Result returned by `probe_map_vfs` describing resolved theater assets and search roots.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapVfsProbeResult {
    pub engine: String,
    pub theater: String,
    pub roots: Vec<String>,
    pub loaded_archives: Vec<String>,
    pub indexed_entries: usize,
    pub found_theater_ini: Option<String>,
    pub found_iso_pal: Option<String>,
    pub found_theater_pal: Option<String>,
    pub found_rules_ini: Option<String>,
    pub found_art_ini: Option<String>,
    pub using_builtin_palette: bool,
    pub warnings: Vec<String>,
}

/// Completed RGBA8 map preview together with rendering statistics.
#[derive(Debug, Clone)]
pub struct MapRenderedImage {
    pub width: u32,
    pub height: u32,
    pub stats: MapRenderStats,
    pub rgba: Vec<u8>,
}

/// Static asset filenames for one `(engine, theater)` combination.
#[derive(Debug, Clone, Copy)]
struct TheaterSpec {
    theater_key: &'static str,
    ini_primary: &'static str,
    ini_fallback: &'static str,
    extension: &'static str,
    new_theater_char: char,
    iso_pal: &'static str,
    theater_pal: &'static str,
    unit_pal: &'static str,
    is_new_urban: bool,
}

/// Resolves normalized engine identifier (`"ts" | "fs" | "ra2" | "yr"`) for rendering and VFS probe.
pub fn resolve_effective_engine(
    doc: &MapDocument,
    engine_override: Option<&str>,
) -> (String, Option<String>) {
    let raw = engine_override
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "auto")
        .unwrap_or_else(|| doc.detected_engine.to_ascii_lowercase());

    let th = doc.theater.trim().to_ascii_uppercase();
    let is_yr_only_theater = matches!(th.as_str(), "NEWURBAN" | "DESERT" | "LUNAR");

    let base = match raw.as_str() {
        "ts" | "fs" | "ra2" | "yr" => raw,
        _ => {
            if is_yr_only_theater {
                "yr".to_string()
            } else {
                "ra2".to_string()
            }
        }
    };

    if is_yr_only_theater && base != "yr" {
        let note = format!(
            "Theater {th} requires Yuri's Revenge assets; switched engine from '{}' to 'yr'.",
            base.to_ascii_uppercase()
        );
        return ("yr".to_string(), Some(note));
    }
    if th == "URBAN" && (base == "ts" || base == "fs") {
        let note = format!(
            "Theater URBAN is not native to {}; switched engine to 'ra2'.",
            base.to_ascii_uppercase()
        );
        return ("ra2".to_string(), Some(note));
    }

    (base, None)
}

fn tile_dims_for_engine(engine: &str) -> (i32, i32) {
    if matches!(engine, "ts" | "fs") {
        (48, 24)
    } else {
        (60, 30)
    }
}

fn is_ra2_family(engine: &str) -> bool {
    matches!(engine, "ra2" | "yr")
}

fn theater_spec(engine: &str, theater: &str) -> TheaterSpec {
    let is_yr = engine == "yr";
    match theater.trim().to_ascii_uppercase().as_str() {
        "SNOW" => TheaterSpec {
            theater_key: "SNOW",
            ini_primary: if is_yr { "snowmd.ini" } else { "snow.ini" },
            ini_fallback: "snow.ini",
            extension: ".sno",
            new_theater_char: 'A',
            iso_pal: "isosno.pal",
            theater_pal: "snow.pal",
            unit_pal: "unitsno.pal",
            is_new_urban: false,
        },
        "URBAN" => TheaterSpec {
            theater_key: "URBAN",
            ini_primary: if is_yr { "urbanmd.ini" } else { "urban.ini" },
            ini_fallback: "urban.ini",
            extension: ".urb",
            new_theater_char: 'U',
            iso_pal: "isourb.pal",
            theater_pal: "urban.pal",
            unit_pal: "uniturb.pal",
            is_new_urban: false,
        },
        "NEWURBAN" => TheaterSpec {
            theater_key: "NEWURBAN",
            ini_primary: "urbannmd.ini",
            ini_fallback: "urbann.ini",
            extension: ".ubn",
            new_theater_char: 'N',
            iso_pal: "isoubn.pal",
            theater_pal: "urbann.pal",
            unit_pal: "unitubn.pal",
            is_new_urban: true,
        },
        "DESERT" => TheaterSpec {
            theater_key: "DESERT",
            ini_primary: "desertmd.ini",
            ini_fallback: "desert.ini",
            extension: ".des",
            new_theater_char: 'D',
            iso_pal: "isodes.pal",
            theater_pal: "desert.pal",
            unit_pal: "unitdes.pal",
            is_new_urban: false,
        },
        "LUNAR" => TheaterSpec {
            theater_key: "LUNAR",
            ini_primary: "lunarmd.ini",
            ini_fallback: "lunar.ini",
            extension: ".lun",
            new_theater_char: 'L',
            iso_pal: "isolun.pal",
            theater_pal: "lunar.pal",
            unit_pal: "unitlun.pal",
            is_new_urban: false,
        },
        _ => TheaterSpec {
            theater_key: "TEMPERATE",
            ini_primary: if is_yr { "temperatmd.ini" } else { "temperat.ini" },
            ini_fallback: "temperat.ini",
            extension: ".tem",
            new_theater_char: 'T',
            iso_pal: "isotem.pal",
            theater_pal: "temperat.pal",
            unit_pal: "unittem.pal",
            is_new_urban: false,
        },
    }
}

fn rules_art_candidates(engine: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match engine {
        "yr" => (&["rulesmd.ini", "rules.ini"], &["artmd.ini", "art.ini"]),
        "fs" => (&["rules.ini"], &["art.ini", "artmd.ini"]),
        _ => (&["rules.ini"], &["art.ini"]),
    }
}

fn find_first_origin(vfs: &dyn MapAssetSource, names: &[&str]) -> Option<String> {
    for &name in names {
        if let Some(origin) = vfs.find_origin(name) {
            return Some(format!("{name} ({origin})"));
        }
        if vfs.has_file(name) {
            return Some(name.to_string());
        }
    }
    None
}

fn lookup_builtin_pal_6bit(engine: &str, pal_name: &str) -> Option<([[u8; 3]; 256], String)> {
    let lower = pal_name.to_ascii_lowercase();
    let prefixes: &[&str] = match engine {
        "ts" | "fs" => &["ts", "ra2", "yr"],
        "yr" => &["yr", "ra2", "ts"],
        _ => &["ra2", "yr", "ts"],
    };
    for &prefix in prefixes {
        let id = format!("{prefix}/{lower}");
        if let Some(asset) = lookup_builtin_palette(&id) {
            if let Ok(info) = parse_palette(asset.bytes) {
                let mut out = [[0u8; 3]; 256];
                for (i, c) in info.colors_rgb6.iter().take(256).enumerate() {
                    out[i] = *c;
                }
                return Some((out, format!("builtin:{id}")));
            }
        }
    }
    None
}

fn load_palette_6bit(
    engine: &str,
    pal_name: &str,
    vfs: Option<&dyn MapAssetSource>,
    prefer_builtin: bool,
) -> ([[u8; 3]; 256], bool, String) {
    let try_vfs = || -> Option<([[u8; 3]; 256], bool, String)> {
        let v = vfs?;
        let (bytes, origin) = v.read_file_with_origin(pal_name)?;
        let info = parse_palette(&bytes).ok()?;
        let mut out = [[0u8; 3]; 256];
        for (i, c) in info.colors_rgb6.iter().take(256).enumerate() {
            out[i] = *c;
        }
        Some((out, false, format!("{pal_name} ({origin})")))
    };

    if prefer_builtin {
        if let Some((pal, src)) = lookup_builtin_pal_6bit(engine, pal_name) {
            return (pal, true, src);
        }
        if let Some(res) = try_vfs() {
            return res;
        }
    } else {
        if let Some(res) = try_vfs() {
            return res;
        }
        if let Some((pal, src)) = lookup_builtin_pal_6bit(engine, pal_name) {
            return (pal, true, src);
        }
    }

    let mut gray = [[0u8; 3]; 256];
    for (i, slot) in gray.iter_mut().enumerate() {
        let v = (i >> 2) as u8;
        *slot = [v, v, v];
    }
    (gray, true, "builtin:grayscale".to_string())
}

/// Probes `vfs` for the theater INI, palettes, and rules/art INIs matching `doc`.
pub fn probe_map_vfs(
    doc: &MapDocument,
    engine_override: Option<&str>,
    vfs: Option<&dyn MapAssetSource>,
) -> MapVfsProbeResult {
    let (engine, engine_note) = resolve_effective_engine(doc, engine_override);
    let spec = theater_spec(&engine, &doc.theater);
    let mut warnings = Vec::new();
    if let Some(note) = engine_note {
        warnings.push(note);
    }

    let Some(vfs) = vfs else {
        warnings.push("No game directory or archive source configured; using built-in fallback palette.".to_string());
        return MapVfsProbeResult {
            engine,
            theater: spec.theater_key.to_string(),
            roots: Vec::new(),
            loaded_archives: Vec::new(),
            indexed_entries: 0,
            found_theater_ini: None,
            found_iso_pal: None,
            found_theater_pal: None,
            found_rules_ini: None,
            found_art_ini: None,
            using_builtin_palette: true,
            warnings,
        };
    };

    let summary = vfs.vfs_summary();
    warnings.extend(summary.warnings);

    let ini_names = if spec.ini_primary == spec.ini_fallback {
        vec![spec.ini_primary]
    } else {
        vec![spec.ini_primary, spec.ini_fallback]
    };
    let found_theater_ini = find_first_origin(vfs, &ini_names);
    let found_iso_pal = find_first_origin(vfs, &[spec.iso_pal]);
    let found_theater_pal = find_first_origin(vfs, &[spec.theater_pal]);
    let (rules_cands, art_cands) = rules_art_candidates(&engine);
    let found_rules_ini = find_first_origin(vfs, rules_cands);
    let found_art_ini = find_first_origin(vfs, art_cands);
    let using_builtin_palette = found_iso_pal.is_none();

    if found_theater_ini.is_none() {
        warnings.push(format!(
            "Theater definition '{}' not found in configured roots; HD terrain will use flat fallback tiles.",
            spec.ini_primary
        ));
    }
    if using_builtin_palette {
        warnings.push(format!(
            "Palette '{}' not found in VFS; falling back to bundled original palette.",
            spec.iso_pal
        ));
    }

    MapVfsProbeResult {
        engine,
        theater: spec.theater_key.to_string(),
        roots: summary.roots,
        loaded_archives: summary.loaded_archives,
        indexed_entries: summary.indexed_entries,
        found_theater_ini,
        found_iso_pal,
        found_theater_pal,
        found_rules_ini,
        found_art_ini,
        using_builtin_palette,
        warnings,
    }
}

/// Quantizes lighting intensity onto the engine's 63-step remap table (`0..=62 / 31.0`).
#[inline]
fn quantize_engine_intensity(intensity: f64) -> f64 {
    let brightness = (intensity * 1000.0).clamp(0.0, 2000.0) as i32;
    let shade = ((261 * brightness) >> 11).min(254);
    let level = ((127 * shade * 62) / 32258).min(62);
    level as f64 / 31.0
}

/// Computes an RGB8 palette for elevation `level` using Westwood ambient/tint normalization.
pub(crate) fn build_lit_palette_rgb8(
    orig_rgb6: &[[u8; 3]; 256],
    lighting: MapLighting,
    level: i32,
    apply_lighting: bool,
    is_object_palette: bool,
) -> [[u8; 3]; 256] {
    let mut out = [[0u8; 3]; 256];
    let (rmult, gmult, bmult) = if !apply_lighting {
        (1.0, 1.0, 1.0)
    } else {
        let amb = (lighting.ambient - lighting.ground + lighting.level * (level as f64)).clamp(0.0, 2.0);
        let tr = lighting.red.clamp(0.0, 2.0);
        let tg = lighting.green.clamp(0.0, 2.0);
        let tb = lighting.blue.clamp(0.0, 2.0);
        let m = tr.max(tg).max(tb);
        if m < 0.001 {
            (0.0, 0.0, 0.0)
        } else {
            let intensity = quantize_engine_intensity((amb * m).min(2.0));
            (intensity * (tr / m), intensity * (tg / m), intensity * (tb / m))
        }
    };

    for i in 0..256 {
        let (rm, gm, bm) = if is_object_palette && (240..=254).contains(&i) {
            (1.0, 1.0, 1.0)
        } else {
            (rmult, gmult, bmult)
        };
        let r = ((orig_rgb6[i][0] as f64) * rm / 63.0 * 255.0).clamp(0.0, 255.0) as u8;
        let g = ((orig_rgb6[i][1] as f64) * gm / 63.0 * 255.0).clamp(0.0, 255.0) as u8;
        let b = ((orig_rgb6[i][2] as f64) * bm / 63.0 * 255.0).clamp(0.0, 255.0) as u8;
        out[i] = [r, g, b];
    }
    out
}

/// Applies a simple 16-shade remap gradient onto indices `16..=31` (used for TS tiberium tinting).
fn apply_simple_remap(orig_rgb6: &[[u8; 3]; 256], base_rgb: [u8; 3]) -> [[u8; 3]; 256] {
    let mut copy = *orig_rgb6;
    for i in 0..16 {
        let t = 1.0 - (i as f64 / 15.5);
        copy[16 + i] = [
            ((base_rgb[0] as f64 * t) * 63.0 / 255.0).clamp(0.0, 63.0) as u8,
            ((base_rgb[1] as f64 * t) * 63.0 / 255.0).clamp(0.0, 63.0) as u8,
            ((base_rgb[2] as f64 * t) * 63.0 / 255.0).clamp(0.0, 63.0) as u8,
        ];
    }
    copy
}

fn active_lighting(doc: &MapDocument, request: &MapRenderRequest) -> MapLighting {
    if !request.show_lighting {
        return MapLighting {
            ambient: 1.0,
            level: 0.0,
            red: 1.0,
            green: 1.0,
            blue: 1.0,
            ground: 0.0,
            has_ion: false,
        };
    }
    if request.ion_lighting {
        if let Some(ion) = doc.ion_lighting {
            return ion;
        }
        return MapLighting {
            ambient: (doc.lighting.ambient * 0.72).clamp(0.18, 2.0),
            level: doc.lighting.level,
            red: (doc.lighting.red * 0.62).clamp(0.0, 2.0),
            green: (doc.lighting.green * 0.84).clamp(0.0, 2.0),
            blue: (doc.lighting.blue * 1.25).clamp(0.0, 2.0),
            ground: doc.lighting.ground,
            has_ion: true,
        };
    }
    doc.lighting
}

#[derive(Debug, Clone, Copy)]
struct PixelRect {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
}

fn compute_world_rects(
    doc: &MapDocument,
    tile_w: i32,
    tile_h: i32,
) -> (PixelRect, PixelRect, u32, u32) {
    let fw = doc.full_size.width.max(1);
    let fh = doc.full_size.height.max(1);
    let surface_w = fw.saturating_mul(tile_w).max(tile_w);
    let surface_h = fh.saturating_mul(tile_h).max(tile_h);

    let full_left = if fw > 2 { tile_w / 2 } else { 0 };
    let full_top = if fh > 2 { tile_h / 2 } else { 0 };
    let full_right = if fw > 2 {
        ((fw - 1) * tile_w).max(full_left + tile_w).min(surface_w)
    } else {
        surface_w
    };
    let full_bottom = if fh > 2 {
        (surface_h - tile_h / 2).max(full_top + tile_h).min(surface_h)
    } else {
        surface_h
    };
    let full_rect = PixelRect {
        left: full_left,
        top: full_top,
        width: (full_right - full_left).max(1) as u32,
        height: (full_bottom - full_top).max(1) as u32,
    };

    let loc = doc.local_size;
    let local_rect = if loc.width > 0 && loc.height > 0 && fw > 2 && fh > 2 {
        let sw64 = surface_w as i64;
        let sh64 = surface_h as i64;
        let tw64 = tile_w as i64;
        let th64 = tile_h as i64;
        let lx = loc.x as i64;
        let ly = loc.y as i64;
        let lw = loc.width as i64;
        let lh = loc.height as i64;
        let l = (lx * tw64).clamp(0, sw64 - 1);
        let t = ((ly - 3).max(0) * th64 + th64 / 2).clamp(0, sh64 - 1);
        let r = ((lx + lw) * tw64).clamp(l + 1, sw64);
        let b = ((ly - 3 + lh + 5).max(1) * th64).clamp(t + 1, sh64);
        PixelRect {
            left: l as i32,
            top: t as i32,
            width: (r - l).max(1) as u32,
            height: (b - t).max(1) as u32,
        }
    } else {
        full_rect
    };

    (full_rect, local_rect, surface_w as u32, surface_h as u32)
}

fn compute_target_dims(
    src_w: u32,
    src_h: u32,
    max_dimension: u32,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> (u32, u32, bool) {
    let sw = src_w.max(1);
    let sh = src_h.max(1);
    let (cap_w, cap_h, user_unlimited) = if max_width.is_some() || max_height.is_some() {
        let cw = max_width
            .filter(|&v| v > 0)
            .map_or(MAX_MAP_OUTPUT_DIM, |v| v.min(MAX_MAP_OUTPUT_DIM));
        let ch = max_height
            .filter(|&v| v > 0)
            .map_or(MAX_MAP_OUTPUT_DIM, |v| v.min(MAX_MAP_OUTPUT_DIM));
        let unlimited = max_width.unwrap_or(0) == 0 && max_height.unwrap_or(0) == 0;
        (cw, ch, unlimited)
    } else {
        let cap = if max_dimension == 0 {
            MAX_MAP_OUTPUT_DIM
        } else {
            max_dimension.min(MAX_MAP_OUTPUT_DIM)
        };
        (cap, cap, max_dimension == 0)
    };

    let mut capped_by_safety = false;
    let mut scale = 1.0f64;
    if sw > cap_w || sh > cap_h {
        scale = (cap_w as f64 / sw as f64).min(cap_h as f64 / sh as f64);
        if user_unlimited {
            capped_by_safety = true;
        }
    }
    let mut ow = ((sw as f64 * scale).round() as u32)
        .max(1)
        .min(cap_w)
        .min(sw);
    let mut oh = ((sh as f64 * scale).round() as u32)
        .max(1)
        .min(cap_h)
        .min(sh);

    let bytes = (ow as u64).saturating_mul(oh as u64).saturating_mul(4);
    if bytes > MAX_MAP_SURFACE_BYTES as u64 {
        let shrink = ((MAX_MAP_SURFACE_BYTES as f64) / (bytes as f64)).sqrt();
        ow = ((ow as f64 * shrink).floor() as u32).max(1);
        oh = ((oh as f64 * shrink).floor() as u32).max(1);
        capped_by_safety = true;
    }

    (ow, oh, capped_by_safety)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OreKind {
    None,
    Riparius,
    Cruentus,
    Vinifera,
    Aboreus,
}

#[inline]
fn classify_ore(overlay_id: u8) -> OreKind {
    match overlay_id {
        102..=121 => OreKind::Riparius,
        27..=38 => OreKind::Cruentus,
        127..=146 => OreKind::Vinifera,
        147..=166 => OreKind::Aboreus,
        _ => OreKind::None,
    }
}

#[inline]
fn is_high_bridge(overlay_id: u8, engine: &str) -> bool {
    matches!(overlay_id, 24 | 25 | 237 | 238)
        || (!is_ra2_family(engine) && matches!(overlay_id, 59 | 60))
}

#[inline]
fn pooled_ore_overlay_id(overlay_id: u8, rx: u16, ry: u16, ramp_type: u8) -> u8 {
    let (min_id, max_id) = match classify_ore(overlay_id) {
        OreKind::None => return overlay_id,
        OreKind::Riparius => (102usize, 121usize),
        OreKind::Cruentus => (27usize, 38usize),
        OreKind::Vinifera => (127usize, 146usize),
        OreKind::Aboreus => (147usize, 166usize),
    };
    let total = max_id - min_id + 1;
    let num_flat = total.min(12);
    let num_slopes = total.saturating_sub(num_flat);
    let prod = (rx as usize).wrapping_mul(ry as usize);
    if (1..=4).contains(&ramp_type) && num_slopes >= 8 {
        (min_id + num_flat + (prod % 2) + ((ramp_type as usize) - 1) * 2) as u8
    } else {
        (min_id + (prod % num_flat)) as u8
    }
}

#[inline]
pub(crate) fn apply_new_theater_char(
    engine: &str,
    art_name: &str,
    image_name: &str,
    nt_char: char,
) -> String {
    let art_bytes = art_name.as_bytes();
    let mut img_bytes = image_name.as_bytes().to_vec();
    if art_bytes.len() < 2 || img_bytes.len() < 2 {
        return image_name.to_string();
    }
    let c0 = (art_bytes[0] as char).to_ascii_uppercase();
    let c1 = (art_bytes[1] as char).to_ascii_uppercase();
    let eligible = match engine {
        "ts" | "fs" => matches!(c0, 'G' | 'N' | 'C') && matches!(c1, 'A' | 'T'),
        "ra2" => matches!(c0, 'G' | 'N' | 'C') && matches!(c1, 'A' | 'T' | 'U'),
        _ => matches!(c1, 'A' | 'T' | 'U' | 'D' | 'L' | 'N'),
    };
    if eligible {
        img_bytes[1] = nt_char.to_ascii_lowercase() as u8;
    }
    String::from_utf8(img_bytes).unwrap_or_else(|_| image_name.to_string())
}

/// Base topographic colors `(clear, alt_ground, water, cliff, road)` per theater.
fn theater_base_palette(theater: &str) -> ([u8; 3], [u8; 3], [u8; 3], [u8; 3], [u8; 3]) {
    match theater.trim().to_ascii_uppercase().as_str() {
        "SNOW" => (
            [184, 198, 212],
            [148, 166, 184],
            [52, 92, 134],
            [102, 114, 128],
            [116, 122, 130],
        ),
        "URBAN" => (
            [102, 116, 84],
            [126, 126, 120],
            [44, 88, 126],
            [90, 88, 84],
            [78, 82, 88],
        ),
        "NEWURBAN" => (
            [92, 108, 82],
            [120, 122, 124],
            [40, 86, 124],
            [86, 86, 92],
            [70, 74, 82],
        ),
        "DESERT" => (
            [186, 152, 104],
            [164, 128, 82],
            [46, 104, 128],
            [124, 92, 62],
            [140, 118, 90],
        ),
        "LUNAR" => (
            [118, 122, 132],
            [94, 98, 110],
            [54, 60, 78],
            [76, 80, 92],
            [138, 142, 154],
        ),
        _ => (
            [86, 124, 62],
            [112, 106, 72],
            [42, 88, 134],
            [94, 86, 74],
            [128, 122, 106],
        ),
    }
}

fn shade_rgb(rgb: [u8; 3], mult_r: f64, mult_g: f64, mult_b: f64) -> [u8; 3] {
    [
        (rgb[0] as f64 * mult_r).clamp(0.0, 255.0) as u8,
        (rgb[1] as f64 * mult_g).clamp(0.0, 255.0) as u8,
        (rgb[2] as f64 * mult_b).clamp(0.0, 255.0) as u8,
    ]
}

fn blend_pixel(rgba: &mut [u8], w: i32, h: i32, x: i32, y: i32, rgb: [u8; 3], alpha: u8) {
    if x < 0 || y < 0 || x >= w || y >= h || alpha == 0 {
        return;
    }
    let off = ((y as usize) * (w as usize) + (x as usize)) * 4;
    if alpha == 255 {
        rgba[off] = rgb[0];
        rgba[off + 1] = rgb[1];
        rgba[off + 2] = rgb[2];
        rgba[off + 3] = 255;
        return;
    }
    let a = alpha as u32;
    let inv = 255 - a;
    rgba[off] = ((rgb[0] as u32 * a + rgba[off] as u32 * inv + 127) / 255) as u8;
    rgba[off + 1] = ((rgb[1] as u32 * a + rgba[off + 1] as u32 * inv + 127) / 255) as u8;
    rgba[off + 2] = ((rgb[2] as u32 * a + rgba[off + 2] as u32 * inv + 127) / 255) as u8;
    rgba[off + 3] = 255;
}

fn draw_dashed_rect(
    rgba: &mut [u8],
    w: i32,
    h: i32,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    color: [u8; 3],
    thickness: i32,
) {
    let x0 = left.clamp(0, w.saturating_sub(1));
    let y0 = top.clamp(0, h.saturating_sub(1));
    let x1 = right.clamp(0, w.saturating_sub(1));
    let y1 = bottom.clamp(0, h.saturating_sub(1));
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let th = thickness.max(1);
    for t in 0..th {
        for x in x0..=x1 {
            if ((x - x0) / 6) % 2 == 0 {
                blend_pixel(rgba, w, h, x, y0 + t, color, 235);
                blend_pixel(rgba, w, h, x, y1 - t, color, 235);
            } else {
                blend_pixel(rgba, w, h, x, y0 + t, [12, 16, 22], 180);
                blend_pixel(rgba, w, h, x, y1 - t, [12, 16, 22], 180);
            }
        }
        for y in y0..=y1 {
            if ((y - y0) / 6) % 2 == 0 {
                blend_pixel(rgba, w, h, x0 + t, y, color, 235);
                blend_pixel(rgba, w, h, x1 - t, y, color, 235);
            } else {
                blend_pixel(rgba, w, h, x0 + t, y, [12, 16, 22], 180);
                blend_pixel(rgba, w, h, x1 - t, y, [12, 16, 22], 180);
            }
        }
    }
}

/// Draws outlined circular numbered spawn markers `1..=8` on the final scaled RGBA image
/// so badges remain sharp at both thumbnail and 4K resolutions.
fn draw_spawn_markers(
    rgba: &mut [u8],
    out_w: u32,
    out_h: u32,
    doc: &MapDocument,
    tile_w: i32,
    tile_h: i32,
    crop: PixelRect,
) {
    if doc.spawn_points.is_empty() || out_w == 0 || out_h == 0 {
        return;
    }
    let sx = out_w as f64 / crop.width.max(1) as f64;
    let sy = out_h as f64 / crop.height.max(1) as f64;
    let min_edge = out_w.min(out_h) as f64;
    let glyph_scale = ((min_edge / 380.0).round() as i32).clamp(1, 5);
    let radius = (glyph_scale * 6 + 3).clamp(7, 34);
    let border = (glyph_scale).clamp(1, 3);
    let w = out_w as i32;
    let h = out_h as i32;

    for sp in &doc.spawn_points {
        let Some(tile) = doc.tile_at_r(sp.rx, sp.ry) else {
            continue;
        };
        let wx = (tile.dx as i32 + 1) * (tile_w / 2);
        let wy = (tile.dy as i32 - tile.z as i32 + 1) * (tile_h / 2);
        let cx = ((wx - crop.left) as f64 * sx).round() as i32;
        let cy = ((wy - crop.top) as f64 * sy).round() as i32;
        if cx < -radius || cy < -radius || cx >= w + radius || cy >= h + radius {
            continue;
        }

        let slot = (sp.index as usize) % SPAWN_MARKER_COLORS.len();
        let fill = SPAWN_MARKER_COLORS[slot];
        let r_outer = radius + border;
        let r_outer_sq = r_outer * r_outer;
        let r_inner_sq = radius * radius;
        let r_ring_sq = (radius - border).max(1) * (radius - border).max(1);

        // Soft drop shadow + dark rim + bright ring + filled badge.
        for dy in -r_outer..=(r_outer + 2) {
            for dx in -r_outer..=(r_outer + 2) {
                let sdist = (dx - 1) * (dx - 1) + (dy - 2) * (dy - 2);
                if sdist <= r_outer_sq {
                    blend_pixel(rgba, w, h, cx + dx, cy + dy, [0, 0, 0], 110);
                }
            }
        }
        for dy in -r_outer..=r_outer {
            for dx in -r_outer..=r_outer {
                let d2 = dx * dx + dy * dy;
                if d2 <= r_ring_sq {
                    blend_pixel(rgba, w, h, cx + dx, cy + dy, fill, 240);
                } else if d2 <= r_inner_sq {
                    blend_pixel(rgba, w, h, cx + dx, cy + dy, [255, 255, 255], 245);
                } else if d2 <= r_outer_sq {
                    blend_pixel(rgba, w, h, cx + dx, cy + dy, [12, 14, 18], 250);
                }
            }
        }

        let glyph = &DIGIT_GLYPHS_5X7[slot];
        let gw = 5 * glyph_scale;
        let gh = 7 * glyph_scale;
        let gx0 = cx - gw / 2;
        let gy0 = cy - gh / 2;
        for (row, &bits) in glyph.iter().enumerate() {
            for col in 0..5usize {
                if (bits & (1 << (4 - col))) != 0 {
                    for sy_i in 0..glyph_scale {
                        for sx_i in 0..glyph_scale {
                            let px = gx0 + (col as i32) * glyph_scale + sx_i;
                            let py = gy0 + (row as i32) * glyph_scale + sy_i;
                            blend_pixel(rgba, w, h, px + 1, py + 1, [255, 255, 255], 90);
                            blend_pixel(rgba, w, h, px, py, [10, 12, 16], 255);
                        }
                    }
                }
            }
        }
    }
}

/// Fills a single isometric diamond on a strided working canvas.
#[allow(clippy::too_many_arguments)]
fn fill_diamond_strided(
    rgba: &mut [u8],
    zbuf: Option<&mut [i16]>,
    buf_w: i32,
    buf_h: i32,
    crop_x: i32,
    crop_y: i32,
    step: i32,
    tile_wx: i32,
    tile_wy: i32,
    bw: i32,
    bh: i32,
    rgb: [u8; 3],
    z_base: i16,
    grid_outline: bool,
) {
    let half_bw = bw / 2;
    let half_bh = bh / 2;
    let mut zbuf = zbuf;

    for row in 0..bh {
        let row_w = if row < half_bh {
            (row + 1) * 4
        } else {
            (bh - 1 - row) * 4
        };
        if row_w <= 0 {
            continue;
        }
        let wy = tile_wy + row;
        let rel_y = wy - crop_y;
        if rel_y < 0 || rel_y % step != 0 {
            continue;
        }
        let sy = rel_y / step;
        if sy >= buf_h {
            continue;
        }
        let x_off = half_bw - row_w / 2;
        let start_wx = tile_wx + x_off;
        let end_wx = start_wx + row_w;

        let first_wx = if step == 1 {
            start_wx.max(crop_x)
        } else {
            let base = start_wx.max(crop_x);
            let rem = (base - crop_x).rem_euclid(step);
            if rem == 0 { base } else { base + (step - rem) }
        };

        let mut wx = first_wx;
        while wx < end_wx {
            let sx = (wx - crop_x) / step;
            if sx >= buf_w {
                break;
            }
            let p_idx = (sy as usize) * (buf_w as usize) + (sx as usize);
            let is_edge = grid_outline && (wx - start_wx < step || end_wx - wx <= step);
            let draw_rgb = if is_edge {
                [
                    rgb[0].saturating_add(24),
                    rgb[1].saturating_add(36),
                    rgb[2].saturating_add(28),
                ]
            } else {
                rgb
            };
            let pass_z = match zbuf.as_deref_mut() {
                Some(zb) => {
                    if z_base >= zb[p_idx] {
                        zb[p_idx] = z_base;
                        true
                    } else {
                        false
                    }
                }
                None => true,
            };
            if pass_z {
                let off = p_idx * 4;
                rgba[off] = draw_rgb[0];
                rgba[off + 1] = draw_rgb[1];
                rgba[off + 2] = draw_rgb[2];
                rgba[off + 3] = 255;
            }
            wx += step;
        }
    }
}

#[inline]
fn check_cancelled(cancel_flag: Option<&AtomicBool>) -> AmeResult<()> {
    if let Some(flag) = cancel_flag {
        if flag.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }
    }
    Ok(())
}

/// Renders the embedded `[PreviewPack]` bitmap from `doc`, scaled cleanly if `max_dimension > 0`.
fn render_map_embedded(
    doc: &MapDocument,
    request: &MapRenderRequest,
    cancel_flag: Option<&AtomicBool>,
    mut on_progress: Option<&mut dyn FnMut(f32, &str)>,
) -> AmeResult<MapRenderedImage> {
    check_cancelled(cancel_flag)?;
    let t0 = Instant::now();
    let Some(preview) = doc.embedded_preview.as_ref() else {
        return Err(AmeError::NotFound(
            "This map does not contain an embedded [PreviewPack] image.".to_string(),
        ));
    };
    if let Some(cb) = on_progress.as_deref_mut() {
        cb(25.0, "terrain");
    }
    let (engine, _) = resolve_effective_engine(doc, request.engine.as_deref());
    let (out_w, out_h, _) = compute_target_dims(
        preview.width,
        preview.height,
        request.max_dimension,
        request.max_width,
        request.max_height,
    );
    check_cancelled(cancel_flag)?;
    let rgba = if out_w == preview.width && out_h == preview.height {
        preview.rgba.clone()
    } else {
        resize_rgba_bilinear_cancellable(
            &preview.rgba,
            preview.width,
            preview.height,
            out_w,
            out_h,
            cancel_flag,
        )?
    };
    check_cancelled(cancel_flag)?;
    if let Some(cb) = on_progress.as_deref_mut() {
        cb(84.0, "objects");
    }
    let scale_factor = out_w as f64 / preview.width.max(1) as f64;
    let stats = MapRenderStats {
        mode: "embedded".to_string(),
        engine,
        theater: if doc.theater.is_empty() {
            "UNKNOWN".to_string()
        } else {
            doc.theater.clone()
        },
        width: out_w,
        height: out_h,
        full_width: preview.width,
        full_height: preview.height,
        scale_factor,
        rendered_tiles: 0,
        missing_tiles: 0,
        rendered_overlays: 0,
        rendered_smudges: 0,
        rendered_buildings: 0,
        rendered_terrain_objects: 0,
        rendered_units: 0,
        rendered_infantry: 0,
        rendered_aircraft: 0,
        missing_objects: 0,
        loaded_archives: 0,
        used_builtin_palette: false,
        palette_source: "embedded:[PreviewPack]".to_string(),
        render_ms: t0.elapsed().as_millis() as u64,
        warnings: Vec::new(),
    };
    Ok(MapRenderedImage {
        width: out_w,
        height: out_h,
        stats,
        rgba,
    })
}

/// Entry describing one linear `tile_num` mapped from `[TileSet0000..]` in a theater INI.
#[derive(Debug, Clone)]
struct TileCatalogEntry {
    file_prefix: String,
    index_1based: usize,
    is_bridge_set: bool,
    is_water_set: bool,
    is_cliff_set: bool,
}

#[derive(Debug, Default)]
struct TileCatalog {
    entries: Vec<TileCatalogEntry>,
    loaded: bool,
}

impl TileCatalog {
    fn from_theater_ini(ini: &IniDocument) -> Self {
        let general = ini.get_section("General");
        let bridge_set = general.map_or(-1, |g| g.read_i32("BridgeSet", -1));
        let train_bridge_set = general.map_or(-1, |g| g.read_i32("TrainBridgeSet", -1));
        let wood_bridge_set = general.map_or(-1, |g| g.read_i32("WoodBridgeSet", -1));
        let water_set = general.map_or(-1, |g| g.read_i32("WaterSet", -1));
        let cliff_set = general.map_or(-1, |g| g.read_i32("CliffSet", -1));

        let mut entries = Vec::new();
        let mut set_idx = 0i32;
        while set_idx < 10_000 {
            let sec_name = format!("TileSet{set_idx:04}");
            let Some(sec) = ini.get_section(&sec_name) else {
                break;
            };
            let prefix = sec.read_string("FileName");
            let count = sec.read_i32("TilesInSet", 0).clamp(0, 4096) as usize;
            let is_bridge =
                set_idx == bridge_set || set_idx == train_bridge_set || set_idx == wood_bridge_set;
            let is_water = set_idx == water_set;
            let is_cliff = set_idx == cliff_set;
            for j in 1..=count {
                entries.push(TileCatalogEntry {
                    file_prefix: prefix.clone(),
                    index_1based: j,
                    is_bridge_set: is_bridge,
                    is_water_set: is_water,
                    is_cliff_set: is_cliff,
                });
            }
            set_idx += 1;
        }
        let loaded = !entries.is_empty();
        Self { entries, loaded }
    }
}

/// Cached variant list for a single `tile_num` (empty when absent from VFS).
struct CachedTileVariants {
    variants: Vec<TmpDocument>,
}

fn load_tile_variants(
    entry: &TileCatalogEntry,
    spec: TheaterSpec,
    vfs: &dyn MapAssetSource,
) -> CachedTileVariants {
    let mut variants = Vec::new();
    if entry.file_prefix.is_empty() {
        return CachedTileVariants { variants };
    }
    let max_suffix = if entry.is_bridge_set { 0usize } else { 26usize };
    for step in 0..=max_suffix {
        let stem = if step == 0 {
            format!("{}{:02}", entry.file_prefix, entry.index_1based)
        } else {
            let ch = (b'a' + (step as u8 - 1)) as char;
            format!("{}{:02}{ch}", entry.file_prefix, entry.index_1based)
        };
        let primary = format!("{stem}{}", spec.extension);
        let raw_opt = vfs.read_file(&primary).or_else(|| {
            if spec.is_new_urban {
                vfs.read_file(&format!("{stem}.tem"))
            } else {
                None
            }
        });
        let Some(raw) = raw_opt else {
            break;
        };
        let Ok(doc) = parse_tmp(&raw) else {
            break;
        };
        if doc.is_classic_read_only() {
            break;
        }
        variants.push(doc);
    }
    CachedTileVariants { variants }
}

fn pick_tile_variant<'a>(
    variants: &'a [TmpDocument],
    rx: u16,
    ry: u16,
    sub_tile: u8,
) -> Option<&'a TmpDocument> {
    if variants.is_empty() {
        return None;
    }
    if variants.len() == 1 {
        return Some(&variants[0]);
    }
    let mut x = rx as i32;
    let mut y = ry as i32;
    if sub_tile != 0 {
        let base = &variants[0];
        let bw = base.blocks_x.max(1) as i32;
        let bh = base.blocks_y.max(1) as i32;
        let st = sub_tile as i32;
        x = (x - (st % bw)).div_euclid(bw);
        y = (y - (st / bw)).div_euclid(bh);
    }
    let count = variants.len();
    let v = if count > 4 {
        ((3 * (x & 7) + 2 * (y & 7)) & 7) as usize
    } else {
        VARIANT_PATTERN_4[(((y & 3) << 2) | (x & 3)) as usize]
    };
    let chosen = &variants[v % count];
    let slot = (sub_tile as usize).min(chosen.tiles.len().saturating_sub(1));
    if let Some(Some(t)) = chosen.tiles.get(slot) {
        if t.has_damaged() {
            return Some(&variants[0]);
        }
    }
    Some(chosen)
}

fn load_merged_rules_art(
    engine: &str,
    doc: &MapDocument,
    vfs: &dyn MapAssetSource,
) -> (Option<IniDocument>, Option<IniDocument>) {
    let (rules_cands, art_cands) = rules_art_candidates(engine);
    let mut rules: Option<IniDocument> = None;
    for &name in rules_cands {
        if let Some(bytes) = vfs.read_file(name) {
            rules = Some(IniDocument::parse_bytes(&bytes));
            break;
        }
    }
    if engine == "fs" {
        if let (Some(ref mut r), Some(bytes)) = (&mut rules, vfs.read_file("firestrm.ini")) {
            r.merge_from(&IniDocument::parse_bytes(&bytes));
        }
    }
    if let Some(ref mut r) = rules {
        r.merge_from(&doc.map_ini_overrides);
    }

    let mut art: Option<IniDocument> = None;
    for &name in art_cands {
        if let Some(bytes) = vfs.read_file(name) {
            art = Some(IniDocument::parse_bytes(&bytes));
            break;
        }
    }
    if engine == "fs" {
        if let (Some(ref mut a), Some(bytes)) = (&mut art, vfs.read_file("artfs.ini")) {
            a.merge_from(&IniDocument::parse_bytes(&bytes));
        }
    }
    (rules, art)
}

fn load_shp_cached<'a>(
    cache: &'a mut HashMap<String, Option<ShpDocument>>,
    vfs: &dyn MapAssetSource,
    engine: &str,
    spec: TheaterSpec,
    type_name: &str,
    image_name: &str,
    new_theater: bool,
    theater_ext_only: bool,
) -> Option<&'a ShpDocument> {
    let base_img = if new_theater {
        apply_new_theater_char(engine, type_name, image_name, spec.new_theater_char)
    } else {
        image_name.to_string()
    };
    let key = format!(
        "{}|{}|{}",
        base_img.to_ascii_lowercase(),
        spec.extension,
        theater_ext_only as u8
    );
    if !cache.contains_key(&key) {
        let lower = base_img.to_ascii_lowercase();
        let orig_lower = image_name.to_ascii_lowercase();
        let mut candidates = Vec::with_capacity(4);
        if theater_ext_only {
            candidates.push(format!("{lower}{}", spec.extension));
            candidates.push(format!("{lower}.shp"));
        } else {
            candidates.push(format!("{lower}.shp"));
            candidates.push(format!("{lower}{}", spec.extension));
        }
        if lower != orig_lower {
            candidates.push(format!("{orig_lower}.shp"));
            candidates.push(format!("{orig_lower}{}", spec.extension));
        }
        let mut parsed = None;
        for cand in candidates {
            if let Some(bytes) = vfs.read_file(&cand) {
                if let Ok(shp) = detect_and_parse_shp(&bytes) {
                    parsed = Some(shp);
                    break;
                }
            }
        }
        cache.insert(key.clone(), parsed);
    }
    cache.get(&key).and_then(|o| o.as_ref())
}

#[allow(clippy::too_many_arguments)]
fn blit_shp_frame_strided(
    rgba: &mut [u8],
    mut zbuf: Option<&mut [i16]>,
    buf_w: i32,
    buf_h: i32,
    crop_x: i32,
    crop_y: i32,
    step: i32,
    shp: &ShpDocument,
    frame_idx: usize,
    anchor_wx: i32,
    anchor_wy: i32,
    pal_rgb8: &[[u8; 3]; 256],
    z_value: i16,
    write_z: bool,
) -> bool {
    if shp.frames.is_empty() {
        return false;
    }
    let idx = frame_idx.min(shp.frames.len() - 1);
    let frame = &shp.frames[idx];
    let cw = frame.cw as i32;
    let ch = frame.ch as i32;
    if cw <= 0 || ch <= 0 || frame.indices.len() < (cw as usize) * (ch as usize) {
        return false;
    }
    let draw_x = anchor_wx - (shp.width as i32) / 2 + (frame.cx as i32);
    let draw_y = anchor_wy - (shp.height as i32) / 2 + (frame.cy as i32);

    let mut drew_any = false;
    for fy in 0..ch {
        let wy = draw_y + fy;
        let rel_y = wy - crop_y;
        if rel_y < 0 || rel_y % step != 0 {
            continue;
        }
        let sy = rel_y / step;
        if sy >= buf_h {
            continue;
        }
        let row_off = (fy as usize) * (cw as usize);
        let start_wx = draw_x;
        let end_wx = draw_x + cw;
        let first_wx = if step == 1 {
            start_wx.max(crop_x)
        } else {
            let base = start_wx.max(crop_x);
            let rem = (base - crop_x).rem_euclid(step);
            if rem == 0 { base } else { base + (step - rem) }
        };
        let mut wx = first_wx;
        while wx < end_wx {
            let sx = (wx - crop_x) / step;
            if sx >= buf_w {
                break;
            }
            let fx = (wx - draw_x) as usize;
            let c_idx = frame.indices[row_off + fx];
            if c_idx != 0 {
                let p_idx = (sy as usize) * (buf_w as usize) + (sx as usize);
                let pass = match zbuf.as_deref_mut() {
                    Some(zb) => {
                        if z_value >= zb[p_idx] {
                            if write_z {
                                zb[p_idx] = z_value;
                            }
                            true
                        } else {
                            false
                        }
                    }
                    None => true,
                };
                if pass {
                    let rgb = pal_rgb8[c_idx as usize];
                    let off = p_idx * 4;
                    rgba[off] = rgb[0];
                    rgba[off + 1] = rgb[1];
                    rgba[off + 2] = rgb[2];
                    rgba[off + 3] = 255;
                    drew_any = true;
                }
            }
            wx += step;
        }
    }
    drew_any
}

/// Full HD isometric terrain renderer drawing TMP tiles (with z-buffer, elevation, extra overlays,
/// and random variants), smudges, and SHP overlays/ore/tiberium/bridges.
fn render_map_terrain(
    doc: &MapDocument,
    request: &MapRenderRequest,
    vfs: Option<&dyn MapAssetSource>,
    cancel_flag: Option<&AtomicBool>,
    mut on_progress: Option<&mut dyn FnMut(f32, &str)>,
) -> AmeResult<MapRenderedImage> {
    check_cancelled(cancel_flag)?;
    let t0 = Instant::now();
    if !doc.is_valid_iso_map || doc.tiles.is_empty() {
        return Err(AmeError::UnsupportedFormat(
            doc.parse_warning
                .clone()
                .unwrap_or_else(|| "Map has no valid [IsoMapPack5] terrain data.".to_string()),
        ));
    }

    let (engine, engine_note) = resolve_effective_engine(doc, request.engine.as_deref());
    let spec = theater_spec(&engine, &doc.theater);
    let (tile_w, tile_h) = tile_dims_for_engine(&engine);
    let half_tw = tile_w / 2;
    let half_th = tile_h / 2;

    let mut warnings = Vec::new();
    if let Some(note) = engine_note {
        warnings.push(note);
    }

    let loaded_archives = vfs.map_or(0, |v| v.vfs_summary().loaded_archives.len());

    let (iso_rgb6, used_builtin_iso, iso_pal_source) =
        load_palette_6bit(&engine, spec.iso_pal, vfs, request.prefer_builtin_palette);
    let (ovl_rgb6, _, _) =
        load_palette_6bit(&engine, spec.theater_pal, vfs, request.prefer_builtin_palette);
    let (unit_rgb6, _, _) =
        load_palette_6bit(&engine, spec.unit_pal, vfs, request.prefer_builtin_palette);
    let (anim_rgb6, _, _) =
        load_palette_6bit(&engine, "anim.pal", vfs, request.prefer_builtin_palette);

    let lighting = active_lighting(doc, request);
    let mut iso_pal_by_z: Vec<[[u8; 3]; 256]> = Vec::with_capacity(32);
    for lvl in 0..32i32 {
        iso_pal_by_z.push(build_lit_palette_rgb8(
            &iso_rgb6,
            lighting,
            lvl,
            request.show_lighting,
            false,
        ));
    }
    let unlit_ovl_pal = build_lit_palette_rgb8(&ovl_rgb6, lighting, 0, false, false);
    let ts_green_tib_pal = build_lit_palette_rgb8(
        &apply_simple_remap(&unit_rgb6, [64, 232, 88]),
        lighting,
        0,
        false,
        true,
    );
    let ts_blue_tib_pal = build_lit_palette_rgb8(
        &apply_simple_remap(&unit_rgb6, [64, 172, 248]),
        lighting,
        0,
        false,
        true,
    );

    let catalog = if let Some(v) = vfs {
        let ini_bytes = v
            .read_file(spec.ini_primary)
            .or_else(|| v.read_file(spec.ini_fallback));
        if let Some(bytes) = ini_bytes {
            TileCatalog::from_theater_ini(&IniDocument::parse_bytes(&bytes))
        } else {
            warnings.push(format!(
                "Theater INI '{}' not found in VFS; drawing shaded fallback diamonds.",
                spec.ini_primary
            ));
            TileCatalog::default()
        }
    } else {
        warnings.push(
            "No game folder or archive source configured; select a Game Profile or folder for full TMP tiles."
                .to_string(),
        );
        TileCatalog::default()
    };

    let (rules_ini, art_ini) = if let Some(v) = vfs {
        if request.show_overlays
            || request.show_ore
            || request.show_smudges
            || request.show_objects
        {
            load_merged_rules_art(&engine, doc, v)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    let mut overlay_id_to_name: HashMap<u8, String> = HashMap::new();
    if let Some(ref rules) = rules_ini {
        if let Some(sec) = rules.get_section("OverlayTypes") {
            for (k, v) in &sec.entries {
                if let Ok(id) = k.trim().parse::<u16>() {
                    if id <= 254 {
                        let name = v.trim();
                        if !name.is_empty() {
                            overlay_id_to_name.insert(id as u8, name.to_string());
                        }
                    }
                }
            }
        }
    }

    let (full_rect, local_rect, _, _) = compute_world_rects(doc, tile_w, tile_h);
    let crop = if request.crop_mode.eq_ignore_ascii_case("full") {
        full_rect
    } else {
        local_rect
    };

    let (out_w, out_h, capped_by_safety) = compute_target_dims(
        crop.width,
        crop.height,
        request.max_dimension,
        request.max_width,
        request.max_height,
    );
    if capped_by_safety {
        warnings.push(format!(
            "Native canvas {}x{} exceeded safety limit; scaled safely to {}x{}.",
            crop.width, crop.height, out_w, out_h
        ));
    }

    // Choose smallest integer sampling stride keeping RGBA + i16 z-buffer within 128 MiB.
    let has_user_cap = if request.max_width.is_some() || request.max_height.is_some() {
        request.max_width.unwrap_or(0) > 0 || request.max_height.unwrap_or(0) > 0
    } else {
        request.max_dimension > 0
    };
    let mut step = 1u32;
    loop {
        let bw_s = crop.width.div_ceil(step);
        let bh_s = crop.height.div_ceil(step);
        let mem_bytes = (bw_s as u64).saturating_mul(bh_s as u64).saturating_mul(6);
        let fits_mem = mem_bytes <= MAX_MAP_SURFACE_BYTES as u64
            && bw_s <= MAX_MAP_OUTPUT_DIM
            && bh_s <= MAX_MAP_OUTPUT_DIM;
        let overly_dense = has_user_cap
            && bw_s > out_w.saturating_mul(3)
            && bh_s > out_h.saturating_mul(3);
        if fits_mem && !overly_dense {
            break;
        }
        step += 1;
        if step >= 16 {
            break;
        }
    }

    let buf_w = crop.width.div_ceil(step).max(1) as i32;
    let buf_h = crop.height.div_ceil(step).max(1) as i32;
    let step_i = step as i32;
    let pixel_count = (buf_w as usize) * (buf_h as usize);
    let mut rgba = vec![0u8; pixel_count * 4];
    for px in rgba.chunks_exact_mut(4) {
        px[3] = 255;
    }
    let mut zbuf = vec![i16::MIN; pixel_count];

    let (c_clear, c_alt, c_water, c_cliff, _) = theater_base_palette(&doc.theater);
    let mut tile_cache: HashMap<u16, CachedTileVariants> = HashMap::new();
    let mut shp_cache: HashMap<String, Option<ShpDocument>> = HashMap::new();
    let mut ramp_by_cell: HashMap<(u16, u16), u8> = HashMap::new();

    // Index smudges by cell for plain-blit during the tile pass.
    let mut smudges_by_cell: HashMap<(i32, i32), Vec<&MapSmudge>> = HashMap::new();
    if request.show_smudges {
        for s in &doc.smudges {
            smudges_by_cell.entry((s.rx, s.ry)).or_default().push(s);
        }
    }

    let fh = doc.full_size.height as usize;
    let stride = doc.grid_stride;
    let mut rendered_tiles = 0usize;
    let mut missing_tiles = 0usize;
    let mut rendered_smudges = 0usize;
    let mut rendered_overlays = 0usize;

    check_cancelled(cancel_flag)?;
    let has_overlay_pass = (request.show_overlays || request.show_ore || request.draw_bridges)
        && !doc.overlays.is_empty();
    let terrain_span: f32 = if has_overlay_pass { 42.0 } else { 50.0 };
    if let Some(cb) = on_progress.as_deref_mut() {
        cb(12.0, "terrain");
    }

    let mut tiles_visited = 0usize;
    for y in 0..fh {
        check_cancelled(cancel_flag)?;
        for parity in [0usize, 1usize] {
            let mut x = stride as isize - 1;
            if x >= 0 && (x as usize) % 2 != parity {
                x -= 1;
            }
            while x >= 0 {
                if (tiles_visited & 63) == 0 {
                    check_cancelled(cancel_flag)?;
                }
                tiles_visited = tiles_visited.wrapping_add(1);
                let tile = doc.tiles[y * stride + x as usize];
                x -= 2;

                let tile_wx = (tile.dx as i32) * half_tw;
                let tile_wy = (tile.dy as i32 - tile.z as i32) * half_th;
                let z_idx = (tile.z as usize).min(iso_pal_by_z.len() - 1);
                let pal_rgb8 = &iso_pal_by_z[z_idx];
                let z_base = (((tile.rx as i32) + (tile.ry as i32)) * half_th)
                    .clamp(i16::MIN as i32 + 512, i16::MAX as i32 - 512)
                    as i16;

                // Quick vertical/horizontal reject allowing generous margin for tall extra cliffs.
                let near_crop = tile_wx + tile_w + 256 >= crop.left
                    && tile_wx - 256 < crop.left + crop.width as i32
                    && tile_wy + tile_h + 384 >= crop.top
                    && tile_wy - 384 < crop.top + crop.height as i32;
                if !near_crop {
                    continue;
                }

                let mut drew_tmp = false;
                if catalog.loaded {
                    if let Some(v) = vfs {
                        if let Some(cat_entry) = catalog.entries.get(tile.tile_num as usize) {
                            let cached = tile_cache
                                .entry(tile.tile_num)
                                .or_insert_with(|| load_tile_variants(cat_entry, spec, v));
                            if let Some(tmp_doc) = pick_tile_variant(
                                &cached.variants,
                                tile.rx,
                                tile.ry,
                                tile.sub_tile,
                            ) {
                                if let Some(Some(img)) = tmp_doc.tiles.get(tile.sub_tile as usize) {
                                    if img.ramp_type != 0 {
                                        ramp_by_cell.insert((tile.rx, tile.ry), img.ramp_type);
                                    }
                                    let bw = tmp_doc.block_width as i32;
                                    let bh = tmp_doc.block_height as i32;
                                    let hbw = bw / 2;
                                    let hbh = bh / 2;
                                    let z_data = img.z_data.as_deref();
                                    let mut data_off = 0usize;

                                    for row in 0..bh {
                                        let row_w = if row < hbh {
                                            (row + 1) * 4
                                        } else {
                                            (bh - 1 - row) * 4
                                        };
                                        if row_w <= 0 {
                                            continue;
                                        }
                                        let wy = tile_wy + row;
                                        let rel_y = wy - crop.top;
                                        if rel_y >= 0 && rel_y % step_i == 0 {
                                            let sy = rel_y / step_i;
                                            if sy < buf_h {
                                                let start_wx = tile_wx + hbw - row_w / 2;
                                                let end_wx = start_wx + row_w;
                                                let first_wx = if step_i == 1 {
                                                    start_wx.max(crop.left)
                                                } else {
                                                    let base = start_wx.max(crop.left);
                                                    let rem = (base - crop.left).rem_euclid(step_i);
                                                    if rem == 0 {
                                                        base
                                                    } else {
                                                        base + (step_i - rem)
                                                    }
                                                };
                                                let mut wx = first_wx;
                                                while wx < end_wx {
                                                    let sx = (wx - crop.left) / step_i;
                                                    if sx >= buf_w {
                                                        break;
                                                    }
                                                    let j = (wx - start_wx) as usize;
                                                    let c_idx = img
                                                        .pixels
                                                        .get(data_off + j)
                                                        .copied()
                                                        .unwrap_or(0);
                                                    if c_idx != 0 {
                                                        let p_idx = (sy as usize) * (buf_w as usize)
                                                            + (sx as usize);
                                                        let pass = match z_data {
                                                            Some(zd) => {
                                                                let zv = zd
                                                                    .get(data_off + j)
                                                                    .copied()
                                                                    .unwrap_or(0)
                                                                    as i16;
                                                                let z_val = z_base.saturating_sub(zv);
                                                                if z_val >= zbuf[p_idx] {
                                                                    zbuf[p_idx] = z_val;
                                                                    true
                                                                } else {
                                                                    false
                                                                }
                                                            }
                                                            None => true,
                                                        };
                                                        if pass {
                                                            let mut rgb = pal_rgb8[c_idx as usize];
                                                            if request.show_grid
                                                                && (wx - start_wx < step_i
                                                                    || end_wx - wx <= step_i)
                                                            {
                                                                rgb = [
                                                                    rgb[0].saturating_add(18),
                                                                    rgb[1].saturating_add(44),
                                                                    rgb[2].saturating_add(30),
                                                                ];
                                                            }
                                                            let off = p_idx * 4;
                                                            rgba[off] = rgb[0];
                                                            rgba[off + 1] = rgb[1];
                                                            rgba[off + 2] = rgb[2];
                                                            rgba[off + 3] = 255;
                                                        }
                                                    }
                                                    wx += step_i;
                                                }
                                            }
                                        }
                                        data_off += row_w as usize;
                                    }

                                    // Draw attached extra bitmap (cliffs, walls, bridges) using the same z anchor.
                                    if img.has_extra() {
                                        if let Some(ref ep) = img.extra_pixels {
                                            let ew = img.extra_width;
                                            let eh = img.extra_height;
                                            let ex0_64 = (tile_wx as i64)
                                                + (img.extra_x as i64 - img.x as i64);
                                            let ey0_64 = (tile_wy as i64)
                                                + (img.extra_y as i64 - img.y as i64);
                                            let crop_l64 = crop.left as i64;
                                            let crop_t64 = crop.top as i64;
                                            let extra_visible = ew > 0
                                                && eh > 0
                                                && ex0_64 + (ew as i64) > crop_l64
                                                && ey0_64 + (eh as i64) > crop_t64
                                                && ex0_64 < crop_l64 + (crop.width as i64)
                                                && ey0_64 < crop_t64 + (crop.height as i64);
                                            let ex0 = tile_wx.saturating_add(img.extra_x.saturating_sub(img.x));
                                            let ey0 = tile_wy.saturating_add(img.extra_y.saturating_sub(img.y));
                                            let xz_data = img.extra_z_data.as_deref();
                                            for ey in 0..if extra_visible { eh } else { 0 } {
                                                let wy = ey0.saturating_add(ey);
                                                let rel_y = wy - crop.top;
                                                if rel_y < 0 || rel_y % step_i != 0 {
                                                    continue;
                                                }
                                                let sy = rel_y / step_i;
                                                if sy >= buf_h {
                                                    continue;
                                                }
                                                let row_base = (ey as usize) * (ew as usize);
                                                let start_wx = ex0;
                                                let end_wx = ex0 + ew;
                                                let first_wx = if step_i == 1 {
                                                    start_wx.max(crop.left)
                                                } else {
                                                    let base = start_wx.max(crop.left);
                                                    let rem = (base - crop.left).rem_euclid(step_i);
                                                    if rem == 0 {
                                                        base
                                                    } else {
                                                        base + (step_i - rem)
                                                    }
                                                };
                                                let mut wx = first_wx;
                                                while wx < end_wx {
                                                    let sx = (wx - crop.left) / step_i;
                                                    if sx >= buf_w {
                                                        break;
                                                    }
                                                    let ex = (wx - start_wx) as usize;
                                                    let idx = row_base + ex;
                                                    let c_idx = ep.get(idx).copied().unwrap_or(0);
                                                    if c_idx != 0 {
                                                        let p_idx = (sy as usize) * (buf_w as usize)
                                                            + (sx as usize);
                                                        let pass = match xz_data {
                                                            Some(xzd) => {
                                                                let zv = xzd
                                                                    .get(idx)
                                                                    .copied()
                                                                    .unwrap_or(0)
                                                                    as i16;
                                                                let z_val = z_base.saturating_sub(zv);
                                                                if z_val >= zbuf[p_idx] {
                                                                    zbuf[p_idx] = z_val;
                                                                    true
                                                                } else {
                                                                    false
                                                                }
                                                            }
                                                            None => true,
                                                        };
                                                        if pass {
                                                            let rgb = pal_rgb8[c_idx as usize];
                                                            let off = p_idx * 4;
                                                            rgba[off] = rgb[0];
                                                            rgba[off + 1] = rgb[1];
                                                            rgba[off + 2] = rgb[2];
                                                            rgba[off + 3] = 255;
                                                        }
                                                    }
                                                    wx += step_i;
                                                }
                                            }
                                        }
                                    }

                                    drew_tmp = true;
                                    rendered_tiles += 1;
                                }
                            }
                        }
                    }
                }

                if !drew_tmp {
                    missing_tiles += 1;
                    let fb_base = if let Some(ce) = catalog.entries.get(tile.tile_num as usize) {
                        if ce.is_water_set {
                            c_water
                        } else if ce.is_cliff_set {
                            c_cliff
                        } else if tile.tile_num == 0 {
                            c_clear
                        } else {
                            c_alt
                        }
                    } else if tile.tile_num == 0 {
                        c_clear
                    } else {
                        c_alt
                    };
                    let amb = if request.show_lighting {
                        (lighting.ambient - lighting.ground + lighting.level * (tile.z as f64))
                            .clamp(0.25, 1.8)
                    } else {
                        1.0
                    };
                    let fb_rgb = shade_rgb(
                        fb_base,
                        amb * lighting.red.clamp(0.2, 1.8),
                        amb * lighting.green.clamp(0.2, 1.8),
                        amb * lighting.blue.clamp(0.2, 1.8),
                    );
                    fill_diamond_strided(
                        &mut rgba,
                        Some(&mut zbuf),
                        buf_w,
                        buf_h,
                        crop.left,
                        crop.top,
                        step_i,
                        tile_wx,
                        tile_wy,
                        tile_w,
                        tile_h,
                        fb_rgb,
                        z_base,
                        request.show_grid,
                    );
                }

                // Plain-blit smudges registered at this cell so later tiles naturally overlap them.
                if request.show_smudges {
                    if let (Some(v), Some(list)) =
                        (vfs, smudges_by_cell.get(&(tile.rx as i32, tile.ry as i32)))
                    {
                        for smudge in list {
                            let img_name = rules_ini
                                .as_ref()
                                .and_then(|r| r.get_section(&smudge.name))
                                .map(|s| s.read_string("Image"))
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| smudge.name.clone());
                            let art_sec = art_ini.as_ref().and_then(|a| a.get_section(&img_name));
                            let theater_ext =
                                art_sec.map_or(false, |s| s.read_bool("Theater", false));
                            let art_img = art_sec
                                .map(|s| s.read_string("Image"))
                                .filter(|s| !s.is_empty())
                                .unwrap_or(img_name);
                            if let Some(shp) = load_shp_cached(
                                &mut shp_cache,
                                v,
                                &engine,
                                spec,
                                &smudge.name,
                                &art_img,
                                false,
                                theater_ext,
                            ) {
                                if blit_shp_frame_strided(
                                    &mut rgba,
                                    None,
                                    buf_w,
                                    buf_h,
                                    crop.left,
                                    crop.top,
                                    step_i,
                                    shp,
                                    0,
                                    tile_wx + half_tw,
                                    tile_wy,
                                    pal_rgb8,
                                    z_base,
                                    false,
                                ) {
                                    rendered_smudges += 1;
                                }
                            }
                        }
                    }
                }
            }
        }
        if fh > 0 {
            if let Some(cb) = on_progress.as_deref_mut() {
                let pct = 12.0 + ((y + 1) as f32 / fh as f32) * terrain_span;
                cb(pct, "terrain");
            }
        }
    }

    check_cancelled(cancel_flag)?;

    // Overlay pass: ore/tiberium/gems, walls, roads, and high bridges.
    if request.show_overlays || request.show_ore || request.draw_bridges {
        let mut sorted_overlays = doc.overlays.clone();
        sorted_overlays.sort_by_key(|o| {
            let is_br = is_high_bridge(o.overlay_id, &engine) as u8;
            (o.rx as u32 + o.ry as u32, is_br, o.rx)
        });
        let total_ovls = sorted_overlays.len();

        for (ovl_idx, ovl) in sorted_overlays.iter().enumerate() {
            if (ovl_idx & 63) == 0 {
                check_cancelled(cancel_flag)?;
                if total_ovls > 0 {
                    if let Some(cb) = on_progress.as_deref_mut() {
                        let pct = 54.0 + (ovl_idx as f32 / total_ovls as f32) * 8.0;
                        cb(pct, "terrain");
                    }
                }
            }
            let Some(tile) = doc.tile_at_r(ovl.rx as i32, ovl.ry as i32) else {
                continue;
            };
            let ore = classify_ore(ovl.overlay_id);
            let high_bridge = is_high_bridge(ovl.overlay_id, &engine);

            if ore != OreKind::None && !request.show_ore {
                continue;
            }
            if high_bridge && (!request.draw_bridges || !request.show_overlays) {
                continue;
            }
            if ore == OreKind::None && !high_bridge && !request.show_overlays {
                continue;
            }

            let tile_wx = (tile.dx as i32) * half_tw;
            let tile_wy = (tile.dy as i32 - tile.z as i32) * half_th;
            let near_crop = tile_wx + tile_w + 192 >= crop.left
                && tile_wx - 192 < crop.left + crop.width as i32
                && tile_wy + tile_h + 192 >= crop.top
                && tile_wy - 192 < crop.top + crop.height as i32;
            if !near_crop {
                continue;
            }

            let ramp = ramp_by_cell.get(&(tile.rx, tile.ry)).copied().unwrap_or(0);
            let draw_id = if ore != OreKind::None {
                pooled_ore_overlay_id(ovl.overlay_id, tile.rx, tile.ry, ramp)
            } else {
                ovl.overlay_id
            };

            let mut drew_shp = false;
            if let (Some(v), Some(type_name)) = (vfs, overlay_id_to_name.get(&draw_id)) {
                let rule_sec = rules_ini.as_ref().and_then(|r| r.get_section(type_name));
                let r_img = rule_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| type_name.clone());
                let art_sec = art_ini.as_ref().and_then(|a| a.get_section(&r_img));
                let a_img = art_sec
                    .map(|s| s.read_string("Image"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| r_img.clone());
                let new_theater = art_sec.map_or(false, |s| s.read_bool("NewTheater", false));
                let theater_ext = art_sec.map_or(false, |s| s.read_bool("Theater", false));
                let is_wall = rule_sec.map_or(false, |s| s.read_bool("Wall", false));

                if let Some(shp) = load_shp_cached(
                    &mut shp_cache,
                    v,
                    &engine,
                    spec,
                    type_name,
                    &a_img,
                    new_theater,
                    theater_ext,
                ) {
                    let mut frame_idx = ovl.overlay_value as usize;
                    let anchor_x = tile_wx + half_tw;
                    let mut anchor_y = tile_wy;
                    let mut z_elev = tile.z as usize;
                    let z_lift: i16;

                    if ore != OreKind::None {
                        if is_ra2_family(&engine) {
                            anchor_y += 3;
                        }
                        z_lift = 4;
                    } else if high_bridge {
                        if frame_idx == 0 || frame_idx == 9 {
                            let var_idx =
                                ((tile.rx as usize) & 3) | (((tile.ry as usize) & 3) << 2);
                            frame_idx += VARIANT_PATTERN_4[var_idx];
                        }
                        if ovl.overlay_value <= 8 {
                            anchor_y -= 1;
                        } else if is_ra2_family(&engine) {
                            anchor_y -= 16;
                        } else {
                            anchor_y -= 13;
                        }
                        z_elev = z_elev.saturating_add(4);
                        z_lift = 24;
                    } else {
                        z_lift = if is_wall { 8 } else { 4 };
                    }

                    let pal_ref: &[[u8; 3]; 256] = if ore != OreKind::None {
                        if is_ra2_family(&engine) {
                            &unlit_ovl_pal
                        } else if matches!(ore, OreKind::Cruentus | OreKind::Vinifera) {
                            &ts_blue_tib_pal
                        } else {
                            &ts_green_tib_pal
                        }
                    } else {
                        &iso_pal_by_z[z_elev.min(iso_pal_by_z.len() - 1)]
                    };

                    let z_val = (((tile.rx as i32) + (tile.ry as i32)) * half_th + z_lift as i32)
                        .clamp(i16::MIN as i32 + 1, i16::MAX as i32)
                        as i16;

                    if blit_shp_frame_strided(
                        &mut rgba,
                        Some(&mut zbuf),
                        buf_w,
                        buf_h,
                        crop.left,
                        crop.top,
                        step_i,
                        shp,
                        frame_idx,
                        anchor_x,
                        anchor_y,
                        pal_ref,
                        z_val,
                        high_bridge || is_wall,
                    ) {
                        drew_shp = true;
                        rendered_overlays += 1;
                    }
                }
            }

            // Keep ore/gem fields visible with subtle tinted diamond speckles when SHP rules are absent.
            if !drew_shp && ore != OreKind::None && request.show_ore && rules_ini.is_none() {
                let ore_rgb = if is_ra2_family(&engine) {
                    match ore {
                        OreKind::Cruentus => [198, 78, 224],
                        _ => [242, 198, 42],
                    }
                } else {
                    match ore {
                        OreKind::Cruentus | OreKind::Vinifera => [64, 168, 248],
                        _ => [72, 224, 96],
                    }
                };
                let cx = (tile_wx + half_tw - crop.left) / step_i;
                let cy = (tile_wy + half_th - crop.top) / step_i;
                let r = (half_th / step_i).clamp(2, 8);
                for dy in -r..=r {
                    for dx in -(r * 2)..=(r * 2) {
                        if dx.abs() + dy.abs() * 2 <= r * 2 && ((dx + dy) & 1) == 0 {
                            blend_pixel(&mut rgba, buf_w, buf_h, cx + dx, cy + dy, ore_rgb, 145);
                        }
                    }
                }
                rendered_overlays += 1;
            }
        }
    }

    if missing_tiles > 0 && catalog.loaded {
        warnings.push(format!(
            "{missing_tiles} tile(s) could not be loaded from VFS and used shaded fallback diamonds."
        ));
    }

    check_cancelled(cancel_flag)?;
    if let Some(cb) = on_progress.as_deref_mut() {
        cb(62.0, "objects");
    }

    let obj_counts = if request.show_objects {
        if let Some(v) = vfs {
            let mut obj_canvas = super::objects::ObjectCanvas {
                rgba: &mut rgba,
                zbuf: &mut zbuf,
                buf_w,
                buf_h,
                crop_left: crop.left,
                crop_top: crop.top,
                crop_width: crop.width,
                crop_height: crop.height,
                step: step_i,
                tile_w,
                tile_h,
                engine: &engine,
                extension: spec.extension,
                new_theater_char: spec.new_theater_char,
                lighting,
                apply_lighting: request.show_lighting,
                iso_rgb6: &iso_rgb6,
                unit_rgb6: &unit_rgb6,
                anim_rgb6: &anim_rgb6,
                ramp_by_cell: &ramp_by_cell,
            };
            super::objects::render_map_objects_with_progress(
                doc,
                request,
                v,
                rules_ini.as_ref(),
                art_ini.as_ref(),
                &mut obj_canvas,
                cancel_flag,
                on_progress.as_deref_mut(),
            )?
        } else {
            super::objects::ObjectRenderCounts::default()
        }
    } else {
        super::objects::ObjectRenderCounts::default()
    };

    if obj_counts.missing_objects > 0 {
        warnings.push(format!(
            "{} map object(s) had missing SHP/VXL assets in the active VFS.",
            obj_counts.missing_objects
        ));
    }

    drop(zbuf);
    check_cancelled(cancel_flag)?;

    let mut out_rgba = if out_w == buf_w as u32 && out_h == buf_h as u32 {
        rgba
    } else {
        resize_rgba_bilinear_cancellable(
            &rgba,
            buf_w as u32,
            buf_h as u32,
            out_w,
            out_h,
            cancel_flag,
        )?
    };
    check_cancelled(cancel_flag)?;

    if request.show_local_border {
        let sx = out_w as f64 / crop.width.max(1) as f64;
        let sy = out_h as f64 / crop.height.max(1) as f64;
        let l = ((local_rect.left - crop.left) as f64 * sx).round() as i32;
        let t = ((local_rect.top - crop.top) as f64 * sy).round() as i32;
        let r = ((local_rect.left + local_rect.width as i32 - crop.left) as f64 * sx).round() as i32;
        let b = ((local_rect.top + local_rect.height as i32 - crop.top) as f64 * sy).round() as i32;
        draw_dashed_rect(&mut out_rgba, out_w as i32, out_h as i32, l, t, r, b, [56, 224, 245], 2);
    }

    if request.show_markers {
        draw_spawn_markers(&mut out_rgba, out_w, out_h, doc, tile_w, tile_h, crop);
    }

    if let Some(cb) = on_progress.as_deref_mut() {
        cb(84.0, "objects");
    }

    let scale_factor = out_w as f64 / crop.width.max(1) as f64;
    let stats = MapRenderStats {
        mode: "terrain".to_string(),
        engine,
        theater: spec.theater_key.to_string(),
        width: out_w,
        height: out_h,
        full_width: crop.width,
        full_height: crop.height,
        scale_factor,
        rendered_tiles,
        missing_tiles,
        rendered_overlays,
        rendered_smudges,
        rendered_buildings: obj_counts.rendered_buildings,
        rendered_terrain_objects: obj_counts.rendered_terrain_objects,
        rendered_units: obj_counts.rendered_units,
        rendered_infantry: obj_counts.rendered_infantry,
        rendered_aircraft: obj_counts.rendered_aircraft,
        missing_objects: obj_counts.missing_objects,
        loaded_archives,
        used_builtin_palette: used_builtin_iso,
        palette_source: iso_pal_source,
        render_ms: t0.elapsed().as_millis() as u64,
        warnings,
    };

    Ok(MapRenderedImage {
        width: out_w,
        height: out_h,
        stats,
        rgba: out_rgba,
    })
}

/// Top-level render dispatcher supporting `"embedded"` and `"terrain"` with cooperative
/// cancellation and phased progress callbacks (`"terrain"` 12..62%, `"objects"` 62..84%).
pub fn render_map_preview_with_progress(
    doc: &MapDocument,
    request: &MapRenderRequest,
    vfs: Option<&dyn MapAssetSource>,
    cancel_flag: Option<&AtomicBool>,
    on_progress: Option<&mut dyn FnMut(f32, &str)>,
) -> AmeResult<MapRenderedImage> {
    check_cancelled(cancel_flag)?;
    match normalize_map_render_mode(&request.mode)? {
        "embedded" => render_map_embedded(doc, request, cancel_flag, on_progress),
        _ => render_map_terrain(doc, request, vfs, cancel_flag, on_progress),
    }
}

/// Top-level render dispatcher supporting `"embedded"` and `"terrain"` (`"hd_terrain"` / legacy `"minimap"` alias).
pub fn render_map_preview(
    doc: &MapDocument,
    request: &MapRenderRequest,
    vfs: Option<&dyn MapAssetSource>,
) -> AmeResult<MapRenderedImage> {
    render_map_preview_with_progress(doc, request, vfs, None, None)
}

/// Resizes an RGBA8 image using box area-averaging for strong downscales (`> 2x`) and
/// bilinear interpolation otherwise.
pub fn resize_rgba_bilinear(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    resize_rgba_bilinear_cancellable(src, src_w, src_h, dst_w, dst_h, None).unwrap_or_default()
}

/// Resizes an RGBA8 image with cooperative cancellation checks every 32 destination rows.
pub fn resize_rgba_bilinear_cancellable(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    cancel_flag: Option<&AtomicBool>,
) -> AmeResult<Vec<u8>> {
    check_cancelled(cancel_flag)?;
    let sw = src_w.max(1) as usize;
    let sh = src_h.max(1) as usize;
    let dw = dst_w.max(1) as usize;
    let dh = dst_h.max(1) as usize;
    if src.len() < sw * sh * 4 {
        return Ok(vec![0u8; dw * dh * 4]);
    }
    if sw == dw && sh == dh {
        return Ok(src[..sw * sh * 4].to_vec());
    }

    let mut out = vec![0u8; dw * dh * 4];
    let scale_x = sw as f64 / dw as f64;
    let scale_y = sh as f64 / dh as f64;

    if scale_x >= 2.0 || scale_y >= 2.0 {
        for dy in 0..dh {
            if (dy & 31) == 0 {
                check_cancelled(cancel_flag)?;
            }
            let y0 = ((dy as f64) * scale_y).floor() as usize;
            let y1 = (((dy + 1) as f64) * scale_y).ceil() as usize;
            let y1 = y1.max(y0 + 1).min(sh);
            for dx in 0..dw {
                let x0 = ((dx as f64) * scale_x).floor() as usize;
                let x1 = (((dx + 1) as f64) * scale_x).ceil() as usize;
                let x1 = x1.max(x0 + 1).min(sw);
                let mut sum = [0u64; 4];
                let mut count = 0u64;
                for sy in y0..y1 {
                    let row = sy * sw * 4;
                    for sx in x0..x1 {
                        let off = row + sx * 4;
                        sum[0] += src[off] as u64;
                        sum[1] += src[off + 1] as u64;
                        sum[2] += src[off + 2] as u64;
                        sum[3] += src[off + 3] as u64;
                        count += 1;
                    }
                }
                let doff = (dy * dw + dx) * 4;
                let half = count / 2;
                out[doff] = ((sum[0] + half) / count) as u8;
                out[doff + 1] = ((sum[1] + half) / count) as u8;
                out[doff + 2] = ((sum[2] + half) / count) as u8;
                out[doff + 3] = ((sum[3] + half) / count) as u8;
            }
        }
        return Ok(out);
    }

    for dy in 0..dh {
        if (dy & 31) == 0 {
            check_cancelled(cancel_flag)?;
        }
        let fy = ((dy as f64 + 0.5) * scale_y - 0.5).clamp(0.0, (sh - 1) as f64);
        let y0 = fy.floor() as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let wy = fy - y0 as f64;
        let inv_wy = 1.0 - wy;
        for dx in 0..dw {
            let fx = ((dx as f64 + 0.5) * scale_x - 0.5).clamp(0.0, (sw - 1) as f64);
            let x0 = fx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let wx = fx - x0 as f64;
            let inv_wx = 1.0 - wx;

            let o00 = (y0 * sw + x0) * 4;
            let o10 = (y0 * sw + x1) * 4;
            let o01 = (y1 * sw + x0) * 4;
            let o11 = (y1 * sw + x1) * 4;
            let w00 = inv_wx * inv_wy;
            let w10 = wx * inv_wy;
            let w01 = inv_wx * wy;
            let w11 = wx * wy;
            let doff = (dy * dw + dx) * 4;
            for c in 0..4 {
                let v = src[o00 + c] as f64 * w00
                    + src[o10 + c] as f64 * w10
                    + src[o01 + c] as f64 * w01
                    + src[o11 + c] as f64 * w11;
                out[doff + c] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(out)
}

/// Converts RGBA8 pixels to packed RGB24, compositing partial alpha over black.
pub fn rgba_to_rgb24(rgba: &[u8]) -> Vec<u8> {
    let px_count = rgba.len() / 4;
    let mut out = Vec::with_capacity(px_count * 3);
    for px in rgba.chunks_exact(4) {
        if px[3] == 255 {
            out.push(px[0]);
            out.push(px[1]);
            out.push(px[2]);
        } else {
            let a = px[3] as u32;
            out.push(((px[0] as u32 * a + 127) / 255) as u8);
            out.push(((px[1] as u32 * a + 127) / 255) as u8);
            out.push(((px[2] as u32 * a + 127) / 255) as u8);
        }
    }
    out
}

/// Encodes an RGBA8 image into PNG bytes using the bundled `image` crate.
pub fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> AmeResult<Vec<u8>> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| AmeError::DecodeError("PNG dimensions overflow".to_string()))?;
    if rgba.len() != expected || width == 0 || height == 0 {
        return Err(AmeError::DecodeError(
            "Invalid RGBA buffer size for PNG encoding".to_string(),
        ));
    }
    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    encoder
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| AmeError::DecodeError(format!("PNG encode failed: {e}")))?;
    Ok(out)
}

/// Encodes an RGBA8 image into JPEG bytes with quality clamped to `1..=100`.
pub fn encode_rgba_jpeg(rgba: &[u8], width: u32, height: u32, quality: u8) -> AmeResult<Vec<u8>> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| AmeError::DecodeError("JPEG dimensions overflow".to_string()))?;
    if rgba.len() != expected || width == 0 || height == 0 {
        return Err(AmeError::DecodeError(
            "Invalid RGBA buffer size for JPEG encoding".to_string(),
        ));
    }
    let rgb = rgba_to_rgb24(rgba);
    let q = quality.clamp(1, 100);
    let mut out = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut out, q);
    encoder
        .write_image(&rgb, width, height, ExtendedColorType::Rgb8)
        .map_err(|e| AmeError::DecodeError(format!("JPEG encode failed: {e}")))?;
    Ok(out)
}

/// Packs rendered map preview pixels and JSON metadata into the 12-byte IPC binary wire format:
/// `[u32 width_le, u32 height_le, u32 meta_json_len_le, meta_json_utf8_bytes..., rgba_bytes]`.
pub fn pack_map_preview_binary(
    width: u32,
    height: u32,
    stats: &MapRenderStats,
    rgba: &[u8],
) -> AmeResult<Vec<u8>> {
    let meta_json = serde_json::to_vec(stats)
        .map_err(|e| AmeError::DecodeError(format!("Failed to serialize map render stats: {e}")))?;
    let meta_len = u32::try_from(meta_json.len())
        .map_err(|_| AmeError::DecodeError("Map render stats JSON exceeds u32 length".to_string()))?;
    let mut out = Vec::with_capacity(12 + meta_json.len() + rgba.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&meta_json);
    out.extend_from_slice(rgba);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::map::lzo::{encode_base64_lines, encode_format5};
    use crate::media::map::parser::parse_map;
    use crate::media::tmp::{encode_tmp, isometric_diamond_byte_len, TmpTile, TmpVariant};

    struct MemoryAssetSource {
        files: HashMap<String, Vec<u8>>,
    }

    impl MemoryAssetSource {
        fn new() -> Self {
            Self {
                files: HashMap::new(),
            }
        }

        fn insert(&mut self, name: &str, bytes: Vec<u8>) {
            self.files.insert(name.to_ascii_lowercase(), bytes);
        }
    }

    impl MapAssetSource for MemoryAssetSource {
        fn has_file(&self, name: &str) -> bool {
            self.files.contains_key(&name.to_ascii_lowercase())
        }

        fn find_origin(&self, name: &str) -> Option<String> {
            if self.has_file(name) {
                Some("memory".to_string())
            } else {
                None
            }
        }

        fn read_file(&self, name: &str) -> Option<Vec<u8>> {
            self.files.get(&name.to_ascii_lowercase()).cloned()
        }

        fn read_file_with_origin(&self, name: &str) -> Option<(Vec<u8>, String)> {
            self.read_file(name).map(|b| (b, "memory".to_string()))
        }

        fn vfs_summary(&self) -> VfsSummary {
            VfsSummary {
                roots: vec!["memory".to_string()],
                loaded_archives: vec!["isotemp.mix".to_string()],
                indexed_entries: self.files.len(),
                warnings: Vec::new(),
            }
        }
    }

    fn build_synthetic_map() -> MapDocument {
        let mut raw_tiles = Vec::new();
        for ry in 2u16..=5 {
            for rx in 2u16..=5 {
                let z = if rx >= 4 { 2u8 } else { 0u8 };
                raw_tiles.extend_from_slice(&rx.to_le_bytes());
                raw_tiles.extend_from_slice(&ry.to_le_bytes());
                raw_tiles.extend_from_slice(&0u32.to_le_bytes());
                raw_tiles.push(0);
                raw_tiles.push(z);
                raw_tiles.push(0);
            }
        }
        let iso_lines = encode_base64_lines(&encode_format5(&raw_tiles), 70);
        let mut text = String::from(
            "[Basic]\nName=Synthetic\nNewINIFormat=4\nMultiplayerOnly=yes\n\n\
             [Map]\nTheater=TEMPERATE\nSize=0,0,6,6\nLocalSize=1,1,4,4\n\n\
             [Lighting]\nAmbient=1.0\nLevel=0.032\nRed=1.0\nGreen=1.0\nBlue=1.0\nGround=0.0\n\n\
             [Waypoints]\n0=3003\n1=4004\n\n\
             [IsoMapPack5]\n",
        );
        for (i, line) in iso_lines.iter().enumerate() {
            text.push_str(&format!("{}={line}\n", i + 1));
        }
        parse_map("synth.mpr", text.as_bytes())
    }

    #[test]
    fn legacy_minimap_and_hd_terrain_coerce_to_terrain_and_pack_wire_header() {
        let doc = build_synthetic_map();
        let mut req = MapRenderRequest::default();
        req.mode = "minimap".to_string();
        req.crop_mode = "full".to_string();
        req.show_local_border = true;
        req.show_grid = true;
        req.show_markers = true;
        let rendered =
            render_map_preview(&doc, &req, None).expect("legacy minimap coerces to terrain");
        assert!(rendered.width > 0 && rendered.height > 0);
        assert_eq!(rendered.rgba.len(), (rendered.width * rendered.height * 4) as usize);
        assert!(rendered.stats.missing_tiles > 0);
        assert!(rendered.stats.used_builtin_palette);
        assert_eq!(rendered.stats.mode, "terrain");

        let wire = pack_map_preview_binary(
            rendered.width,
            rendered.height,
            &rendered.stats,
            &rendered.rgba,
        )
        .expect("pack wire");
        let w = u32::from_le_bytes([wire[0], wire[1], wire[2], wire[3]]);
        let h = u32::from_le_bytes([wire[4], wire[5], wire[6], wire[7]]);
        let mlen = u32::from_le_bytes([wire[8], wire[9], wire[10], wire[11]]) as usize;
        assert_eq!((w, h), (rendered.width, rendered.height));
        assert_eq!(wire.len(), 12 + mlen + rendered.rgba.len());
        let parsed_stats: MapRenderStats =
            serde_json::from_slice(&wire[12..12 + mlen]).expect("parse meta json");
        assert_eq!(parsed_stats.mode, "terrain");

        assert_eq!(normalize_map_render_mode("hd_terrain").unwrap(), "terrain");
        assert_eq!(normalize_map_render_mode("minimap").unwrap(), "terrain");
        assert_eq!(normalize_map_render_mode("embedded").unwrap(), "embedded");
        assert!(normalize_map_render_mode("invalid_mode").is_err());
    }

    #[test]
    fn max_width_and_max_height_clamp_proportionally_without_upscaling() {
        // Width-bound downscale preserves 2:1 aspect ratio.
        assert_eq!(
            compute_target_dims(2000, 1000, 2048, Some(800), Some(800)),
            (800, 400, false)
        );
        // Height-bound downscale preserves 2:1 aspect ratio.
        assert_eq!(
            compute_target_dims(2000, 1000, 2048, Some(1800), Some(300)),
            (600, 300, false)
        );
        // Single-axis bounds leave the other axis unconstrained up to safety limit.
        assert_eq!(
            compute_target_dims(2000, 1000, 2048, Some(500), None),
            (500, 250, false)
        );
        assert_eq!(
            compute_target_dims(2000, 1000, 2048, None, Some(250)),
            (500, 250, false)
        );
        // Never upscales smaller images.
        assert_eq!(
            compute_target_dims(300, 150, 2048, Some(1920), Some(1080)),
            (300, 150, false)
        );
        // Explicit 0/0 disables downscaling even when legacy max_dimension defaults to 2048.
        assert_eq!(
            compute_target_dims(2400, 1200, 2048, Some(0), Some(0)),
            (2400, 1200, false)
        );

        // Serde deserialization + end-to-end HD terrain render clamp check.
        let req: MapRenderRequest = serde_json::from_str(
            r#"{"mode":"hd_terrain","cropMode":"full","maxWidth":160,"maxHeight":60}"#,
        )
        .expect("deserialize maxWidth/maxHeight");
        assert_eq!(req.max_width, Some(160));
        assert_eq!(req.max_height, Some(60));
        let doc = build_synthetic_map();
        let rendered = render_map_preview(&doc, &req, None).expect("clamped terrain render");
        assert!(rendered.width <= 160 && rendered.height <= 60);
        assert_eq!(rendered.height, 60);
        assert_eq!(rendered.stats.mode, "terrain");
    }

    #[test]
    fn hd_terrain_uses_vfs_tmp_and_falls_back_to_builtin_palette() {
        let doc = build_synthetic_map();
        let mut vfs = MemoryAssetSource::new();
        vfs.insert(
            "temperat.ini",
            b"[General]\nClearTile=0\n\n[TileSet0000]\nFileName=clat\nSetName=Clear\nTilesInSet=1\n"
                .to_vec(),
        );
        let diamond_len = isometric_diamond_byte_len(60, 30);
        let tmp_doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: 0,
                extra_width: 0,
                extra_height: 0,
                flags: 0,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [60, 120, 40],
                radar_right: [60, 120, 40],
                padding: [0, 0, 0],
                pixels: vec![42u8; diamond_len],
                z_data: None,
                extra_pixels: None,
                extra_z_data: None,
            })],
        };
        vfs.insert("clat01.tem", encode_tmp(&tmp_doc).expect("encode tmp"));

        let probe = probe_map_vfs(&doc, Some("ra2"), Some(&vfs));
        assert!(probe.found_theater_ini.is_some());
        assert!(probe.using_builtin_palette);

        let mut req = MapRenderRequest::default();
        req.mode = "terrain".to_string();
        req.engine = Some("ra2".to_string());
        req.crop_mode = "full".to_string();
        req.max_dimension = 320;
        let rendered = render_map_preview(&doc, &req, Some(&vfs)).expect("terrain render");
        assert!(rendered.width <= 320 && rendered.height <= 320);
        assert!(rendered.stats.rendered_tiles > 0);
        assert_eq!(rendered.stats.missing_tiles, 0);
        assert!(rendered.stats.used_builtin_palette);
        assert!(rendered.stats.palette_source.starts_with("builtin:"));

        let png = encode_rgba_png(&rendered.rgba, rendered.width, rendered.height).expect("png");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        let jpg =
            encode_rgba_jpeg(&rendered.rgba, rendered.width, rendered.height, 92).expect("jpg");
        assert!(jpg.starts_with(&[0xFF, 0xD8, 0xFF]));
    }

    #[test]
    fn resize_box_and_bilinear_produce_expected_dimensions_and_colors() {
        let mut src = Vec::with_capacity(8 * 8 * 4);
        for _ in 0..64 {
            src.extend_from_slice(&[120, 180, 60, 255]);
        }
        let small = resize_rgba_bilinear(&src, 8, 8, 2, 2);
        assert_eq!(small.len(), 16);
        assert_eq!(&small[0..4], &[120, 180, 60, 255]);

        let mid = resize_rgba_bilinear(&src, 8, 8, 6, 6);
        assert_eq!(mid.len(), 6 * 6 * 4);
        assert_eq!(&mid[0..4], &[120, 180, 60, 255]);
    }

    #[test]
    fn extreme_local_size_and_extra_offsets_render_without_overflow() {
        let mut doc = build_synthetic_map();
        doc.local_size = crate::media::map::parser::MapRect {
            x: i32::MAX / 2,
            y: i32::MIN / 2,
            width: i32::MAX,
            height: i32::MAX,
        };
        let (full_r, local_r, sw, sh) = compute_world_rects(&doc, 60, 30);
        assert!(full_r.width > 0 && full_r.height > 0);
        assert!(local_r.left >= 0 && local_r.top >= 0);
        assert!(local_r.left as u32 + local_r.width <= sw);
        assert!(local_r.top as u32 + local_r.height <= sh);

        let mut vfs = MemoryAssetSource::new();
        vfs.insert(
            "temperat.ini",
            b"[TileSet0000]\nFileName=clat\nSetName=Clear\nTilesInSet=1\n".to_vec(),
        );
        let diamond_len = isometric_diamond_byte_len(60, 30);
        let tmp_doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(TmpTile {
                x: i32::MIN / 2,
                y: i32::MIN / 2,
                extra_x: i32::MAX / 2,
                extra_y: i32::MAX / 2,
                extra_width: 4,
                extra_height: 4,
                flags: crate::media::tmp::TMP_FLAG_EXTRA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; diamond_len],
                z_data: None,
                extra_pixels: Some(vec![2u8; 16]),
                extra_z_data: None,
            })],
        };
        vfs.insert("clat01.tem", encode_tmp(&tmp_doc).expect("encode tmp"));

        let mut req = MapRenderRequest::default();
        req.mode = "terrain".to_string();
        req.engine = Some("ra2".to_string());
        req.crop_mode = "local".to_string();
        req.max_dimension = 128;
        let out = render_map_preview(&doc, &req, Some(&vfs)).expect("no overflow render");
        assert!(out.width > 0 && out.height > 0);
    }

    #[test]
    fn render_map_preview_with_progress_supports_cooperative_cancellation_and_phases() {
        let doc = build_synthetic_map();
        let mut req = MapRenderRequest::default();
        req.mode = "terrain".to_string();
        req.crop_mode = "full".to_string();
        req.max_dimension = 256;

        // Pre-cancelled flag aborts immediately with AmeError::Cancelled.
        let pre_cancel = AtomicBool::new(true);
        let pre_res = render_map_preview_with_progress(&doc, &req, None, Some(&pre_cancel), None);
        assert!(matches!(pre_res, Err(AmeError::Cancelled)));

        // Mid-render cancellation triggered from progress callback aborts cleanly.
        let mid_cancel = AtomicBool::new(false);
        let mut saw_mid_progress = false;
        let mut cancel_cb = |pct: f32, phase: &str| {
            if phase == "terrain" && pct >= 12.0 {
                saw_mid_progress = true;
                mid_cancel.store(true, Ordering::Relaxed);
            }
        };
        let mid_res = render_map_preview_with_progress(
            &doc,
            &req,
            None,
            Some(&mid_cancel),
            Some(&mut cancel_cb),
        );
        assert!(saw_mid_progress);
        assert!(matches!(mid_res, Err(AmeError::Cancelled)));

        // Uncancelled render completes and emits both terrain (12..=62) and objects (62..=84) phases.
        let run_cancel = AtomicBool::new(false);
        let mut events: Vec<(f32, String)> = Vec::new();
        let mut record_cb = |pct: f32, phase: &str| {
            events.push((pct, phase.to_string()));
        };
        let ok_res = render_map_preview_with_progress(
            &doc,
            &req,
            None,
            Some(&run_cancel),
            Some(&mut record_cb),
        )
        .expect("uncancelled render succeeds");
        assert!(ok_res.width > 0 && ok_res.height > 0);
        assert!(events
            .iter()
            .any(|(pct, phase)| phase == "terrain" && (12.0..=62.0).contains(pct)));
        assert!(events
            .iter()
            .any(|(pct, phase)| phase == "objects" && (62.0..=84.0).contains(pct)));
    }
}
