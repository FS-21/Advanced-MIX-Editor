use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::error::AmeResult;
use crate::media::{FavoritePaletteEntry, MediaTarget};
use crate::mix::{Location, NestedMixStep};
use crate::search::SearchScope;
use crate::state::strip_verbatim_prefix;

const INI_FILE_NAME: &str = "Advanced-MIX-Editor.ini";
const VALID_COLUMN_IDS: &[&str] = &["name", "type", "size", "id", "offset", "modified"];

fn sanitize_column_order<I, S>(items: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = Vec::new();
    for raw in items {
        let norm = raw.as_ref().trim().to_ascii_lowercase();
        if VALID_COLUMN_IDS.contains(&norm.as_str()) && !out.iter().any(|existing| existing == &norm)
        {
            out.push(norm);
        }
    }
    out
}

fn default_true() -> bool {
    true
}

fn default_size_format() -> String {
    "auto".to_string()
}

fn default_language() -> String {
    "en".to_string()
}

fn default_single_instance_mode() -> String {
    "tab".to_string()
}

fn sanitize_single_instance_mode(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("window") {
        "window".to_string()
    } else {
        "tab".to_string()
    }
}

fn default_session_restore_mode() -> String {
    "pinned".to_string()
}

fn sanitize_session_restore_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "all" => "all".to_string(),
        "clean" => "clean".to_string(),
        _ => "pinned".to_string(),
    }
}

fn default_new_tab_mode() -> String {
    "exeDir".to_string()
}

fn sanitize_new_tab_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "lastdir" | "last_dir" => "lastDir".to_string(),
        "activedir" | "active_dir" => "activeDir".to_string(),
        "custom" => "custom".to_string(),
        _ => "exeDir".to_string(),
    }
}

fn default_text_syntax_mode() -> String {
    "auto".to_string()
}

fn sanitize_text_syntax_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ini" => "ini".to_string(),
        "plain" => "plain".to_string(),
        _ => "auto".to_string(),
    }
}

fn default_audio_volume() -> u8 {
    80
}

fn default_zoom_fit() -> String {
    "fit".to_string()
}

fn default_bg_mode() -> String {
    "checker".to_string()
}

fn default_shp_fps() -> u16 {
    15
}

fn default_remap_id() -> String {
    "original".to_string()
}

fn default_shadow_mode() -> String {
    "normal".to_string()
}

fn default_theatre() -> String {
    "tem".to_string()
}

fn default_img_zoom() -> f64 {
    1.0
}

fn default_vxl_bg_mode() -> String {
    "blue".to_string()
}

fn sanitize_vxl_bg_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "checker" | "dark" | "black" | "blue" | "magenta" => norm,
        _ => "blue".to_string(),
    }
}

fn default_vxl_view_mode() -> String {
    "color".to_string()
}

fn default_vxl_normal_source() -> String {
    "file".to_string()
}

fn default_vxl_iso_grid() -> String {
    "off".to_string()
}

fn default_vxl_light_frame() -> String {
    "camera".to_string()
}

fn default_vxl_light_az() -> i16 {
    311
}

fn default_vxl_light_el() -> i16 {
    21
}

fn default_vxl_ambient() -> u8 {
    35
}

fn default_vxl_diffuse() -> u8 {
    75
}

fn default_vxl_specular() -> u8 {
    25
}

fn default_vxl_ao_mode() -> String {
    "contact".to_string()
}

fn default_vxl_ao_strength() -> u8 {
    40
}

fn sanitize_vxl_view_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "color" | "normals" | "depth" | "sections" | "shadow" => norm,
        _ => "color".to_string(),
    }
}

fn sanitize_vxl_normal_source(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "file" | "computed" | "flat" => norm,
        _ => "file".to_string(),
    }
}

fn sanitize_vxl_iso_grid(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "off" | "ts" | "ra2" => norm,
        _ => "off".to_string(),
    }
}

fn sanitize_vxl_light_frame(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "world" | "camera" => norm,
        _ => "camera".to_string(),
    }
}

fn sanitize_vxl_ao_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "off" | "contact" | "raycast" => norm,
        _ => "contact".to_string(),
    }
}

fn sanitize_vxl_light_az(val: i16) -> i16 {
    val.clamp(-180, 360)
}

fn sanitize_vxl_light_el(val: i16) -> i16 {
    val.clamp(-90, 90)
}

fn sanitize_vxl_fps(fps: u16) -> u16 {
    fps.clamp(1, 60)
}

fn default_csf_page_size() -> u16 {
    100
}

fn default_csf_sort_mode() -> String {
    "binary".to_string()
}

fn default_csf_search_scope() -> String {
    "all".to_string()
}

fn sanitize_csf_page_size(size: u16) -> u16 {
    match size {
        50 | 100 | 250 | 500 => size,
        _ => 100,
    }
}

fn sanitize_csf_sort_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "binary" | "label_asc" | "label_desc" | "value_asc" | "conflicts" => norm,
        _ => "binary".to_string(),
    }
}

fn sanitize_csf_search_scope(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "all" | "label" | "value" | "sound" => norm,
        _ => "all".to_string(),
    }
}

fn default_map_default_tab() -> String {
    "preview".to_string()
}

fn sanitize_map_default_tab(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "preview" | "ini" => norm,
        _ => "preview".to_string(),
    }
}

fn default_map_preview_mode() -> String {
    "auto".to_string()
}

fn sanitize_map_preview_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "auto" | "embedded" | "terrain" => norm,
        "minimap" | "hd_terrain" => "terrain".to_string(),
        _ => "auto".to_string(),
    }
}

fn default_map_crop_mode() -> String {
    "local".to_string()
}

fn sanitize_map_crop_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "local" | "full" => norm,
        _ => "local".to_string(),
    }
}

fn default_map_bg_mode() -> String {
    "black".to_string()
}

fn sanitize_map_bg_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "checker" | "dark" | "black" | "blue" | "magenta" => norm,
        _ => "black".to_string(),
    }
}

fn default_tmp_view_mode() -> String {
    "normal".to_string()
}

fn sanitize_tmp_view_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "normal" | "zdata" | "real_zdata" | "depth_audit" | "placeholders" | "height"
        | "land_type" | "radar" => norm,
        "extra_only" => "normal".to_string(),
        _ => "normal".to_string(),
    }
}

fn default_tmp_grid_style() -> String {
    "none".to_string()
}

fn sanitize_tmp_grid_style(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "none" | "light" | "dark" => norm,
        _ => "none".to_string(),
    }
}

fn sanitize_tmp_zoom(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "fit" | "1" | "2" | "3" | "4" | "6" | "8" => norm,
        _ => "fit".to_string(),
    }
}

fn sanitize_shp_zoom(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "fit" | "1" | "2" | "3" | "4" | "6" | "8" => norm,
        _ => "fit".to_string(),
    }
}

fn sanitize_bg_mode(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "checker" | "dark" | "black" | "blue" | "magenta" => norm,
        _ => "checker".to_string(),
    }
}

fn sanitize_shp_fps(fps: u16) -> u16 {
    match fps {
        1 | 5 | 10 | 15 | 30 | 60 => fps,
        _ => 15,
    }
}

fn sanitize_remap_id(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "original" | "red" | "blue" | "green" | "yellow" | "orange" | "cyan" | "purple"
        | "pink" => norm,
        _ => "original".to_string(),
    }
}

fn sanitize_shadow_mode(raw: &str) -> String {
    match raw.trim() {
        "normal" | "shadowOnly" | "composite" => raw.trim().to_string(),
        other => match other.to_ascii_lowercase().as_str() {
            "shadowonly" => "shadowOnly".to_string(),
            "composite" => "composite".to_string(),
            _ => "normal".to_string(),
        },
    }
}

fn sanitize_theatre(raw: &str) -> String {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "tem" | "sno" | "urb" | "ubn" | "lun" | "des" => norm,
        _ => "tem".to_string(),
    }
}

fn sanitize_img_zoom_mode(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("manual") {
        "manual".to_string()
    } else {
        "fit".to_string()
    }
}

fn sanitize_img_zoom(val: f64) -> f64 {
    if val.is_finite() {
        val.clamp(0.125, 16.0)
    } else {
        1.0
    }
}

fn sanitize_img_apply_mode(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        return None;
    }
    match trimmed {
        "exact3dNeighborhood" | "perceptualRedmean" | "redmeanDither" | "indexSwap" => {
            Some(trimmed.to_string())
        }
        other => match other.to_ascii_lowercase().as_str() {
            "exact3dneighborhood" => Some("exact3dNeighborhood".to_string()),
            "perceptualredmean" => Some("perceptualRedmean".to_string()),
            "redmeandither" => Some("redmeanDither".to_string()),
            "indexswap" => Some("indexSwap".to_string()),
            _ => None,
        },
    }
}

fn parse_opt_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Some(true),
        "false" | "0" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn format_clean_zoom(val: f64) -> String {
    let clamped = sanitize_img_zoom(val);
    let s = format!("{:.4}", clamped);
    let trimmed = s.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() {
        "1".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPrefs {
    #[serde(default = "default_true")]
    pub show_type_disk: bool,
    #[serde(default = "default_true")]
    pub show_type_mix: bool,
    #[serde(default = "default_true")]
    pub show_type_map_pack: bool,
    #[serde(default = "default_true")]
    pub show_type_bag: bool,
    #[serde(default = "default_true")]
    pub show_id_hex: bool,
    #[serde(default)]
    pub show_offset: bool,
    #[serde(default)]
    pub show_checkboxes: bool,
    #[serde(default = "default_true")]
    pub show_inspector: bool,
    #[serde(default)]
    pub inspector_width: Option<u32>,
    #[serde(default = "default_size_format")]
    pub size_format: String,
    #[serde(default = "default_true")]
    pub show_splash: bool,
    #[serde(default = "default_true")]
    pub confirm_disk_move: bool,
    #[serde(default = "default_true")]
    pub check_updates_on_startup: bool,
    #[serde(default)]
    pub skipped_update_version: String,
    #[serde(default)]
    pub last_update_check_ts: u64,
    #[serde(default = "default_single_instance_mode")]
    pub single_instance_mode: String,
    #[serde(default = "default_session_restore_mode")]
    pub session_restore_mode: String,
    #[serde(default = "default_new_tab_mode")]
    pub new_tab_mode: String,
    #[serde(default)]
    pub new_tab_custom_dir: String,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default = "default_audio_volume")]
    pub audio_volume: u8,
    #[serde(default)]
    pub audio_muted: bool,
    #[serde(default)]
    pub audio_loop: bool,
    #[serde(default)]
    pub audio_autoplay: bool,
    #[serde(default = "default_true")]
    pub video_subtitles: bool,
    #[serde(default = "default_true")]
    pub shp_auto_palette: bool,
    #[serde(default = "default_zoom_fit")]
    pub shp_zoom: String,
    #[serde(default = "default_bg_mode")]
    pub shp_bg_mode: String,
    #[serde(default)]
    pub shp_transparent_zero: bool,
    #[serde(default)]
    pub shp_show_bbox: bool,
    #[serde(default = "default_true")]
    pub shp_thumbs_expanded: bool,
    #[serde(default)]
    pub shp_pal_grid_expanded: bool,
    #[serde(default = "default_shp_fps")]
    pub shp_fps: u16,
    #[serde(default = "default_true")]
    pub shp_loop: bool,
    #[serde(default = "default_remap_id")]
    pub shp_remap_id: String,
    #[serde(default = "default_shadow_mode")]
    pub shp_shadow_mode: String,
    #[serde(default = "default_theatre")]
    pub shp_last_theatre: String,
    #[serde(default = "default_zoom_fit")]
    pub shp_ed_zoom: String,
    #[serde(default = "default_bg_mode")]
    pub shp_ed_bg_mode: String,
    #[serde(default)]
    pub shp_ed_transparent_zero: bool,
    #[serde(default)]
    pub shp_ed_show_grid: bool,
    #[serde(default)]
    pub shp_ed_show_crosshair: bool,
    #[serde(default = "default_true")]
    pub shp_ed_show_bbox: bool,
    #[serde(default = "default_remap_id")]
    pub shp_ed_remap_id: String,
    #[serde(default = "default_shadow_mode")]
    pub shp_ed_shadow_mode: String,
    #[serde(default = "default_shp_fps")]
    pub shp_ed_fps: u16,
    #[serde(default = "default_true")]
    pub shp_ed_loop: bool,
    #[serde(default = "default_zoom_fit")]
    pub img_zoom_mode: String,
    #[serde(default = "default_img_zoom")]
    pub img_zoom: f64,
    #[serde(default)]
    pub img_alpha_only: bool,
    #[serde(default)]
    pub img_transparent_zero: Option<bool>,
    #[serde(default)]
    pub img_protect_remap: bool,
    #[serde(default)]
    pub img_apply_mode: Option<String>,
    #[serde(default = "default_true")]
    pub text_word_wrap: bool,
    #[serde(default = "default_text_syntax_mode")]
    pub text_syntax_mode: String,
    #[serde(default)]
    pub text_read_only: bool,
    #[serde(default = "default_true")]
    pub hex_read_only: bool,
    #[serde(default = "default_vxl_bg_mode")]
    pub vxl_bg_mode: String,
    #[serde(default = "default_remap_id")]
    pub vxl_remap_id: String,
    #[serde(default = "default_vxl_view_mode")]
    pub vxl_view_mode: String,
    #[serde(default = "default_vxl_normal_source")]
    pub vxl_normal_source: String,
    #[serde(default = "default_true")]
    pub vxl_use_vpl: bool,
    #[serde(default = "default_true")]
    pub vxl_auto_parts: bool,
    #[serde(default = "default_true")]
    pub vxl_show_shadow: bool,
    #[serde(default)]
    pub vxl_show_axes: bool,
    #[serde(default)]
    pub vxl_show_bbox: bool,
    #[serde(default = "default_vxl_iso_grid")]
    pub vxl_iso_grid: String,
    #[serde(default = "default_vxl_light_frame")]
    pub vxl_light_frame: String,
    #[serde(default = "default_vxl_light_az")]
    pub vxl_light_az: i16,
    #[serde(default = "default_vxl_light_el")]
    pub vxl_light_el: i16,
    #[serde(default = "default_vxl_ambient")]
    pub vxl_ambient: u8,
    #[serde(default = "default_vxl_diffuse")]
    pub vxl_diffuse: u8,
    #[serde(default = "default_vxl_specular")]
    pub vxl_specular: u8,
    #[serde(default = "default_vxl_ao_mode")]
    pub vxl_ao_mode: String,
    #[serde(default = "default_vxl_ao_strength")]
    pub vxl_ao_strength: u8,
    #[serde(default = "default_shp_fps")]
    pub vxl_fps: u16,
    #[serde(default = "default_true")]
    pub vxl_loop: bool,
    #[serde(default = "default_true")]
    pub vxl_interpolate_hva: bool,
    #[serde(default = "default_csf_page_size")]
    pub csf_page_size: u16,
    #[serde(default = "default_csf_sort_mode")]
    pub csf_sort_mode: String,
    #[serde(default = "default_csf_search_scope")]
    pub csf_search_scope: String,
    #[serde(default)]
    pub csf_case_sensitive: bool,
    #[serde(default)]
    pub csf_regex: bool,
    #[serde(default = "default_tmp_view_mode")]
    pub tmp_view_mode: String,
    #[serde(default = "default_zoom_fit")]
    pub tmp_zoom: String,
    #[serde(default = "default_bg_mode")]
    pub tmp_bg_mode: String,
    #[serde(default = "default_true")]
    pub tmp_show_extra: bool,
    #[serde(default)]
    pub tmp_show_grid: bool,
    #[serde(default)]
    pub tmp_show_empty: bool,
    #[serde(default = "default_tmp_grid_style")]
    pub tmp_grid_style: String,
    #[serde(default)]
    pub tmp_flat_cells: bool,
    #[serde(default = "default_true")]
    pub tmp_bond_selection: bool,
    #[serde(default = "default_map_default_tab")]
    pub map_default_tab: String,
    #[serde(default = "default_map_preview_mode")]
    pub map_preview_mode: String,
    #[serde(default = "default_map_crop_mode")]
    pub map_crop_mode: String,
    #[serde(default = "default_true")]
    pub map_show_markers: bool,
    #[serde(default = "default_true")]
    pub map_show_lighting: bool,
    #[serde(default = "default_true")]
    pub map_show_overlays: bool,
    #[serde(default = "default_true")]
    pub map_show_smudges: bool,
    #[serde(default = "default_true")]
    pub map_show_objects: bool,
    #[serde(default = "default_true")]
    pub map_show_shadows: bool,
    #[serde(default = "default_true")]
    pub map_show_alpha_lights: bool,
    #[serde(default = "default_map_bg_mode")]
    pub map_bg_mode: String,
    #[serde(default)]
    pub column_order: Vec<String>,
    #[serde(default)]
    pub last_dest_location: Option<Location>,
    #[serde(default)]
    pub dialog_prefs: BTreeMap<String, String>,
}

impl Default for AppPrefs {
    fn default() -> Self {
        Self {
            show_type_disk: true,
            show_type_mix: true,
            show_type_map_pack: true,
            show_type_bag: true,
            show_id_hex: true,
            show_offset: false,
            show_checkboxes: false,
            show_inspector: true,
            inspector_width: None,
            size_format: "auto".to_string(),
            show_splash: true,
            confirm_disk_move: true,
            check_updates_on_startup: true,
            skipped_update_version: String::new(),
            last_update_check_ts: 0,
            single_instance_mode: "tab".to_string(),
            session_restore_mode: "pinned".to_string(),
            new_tab_mode: "exeDir".to_string(),
            new_tab_custom_dir: String::new(),
            language: "en".to_string(),
            audio_volume: 80,
            audio_muted: false,
            audio_loop: false,
            audio_autoplay: false,
            video_subtitles: true,
            shp_auto_palette: true,
            shp_zoom: "fit".to_string(),
            shp_bg_mode: "checker".to_string(),
            shp_transparent_zero: false,
            shp_show_bbox: false,
            shp_thumbs_expanded: true,
            shp_pal_grid_expanded: false,
            shp_fps: 15,
            shp_loop: true,
            shp_remap_id: "original".to_string(),
            shp_shadow_mode: "normal".to_string(),
            shp_last_theatre: "tem".to_string(),
            shp_ed_zoom: "fit".to_string(),
            shp_ed_bg_mode: "checker".to_string(),
            shp_ed_transparent_zero: false,
            shp_ed_show_grid: false,
            shp_ed_show_crosshair: false,
            shp_ed_show_bbox: true,
            shp_ed_remap_id: "original".to_string(),
            shp_ed_shadow_mode: "normal".to_string(),
            shp_ed_fps: 15,
            shp_ed_loop: true,
            img_zoom_mode: "fit".to_string(),
            img_zoom: 1.0,
            img_alpha_only: false,
            img_transparent_zero: None,
            img_protect_remap: false,
            img_apply_mode: None,
            text_word_wrap: true,
            text_syntax_mode: "auto".to_string(),
            text_read_only: false,
            hex_read_only: true,
            vxl_bg_mode: "blue".to_string(),
            vxl_remap_id: "original".to_string(),
            vxl_view_mode: "color".to_string(),
            vxl_normal_source: "file".to_string(),
            vxl_use_vpl: true,
            vxl_auto_parts: true,
            vxl_show_shadow: true,
            vxl_show_axes: false,
            vxl_show_bbox: false,
            vxl_iso_grid: "off".to_string(),
            vxl_light_frame: "camera".to_string(),
            vxl_light_az: 311,
            vxl_light_el: 21,
            vxl_ambient: 35,
            vxl_diffuse: 75,
            vxl_specular: 25,
            vxl_ao_mode: "contact".to_string(),
            vxl_ao_strength: 40,
            vxl_fps: 15,
            vxl_loop: true,
            vxl_interpolate_hva: true,
            csf_page_size: 100,
            csf_sort_mode: "binary".to_string(),
            csf_search_scope: "all".to_string(),
            csf_case_sensitive: false,
            csf_regex: false,
            tmp_view_mode: "normal".to_string(),
            tmp_zoom: "fit".to_string(),
            tmp_bg_mode: "checker".to_string(),
            tmp_show_extra: true,
            tmp_show_grid: false,
            tmp_show_empty: false,
            tmp_grid_style: "none".to_string(),
            tmp_flat_cells: false,
            tmp_bond_selection: true,
            map_default_tab: "preview".to_string(),
            map_preview_mode: "auto".to_string(),
            map_crop_mode: "local".to_string(),
            map_show_markers: true,
            map_show_lighting: true,
            map_show_overlays: true,
            map_show_smudges: true,
            map_show_objects: true,
            map_show_shadows: true,
            map_show_alpha_lights: true,
            map_bg_mode: "black".to_string(),
            column_order: Vec::new(),
            last_dest_location: None,
            dialog_prefs: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHistoryItem {
    pub id: String,
    pub query: String,
    #[serde(default)]
    pub use_regex: bool,
    #[serde(default = "default_true")]
    pub include_nested_mix: bool,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(default)]
    pub scopes: Vec<SearchScope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopePresetItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub scopes: Vec<SearchScope>,
}

fn default_profile_game() -> String {
    "other".to_string()
}

fn default_profile_source() -> String {
    "custom".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameProfile {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default = "default_profile_game")]
    pub game: String,
    #[serde(default)]
    pub is_mod: bool,
    #[serde(default = "default_profile_source")]
    pub source: String,
    #[serde(default)]
    pub favorite: bool,
}

fn default_split_ratio() -> f64 {
    0.5
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTabSession {
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub split_enabled: bool,
    #[serde(default = "default_split_ratio")]
    pub split_ratio: f64,
    #[serde(default)]
    pub active_pane_index: usize,
    pub left_location: Location,
    #[serde(default)]
    pub right_location: Option<Location>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWindowSession {
    #[serde(default)]
    pub window: Option<WindowGeometry>,
    #[serde(default)]
    pub active_tab_index: usize,
    #[serde(default)]
    pub tabs: Vec<SavedTabSession>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    #[serde(default)]
    pub active_tab_index: usize,
    #[serde(default)]
    pub tabs: Vec<SavedTabSession>,
    #[serde(default)]
    pub extra_windows: Vec<SavedWindowSession>,
}

fn default_pip_limit_policy() -> String {
    "replaceOldest".to_string()
}

fn default_pip_video() -> i32 {
    1
}

fn default_pip_audio() -> i32 {
    1
}

fn default_pip_tasks() -> i32 {
    1
}

fn default_pip_two() -> i32 {
    2
}

fn default_pip_four() -> i32 {
    4
}

fn sanitize_pip_limit_policy(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("warn") {
        "warn".to_string()
    } else {
        "replaceOldest".to_string()
    }
}

fn sanitize_pip_limit(val: i32) -> i32 {
    if val < 0 {
        -1
    } else if val > 9999 {
        9999
    } else {
        val
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipConfig {
    #[serde(default = "default_pip_limit_policy")]
    pub limit_policy: String,
    #[serde(default = "default_true")]
    pub auto_pause_audio: bool,
    #[serde(default = "default_pip_video")]
    pub video: i32,
    #[serde(default = "default_pip_audio")]
    pub audio: i32,
    #[serde(default = "default_pip_two")]
    pub vxl: i32,
    #[serde(default = "default_pip_two")]
    pub hva_vpl: i32,
    #[serde(default = "default_pip_four")]
    pub shp: i32,
    #[serde(default = "default_pip_four")]
    pub tmp: i32,
    #[serde(default = "default_pip_two")]
    pub map: i32,
    #[serde(default = "default_pip_four")]
    pub image: i32,
    #[serde(default = "default_pip_four")]
    pub palette: i32,
    #[serde(default = "default_pip_two")]
    pub csf: i32,
    #[serde(default = "default_pip_four")]
    pub text: i32,
    #[serde(default = "default_pip_two")]
    pub hex: i32,
    #[serde(default = "default_pip_two")]
    pub archive: i32,
    #[serde(default = "default_pip_two")]
    pub font: i32,
    #[serde(default = "default_pip_tasks")]
    pub tasks: i32,
}

impl Default for PipConfig {
    fn default() -> Self {
        Self {
            limit_policy: "replaceOldest".to_string(),
            auto_pause_audio: true,
            video: 1,
            audio: 1,
            vxl: 2,
            hva_vpl: 2,
            shp: 4,
            tmp: 4,
            map: 2,
            image: 4,
            palette: 4,
            csf: 2,
            text: 4,
            hex: 2,
            archive: 2,
            font: 2,
            tasks: 1,
        }
    }
}

pub const PIP_SIZE_MIN_WIDTH: u32 = 320;
pub const PIP_SIZE_MAX_WIDTH: u32 = 7680;
pub const PIP_SIZE_MIN_HEIGHT: u32 = 240;
pub const PIP_SIZE_MAX_HEIGHT: u32 = 4320;

/// Normalizes a PiP viewer category identifier into its canonical `[PipSizes]` INI key.
pub fn normalize_pip_size_category(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let compact: String = trimmed
        .chars()
        .filter(|c| *c != '_' && *c != '-')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    match compact.as_str() {
        "video" => Some("Video"),
        "audio" => Some("Audio"),
        "vxl" => Some("Vxl"),
        "hvavpl" => Some("HvaVpl"),
        "shp" => Some("Shp"),
        "tmp" => Some("Tmp"),
        "map" => Some("Map"),
        "image" => Some("Image"),
        "palette" => Some("Palette"),
        "csf" => Some("Csf"),
        "text" => Some("Text"),
        "hex" => Some("Hex"),
        "archive" => Some("Archive"),
        "font" => Some("Font"),
        "tasks" => Some("Tasks"),
        _ => None,
    }
}

/// Clamps logical PiP window dimensions into the persisted `[PipSizes]` bounds.
pub fn clamp_pip_logical_size(width: u32, height: u32) -> [u32; 2] {
    [
        width.clamp(PIP_SIZE_MIN_WIDTH, PIP_SIZE_MAX_WIDTH),
        height.clamp(PIP_SIZE_MIN_HEIGHT, PIP_SIZE_MAX_HEIGHT),
    ]
}

fn parse_pip_size_value(raw: &str) -> Option<[u32; 2]> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split(|c| c == 'x' || c == 'X');
    let w_str = parts.next()?.trim();
    let h_str = parts.next()?.trim();
    if parts.next().is_some() || w_str.is_empty() || h_str.is_empty() {
        return None;
    }
    let w = w_str.parse::<u32>().ok()?;
    let h = h_str.parse::<u32>().ok()?;
    if w == 0 || h == 0 {
        return None;
    }
    Some(clamp_pip_logical_size(w, h))
}

fn sanitize_pip_sizes_map(raw: &BTreeMap<String, [u32; 2]>) -> BTreeMap<String, [u32; 2]> {
    let mut clean = BTreeMap::new();
    for (k, &[w, h]) in raw {
        if w == 0 || h == 0 {
            continue;
        }
        if let Some(canonical) = normalize_pip_size_category(k) {
            clean.insert(canonical.to_string(), clamp_pip_logical_size(w, h));
        }
    }
    clean
}

/// Looks up a sanitized logical `[width, height]` entry in `pip_sizes` for `category`.
pub fn lookup_pip_window_size(
    pip_sizes: &BTreeMap<String, [u32; 2]>,
    category: &str,
) -> Option<[u32; 2]> {
    let canonical = normalize_pip_size_category(category)?;
    if let Some(&[w, h]) = pip_sizes.get(canonical) {
        if w > 0 && h > 0 {
            return Some(clamp_pip_logical_size(w, h));
        }
    }
    for (k, &[w, h]) in pip_sizes {
        if w > 0 && h > 0 && normalize_pip_size_category(k) == Some(canonical) {
            return Some(clamp_pip_logical_size(w, h));
        }
    }
    None
}

/// Persisted outer top-left anchor and maximized flag for a detached PiP viewer category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipPlacement {
    pub x: i32,
    pub y: i32,
    #[serde(default)]
    pub maximized: bool,
}

fn parse_pip_position_value(raw: &str) -> Option<PipPlacement> {
    let mut parts = raw.trim().split(',');
    let x_str = parts.next()?.trim();
    let y_str = parts.next()?.trim();
    if x_str.is_empty() || y_str.is_empty() {
        return None;
    }
    let x = x_str.parse::<i32>().ok()?;
    let y = y_str.parse::<i32>().ok()?;
    let maximized = match parts.next() {
        None => false,
        Some(flag) => {
            if parts.next().is_some() {
                return None;
            }
            match flag.trim().to_ascii_lowercase().as_str() {
                "maximized" | "max" | "true" | "1" => true,
                "normal" | "false" | "0" => false,
                _ => return None,
            }
        }
    };
    Some(PipPlacement { x, y, maximized })
}

fn sanitize_pip_positions_map(
    raw: &BTreeMap<String, PipPlacement>,
) -> BTreeMap<String, PipPlacement> {
    let mut clean = BTreeMap::new();
    for (k, &placement) in raw {
        if let Some(canonical) = normalize_pip_size_category(k) {
            clean.insert(canonical.to_string(), placement);
        }
    }
    clean
}

/// Looks up a sanitized `[PipPositions]` placement entry in `pip_positions` for `category`.
pub fn lookup_pip_window_position(
    pip_positions: &BTreeMap<String, PipPlacement>,
    category: &str,
) -> Option<PipPlacement> {
    let canonical = normalize_pip_size_category(category)?;
    if let Some(&placement) = pip_positions.get(canonical) {
        return Some(placement);
    }
    for (k, &placement) in pip_positions {
        if normalize_pip_size_category(k) == Some(canonical) {
            return Some(placement);
        }
    }
    None
}

const MAX_DIALOG_PREFS: usize = 256;
const MAX_DIALOG_PREF_KEY_LEN: usize = 64;
const MAX_DIALOG_PREF_VALUE_LEN: usize = 512;
const MAX_SHORTCUTS: usize = 256;
const MAX_SHORTCUT_KEY_LEN: usize = 64;
const MAX_SHORTCUT_VALUE_LEN: usize = 64;

fn sanitize_last_dest_location(loc: Option<Location>) -> Option<Location> {
    match loc {
        Some(Location::Dir { path }) => {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(Location::Dir {
                    path: trimmed.to_string(),
                })
            }
        }
        Some(Location::Mix {
            root_path,
            nested_chain,
        }) => {
            let trimmed = root_path.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(Location::Mix {
                    root_path: trimmed.to_string(),
                    nested_chain,
                })
            }
        }
        Some(Location::Bag { .. }) | None => None,
    }
}

fn is_valid_dialog_pref_key(key: &str) -> bool {
    let len = key.len();
    if len == 0 || len > MAX_DIALOG_PREF_KEY_LEN {
        return false;
    }
    key.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn sanitize_dialog_pref_value(raw: &str) -> String {
    let clean = sanitize_ini_value(raw);
    if clean.chars().count() <= MAX_DIALOG_PREF_VALUE_LEN {
        clean
    } else {
        clean.chars().take(MAX_DIALOG_PREF_VALUE_LEN).collect()
    }
}

fn sanitize_dialog_prefs_map(raw: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut clean = BTreeMap::new();
    for (k, v) in raw {
        let tk = k.trim();
        if !is_valid_dialog_pref_key(tk) {
            continue;
        }
        clean.insert(tk.to_string(), sanitize_dialog_pref_value(v));
        if clean.len() >= MAX_DIALOG_PREFS {
            break;
        }
    }
    clean
}

fn is_valid_shortcut_key(key: &str) -> bool {
    let len = key.len();
    if len == 0 || len > MAX_SHORTCUT_KEY_LEN {
        return false;
    }
    key.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn sanitize_shortcut_value(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_SHORTCUT_VALUE_LEN)
        .collect();
    clean.trim().to_string()
}

fn sanitize_shortcuts_map(raw: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut clean = BTreeMap::new();
    for (k, v) in raw {
        let tk = k.trim();
        if !is_valid_shortcut_key(tk) {
            continue;
        }
        clean.insert(tk.to_string(), sanitize_shortcut_value(v));
        if clean.len() >= MAX_SHORTCUTS {
            break;
        }
    }
    clean
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub config_path: String,
    #[serde(default = "default_true")]
    pub is_portable: bool,
    #[serde(default)]
    pub last_dir: String,
    #[serde(default)]
    pub prefs: AppPrefs,
    #[serde(default)]
    pub shortcuts: BTreeMap<String, String>,
    #[serde(default)]
    pub pip: PipConfig,
    #[serde(default)]
    pub pip_sizes: BTreeMap<String, [u32; 2]>,
    #[serde(default)]
    pub pip_positions: BTreeMap<String, PipPlacement>,
    #[serde(default)]
    pub search_history: Vec<SearchHistoryItem>,
    #[serde(default)]
    pub recent_locations: Vec<Location>,
    #[serde(default)]
    pub scope_presets: Vec<ScopePresetItem>,
    #[serde(default)]
    pub game_profiles: Vec<GameProfile>,
    #[serde(default)]
    pub favorite_palettes: Vec<FavoritePaletteEntry>,
    #[serde(default)]
    pub window: Option<WindowGeometry>,
    #[serde(default)]
    pub session: SessionState,
    /// In-process monotonic revision for cross-window optimistic concurrency (not written to INI).
    #[serde(default)]
    pub revision: u64,
    /// True when a save merged fresher shared config from disk because the caller was behind.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stale_merged: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            config_path: String::new(),
            is_portable: true,
            last_dir: String::new(),
            prefs: AppPrefs::default(),
            shortcuts: BTreeMap::new(),
            pip: PipConfig::default(),
            pip_sizes: BTreeMap::new(),
            pip_positions: BTreeMap::new(),
            search_history: Vec::new(),
            recent_locations: Vec::new(),
            scope_presets: Vec::new(),
            game_profiles: Vec::new(),
            favorite_palettes: Vec::new(),
            window: None,
            session: SessionState::default(),
            revision: 0,
            stale_merged: false,
        }
    }
}

fn dir_is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".ame-write-test.{}", std::process::id()));
    match OpenOptions::new().create(true).write(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn file_is_writable(path: &Path) -> bool {
    if OpenOptions::new().append(true).open(path).is_ok() {
        return true;
    }
    if let Ok(meta) = fs::metadata(path) {
        if meta.permissions().readonly() {
            return false;
        }
    }
    // Retry briefly in case a transient antivirus or indexer handle momentarily locks the INI file.
    for _ in 0..2u8 {
        std::thread::sleep(std::time::Duration::from_millis(15));
        if OpenOptions::new().append(true).open(path).is_ok() {
            return true;
        }
    }
    false
}

fn fallback_config_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.trim().is_empty() {
                return PathBuf::from(appdata)
                    .join("FS-21")
                    .join("Advanced-MIX-Editor")
                    .join(INI_FILE_NAME);
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Roaming")
                    .join("FS-21")
                    .join("Advanced-MIX-Editor")
                    .join(INI_FILE_NAME);
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg)
                    .join("FS-21")
                    .join("Advanced-MIX-Editor")
                    .join(INI_FILE_NAME);
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return PathBuf::from(home)
                    .join(".config")
                    .join("FS-21")
                    .join("Advanced-MIX-Editor")
                    .join(INI_FILE_NAME);
            }
        }
    }

    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(INI_FILE_NAME)
}

static RESOLVED_CONFIG_LOCATION: OnceLock<(PathBuf, bool)> = OnceLock::new();

/// Resolves the authoritative INI path and whether portable mode is active.
/// Portable default: `<exe_dir>/Advanced-MIX-Editor.ini` whenever writable.
/// Fallback: `%APPDATA%\FS-21\Advanced-MIX-Editor\Advanced-MIX-Editor.ini` (or XDG on Linux).
/// Cached once per process so repeated reads/saves never re-probe the filesystem.
pub fn resolve_config_location() -> (PathBuf, bool) {
    RESOLVED_CONFIG_LOCATION
        .get_or_init(|| {
            if let Ok(exe_path) = std::env::current_exe() {
                let clean_exe = strip_verbatim_prefix(&exe_path);
                if let Some(exe_dir) = clean_exe.parent() {
                    let portable_ini = exe_dir.join(INI_FILE_NAME);
                    if portable_ini.exists() {
                        if file_is_writable(&portable_ini) {
                            return (portable_ini, true);
                        }
                    } else if dir_is_writable(exe_dir) {
                        return (portable_ini, true);
                    }
                }
            }

            let fb = strip_verbatim_prefix(&fallback_config_path());
            (fb, false)
        })
        .clone()
}

fn sanitize_ini_value(s: &str) -> String {
    s.replace('\r', " ").replace('\n', " ")
}

fn parse_bool(val: &str, default_val: bool) -> bool {
    match val.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => true,
        "false" | "0" | "no" | "off" => false,
        _ => default_val,
    }
}

fn write_session_location(out: &mut String, prefix: &str, loc: &Location) {
    match loc {
        Location::Bag {
            parent,
            bag_name,
            idx_name,
        } => match parent.as_ref() {
            Location::Dir { path } => {
                out.push_str(&format!("{}Kind=bag\n", prefix));
                out.push_str(&format!("{}BagName={}\n", prefix, sanitize_ini_value(bag_name)));
                out.push_str(&format!("{}IdxName={}\n", prefix, sanitize_ini_value(idx_name)));
                out.push_str(&format!("{}BagParentKind=dir\n", prefix));
                out.push_str(&format!(
                    "{}BagParentPath={}\n",
                    prefix,
                    sanitize_ini_value(path)
                ));
            }
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                out.push_str(&format!("{}Kind=bag\n", prefix));
                out.push_str(&format!("{}BagName={}\n", prefix, sanitize_ini_value(bag_name)));
                out.push_str(&format!("{}IdxName={}\n", prefix, sanitize_ini_value(idx_name)));
                out.push_str(&format!("{}BagParentKind=mix\n", prefix));
                out.push_str(&format!(
                    "{}BagParentPath={}\n",
                    prefix,
                    sanitize_ini_value(root_path)
                ));
                let chain_json =
                    serde_json::to_string(nested_chain).unwrap_or_else(|_| "[]".to_string());
                out.push_str(&format!(
                    "{}BagParentChain={}\n",
                    prefix,
                    sanitize_ini_value(&chain_json)
                ));
            }
            Location::Bag { .. } => {
                let json = serde_json::to_string(loc).unwrap_or_default();
                out.push_str(&format!("{}Location={}\n", prefix, sanitize_ini_value(&json)));
            }
        },
        Location::Dir { .. } | Location::Mix { .. } => {
            let json = serde_json::to_string(loc).unwrap_or_default();
            out.push_str(&format!("{}Location={}\n", prefix, sanitize_ini_value(&json)));
        }
    }
}

#[derive(Default)]
struct SessionLocationBuilder {
    location_json: Option<String>,
    kind: Option<String>,
    bag_name: Option<String>,
    idx_name: Option<String>,
    bag_parent_kind: Option<String>,
    bag_parent_path: Option<String>,
    bag_parent_chain: Option<String>,
}

impl SessionLocationBuilder {
    fn build(self) -> Option<Location> {
        if let Some(ref kind) = self.kind {
            if kind.eq_ignore_ascii_case("bag") {
                let bag_name = self.bag_name.filter(|s| !s.trim().is_empty())?;
                let idx_name = self.idx_name.filter(|s| !s.trim().is_empty())?;
                let parent_kind = self.bag_parent_kind.unwrap_or_default().to_ascii_lowercase();
                let parent_path = self.bag_parent_path.filter(|s| !s.trim().is_empty())?;
                let parent = match parent_kind.as_str() {
                    "dir" => Location::Dir { path: parent_path },
                    "mix" => {
                        let nested_chain = self
                            .bag_parent_chain
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .and_then(|s| serde_json::from_str::<Vec<NestedMixStep>>(s).ok())
                            .unwrap_or_default();
                        Location::Mix {
                            root_path: parent_path,
                            nested_chain,
                        }
                    }
                    _ => return None,
                };
                return Some(Location::Bag {
                    parent: Box::new(parent),
                    bag_name,
                    idx_name,
                });
            }
        }
        self.location_json
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_str::<Location>(s).ok())
    }
}

pub fn serialize_ini(config: &AppConfig) -> String {
    let mut out = String::with_capacity(2048);
    out.push_str("; Advanced MIX Editor Configuration (FS-21)\n");
    out.push_str("; UTF-8 INI format — safe to edit manually while closed.\n\n");

    out.push_str("[General]\n");
    out.push_str(&format!("LastDir={}\n", sanitize_ini_value(&config.last_dir)));
    if let Some(clean_dest) = sanitize_last_dest_location(config.prefs.last_dest_location.clone()) {
        if let Ok(dest_json) = serde_json::to_string(&clean_dest) {
            out.push_str(&format!(
                "LastDestLocation={}\n",
                sanitize_ini_value(&dest_json)
            ));
        }
    }
    out.push_str(&format!("ShowTypeDisk={}\n", config.prefs.show_type_disk));
    out.push_str(&format!("ShowTypeMix={}\n", config.prefs.show_type_mix));
    out.push_str(&format!(
        "ShowTypeMapPack={}\n",
        config.prefs.show_type_map_pack
    ));
    out.push_str(&format!("ShowTypeBag={}\n", config.prefs.show_type_bag));
    out.push_str(&format!("ShowIdHex={}\n", config.prefs.show_id_hex));
    out.push_str(&format!("ShowOffset={}\n", config.prefs.show_offset));
    out.push_str(&format!(
        "ShowCheckboxes={}\n",
        config.prefs.show_checkboxes
    ));
    out.push_str(&format!("ShowInspector={}\n", config.prefs.show_inspector));
    if let Some(w) = config.prefs.inspector_width {
        out.push_str(&format!("InspectorWidth={}\n", w.clamp(260, 1400)));
    }
    out.push_str(&format!(
        "SizeFormat={}\n",
        sanitize_ini_value(&config.prefs.size_format)
    ));
    out.push_str(&format!("ShowSplash={}\n", config.prefs.show_splash));
    out.push_str(&format!(
        "ConfirmDiskMove={}\n",
        config.prefs.confirm_disk_move
    ));
    out.push_str(&format!(
        "CheckUpdatesOnStartup={}\n",
        config.prefs.check_updates_on_startup
    ));
    let skipped_update_ver = sanitize_ini_value(config.prefs.skipped_update_version.trim());
    if !skipped_update_ver.is_empty() {
        let clamped: String = skipped_update_ver.chars().take(64).collect();
        out.push_str(&format!("SkippedUpdateVersion={}\n", clamped));
    }
    if config.prefs.last_update_check_ts > 0 {
        out.push_str(&format!(
            "LastUpdateCheckTs={}\n",
            config.prefs.last_update_check_ts
        ));
    }
    out.push_str(&format!(
        "SingleInstanceMode={}\n",
        sanitize_single_instance_mode(&config.prefs.single_instance_mode)
    ));
    out.push_str(&format!(
        "SessionRestoreMode={}\n",
        sanitize_session_restore_mode(&config.prefs.session_restore_mode)
    ));
    out.push_str(&format!(
        "NewTabMode={}\n",
        sanitize_new_tab_mode(&config.prefs.new_tab_mode)
    ));
    let custom_start_dir = sanitize_ini_value(config.prefs.new_tab_custom_dir.trim());
    if !custom_start_dir.is_empty() {
        out.push_str(&format!("NewTabCustomDir={}\n", custom_start_dir));
    }
    let lang = config.prefs.language.trim();
    let lang_out = if lang.is_empty() { "en" } else { lang };
    out.push_str(&format!("Language={}\n", sanitize_ini_value(lang_out)));
    out.push_str(&format!("AudioVolume={}\n", config.prefs.audio_volume.min(100)));
    out.push_str(&format!("AudioMuted={}\n", config.prefs.audio_muted));
    out.push_str(&format!("AudioLoop={}\n", config.prefs.audio_loop));
    out.push_str(&format!("AudioAutoplay={}\n", config.prefs.audio_autoplay));
    out.push_str(&format!("VideoSubtitles={}\n", config.prefs.video_subtitles));
    out.push_str(&format!("ShpAutoPalette={}\n", config.prefs.shp_auto_palette));
    let clean_cols = sanitize_column_order(&config.prefs.column_order);
    if !clean_cols.is_empty() {
        out.push_str(&format!("ColumnOrder={}\n", clean_cols.join(",")));
    }

    out.push_str("\n[Viewers]\n");
    out.push_str(&format!("ShpZoom={}\n", sanitize_shp_zoom(&config.prefs.shp_zoom)));
    out.push_str(&format!(
        "ShpBgMode={}\n",
        sanitize_bg_mode(&config.prefs.shp_bg_mode)
    ));
    out.push_str(&format!(
        "ShpTransparentZero={}\n",
        config.prefs.shp_transparent_zero
    ));
    out.push_str(&format!("ShpShowBbox={}\n", config.prefs.shp_show_bbox));
    out.push_str(&format!(
        "ShpThumbsExpanded={}\n",
        config.prefs.shp_thumbs_expanded
    ));
    out.push_str(&format!(
        "ShpPalGridExpanded={}\n",
        config.prefs.shp_pal_grid_expanded
    ));
    out.push_str(&format!("ShpFps={}\n", sanitize_shp_fps(config.prefs.shp_fps)));
    out.push_str(&format!("ShpLoop={}\n", config.prefs.shp_loop));
    out.push_str(&format!(
        "ShpRemapId={}\n",
        sanitize_remap_id(&config.prefs.shp_remap_id)
    ));
    out.push_str(&format!(
        "ShpShadowMode={}\n",
        sanitize_shadow_mode(&config.prefs.shp_shadow_mode)
    ));
    out.push_str(&format!(
        "ShpLastTheatre={}\n",
        sanitize_theatre(&config.prefs.shp_last_theatre)
    ));
    out.push_str(&format!(
        "ShpEdZoom={}\n",
        sanitize_shp_zoom(&config.prefs.shp_ed_zoom)
    ));
    out.push_str(&format!(
        "ShpEdBgMode={}\n",
        sanitize_bg_mode(&config.prefs.shp_ed_bg_mode)
    ));
    out.push_str(&format!(
        "ShpEdTransparentZero={}\n",
        config.prefs.shp_ed_transparent_zero
    ));
    out.push_str(&format!(
        "ShpEdShowGrid={}\n",
        config.prefs.shp_ed_show_grid
    ));
    out.push_str(&format!(
        "ShpEdShowCrosshair={}\n",
        config.prefs.shp_ed_show_crosshair
    ));
    out.push_str(&format!(
        "ShpEdShowBbox={}\n",
        config.prefs.shp_ed_show_bbox
    ));
    out.push_str(&format!(
        "ShpEdRemapId={}\n",
        sanitize_remap_id(&config.prefs.shp_ed_remap_id)
    ));
    out.push_str(&format!(
        "ShpEdShadowMode={}\n",
        sanitize_shadow_mode(&config.prefs.shp_ed_shadow_mode)
    ));
    out.push_str(&format!(
        "ShpEdFps={}\n",
        sanitize_shp_fps(config.prefs.shp_ed_fps)
    ));
    out.push_str(&format!("ShpEdLoop={}\n", config.prefs.shp_ed_loop));
    out.push_str(&format!(
        "ImgZoomMode={}\n",
        sanitize_img_zoom_mode(&config.prefs.img_zoom_mode)
    ));
    out.push_str(&format!(
        "ImgZoom={}\n",
        format_clean_zoom(config.prefs.img_zoom)
    ));
    out.push_str(&format!("ImgAlphaOnly={}\n", config.prefs.img_alpha_only));
    let img_idx0_str = match config.prefs.img_transparent_zero {
        Some(true) => "true",
        Some(false) => "false",
        None => "auto",
    };
    out.push_str(&format!("ImgTransparentZero={}\n", img_idx0_str));
    out.push_str(&format!(
        "ImgProtectRemap={}\n",
        config.prefs.img_protect_remap
    ));
    let img_mode_out = config
        .prefs
        .img_apply_mode
        .as_deref()
        .and_then(sanitize_img_apply_mode);
    out.push_str(&format!(
        "ImgApplyMode={}\n",
        img_mode_out.as_deref().unwrap_or("auto")
    ));
    out.push_str(&format!("TextWordWrap={}\n", config.prefs.text_word_wrap));
    out.push_str(&format!(
        "TextSyntaxMode={}\n",
        sanitize_text_syntax_mode(&config.prefs.text_syntax_mode)
    ));
    out.push_str(&format!("TextReadOnly={}\n", config.prefs.text_read_only));
    out.push_str(&format!("HexReadOnly={}\n", config.prefs.hex_read_only));
    out.push_str(&format!(
        "VxlBgMode={}\n",
        sanitize_vxl_bg_mode(&config.prefs.vxl_bg_mode)
    ));
    out.push_str(&format!(
        "VxlRemapId={}\n",
        sanitize_remap_id(&config.prefs.vxl_remap_id)
    ));
    out.push_str(&format!(
        "VxlViewMode={}\n",
        sanitize_vxl_view_mode(&config.prefs.vxl_view_mode)
    ));
    out.push_str(&format!(
        "VxlNormalSource={}\n",
        sanitize_vxl_normal_source(&config.prefs.vxl_normal_source)
    ));
    out.push_str(&format!("VxlUseVpl={}\n", config.prefs.vxl_use_vpl));
    out.push_str(&format!("VxlAutoParts={}\n", config.prefs.vxl_auto_parts));
    out.push_str(&format!("VxlShowShadow={}\n", config.prefs.vxl_show_shadow));
    out.push_str(&format!("VxlShowAxes={}\n", config.prefs.vxl_show_axes));
    out.push_str(&format!("VxlShowBbox={}\n", config.prefs.vxl_show_bbox));
    out.push_str(&format!(
        "VxlIsoGrid={}\n",
        sanitize_vxl_iso_grid(&config.prefs.vxl_iso_grid)
    ));
    out.push_str(&format!(
        "VxlLightFrame={}\n",
        sanitize_vxl_light_frame(&config.prefs.vxl_light_frame)
    ));
    out.push_str(&format!(
        "VxlLightAz={}\n",
        sanitize_vxl_light_az(config.prefs.vxl_light_az)
    ));
    out.push_str(&format!(
        "VxlLightEl={}\n",
        sanitize_vxl_light_el(config.prefs.vxl_light_el)
    ));
    out.push_str(&format!("VxlAmbient={}\n", config.prefs.vxl_ambient.min(100)));
    out.push_str(&format!("VxlDiffuse={}\n", config.prefs.vxl_diffuse.min(100)));
    out.push_str(&format!("VxlSpecular={}\n", config.prefs.vxl_specular.min(100)));
    out.push_str(&format!(
        "VxlAoMode={}\n",
        sanitize_vxl_ao_mode(&config.prefs.vxl_ao_mode)
    ));
    out.push_str(&format!(
        "VxlAoStrength={}\n",
        config.prefs.vxl_ao_strength.min(100)
    ));
    out.push_str(&format!("VxlFps={}\n", sanitize_vxl_fps(config.prefs.vxl_fps)));
    out.push_str(&format!("VxlLoop={}\n", config.prefs.vxl_loop));
    out.push_str(&format!(
        "VxlInterpolateHva={}\n",
        config.prefs.vxl_interpolate_hva
    ));
    out.push_str(&format!(
        "CsfPageSize={}\n",
        sanitize_csf_page_size(config.prefs.csf_page_size)
    ));
    out.push_str(&format!(
        "CsfSortMode={}\n",
        sanitize_csf_sort_mode(&config.prefs.csf_sort_mode)
    ));
    out.push_str(&format!(
        "CsfSearchScope={}\n",
        sanitize_csf_search_scope(&config.prefs.csf_search_scope)
    ));
    out.push_str(&format!(
        "CsfCaseSensitive={}\n",
        config.prefs.csf_case_sensitive
    ));
    out.push_str(&format!("CsfRegex={}\n", config.prefs.csf_regex));
    out.push_str(&format!(
        "TmpViewMode={}\n",
        sanitize_tmp_view_mode(&config.prefs.tmp_view_mode)
    ));
    out.push_str(&format!(
        "TmpZoom={}\n",
        sanitize_tmp_zoom(&config.prefs.tmp_zoom)
    ));
    out.push_str(&format!(
        "TmpBgMode={}\n",
        sanitize_bg_mode(&config.prefs.tmp_bg_mode)
    ));
    out.push_str(&format!("TmpShowExtra={}\n", config.prefs.tmp_show_extra));
    out.push_str(&format!("TmpShowGrid={}\n", config.prefs.tmp_show_grid));
    out.push_str(&format!("TmpShowEmpty={}\n", config.prefs.tmp_show_empty));
    out.push_str(&format!(
        "TmpGridStyle={}\n",
        sanitize_tmp_grid_style(&config.prefs.tmp_grid_style)
    ));
    out.push_str(&format!("TmpFlatCells={}\n", config.prefs.tmp_flat_cells));
    out.push_str(&format!(
        "TmpBondSelection={}\n",
        config.prefs.tmp_bond_selection
    ));
    out.push_str(&format!(
        "MapDefaultTab={}\n",
        sanitize_map_default_tab(&config.prefs.map_default_tab)
    ));
    out.push_str(&format!(
        "MapPreviewMode={}\n",
        sanitize_map_preview_mode(&config.prefs.map_preview_mode)
    ));
    out.push_str(&format!(
        "MapCropMode={}\n",
        sanitize_map_crop_mode(&config.prefs.map_crop_mode)
    ));
    out.push_str(&format!("MapShowMarkers={}\n", config.prefs.map_show_markers));
    out.push_str(&format!(
        "MapShowLighting={}\n",
        config.prefs.map_show_lighting
    ));
    out.push_str(&format!(
        "MapShowOverlays={}\n",
        config.prefs.map_show_overlays
    ));
    out.push_str(&format!("MapShowSmudges={}\n", config.prefs.map_show_smudges));
    out.push_str(&format!("MapShowObjects={}\n", config.prefs.map_show_objects));
    out.push_str(&format!("MapShowShadows={}\n", config.prefs.map_show_shadows));
    out.push_str(&format!(
        "MapShowAlphaLights={}\n",
        config.prefs.map_show_alpha_lights
    ));
    out.push_str(&format!(
        "MapBgMode={}\n",
        sanitize_map_bg_mode(&config.prefs.map_bg_mode)
    ));

    out.push_str("\n[Pip]\n");
    out.push_str(&format!(
        "LimitPolicy={}\n",
        sanitize_pip_limit_policy(&config.pip.limit_policy)
    ));
    out.push_str(&format!("AutoPauseAudio={}\n", config.pip.auto_pause_audio));
    out.push_str(&format!("Video={}\n", sanitize_pip_limit(config.pip.video)));
    out.push_str(&format!("Audio={}\n", sanitize_pip_limit(config.pip.audio)));
    out.push_str(&format!("Vxl={}\n", sanitize_pip_limit(config.pip.vxl)));
    out.push_str(&format!("HvaVpl={}\n", sanitize_pip_limit(config.pip.hva_vpl)));
    out.push_str(&format!("Shp={}\n", sanitize_pip_limit(config.pip.shp)));
    out.push_str(&format!("Tmp={}\n", sanitize_pip_limit(config.pip.tmp)));
    out.push_str(&format!("Map={}\n", sanitize_pip_limit(config.pip.map)));
    out.push_str(&format!("Image={}\n", sanitize_pip_limit(config.pip.image)));
    out.push_str(&format!("Palette={}\n", sanitize_pip_limit(config.pip.palette)));
    out.push_str(&format!("Csf={}\n", sanitize_pip_limit(config.pip.csf)));
    out.push_str(&format!("Text={}\n", sanitize_pip_limit(config.pip.text)));
    out.push_str(&format!("Hex={}\n", sanitize_pip_limit(config.pip.hex)));
    out.push_str(&format!("Archive={}\n", sanitize_pip_limit(config.pip.archive)));
    out.push_str(&format!("Font={}\n", sanitize_pip_limit(config.pip.font)));
    out.push_str(&format!("Tasks={}\n", sanitize_pip_limit(config.pip.tasks)));

    let clean_pip_sizes = sanitize_pip_sizes_map(&config.pip_sizes);
    if !clean_pip_sizes.is_empty() {
        out.push_str("\n[PipSizes]\n");
        for (cat, [w, h]) in &clean_pip_sizes {
            out.push_str(&format!("{}={}x{}\n", cat, w, h));
        }
    }

    let clean_pip_positions = sanitize_pip_positions_map(&config.pip_positions);
    if !clean_pip_positions.is_empty() {
        out.push_str("\n[PipPositions]\n");
        for (cat, pos) in &clean_pip_positions {
            if pos.maximized {
                out.push_str(&format!("{}={},{},maximized\n", cat, pos.x, pos.y));
            } else {
                out.push_str(&format!("{}={},{}\n", cat, pos.x, pos.y));
            }
        }
    }

    let clean_dialog_prefs = sanitize_dialog_prefs_map(&config.prefs.dialog_prefs);
    if !clean_dialog_prefs.is_empty() {
        out.push_str("\n[DialogPrefs]\n");
        for (k, v) in &clean_dialog_prefs {
            out.push_str(&format!("{}={}\n", k, v));
        }
    }

    let clean_shortcuts = sanitize_shortcuts_map(&config.shortcuts);
    if !clean_shortcuts.is_empty() {
        out.push_str("\n[Shortcuts]\n");
        for (k, v) in &clean_shortcuts {
            out.push_str(&format!("{}={}\n", k, v));
        }
    }

    let clean_recents: Vec<Location> = config
        .recent_locations
        .iter()
        .filter_map(|loc| sanitize_last_dest_location(Some(loc.clone())))
        .take(15)
        .collect();
    if !clean_recents.is_empty() {
        out.push_str("\n[Recents]\n");
        for (idx, loc) in clean_recents.iter().enumerate() {
            if let Ok(loc_json) = serde_json::to_string(loc) {
                out.push_str(&format!("Item{}={}\n", idx, sanitize_ini_value(&loc_json)));
            }
        }
    }

    for (idx, item) in config.search_history.iter().enumerate() {
        out.push_str(&format!("\n[SearchHistory.{}]\n", idx));
        out.push_str(&format!("Id={}\n", sanitize_ini_value(&item.id)));
        out.push_str(&format!("Query={}\n", sanitize_ini_value(&item.query)));
        out.push_str(&format!("UseRegex={}\n", item.use_regex));
        out.push_str(&format!("IncludeNestedMix={}\n", item.include_nested_mix));
        out.push_str(&format!("Favorite={}\n", item.favorite));
        out.push_str(&format!("Timestamp={}\n", item.timestamp));
        let scopes_json = serde_json::to_string(&item.scopes).unwrap_or_else(|_| "[]".to_string());
        out.push_str(&format!("Scopes={}\n", sanitize_ini_value(&scopes_json)));
    }

    for (idx, preset) in config.scope_presets.iter().enumerate() {
        out.push_str(&format!("\n[SearchPresets.{}]\n", idx));
        out.push_str(&format!("Id={}\n", sanitize_ini_value(&preset.id)));
        out.push_str(&format!("Name={}\n", sanitize_ini_value(&preset.name)));
        let scopes_json = serde_json::to_string(&preset.scopes).unwrap_or_else(|_| "[]".to_string());
        out.push_str(&format!("Scopes={}\n", sanitize_ini_value(&scopes_json)));
    }

    for (idx, profile) in config.game_profiles.iter().enumerate() {
        out.push_str(&format!("\n[GameProfiles.{}]\n", idx));
        out.push_str(&format!("Id={}\n", sanitize_ini_value(&profile.id)));
        out.push_str(&format!("Name={}\n", sanitize_ini_value(&profile.name)));
        out.push_str(&format!("Path={}\n", sanitize_ini_value(&profile.path)));
        out.push_str(&format!("Game={}\n", sanitize_ini_value(&profile.game)));
        out.push_str(&format!("IsMod={}\n", profile.is_mod));
        out.push_str(&format!("Source={}\n", sanitize_ini_value(&profile.source)));
        out.push_str(&format!("Favorite={}\n", profile.favorite));
    }

    for (idx, fav) in config.favorite_palettes.iter().enumerate() {
        out.push_str(&format!("\n[FavoritePalettes.{}]\n", idx));
        out.push_str(&format!("Id={}\n", sanitize_ini_value(&fav.id)));
        out.push_str(&format!("Alias={}\n", sanitize_ini_value(&fav.alias)));
        let target_json = serde_json::to_string(&fav.target).unwrap_or_default();
        out.push_str(&format!("Target={}\n", sanitize_ini_value(&target_json)));
        out.push_str(&format!(
            "ProfileId={}\n",
            sanitize_ini_value(fav.profile_id.as_deref().unwrap_or(""))
        ));
        out.push_str(&format!(
            "GameTag={}\n",
            sanitize_ini_value(fav.game_tag.as_deref().unwrap_or(""))
        ));
    }

    if let Some(ref win) = config.window {
        out.push_str("\n[Window]\n");
        out.push_str(&format!("X={}\n", win.x));
        out.push_str(&format!("Y={}\n", win.y));
        out.push_str(&format!("Width={}\n", win.width));
        out.push_str(&format!("Height={}\n", win.height));
        out.push_str(&format!("Maximized={}\n", win.maximized));
    }

    let write_session_tab = |out: &mut String, header: &str, tab: &SavedTabSession| {
        out.push_str(&format!("\n[{}]\n", header));
        out.push_str(&format!("Pinned={}\n", tab.pinned));
        out.push_str(&format!("SplitEnabled={}\n", tab.split_enabled));
        let ratio = if tab.split_ratio.is_finite() {
            tab.split_ratio.clamp(0.15, 0.85)
        } else {
            0.5
        };
        out.push_str(&format!("SplitRatio={:.4}\n", ratio));
        out.push_str(&format!("ActivePaneIndex={}\n", tab.active_pane_index.min(1)));
        write_session_location(out, "Left", &tab.left_location);
        if let Some(ref right_loc) = tab.right_location {
            write_session_location(out, "Right", right_loc);
        } else {
            out.push_str("RightLocation=\n");
        }
    };

    let non_empty_extra_windows: Vec<&SavedWindowSession> = config
        .session
        .extra_windows
        .iter()
        .filter(|w| !w.tabs.is_empty())
        .collect();

    if !config.session.tabs.is_empty()
        || config.session.active_tab_index > 0
        || !non_empty_extra_windows.is_empty()
    {
        out.push_str("\n[Session]\n");
        out.push_str(&format!("ActiveTabIndex={}\n", config.session.active_tab_index));

        for (idx, tab) in config.session.tabs.iter().enumerate() {
            write_session_tab(&mut out, &format!("SessionTab.{}", idx), tab);
        }

        for (win_idx, win_sess) in non_empty_extra_windows.iter().enumerate() {
            out.push_str(&format!("\n[SessionWindow.{}]\n", win_idx));
            let active_idx = win_sess
                .active_tab_index
                .min(win_sess.tabs.len().saturating_sub(1));
            out.push_str(&format!("ActiveTabIndex={}\n", active_idx));
            if let Some(ref geom) = win_sess.window {
                out.push_str(&format!("X={}\n", geom.x));
                out.push_str(&format!("Y={}\n", geom.y));
                out.push_str(&format!("Width={}\n", geom.width));
                out.push_str(&format!("Height={}\n", geom.height));
                out.push_str(&format!("Maximized={}\n", geom.maximized));
            }
            for (tab_idx, tab) in win_sess.tabs.iter().enumerate() {
                write_session_tab(
                    &mut out,
                    &format!("SessionWindow.{}.Tab.{}", win_idx, tab_idx),
                    tab,
                );
            }
        }
    }

    out
}

pub fn parse_ini(text: &str, config_path: String, is_portable: bool) -> AppConfig {
    let mut cfg = AppConfig {
        config_path,
        is_portable,
        ..AppConfig::default()
    };

    let mut sections: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    let mut current_section = String::new();

    for (line_idx, raw_line) in text.lines().enumerate() {
        let mut line = raw_line.trim();
        if line_idx == 0 {
            line = line.trim_start_matches('\u{feff}').trim();
        }
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') && line.len() >= 2 {
            current_section = line[1..line.len() - 1].trim().to_string();
            sections.entry(current_section.clone()).or_default();
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            sections
                .entry(current_section.clone())
                .or_default()
                .push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    // Parse [General]
    if let Some(entries) = sections.get("General") {
        let mut legacy_show_type: Option<bool> = None;
        let mut has_type_disk = false;
        let mut has_type_mix = false;
        let mut has_type_map_pack = false;
        let mut has_type_bag = false;
        for (k, v) in entries {
            match k.as_str() {
                "LastDir" => cfg.last_dir = v.clone(),
                "LastDestLocation" => {
                    cfg.prefs.last_dest_location = serde_json::from_str::<Location>(v)
                        .ok()
                        .and_then(|loc| sanitize_last_dest_location(Some(loc)));
                }
                "ShowType" => legacy_show_type = Some(parse_bool(v, true)),
                "ShowTypeDisk" => {
                    cfg.prefs.show_type_disk = parse_bool(v, true);
                    has_type_disk = true;
                }
                "ShowTypeMix" => {
                    cfg.prefs.show_type_mix = parse_bool(v, true);
                    has_type_mix = true;
                }
                "ShowTypeMapPack" => {
                    cfg.prefs.show_type_map_pack = parse_bool(v, true);
                    has_type_map_pack = true;
                }
                "ShowTypeBag" => {
                    cfg.prefs.show_type_bag = parse_bool(v, true);
                    has_type_bag = true;
                }
                "ShowIdHex" => cfg.prefs.show_id_hex = parse_bool(v, true),
                "ShowOffset" => cfg.prefs.show_offset = parse_bool(v, false),
                "ShowCheckboxes" => cfg.prefs.show_checkboxes = parse_bool(v, false),
                "ShowInspector" => cfg.prefs.show_inspector = parse_bool(v, true),
                "InspectorWidth" => {
                    if let Ok(w) = v.parse::<u32>() {
                        cfg.prefs.inspector_width = Some(w.clamp(260, 1400));
                    }
                }
                "SizeFormat" => {
                    let norm = v.to_ascii_lowercase();
                    if matches!(norm.as_str(), "auto" | "bytes" | "kb") {
                        cfg.prefs.size_format = norm;
                    }
                }
                "ShowSplash" => cfg.prefs.show_splash = parse_bool(v, true),
                "ConfirmDiskMove" => cfg.prefs.confirm_disk_move = parse_bool(v, true),
                "CheckUpdatesOnStartup" => {
                    cfg.prefs.check_updates_on_startup = parse_bool(v, true);
                }
                "SkippedUpdateVersion" => {
                    cfg.prefs.skipped_update_version =
                        sanitize_ini_value(v.trim()).chars().take(64).collect();
                }
                "LastUpdateCheckTs" => {
                    if let Ok(ts) = v.trim().parse::<u64>() {
                        cfg.prefs.last_update_check_ts = ts;
                    }
                }
                "SingleInstanceMode" => {
                    cfg.prefs.single_instance_mode = sanitize_single_instance_mode(v);
                }
                "SessionRestoreMode" => {
                    cfg.prefs.session_restore_mode = sanitize_session_restore_mode(v);
                }
                "NewTabMode" => {
                    cfg.prefs.new_tab_mode = sanitize_new_tab_mode(v);
                }
                "NewTabCustomDir" => {
                    cfg.prefs.new_tab_custom_dir = v.clone();
                }
                "Language" => {
                    let norm = v.trim().to_ascii_lowercase();
                    if !norm.is_empty() {
                        cfg.prefs.language = norm;
                    }
                }
                "AudioVolume" => {
                    if let Ok(vol) = v.parse::<u8>() {
                        cfg.prefs.audio_volume = vol.min(100);
                    }
                }
                "AudioMuted" => cfg.prefs.audio_muted = parse_bool(v, false),
                "AudioLoop" => cfg.prefs.audio_loop = parse_bool(v, false),
                "AudioAutoplay" => cfg.prefs.audio_autoplay = parse_bool(v, false),
                "VideoSubtitles" => cfg.prefs.video_subtitles = parse_bool(v, true),
                "ShpAutoPalette" => cfg.prefs.shp_auto_palette = parse_bool(v, true),
                "ColumnOrder" => {
                    cfg.prefs.column_order = sanitize_column_order(v.split(','));
                }
                _ => {}
            }
        }
        if let Some(legacy) = legacy_show_type {
            if !has_type_disk {
                cfg.prefs.show_type_disk = legacy;
            }
            if !has_type_mix {
                cfg.prefs.show_type_mix = legacy;
            }
            if !has_type_map_pack {
                cfg.prefs.show_type_map_pack = legacy;
            }
            if !has_type_bag {
                cfg.prefs.show_type_bag = legacy;
            }
        }
    }

    // Parse [Viewers]
    if let Some(entries) = sections.get("Viewers") {
        for (k, v) in entries {
            match k.as_str() {
                "ShpAutoPalette" => cfg.prefs.shp_auto_palette = parse_bool(v, true),
                "ShpZoom" => cfg.prefs.shp_zoom = sanitize_shp_zoom(v),
                "ShpBgMode" => cfg.prefs.shp_bg_mode = sanitize_bg_mode(v),
                "ShpTransparentZero" => cfg.prefs.shp_transparent_zero = parse_bool(v, false),
                "ShpShowBbox" => cfg.prefs.shp_show_bbox = parse_bool(v, false),
                "ShpThumbsExpanded" => cfg.prefs.shp_thumbs_expanded = parse_bool(v, true),
                "ShpPalGridExpanded" => cfg.prefs.shp_pal_grid_expanded = parse_bool(v, false),
                "ShpFps" => {
                    if let Ok(fps) = v.parse::<u16>() {
                        cfg.prefs.shp_fps = sanitize_shp_fps(fps);
                    }
                }
                "ShpLoop" => cfg.prefs.shp_loop = parse_bool(v, true),
                "ShpRemapId" => cfg.prefs.shp_remap_id = sanitize_remap_id(v),
                "ShpShadowMode" => cfg.prefs.shp_shadow_mode = sanitize_shadow_mode(v),
                "ShpLastTheatre" => cfg.prefs.shp_last_theatre = sanitize_theatre(v),
                "ShpEdZoom" => cfg.prefs.shp_ed_zoom = sanitize_shp_zoom(v),
                "ShpEdBgMode" => cfg.prefs.shp_ed_bg_mode = sanitize_bg_mode(v),
                "ShpEdTransparentZero" => cfg.prefs.shp_ed_transparent_zero = parse_bool(v, false),
                "ShpEdShowGrid" => cfg.prefs.shp_ed_show_grid = parse_bool(v, false),
                "ShpEdShowCrosshair" => cfg.prefs.shp_ed_show_crosshair = parse_bool(v, false),
                "ShpEdShowBbox" => cfg.prefs.shp_ed_show_bbox = parse_bool(v, true),
                "ShpEdRemapId" => cfg.prefs.shp_ed_remap_id = sanitize_remap_id(v),
                "ShpEdShadowMode" => cfg.prefs.shp_ed_shadow_mode = sanitize_shadow_mode(v),
                "ShpEdFps" => {
                    if let Ok(fps) = v.parse::<u16>() {
                        cfg.prefs.shp_ed_fps = sanitize_shp_fps(fps);
                    }
                }
                "ShpEdLoop" => cfg.prefs.shp_ed_loop = parse_bool(v, true),
                "ImgZoomMode" => cfg.prefs.img_zoom_mode = sanitize_img_zoom_mode(v),
                "ImgZoom" => {
                    if let Ok(z) = v.parse::<f64>() {
                        cfg.prefs.img_zoom = sanitize_img_zoom(z);
                    }
                }
                "ImgAlphaOnly" => cfg.prefs.img_alpha_only = parse_bool(v, false),
                "ImgTransparentZero" => cfg.prefs.img_transparent_zero = parse_opt_bool(v),
                "ImgProtectRemap" => cfg.prefs.img_protect_remap = parse_bool(v, false),
                "ImgApplyMode" => cfg.prefs.img_apply_mode = sanitize_img_apply_mode(v),
                "TextWordWrap" => cfg.prefs.text_word_wrap = parse_bool(v, true),
                "TextSyntaxMode" => cfg.prefs.text_syntax_mode = sanitize_text_syntax_mode(v),
                "TextReadOnly" => cfg.prefs.text_read_only = parse_bool(v, false),
                "HexReadOnly" => cfg.prefs.hex_read_only = parse_bool(v, true),
                "VxlBgMode" => cfg.prefs.vxl_bg_mode = sanitize_vxl_bg_mode(v),
                "VxlRemapId" => cfg.prefs.vxl_remap_id = sanitize_remap_id(v),
                "VxlViewMode" => cfg.prefs.vxl_view_mode = sanitize_vxl_view_mode(v),
                "VxlNormalSource" => cfg.prefs.vxl_normal_source = sanitize_vxl_normal_source(v),
                "VxlUseVpl" => cfg.prefs.vxl_use_vpl = parse_bool(v, true),
                "VxlAutoParts" => cfg.prefs.vxl_auto_parts = parse_bool(v, true),
                "VxlShowShadow" => cfg.prefs.vxl_show_shadow = parse_bool(v, true),
                "VxlShowAxes" => cfg.prefs.vxl_show_axes = parse_bool(v, false),
                "VxlShowBbox" => cfg.prefs.vxl_show_bbox = parse_bool(v, false),
                "VxlIsoGrid" => cfg.prefs.vxl_iso_grid = sanitize_vxl_iso_grid(v),
                "VxlLightFrame" => cfg.prefs.vxl_light_frame = sanitize_vxl_light_frame(v),
                "VxlLightAz" => {
                    if let Ok(az) = v.parse::<i16>() {
                        cfg.prefs.vxl_light_az = sanitize_vxl_light_az(az);
                    }
                }
                "VxlLightEl" => {
                    if let Ok(el) = v.parse::<i16>() {
                        cfg.prefs.vxl_light_el = sanitize_vxl_light_el(el);
                    }
                }
                "VxlAmbient" => {
                    if let Ok(n) = v.parse::<u8>() {
                        cfg.prefs.vxl_ambient = n.min(100);
                    }
                }
                "VxlDiffuse" => {
                    if let Ok(n) = v.parse::<u8>() {
                        cfg.prefs.vxl_diffuse = n.min(100);
                    }
                }
                "VxlSpecular" => {
                    if let Ok(n) = v.parse::<u8>() {
                        cfg.prefs.vxl_specular = n.min(100);
                    }
                }
                "VxlAoMode" => cfg.prefs.vxl_ao_mode = sanitize_vxl_ao_mode(v),
                "VxlAoStrength" => {
                    if let Ok(n) = v.parse::<u8>() {
                        cfg.prefs.vxl_ao_strength = n.min(100);
                    }
                }
                "VxlFps" => {
                    if let Ok(fps) = v.parse::<u16>() {
                        cfg.prefs.vxl_fps = sanitize_vxl_fps(fps);
                    }
                }
                "VxlLoop" => cfg.prefs.vxl_loop = parse_bool(v, true),
                "VxlInterpolateHva" => cfg.prefs.vxl_interpolate_hva = parse_bool(v, true),
                "CsfPageSize" => {
                    if let Ok(sz) = v.parse::<u16>() {
                        cfg.prefs.csf_page_size = sanitize_csf_page_size(sz);
                    }
                }
                "CsfSortMode" => cfg.prefs.csf_sort_mode = sanitize_csf_sort_mode(v),
                "CsfSearchScope" => cfg.prefs.csf_search_scope = sanitize_csf_search_scope(v),
                "CsfCaseSensitive" => cfg.prefs.csf_case_sensitive = parse_bool(v, false),
                "CsfRegex" => cfg.prefs.csf_regex = parse_bool(v, false),
                "TmpViewMode" => cfg.prefs.tmp_view_mode = sanitize_tmp_view_mode(v),
                "TmpZoom" => cfg.prefs.tmp_zoom = sanitize_tmp_zoom(v),
                "TmpBgMode" => cfg.prefs.tmp_bg_mode = sanitize_bg_mode(v),
                "TmpShowExtra" => cfg.prefs.tmp_show_extra = parse_bool(v, true),
                "TmpShowGrid" => cfg.prefs.tmp_show_grid = parse_bool(v, false),
                "TmpShowEmpty" => cfg.prefs.tmp_show_empty = parse_bool(v, false),
                "TmpGridStyle" => cfg.prefs.tmp_grid_style = sanitize_tmp_grid_style(v),
                "TmpFlatCells" => cfg.prefs.tmp_flat_cells = parse_bool(v, false),
                "TmpBondSelection" => cfg.prefs.tmp_bond_selection = parse_bool(v, true),
                "MapDefaultTab" => cfg.prefs.map_default_tab = sanitize_map_default_tab(v),
                "MapPreviewMode" => cfg.prefs.map_preview_mode = sanitize_map_preview_mode(v),
                "MapCropMode" => cfg.prefs.map_crop_mode = sanitize_map_crop_mode(v),
                "MapShowMarkers" => cfg.prefs.map_show_markers = parse_bool(v, true),
                "MapShowLighting" => cfg.prefs.map_show_lighting = parse_bool(v, true),
                "MapShowOverlays" => cfg.prefs.map_show_overlays = parse_bool(v, true),
                "MapShowSmudges" => cfg.prefs.map_show_smudges = parse_bool(v, true),
                "MapShowObjects" => cfg.prefs.map_show_objects = parse_bool(v, true),
                "MapShowShadows" => cfg.prefs.map_show_shadows = parse_bool(v, true),
                "MapShowAlphaLights" => cfg.prefs.map_show_alpha_lights = parse_bool(v, true),
                "MapBgMode" => cfg.prefs.map_bg_mode = sanitize_map_bg_mode(v),
                _ => {}
            }
        }
    }

    if let Some(entries) = sections.get("Pip") {
        for (k, v) in entries {
            match k.as_str() {
                "LimitPolicy" => cfg.pip.limit_policy = sanitize_pip_limit_policy(v),
                "AutoPauseAudio" => cfg.pip.auto_pause_audio = parse_bool(v, true),
                "Video" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.video = sanitize_pip_limit(n);
                    }
                }
                "Audio" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.audio = sanitize_pip_limit(n);
                    }
                }
                "Vxl" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.vxl = sanitize_pip_limit(n);
                    }
                }
                "HvaVpl" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.hva_vpl = sanitize_pip_limit(n);
                    }
                }
                "Shp" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.shp = sanitize_pip_limit(n);
                    }
                }
                "Tmp" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.tmp = sanitize_pip_limit(n);
                    }
                }
                "Map" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.map = sanitize_pip_limit(n);
                    }
                }
                "Image" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.image = sanitize_pip_limit(n);
                    }
                }
                "Palette" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.palette = sanitize_pip_limit(n);
                    }
                }
                "Csf" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.csf = sanitize_pip_limit(n);
                    }
                }
                "Text" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.text = sanitize_pip_limit(n);
                    }
                }
                "Hex" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.hex = sanitize_pip_limit(n);
                    }
                }
                "Archive" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.archive = sanitize_pip_limit(n);
                    }
                }
                "Font" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.font = sanitize_pip_limit(n);
                    }
                }
                "Tasks" => {
                    if let Ok(n) = v.trim().parse::<i32>() {
                        cfg.pip.tasks = sanitize_pip_limit(n);
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(entries) = sections.get("PipSizes") {
        for (k, v) in entries {
            if let (Some(canonical), Some(size)) =
                (normalize_pip_size_category(k), parse_pip_size_value(v))
            {
                cfg.pip_sizes.insert(canonical.to_string(), size);
            }
        }
    }

    if let Some(entries) = sections.get("PipPositions") {
        for (k, v) in entries {
            if let (Some(canonical), Some(pos)) =
                (normalize_pip_size_category(k), parse_pip_position_value(v))
            {
                cfg.pip_positions.insert(canonical.to_string(), pos);
            }
        }
    }

    if let Some(entries) = sections.get("DialogPrefs") {
        for (k, v) in entries {
            let tk = k.trim();
            if !is_valid_dialog_pref_key(tk) {
                continue;
            }
            if cfg.prefs.dialog_prefs.len() >= MAX_DIALOG_PREFS
                && !cfg.prefs.dialog_prefs.contains_key(tk)
            {
                break;
            }
            cfg.prefs
                .dialog_prefs
                .insert(tk.to_string(), sanitize_dialog_pref_value(v));
        }
    }

    if let Some(entries) = sections.get("Shortcuts") {
        for (k, v) in entries {
            let tk = k.trim();
            if !is_valid_shortcut_key(tk) {
                continue;
            }
            if cfg.shortcuts.len() >= MAX_SHORTCUTS && !cfg.shortcuts.contains_key(tk) {
                break;
            }
            cfg.shortcuts
                .insert(tk.to_string(), sanitize_shortcut_value(v));
        }
    }

    // Parse [Window]
    if let Some(entries) = sections.get("Window") {
        let mut x: Option<i32> = None;
        let mut y: Option<i32> = None;
        let mut width: Option<u32> = None;
        let mut height: Option<u32> = None;
        let mut maximized = false;
        for (k, v) in entries {
            match k.as_str() {
                "X" => x = v.parse::<i32>().ok(),
                "Y" => y = v.parse::<i32>().ok(),
                "Width" => width = v.parse::<u32>().ok(),
                "Height" => height = v.parse::<u32>().ok(),
                "Maximized" => maximized = parse_bool(v, false),
                _ => {}
            }
        }
        if let (Some(xv), Some(yv), Some(wv), Some(hv)) = (x, y, width, height) {
            if wv > 0 && hv > 0 {
                cfg.window = Some(WindowGeometry {
                    x: xv,
                    y: yv,
                    width: wv,
                    height: hv,
                    maximized,
                });
            }
        }
    }

    // Parse [Session]
    if let Some(entries) = sections.get("Session") {
        for (k, v) in entries {
            if k == "ActiveTabIndex" {
                if let Ok(idx) = v.parse::<usize>() {
                    cfg.session.active_tab_index = idx;
                }
            }
        }
    }

    // Parse [Recents]
    if let Some(entries) = sections.get("Recents") {
        let mut recents_indexed: Vec<(usize, Location)> = Vec::new();
        for (k, v) in entries {
            if let Some(idx_str) = k.strip_prefix("Item") {
                if let Ok(idx) = idx_str.parse::<usize>() {
                    if let Some(clean_loc) = serde_json::from_str::<Location>(v)
                        .ok()
                        .and_then(|loc| sanitize_last_dest_location(Some(loc)))
                    {
                        recents_indexed.push((idx, clean_loc));
                    }
                }
            }
        }
        recents_indexed.sort_by_key(|(idx, _)| *idx);
        cfg.recent_locations = recents_indexed
            .into_iter()
            .map(|(_, loc)| loc)
            .take(15)
            .collect();
    }

    // Parse indexed sections sorted numerically by N
    let mut history_indexed: Vec<(usize, SearchHistoryItem)> = Vec::new();
    let mut presets_indexed: Vec<(usize, ScopePresetItem)> = Vec::new();
    let mut profiles_indexed: Vec<(usize, GameProfile)> = Vec::new();
    let mut fav_palettes_indexed: Vec<(usize, FavoritePaletteEntry)> = Vec::new();
    let mut session_tabs_indexed: Vec<(usize, SavedTabSession)> = Vec::new();
    let mut session_win_meta: BTreeMap<usize, (usize, Option<WindowGeometry>)> = BTreeMap::new();
    let mut session_win_tabs: BTreeMap<usize, Vec<(usize, SavedTabSession)>> = BTreeMap::new();

    let parse_session_tab_entries = |entries: &[(String, String)]| -> Option<SavedTabSession> {
        let mut pinned = false;
        let mut split_enabled = false;
        let mut split_ratio = 0.5f64;
        let mut active_pane_index = 0usize;
        let mut left_builder = SessionLocationBuilder::default();
        let mut right_builder = SessionLocationBuilder::default();

        for (k, v) in entries {
            match k.as_str() {
                "Pinned" => pinned = parse_bool(v, false),
                "SplitEnabled" => split_enabled = parse_bool(v, false),
                "SplitRatio" => {
                    if let Ok(r) = v.parse::<f64>() {
                        if r.is_finite() {
                            split_ratio = r.clamp(0.15, 0.85);
                        }
                    }
                }
                "ActivePaneIndex" => {
                    if let Ok(pi) = v.parse::<usize>() {
                        active_pane_index = pi.min(1);
                    }
                }
                "LeftLocation" => left_builder.location_json = Some(v.clone()),
                "LeftKind" => left_builder.kind = Some(v.clone()),
                "LeftBagName" => left_builder.bag_name = Some(v.clone()),
                "LeftIdxName" => left_builder.idx_name = Some(v.clone()),
                "LeftBagParentKind" => left_builder.bag_parent_kind = Some(v.clone()),
                "LeftBagParentPath" => left_builder.bag_parent_path = Some(v.clone()),
                "LeftBagParentChain" => left_builder.bag_parent_chain = Some(v.clone()),
                "RightLocation" => right_builder.location_json = Some(v.clone()),
                "RightKind" => right_builder.kind = Some(v.clone()),
                "RightBagName" => right_builder.bag_name = Some(v.clone()),
                "RightIdxName" => right_builder.idx_name = Some(v.clone()),
                "RightBagParentKind" => right_builder.bag_parent_kind = Some(v.clone()),
                "RightBagParentPath" => right_builder.bag_parent_path = Some(v.clone()),
                "RightBagParentChain" => right_builder.bag_parent_chain = Some(v.clone()),
                _ => {}
            }
        }

        let left_location = left_builder.build()?;
        let right_location = right_builder.build();
        Some(SavedTabSession {
            pinned,
            split_enabled,
            split_ratio,
            active_pane_index,
            left_location,
            right_location,
        })
    };

    for (sec_name, entries) in &sections {
        if let Some(idx_str) = sec_name.strip_prefix("SearchHistory.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                let mut item = SearchHistoryItem {
                    id: format!("hist-{}", idx),
                    query: String::new(),
                    use_regex: false,
                    include_nested_mix: true,
                    favorite: false,
                    timestamp: 0,
                    scopes: Vec::new(),
                };
                for (k, v) in entries {
                    match k.as_str() {
                        "Id" if !v.is_empty() => item.id = v.clone(),
                        "Query" => item.query = v.clone(),
                        "UseRegex" => item.use_regex = parse_bool(v, false),
                        "IncludeNestedMix" => item.include_nested_mix = parse_bool(v, true),
                        "Favorite" => item.favorite = parse_bool(v, false),
                        "Timestamp" => {
                            if let Ok(ts) = v.parse::<u64>() {
                                item.timestamp = ts;
                            }
                        }
                        "Scopes" => {
                            if let Ok(parsed) = serde_json::from_str::<Vec<SearchScope>>(v) {
                                item.scopes = parsed;
                            }
                        }
                        _ => {}
                    }
                }
                if !item.query.is_empty() {
                    history_indexed.push((idx, item));
                }
            }
        } else if let Some(idx_str) = sec_name.strip_prefix("SearchPresets.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                let mut preset = ScopePresetItem {
                    id: format!("preset-{}", idx),
                    name: String::new(),
                    scopes: Vec::new(),
                };
                for (k, v) in entries {
                    match k.as_str() {
                        "Id" if !v.is_empty() => preset.id = v.clone(),
                        "Name" => preset.name = v.clone(),
                        "Scopes" => {
                            if let Ok(parsed) = serde_json::from_str::<Vec<SearchScope>>(v) {
                                preset.scopes = parsed;
                            }
                        }
                        _ => {}
                    }
                }
                if !preset.name.is_empty() {
                    presets_indexed.push((idx, preset));
                }
            }
        } else if let Some(idx_str) = sec_name.strip_prefix("GameProfiles.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                let mut profile = GameProfile {
                    id: format!("prof-{}", idx),
                    name: String::new(),
                    path: String::new(),
                    game: "other".to_string(),
                    is_mod: false,
                    source: "custom".to_string(),
                    favorite: false,
                };
                for (k, v) in entries {
                    match k.as_str() {
                        "Id" if !v.is_empty() => profile.id = v.clone(),
                        "Name" => profile.name = v.clone(),
                        "Path" => profile.path = v.clone(),
                        "Game" => {
                            let norm = v.to_ascii_lowercase();
                            if matches!(norm.as_str(), "td" | "ra1" | "ts" | "ra2" | "yr" | "other") {
                                profile.game = norm;
                            }
                        }
                        "IsMod" => profile.is_mod = parse_bool(v, false),
                        "Source" => {
                            let norm = v.to_ascii_lowercase();
                            if matches!(norm.as_str(), "custom" | "detected") {
                                profile.source = norm;
                            }
                        }
                        "Favorite" => profile.favorite = parse_bool(v, false),
                        _ => {}
                    }
                }
                if !profile.name.is_empty() && !profile.path.is_empty() {
                    profiles_indexed.push((idx, profile));
                }
            }
        } else if let Some(idx_str) = sec_name.strip_prefix("FavoritePalettes.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                let mut id = format!("fav-pal-{}", idx);
                let mut alias = String::new();
                let mut target: Option<MediaTarget> = None;
                let mut profile_id: Option<String> = None;
                let mut game_tag: Option<String> = None;

                for (k, v) in entries {
                    match k.as_str() {
                        "Id" if !v.is_empty() => id = v.clone(),
                        "Alias" => alias = v.clone(),
                        "Target" => {
                            if let Ok(parsed) = serde_json::from_str::<MediaTarget>(v) {
                                target = Some(parsed);
                            }
                        }
                        "ProfileId" => {
                            if !v.is_empty() {
                                profile_id = Some(v.clone());
                            }
                        }
                        "GameTag" => {
                            if !v.is_empty() {
                                game_tag = Some(v.clone());
                            }
                        }
                        _ => {}
                    }
                }

                if let Some(target_val) = target {
                    if alias.is_empty() {
                        alias = match &target_val {
                            MediaTarget::Disk { path } => Path::new(path)
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_else(|| path.clone()),
                            MediaTarget::MixEntry { entry_name, .. } => entry_name.clone(),
                            MediaTarget::BagEntry { entry_name, .. } => entry_name.clone(),
                            MediaTarget::BuiltinPalette { id } => {
                                id.rsplit(['/', '\\']).next().unwrap_or(id).to_string()
                            }
                        };
                    }
                    fav_palettes_indexed.push((
                        idx,
                        FavoritePaletteEntry {
                            id,
                            alias,
                            target: target_val,
                            profile_id,
                            game_tag,
                        },
                    ));
                }
            }
        } else if let Some(idx_str) = sec_name.strip_prefix("SessionTab.") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                if let Some(tab) = parse_session_tab_entries(entries) {
                    session_tabs_indexed.push((idx, tab));
                }
            }
        } else if let Some(rest) = sec_name.strip_prefix("SessionWindow.") {
            if let Some((win_str, tab_str)) = rest.split_once(".Tab.") {
                if let (Ok(win_idx), Ok(tab_idx)) =
                    (win_str.parse::<usize>(), tab_str.parse::<usize>())
                {
                    if let Some(tab) = parse_session_tab_entries(entries) {
                        session_win_tabs
                            .entry(win_idx)
                            .or_default()
                            .push((tab_idx, tab));
                    }
                }
            } else if let Ok(win_idx) = rest.parse::<usize>() {
                let mut active_tab_index = 0usize;
                let mut gx: Option<i32> = None;
                let mut gy: Option<i32> = None;
                let mut gw: Option<u32> = None;
                let mut gh: Option<u32> = None;
                let mut gmax = false;
                for (k, v) in entries {
                    match k.as_str() {
                        "ActiveTabIndex" => {
                            if let Ok(idx) = v.parse::<usize>() {
                                active_tab_index = idx;
                            }
                        }
                        "X" => gx = v.parse::<i32>().ok(),
                        "Y" => gy = v.parse::<i32>().ok(),
                        "Width" => gw = v.parse::<u32>().ok(),
                        "Height" => gh = v.parse::<u32>().ok(),
                        "Maximized" => gmax = parse_bool(v, false),
                        _ => {}
                    }
                }
                let geom = match (gx, gy, gw, gh) {
                    (Some(x), Some(y), Some(width), Some(height)) if width > 0 && height > 0 => {
                        Some(WindowGeometry {
                            x,
                            y,
                            width,
                            height,
                            maximized: gmax,
                        })
                    }
                    _ => None,
                };
                session_win_meta.insert(win_idx, (active_tab_index, geom));
            }
        }
    }

    history_indexed.sort_by_key(|(idx, _)| *idx);
    presets_indexed.sort_by_key(|(idx, _)| *idx);
    profiles_indexed.sort_by_key(|(idx, _)| *idx);
    fav_palettes_indexed.sort_by_key(|(idx, _)| *idx);
    session_tabs_indexed.sort_by_key(|(idx, _)| *idx);
    cfg.search_history = history_indexed.into_iter().map(|(_, item)| item).collect();
    cfg.scope_presets = presets_indexed.into_iter().map(|(_, item)| item).collect();
    cfg.game_profiles = profiles_indexed.into_iter().map(|(_, item)| item).collect();
    cfg.favorite_palettes = fav_palettes_indexed
        .into_iter()
        .map(|(_, item)| item)
        .collect();
    cfg.session.tabs = session_tabs_indexed
        .into_iter()
        .map(|(_, item)| item)
        .collect();
    let mut extra_windows: Vec<SavedWindowSession> = Vec::new();
    for (win_idx, mut tabs_vec) in session_win_tabs {
        tabs_vec.sort_by_key(|(ti, _)| *ti);
        let tabs: Vec<SavedTabSession> = tabs_vec.into_iter().map(|(_, t)| t).collect();
        if tabs.is_empty() {
            continue;
        }
        let (raw_active, window) = session_win_meta.get(&win_idx).cloned().unwrap_or((0, None));
        let active_tab_index = raw_active.min(tabs.len().saturating_sub(1));
        extra_windows.push(SavedWindowSession {
            window,
            active_tab_index,
            tabs,
        });
    }
    cfg.session.extra_windows = extra_windows;

    cfg
}

/// Loads `Advanced-MIX-Editor.ini`, returning sensible defaults if absent or unreadable.
pub fn load_config() -> AppConfig {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    let path_str = path.to_string_lossy().to_string();

    match fs::read_to_string(&path) {
        Ok(content) => parse_ini(&content, path_str, is_portable),
        Err(_) => AppConfig {
            config_path: path_str,
            is_portable,
            ..AppConfig::default()
        },
    }
}

static CONFIG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static CONFIG_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Atomically writes the INI file only when its serialized bytes differ from disk.
/// Returns `Ok(true)` if the file was written or `Ok(false)` when already identical.
fn write_config_atomic_locked(
    path: &Path,
    is_portable: bool,
    config: &mut AppConfig,
    existing_text: Option<&str>,
) -> AmeResult<bool> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    config.config_path = path.to_string_lossy().to_string();
    config.is_portable = is_portable;
    config.pip_sizes = sanitize_pip_sizes_map(&config.pip_sizes);
    config.pip_positions = sanitize_pip_positions_map(&config.pip_positions);
    config.prefs.last_dest_location =
        sanitize_last_dest_location(config.prefs.last_dest_location.take());
    config.prefs.dialog_prefs = sanitize_dialog_prefs_map(&config.prefs.dialog_prefs);
    config.shortcuts = sanitize_shortcuts_map(&config.shortcuts);

    let ini_text = serialize_ini(config);
    if let Some(prev) = existing_text {
        if prev == ini_text {
            return Ok(false);
        }
    } else if let Ok(prev) = fs::read_to_string(path) {
        if prev == ini_text {
            return Ok(false);
        }
    }

    let seq = CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_extension(format!("ini.tmp.{}.{}", std::process::id(), seq));

    {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(ini_text.as_bytes())?;
        f.sync_all()?;
    }

    if fs::rename(&tmp_path, path).is_err() {
        let mut last_err = None;
        for attempt in 0..3u8 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            if path.exists() {
                let _ = fs::remove_file(path);
            }
            match fs::rename(&tmp_path, path) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => last_err = Some(e),
            }
        }
        if let Some(e) = last_err {
            let _ = fs::remove_file(&tmp_path);
            return Err(e.into());
        }
    }

    Ok(true)
}

#[derive(Debug, Clone, Copy, Default)]
struct SaveConfigOptions {
    preserve_session: bool,
    stale_shared_snapshot: bool,
}

fn save_config_with_options_at_locked(
    path: &Path,
    is_portable: bool,
    mut config: AppConfig,
    opts: SaveConfigOptions,
) -> AmeResult<(AppConfig, bool)> {
    let existing_text = fs::read_to_string(path).ok();
    let existing_cfg = existing_text
        .as_deref()
        .map(|text| parse_ini(text, path.to_string_lossy().to_string(), is_portable));

    // Preserve authoritative PiP bounds already persisted on disk by PiP lifecycle hooks.
    let mut merged_sizes = sanitize_pip_sizes_map(&config.pip_sizes);
    let mut merged_positions = sanitize_pip_positions_map(&config.pip_positions);
    if let Some(ref existing) = existing_cfg {
        for (k, v) in &existing.pip_sizes {
            merged_sizes.insert(k.clone(), *v);
        }
        for (k, v) in &existing.pip_positions {
            merged_positions.insert(k.clone(), *v);
        }
    }
    config.pip_sizes = merged_sizes;
    config.pip_positions = merged_positions;

    if let Some(existing) = existing_cfg {
        if opts.preserve_session {
            config.session = existing.session.clone();
        }
        if opts.stale_shared_snapshot {
            config.last_dir = existing.last_dir;
            config.prefs = existing.prefs;
            config.shortcuts = existing.shortcuts;
            config.pip = existing.pip;
            config.search_history = existing.search_history;
            config.scope_presets = existing.scope_presets;
            config.game_profiles = existing.game_profiles;
            config.favorite_palettes = existing.favorite_palettes;
            if config.window.is_none() {
                config.window = existing.window;
            }
        }
    }

    let wrote = write_config_atomic_locked(path, is_portable, &mut config, existing_text.as_deref())?;
    Ok((config, wrote))
}

fn save_config_at_locked(
    path: &Path,
    is_portable: bool,
    config: AppConfig,
) -> AmeResult<AppConfig> {
    let (saved, _) =
        save_config_with_options_at_locked(path, is_portable, config, SaveConfigOptions::default())?;
    Ok(saved)
}

fn save_config_guarded_at_locked(
    path: &Path,
    is_portable: bool,
    config: AppConfig,
    revision_counter: &AtomicU64,
    preserve_session: bool,
) -> AmeResult<(AppConfig, bool)> {
    let current_rev = revision_counter.load(Ordering::SeqCst).max(1);
    let stale_shared_snapshot = config.revision < current_rev;

    // If a secondary window sends a stale snapshot, nothing it owns should overwrite disk.
    if stale_shared_snapshot && preserve_session {
        if let Ok(existing_text) = fs::read_to_string(path) {
            let mut existing =
                parse_ini(&existing_text, path.to_string_lossy().to_string(), is_portable);
            existing.revision = current_rev;
            existing.stale_merged = true;
            return Ok((existing, false));
        }
    }

    let (mut saved, wrote) = save_config_with_options_at_locked(
        path,
        is_portable,
        config,
        SaveConfigOptions {
            preserve_session,
            stale_shared_snapshot,
        },
    )?;
    if wrote {
        let next_rev = current_rev.saturating_add(1);
        revision_counter.store(next_rev, Ordering::SeqCst);
        saved.revision = next_rev;
    } else {
        saved.revision = current_rev;
    }
    saved.stale_merged = stale_shared_snapshot;
    Ok((saved, wrote))
}

fn update_window_geometry_at_locked(
    path: &Path,
    is_portable: bool,
    geom: WindowGeometry,
) -> AmeResult<()> {
    let path_str = path.to_string_lossy().to_string();
    let existing_text = fs::read_to_string(path).ok();
    let mut cfg = match existing_text.as_deref() {
        Some(content) => parse_ini(content, path_str, is_portable),
        None => AppConfig {
            config_path: path_str,
            is_portable,
            ..AppConfig::default()
        },
    };
    if cfg.window.as_ref() == Some(&geom) {
        return Ok(());
    }
    cfg.window = Some(geom);
    let _ = write_config_atomic_locked(path, is_portable, &mut cfg, existing_text.as_deref())?;
    Ok(())
}

fn update_session_state_at_locked(
    path: &Path,
    is_portable: bool,
    window_geom: Option<WindowGeometry>,
    session: SessionState,
) -> AmeResult<()> {
    let path_str = path.to_string_lossy().to_string();
    let existing_text = fs::read_to_string(path).ok();
    let mut cfg = match existing_text.as_deref() {
        Some(content) => parse_ini(content, path_str, is_portable),
        None => AppConfig {
            config_path: path_str,
            is_portable,
            ..AppConfig::default()
        },
    };
    let next_win = window_geom.or(cfg.window.clone());
    if cfg.window == next_win && cfg.session == session {
        return Ok(());
    }
    cfg.window = next_win;
    cfg.session = session;
    let _ = write_config_atomic_locked(path, is_portable, &mut cfg, existing_text.as_deref())?;
    Ok(())
}

#[cfg(test)]
fn save_config_at(path: &Path, is_portable: bool, config: AppConfig) -> AmeResult<AppConfig> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    save_config_at_locked(path, is_portable, config)
}

fn update_pip_window_geometry_at_locked(
    path: &Path,
    is_portable: bool,
    category: &str,
    size: Option<[u32; 2]>,
    placement: Option<PipPlacement>,
) -> AmeResult<()> {
    let Some(canonical) = normalize_pip_size_category(category) else {
        return Ok(());
    };
    let clean_size = size
        .filter(|&[w, h]| w > 0 && h > 0)
        .map(|[w, h]| clamp_pip_logical_size(w, h));
    if clean_size.is_none() && placement.is_none() {
        return Ok(());
    }

    let path_str = path.to_string_lossy().to_string();
    let existing_text = fs::read_to_string(path).ok();
    let (mut cfg, existed) = match existing_text.as_deref() {
        Some(content) => (parse_ini(content, path_str, is_portable), true),
        None => (
            AppConfig {
                config_path: path_str,
                is_portable,
                ..AppConfig::default()
            },
            false,
        ),
    };

    let size_unchanged = clean_size
        .map(|sz| cfg.pip_sizes.get(canonical) == Some(&sz))
        .unwrap_or(true);
    let pos_unchanged = placement
        .map(|pos| cfg.pip_positions.get(canonical) == Some(&pos))
        .unwrap_or(true);
    if existed && size_unchanged && pos_unchanged {
        return Ok(());
    }

    if let Some(sz) = clean_size {
        cfg.pip_sizes.insert(canonical.to_string(), sz);
    }
    if let Some(pos) = placement {
        cfg.pip_positions.insert(canonical.to_string(), pos);
    }
    let _ = write_config_atomic_locked(path, is_portable, &mut cfg, existing_text.as_deref())?;
    Ok(())
}

#[cfg(test)]
fn update_pip_window_geometry_at(
    path: &Path,
    is_portable: bool,
    category: &str,
    size: Option<[u32; 2]>,
    placement: Option<PipPlacement>,
) -> AmeResult<()> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    update_pip_window_geometry_at_locked(path, is_portable, category, size, placement)
}

#[cfg(test)]
fn update_pip_window_size_at(
    path: &Path,
    is_portable: bool,
    category: &str,
    width: u32,
    height: u32,
) -> AmeResult<()> {
    update_pip_window_geometry_at(path, is_portable, category, Some([width, height]), None)
}

/// Atomically writes `Advanced-MIX-Editor.ini` via a serialized unique `.ini.tmp.<pid>.<seq>` file.
#[allow(dead_code)]
pub fn save_config(config: AppConfig) -> AmeResult<AppConfig> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    save_config_at_locked(&path, is_portable, config)
}

/// Saves `Advanced-MIX-Editor.ini` with cross-window revision guards and optional session isolation.
/// Returns `(authoritative_config, wrote_to_disk)`.
pub fn save_config_guarded(
    config: AppConfig,
    revision_counter: &AtomicU64,
    preserve_session: bool,
) -> AmeResult<(AppConfig, bool)> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    save_config_guarded_at_locked(&path, is_portable, config, revision_counter, preserve_session)
}

/// Reloads the live INI file under the write lock, updates `[Window]`, and saves atomically
/// without disturbing unrelated sections such as `[GameProfiles.*]` or `[SessionTab.*]`.
pub fn update_window_geometry(geom: WindowGeometry) -> AmeResult<()> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    update_window_geometry_at_locked(&path, is_portable, geom)
}

/// Reloads the live INI file under the write lock, updates `[Window]` (if provided) and the full
/// multi-window `[Session]` / `[SessionWindow.*]` sections without disturbing preferences or profiles.
pub fn update_session_state(
    window_geom: Option<WindowGeometry>,
    session: SessionState,
) -> AmeResult<()> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    update_session_state_at_locked(&path, is_portable, window_geom, session)
}

/// Reloads the live INI file under the write lock, updates `[PipSizes]` and `[PipPositions]`
/// for `category`, and saves atomically without overwriting unrelated configuration sections.
pub fn update_pip_window_geometry(
    category: &str,
    size: Option<[u32; 2]>,
    placement: Option<PipPlacement>,
) -> AmeResult<()> {
    let lock = CONFIG_WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let (path, is_portable) = resolve_config_location();
    update_pip_window_geometry_at_locked(&path, is_portable, category, size, placement)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_legacy_show_type_ini_fallback() {
        let ini = "[General]\nShowType=false\nShowTypeMix=true\n";
        let parsed = parse_ini(ini, "test.ini".to_string(), true);
        assert_eq!(parsed.prefs.show_type_disk, false);
        assert_eq!(parsed.prefs.show_type_mix, true);
        assert_eq!(parsed.prefs.show_type_map_pack, false);
        assert_eq!(parsed.prefs.show_type_bag, false);
        assert_eq!(parsed.prefs.new_tab_mode, "exeDir");
    }

    #[test]
    fn test_ini_roundtrip() {
        let cfg = AppConfig {
            config_path: r"C:\Apps\Advanced-MIX-Editor.ini".to_string(),
            is_portable: true,
            last_dir: r"C:\Games\RA2".to_string(),
            prefs: AppPrefs {
                show_type_disk: false,
                show_type_mix: true,
                show_type_map_pack: false,
                show_type_bag: true,
                show_id_hex: true,
                show_offset: true,
                show_checkboxes: true,
                show_inspector: false,
                inspector_width: Some(420),
                size_format: "bytes".to_string(),
                show_splash: false,
                confirm_disk_move: false,
                check_updates_on_startup: false,
                skipped_update_version: "v1.2.3".to_string(),
                last_update_check_ts: 1734272400000,
                single_instance_mode: "window".to_string(),
                session_restore_mode: "all".to_string(),
                new_tab_mode: "custom".to_string(),
                new_tab_custom_dir: r"D:\Mods\TS".to_string(),
                language: "zh-hant".to_string(),
                audio_volume: 65,
                audio_muted: true,
                audio_loop: true,
                audio_autoplay: true,
                video_subtitles: false,
                shp_auto_palette: false,
                shp_zoom: "2".to_string(),
                shp_bg_mode: "magenta".to_string(),
                shp_transparent_zero: true,
                shp_show_bbox: true,
                shp_thumbs_expanded: false,
                shp_pal_grid_expanded: true,
                shp_fps: 30,
                shp_loop: false,
                shp_remap_id: "cyan".to_string(),
                shp_shadow_mode: "composite".to_string(),
                shp_last_theatre: "sno".to_string(),
                shp_ed_zoom: "4".to_string(),
                shp_ed_bg_mode: "black".to_string(),
                shp_ed_transparent_zero: true,
                shp_ed_show_grid: true,
                shp_ed_show_crosshair: true,
                shp_ed_show_bbox: false,
                shp_ed_remap_id: "red".to_string(),
                shp_ed_shadow_mode: "shadowOnly".to_string(),
                shp_ed_fps: 10,
                shp_ed_loop: false,
                img_zoom_mode: "manual".to_string(),
                img_zoom: 2.5,
                img_alpha_only: true,
                img_transparent_zero: Some(false),
                img_protect_remap: true,
                img_apply_mode: Some("redmeanDither".to_string()),
                text_word_wrap: false,
                text_syntax_mode: "ini".to_string(),
                text_read_only: true,
                hex_read_only: false,
                vxl_bg_mode: "blue".to_string(),
                vxl_remap_id: "green".to_string(),
                vxl_view_mode: "normals".to_string(),
                vxl_normal_source: "computed".to_string(),
                vxl_use_vpl: false,
                vxl_auto_parts: false,
                vxl_show_shadow: false,
                vxl_show_axes: true,
                vxl_show_bbox: true,
                vxl_iso_grid: "ra2".to_string(),
                vxl_light_frame: "camera".to_string(),
                vxl_light_az: 135,
                vxl_light_el: -15,
                vxl_ambient: 20,
                vxl_diffuse: 90,
                vxl_specular: 55,
                vxl_ao_mode: "raycast".to_string(),
                vxl_ao_strength: 65,
                vxl_fps: 24,
                vxl_loop: false,
                vxl_interpolate_hva: false,
                csf_page_size: 250,
                csf_sort_mode: "conflicts".to_string(),
                csf_search_scope: "sound".to_string(),
                csf_case_sensitive: true,
                csf_regex: true,
                tmp_view_mode: "zdata".to_string(),
                tmp_zoom: "3".to_string(),
                tmp_bg_mode: "blue".to_string(),
                tmp_show_extra: false,
                tmp_show_grid: true,
                tmp_show_empty: true,
                tmp_grid_style: "light".to_string(),
                tmp_flat_cells: true,
                tmp_bond_selection: false,
                map_default_tab: "ini".to_string(),
                map_preview_mode: "terrain".to_string(),
                map_crop_mode: "full".to_string(),
                map_show_markers: false,
                map_show_lighting: false,
                map_show_overlays: false,
                map_show_smudges: false,
                map_show_objects: false,
                map_show_shadows: false,
                map_show_alpha_lights: false,
                map_bg_mode: "blue".to_string(),
                column_order: vec![
                    "name".to_string(),
                    "size".to_string(),
                    "type".to_string(),
                    "bogus".to_string(),
                    "size".to_string(),
                    "id".to_string(),
                    "offset".to_string(),
                    "modified".to_string(),
                ],
                last_dest_location: Some(Location::Dir {
                    path: r"C:\Games\RA2\Export".to_string(),
                }),
                dialog_prefs: BTreeMap::from([
                    ("mapPreview.maxWidth".to_string(), "1920".to_string()),
                    ("vxlTurntable.frames".to_string(), "32".to_string()),
                ]),
            },
            pip_positions: BTreeMap::new(),
            recent_locations: vec![
                Location::Dir {
                    path: r"C:\Games\RA2".to_string(),
                },
                Location::Mix {
                    root_path: r"C:\Games\RA2\ra2.mix".to_string(),
                    nested_chain: vec![],
                },
            ],
            search_history: vec![SearchHistoryItem {
                id: "h1".to_string(),
                query: "mtnk*.vxl; rules=1.ini".to_string(),
                use_regex: false,
                include_nested_mix: true,
                favorite: true,
                timestamp: 1700000000,
                scopes: vec![SearchScope::Dir {
                    path: r"C:\Games\RA2".to_string(),
                    recursive: true,
                    include_mixes: true,
                }],
            }],
            scope_presets: vec![ScopePresetItem {
                id: "p1".to_string(),
                name: "RA2 Core".to_string(),
                scopes: vec![SearchScope::Mix {
                    root_path: r"C:\Games\RA2\ra2.mix".to_string(),
                    nested_chain: vec![],
                    include_nested: true,
                }],
            }],
            game_profiles: vec![
                GameProfile {
                    id: "gp1".to_string(),
                    name: "YR Vanilla".to_string(),
                    path: r"C:\Games\RA2".to_string(),
                    game: "yr".to_string(),
                    is_mod: false,
                    source: "detected".to_string(),
                    favorite: true,
                },
                GameProfile {
                    id: "gp2".to_string(),
                    name: "Mental Omega".to_string(),
                    path: r"C:\Games\MentalOmega".to_string(),
                    game: "yr".to_string(),
                    is_mod: true,
                    source: "custom".to_string(),
                    favorite: false,
                },
            ],
            favorite_palettes: vec![
                FavoritePaletteEntry {
                    id: "fp1".to_string(),
                    alias: "unittem.pal".to_string(),
                    target: MediaTarget::Disk {
                        path: r"C:\Games\RA2\unittem.pal".to_string(),
                    },
                    profile_id: None,
                    game_tag: Some("yr".to_string()),
                },
                FavoritePaletteEntry {
                    id: "fp2".to_string(),
                    alias: "isotem.pal".to_string(),
                    target: MediaTarget::MixEntry {
                        root_path: r"C:\Games\RA2\ra2.mix".to_string(),
                        nested_chain: vec![],
                        entry_id: 0x12345678,
                        entry_name: "isotem.pal".to_string(),
                    },
                    profile_id: Some("gp1".to_string()),
                    game_tag: Some("ra2".to_string()),
                },
            ],
            window: Some(WindowGeometry {
                x: 120,
                y: 80,
                width: 1280,
                height: 760,
                maximized: true,
            }),
            session: SessionState {
                active_tab_index: 1,
                tabs: vec![
                    SavedTabSession {
                        pinned: true,
                        split_enabled: false,
                        split_ratio: 0.5,
                        active_pane_index: 0,
                        left_location: Location::Dir {
                            path: r"C:\Games\RA2".to_string(),
                        },
                        right_location: None,
                    },
                    SavedTabSession {
                        pinned: false,
                        split_enabled: true,
                        split_ratio: 0.42,
                        active_pane_index: 1,
                        left_location: Location::Mix {
                            root_path: r"C:\Games\RA2\ra2.mix".to_string(),
                            nested_chain: vec![],
                        },
                        right_location: Some(Location::Dir {
                            path: r"C:\Games\Mods".to_string(),
                        }),
                    },
                    SavedTabSession {
                        pinned: false,
                        split_enabled: true,
                        split_ratio: 0.55,
                        active_pane_index: 0,
                        left_location: Location::Bag {
                            parent: Box::new(Location::Dir {
                                path: r"C:\Games\RA2".to_string(),
                            }),
                            bag_name: "audio.bag".to_string(),
                            idx_name: "audio.idx".to_string(),
                        },
                        right_location: Some(Location::Bag {
                            parent: Box::new(Location::Mix {
                                root_path: r"C:\Games\RA2\ra2md.mix".to_string(),
                                nested_chain: vec![NestedMixStep {
                                    id: 0x11223344,
                                    name: "audiomd.mix".to_string(),
                                }],
                            }),
                            bag_name: "audiomd.bag".to_string(),
                            idx_name: "audiomd.idx".to_string(),
                        }),
                    },
                ],
                extra_windows: Vec::new(),
            },
            pip: PipConfig {
                limit_policy: "warn".to_string(),
                auto_pause_audio: false,
                video: 0,
                audio: -1,
                vxl: 3,
                hva_vpl: 5,
                shp: -1,
                tmp: 7,
                map: 3,
                image: 12,
                palette: 0,
                csf: 6,
                text: 9999,
                hex: 1,
                archive: 4,
                font: 5,
                tasks: 1,
            },
            pip_sizes: BTreeMap::from([
                ("audio".to_string(), [560, 360]),
                ("font".to_string(), [880, 660]),
                ("hva_vpl".to_string(), [820, 610]),
            ]),
            shortcuts: BTreeMap::from([
                ("open-mix".to_string(), "Ctrl+Shift+M".to_string()),
                ("close-tab".to_string(), String::new()),
            ]),
            revision: 0,
            stale_merged: false,
        };

        let text = serialize_ini(&cfg);
        assert!(text.contains("AudioVolume=65"));
        assert!(text.contains("CheckUpdatesOnStartup=false"));
        assert!(text.contains("SkippedUpdateVersion=v1.2.3"));
        assert!(text.contains("LastUpdateCheckTs=1734272400000"));
        assert!(text.contains("SingleInstanceMode=window"));
        assert!(text.contains("AudioMuted=true"));
        assert!(text.contains("AudioLoop=true"));
        assert!(text.contains("AudioAutoplay=true"));
        assert!(text.contains("VideoSubtitles=false"));
        assert!(text.contains("ShpAutoPalette=false"));
        assert!(text.contains("[Viewers]"));
        assert!(text.contains("ShpTransparentZero=true"));
        assert!(text.contains("ShpBgMode=magenta"));
        assert!(text.contains("ShpEdShowGrid=true"));
        assert!(text.contains("ImgZoom=2.5"));
        assert!(text.contains("ImgTransparentZero=false"));
        assert!(text.contains("ImgApplyMode=redmeanDither"));
        assert!(text.contains("TextWordWrap=false"));
        assert!(text.contains("TextSyntaxMode=ini"));
        assert!(text.contains("TextReadOnly=true"));
        assert!(text.contains("HexReadOnly=false"));
        assert!(text.contains("Font=5"));
        assert!(text.contains("[PipSizes]\nAudio=560x360\nFont=880x660\nHvaVpl=820x610\n"));
        assert!(text.contains("VxlBgMode=blue"));
        assert!(text.contains("VxlViewMode=normals"));
        assert!(text.contains("VxlAoMode=raycast"));
        assert!(text.contains("VxlInterpolateHva=false"));
        assert!(text.contains("CsfPageSize=250"));
        assert!(text.contains("CsfSortMode=conflicts"));
        assert!(text.contains("CsfSearchScope=sound"));
        assert!(text.contains("CsfCaseSensitive=true"));
        assert!(text.contains("CsfRegex=true"));
        assert!(text.contains("TmpViewMode=zdata"));
        assert!(text.contains("TmpZoom=3"));
        assert!(text.contains("TmpBgMode=blue"));
        assert!(text.contains("TmpShowExtra=false"));
        assert!(text.contains("TmpShowGrid=true"));
        assert!(text.contains("TmpShowEmpty=true"));
        assert!(text.contains("TmpGridStyle=light"));
        assert!(text.contains("TmpFlatCells=true"));
        assert!(text.contains("TmpBondSelection=false"));
        assert!(text.contains("MapDefaultTab=ini"));
        assert!(text.contains("MapPreviewMode=terrain"));
        assert!(text.contains("MapCropMode=full"));
        assert!(text.contains("MapShowMarkers=false"));
        assert!(text.contains("MapShowLighting=false"));
        assert!(text.contains("MapShowOverlays=false"));
        assert!(text.contains("MapShowSmudges=false"));
        assert!(text.contains("MapShowObjects=false"));
        assert!(text.contains("MapShowShadows=false"));
        assert!(text.contains("MapShowAlphaLights=false"));
        assert!(text.contains("MapBgMode=blue"));
        assert!(text.contains("[Pip]"));
        assert!(text.contains("Tmp=7"));
        assert!(text.contains("Map=3"));
        assert!(text.contains("LimitPolicy=warn"));
        assert!(text.contains("AutoPauseAudio=false"));
        assert!(text.contains("Video=0"));
        assert!(text.contains("Audio=-1"));
        assert!(text.contains("Text=9999"));
        assert!(text.contains("ColumnOrder=name,size,type,id,offset,modified"));
        assert!(text.contains("LeftKind=bag"));
        assert!(text.contains("LeftBagName=audio.bag"));
        assert!(text.contains("RightKind=bag"));
        assert!(text.contains("RightBagParentKind=mix"));

        let parsed = parse_ini(&text, cfg.config_path.clone(), true);
        assert_eq!(parsed.last_dir, cfg.last_dir);
        assert_eq!(parsed.prefs.show_type_disk, false);
        assert_eq!(parsed.prefs.show_type_mix, true);
        assert_eq!(parsed.prefs.show_type_map_pack, false);
        assert_eq!(parsed.prefs.show_type_bag, true);
        assert_eq!(parsed.prefs.new_tab_mode, "custom");
        assert_eq!(parsed.prefs.new_tab_custom_dir, r"D:\Mods\TS");
        assert_eq!(parsed.recent_locations.len(), 2);
        assert_eq!(parsed.prefs.show_offset, true);
        assert_eq!(parsed.prefs.show_checkboxes, true);
        assert_eq!(parsed.prefs.show_inspector, false);
        assert_eq!(parsed.prefs.inspector_width, Some(420));
        assert_eq!(parsed.prefs.size_format, "bytes");
        assert_eq!(parsed.prefs.show_splash, false);
        assert_eq!(parsed.prefs.confirm_disk_move, false);
        assert_eq!(parsed.prefs.check_updates_on_startup, false);
        assert_eq!(parsed.prefs.skipped_update_version, "v1.2.3");
        assert_eq!(parsed.prefs.last_update_check_ts, 1734272400000);
        assert_eq!(parsed.prefs.single_instance_mode, "window");
        assert_eq!(parsed.prefs.session_restore_mode, "all");
        assert_eq!(parsed.session.tabs[0].pinned, true);
        assert_eq!(parsed.session.tabs[1].pinned, false);
        assert_eq!(parsed.prefs.language, "zh-hant");
        assert_eq!(parsed.prefs.audio_volume, 65);
        assert_eq!(parsed.prefs.audio_muted, true);
        assert_eq!(parsed.prefs.audio_loop, true);
        assert_eq!(parsed.prefs.audio_autoplay, true);
        assert_eq!(parsed.prefs.video_subtitles, false);
        assert_eq!(parsed.prefs.shp_auto_palette, false);
        assert_eq!(parsed.prefs.shp_zoom, "2");
        assert_eq!(parsed.prefs.shp_bg_mode, "magenta");
        assert_eq!(parsed.prefs.shp_transparent_zero, true);
        assert_eq!(parsed.prefs.shp_show_bbox, true);
        assert_eq!(parsed.prefs.shp_thumbs_expanded, false);
        assert_eq!(parsed.prefs.shp_pal_grid_expanded, true);
        assert_eq!(parsed.prefs.shp_fps, 30);
        assert_eq!(parsed.prefs.shp_loop, false);
        assert_eq!(parsed.prefs.shp_remap_id, "cyan");
        assert_eq!(parsed.prefs.shp_shadow_mode, "composite");
        assert_eq!(parsed.prefs.shp_last_theatre, "sno");
        assert_eq!(parsed.prefs.shp_ed_zoom, "4");
        assert_eq!(parsed.prefs.shp_ed_bg_mode, "black");
        assert_eq!(parsed.prefs.shp_ed_transparent_zero, true);
        assert_eq!(parsed.prefs.shp_ed_show_grid, true);
        assert_eq!(parsed.prefs.shp_ed_show_crosshair, true);
        assert_eq!(parsed.prefs.shp_ed_show_bbox, false);
        assert_eq!(parsed.prefs.shp_ed_remap_id, "red");
        assert_eq!(parsed.prefs.shp_ed_shadow_mode, "shadowOnly");
        assert_eq!(parsed.prefs.shp_ed_fps, 10);
        assert_eq!(parsed.prefs.shp_ed_loop, false);
        assert_eq!(parsed.prefs.img_zoom_mode, "manual");
        assert!((parsed.prefs.img_zoom - 2.5).abs() < 1e-4);
        assert_eq!(parsed.prefs.img_alpha_only, true);
        assert_eq!(parsed.prefs.img_transparent_zero, Some(false));
        assert_eq!(parsed.prefs.img_protect_remap, true);
        assert_eq!(parsed.prefs.img_apply_mode.as_deref(), Some("redmeanDither"));
        assert_eq!(parsed.prefs.text_word_wrap, false);
        assert_eq!(parsed.prefs.text_syntax_mode, "ini");
        assert_eq!(parsed.prefs.text_read_only, true);
        assert_eq!(parsed.prefs.hex_read_only, false);
        assert_eq!(parsed.pip_sizes.get("Audio"), Some(&[560, 360]));
        assert_eq!(parsed.pip_sizes.get("Font"), Some(&[880, 660]));
        assert_eq!(parsed.pip_sizes.get("HvaVpl"), Some(&[820, 610]));
        assert_eq!(parsed.prefs.vxl_bg_mode, "blue");
        assert_eq!(parsed.prefs.vxl_remap_id, "green");
        assert_eq!(parsed.prefs.vxl_view_mode, "normals");
        assert_eq!(parsed.prefs.vxl_normal_source, "computed");
        assert_eq!(parsed.prefs.vxl_use_vpl, false);
        assert_eq!(parsed.prefs.vxl_auto_parts, false);
        assert_eq!(parsed.prefs.vxl_show_shadow, false);
        assert_eq!(parsed.prefs.vxl_show_axes, true);
        assert_eq!(parsed.prefs.vxl_show_bbox, true);
        assert_eq!(parsed.prefs.vxl_iso_grid, "ra2");
        assert_eq!(parsed.prefs.vxl_light_frame, "camera");
        assert_eq!(parsed.prefs.vxl_light_az, 135);
        assert_eq!(parsed.prefs.vxl_light_el, -15);
        assert_eq!(parsed.prefs.vxl_ambient, 20);
        assert_eq!(parsed.prefs.vxl_diffuse, 90);
        assert_eq!(parsed.prefs.vxl_specular, 55);
        assert_eq!(parsed.prefs.vxl_ao_mode, "raycast");
        assert_eq!(parsed.prefs.vxl_ao_strength, 65);
        assert_eq!(parsed.prefs.vxl_fps, 24);
        assert_eq!(parsed.prefs.vxl_loop, false);
        assert_eq!(parsed.prefs.vxl_interpolate_hva, false);
        assert_eq!(parsed.prefs.csf_page_size, 250);
        assert_eq!(parsed.prefs.csf_sort_mode, "conflicts");
        assert_eq!(parsed.prefs.csf_search_scope, "sound");
        assert_eq!(parsed.prefs.csf_case_sensitive, true);
        assert_eq!(parsed.prefs.csf_regex, true);
        assert_eq!(parsed.prefs.tmp_view_mode, "zdata");
        assert_eq!(parsed.prefs.tmp_zoom, "3");
        assert_eq!(parsed.prefs.tmp_bg_mode, "blue");
        assert_eq!(parsed.prefs.tmp_show_extra, false);
        assert_eq!(parsed.prefs.tmp_show_grid, true);
        assert_eq!(parsed.prefs.tmp_show_empty, true);
        assert_eq!(parsed.prefs.tmp_grid_style, "light");
        assert_eq!(parsed.prefs.tmp_flat_cells, true);
        assert_eq!(parsed.prefs.tmp_bond_selection, false);
        assert_eq!(parsed.prefs.map_default_tab, "ini");
        assert_eq!(parsed.prefs.map_preview_mode, "terrain");
        assert_eq!(parsed.prefs.map_crop_mode, "full");
        assert_eq!(parsed.prefs.map_show_markers, false);
        assert_eq!(parsed.prefs.map_show_lighting, false);
        assert_eq!(parsed.prefs.map_show_overlays, false);
        assert_eq!(parsed.prefs.map_show_smudges, false);
        assert_eq!(parsed.prefs.map_show_objects, false);
        assert_eq!(parsed.prefs.map_show_shadows, false);
        assert_eq!(parsed.prefs.map_show_alpha_lights, false);
        assert_eq!(parsed.prefs.map_bg_mode, "blue");
        assert_eq!(parsed.pip, cfg.pip);
        assert_eq!(
            parsed.prefs.column_order,
            vec!["name", "size", "type", "id", "offset", "modified"]
        );
        assert!(matches!(
            &parsed.prefs.last_dest_location,
            Some(Location::Dir { path }) if path == r"C:\Games\RA2\Export"
        ));
        assert_eq!(
            parsed.prefs.dialog_prefs.get("mapPreview.maxWidth").map(String::as_str),
            Some("1920")
        );
        assert_eq!(
            parsed.prefs.dialog_prefs.get("vxlTurntable.frames").map(String::as_str),
            Some("32")
        );

        // Missing Language, ShowInspector, Audio, [Viewers] & ColumnOrder prefs in INI must use exact defaults
        let minimal = parse_ini("[General]\nShowSplash=true\n", cfg.config_path.clone(), true);
        assert_eq!(minimal.prefs.language, "en");
        assert_eq!(minimal.prefs.confirm_disk_move, true);
        assert_eq!(minimal.prefs.check_updates_on_startup, true);
        assert_eq!(minimal.prefs.skipped_update_version, "");
        assert_eq!(minimal.prefs.last_update_check_ts, 0);
        assert_eq!(minimal.prefs.single_instance_mode, "tab");
        assert_eq!(minimal.prefs.show_inspector, true);
        assert_eq!(minimal.prefs.inspector_width, None);
        assert_eq!(minimal.prefs.audio_volume, 80);
        assert_eq!(minimal.prefs.audio_muted, false);
        assert_eq!(minimal.prefs.audio_loop, false);
        assert_eq!(minimal.prefs.audio_autoplay, false);
        assert_eq!(minimal.prefs.video_subtitles, true);
        assert_eq!(minimal.prefs.shp_auto_palette, true);
        assert_eq!(minimal.prefs.shp_zoom, "fit");
        assert_eq!(minimal.prefs.shp_bg_mode, "checker");
        assert_eq!(minimal.prefs.shp_transparent_zero, false);
        assert_eq!(minimal.prefs.shp_show_bbox, false);
        assert_eq!(minimal.prefs.shp_thumbs_expanded, true);
        assert_eq!(minimal.prefs.shp_pal_grid_expanded, false);
        assert_eq!(minimal.prefs.shp_fps, 15);
        assert_eq!(minimal.prefs.shp_loop, true);
        assert_eq!(minimal.prefs.shp_remap_id, "original");
        assert_eq!(minimal.prefs.shp_shadow_mode, "normal");
        assert_eq!(minimal.prefs.shp_last_theatre, "tem");
        assert_eq!(minimal.prefs.shp_ed_show_bbox, true);
        assert_eq!(minimal.prefs.shp_ed_transparent_zero, false);
        assert_eq!(minimal.prefs.img_zoom_mode, "fit");
        assert!((minimal.prefs.img_zoom - 1.0).abs() < 1e-4);
        assert_eq!(minimal.prefs.img_transparent_zero, None);
        assert_eq!(minimal.prefs.img_apply_mode, None);
        assert_eq!(minimal.prefs.text_word_wrap, true);
        assert_eq!(minimal.prefs.text_syntax_mode, "auto");
        assert_eq!(minimal.prefs.text_read_only, false);
        assert_eq!(minimal.prefs.hex_read_only, true);
        assert!(minimal.pip_sizes.is_empty());
        assert_eq!(minimal.prefs.vxl_bg_mode, "blue");
        assert_eq!(minimal.prefs.vxl_remap_id, "original");
        assert_eq!(minimal.prefs.vxl_view_mode, "color");
        assert_eq!(minimal.prefs.vxl_normal_source, "file");
        assert_eq!(minimal.prefs.vxl_use_vpl, true);
        assert_eq!(minimal.prefs.vxl_auto_parts, true);
        assert_eq!(minimal.prefs.vxl_show_shadow, true);
        assert_eq!(minimal.prefs.vxl_show_axes, false);
        assert_eq!(minimal.prefs.vxl_show_bbox, false);
        assert_eq!(minimal.prefs.vxl_iso_grid, "off");
        assert!(minimal.prefs.last_dest_location.is_none());
        assert!(minimal.prefs.dialog_prefs.is_empty());
        assert_eq!(minimal.prefs.vxl_light_frame, "camera");
        assert_eq!(minimal.prefs.vxl_light_az, 311);
        assert_eq!(minimal.prefs.vxl_light_el, 21);
        assert_eq!(minimal.prefs.vxl_ambient, 35);
        assert_eq!(minimal.prefs.vxl_diffuse, 75);
        assert_eq!(minimal.prefs.vxl_specular, 25);
        assert_eq!(minimal.prefs.vxl_ao_mode, "contact");
        assert_eq!(minimal.prefs.vxl_ao_strength, 40);
        assert_eq!(minimal.prefs.vxl_fps, 15);
        assert_eq!(minimal.prefs.vxl_loop, true);
        assert_eq!(minimal.prefs.vxl_interpolate_hva, true);
        assert_eq!(minimal.prefs.csf_page_size, 100);
        assert_eq!(minimal.prefs.csf_sort_mode, "binary");
        assert_eq!(minimal.prefs.csf_search_scope, "all");
        assert_eq!(minimal.prefs.csf_case_sensitive, false);
        assert_eq!(minimal.prefs.csf_regex, false);
        assert_eq!(minimal.prefs.tmp_view_mode, "normal");
        assert_eq!(minimal.prefs.tmp_zoom, "fit");
        assert_eq!(minimal.prefs.tmp_bg_mode, "checker");
        assert_eq!(minimal.prefs.tmp_show_extra, true);
        assert_eq!(minimal.prefs.tmp_show_grid, false);
        assert_eq!(minimal.prefs.tmp_show_empty, false);
        assert_eq!(minimal.prefs.tmp_grid_style, "none");
        assert_eq!(minimal.prefs.tmp_flat_cells, false);
        assert_eq!(minimal.prefs.tmp_bond_selection, true);
        assert_eq!(minimal.prefs.map_default_tab, "preview");
        assert_eq!(minimal.prefs.map_preview_mode, "auto");
        assert_eq!(minimal.prefs.map_crop_mode, "local");
        assert_eq!(minimal.prefs.map_show_markers, true);
        assert_eq!(minimal.prefs.map_show_lighting, true);
        assert_eq!(minimal.prefs.map_show_overlays, true);
        assert_eq!(minimal.prefs.map_show_smudges, true);
        assert_eq!(minimal.prefs.map_show_objects, true);
        assert_eq!(minimal.prefs.map_show_shadows, true);
        assert_eq!(minimal.prefs.map_show_alpha_lights, true);
        assert_eq!(minimal.prefs.map_bg_mode, "black");
        assert_eq!(minimal.pip.tmp, 4);
        assert_eq!(minimal.pip.map, 2);
        assert_eq!(minimal.pip.font, 2);
        assert_eq!(minimal.pip, PipConfig::default());

        // Bogus [Viewers] values must sanitize safely to defaults/bounds
        let bogus = parse_ini(
            "[General]\nSingleInstanceMode=bogus\n\n[Viewers]\nShpZoom=999\nShpBgMode=neon\nShpFps=144\nShpRemapId=gold\nShpShadowMode=weird\nShpLastTheatre=mars\nImgZoom=999\nImgTransparentZero=auto\nImgApplyMode=bogus\nTextWordWrap=maybe\nTextSyntaxMode=xml\nTextReadOnly=maybe\nHexReadOnly=maybe\nVxlBgMode=neon\nVxlRemapId=gold\nVxlViewMode=wire\nVxlNormalSource=magic\nVxlIsoGrid=hex\nVxlLightFrame=mars\nVxlLightAz=999\nVxlLightEl=-200\nVxlAmbient=250\nVxlDiffuse=250\nVxlSpecular=250\nVxlAoMode=ultra\nVxlAoStrength=250\nVxlFps=0\nCsfPageSize=777\nCsfSortMode=random\nCsfSearchScope=everywhere\nCsfCaseSensitive=maybe\nCsfRegex=nope\nTmpViewMode=wireframe\nTmpZoom=99\nTmpBgMode=neon\nTmpShowExtra=maybe\nTmpShowGrid=maybe\nTmpShowEmpty=maybe\nTmpGridStyle=rainbow\nTmpFlatCells=maybe\nTmpBondSelection=maybe\nMapDefaultTab=hex\nMapPreviewMode=satellite\nMapCropMode=zoom\nMapShowMarkers=maybe\nMapShowLighting=maybe\nMapShowOverlays=maybe\nMapShowSmudges=maybe\nMapShowObjects=maybe\nMapShowShadows=maybe\nMapShowAlphaLights=maybe\nMapBgMode=neon\n\n[Pip]\nLimitPolicy=invalid\nAutoPauseAudio=maybe\nVideo=-42\nAudio=50000\nVxl=0\nHvaVpl=notanumber\nShp=-1\nTmp=-9\nMap=99999\nFont=-5\n",
            cfg.config_path.clone(),
            true,
        );
        assert_eq!(bogus.prefs.single_instance_mode, "tab");
        assert_eq!(bogus.prefs.text_word_wrap, true);
        assert_eq!(bogus.prefs.text_syntax_mode, "auto");
        assert_eq!(bogus.prefs.text_read_only, false);
        assert_eq!(bogus.prefs.hex_read_only, true);
        assert_eq!(bogus.pip.limit_policy, "replaceOldest");
        assert_eq!(bogus.pip.auto_pause_audio, true);
        assert_eq!(bogus.pip.video, -1);
        assert_eq!(bogus.pip.audio, 9999);
        assert_eq!(bogus.pip.vxl, 0);
        assert_eq!(bogus.pip.hva_vpl, 2);
        assert_eq!(bogus.pip.shp, -1);
        assert_eq!(bogus.pip.tmp, -1);
        assert_eq!(bogus.pip.map, 9999);
        assert_eq!(bogus.pip.font, -1);
        assert_eq!(bogus.prefs.map_default_tab, "preview");
        assert_eq!(bogus.prefs.map_preview_mode, "auto");
        assert_eq!(bogus.prefs.map_crop_mode, "local");
        assert_eq!(bogus.prefs.map_show_markers, true);
        assert_eq!(bogus.prefs.map_show_lighting, true);
        assert_eq!(bogus.prefs.map_show_overlays, true);
        assert_eq!(bogus.prefs.map_show_smudges, true);
        assert_eq!(bogus.prefs.map_show_objects, true);
        assert_eq!(bogus.prefs.map_show_shadows, true);
        assert_eq!(bogus.prefs.map_show_alpha_lights, true);
        assert_eq!(bogus.prefs.map_bg_mode, "black");
        assert_eq!(bogus.prefs.tmp_view_mode, "normal");
        assert_eq!(bogus.prefs.tmp_zoom, "fit");
        assert_eq!(sanitize_tmp_zoom("5"), "fit");
        assert_eq!(sanitize_tmp_zoom("7"), "fit");
        assert_eq!(bogus.prefs.tmp_bg_mode, "checker");
        assert_eq!(bogus.prefs.tmp_show_extra, true);
        assert_eq!(bogus.prefs.tmp_show_grid, false);
        assert_eq!(bogus.prefs.tmp_show_empty, false);
        assert_eq!(bogus.prefs.tmp_grid_style, "none");
        assert_eq!(bogus.prefs.tmp_flat_cells, false);
        assert_eq!(bogus.prefs.tmp_bond_selection, true);
        assert_eq!(sanitize_tmp_view_mode("placeholders"), "placeholders");
        assert_eq!(sanitize_tmp_view_mode("depth_audit"), "depth_audit");
        assert_eq!(sanitize_tmp_view_mode(" DEPTH_AUDIT "), "depth_audit");
        assert_eq!(sanitize_tmp_view_mode("extra_only"), "normal");
        assert_eq!(bogus.prefs.csf_page_size, 100);
        assert_eq!(bogus.prefs.csf_sort_mode, "binary");
        assert_eq!(bogus.prefs.csf_search_scope, "all");
        assert_eq!(bogus.prefs.csf_case_sensitive, false);
        assert_eq!(bogus.prefs.csf_regex, false);
        assert_eq!(bogus.prefs.vxl_bg_mode, "blue");
        assert_eq!(bogus.prefs.vxl_remap_id, "original");
        assert_eq!(bogus.prefs.vxl_view_mode, "color");
        assert_eq!(bogus.prefs.vxl_normal_source, "file");
        assert_eq!(bogus.prefs.vxl_iso_grid, "off");
        assert_eq!(bogus.prefs.vxl_light_frame, "camera");
        assert_eq!(bogus.prefs.vxl_light_az, 360);
        assert_eq!(bogus.prefs.vxl_light_el, -90);
        assert_eq!(bogus.prefs.vxl_ambient, 100);
        assert_eq!(bogus.prefs.vxl_diffuse, 100);
        assert_eq!(bogus.prefs.vxl_specular, 100);
        assert_eq!(bogus.prefs.vxl_ao_mode, "contact");
        assert_eq!(bogus.prefs.vxl_ao_strength, 100);
        assert_eq!(bogus.prefs.vxl_fps, 1);
        assert_eq!(bogus.prefs.shp_zoom, "fit");
        assert_eq!(bogus.prefs.shp_bg_mode, "checker");
        assert_eq!(sanitize_bg_mode("blue"), "blue");
        assert_eq!(sanitize_bg_mode("BLUE"), "blue");
        assert_eq!(bogus.prefs.shp_fps, 15);
        assert_eq!(bogus.prefs.shp_remap_id, "original");
        assert_eq!(bogus.prefs.shp_shadow_mode, "normal");
        assert_eq!(bogus.prefs.shp_last_theatre, "tem");
        assert!((bogus.prefs.img_zoom - 16.0).abs() < 1e-4);
        assert_eq!(bogus.prefs.img_transparent_zero, None);
        assert_eq!(bogus.prefs.img_apply_mode, None);
        assert!(minimal.prefs.column_order.is_empty());
        assert_eq!(minimal.window, None);
        assert!(minimal.session.tabs.is_empty());

        assert_eq!(parsed.search_history.len(), 1);
        assert_eq!(parsed.search_history[0].query, "mtnk*.vxl; rules=1.ini");
        assert_eq!(parsed.search_history[0].favorite, true);
        assert_eq!(parsed.scope_presets.len(), 1);
        assert_eq!(parsed.scope_presets[0].name, "RA2 Core");
        assert_eq!(parsed.game_profiles.len(), 2);
        assert_eq!(parsed.game_profiles[0].name, "YR Vanilla");
        assert_eq!(parsed.game_profiles[0].favorite, true);
        assert_eq!(parsed.game_profiles[1].is_mod, true);
        assert_eq!(parsed.game_profiles[1].game, "yr");
        assert_eq!(parsed.favorite_palettes.len(), 2);
        assert_eq!(parsed.favorite_palettes[0].alias, "unittem.pal");
        assert_eq!(parsed.favorite_palettes[0].profile_id, None);
        assert_eq!(parsed.favorite_palettes[1].profile_id.as_deref(), Some("gp1"));
        assert_eq!(parsed.favorite_palettes[1].game_tag.as_deref(), Some("ra2"));
        assert_eq!(parsed.window, cfg.window);
        assert_eq!(parsed.session.active_tab_index, 1);
        assert_eq!(parsed.session.tabs.len(), 3);
        assert_eq!(parsed.session.tabs[0].split_enabled, false);
        assert_eq!(parsed.session.tabs[0].right_location, None);
        assert_eq!(parsed.session.tabs[1].split_enabled, true);
        assert!((parsed.session.tabs[1].split_ratio - 0.42).abs() < 1e-4);
        assert_eq!(parsed.session.tabs[1].active_pane_index, 1);
        assert_eq!(parsed.session.tabs[1].left_location, cfg.session.tabs[1].left_location);
        assert_eq!(parsed.session.tabs[1].right_location, cfg.session.tabs[1].right_location);
        assert_eq!(parsed.session.tabs[2].left_location, cfg.session.tabs[2].left_location);
        assert_eq!(parsed.session.tabs[2].right_location, cfg.session.tabs[2].right_location);
    }

    #[test]
    fn test_favorite_builtin_palette_ini_roundtrip() {
        let mut cfg = AppConfig::default();
        cfg.config_path = r"C:\Temp\Advanced-MIX-Editor.ini".to_string();
        cfg.favorite_palettes = vec![
            FavoritePaletteEntry {
                id: "builtin:ts/isotem.pal".to_string(),
                alias: "isotem.pal".to_string(),
                target: MediaTarget::BuiltinPalette {
                    id: "ts/isotem.pal".to_string(),
                },
                profile_id: None,
                game_tag: Some("TS".to_string()),
            },
            FavoritePaletteEntry {
                id: "builtin:yr/isolun.pal".to_string(),
                alias: String::new(),
                target: MediaTarget::BuiltinPalette {
                    id: "yr/isolun.pal".to_string(),
                },
                profile_id: None,
                game_tag: Some("YR".to_string()),
            },
        ];

        let serialized = serialize_ini(&cfg);
        assert!(serialized.contains("\"kind\":\"builtinPalette\""));
        assert!(serialized.contains("\"id\":\"ts/isotem.pal\""));

        let reparsed = parse_ini(&serialized, cfg.config_path.clone(), true);
        assert_eq!(reparsed.favorite_palettes.len(), 2);
        assert_eq!(reparsed.favorite_palettes[0].id, "builtin:ts/isotem.pal");
        assert_eq!(reparsed.favorite_palettes[0].alias, "isotem.pal");
        assert_eq!(
            reparsed.favorite_palettes[0].target,
            MediaTarget::BuiltinPalette {
                id: "ts/isotem.pal".to_string()
            }
        );
        assert_eq!(reparsed.favorite_palettes[0].game_tag.as_deref(), Some("TS"));
        // Blank alias falls back to the built-in palette filename component
        assert_eq!(reparsed.favorite_palettes[1].alias, "isolun.pal");
        assert_eq!(
            reparsed.favorite_palettes[1].target,
            MediaTarget::BuiltinPalette {
                id: "yr/isolun.pal".to_string()
            }
        );
    }

    #[test]
    fn test_pip_sizes_roundtrip_bogus_rejection_and_non_destructive_update() {
        let parsed_bogus = parse_ini(
            "[PipSizes]\n\
             audio=640X400\n\
             HvaVpl=99999x100\n\
             UnknownCat=500x400\n\
             Video=0x500\n\
             Shp=500x0\n\
             Tmp=not_a_size\n\
             Map=400x300x200\n\
             Hex=-500x400\n\
             Text=200x120\n",
            r"C:\Temp\Advanced-MIX-Editor.ini".to_string(),
            true,
        );
        assert_eq!(parsed_bogus.pip_sizes.len(), 3);
        assert_eq!(parsed_bogus.pip_sizes.get("Audio"), Some(&[640, 400]));
        assert_eq!(
            parsed_bogus.pip_sizes.get("HvaVpl"),
            Some(&[PIP_SIZE_MAX_WIDTH, PIP_SIZE_MIN_HEIGHT])
        );
        assert_eq!(
            parsed_bogus.pip_sizes.get("Text"),
            Some(&[PIP_SIZE_MIN_WIDTH, PIP_SIZE_MIN_HEIGHT])
        );
        assert_eq!(
            lookup_pip_window_size(&parsed_bogus.pip_sizes, "hvaVpl"),
            Some([PIP_SIZE_MAX_WIDTH, PIP_SIZE_MIN_HEIGHT])
        );

        let stamp = CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "ame-pip-sizes-test-{}-{}",
            std::process::id(),
            stamp
        ));
        let ini_path = dir.join("Advanced-MIX-Editor.ini");

        let mut initial = AppConfig::default();
        initial.last_dir = r"C:\Games\YR".to_string();
        initial.prefs.language = "es".to_string();
        initial.prefs.text_word_wrap = false;
        initial.prefs.hex_read_only = false;
        initial.game_profiles.push(GameProfile {
            id: "yr1".to_string(),
            name: "Yuri's Revenge".to_string(),
            path: r"C:\Games\YR".to_string(),
            game: "yr".to_string(),
            is_mod: false,
            source: "custom".to_string(),
            favorite: true,
        });
        initial.search_history.push(SearchHistoryItem {
            id: "sh1".to_string(),
            query: "*.aud".to_string(),
            use_regex: false,
            include_nested_mix: true,
            favorite: false,
            timestamp: 123456,
            scopes: vec![],
        });
        initial.favorite_palettes.push(FavoritePaletteEntry {
            id: "builtin:ra2/unittem.pal".to_string(),
            alias: "unittem.pal".to_string(),
            target: MediaTarget::BuiltinPalette {
                id: "ra2/unittem.pal".to_string(),
            },
            profile_id: None,
            game_tag: Some("RA2".to_string()),
        });
        initial.session.active_tab_index = 0;
        initial.session.tabs.push(SavedTabSession {
            pinned: false,
            split_enabled: true,
            split_ratio: 0.45,
            active_pane_index: 1,
            left_location: Location::Dir {
                path: r"C:\Games\YR".to_string(),
            },
            right_location: Some(Location::Dir {
                path: r"C:\Games\Mods".to_string(),
            }),
        });

        save_config_at(&ini_path, true, initial.clone()).expect("initial save");

        update_pip_window_size_at(&ini_path, true, "audio", 560, 360).expect("save audio size");
        update_pip_window_size_at(&ini_path, true, "hvaVpl", 10000, 120).expect("save hvavpl size");
        update_pip_window_size_at(&ini_path, true, "bogus", 500, 400).expect("ignore bogus");
        update_pip_window_size_at(&ini_path, true, "video", 0, 400).expect("ignore zero");

        let raw_after = fs::read_to_string(&ini_path).expect("read updated ini");
        let audio_pos = raw_after.find("Audio=560x360").expect("audio entry");
        let hva_pos = raw_after.find("HvaVpl=7680x240").expect("hvavpl entry");
        assert!(audio_pos < hva_pos);

        let reloaded = parse_ini(&raw_after, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(reloaded.pip_sizes.len(), 2);
        assert_eq!(reloaded.pip_sizes.get("Audio"), Some(&[560, 360]));
        assert_eq!(reloaded.pip_sizes.get("HvaVpl"), Some(&[7680, 240]));
        assert_eq!(reloaded.last_dir, initial.last_dir);
        assert_eq!(reloaded.prefs.language, "es");
        assert_eq!(reloaded.prefs.text_word_wrap, false);
        assert_eq!(reloaded.prefs.hex_read_only, false);
        assert_eq!(reloaded.game_profiles.len(), 1);
        assert_eq!(reloaded.game_profiles[0].id, "yr1");
        assert_eq!(reloaded.search_history.len(), 1);
        assert_eq!(reloaded.search_history[0].query, "*.aud");
        assert_eq!(reloaded.favorite_palettes.len(), 1);
        assert_eq!(reloaded.favorite_palettes[0].id, "builtin:ra2/unittem.pal");
        assert_eq!(reloaded.session.tabs.len(), 1);
        assert!(reloaded.session.tabs[0].split_enabled);

        // Saving explorer config without pip_sizes must preserve previously persisted [PipSizes].
        let mut explorer_save = initial.clone();
        explorer_save.prefs.language = "fr".to_string();
        explorer_save.pip_sizes.clear();
        let saved_explorer = save_config_at(&ini_path, true, explorer_save).expect("explorer save");
        assert_eq!(saved_explorer.pip_sizes.get("Audio"), Some(&[560, 360]));
        assert_eq!(saved_explorer.pip_sizes.get("HvaVpl"), Some(&[7680, 240]));
        assert_eq!(saved_explorer.prefs.language, "fr");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_pip_geometry_position_and_maximized_round_trip() {
        let dir = std::env::temp_dir().join(format!(
            "ame-pip-geom-test-{}-{}",
            std::process::id(),
            CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let ini_path = dir.join(INI_FILE_NAME);

        let base = AppConfig::default();
        save_config_at(&ini_path, true, base.clone()).expect("initial save");

        let left_monitor_pos = PipPlacement {
            x: -1280,
            y: 80,
            maximized: false,
        };
        let max_pos = PipPlacement {
            x: 240,
            y: 120,
            maximized: true,
        };
        update_pip_window_geometry_at(&ini_path, true, "tmp", Some([1180, 820]), Some(left_monitor_pos))
            .expect("save tmp geometry");
        update_pip_window_geometry_at(&ini_path, true, "map", Some([960, 720]), Some(max_pos))
            .expect("save map geometry");

        let raw = fs::read_to_string(&ini_path).expect("read ini");
        assert!(raw.contains("[PipSizes]"));
        assert!(raw.contains("Tmp=1180x820"));
        assert!(raw.contains("Map=960x720"));
        assert!(raw.contains("[PipPositions]"));
        assert!(raw.contains("Tmp=-1280,80"));
        assert!(raw.contains("Map=240,120,maximized"));

        let parsed = parse_ini(&raw, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(lookup_pip_window_size(&parsed.pip_sizes, "tmp"), Some([1180, 820]));
        assert_eq!(lookup_pip_window_position(&parsed.pip_positions, "tmp"), Some(left_monitor_pos));
        assert_eq!(lookup_pip_window_position(&parsed.pip_positions, "map"), Some(max_pos));

        // Invalid lines in [PipPositions] are ignored without discarding valid entries.
        let with_invalid = format!("{}\nAudio=bad,value\nHex=10,20,unknown\n", raw);
        let parsed_invalid = parse_ini(&with_invalid, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(parsed_invalid.pip_positions.len(), 2);

        // Explorer save with empty maps preserves previously persisted [PipPositions].
        let mut explorer_save = base;
        explorer_save.pip_sizes.clear();
        explorer_save.pip_positions.clear();
        let merged = save_config_at(&ini_path, true, explorer_save).expect("explorer save");
        assert_eq!(merged.pip_positions.get("Tmp"), Some(&left_monitor_pos));
        assert_eq!(merged.pip_positions.get("Map"), Some(&max_pos));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_vxl_bbox_last_dest_dialog_prefs_and_legacy_map_mode() {
        let dir = std::env::temp_dir().join(format!(
            "ame-prefs-ext-test-{}-{}",
            std::process::id(),
            CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let ini_path = dir.join(INI_FILE_NAME);

        // Legacy minimap and hd_terrain values both coerce cleanly to "terrain".
        let legacy = parse_ini(
            "[Viewers]\nVxlShowAxes=false\nVxlShowBbox=true\nMapPreviewMode=minimap\n",
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(legacy.prefs.vxl_show_axes, false);
        assert_eq!(legacy.prefs.vxl_show_bbox, true);
        assert_eq!(legacy.prefs.map_preview_mode, "terrain");

        let hd_alias = parse_ini(
            "[Viewers]\nMapPreviewMode=hd_terrain\n",
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(hd_alias.prefs.map_preview_mode, "terrain");

        // Mix LastDestLocation round-trips cleanly while preserving unrelated sections.
        let mut cfg = AppConfig::default();
        cfg.last_dir = r"C:\Games\YR".to_string();
        cfg.prefs.vxl_show_bbox = true;
        cfg.prefs.vxl_show_axes = false;
        cfg.prefs.last_dest_location = Some(Location::Mix {
            root_path: r"C:\Games\YR\ra2md.mix".to_string(),
            nested_chain: vec![NestedMixStep {
                id: 0x01020304,
                name: "localmd.mix".to_string(),
            }],
        });
        cfg.prefs
            .dialog_prefs
            .insert("vxlTurntable.frames".to_string(), "36".to_string());
        cfg.prefs
            .dialog_prefs
            .insert("mapPreview.maxWidth".to_string(), "2560".to_string());
        // Unsafe key is stripped during save sanitization; oversized value is clamped to 512 chars.
        cfg.prefs
            .dialog_prefs
            .insert("bad key=x".to_string(), "ignored".to_string());
        cfg.prefs
            .dialog_prefs
            .insert("long.val".to_string(), "a".repeat(600));
        cfg.pip_sizes.insert("Audio".to_string(), [540, 380]);
        cfg.session.tabs.push(SavedTabSession {
            pinned: false,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Dir {
                path: r"C:\Games\YR".to_string(),
            },
            right_location: None,
        });

        let saved = save_config_at(&ini_path, true, cfg).expect("save extended config");
        assert!(saved.prefs.dialog_prefs.get("bad key=x").is_none());
        assert_eq!(
            saved.prefs.dialog_prefs.get("long.val").map(|s| s.len()),
            Some(MAX_DIALOG_PREF_VALUE_LEN)
        );

        let raw = fs::read_to_string(&ini_path).expect("read ini");
        assert!(raw.contains("VxlShowBbox=true"));
        assert!(raw.contains("LastDestLocation="));
        assert!(raw.contains("[DialogPrefs]"));
        assert!(raw.contains("vxlTurntable.frames=36"));
        assert!(raw.contains("[PipSizes]\nAudio=540x380"));
        assert!(raw.contains("[Session]"));

        let reloaded = parse_ini(&raw, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(reloaded.prefs.vxl_show_bbox, true);
        assert_eq!(reloaded.prefs.vxl_show_axes, false);
        assert!(matches!(
            &reloaded.prefs.last_dest_location,
            Some(Location::Mix { root_path, nested_chain })
                if root_path == r"C:\Games\YR\ra2md.mix"
                    && nested_chain.len() == 1
                    && nested_chain[0].name == "localmd.mix"
        ));
        assert_eq!(
            reloaded.prefs.dialog_prefs.get("mapPreview.maxWidth").map(String::as_str),
            Some("2560")
        );
        assert_eq!(reloaded.session.tabs.len(), 1);
        assert_eq!(reloaded.pip_sizes.get("Audio"), Some(&[540, 380]));

        // Bag locations are rejected both on parse and on save.
        let bag_loc = Location::Bag {
            parent: Box::new(Location::Dir {
                path: r"C:\Games\YR".to_string(),
            }),
            bag_name: "audio.bag".to_string(),
            idx_name: "audio.idx".to_string(),
        };
        let bag_json = serde_json::to_string(&bag_loc).expect("serialize bag loc");
        let parsed_bag = parse_ini(
            &format!("[General]\nLastDestLocation={}\n", bag_json),
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert!(parsed_bag.prefs.last_dest_location.is_none());

        let mut cfg_with_bag = reloaded;
        cfg_with_bag.prefs.last_dest_location = Some(bag_loc);
        let saved_bag = save_config_at(&ini_path, true, cfg_with_bag).expect("save rejects bag");
        assert!(saved_bag.prefs.last_dest_location.is_none());

        // [DialogPrefs] enforces the 256-entry cap cleanly.
        let mut many_lines = String::from("[DialogPrefs]\n");
        for i in 0..300 {
            many_lines.push_str(&format!("group.key_{:03}=val_{}\n", i, i));
        }
        let capped = parse_ini(&many_lines, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(capped.prefs.dialog_prefs.len(), MAX_DIALOG_PREFS);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_shortcuts_ini_roundtrip_sanitization_and_default() {
        // Default config and INI without [Shortcuts] both yield an empty map.
        let empty_default = AppConfig::default();
        assert!(empty_default.shortcuts.is_empty());
        let default_ini = serialize_ini(&empty_default);
        assert!(!default_ini.contains("[Shortcuts]"));

        let parsed_missing = parse_ini(
            "[General]\nLanguage=en\n",
            r"C:\Temp\Advanced-MIX-Editor.ini".to_string(),
            true,
        );
        assert!(parsed_missing.shortcuts.is_empty());

        // Round-trip valid custom bindings, explicit unbind (empty string), and sanitization.
        let mut cfg = AppConfig::default();
        cfg.shortcuts
            .insert("open-mix".to_string(), "Ctrl+Shift+M".to_string());
        cfg.shortcuts
            .insert("toggle-split".to_string(), "Alt+Backslash".to_string());
        cfg.shortcuts
            .insert("close-tab".to_string(), String::new());
        cfg.shortcuts
            .insert("palette-prev".to_string(), "Ctrl+[\t\r\n".to_string());
        cfg.shortcuts
            .insert("bad key=1".to_string(), "Ctrl+K".to_string());
        cfg.shortcuts
            .insert("".to_string(), "Ctrl+Q".to_string());
        cfg.shortcuts
            .insert("a".repeat(65), "Ctrl+Z".to_string());
        cfg.shortcuts
            .insert("long-combo".to_string(), "X".repeat(90));

        let serialized = serialize_ini(&cfg);
        assert!(serialized.contains("\n[Shortcuts]\n"));
        assert!(serialized.contains("close-tab=\n"));
        assert!(serialized.contains("open-mix=Ctrl+Shift+M\n"));
        assert!(serialized.contains("palette-prev=Ctrl+[\n"));
        assert!(serialized.contains("toggle-split=Alt+Backslash\n"));
        assert!(!serialized.contains("bad key=1"));
        assert!(!serialized.contains(&"a".repeat(65)));

        let parsed = parse_ini(&serialized, r"C:\Temp\Advanced-MIX-Editor.ini".to_string(), true);
        assert_eq!(parsed.shortcuts.len(), 5);
        assert_eq!(
            parsed.shortcuts.get("open-mix").map(String::as_str),
            Some("Ctrl+Shift+M")
        );
        assert_eq!(
            parsed.shortcuts.get("toggle-split").map(String::as_str),
            Some("Alt+Backslash")
        );
        assert_eq!(
            parsed.shortcuts.get("close-tab").map(String::as_str),
            Some("")
        );
        assert_eq!(
            parsed.shortcuts.get("palette-prev").map(String::as_str),
            Some("Ctrl+[")
        );
        assert_eq!(
            parsed.shortcuts.get("long-combo").map(|s| s.len()),
            Some(MAX_SHORTCUT_VALUE_LEN)
        );

        // Parsing manually edited INI strips invalid keys and control characters.
        let manual_ini = "[Shortcuts]\n\
            new-tab = Ctrl+Alt+T\n\
            delete=\n\
            invalid key=Ctrl+J\n\
            weird$key=Ctrl+K\n\
            ctrl-char=Ctrl+A\x07\x1B\n";
        let manual_parsed = parse_ini(
            manual_ini,
            r"C:\Temp\Advanced-MIX-Editor.ini".to_string(),
            true,
        );
        assert_eq!(manual_parsed.shortcuts.len(), 3);
        assert_eq!(
            manual_parsed.shortcuts.get("new-tab").map(String::as_str),
            Some("Ctrl+Alt+T")
        );
        assert_eq!(
            manual_parsed.shortcuts.get("delete").map(String::as_str),
            Some("")
        );
        assert_eq!(
            manual_parsed.shortcuts.get("ctrl-char").map(String::as_str),
            Some("Ctrl+A")
        );

        // Atomic disk save & PiP geometry update preserve [Shortcuts] cleanly.
        let dir = std::env::temp_dir().join(format!(
            "ame-shortcuts-test-{}-{}",
            std::process::id(),
            CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let ini_path = dir.join(INI_FILE_NAME);
        let saved = save_config_at(&ini_path, true, cfg).expect("save shortcuts config");
        assert_eq!(saved.shortcuts.len(), 5);
        assert_eq!(
            saved.shortcuts.get("open-mix").map(String::as_str),
            Some("Ctrl+Shift+M")
        );
        update_pip_window_size_at(&ini_path, true, "audio", 600, 380).expect("pip resize");
        let after_pip = parse_ini(
            &fs::read_to_string(&ini_path).expect("read ini"),
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(
            after_pip.shortcuts.get("open-mix").map(String::as_str),
            Some("Ctrl+Shift+M")
        );
        assert_eq!(
            after_pip.shortcuts.get("close-tab").map(String::as_str),
            Some("")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_tasks_pip_category_normalization_and_geometry_roundtrip() {
        assert_eq!(normalize_pip_size_category("tasks"), Some("Tasks"));
        assert_eq!(normalize_pip_size_category("Tasks"), Some("Tasks"));
        assert_eq!(normalize_pip_size_category("  TASKS  "), Some("Tasks"));

        let dir = std::env::temp_dir().join(format!(
            "ame-tasks-pip-test-{}-{}",
            std::process::id(),
            CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let ini_path = dir.join(INI_FILE_NAME);

        let base = AppConfig::default();
        assert_eq!(base.pip.tasks, 1);
        save_config_at(&ini_path, true, base).expect("save base config");

        let pos = PipPlacement {
            x: 160,
            y: 90,
            maximized: false,
        };
        update_pip_window_geometry_at(&ini_path, true, "tasks", Some([440, 540]), Some(pos))
            .expect("save tasks pip geometry");

        let raw = fs::read_to_string(&ini_path).expect("read ini");
        assert!(raw.contains("Tasks=440x540"));
        assert!(raw.contains("Tasks=160,90"));

        let parsed = parse_ini(&raw, ini_path.to_string_lossy().to_string(), true);
        assert_eq!(lookup_pip_window_size(&parsed.pip_sizes, "tasks"), Some([440, 540]));
        assert_eq!(lookup_pip_window_position(&parsed.pip_positions, "tasks"), Some(pos));
        assert_eq!(parsed.pip.tasks, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cross_window_guarded_save_prevents_stale_profile_wipe_and_session_clobber() {
        let dir = std::env::temp_dir().join(format!(
            "ame-xwin-config-test-{}-{}",
            std::process::id(),
            CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let ini_path = dir.join(INI_FILE_NAME);
        let rev = AtomicU64::new(1);

        let primary_tab = SavedTabSession {
            pinned: false,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Dir {
                path: r"C:\Games\YR".to_string(),
            },
            right_location: None,
        };
        let secondary_tab = SavedTabSession {
            pinned: false,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Mix {
                root_path: r"C:\Mods\Test\expandmd01.mix".to_string(),
                nested_chain: vec![],
            },
            right_location: None,
        };

        // Primary window saves initial tabs and a new GameProfile at rev 1 -> rev 2.
        let mut win_a = AppConfig::default();
        win_a.revision = 1;
        win_a.session.tabs = vec![primary_tab.clone()];
        win_a.game_profiles.push(GameProfile {
            id: "prof_1".to_string(),
            name: "Mental Omega".to_string(),
            path: r"C:\Games\MentalOmega".to_string(),
            game: "yr".to_string(),
            is_mod: true,
            source: "custom".to_string(),
            favorite: true,
        });
        let (saved_a, wrote_a) =
            save_config_guarded_at_locked(&ini_path, true, win_a, &rev, false)
                .expect("primary save");
        assert!(wrote_a);
        assert_eq!(saved_a.revision, 2);
        assert_eq!(saved_a.game_profiles.len(), 1);

        // Secondary window with stale rev 1 and empty game_profiles attempts to save its own tab.
        let mut stale_win_b = AppConfig::default();
        stale_win_b.revision = 1;
        stale_win_b.session.tabs = vec![secondary_tab.clone()];
        let (res_b, wrote_b) =
            save_config_guarded_at_locked(&ini_path, true, stale_win_b, &rev, true)
                .expect("stale secondary save");
        assert!(!wrote_b);
        assert_eq!(res_b.revision, 2);
        assert_eq!(res_b.game_profiles.len(), 1);
        assert_eq!(res_b.game_profiles[0].name, "Mental Omega");
        assert_eq!(res_b.session.tabs, vec![primary_tab.clone()]);

        // Up-to-date secondary window (rev 2) adds a second profile while preserving primary session.
        let mut fresh_win_b = res_b.clone();
        fresh_win_b.session.tabs = vec![secondary_tab.clone()];
        fresh_win_b.game_profiles.push(GameProfile {
            id: "prof_2".to_string(),
            name: "Tiberian Sun".to_string(),
            path: r"C:\Games\TS".to_string(),
            game: "ts".to_string(),
            is_mod: false,
            source: "custom".to_string(),
            favorite: false,
        });
        let (saved_b2, wrote_b2) =
            save_config_guarded_at_locked(&ini_path, true, fresh_win_b, &rev, true)
                .expect("fresh secondary save");
        assert!(wrote_b2);
        assert_eq!(saved_b2.revision, 3);
        assert_eq!(saved_b2.game_profiles.len(), 2);
        assert_eq!(saved_b2.session.tabs, vec![primary_tab.clone()]);

        // Primary window still at rev 2 updates its open tabs before processing rev 3 sync:
        // must keep both profiles from disk while saving primary's updated session tabs.
        let mut stale_primary = saved_a.clone();
        stale_primary.session.tabs.push(secondary_tab.clone());
        let (saved_a2, wrote_a2) =
            save_config_guarded_at_locked(&ini_path, true, stale_primary, &rev, false)
                .expect("stale primary tab save");
        assert!(wrote_a2);
        assert_eq!(saved_a2.revision, 4);
        assert_eq!(saved_a2.game_profiles.len(), 2);
        assert_eq!(saved_a2.session.tabs.len(), 2);

        // Atomic window geometry update must preserve all profiles and tabs.
        let geom = WindowGeometry {
            x: 100,
            y: 50,
            width: 1400,
            height: 900,
            maximized: false,
        };
        update_window_geometry_at_locked(&ini_path, true, geom.clone())
            .expect("atomic geometry update");
        let final_cfg = parse_ini(
            &fs::read_to_string(&ini_path).expect("read final ini"),
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(final_cfg.window, Some(geom));
        assert_eq!(final_cfg.game_profiles.len(), 2);
        assert_eq!(final_cfg.session.tabs.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_multi_window_session_ini_roundtrip_and_atomic_update() {
        let dir = std::env::temp_dir().join(format!(
            "ame-multiwin-session-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        let ini_path = dir.join("Advanced-MIX-Editor.ini");

        let mut cfg = AppConfig::default();
        cfg.game_profiles.push(GameProfile {
            id: "prof_1".to_string(),
            name: "YR".to_string(),
            path: r"C:\Games\YR".to_string(),
            game: "yr".to_string(),
            is_mod: false,
            source: "custom".to_string(),
            favorite: true,
        });
        cfg.window = Some(WindowGeometry {
            x: 40,
            y: 60,
            width: 1180,
            height: 740,
            maximized: false,
        });
        cfg.session = SessionState {
            active_tab_index: 0,
            tabs: vec![SavedTabSession {
                pinned: true,
                split_enabled: false,
                split_ratio: 0.5,
                active_pane_index: 0,
                left_location: Location::Dir {
                    path: r"C:\Games\YR".to_string(),
                },
                right_location: None,
            }],
            extra_windows: vec![SavedWindowSession {
                window: Some(WindowGeometry {
                    x: 1220,
                    y: 60,
                    width: 700,
                    height: 740,
                    maximized: false,
                }),
                active_tab_index: 1,
                tabs: vec![
                    SavedTabSession {
                        pinned: true,
                        split_enabled: false,
                        split_ratio: 0.5,
                        active_pane_index: 0,
                        left_location: Location::Mix {
                            root_path: r"C:\Games\YR\ra2md.mix".to_string(),
                            nested_chain: vec![],
                        },
                        right_location: None,
                    },
                    SavedTabSession {
                        pinned: false,
                        split_enabled: true,
                        split_ratio: 0.45,
                        active_pane_index: 1,
                        left_location: Location::Dir {
                            path: r"C:\Games\Mods".to_string(),
                        },
                        right_location: Some(Location::Dir {
                            path: r"C:\Games\Backup".to_string(),
                        }),
                    },
                ],
            }],
        };

        let saved = save_config_at(&ini_path, true, cfg.clone()).expect("save multiwin config");
        let parsed = parse_ini(
            &fs::read_to_string(&ini_path).expect("read multiwin ini"),
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(parsed.session, saved.session);
        assert_eq!(parsed.session.extra_windows.len(), 1);
        assert_eq!(
            parsed.session.extra_windows[0].window,
            Some(WindowGeometry {
                x: 1220,
                y: 60,
                width: 700,
                height: 740,
                maximized: false,
            })
        );
        assert_eq!(parsed.session.extra_windows[0].active_tab_index, 1);
        assert_eq!(parsed.session.extra_windows[0].tabs.len(), 2);

        // Atomic session update must preserve profiles while updating extra_windows.
        let mut updated_session = parsed.session.clone();
        updated_session.extra_windows[0].window.as_mut().unwrap().width = 720;
        update_session_state_at_locked(&ini_path, true, None, updated_session.clone())
            .expect("update session state");
        let reread = parse_ini(
            &fs::read_to_string(&ini_path).expect("reread ini"),
            ini_path.to_string_lossy().to_string(),
            true,
        );
        assert_eq!(reread.game_profiles.len(), 1);
        assert_eq!(reread.session, updated_session);

        // Identical config save must skip disk I/O completely and keep revision unchanged.
        let rev = AtomicU64::new(5);
        let mut identical = reread.clone();
        identical.revision = 5;
        let (noop_saved, wrote_noop) =
            save_config_guarded_at_locked(&ini_path, true, identical, &rev, false)
                .expect("noop save");
        assert!(!wrote_noop);
        assert_eq!(noop_saved.revision, 5);
        assert_eq!(rev.load(Ordering::SeqCst), 5);

        let _ = fs::remove_dir_all(&dir);
    }
}
