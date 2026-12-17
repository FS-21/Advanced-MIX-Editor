//! Pure-Rust INI and isometric Command & Conquer map parser (`TS`/`FS`/`RA2`/`YR`)
//! plus byte-preserving `[Preview]` / `[PreviewPack]` thumbnail injection.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::map::lzo::{
    decode_base64_tolerant, decode_format5, decode_format80, encode_base64_lines, encode_format5,
};

/// Maximum accepted isometric map width or height in cells.
pub const MAX_MAP_GRID_DIM: i32 = 512;
/// Fixed length of `[OverlayPack]` and `[OverlayDataPack]` arrays (`512 * 512`).
const OVERLAY_ARRAY_LEN: usize = 1 << 18;
/// Maximum accepted embedded `[Preview]` image edge length.
const MAX_EMBEDDED_PREVIEW_DIM: u32 = 4096;
/// Maximum accepted embedded `[Preview]` RGB24 buffer size (48 MiB).
const MAX_EMBEDDED_PREVIEW_BYTES: usize = 48 * 1024 * 1024;
/// Standard line width used when wrapping `[PreviewPack]` Base64 lines.
pub const PREVIEW_PACK_LINE_WIDTH: usize = 70;

/// Single INI section preserving original key insertion order plus case-insensitive lookup.
#[derive(Debug, Clone, Default)]
pub struct IniSection {
    pub name: String,
    pub entries: Vec<(String, String)>,
    key_index: HashMap<String, usize>,
}

impl IniSection {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            entries: Vec::new(),
            key_index: HashMap::new(),
        }
    }

    /// Appends a raw `key=value` entry while pointing lookup at the latest value for `key`.
    pub fn push(&mut self, key: String, value: String) {
        let lower = key.to_ascii_lowercase();
        let idx = self.entries.len();
        self.entries.push((key, value));
        self.key_index.insert(lower, idx);
    }

    /// Sets or updates `key` (case-insensitive) for rule/art INI merges.
    pub fn set(&mut self, key: String, value: String) {
        let lower = key.to_ascii_lowercase();
        if let Some(&idx) = self.key_index.get(&lower) {
            self.entries[idx].1 = value;
        } else {
            let idx = self.entries.len();
            self.entries.push((key, value));
            self.key_index.insert(lower, idx);
        }
    }

    /// Returns the latest value stored for `key` (case-insensitive).
    pub fn get(&self, key: &str) -> Option<&str> {
        let lower = key.to_ascii_lowercase();
        self.key_index
            .get(&lower)
            .and_then(|&idx| self.entries.get(idx))
            .map(|(_, v)| v.as_str())
    }

    pub fn read_string(&self, key: &str) -> String {
        self.get(key).map(|s| s.trim().to_string()).unwrap_or_default()
    }

    pub fn read_i32(&self, key: &str, default: i32) -> i32 {
        self.get(key)
            .and_then(|s| s.trim().parse::<i32>().ok())
            .unwrap_or(default)
    }

    pub fn read_f64(&self, key: &str, default: f64) -> f64 {
        self.get(key)
            .and_then(|s| s.trim().replace(',', ".").parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .unwrap_or(default)
    }

    pub fn read_bool_opt(&self, key: &str) -> Option<bool> {
        let raw = self.get(key)?.trim();
        let first = raw.bytes().next()?.to_ascii_lowercase();
        match first {
            b'y' | b't' | b'1' => Some(true),
            b'n' | b'f' | b'0' => Some(false),
            _ => None,
        }
    }

    pub fn read_bool(&self, key: &str, default: bool) -> bool {
        self.read_bool_opt(key).unwrap_or(default)
    }

    /// Concatenates every entry value in section order (used for Base64 pack sections).
    pub fn concatenated_values(&self) -> String {
        let total: usize = self.entries.iter().map(|(_, v)| v.len()).sum();
        let mut out = String::with_capacity(total);
        for (_, v) in &self.entries {
            out.push_str(v.trim());
        }
        out
    }

    pub fn storage_bytes(&self) -> usize {
        self.name.len()
            + self
                .entries
                .iter()
                .map(|(k, v)| k.len() + v.len() + 32)
                .sum::<usize>()
    }
}

/// Ordered collection of case-insensitive INI sections.
#[derive(Debug, Clone, Default)]
pub struct IniDocument {
    pub sections: Vec<IniSection>,
    section_index: HashMap<String, usize>,
}

impl IniDocument {
    /// Parses INI text, optionally skipping bulky sections whose lowercase names match `skip_lower`.
    pub fn parse_filtered(text: &str, skip_lower: &[&str]) -> Self {
        let mut doc = Self::default();
        let mut active_idx: Option<usize> = None;

        for raw_line in text.lines() {
            let trimmed_start = raw_line.trim_start();
            if trimmed_start.is_empty() || trimmed_start.starts_with(';') {
                continue;
            }
            if let Some(rest) = trimmed_start.strip_prefix('[') {
                if let Some(close) = rest.find(']') {
                    let sec_name = rest[..close].trim();
                    if sec_name.is_empty() {
                        active_idx = None;
                        continue;
                    }
                    let lower = sec_name.to_ascii_lowercase();
                    if skip_lower.iter().any(|&s| s == lower) {
                        active_idx = None;
                        continue;
                    }
                    if let Some(&existing) = doc.section_index.get(&lower) {
                        active_idx = Some(existing);
                    } else {
                        let idx = doc.sections.len();
                        doc.sections.push(IniSection::new(sec_name));
                        doc.section_index.insert(lower, idx);
                        active_idx = Some(idx);
                    }
                    continue;
                }
            }

            let Some(sec_idx) = active_idx else {
                continue;
            };
            let line_no_comment = match trimmed_start.find(';') {
                Some(pos) => &trimmed_start[..pos],
                None => trimmed_start,
            };
            let Some(eq) = line_no_comment.find('=') else {
                continue;
            };
            let key = line_no_comment[..eq].trim();
            if key.is_empty() {
                continue;
            }
            let value = line_no_comment[eq + 1..].trim();
            doc.sections[sec_idx].push(key.to_string(), value.to_string());
        }

        doc
    }

    pub fn parse(text: &str) -> Self {
        Self::parse_filtered(text, &[])
    }

    pub fn parse_bytes(bytes: &[u8]) -> Self {
        let (text, _, _) = decode_text_bytes(bytes);
        Self::parse(&text)
    }

    pub fn get_section(&self, name: &str) -> Option<&IniSection> {
        let lower = name.to_ascii_lowercase();
        self.section_index
            .get(&lower)
            .and_then(|&idx| self.sections.get(idx))
    }

    pub fn has_section(&self, name: &str) -> bool {
        self.section_index.contains_key(&name.to_ascii_lowercase())
    }

    #[allow(dead_code)]
    pub fn read_string(&self, section: &str, key: &str) -> String {
        self.get_section(section)
            .map(|s| s.read_string(key))
            .unwrap_or_default()
    }

    /// Merges sections and keys from `other` into `self` (later keys override earlier ones).
    pub fn merge_from(&mut self, other: &IniDocument) {
        for other_sec in &other.sections {
            let lower = other_sec.name.to_ascii_lowercase();
            let target_idx = if let Some(&idx) = self.section_index.get(&lower) {
                idx
            } else {
                let idx = self.sections.len();
                self.sections.push(IniSection::new(other_sec.name.clone()));
                self.section_index.insert(lower, idx);
                idx
            };
            let target = &mut self.sections[target_idx];
            for (k, v) in &other_sec.entries {
                target.set(k.clone(), v.clone());
            }
        }
    }

    pub fn storage_bytes(&self) -> usize {
        self.sections.iter().map(IniSection::storage_bytes).sum()
    }
}

/// Decodes raw INI bytes using UTF-8 (with optional BOM) or Windows-1252 fallback,
/// returning `(decoded_text, encoding_label, line_ending_label)`.
pub fn decode_text_bytes(raw: &[u8]) -> (String, String, String) {
    let line_ending = if raw.windows(2).any(|w| w == b"\r\n") {
        "CRLF".to_string()
    } else {
        "LF".to_string()
    };

    if let Some(stripped) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(stripped) {
            return (s.to_string(), "utf-8-bom".to_string(), line_ending);
        }
        return (
            decode_windows_1252(stripped),
            "windows-1252".to_string(),
            line_ending,
        );
    }

    if let Ok(s) = std::str::from_utf8(raw) {
        return (s.to_string(), "utf-8".to_string(), line_ending);
    }

    (
        decode_windows_1252(raw),
        "windows-1252".to_string(),
        line_ending,
    )
}

const CP1252_HIGH: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

fn decode_windows_1252(raw: &[u8]) -> String {
    let mut out = String::with_capacity(raw.len());
    for &b in raw {
        if b < 0x80 {
            out.push(b as char);
        } else if b < 0xA0 {
            out.push(CP1252_HIGH[(b - 0x80) as usize]);
        } else {
            out.push(char::from(b));
        }
    }
    out
}

/// Integer rectangle representing `[Map]` `Size` or `LocalSize`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Multiplayer starting location derived from `[Waypoints]` `0..=7`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapSpawnPoint {
    pub index: u32,
    pub label: String,
    pub rx: i32,
    pub ry: i32,
}

/// Map lighting parameters parsed from `[Lighting]`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapLighting {
    pub ambient: f64,
    pub level: f64,
    pub red: f64,
    pub green: f64,
    pub blue: f64,
    pub ground: f64,
    pub has_ion: bool,
}

impl Default for MapLighting {
    fn default() -> Self {
        Self {
            ambient: 1.0,
            level: 0.032,
            red: 1.0,
            green: 1.0,
            blue: 1.0,
            ground: 0.0,
            has_ion: false,
        }
    }
}

/// Single isometric terrain cell decoded from `[IsoMapPack5]`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapIsoTile {
    pub dx: u16,
    pub dy: u16,
    pub rx: u16,
    pub ry: u16,
    pub tile_num: u16,
    pub sub_tile: u8,
    pub z: u8,
    pub ice_growth: u8,
}

/// Cell overlay entry decoded from `[OverlayPack]` and `[OverlayDataPack]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MapOverlay {
    pub rx: u16,
    pub ry: u16,
    pub overlay_id: u8,
    pub overlay_value: u8,
}

/// Map smudge entry parsed from `[Smudge]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapSmudge {
    pub name: String,
    pub rx: i32,
    pub ry: i32,
}

/// Map terrain object entry parsed from `[Terrain]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapTerrainObject {
    pub name: String,
    pub rx: i32,
    pub ry: i32,
}

/// Map structure entry parsed from `[Structures]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapStructure {
    pub owner: String,
    pub name: String,
    pub health: i16,
    pub rx: i32,
    pub ry: i32,
    pub direction: u8,
    pub tag: Option<String>,
    pub upgrade1: String,
    pub upgrade2: String,
    pub upgrade3: String,
}

/// Map infantry entry parsed from `[Infantry]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapInfantry {
    pub owner: String,
    pub name: String,
    pub health: i16,
    pub rx: i32,
    pub ry: i32,
    pub sub_cell: u8,
    pub direction: u8,
    pub tag: Option<String>,
    pub on_bridge: bool,
}

/// Map vehicle/unit entry parsed from `[Units]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapUnit {
    pub owner: String,
    pub name: String,
    pub health: i16,
    pub rx: i32,
    pub ry: i32,
    pub direction: u8,
    pub tag: Option<String>,
    pub on_bridge: bool,
}

/// Map aircraft entry parsed from `[Aircraft]`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapAircraft {
    pub owner: String,
    pub name: String,
    pub health: i16,
    pub rx: i32,
    pub ry: i32,
    pub direction: u8,
    pub tag: Option<String>,
    pub on_bridge: bool,
}

/// Map house descriptor parsed from `[Houses]` and each named house section.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapHouse {
    pub name: String,
    pub color: String,
    pub country: String,
    pub edge: String,
    pub iq: i32,
    pub credits: i32,
    pub player_control: bool,
}

/// Map waypoint entry parsed from `[Waypoints]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub struct MapWaypoint {
    pub number: i32,
    pub rx: i32,
    pub ry: i32,
}

/// Decoded RGBA8 bitmap extracted from `[Preview]` and `[PreviewPack]`.
#[derive(Debug, Clone)]
pub struct MapEmbeddedPreview {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Parsed isometric map document supporting `TS`, `FS`, `RA2`, and `YR` maps.
/// Non-isometric or incomplete map files parse non-fatally with `is_valid_iso_map == false`.
#[derive(Debug, Clone)]
pub struct MapDocument {
    pub file_name: String,
    pub file_size: u64,
    pub is_valid_iso_map: bool,
    pub parse_warning: Option<String>,
    pub title: String,
    pub player: String,
    pub theater: String,
    pub detected_engine: String,
    pub new_ini_format: i32,
    pub multiplayer_only: bool,
    pub official: bool,
    pub game_modes: Vec<String>,
    pub full_size: MapRect,
    pub local_size: MapRect,
    pub has_embedded_preview: bool,
    pub embedded_preview_width: u32,
    pub embedded_preview_height: u32,
    pub embedded_preview: Option<MapEmbeddedPreview>,
    /// Dense `(2 * full_size.width - 1) * full_size.height` grid indexed by `(dy / 2) * stride + dx`.
    pub tiles: Vec<MapIsoTile>,
    pub grid_stride: usize,
    /// Number of valid tile records decoded directly from `[IsoMapPack5]`.
    pub iso_tile_count: usize,
    pub overlays: Vec<MapOverlay>,
    pub smudges: Vec<MapSmudge>,
    pub terrain_objects: Vec<MapTerrainObject>,
    pub structures: Vec<MapStructure>,
    pub infantry: Vec<MapInfantry>,
    pub units: Vec<MapUnit>,
    pub aircraft: Vec<MapAircraft>,
    #[allow(dead_code)]
    pub houses: Vec<MapHouse>,
    pub waypoints: Vec<MapWaypoint>,
    pub spawn_points: Vec<MapSpawnPoint>,
    pub lighting: MapLighting,
    pub ion_lighting: Option<MapLighting>,
    pub encoding: String,
    pub line_ending: String,
    /// Non-pack INI sections retained for merging map-local rules and art overrides.
    pub map_ini_overrides: IniDocument,
}

impl MapDocument {
    /// Looks up a cell by isometric display coordinates `(dx, dy / 2)`.
    #[inline]
    pub fn tile_at(&self, dx: usize, y_row: usize) -> Option<&MapIsoTile> {
        if self.grid_stride == 0 || dx >= self.grid_stride {
            return None;
        }
        self.tiles.get(y_row.checked_mul(self.grid_stride)?.checked_add(dx)?)
    }

    /// Looks up a cell by map `(rx, ry)` coordinates using overflow-safe `i64` arithmetic.
    #[inline]
    pub fn tile_at_r(&self, rx: i32, ry: i32) -> Option<&MapIsoTile> {
        let fw = self.full_size.width as i64;
        let fh = self.full_size.height as i64;
        if fw <= 0 || fh <= 0 {
            return None;
        }
        let rx64 = rx as i64;
        let ry64 = ry as i64;
        let dx = rx64 - ry64 + fw - 1;
        let dy = rx64 + ry64 - fw - 1;
        if dx < 0 || dy < 0 || dx >= 2 * fw - 1 || dy >= 2 * fh {
            return None;
        }
        self.tile_at(dx as usize, (dy / 2) as usize)
    }

    /// Approximate heap memory footprint used for session LRU budgeting.
    pub fn storage_bytes(&self) -> usize {
        let preview_bytes = self
            .embedded_preview
            .as_ref()
            .map_or(0, |p| p.rgba.len());
        let tile_bytes = self.tiles.len() * std::mem::size_of::<MapIsoTile>();
        let ovl_bytes = self.overlays.len() * std::mem::size_of::<MapOverlay>();
        let smudge_bytes = self.smudges.len() * 48;
        let obj_bytes = (self.terrain_objects.len()
            + self.structures.len()
            + self.infantry.len()
            + self.units.len()
            + self.aircraft.len()
            + self.houses.len())
            * 96;
        let wp_bytes = self.waypoints.len() * std::mem::size_of::<MapWaypoint>();
        preview_bytes
            + tile_bytes
            + ovl_bytes
            + smudge_bytes
            + obj_bytes
            + wp_bytes
            + self.map_ini_overrides.storage_bytes()
    }
}

fn parse_rect(raw: &str) -> Option<MapRect> {
    let parts: Vec<&str> = raw.split(',').collect();
    if parts.len() < 4 {
        return None;
    }
    let x = parts[0].trim().parse::<i32>().ok()?;
    let y = parts[1].trim().parse::<i32>().ok()?;
    let width = parts[2].trim().parse::<i32>().ok()?;
    let height = parts[3].trim().parse::<i32>().ok()?;
    Some(MapRect {
        x,
        y,
        width,
        height,
    })
}

fn parse_optional_tag(fields: &[&str], index: usize) -> Option<String> {
    let raw = fields.get(index)?.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("none") {
        None
    } else {
        Some(raw.to_string())
    }
}

fn file_stem_fallback(file_name: &str) -> String {
    let base = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name);
    match base.rfind('.') {
        Some(dot) if dot > 0 => base[..dot].to_string(),
        _ => base.to_string(),
    }
}

fn decode_embedded_preview(ini: &IniDocument) -> Option<MapEmbeddedPreview> {
    let preview_sec = ini.get_section("Preview")?;
    let pack_sec = ini.get_section("PreviewPack")?;
    let rect = parse_rect(&preview_sec.read_string("Size"))?;
    if rect.width <= 0 || rect.height <= 0 {
        return None;
    }
    let w = rect.width as u32;
    let h = rect.height as u32;
    if w > MAX_EMBEDDED_PREVIEW_DIM || h > MAX_EMBEDDED_PREVIEW_DIM {
        return None;
    }
    let rgb_len = (w as usize).checked_mul(h as usize)?.checked_mul(3)?;
    if rgb_len == 0 || rgb_len > MAX_EMBEDDED_PREVIEW_BYTES {
        return None;
    }
    let b64 = pack_sec.concatenated_values();
    if b64.is_empty() {
        return None;
    }
    let packed = decode_base64_tolerant(&b64);
    if packed.is_empty() {
        return None;
    }
    let mut rgb = vec![0u8; rgb_len];
    let written = decode_format5(&packed, &mut rgb);
    if written == 0 {
        return None;
    }
    let mut rgba = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for px in rgb.chunks_exact(3) {
        rgba.push(px[0]);
        rgba.push(px[1]);
        rgba.push(px[2]);
        rgba.push(255);
    }
    Some(MapEmbeddedPreview {
        width: w,
        height: h,
        rgba,
    })
}

fn parse_lighting(ini: &IniDocument) -> (MapLighting, Option<MapLighting>) {
    let Some(sec) = ini.get_section("Lighting") else {
        return (MapLighting::default(), None);
    };
    let has_ion = [
        "IonAmbient",
        "IonLevel",
        "IonRed",
        "IonGreen",
        "IonBlue",
        "IonGround",
    ]
    .iter()
    .any(|k| sec.get(k).is_some());

    let normal = MapLighting {
        ambient: sec.read_f64("Ambient", 1.0),
        level: sec.read_f64("Level", 0.032),
        red: sec.read_f64("Red", 1.0),
        green: sec.read_f64("Green", 1.0),
        blue: sec.read_f64("Blue", 1.0),
        ground: sec.read_f64("Ground", 0.0),
        has_ion,
    };

    let ion = if has_ion {
        Some(MapLighting {
            ambient: sec.read_f64("IonAmbient", (normal.ambient * 0.72).clamp(0.15, 2.0)),
            level: sec.read_f64("IonLevel", normal.level),
            red: sec.read_f64("IonRed", (normal.red * 0.65).clamp(0.0, 2.0)),
            green: sec.read_f64("IonGreen", (normal.green * 0.82).clamp(0.0, 2.0)),
            blue: sec.read_f64("IonBlue", (normal.blue * 1.18).clamp(0.0, 2.0)),
            ground: sec.read_f64("IonGround", normal.ground),
            has_ion: true,
        })
    } else {
        None
    };

    (normal, ion)
}

const SKIP_OVERRIDE_SECTIONS: &[&str] = &[
    "isomappack5",
    "previewpack",
    "overlaypack",
    "overlaydatapack",
    "waypoints",
    "structures",
    "infantry",
    "units",
    "aircraft",
    "terrain",
    "smudge",
    "triggers",
    "events",
    "actions",
    "tags",
    "variables",
    "teamtypes",
    "scripttypes",
    "taskforces",
    "aitriggertypes",
    "aitriggertypesenable",
    "celltags",
    "digest",
    "tubes",
    "ranking",
];

/// Heuristically classifies a map's target engine (`"ts" | "fs" | "ra2" | "yr" | "unknown"`)
/// from filename extension, theater, INI header cues, houses, and placed object IDs.
pub fn detect_engine_offline(file_name: &str, ini: &IniDocument, theater: &str) -> String {
    let ext = file_name
        .rsplit('.')
        .next()
        .filter(|_| file_name.contains('.'))
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let th = theater.trim().to_ascii_uppercase();
    if matches!(th.as_str(), "NEWURBAN" | "DESERT" | "LUNAR") {
        return "yr".to_string();
    }

    let mut yr_score = 0i32;
    let mut ra2_score = 0i32;
    let mut fs_score = 0i32;
    let mut ts_score = 0i32;

    match ext.as_str() {
        "yrm" | "yro" => yr_score += 8,
        "mpr" => ra2_score += 5,
        _ => {}
    }

    if th == "URBAN" {
        ra2_score += 5;
        yr_score += 3;
    }

    if let Some(basic) = ini.get_section("Basic") {
        if basic.get("Official").is_some() {
            ra2_score += 2;
            yr_score += 2;
        }
        if basic.get("RequiredAddOn").is_some() {
            let addon = basic.read_i32("RequiredAddOn", 0);
            if addon >= 1 {
                yr_score += 6;
            }
        }
        let gm = basic.read_string("GameMode").to_ascii_lowercase();
        for yr_mode in ["meatgrind", "megawealth", "unholy", "navalwar", "freeforall", "duel"] {
            if gm.contains(yr_mode) {
                yr_score += 3;
            }
        }
        if gm.contains("firestorm") {
            fs_score += 5;
        }
    }

    if ini.has_section("Countries") {
        ra2_score += 4;
        yr_score += 4;
        if let Some(csec) = ini.get_section("Countries") {
            for (_, v) in &csec.entries {
                if v.trim().eq_ignore_ascii_case("YuriCountry") {
                    yr_score += 10;
                }
            }
        }
    }

    if let Some(hsec) = ini.get_section("Houses") {
        for (_, v) in &hsec.entries {
            let u = v.trim().to_ascii_uppercase();
            if u.contains("YURI") {
                yr_score += 8;
            } else if matches!(
                u.as_str(),
                "AMERICANS"
                    | "RUSSIANS"
                    | "FRENCH"
                    | "GERMANS"
                    | "BRITISH"
                    | "KOREA"
                    | "LIBYA"
                    | "IRAQ"
                    | "CUBA"
                    | "ALLIANCE"
                    | "CONFEDERATION"
            ) {
                ra2_score += 4;
                yr_score += 3;
            } else if u == "CABAL" {
                fs_score += 8;
            } else if matches!(u.as_str(), "GDI" | "NOD" | "MUTANT" | "SOLDIERS") {
                ts_score += 6;
                fs_score += 4;
            }
        }
    }

    if let Some(lsec) = ini.get_section("Lighting") {
        if lsec.get("IonAmbient").is_some() || lsec.get("IonRed").is_some() {
            ts_score += 2;
            fs_score += 2;
        }
        if lsec.get("DominatorAmbient").is_some() || lsec.get("DominatorRed").is_some() {
            yr_score += 8;
        }
    }

    let check_name = |name: &str, yr: &mut i32, ra2: &mut i32, fs: &mut i32, ts: &mut i32| {
        let u = name.trim().to_ascii_uppercase();
        if u.is_empty() {
            return;
        }
        if matches!(
            u.as_str(),
            "YACNST"
                | "YAPOWR"
                | "YABRCK"
                | "YAWEAP"
                | "YAGRND"
                | "YAREFN"
                | "YAGGUN"
                | "YAPSYT"
                | "YAPPPT"
                | "INIT"
                | "BRUTE"
                | "YURIPR"
                | "VIRUS"
                | "SLAV"
                | "SMIN"
                | "LTNK"
                | "YTNK"
                | "TELE"
                | "MIND"
                | "DISK"
                | "CAFRMB"
                | "CAPOWR"
                | "CAYURI"
                | "CAEAST01"
                | "CANEW01"
                | "CALUN01"
                | "CADES01"
                | "CAMACH"
                | "CASLAB"
                | "CAOILD"
        ) {
            if u == "CAOILD" {
                *ra2 += 2;
                *yr += 2;
            } else {
                *yr += 5;
            }
        } else if matches!(
            u.as_str(),
            "GAPILE"
                | "NAHAND"
                | "GAAIRC"
                | "AMRADR"
                | "NARADR"
                | "GACSPH"
                | "GAWEAT"
                | "NAIRON"
                | "NAMISL"
                | "ATESLA"
                | "TESLA"
                | "GAYARD"
                | "NAYARD"
                | "AMCV"
                | "SMCV"
                | "MTNK"
                | "HTNK"
                | "HTK"
                | "APOC"
                | "MGTK"
                | "SREF"
                | "CMIN"
                | "HARV"
                | "GI"
                | "ADOG"
                | "DOG"
                | "FLAKT"
                | "SHK"
                | "SNIPE"
                | "DESO"
                | "BEAG"
                | "ORCA"
                | "ZEP"
                | "SHAD"
                | "CAHOSP"
                | "CAAIRP"
                | "CAOUTP"
        ) {
            if u == "HARV" || u == "ORCA" {
                *ts += 1;
                *ra2 += 1;
            } else if u == "NAHAND" {
                *ts += 1;
                *ra2 += 2;
                *yr += 2;
            } else {
                *ra2 += 3;
                *yr += 2;
            }
        } else if matches!(
            u.as_str(),
            "JUGG"
                | "MOBILEMP"
                | "LIMPET"
                | "REAPER"
                | "GAFIRE"
                | "NAFIRE"
                | "GAFSDF"
                | "NAFSDF"
                | "CYBORG2"
                | "TRUCKA"
                | "TRUCKB"
                | "CORE"
        ) {
            *fs += 5;
        } else if matches!(
            u.as_str(),
            "GAPLUG"
                | "GAPLUG2"
                | "GAPLUG3"
                | "GAPLUG4"
                | "GAVULC"
                | "GAROCK"
                | "GACTWR"
                | "GAOLDCC1"
                | "GATICK"
                | "NALASR"
                | "NAOBEL"
                | "NASAM"
                | "NATMPL"
                | "NASTLH"
                | "MMCH"
                | "HMEC"
                | "SONIC"
                | "APC"
                | "WOLV"
                | "TTNK"
                | "STNK"
                | "ART2"
                | "SUBT"
                | "BIKE"
                | "BGGY"
                | "CYBORG"
                | "CYC2"
                | "MUTANT"
                | "E2"
                | "E3"
                | "MEDIC"
                | "GHOST"
                | "JUMPJET"
                | "VEINHOLE"
        ) {
            if u == "JUMPJET" {
                *ts += 1;
                *ra2 += 1;
            } else {
                *ts += 4;
                *fs += 3;
            }
        }
    };

    for sec_name in ["Structures", "Units", "Infantry", "Aircraft"] {
        if let Some(sec) = ini.get_section(sec_name) {
            for (_, v) in sec.entries.iter().take(256) {
                if let Some(name) = v.split(',').nth(1) {
                    check_name(name, &mut yr_score, &mut ra2_score, &mut fs_score, &mut ts_score);
                }
            }
        }
    }
    if let Some(sec) = ini.get_section("Terrain") {
        for (_, v) in sec.entries.iter().take(128) {
            let u = v.trim().to_ascii_uppercase();
            if u.starts_with("TIBTRE") || u.starts_with("VEINTRE") {
                ts_score += 3;
                fs_score += 2;
            } else if u == "TIBTRE01" || u.starts_with("TREE") {
                // Trees exist across engines.
            } else if u.starts_with("CA") && u.len() >= 4 {
                ra2_score += 1;
                yr_score += 1;
            }
        }
    }

    let best = [
        ("yr", yr_score),
        ("ra2", ra2_score),
        ("fs", fs_score),
        ("ts", ts_score),
    ];
    let max_score = best.iter().map(|&(_, s)| s).max().unwrap_or(0);
    if max_score <= 0 {
        return "unknown".to_string();
    }
    // Prefer base engine over expansion when tied so vanilla maps keep their native title.
    if ra2_score == max_score && ext != "yrm" && ext != "yro" {
        return "ra2".to_string();
    }
    if yr_score == max_score {
        return "yr".to_string();
    }
    if ts_score == max_score {
        return "ts".to_string();
    }
    if fs_score == max_score {
        return "fs".to_string();
    }
    "unknown".to_string()
}

/// Parses raw `.map` / `.mpr` / `.yrm` bytes into a [`MapDocument`].
/// Never panics or errors on classic/non-isometric/truncated maps; sets `is_valid_iso_map = false`
/// and populates `parse_warning` instead.
pub fn parse_map(file_name: &str, raw_bytes: &[u8]) -> MapDocument {
    let file_size = raw_bytes.len() as u64;
    let (text, encoding, line_ending) = decode_text_bytes(raw_bytes);
    let ini = IniDocument::parse(&text);
    let map_ini_overrides = IniDocument::parse_filtered(&text, SKIP_OVERRIDE_SECTIONS);

    let basic = ini.get_section("Basic");
    let raw_title = basic.map(|s| s.read_string("Name")).unwrap_or_default();
    let title = if raw_title.is_empty() {
        file_stem_fallback(file_name)
    } else {
        raw_title
    };
    let player = basic.map(|s| s.read_string("Player")).unwrap_or_default();
    let new_ini_format = basic.map(|s| s.read_i32("NewINIFormat", 0)).unwrap_or(0);
    let mp_opt = basic.and_then(|s| s.read_bool_opt("MultiplayerOnly"));
    let multiplayer_only = mp_opt.unwrap_or(false);
    let official = basic.map(|s| s.read_bool("Official", false)).unwrap_or(false);
    let game_modes: Vec<String> = basic
        .map(|s| {
            s.read_string("GameMode")
                .split(',')
                .map(|part| part.trim().to_string())
                .filter(|part| !part.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let map_sec = ini.get_section("Map");
    let theater = map_sec
        .map(|s| s.read_string("Theater").to_ascii_uppercase())
        .unwrap_or_default();

    let (lighting, ion_lighting) = parse_lighting(&ini);
    let embedded_preview = decode_embedded_preview(&ini);
    let (has_embedded_preview, embedded_preview_width, embedded_preview_height) =
        match &embedded_preview {
            Some(p) => (true, p.width, p.height),
            None => (false, 0, 0),
        };

    let detected_engine = detect_engine_offline(file_name, &ini, &theater);

    let mut doc = MapDocument {
        file_name: file_name.to_string(),
        file_size,
        is_valid_iso_map: false,
        parse_warning: None,
        title,
        player,
        theater,
        detected_engine,
        new_ini_format,
        multiplayer_only,
        official,
        game_modes,
        full_size: MapRect::default(),
        local_size: MapRect::default(),
        has_embedded_preview,
        embedded_preview_width,
        embedded_preview_height,
        embedded_preview,
        tiles: Vec::new(),
        grid_stride: 0,
        iso_tile_count: 0,
        overlays: Vec::new(),
        smudges: Vec::new(),
        terrain_objects: Vec::new(),
        structures: Vec::new(),
        infantry: Vec::new(),
        units: Vec::new(),
        aircraft: Vec::new(),
        houses: Vec::new(),
        waypoints: Vec::new(),
        spawn_points: Vec::new(),
        lighting,
        ion_lighting,
        encoding,
        line_ending,
        map_ini_overrides,
    };

    let Some(map_sec) = map_sec else {
        if let Some(based_on) = ini
            .get_section("INISystem")
            .and_then(|s| s.get("BasedOn"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            doc.parse_warning = Some(format!(
                "Map inherits from base file '{based_on}' and does not embed a standalone [Map] section."
            ));
        } else {
            doc.parse_warning = Some(
                "Missing [Map] section. This file does not appear to be an isometric TS/RA2/YR map."
                    .to_string(),
            );
        }
        return doc;
    };

    if new_ini_format > 0 && new_ini_format < 4 && !ini.has_section("IsoMapPack5") {
        doc.parse_warning = Some(format!(
            "Classic map format detected (NewINIFormat={new_ini_format}). Isometric preview supports TS/FS/RA2/YR maps; view raw contents in the INI tab."
        ));
        return doc;
    }

    let Some(iso_sec) = ini.get_section("IsoMapPack5") else {
        doc.parse_warning = Some(
            "Missing [IsoMapPack5] terrain section. Classic TD/RA1 maps or partial map fragments can be inspected in the INI tab."
                .to_string(),
        );
        return doc;
    };

    let Some(full_size) = parse_rect(&map_sec.read_string("Size")) else {
        doc.parse_warning = Some("Invalid or missing [Map] Size=x,y,w,h entry.".to_string());
        return doc;
    };
    if full_size.width <= 0
        || full_size.height <= 0
        || full_size.width > MAX_MAP_GRID_DIM
        || full_size.height > MAX_MAP_GRID_DIM
    {
        doc.parse_warning = Some(format!(
            "Map grid dimensions {}x{} are outside supported bounds (1..={MAX_MAP_GRID_DIM}).",
            full_size.width, full_size.height
        ));
        return doc;
    }
    doc.full_size = full_size;

    let local_size = parse_rect(&map_sec.read_string("LocalSize"))
        .filter(|r| r.width > 0 && r.height > 0)
        .map(|r| {
            let x = (r.x as i64).clamp(0, full_size.width.saturating_sub(1) as i64) as i32;
            let y = (r.y as i64).clamp(0, full_size.height.saturating_sub(1) as i64) as i32;
            let max_w = (full_size.width as i64 - x as i64).max(1);
            let max_h = (full_size.height as i64 - y as i64).max(1);
            MapRect {
                x,
                y,
                width: (r.width as i64).clamp(1, max_w) as i32,
                height: (r.height as i64).clamp(1, max_h) as i32,
            }
        })
        .unwrap_or(full_size);
    doc.local_size = local_size;

    let fw = full_size.width as usize;
    let fh = full_size.height as usize;
    let stride = fw * 2 - 1;
    let cells = stride * fh;
    doc.grid_stride = stride;

    // Pre-populate grid with clear elevation-0 cells in display row order.
    let mut tiles = Vec::with_capacity(cells);
    for y in 0..fh {
        for x in 0..stride {
            let dx = x as i32;
            let dy = (y * 2 + (x & 1)) as i32;
            let rx = (dx + dy) / 2 + 1;
            let ry = dy - rx + full_size.width + 1;
            tiles.push(MapIsoTile {
                dx: dx as u16,
                dy: dy as u16,
                rx: rx.clamp(0, u16::MAX as i32) as u16,
                ry: ry.clamp(0, u16::MAX as i32) as u16,
                tile_num: 0,
                sub_tile: 0,
                z: 0,
                ice_growth: 0,
            });
        }
    }

    let iso_b64 = iso_sec.concatenated_values();
    let iso_packed = decode_base64_tolerant(&iso_b64);
    let mut iso_raw = vec![0u8; cells * 11 + 4];
    for i in 0..cells {
        let base = i * 11;
        iso_raw[base] = 0x88;
        iso_raw[base + 1] = 0x40;
        iso_raw[base + 2] = 0x88;
        iso_raw[base + 3] = 0x40;
    }
    let decoded_iso_bytes = decode_format5(&iso_packed, &mut iso_raw);
    let mut iso_tile_count = 0usize;
    let max_records = cells.min(decoded_iso_bytes / 11);
    for i in 0..max_records {
        let base = i * 11;
        let rx = u16::from_le_bytes([iso_raw[base], iso_raw[base + 1]]);
        let ry = u16::from_le_bytes([iso_raw[base + 2], iso_raw[base + 3]]);
        let raw_tile = i32::from_le_bytes([
            iso_raw[base + 4],
            iso_raw[base + 5],
            iso_raw[base + 6],
            iso_raw[base + 7],
        ]);
        let tile_num = if !(0..65535).contains(&raw_tile) {
            0u16
        } else {
            raw_tile as u16
        };
        let sub_tile = iso_raw[base + 8];
        let z = iso_raw[base + 9];
        let ice_growth = iso_raw[base + 10];

        if rx <= 511 && ry <= 511 {
            let dx = rx as i32 - ry as i32 + full_size.width - 1;
            let dy = rx as i32 + ry as i32 - full_size.width - 1;
            if dx >= 0 && dx < stride as i32 && dy >= 0 && dy < full_size.height * 2 {
                let slot = ((dy as usize) / 2) * stride + (dx as usize);
                tiles[slot] = MapIsoTile {
                    dx: dx as u16,
                    dy: dy as u16,
                    rx,
                    ry,
                    tile_num,
                    sub_tile,
                    z,
                    ice_growth,
                };
                iso_tile_count += 1;
            }
        }
    }

    doc.tiles = tiles;
    doc.iso_tile_count = iso_tile_count;
    doc.is_valid_iso_map = true;
    if iso_tile_count == 0 && !iso_b64.is_empty() {
        doc.parse_warning = Some(
            "[IsoMapPack5] decoded zero valid tile records; the pack section may be truncated or corrupt."
                .to_string(),
        );
    }

    // Parse [OverlayPack] and [OverlayDataPack] (512x512 Format80 arrays).
    if let Some(ovl_sec) = ini.get_section("OverlayPack") {
        let ovl_packed = decode_base64_tolerant(&ovl_sec.concatenated_values());
        let mut ovl_ids = vec![0xFFu8; OVERLAY_ARRAY_LEN];
        decode_format80(&ovl_packed, &mut ovl_ids);

        let mut ovl_vals = vec![0u8; OVERLAY_ARRAY_LEN];
        if let Some(data_sec) = ini.get_section("OverlayDataPack") {
            let data_packed = decode_base64_tolerant(&data_sec.concatenated_values());
            decode_format80(&data_packed, &mut ovl_vals);
        }

        for y in 0..fh {
            for x in (0..stride).rev() {
                let t = doc.tiles[y * stride + x];
                let idx = (t.rx as usize) + 512 * (t.ry as usize);
                if idx < OVERLAY_ARRAY_LEN {
                    let overlay_id = ovl_ids[idx];
                    if overlay_id != 0xFF {
                        doc.overlays.push(MapOverlay {
                            rx: t.rx,
                            ry: t.ry,
                            overlay_id,
                            overlay_value: ovl_vals[idx],
                        });
                    }
                }
            }
        }
    }

    // Parse [Smudge]: key=name,rx,ry,...
    if let Some(sec) = ini.get_section("Smudge") {
        for (_, v) in &sec.entries {
            let parts: Vec<&str> = v.split(',').collect();
            if parts.len() < 3 {
                continue;
            }
            let name = parts[0].trim();
            if name.is_empty() {
                continue;
            }
            let (Ok(rx), Ok(ry)) = (parts[1].trim().parse::<i32>(), parts[2].trim().parse::<i32>())
            else {
                continue;
            };
            if doc.tile_at_r(rx, ry).is_some() {
                doc.smudges.push(MapSmudge {
                    name: name.to_string(),
                    rx,
                    ry,
                });
            }
        }
    }

    // Parse [Terrain]: pos=name where rx = pos % 1000, ry = pos / 1000.
    if let Some(sec) = ini.get_section("Terrain") {
        for (k, v) in &sec.entries {
            let Ok(pos) = k.trim().parse::<i32>() else {
                continue;
            };
            let name = v.trim();
            if name.is_empty() || pos < 0 {
                continue;
            }
            let rx = pos % 1000;
            let ry = pos / 1000;
            if doc.tile_at_r(rx, ry).is_some() {
                doc.terrain_objects.push(MapTerrainObject {
                    name: name.to_string(),
                    rx,
                    ry,
                });
            }
        }
    }

    // Parse [Structures].
    if let Some(sec) = ini.get_section("Structures") {
        for (_, v) in &sec.entries {
            let parts: Vec<&str> = v.split(',').collect();
            if parts.len() < 6 {
                continue;
            }
            let owner = parts[0].trim().to_string();
            let name = parts[1].trim().to_string();
            let (Ok(health), Ok(rx), Ok(ry), Ok(dir)) = (
                parts[2].trim().parse::<i16>(),
                parts[3].trim().parse::<i32>(),
                parts[4].trim().parse::<i32>(),
                parts[5].trim().parse::<i32>(),
            ) else {
                continue;
            };
            if doc.tile_at_r(rx, ry).is_none() {
                continue;
            }
            doc.structures.push(MapStructure {
                owner,
                name,
                health,
                rx,
                ry,
                direction: (dir & 0xFF) as u8,
                tag: parse_optional_tag(&parts, 6),
                upgrade1: parts.get(12).map(|s| s.trim().to_string()).unwrap_or_default(),
                upgrade2: parts.get(13).map(|s| s.trim().to_string()).unwrap_or_default(),
                upgrade3: parts.get(14).map(|s| s.trim().to_string()).unwrap_or_default(),
            });
        }
    }

    // Parse [Infantry].
    if let Some(sec) = ini.get_section("Infantry") {
        for (_, v) in &sec.entries {
            let parts: Vec<&str> = v.split(',').collect();
            if parts.len() < 8 {
                continue;
            }
            let owner = parts[0].trim().to_string();
            let name = parts[1].trim().to_string();
            let (Ok(health), Ok(rx), Ok(ry), Ok(sub_cell), Ok(dir)) = (
                parts[2].trim().parse::<i16>(),
                parts[3].trim().parse::<i32>(),
                parts[4].trim().parse::<i32>(),
                parts[5].trim().parse::<i32>(),
                parts[7].trim().parse::<i32>(),
            ) else {
                continue;
            };
            if doc.tile_at_r(rx, ry).is_none() {
                continue;
            }
            doc.infantry.push(MapInfantry {
                owner,
                name,
                health,
                rx,
                ry,
                sub_cell: sub_cell.clamp(0, 255) as u8,
                direction: (dir & 0xFF) as u8,
                tag: parse_optional_tag(&parts, 8),
                on_bridge: parts.get(11).map_or(false, |s| s.trim() == "1"),
            });
        }
    }

    // Parse [Units].
    if let Some(sec) = ini.get_section("Units") {
        for (_, v) in &sec.entries {
            let parts: Vec<&str> = v.split(',').collect();
            if parts.len() < 6 {
                continue;
            }
            let owner = parts[0].trim().to_string();
            let name = parts[1].trim().to_string();
            let (Ok(health), Ok(rx), Ok(ry), Ok(dir)) = (
                parts[2].trim().parse::<i16>(),
                parts[3].trim().parse::<i32>(),
                parts[4].trim().parse::<i32>(),
                parts[5].trim().parse::<i32>(),
            ) else {
                continue;
            };
            if doc.tile_at_r(rx, ry).is_none() {
                continue;
            }
            doc.units.push(MapUnit {
                owner,
                name,
                health,
                rx,
                ry,
                direction: (dir & 0xFF) as u8,
                tag: parse_optional_tag(&parts, 7),
                on_bridge: parts.get(10).map_or(false, |s| s.trim() == "1"),
            });
        }
    }

    // Parse [Aircraft].
    if let Some(sec) = ini.get_section("Aircraft") {
        for (_, v) in &sec.entries {
            let parts: Vec<&str> = v.split(',').collect();
            if parts.len() < 6 {
                continue;
            }
            let owner = parts[0].trim().to_string();
            let name = parts[1].trim().to_string();
            let (Ok(health), Ok(rx), Ok(ry), Ok(dir)) = (
                parts[2].trim().parse::<i16>(),
                parts[3].trim().parse::<i32>(),
                parts[4].trim().parse::<i32>(),
                parts[5].trim().parse::<i32>(),
            ) else {
                continue;
            };
            if doc.tile_at_r(rx, ry).is_none() {
                continue;
            }
            let on_bridge = parts
                .len()
                .checked_sub(4)
                .and_then(|idx| parts.get(idx))
                .map_or(false, |s| s.trim() == "1");
            doc.aircraft.push(MapAircraft {
                owner,
                name,
                health,
                rx,
                ry,
                direction: (dir & 0xFF) as u8,
                tag: parse_optional_tag(&parts, 7),
                on_bridge,
            });
        }
    }

    // Parse [Houses] and per-house metadata sections.
    if let Some(sec) = ini.get_section("Houses") {
        for (_, v) in &sec.entries {
            let hname = v.trim();
            if hname.is_empty() {
                continue;
            }
            let detail = ini.get_section(hname);
            doc.houses.push(MapHouse {
                name: hname.to_string(),
                color: detail.map(|s| s.read_string("Color")).unwrap_or_default(),
                country: detail.map(|s| s.read_string("Country")).unwrap_or_default(),
                edge: detail.map(|s| s.read_string("Edge")).unwrap_or_default(),
                iq: detail.map(|s| s.read_i32("IQ", 0)).unwrap_or(0),
                credits: detail.map(|s| s.read_i32("Credits", 0)).unwrap_or(0),
                player_control: detail.map_or(false, |s| s.read_bool("PlayerControl", false)),
            });
        }
    }

    // Parse [Waypoints] and extract starting positions 0..=7 labeled 1..=8.
    let include_spawns = mp_opt.unwrap_or(true) || !doc.game_modes.is_empty();
    if let Some(sec) = ini.get_section("Waypoints") {
        let mut spawns_by_slot: [Option<(i32, i32)>; 8] = [None; 8];
        for (k, v) in &sec.entries {
            let (Ok(num), Ok(pos)) = (k.trim().parse::<i32>(), v.trim().parse::<i32>()) else {
                continue;
            };
            if pos < 0 {
                continue;
            }
            let ry = pos / 1000;
            let rx = pos % 1000;
            if doc.tile_at_r(rx, ry).is_none() {
                continue;
            }
            doc.waypoints.push(MapWaypoint {
                number: num,
                rx,
                ry,
            });
            if include_spawns && (0..8).contains(&num) {
                spawns_by_slot[num as usize] = Some((rx, ry));
            }
        }
        for (slot, coords) in spawns_by_slot.iter().enumerate() {
            if let Some((rx, ry)) = *coords {
                doc.spawn_points.push(MapSpawnPoint {
                    index: slot as u32,
                    label: (slot + 1).to_string(),
                    rx,
                    ry,
                });
            }
        }
    }

    doc
}

/// Identifies a section header name (ASCII bytes trimmed) on a single raw INI line slice.
fn extract_raw_section_name(line: &[u8]) -> Option<String> {
    let mut start = 0usize;
    while start < line.len() && matches!(line[start], b' ' | b'\t') {
        start += 1;
    }
    if start >= line.len() || line[start] != b'[' {
        return None;
    }
    let rest = &line[start + 1..];
    let close = rest.iter().position(|&b| b == b']')?;
    let name_bytes = &rest[..close];
    let trimmed = std::str::from_utf8(name_bytes).ok()?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

/// Non-destructively injects or replaces `[Preview]` and `[PreviewPack]` in raw map INI bytes.
///
/// Preserves the original line ending (`CRLF` vs `LF`), optional UTF-8 BOM, encoding, comments,
/// and every byte outside the replaced `[Preview]` / `[PreviewPack]` sections verbatim.
/// Returns `(updated_map_bytes, base64_line_count, compressed_byte_len)`.
pub fn inject_preview_pack(
    raw_bytes: &[u8],
    width: u32,
    height: u32,
    rgb24: &[u8],
) -> AmeResult<(Vec<u8>, usize, usize)> {
    if width == 0 || height == 0 || width > MAX_EMBEDDED_PREVIEW_DIM || height > MAX_EMBEDDED_PREVIEW_DIM {
        return Err(AmeError::DecodeError(format!(
            "Invalid preview thumbnail dimensions: {width}x{height}"
        )));
    }
    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(3))
        .ok_or_else(|| AmeError::DecodeError("Preview thumbnail size overflow".to_string()))?;
    if rgb24.len() != expected_len {
        return Err(AmeError::DecodeError(format!(
            "Preview RGB24 byte length mismatch: expected {expected_len}, got {}",
            rgb24.len()
        )));
    }

    let eol: &[u8] = if raw_bytes.windows(2).any(|w| w == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    };

    let compressed = encode_format5(rgb24);
    let b64_lines = encode_base64_lines(&compressed, PREVIEW_PACK_LINE_WIDTH);
    let line_count = b64_lines.len();
    let compressed_bytes = compressed.len();

    let mut block = Vec::with_capacity(64 + line_count * (PREVIEW_PACK_LINE_WIDTH + 8));
    block.extend_from_slice(b"[Preview]");
    block.extend_from_slice(eol);
    block.extend_from_slice(format!("Size=0,0,{width},{height}").as_bytes());
    block.extend_from_slice(eol);
    block.extend_from_slice(eol);
    block.extend_from_slice(b"[PreviewPack]");
    block.extend_from_slice(eol);
    for (idx, line) in b64_lines.iter().enumerate() {
        block.extend_from_slice(format!("{}={line}", idx + 1).as_bytes());
        block.extend_from_slice(eol);
    }

    let bom_len = if raw_bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        3
    } else {
        0
    };

    // Scan section byte spans without re-encoding non-ASCII characters.
    let mut section_spans: Vec<(String, usize, usize)> = Vec::new();
    let mut pos = bom_len;
    let mut current: Option<(String, usize)> = None;
    while pos < raw_bytes.len() {
        let line_start = pos;
        let line_end_no_nl;
        match raw_bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel_nl) => {
                let abs_nl = pos + rel_nl;
                line_end_no_nl = if abs_nl > line_start && raw_bytes[abs_nl - 1] == b'\r' {
                    abs_nl - 1
                } else {
                    abs_nl
                };
                pos = abs_nl + 1;
            }
            None => {
                line_end_no_nl = raw_bytes.len();
                pos = raw_bytes.len();
            }
        }
        if let Some(sec_name) = extract_raw_section_name(&raw_bytes[line_start..line_end_no_nl]) {
            if let Some((prev_name, prev_start)) = current.take() {
                section_spans.push((prev_name, prev_start, line_start));
            }
            current = Some((sec_name, line_start));
        }
    }
    if let Some((prev_name, prev_start)) = current.take() {
        section_spans.push((prev_name, prev_start, raw_bytes.len()));
    }

    let mut remove_ranges: Vec<(usize, usize)> = Vec::new();
    let mut first_removed_pos: Option<usize> = None;
    let mut after_basic_pos: Option<usize> = None;

    for (name, start, end) in &section_spans {
        if name == "preview" || name == "previewpack" {
            if first_removed_pos.is_none() {
                first_removed_pos = Some(*start);
            }
            remove_ranges.push((*start, *end));
        } else if name == "basic" && after_basic_pos.is_none() {
            after_basic_pos = Some(*end);
        }
    }

    let insert_at_orig = first_removed_pos.or(after_basic_pos).unwrap_or(bom_len);

    // Rebuild the byte stream verbatim, omitting old [Preview]/[PreviewPack] and inserting the new block.
    let mut out = Vec::with_capacity(raw_bytes.len() + block.len() + 8);
    let mut cursor = 0usize;
    let mut inserted = false;

    let push_block = |dst: &mut Vec<u8>, blk: &[u8], has_trailing_data: bool| {
        if !dst.is_empty() && !(dst.len() == bom_len && bom_len > 0) {
            if !dst.ends_with(b"\n") {
                dst.extend_from_slice(eol);
            }
            let has_blank_before = dst.ends_with(b"\r\n\r\n") || dst.ends_with(b"\n\n");
            if !has_blank_before {
                dst.extend_from_slice(eol);
            }
        }
        dst.extend_from_slice(blk);
        if has_trailing_data {
            dst.extend_from_slice(eol);
        }
    };

    for (r_start, r_end) in &remove_ranges {
        if !inserted && insert_at_orig <= *r_start {
            out.extend_from_slice(&raw_bytes[cursor..insert_at_orig]);
            let trailing_exists = *r_end < raw_bytes.len() || insert_at_orig < *r_start;
            push_block(&mut out, &block, trailing_exists);
            inserted = true;
            out.extend_from_slice(&raw_bytes[insert_at_orig..*r_start]);
        } else if cursor < *r_start {
            out.extend_from_slice(&raw_bytes[cursor..*r_start]);
        }
        cursor = *r_end;
    }

    if !inserted {
        let split = insert_at_orig.max(cursor).min(raw_bytes.len());
        out.extend_from_slice(&raw_bytes[cursor..split]);
        push_block(&mut out, &block, split < raw_bytes.len());
        out.extend_from_slice(&raw_bytes[split..]);
    } else if cursor < raw_bytes.len() {
        out.extend_from_slice(&raw_bytes[cursor..]);
    }

    Ok((out, line_count, compressed_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::map::lzo::encode_format5;

    fn build_minimal_iso_map(crlf: bool, include_preview: bool) -> Vec<u8> {
        let nl = if crlf { "\r\n" } else { "\n" };
        // FullSize 4x4 -> stride = 7, cells = 28.
        let mut raw_tiles = Vec::new();
        for (rx, ry, tile_num, sub, z) in [(3u16, 3u16, 12u32, 1u8, 2u8), (4, 3, 5, 0, 4)] {
            raw_tiles.extend_from_slice(&rx.to_le_bytes());
            raw_tiles.extend_from_slice(&ry.to_le_bytes());
            raw_tiles.extend_from_slice(&tile_num.to_le_bytes());
            raw_tiles.push(sub);
            raw_tiles.push(z);
            raw_tiles.push(0);
        }
        let packed = encode_format5(&raw_tiles);
        let iso_lines = encode_base64_lines(&packed, 70);

        let mut text = String::new();
        text.push_str(&format!("[Basic]{nl}Name=Test Valley{nl}Player=Multi0{nl}NewINIFormat=4{nl}MultiplayerOnly=yes{nl}Official=yes{nl}GameMode=standard,megawealth{nl}{nl}"));
        if include_preview {
            let rgb = vec![10u8, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
            let p_lines = encode_base64_lines(&encode_format5(&rgb), 70);
            text.push_str(&format!("[Preview]{nl}Size=0,0,2,2{nl}{nl}[PreviewPack]{nl}"));
            for (i, l) in p_lines.iter().enumerate() {
                text.push_str(&format!("{}={l}{nl}", i + 1));
            }
            text.push_str(nl);
        }
        text.push_str(&format!(
            "[Map]{nl}Theater=NEWURBAN{nl}Size=0,0,4,4{nl}LocalSize=1,1,2,2{nl}{nl}"
        ));
        text.push_str(&format!(
            "[Lighting]{nl}Ambient=0.95{nl}Level=0.04{nl}Red=1.0{nl}Green=0.9{nl}Blue=0.85{nl}Ground=0.0{nl}IonAmbient=0.5{nl}{nl}"
        ));
        text.push_str(&format!("[Waypoints]{nl}0=3003{nl}1=3004{nl}98=3003{nl}{nl}"));
        text.push_str(&format!(
            "[Structures]{nl}0=Americans,GACNST,256,3,3,64,None,1,0,0,0,1,None,None,None,0{nl}{nl}"
        ));
        text.push_str(&format!("[Smudge]{nl}0=CRATER01,4,3,0{nl}{nl}"));
        text.push_str(&format!("[Terrain]{nl}3004=TREE01{nl}{nl}"));
        text.push_str(&format!("[IsoMapPack5]{nl}"));
        for (i, l) in iso_lines.iter().enumerate() {
            text.push_str(&format!("{}={l}{nl}", i + 1));
        }
        text.into_bytes()
    }

    #[test]
    fn parse_minimal_iso_map_extracts_metadata_tiles_spawns_and_preview() {
        let bytes = build_minimal_iso_map(true, true);
        let doc = parse_map("valley.yrm", &bytes);
        assert!(doc.is_valid_iso_map);
        assert!(doc.parse_warning.is_none());
        assert_eq!(doc.title, "Test Valley");
        assert_eq!(doc.theater, "NEWURBAN");
        assert_eq!(doc.detected_engine, "yr");
        assert_eq!(doc.line_ending, "CRLF");
        assert_eq!(doc.game_modes, vec!["standard", "megawealth"]);
        assert_eq!(doc.iso_tile_count, 2);
        assert_eq!(doc.tile_at_r(3, 3).unwrap().tile_num, 12);
        assert_eq!(doc.tile_at_r(4, 3).unwrap().z, 4);
        assert_eq!(doc.spawn_points.len(), 2);
        assert_eq!(doc.spawn_points[0].label, "1");
        assert_eq!(doc.spawn_points[1].label, "2");
        assert_eq!(doc.waypoints.len(), 3);
        assert_eq!(doc.structures.len(), 1);
        assert_eq!(doc.smudges.len(), 1);
        assert_eq!(doc.terrain_objects.len(), 1);
        assert!(doc.lighting.has_ion);
        assert!(doc.ion_lighting.is_some());
        assert!(doc.has_embedded_preview);
        assert_eq!((doc.embedded_preview_width, doc.embedded_preview_height), (2, 2));
        let prev = doc.embedded_preview.as_ref().unwrap();
        assert_eq!(&prev.rgba[0..4], &[10, 20, 30, 255]);
        assert_eq!(&prev.rgba[12..16], &[100, 110, 120, 255]);
    }

    #[test]
    fn parse_classic_or_invalid_map_is_non_fatal() {
        let classic = b"[Basic]\r\nName=Old Map\r\nNewINIFormat=3\r\n[Map]\r\nTheater=TEMPERATE\r\n";
        let doc = parse_map("scu01ea.ini", classic);
        assert!(!doc.is_valid_iso_map);
        assert!(doc.parse_warning.is_some());
        assert_eq!(doc.title, "Old Map");

        let garbage = b"\x00\x01\x02not an ini file";
        let gdoc = parse_map("broken.map", garbage);
        assert!(!gdoc.is_valid_iso_map);
        assert!(gdoc.parse_warning.is_some());
    }

    #[test]
    fn inject_preview_pack_inserts_replaces_and_preserves_non_ascii_bytes() {
        let mut orig = build_minimal_iso_map(true, false);
        // Append a comment with raw Windows-1252 extended byte (0xE9 = e-acute).
        orig.extend_from_slice(b"; Caf\xe9 note\r\n");

        let mut rgb = Vec::with_capacity(4 * 3 * 3);
        for i in 0..(4 * 3) {
            rgb.push((i * 19) as u8);
            rgb.push((i * 11 + 5) as u8);
            rgb.push((250 - i * 17) as u8);
        }
        let (injected, lines, comp_len) =
            inject_preview_pack(&orig, 4, 3, &rgb).expect("insert preview");
        assert!(lines >= 1);
        assert!(comp_len > 0);
        // Non-ASCII byte survives unchanged.
        assert!(injected.windows(12).any(|w| w == b"; Caf\xe9 note\r"));
        // Inserted right after [Basic] and before [Map].
        let pos_basic = injected.windows(7).position(|w| w == b"[Basic]").unwrap();
        let pos_prev = injected.windows(9).position(|w| w == b"[Preview]").unwrap();
        let pos_map = injected.windows(5).position(|w| w == b"[Map]").unwrap();
        assert!(pos_basic < pos_prev && pos_prev < pos_map);

        let parsed = parse_map("valley.yrm", &injected);
        assert!(parsed.has_embedded_preview);
        assert_eq!((parsed.embedded_preview_width, parsed.embedded_preview_height), (4, 3));
        assert_eq!(&parsed.embedded_preview.unwrap().rgba[0..4], &[0, 5, 250, 255]);

        // Re-injecting replaces previous [Preview] and [PreviewPack] without duplication.
        let rgb2 = vec![200u8, 100, 50, 10, 20, 30];
        let (replaced, _, _) = inject_preview_pack(&injected, 2, 1, &rgb2).expect("replace preview");
        assert_eq!(replaced.windows(9).filter(|w| *w == b"[Preview]").count(), 1);
        assert_eq!(
            replaced.windows(13).filter(|w| *w == b"[PreviewPack]").count(),
            1
        );
        let parsed2 = parse_map("valley.yrm", &replaced);
        assert_eq!((parsed2.embedded_preview_width, parsed2.embedded_preview_height), (2, 1));
        assert_eq!(
            parsed2.embedded_preview.unwrap().rgba,
            vec![200, 100, 50, 255, 10, 20, 30, 255]
        );
    }

    #[test]
    fn extreme_coordinates_and_local_size_clamp_without_overflow() {
        let map_text = concat!(
            "[Basic]\nName=Extreme\nNewINIFormat=4\n\n",
            "[Map]\nTheater=TEMPERATE\nSize=0,0,4,4\n",
            "LocalSize=-2000000000,2000000000,2147483647,2147483647\n\n",
            "[Smudge]\n0=CR01,-2147483648,2147483647,0\n\n",
            "[Structures]\n0=GDI,GAPOWR,256,2147483647,-2147483648,0\n\n",
            "[IsoMapPack5]\n1=\n"
        );
        let doc = parse_map("extreme.map", map_text.as_bytes());
        assert!(doc.is_valid_iso_map);
        assert!(doc.local_size.x >= 0 && doc.local_size.x < doc.full_size.width);
        assert!(doc.local_size.y >= 0 && doc.local_size.y < doc.full_size.height);
        assert!(doc.local_size.width >= 1 && doc.local_size.x + doc.local_size.width <= doc.full_size.width);
        assert!(doc.local_size.height >= 1 && doc.local_size.y + doc.local_size.height <= doc.full_size.height);
        assert!(doc.tile_at_r(i32::MIN, i32::MAX).is_none());
        assert!(doc.tile_at_r(i32::MAX, i32::MIN).is_none());
        assert!(doc.tile_at_r(i32::MAX, i32::MAX).is_none());
        assert!(doc.smudges.is_empty());
        assert!(doc.structures.is_empty());
    }
}
