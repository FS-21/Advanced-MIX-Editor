//! Westwood TMP terrain template parser, encoder, composite renderer, pick buffer
//! generator, and auto-radar color calculator.
//!
//! Supports full read/write for Tiberian Sun (`48x24`), Red Alert 2 / Yuri's Revenge
//! (`60x30`), and custom 2:1 isometric terrain tiles (`4x2`..=`4096x2048`), plus read-only
//! decoding for classic Tiberian Dawn and Red Alert (`24x24`) rectangular terrain tile sets.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::MediaTarget;

/// Isometric tile flag indicating an extra rectangular overlay bitmap is attached.
pub const TMP_FLAG_EXTRA: u32 = 0x01;
/// Isometric tile flag indicating Z-depth buffer data is attached.
pub const TMP_FLAG_ZDATA: u32 = 0x02;
/// Isometric tile flag indicating damaged or randomized tile variation metadata.
pub const TMP_FLAG_DAMAGED: u32 = 0x04;

const ISO_GLOBAL_HEADER_BYTES: usize = 16;
const ISO_TILE_HEADER_BYTES: usize = 52;
const CLASSIC_TD_HEADER_BYTES: usize = 32;
const CLASSIC_RA_HEADER_BYTES: usize = 40;
const MAX_GRID_DIM: usize = 512;
const MAX_TOTAL_SLOTS: usize = 65_536;
const MAX_EXTRA_DIM: usize = 4096;
const MAX_EXTRA_PIXELS: usize = 4 * 1024 * 1024;
const MAX_CANVAS_DIM: u32 = 8192;
const MAX_CANVAS_PIXELS: u64 = 16 * 1024 * 1024;
/// Minimum supported isometric cell width in pixels (`4x2` diamond).
pub const MIN_ISO_BLOCK_WIDTH: u32 = 4;
/// Maximum supported isometric cell width in pixels (`4096x2048` diamond).
pub const MAX_ISO_BLOCK_WIDTH: u32 = 4096;
/// Minimum supported isometric cell height in pixels (`4x2` diamond).
pub const MIN_ISO_BLOCK_HEIGHT: u32 = 2;
/// Maximum supported isometric cell height in pixels (`4096x2048` diamond).
pub const MAX_ISO_BLOCK_HEIGHT: u32 = 2048;

/// High-contrast RGBA colors for the 16 isometric `land_type` terrain classifications.
const LAND_TYPE_COLORS: [[u8; 3]; 16] = [
    [76, 158, 76],   // Clear
    [92, 174, 92],   // Clear variant
    [138, 214, 238], // Ice
    [116, 198, 228], // Ice variant
    [98, 184, 218],  // Ice variant
    [122, 92, 168],  // Tunnel
    [176, 128, 74],  // Railroad
    [134, 138, 146], // Rock
    [110, 114, 122], // Rock variant
    [46, 118, 206],  // Water
    [224, 198, 126], // Beach
    [82, 86, 96],    // Road
    [96, 100, 112],  // Road variant
    [108, 188, 108], // Clear variant
    [146, 124, 72],  // Rough
    [186, 78, 66],   // Cliff
];

/// Detected TMP terrain file variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TmpVariant {
    Ts,
    Ra2,
    Custom,
    ClassicTd,
    ClassicRa,
}

impl TmpVariant {
    /// Returns the wire-format snake_case identifier string.
    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            TmpVariant::Ts => "ts",
            TmpVariant::Ra2 => "ra2",
            TmpVariant::Custom => "custom",
            TmpVariant::ClassicTd => "classic_td",
            TmpVariant::ClassicRa => "classic_ra",
        }
    }

    /// Returns `true` for read-only classic rectangular tile sets (TD / RA1).
    #[inline]
    pub fn is_classic(self) -> bool {
        matches!(self, TmpVariant::ClassicTd | TmpVariant::ClassicRa)
    }
}

/// Composite visualization mode accepted by `render_tmp_composite` and `export_tmp_png`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TmpViewMode {
    #[default]
    #[serde(alias = "extra_only")]
    Normal,
    #[serde(alias = "z_data")]
    Zdata,
    RealZdata,
    DepthAudit,
    Placeholders,
    Height,
    LandType,
    Radar,
}

/// Target layer component within a single isometric tile slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TmpPartKind {
    Base,
    Extra,
    #[default]
    Both,
}

/// Identifies a tile slot and whether its base diamond, extra bitmap, or both are targeted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpSelectionPart {
    pub slot: usize,
    #[serde(default)]
    pub part: TmpPartKind,
}

/// Optional overlay, selection, grid, and projection flags for TMP composite rendering.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpRenderOptions {
    #[serde(default = "default_true")]
    pub show_extra: bool,
    #[serde(default)]
    pub show_grid: bool,
    #[serde(default)]
    pub grid_style: Option<String>,
    #[serde(default)]
    pub show_empty_slots: bool,
    #[serde(default)]
    pub show_damaged: bool,
    #[serde(default)]
    pub isolate_tile: Option<usize>,
    #[serde(default)]
    pub selected_parts: Vec<TmpSelectionPart>,
    #[serde(default)]
    pub flat_cells: bool,
}

impl Default for TmpRenderOptions {
    fn default() -> Self {
        Self {
            show_extra: true,
            show_grid: false,
            grid_style: None,
            show_empty_slots: false,
            show_damaged: false,
            isolate_tile: None,
            selected_parts: Vec::new(),
            flat_cells: false,
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_min_z() -> u8 {
    3
}

fn default_max_z() -> u8 {
    27
}

/// Structural, positional, batch metadata, and procedural Z-Data operations on an isometric TMP.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TmpStructureOp {
    #[serde(rename_all = "camelCase")]
    MoveTiles {
        targets: Vec<TmpSelectionPart>,
        dx: i32,
        dy: i32,
    },
    #[serde(rename_all = "camelCase")]
    SetTilePos {
        slot: usize,
        #[serde(default)]
        x: Option<i32>,
        #[serde(default)]
        y: Option<i32>,
        #[serde(default)]
        extra_x: Option<i32>,
        #[serde(default)]
        extra_y: Option<i32>,
    },
    #[serde(rename_all = "camelCase")]
    AddTile {
        #[serde(default)]
        grid_x: Option<u32>,
        #[serde(default)]
        grid_y: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    DuplicateTiles { slots: Vec<usize> },
    #[serde(rename_all = "camelCase")]
    DeleteTiles { slots: Vec<usize> },
    #[serde(rename_all = "camelCase")]
    ClearExtra { slots: Vec<usize> },
    #[serde(rename_all = "camelCase")]
    ReorderTile { from_slot: usize, to_slot: usize },
    #[serde(rename_all = "camelCase")]
    ReorderTiles { order: Vec<usize> },
    #[serde(rename_all = "camelCase")]
    ImplantExtra { from_slot: usize, to_slot: usize },
    #[serde(rename_all = "camelCase")]
    ApplyBatchMeta {
        slots: Vec<usize>,
        #[serde(default)]
        height: Option<u8>,
        #[serde(default)]
        land_type: Option<u8>,
        #[serde(default)]
        ramp_type: Option<u8>,
        #[serde(default)]
        radar_left: Option<[u8; 3]>,
        #[serde(default)]
        radar_right: Option<[u8; 3]>,
        #[serde(default)]
        has_damaged: Option<bool>,
        #[serde(default)]
        auto_radar_palette_target: Option<MediaTarget>,
    },
    #[serde(rename_all = "camelCase")]
    ApplyZDataPreset {
        targets: Vec<TmpSelectionPart>,
        preset: String,
        #[serde(default = "default_min_z")]
        min_z: u8,
        #[serde(default = "default_max_z")]
        max_z: u8,
        #[serde(default)]
        invert: bool,
    },
    #[serde(rename_all = "camelCase")]
    ApplyZDataBuffer {
        slots: Vec<usize>,
        target: String,
        width: u16,
        height: u16,
        data: Vec<u8>,
    },
    #[serde(rename_all = "camelCase")]
    GenerateExtraZFromImage {
        slots: Vec<usize>,
        mode: String,
        #[serde(default)]
        min_z: Option<u8>,
        #[serde(default)]
        max_z: Option<u8>,
    },
    #[serde(rename_all = "camelCase")]
    CreateExtra {
        slots: Vec<usize>,
        width: u16,
        height: u16,
        #[serde(default)]
        offset_x: Option<i32>,
        #[serde(default)]
        offset_y: Option<i32>,
    },
}

/// Metadata mutation request applied to one tile slot or all present tiles.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpTileMetaPatch {
    pub slot_index: usize,
    #[serde(default)]
    pub apply_all: bool,
    #[serde(default)]
    pub height: Option<u8>,
    #[serde(default)]
    pub land_type: Option<u8>,
    #[serde(default)]
    pub ramp_type: Option<u8>,
    #[serde(default)]
    pub radar_left: Option<[u8; 3]>,
    #[serde(default)]
    pub radar_right: Option<[u8; 3]>,
    #[serde(default)]
    pub has_damaged: Option<bool>,
    #[serde(default)]
    pub auto_radar_palette_target: Option<MediaTarget>,
}

/// Serializable metadata summary for one grid slot (present or empty).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmpTileInfo {
    pub slot: usize,
    pub grid_x: u32,
    pub grid_y: u32,
    pub present: bool,
    pub x: i32,
    pub y: i32,
    pub extra_x: i32,
    pub extra_y: i32,
    pub extra_width: i32,
    pub extra_height: i32,
    pub has_extra: bool,
    pub has_z_data: bool,
    pub has_damaged: bool,
    pub flags: u32,
    pub height: u8,
    pub land_type: u8,
    pub ramp_type: u8,
    pub radar_left: [u8; 3],
    pub radar_right: [u8; 3],
    pub overlapping: bool,
    pub invalid_z_count: u32,
    pub has_extra_z: bool,
}

/// Aggregate pixel bounds of all composed tiles in world-relative pixel coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TmpCanvasBounds {
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: u32,
    pub height: u32,
}

/// Decoded RGBA8 composite output returned by [`render_tmp_composite`].
#[derive(Debug, Clone)]
pub struct TmpCompositeRgba {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Per-slot tile record stored inside a [`TmpDocument`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmpTile {
    pub x: i32,
    pub y: i32,
    pub extra_x: i32,
    pub extra_y: i32,
    pub extra_width: i32,
    pub extra_height: i32,
    pub flags: u32,
    pub height: u8,
    pub land_type: u8,
    pub ramp_type: u8,
    pub radar_left: [u8; 3],
    pub radar_right: [u8; 3],
    pub padding: [u8; 3],
    /// Packed diamond scanlines (`(cx * cy) / 2` bytes) for isometric variants,
    /// or row-major `cx * cy` bytes for classic TD/RA1 tiles.
    pub pixels: Vec<u8>,
    /// Optional packed diamond Z-depth data (`(cx * cy) / 2` bytes).
    pub z_data: Option<Vec<u8>>,
    /// Optional row-major extra bitmap (`extra_width * extra_height` bytes).
    pub extra_pixels: Option<Vec<u8>>,
    /// Optional row-major extra Z-depth bitmap (`extra_width * extra_height` bytes).
    pub extra_z_data: Option<Vec<u8>>,
}

impl TmpTile {
    /// Returns `true` when this tile carries a non-empty extra overlay image.
    #[inline]
    pub fn has_extra(&self) -> bool {
        (self.flags & TMP_FLAG_EXTRA) != 0
            && self.extra_width > 0
            && self.extra_height > 0
            && self.extra_pixels.as_ref().map_or(false, |v| !v.is_empty())
    }

    /// Returns `true` when this tile carries Z-depth buffer data.
    #[inline]
    pub fn has_z_data(&self) -> bool {
        (self.flags & TMP_FLAG_ZDATA) != 0 && self.z_data.is_some()
    }

    /// Returns `true` when the damaged / randomized flag bit (`0x04`) is set.
    #[inline]
    pub fn has_damaged(&self) -> bool {
        (self.flags & TMP_FLAG_DAMAGED) != 0
    }

    /// Approximate heap storage footprint in bytes.
    pub fn storage_bytes(&self) -> usize {
        self.pixels.len()
            + self.z_data.as_ref().map_or(0, Vec::len)
            + self.extra_pixels.as_ref().map_or(0, Vec::len)
            + self.extra_z_data.as_ref().map_or(0, Vec::len)
    }
}

/// Parsed TMP terrain template document (isometric TS/RA2 or read-only classic TD/RA1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmpDocument {
    pub variant: TmpVariant,
    pub blocks_x: u32,
    pub blocks_y: u32,
    pub block_width: u32,
    pub block_height: u32,
    pub tiles: Vec<Option<TmpTile>>,
}

impl TmpDocument {
    /// Returns `true` if this document is a read-only classic TD/RA1 tile set.
    #[inline]
    pub fn is_classic_read_only(&self) -> bool {
        self.variant.is_classic()
    }

    /// Returns the total slot count (`blocks_x * blocks_y`).
    #[inline]
    pub fn total_slots(&self) -> usize {
        self.tiles.len()
    }

    /// Returns the count of present (non-empty) tile slots.
    pub fn valid_tile_count(&self) -> usize {
        self.tiles.iter().filter(|t| t.is_some()).count()
    }

    /// Returns `(extra_tile_count, z_data_tile_count, damaged_tile_count)`.
    pub fn layer_counts(&self) -> (usize, usize, usize) {
        let mut extra = 0usize;
        let mut zdata = 0usize;
        let mut damaged = 0usize;
        for tile in self.tiles.iter().flatten() {
            if tile.has_extra() {
                extra += 1;
            }
            if tile.has_z_data() {
                zdata += 1;
            }
            if tile.has_damaged() {
                damaged += 1;
            }
        }
        (extra, zdata, damaged)
    }

    /// Builds serializable [`TmpTileInfo`] entries for every slot in the grid.
    pub fn tile_infos(&self) -> Vec<TmpTileInfo> {
        let bx = self.blocks_x.max(1);
        let overlap_flags = compute_tile_overlap_flags(self);
        let mut out = Vec::with_capacity(self.tiles.len());
        for (slot, slot_opt) in self.tiles.iter().enumerate() {
            let grid_x = (slot as u32) % bx;
            let grid_y = (slot as u32) / bx;
            if let Some(tile) = slot_opt {
                let has_extra = tile.has_extra();
                let has_extra_z = has_extra
                    && tile
                        .extra_z_data
                        .as_ref()
                        .map_or(false, |v| !v.is_empty());
                let mut invalid_z_count = 0u32;
                let bw_u = self.block_width as usize;
                let bh_u = self.block_height as usize;
                if let Some(ref zd) = tile.z_data {
                    for (i, &z) in zd.iter().enumerate() {
                        let opaque = tile.pixels.get(i).copied().unwrap_or(0) != 0;
                        if opaque && (32..=254).contains(&z) {
                            invalid_z_count = invalid_z_count.saturating_add(1);
                        }
                    }
                }
                if has_extra_z {
                    if let Some(ref ezd) = tile.extra_z_data {
                        let ew = tile.extra_width.max(0) as usize;
                        let eh = tile.extra_height.max(0) as usize;
                        let dx = (tile.extra_x as i64) - (tile.x as i64);
                        let dy = (tile.extra_y as i64) - (tile.y as i64);
                        let ep_opt = tile.extra_pixels.as_deref();
                        for ey in 0..eh {
                            let by = (ey as i64) + dy;
                            for ex in 0..ew {
                                let idx = ey * ew + ex;
                                let z = match ezd.get(idx).copied() {
                                    Some(v) => v,
                                    None => break,
                                };
                                if !(32..=254).contains(&z) {
                                    continue;
                                }
                                let opaque = ep_opt
                                    .and_then(|ep| ep.get(idx).copied())
                                    .map_or(true, |c| c != 0);
                                if !opaque {
                                    continue;
                                }
                                let bx = (ex as i64) + dx;
                                let masked_by_base = diamond_data_offset_at(bw_u, bh_u, bx, by)
                                    .and_then(|doff| tile.z_data.as_deref()?.get(doff).copied())
                                    .map_or(false, |bz| bz < 32);
                                if !masked_by_base {
                                    invalid_z_count = invalid_z_count.saturating_add(1);
                                }
                            }
                        }
                    }
                }
                let overlapping = overlap_flags.get(slot).copied().unwrap_or(false);
                out.push(TmpTileInfo {
                    slot,
                    grid_x,
                    grid_y,
                    present: true,
                    x: tile.x,
                    y: tile.y,
                    extra_x: tile.extra_x,
                    extra_y: tile.extra_y,
                    extra_width: tile.extra_width,
                    extra_height: tile.extra_height,
                    has_extra,
                    has_z_data: tile.has_z_data(),
                    has_damaged: tile.has_damaged(),
                    flags: tile.flags,
                    height: tile.height,
                    land_type: tile.land_type,
                    ramp_type: tile.ramp_type,
                    radar_left: tile.radar_left,
                    radar_right: tile.radar_right,
                    overlapping,
                    invalid_z_count,
                    has_extra_z,
                });
            } else {
                out.push(TmpTileInfo {
                    slot,
                    grid_x,
                    grid_y,
                    present: false,
                    x: 0,
                    y: 0,
                    extra_x: 0,
                    extra_y: 0,
                    extra_width: 0,
                    extra_height: 0,
                    has_extra: false,
                    has_z_data: false,
                    has_damaged: false,
                    flags: 0,
                    height: 0,
                    land_type: 0,
                    ramp_type: 0,
                    radar_left: [0, 0, 0],
                    radar_right: [0, 0, 0],
                    overlapping: false,
                    invalid_z_count: 0,
                    has_extra_z: false,
                });
            }
        }
        out
    }

    /// Computes exact composite bounding box across all present tiles (accounting for elevation
    /// and extra overlays), falling back to nominal grid dimensions when all slots are empty.
    pub fn compute_bounds(&self) -> AmeResult<TmpCanvasBounds> {
        self.compute_bounds_with_flat(false)
    }

    /// Computes composite bounding box, ignoring `height * (block_height / 2)` elevation when `flat_cells` is `true`.
    pub fn compute_bounds_with_flat(&self, flat_cells: bool) -> AmeResult<TmpCanvasBounds> {
        let bw = self.block_width as i64;
        let bh = self.block_height as i64;
        let half_bh = bh / 2;

        let mut min_x = i64::MAX;
        let mut min_y = i64::MAX;
        let mut max_x = i64::MIN;
        let mut max_y = i64::MIN;
        let mut found = false;

        for tile in self.tiles.iter().flatten() {
            found = true;
            let elev = if self.variant.is_classic() || flat_cells {
                0
            } else {
                (tile.height as i64) * half_bh
            };
            let vx = tile.x as i64;
            let vy = (tile.y as i64) - elev;
            min_x = min_x.min(vx);
            min_y = min_y.min(vy);
            max_x = max_x.max(vx + bw);
            max_y = max_y.max(vy + bh);

            if !self.variant.is_classic() && tile.has_extra() {
                let evx = tile.extra_x as i64;
                let evy = (tile.extra_y as i64) - elev;
                min_x = min_x.min(evx);
                min_y = min_y.min(evy);
                max_x = max_x.max(evx + tile.extra_width as i64);
                max_y = max_y.max(evy + tile.extra_height as i64);
            }
        }

        if !found {
            if self.variant.is_classic() {
                min_x = 0;
                min_y = 0;
                max_x = (self.blocks_x.max(1) as i64) * bw.max(1);
                max_y = (self.blocks_y.max(1) as i64) * bh.max(1);
            } else {
                let half_bw = bw / 2;
                for gy in 0..self.blocks_y.max(1) as i64 {
                    for gx in 0..self.blocks_x.max(1) as i64 {
                        let vx = half_bw * (gx - gy);
                        let vy = half_bh * (gx + gy);
                        min_x = min_x.min(vx);
                        min_y = min_y.min(vy);
                        max_x = max_x.max(vx + bw);
                        max_y = max_y.max(vy + bh);
                    }
                }
            }
        }

        let raw_w = (max_x - min_x).max(1);
        let raw_h = (max_y - min_y).max(1);
        if raw_w > MAX_CANVAS_DIM as i64
            || raw_h > MAX_CANVAS_DIM as i64
            || (raw_w as u64).saturating_mul(raw_h as u64) > MAX_CANVAS_PIXELS
        {
            return Err(AmeError::DecodeError(format!(
                "TMP composite dimensions ({raw_w}x{raw_h}) exceed safety limit ({MAX_CANVAS_DIM}x{MAX_CANVAS_DIM})"
            )));
        }

        let origin_x = i32::try_from(min_x)
            .map_err(|_| AmeError::DecodeError("TMP origin_x out of i32 range".to_string()))?;
        let origin_y = i32::try_from(min_y)
            .map_err(|_| AmeError::DecodeError("TMP origin_y out of i32 range".to_string()))?;

        Ok(TmpCanvasBounds {
            origin_x,
            origin_y,
            width: raw_w as u32,
            height: raw_h as u32,
        })
    }

    /// Approximate heap storage footprint in bytes (for LRU session cache accounting).
    #[allow(dead_code)]
    pub fn storage_bytes(&self) -> usize {
        self.tiles.len() * std::mem::size_of::<Option<TmpTile>>()
            + self
                .tiles
                .iter()
                .flatten()
                .map(TmpTile::storage_bytes)
                .sum::<usize>()
    }
}

#[inline]
fn read_u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

#[inline]
fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

#[inline]
fn read_i32_le(bytes: &[u8], off: usize) -> i32 {
    i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

/// Returns `true` when `(block_width, block_height)` defines a valid 2:1 Westwood isometric
/// diamond cell (`4x2`..=`4096x2048`, width multiple of 4, height equal to `width / 2`).
#[inline]
pub fn is_valid_isometric_block_size(block_width: u32, block_height: u32) -> bool {
    block_width >= MIN_ISO_BLOCK_WIDTH
        && block_width <= MAX_ISO_BLOCK_WIDTH
        && (block_width % 4) == 0
        && block_height == block_width / 2
}

/// Computes the byte count of one packed isometric diamond (`(block_width * block_height) / 2`).
#[inline]
pub fn isometric_diamond_byte_len(block_width: u32, block_height: u32) -> usize {
    ((block_width as usize) * (block_height as usize)) / 2
}

/// Returns the packed diamond payload index for local coordinate `(lx, ly)`, or `None` if outside.
#[inline]
fn diamond_data_offset_at(bw: usize, bh: usize, lx: i64, ly: i64) -> Option<usize> {
    if bw < 4 || bh < 2 || lx < 0 || ly < 0 {
        return None;
    }
    let ux = lx as usize;
    let uy = ly as usize;
    if ux >= bw || uy >= bh {
        return None;
    }
    let mut found = None;
    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
        if row == uy && ux >= x_off && ux < x_off + row_w {
            found = Some(data_off + (ux - x_off));
        }
    });
    found
}

/// Calls `f(row_y, x_start, row_width, data_offset)` for every non-empty scanline of a
/// packed 2:1 isometric diamond (`48x24` TS, `60x30` RA2/YR, or custom `4k x 2k`).
#[inline]
fn for_each_diamond_row<F>(bw: usize, bh: usize, mut f: F)
where
    F: FnMut(usize, usize, usize, usize),
{
    let half_h = bh / 2;
    let mut x_off = bw / 2;
    let mut row_w = 0usize;
    let mut data_off = 0usize;

    for row in 0..bh {
        if row < half_h {
            row_w += 4;
            x_off = x_off.saturating_sub(2);
        } else {
            row_w = row_w.saturating_sub(4);
            x_off += 2;
        }
        if row_w == 0 {
            continue;
        }
        f(row, x_off, row_w, data_off);
        data_off += row_w;
    }
}

fn try_parse_isometric_tmp(bytes: &[u8]) -> Option<AmeResult<TmpDocument>> {
    if bytes.len() < ISO_GLOBAL_HEADER_BYTES {
        return None;
    }
    let blocks_x = read_i32_le(bytes, 0);
    let blocks_y = read_i32_le(bytes, 4);
    let bw = read_i32_le(bytes, 8);
    let bh = read_i32_le(bytes, 12);

    let variant = match (bw, bh) {
        (48, 24) => TmpVariant::Ts,
        (60, 30) => TmpVariant::Ra2,
        (w, h) if w > 0 && h > 0 && is_valid_isometric_block_size(w as u32, h as u32) => {
            TmpVariant::Custom
        }
        _ => return None,
    };

    if blocks_x <= 0
        || blocks_y <= 0
        || (blocks_x as usize) > MAX_GRID_DIM
        || (blocks_y as usize) > MAX_GRID_DIM
    {
        if variant == TmpVariant::Custom {
            return None;
        }
        return Some(Err(AmeError::DecodeError(format!(
            "Invalid isometric TMP grid dimensions: {blocks_x}x{blocks_y}"
        ))));
    }

    let total_slots = match (blocks_x as usize).checked_mul(blocks_y as usize) {
        Some(n) if n > 0 && n <= MAX_TOTAL_SLOTS => n,
        _ => {
            return Some(Err(AmeError::DecodeError(format!(
                "Isometric TMP slot count exceeds limit ({MAX_TOTAL_SLOTS})"
            ))));
        }
    };

    let index_end = match ISO_GLOBAL_HEADER_BYTES.checked_add(total_slots * 4) {
        Some(end) if end <= bytes.len() => end,
        _ => {
            return Some(Err(AmeError::DecodeError(
                "TMP file is truncated inside the tile offset table".to_string(),
            )));
        }
    };
    let _ = index_end;

    let diamond_len = isometric_diamond_byte_len(bw as u32, bh as u32);
    let mut tiles = Vec::with_capacity(total_slots);

    for slot in 0..total_slots {
        let raw_off = read_i32_le(bytes, ISO_GLOBAL_HEADER_BYTES + slot * 4);
        if raw_off <= 0 {
            tiles.push(None);
            continue;
        }
        let off = raw_off as usize;
        if off
            .checked_add(ISO_TILE_HEADER_BYTES)
            .map_or(true, |end| end > bytes.len())
        {
            tiles.push(None);
            continue;
        }

        let x = read_i32_le(bytes, off);
        let y = read_i32_le(bytes, off + 4);
        let extra_ofs = read_i32_le(bytes, off + 8);
        let z_ofs = read_i32_le(bytes, off + 12);
        let extra_z_ofs = read_i32_le(bytes, off + 16);
        let extra_x = read_i32_le(bytes, off + 20);
        let extra_y = read_i32_le(bytes, off + 24);
        let extra_width = read_i32_le(bytes, off + 28);
        let extra_height = read_i32_le(bytes, off + 32);
        let flags = read_u32_le(bytes, off + 36);
        let height = bytes[off + 40];
        let land_type = bytes[off + 41];
        let ramp_type = bytes[off + 42];
        let radar_left = [bytes[off + 43], bytes[off + 44], bytes[off + 45]];
        let radar_right = [bytes[off + 46], bytes[off + 47], bytes[off + 48]];
        let padding = [bytes[off + 49], bytes[off + 50], bytes[off + 51]];

        let data_start = off + ISO_TILE_HEADER_BYTES;
        if data_start
            .checked_add(diamond_len)
            .map_or(true, |end| end > bytes.len())
        {
            return Some(Err(AmeError::DecodeError(format!(
                "TMP tile slot {slot} diamond pixel data is truncated"
            ))));
        }
        let pixels = bytes[data_start..data_start + diamond_len].to_vec();
        let mut cursor = data_start + diamond_len;

        let want_extra = (flags & TMP_FLAG_EXTRA) != 0;
        let want_z = (flags & TMP_FLAG_ZDATA) != 0;

        let z_data = if want_z {
            let z_start = if z_ofs > 0 {
                off.checked_add(z_ofs as usize)
            } else {
                Some(cursor)
            };
            match z_start.and_then(|s| s.checked_add(diamond_len).map(|e| (s, e))) {
                Some((s, e)) if e <= bytes.len() => {
                    if z_ofs <= 0 {
                        cursor = e;
                    }
                    Some(bytes[s..e].to_vec())
                }
                _ => None,
            }
        } else {
            None
        };

        let mut extra_pixels = None;
        let mut extra_z_data = None;
        if want_extra && extra_width > 0 && extra_height > 0 {
            let ew = extra_width as usize;
            let eh = extra_height as usize;
            if ew <= MAX_EXTRA_DIM && eh <= MAX_EXTRA_DIM {
                if let Some(extra_len) = ew.checked_mul(eh).filter(|&n| n <= MAX_EXTRA_PIXELS) {
                    let e_start = if extra_ofs > 0 {
                        off.checked_add(extra_ofs as usize)
                    } else {
                        Some(cursor)
                    };
                    if let Some((s, e)) =
                        e_start.and_then(|st| st.checked_add(extra_len).map(|en| (st, en)))
                    {
                        if e <= bytes.len() {
                            if extra_ofs <= 0 {
                                cursor = e;
                            }
                            extra_pixels = Some(bytes[s..e].to_vec());

                            if want_z {
                                let ez_start = if extra_z_ofs > 0 {
                                    off.checked_add(extra_z_ofs as usize)
                                } else {
                                    Some(cursor)
                                };
                                if let Some((zs, ze)) = ez_start
                                    .and_then(|st| st.checked_add(extra_len).map(|en| (st, en)))
                                {
                                    if ze <= bytes.len() {
                                        extra_z_data = Some(bytes[zs..ze].to_vec());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        tiles.push(Some(TmpTile {
            x,
            y,
            extra_x,
            extra_y,
            extra_width,
            extra_height,
            flags,
            height,
            land_type,
            ramp_type,
            radar_left,
            radar_right,
            padding,
            pixels,
            z_data,
            extra_pixels,
            extra_z_data,
        }));
    }

    let doc = TmpDocument {
        variant,
        blocks_x: blocks_x as u32,
        blocks_y: blocks_y as u32,
        block_width: bw as u32,
        block_height: bh as u32,
        tiles,
    };

    if let Err(err) = doc.compute_bounds() {
        return Some(Err(err));
    }

    Some(Ok(doc))
}

fn try_parse_classic_ra(bytes: &[u8]) -> Option<TmpDocument> {
    if bytes.len() < CLASSIC_RA_HEADER_BYTES {
        return None;
    }
    let w = read_u16_le(bytes, 0) as usize;
    let h = read_u16_le(bytes, 2) as usize;
    let count = read_u16_le(bytes, 4) as usize;
    let allocated = read_u16_le(bytes, 6);
    let raw_bx = read_u16_le(bytes, 8) as usize;
    let raw_by = read_u16_le(bytes, 10) as usize;
    let declared_size = read_u32_le(bytes, 12) as usize;
    let icons_ptr = read_u32_le(bytes, 16) as usize;
    let color_map_ptr = read_u32_le(bytes, 32) as usize;
    let map_ptr = read_u32_le(bytes, 36) as usize;

    if w != 24 || h != 24 || allocated != 0 || count == 0 || count > 4096 {
        return None;
    }
    if raw_bx == 0 || raw_by == 0 || raw_bx > 128 || raw_by > 128 {
        return None;
    }
    if declared_size != bytes.len() && icons_ptr != CLASSIC_RA_HEADER_BYTES {
        return None;
    }
    if icons_ptr < CLASSIC_RA_HEADER_BYTES || icons_ptr >= bytes.len() {
        return None;
    }
    let tile_bytes = w * h;

    // Standalone random-variation sets declare 1x1 grid dimensions with count > 1 images
    let (bx, by, slot_count, use_sequential) = if raw_bx == 1 && raw_by == 1 && count > 1 {
        let cols = (count as f64).sqrt().ceil() as usize;
        let rows = (count + cols - 1) / cols;
        (cols, rows, cols * rows, true)
    } else {
        let slots = raw_bx.checked_mul(raw_by)?;
        if map_ptr < CLASSIC_RA_HEADER_BYTES || map_ptr.checked_add(slots)? > bytes.len() {
            return None;
        }
        (raw_bx, raw_by, slots, false)
    };

    let has_land_table =
        color_map_ptr >= CLASSIC_RA_HEADER_BYTES && color_map_ptr + slot_count <= bytes.len();

    let mut tiles = Vec::with_capacity(slot_count);
    for slot in 0..slot_count {
        let gx = slot % bx;
        let gy = slot / bx;
        let img_idx = if use_sequential {
            if slot < count {
                slot
            } else {
                tiles.push(None);
                continue;
            }
        } else {
            let map_val = bytes[map_ptr + slot];
            if map_val == 0xFF {
                tiles.push(None);
                continue;
            }
            map_val as usize
        };

        let img_start = match icons_ptr.checked_add(img_idx.saturating_mul(tile_bytes)) {
            Some(s) if s + tile_bytes <= bytes.len() => s,
            _ => {
                tiles.push(None);
                continue;
            }
        };
        let land_type = if has_land_table {
            bytes[color_map_ptr + slot] & 0x0F
        } else {
            0
        };

        tiles.push(Some(TmpTile {
            x: (gx * w) as i32,
            y: (gy * h) as i32,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 0,
            land_type,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: bytes[img_start..img_start + tile_bytes].to_vec(),
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        }));
    }

    if tiles.iter().all(Option::is_none) {
        return None;
    }

    Some(TmpDocument {
        variant: TmpVariant::ClassicRa,
        blocks_x: bx as u32,
        blocks_y: by as u32,
        block_width: w as u32,
        block_height: h as u32,
        tiles,
    })
}

fn try_parse_classic_td(bytes: &[u8]) -> Option<TmpDocument> {
    if bytes.len() < CLASSIC_TD_HEADER_BYTES {
        return None;
    }
    let w = read_u16_le(bytes, 0) as usize;
    let h = read_u16_le(bytes, 2) as usize;
    let count = read_u16_le(bytes, 4) as usize;
    let allocated = read_u16_le(bytes, 6);
    let declared_size = read_u32_le(bytes, 8) as usize;
    let icons_ptr = read_u32_le(bytes, 12) as usize;
    let map_ptr = read_u32_le(bytes, 28) as usize;

    if w != 24 || h != 24 || allocated != 0 || count == 0 || count > 4096 {
        return None;
    }
    if declared_size != bytes.len() && icons_ptr != CLASSIC_TD_HEADER_BYTES {
        return None;
    }
    if icons_ptr < CLASSIC_TD_HEADER_BYTES || icons_ptr >= bytes.len() {
        return None;
    }
    let use_map = map_ptr >= CLASSIC_TD_HEADER_BYTES && map_ptr.saturating_add(count) <= bytes.len();
    let tile_bytes = w * h;

    let cols = (count as f64).sqrt().ceil().max(1.0) as usize;
    let rows = (count + cols - 1) / cols;
    let slot_count = cols * rows;

    let mut tiles = Vec::with_capacity(slot_count);
    for slot in 0..slot_count {
        if slot >= count {
            tiles.push(None);
            continue;
        }
        let gx = slot % cols;
        let gy = slot / cols;
        let img_idx = if use_map {
            let map_val = bytes[map_ptr + slot];
            if map_val == 0xFF {
                tiles.push(None);
                continue;
            }
            map_val as usize
        } else {
            slot
        };

        let img_start = match icons_ptr.checked_add(img_idx.saturating_mul(tile_bytes)) {
            Some(s) if s + tile_bytes <= bytes.len() => s,
            _ => {
                tiles.push(None);
                continue;
            }
        };

        tiles.push(Some(TmpTile {
            x: (gx * w) as i32,
            y: (gy * h) as i32,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 0,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: bytes[img_start..img_start + tile_bytes].to_vec(),
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        }));
    }

    if tiles.iter().all(Option::is_none) {
        return None;
    }

    Some(TmpDocument {
        variant: TmpVariant::ClassicTd,
        blocks_x: cols as u32,
        blocks_y: rows as u32,
        block_width: w as u32,
        block_height: h as u32,
        tiles,
    })
}

/// Parses a TMP terrain file (isometric TS `48x24`, RA2/YR `60x30`, custom 2:1 `4x2`..=`4096x2048`,
/// or read-only classic TD/RA1 `24x24`).
pub fn parse_tmp(bytes: &[u8]) -> AmeResult<TmpDocument> {
    if bytes.len() < ISO_GLOBAL_HEADER_BYTES {
        return Err(AmeError::DecodeError(format!(
            "TMP file is too small ({} bytes; minimum header is {ISO_GLOBAL_HEADER_BYTES} bytes)",
            bytes.len()
        )));
    }

    if let Some(res) = try_parse_isometric_tmp(bytes) {
        return res;
    }
    if let Some(doc) = try_parse_classic_ra(bytes) {
        return Ok(doc);
    }
    if let Some(doc) = try_parse_classic_td(bytes) {
        return Ok(doc);
    }

    Err(AmeError::UnsupportedFormat(
        "Unrecognized TMP terrain header (expected 48x24 TS, 60x30 RA2/YR, custom 2:1 isometric 4x2..4096x2048, or 24x24 classic TD/RA1)".to_string(),
    ))
}

/// Encodes an isometric TS (`48x24`), RA2/YR (`60x30`), or custom 2:1 (`4x2`..=`4096x2048`)
/// [`TmpDocument`] back to canonical binary bytes.
/// Classic TD/RA1 tile sets are read-only and return [`AmeError::UnsupportedFormat`].
pub fn encode_tmp(doc: &TmpDocument) -> AmeResult<Vec<u8>> {
    if doc.variant.is_classic() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only and cannot be re-encoded".to_string(),
        ));
    }
    if !is_valid_isometric_block_size(doc.block_width, doc.block_height) {
        return Err(AmeError::DecodeError(format!(
            "Unsupported isometric TMP tile size {}x{} (expected 2:1 size within {}x{}..={}x{} with width multiple of 4)",
            doc.block_width,
            doc.block_height,
            MIN_ISO_BLOCK_WIDTH,
            MIN_ISO_BLOCK_HEIGHT,
            MAX_ISO_BLOCK_WIDTH,
            MAX_ISO_BLOCK_HEIGHT
        )));
    }

    let expected_slots = (doc.blocks_x as usize)
        .checked_mul(doc.blocks_y as usize)
        .filter(|&n| n > 0 && n <= MAX_TOTAL_SLOTS)
        .ok_or_else(|| {
            AmeError::DecodeError(format!(
                "Invalid TMP grid dimensions {}x{}",
                doc.blocks_x, doc.blocks_y
            ))
        })?;
    if doc.tiles.len() != expected_slots {
        return Err(AmeError::DecodeError(format!(
            "TMP tiles array length ({}) does not match grid {}x{} ({expected_slots})",
            doc.tiles.len(),
            doc.blocks_x,
            doc.blocks_y
        )));
    }

    let diamond_len = isometric_diamond_byte_len(doc.block_width, doc.block_height);
    let table_start = ISO_GLOBAL_HEADER_BYTES;
    let payload_start = table_start + expected_slots * 4;
    let mut index_table = vec![0i32; expected_slots];
    let mut payload = Vec::new();

    for (slot, tile_opt) in doc.tiles.iter().enumerate() {
        let Some(tile) = tile_opt else {
            index_table[slot] = 0;
            continue;
        };

        let abs_off = payload_start
            .checked_add(payload.len())
            .and_then(|v| i32::try_from(v).ok())
            .ok_or_else(|| AmeError::DecodeError("TMP file size exceeds i32 offset limit".to_string()))?;
        index_table[slot] = abs_off;

        let extra_len = if tile.extra_width > 0 && tile.extra_height > 0 {
            (tile.extra_width as usize).saturating_mul(tile.extra_height as usize)
        } else {
            0
        };
        let has_extra = (tile.flags & TMP_FLAG_EXTRA) != 0
            && extra_len > 0
            && tile
                .extra_pixels
                .as_ref()
                .map_or(false, |v| v.len() >= extra_len);
        let has_z = (tile.flags & TMP_FLAG_ZDATA) != 0
            && tile.z_data.as_ref().map_or(false, |v| v.len() >= diamond_len);
        let has_extra_z = has_extra
            && has_z
            && tile
                .extra_z_data
                .as_ref()
                .map_or(false, |v| v.len() >= extra_len);

        let mut flags = tile.flags & !(TMP_FLAG_EXTRA | TMP_FLAG_ZDATA);
        if has_extra {
            flags |= TMP_FLAG_EXTRA;
        }
        if has_z {
            flags |= TMP_FLAG_ZDATA;
        }

        let mut rel_cursor = ISO_TILE_HEADER_BYTES
            .checked_add(diamond_len)
            .ok_or_else(|| AmeError::DecodeError("TMP tile payload exceeds size limit".to_string()))?;
        let z_ofs = if has_z {
            let o = i32::try_from(rel_cursor)
                .map_err(|_| AmeError::DecodeError("TMP tile Z-data offset exceeds i32 limit".to_string()))?;
            rel_cursor = rel_cursor
                .checked_add(diamond_len)
                .ok_or_else(|| AmeError::DecodeError("TMP tile payload exceeds size limit".to_string()))?;
            o
        } else {
            0
        };
        let extra_ofs = if has_extra {
            let o = i32::try_from(rel_cursor)
                .map_err(|_| AmeError::DecodeError("TMP tile extra offset exceeds i32 limit".to_string()))?;
            rel_cursor = rel_cursor
                .checked_add(extra_len)
                .ok_or_else(|| AmeError::DecodeError("TMP tile payload exceeds size limit".to_string()))?;
            o
        } else {
            0
        };
        let extra_z_ofs = if has_extra_z {
            i32::try_from(rel_cursor)
                .map_err(|_| AmeError::DecodeError("TMP tile extra Z-data offset exceeds i32 limit".to_string()))?
        } else {
            0
        };

        payload.extend_from_slice(&tile.x.to_le_bytes());
        payload.extend_from_slice(&tile.y.to_le_bytes());
        payload.extend_from_slice(&extra_ofs.to_le_bytes());
        payload.extend_from_slice(&z_ofs.to_le_bytes());
        payload.extend_from_slice(&extra_z_ofs.to_le_bytes());
        if has_extra {
            payload.extend_from_slice(&tile.extra_x.to_le_bytes());
            payload.extend_from_slice(&tile.extra_y.to_le_bytes());
            payload.extend_from_slice(&tile.extra_width.to_le_bytes());
            payload.extend_from_slice(&tile.extra_height.to_le_bytes());
        } else {
            payload.extend_from_slice(&[0u8; 16]);
        }
        payload.extend_from_slice(&flags.to_le_bytes());
        payload.push(tile.height);
        payload.push(tile.land_type);
        payload.push(tile.ramp_type);
        payload.extend_from_slice(&tile.radar_left);
        payload.extend_from_slice(&tile.radar_right);
        payload.extend_from_slice(&tile.padding);

        if tile.pixels.len() >= diamond_len {
            payload.extend_from_slice(&tile.pixels[..diamond_len]);
        } else {
            payload.extend_from_slice(&tile.pixels);
            payload.resize(payload.len() + (diamond_len - tile.pixels.len()), 0);
        }

        if has_z {
            if let Some(ref z) = tile.z_data {
                payload.extend_from_slice(&z[..diamond_len]);
            }
        }
        if has_extra {
            if let Some(ref ep) = tile.extra_pixels {
                payload.extend_from_slice(&ep[..extra_len]);
            }
        }
        if has_extra_z {
            if let Some(ref ez) = tile.extra_z_data {
                payload.extend_from_slice(&ez[..extra_len]);
            }
        }
    }

    let mut out = Vec::with_capacity(payload_start + payload.len());
    out.extend_from_slice(&(doc.blocks_x as i32).to_le_bytes());
    out.extend_from_slice(&(doc.blocks_y as i32).to_le_bytes());
    out.extend_from_slice(&(doc.block_width as i32).to_le_bytes());
    out.extend_from_slice(&(doc.block_height as i32).to_le_bytes());
    for off in index_table {
        out.extend_from_slice(&off.to_le_bytes());
    }
    out.extend_from_slice(&payload);
    Ok(out)
}

/// Suggests `(palette_filename, game_tag)` matching the theater extension and TMP tile dimensions.
pub fn suggest_tmp_palette(
    file_name: &str,
    block_width: u32,
    block_height: u32,
) -> (String, String) {
    let ext = file_name
        .rsplit('.')
        .next()
        .filter(|_| file_name.contains('.'))
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let is_ts = block_width == 48 && block_height == 24;
    let is_ra2 = block_width == 60 && block_height == 30;
    let is_custom_iso = !is_ts && !is_ra2 && is_valid_isometric_block_size(block_width, block_height);
    let prefer_ts_iso = is_ts || (is_custom_iso && (block_width % 48) == 0 && (block_width % 60) != 0);
    let prefer_ra2_iso = is_ra2 || (is_custom_iso && !prefer_ts_iso);

    let (pal, tag) = match ext.as_str() {
        "tem" => {
            if prefer_ts_iso {
                ("isotem.pal", "TS")
            } else if prefer_ra2_iso {
                ("isotem.pal", "RA2")
            } else {
                ("temperat.pal", "TD")
            }
        }
        "sno" => {
            if prefer_ts_iso {
                ("isosno.pal", "TS")
            } else if prefer_ra2_iso {
                ("isosno.pal", "RA2")
            } else {
                ("snow.pal", "RA1")
            }
        }
        "urb" => {
            if prefer_ts_iso {
                ("isotem.pal", "TS")
            } else {
                ("isourb.pal", "RA2")
            }
        }
        "ubn" => ("isoubn.pal", "YR"),
        "des" => {
            if prefer_ra2_iso || prefer_ts_iso {
                ("isodes.pal", "YR")
            } else {
                ("temperat.pal", "TD")
            }
        }
        "lun" => ("isolun.pal", "YR"),
        "int" => ("interior.pal", "RA1"),
        "win" => ("snow.pal", "RA1"),
        "jun" | "juv" => ("isotem.pal", "TS"),
        "icn" => ("temperat.pal", "TD"),
        _ => {
            if prefer_ts_iso {
                ("isotem.pal", "TS")
            } else if prefer_ra2_iso {
                ("isotem.pal", "RA2")
            } else {
                ("temperat.pal", "RA1")
            }
        }
    };

    (pal.to_string(), tag.to_string())
}

/// Refines [`suggest_tmp_palette`] when the exact classic variant (`ClassicTd` vs `ClassicRa`) is known.
#[allow(dead_code)]
pub fn suggest_tmp_palette_for_doc(file_name: &str, doc: &TmpDocument) -> (String, String) {
    let (pal, tag) = suggest_tmp_palette(file_name, doc.block_width, doc.block_height);
    match doc.variant {
        TmpVariant::ClassicRa if pal == "temperat.pal" => (pal, "RA1".to_string()),
        TmpVariant::ClassicTd if pal == "snow.pal" => ("temperat.pal".to_string(), "TD".to_string()),
        TmpVariant::ClassicTd if tag == "RA1" && pal != "interior.pal" => (pal, "TD".to_string()),
        _ => (pal, tag),
    }
}

/// Computes `(radar_left, radar_right)` RGB averages from the non-zero pixels of a tile
/// mapped through `palette_rgb8`.
pub fn compute_auto_radar_colors(
    tile: &TmpTile,
    block_width: u32,
    block_height: u32,
    is_classic: bool,
    palette_rgb8: &[[u8; 3]; 256],
) -> ([u8; 3], [u8; 3]) {
    let bw = block_width as usize;
    let bh = block_height as usize;
    let mid_x = bw / 2;

    let mut left_sum = [0u64; 3];
    let mut left_cnt = 0u64;
    let mut right_sum = [0u64; 3];
    let mut right_cnt = 0u64;

    if is_classic {
        for py in 0..bh {
            for px in 0..bw {
                let idx = tile.pixels.get(py * bw + px).copied().unwrap_or(0);
                if idx == 0 {
                    continue;
                }
                let rgb = palette_rgb8[idx as usize];
                if px < mid_x {
                    left_sum[0] += rgb[0] as u64;
                    left_sum[1] += rgb[1] as u64;
                    left_sum[2] += rgb[2] as u64;
                    left_cnt += 1;
                } else {
                    right_sum[0] += rgb[0] as u64;
                    right_sum[1] += rgb[1] as u64;
                    right_sum[2] += rgb[2] as u64;
                    right_cnt += 1;
                }
            }
        }
    } else {
        for_each_diamond_row(bw, bh, |_row, x_off, row_w, data_off| {
            for j in 0..row_w {
                let idx = tile.pixels.get(data_off + j).copied().unwrap_or(0);
                if idx == 0 {
                    continue;
                }
                let rgb = palette_rgb8[idx as usize];
                let px = x_off + j;
                if px < mid_x {
                    left_sum[0] += rgb[0] as u64;
                    left_sum[1] += rgb[1] as u64;
                    left_sum[2] += rgb[2] as u64;
                    left_cnt += 1;
                } else {
                    right_sum[0] += rgb[0] as u64;
                    right_sum[1] += rgb[1] as u64;
                    right_sum[2] += rgb[2] as u64;
                    right_cnt += 1;
                }
            }
        });
    }

    let total_cnt = left_cnt + right_cnt;
    if total_cnt == 0 {
        return ([0, 0, 0], [0, 0, 0]);
    }
    let avg = |s: [u64; 3], c: u64| -> [u8; 3] {
        [
            ((s[0] + c / 2) / c) as u8,
            ((s[1] + c / 2) / c) as u8,
            ((s[2] + c / 2) / c) as u8,
        ]
    };
    let overall = avg(
        [
            left_sum[0] + right_sum[0],
            left_sum[1] + right_sum[1],
            left_sum[2] + right_sum[2],
        ],
        total_cnt,
    );
    let left_rgb = if left_cnt > 0 { avg(left_sum, left_cnt) } else { overall };
    let right_rgb = if right_cnt > 0 { avg(right_sum, right_cnt) } else { overall };
    (left_rgb, right_rgb)
}

/// Applies a [`TmpTileMetaPatch`] to an isometric [`TmpDocument`], returning `true` if any
/// tile metadata changed. Rejects classic read-only TMP files.
pub fn apply_tmp_tile_patch(
    doc: &mut TmpDocument,
    patch: &TmpTileMetaPatch,
    auto_radar_palette: Option<&[[u8; 3]; 256]>,
) -> AmeResult<bool> {
    if doc.variant.is_classic() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only and cannot be edited".to_string(),
        ));
    }
    if !patch.apply_all {
        if patch.slot_index >= doc.tiles.len() {
            return Err(AmeError::InvalidPath(format!(
                "Tile slot {} out of range (total slots: {})",
                patch.slot_index,
                doc.tiles.len()
            )));
        }
        if doc.tiles[patch.slot_index].is_none() {
            return Err(AmeError::NotFound(format!(
                "Tile slot {} is empty",
                patch.slot_index
            )));
        }
    }

    let bw = doc.block_width;
    let bh = doc.block_height;
    let mut changed = false;

    for (idx, slot_opt) in doc.tiles.iter_mut().enumerate() {
        if !patch.apply_all && idx != patch.slot_index {
            continue;
        }
        let Some(tile) = slot_opt.as_mut() else {
            continue;
        };

        if let Some(h) = patch.height {
            if tile.height != h {
                tile.height = h;
                changed = true;
            }
        }
        if let Some(lt) = patch.land_type {
            if tile.land_type != lt {
                tile.land_type = lt;
                changed = true;
            }
        }
        if let Some(rt) = patch.ramp_type {
            if tile.ramp_type != rt {
                tile.ramp_type = rt;
                changed = true;
            }
        }
        if let Some(dmg) = patch.has_damaged {
            let next_flags = if dmg {
                tile.flags | TMP_FLAG_DAMAGED
            } else {
                tile.flags & !TMP_FLAG_DAMAGED
            };
            if tile.flags != next_flags {
                tile.flags = next_flags;
                changed = true;
            }
        }
        if let Some(pal) = auto_radar_palette {
            let (l, r) = compute_auto_radar_colors(tile, bw, bh, false, pal);
            if tile.radar_left != l || tile.radar_right != r {
                tile.radar_left = l;
                tile.radar_right = r;
                changed = true;
            }
        } else {
            if let Some(rl) = patch.radar_left {
                if tile.radar_left != rl {
                    tile.radar_left = rl;
                    changed = true;
                }
            }
            if let Some(rr) = patch.radar_right {
                if tile.radar_right != rr {
                    tile.radar_right = rr;
                    changed = true;
                }
            }
        }
    }

    Ok(changed)
}

/// Exact Z-Data visualization lookup table:
/// - `0..=31` maps to rounded linear grayscale (`0` black to `255` white).
/// - `255` maps to opaque black void (`[0, 0, 0, 255]`).
/// - `32..=254` maps to solid alert red (`[255, 0, 0, 255]`).
#[inline]
pub fn map_z_data_rgba(z: u8) -> [u8; 4] {
    if z < 32 {
        let gray = ((z as u32 * 255 + 15) / 31) as u8;
        [gray, gray, gray, 255]
    } else if z == 255 {
        [0, 0, 0, 255]
    } else {
        [255, 0, 0, 255]
    }
}

/// Distinct muted fills cycled per slot inside `Placeholders` view mode.
const PLACEHOLDER_FILLS: [[u8; 3]; 8] = [
    [34, 197, 94],
    [59, 130, 246],
    [234, 179, 8],
    [168, 85, 247],
    [20, 184, 166],
    [244, 114, 182],
    [132, 204, 22],
    [56, 189, 248],
];

/// Maximum thumbnail edge length emitted by [`render_tmp_tile_thumbs`] before nearest scaling.
const MAX_THUMB_EDGE: usize = 256;

/// Merges a slice of [`TmpSelectionPart`] values into deduplicated `(base, extra)` masks per slot.
fn merge_selection_parts(parts: &[TmpSelectionPart]) -> HashMap<usize, (bool, bool)> {
    let mut map: HashMap<usize, (bool, bool)> = HashMap::new();
    for item in parts {
        let entry = map.entry(item.slot).or_insert((false, false));
        match item.part {
            TmpPartKind::Base => entry.0 = true,
            TmpPartKind::Extra => entry.1 = true,
            TmpPartKind::Both => {
                entry.0 = true;
                entry.1 = true;
            }
        }
    }
    map
}

/// Computes the canonical row-wise depth byte for an isometric diamond cell of height `bh`,
/// matching standard full-slope (`is_half = false`) and half-height flat-top
/// (`is_half = true`) terrain depth ramps across standard and extended cell dimensions.
fn compute_iso_cell_z_row(row: usize, bh: usize, is_half: bool) -> u8 {
    let max_z = bh.saturating_sub(1).min(255);
    let full = max_z.saturating_sub(row) as u8;
    if is_half {
        full.min((bh / 2).min(255) as u8)
    } else {
        full
    }
}

/// Computes normalized Z-Data byte for procedural preset generation in `0..=254` (or `255` for void).
fn eval_z_data_preset(
    preset: &str,
    u: f32,
    v: f32,
    lo: u8,
    hi: u8,
    invert: bool,
) -> AmeResult<u8> {
    let key = preset.trim().to_ascii_lowercase();
    if key == "clear_void" {
        return Ok(255);
    }
    let mut t = match key.as_str() {
        "flat" => 0.0f32,
        "slope_n" | "cell_full" => 1.0 - v,
        "cell_half" => (1.0 - v).min(0.5),
        "slope_s" => v,
        "slope_w" => 1.0 - u,
        "slope_e" => u,
        "slope_nw" => 1.0 - 0.5 * (u + v),
        "slope_ne" => 0.5 * (u + (1.0 - v)),
        "slope_se" => 0.5 * (u + v),
        "slope_sw" => 0.5 * ((1.0 - u) + v),
        "peak" => (1.0 - ((u - 0.5).abs() + (v - 0.5).abs())).clamp(0.0, 1.0),
        "valley" => ((u - 0.5).abs() + (v - 0.5).abs()).clamp(0.0, 1.0),
        "cone" => (1.0 - ((u - 0.5).hypot(v - 0.5) * 2.0)).clamp(0.0, 1.0),
        "cliff_left" => (1.0 - ((u - 0.35) / 0.30).clamp(0.0, 1.0)).clamp(0.0, 1.0),
        "cliff_right" => ((u - 0.35) / 0.30).clamp(0.0, 1.0),
        "mirror_peak" => (1.0 - (2.0 * (u - 0.5).abs())).clamp(0.0, 1.0),
        "mirror_valley" => (2.0 * (u - 0.5).abs()).clamp(0.0, 1.0),
        _ => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unknown Z-Data preset '{preset}'"
            )));
        }
    };
    if invert {
        t = 1.0 - t;
    }
    let val = (lo as f32 + (hi - lo) as f32 * t.clamp(0.0, 1.0))
        .round()
        .clamp(0.0, 254.0) as u8;
    Ok(val)
}

/// Ensures `doc` contains at least `(min_bx x min_by)` slots, preserving existing `(gx, gy)` placements.
fn ensure_grid_capacity(doc: &mut TmpDocument, min_bx: u32, min_by: u32) -> AmeResult<()> {
    let old_bx = doc.blocks_x.max(1);
    let old_by = doc.blocks_y.max(1);
    let new_bx = old_bx.max(min_bx);
    let new_by = old_by.max(min_by);
    if (new_bx as usize) > MAX_GRID_DIM || (new_by as usize) > MAX_GRID_DIM {
        return Err(AmeError::DecodeError(format!(
            "TMP grid dimensions ({new_bx}x{new_by}) exceed safety limit ({MAX_GRID_DIM}x{MAX_GRID_DIM})"
        )));
    }
    let new_total = (new_bx as usize)
        .checked_mul(new_by as usize)
        .filter(|&n| n <= MAX_TOTAL_SLOTS)
        .ok_or_else(|| {
            AmeError::DecodeError(format!(
                "TMP total tile slots ({new_bx}x{new_by}) exceed safety limit ({MAX_TOTAL_SLOTS})"
            ))
        })?;

    if new_bx == old_bx && doc.tiles.len() == new_total {
        doc.blocks_x = new_bx;
        doc.blocks_y = new_by;
        return Ok(());
    }
    if new_bx == old_bx {
        doc.tiles.resize(new_total, None);
        doc.blocks_x = new_bx;
        doc.blocks_y = new_by;
        return Ok(());
    }

    let mut next_tiles = vec![None; new_total];
    for (slot, item) in doc.tiles.drain(..).enumerate() {
        let gx = (slot as u32) % old_bx;
        let gy = (slot as u32) / old_bx;
        let dst = (gy as usize) * (new_bx as usize) + (gx as usize);
        if dst < next_tiles.len() {
            next_tiles[dst] = item;
        }
    }
    doc.tiles = next_tiles;
    doc.blocks_x = new_bx;
    doc.blocks_y = new_by;
    Ok(())
}

/// Finds the first empty slot in `doc`, appending one grid row if full (up to `MAX_GRID_DIM`).
fn alloc_empty_slot(doc: &mut TmpDocument) -> AmeResult<usize> {
    if let Some(pos) = doc.tiles.iter().position(|t| t.is_none()) {
        return Ok(pos);
    }
    let bx = doc.blocks_x.max(1);
    let by = doc.blocks_y.max(1);
    ensure_grid_capacity(doc, bx, by.saturating_add(1))?;
    doc.tiles
        .iter()
        .position(|t| t.is_none())
        .ok_or_else(|| AmeError::DecodeError("Failed to allocate empty TMP tile slot".to_string()))
}

/// Applies a [`TmpStructureOp`] to an isometric [`TmpDocument`], returning `true` if modified.
/// Rejects read-only classic TD/RA1 TMP files.
pub fn apply_tmp_structure_op(
    doc: &mut TmpDocument,
    op: &TmpStructureOp,
    auto_radar_palette: Option<&[[u8; 3]; 256]>,
) -> AmeResult<bool> {
    if doc.variant.is_classic() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only and cannot be edited".to_string(),
        ));
    }

    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let half_bw = (bw / 2) as i32;
    let half_bh = (bh / 2) as i32;
    let diamond_len = isometric_diamond_byte_len(doc.block_width, doc.block_height);

    match op {
        TmpStructureOp::MoveTiles { targets, dx, dy } => {
            if *dx == 0 && *dy == 0 || targets.is_empty() {
                return Ok(false);
            }
            let merged = merge_selection_parts(targets);
            let mut changed = false;
            for (slot, (move_base, move_extra)) in merged {
                let Some(Some(tile)) = doc.tiles.get_mut(slot) else {
                    continue;
                };
                if move_base {
                    tile.x = tile
                        .x
                        .checked_add(*dx)
                        .ok_or_else(|| AmeError::DecodeError("Tile X offset overflow".to_string()))?;
                    tile.y = tile
                        .y
                        .checked_add(*dy)
                        .ok_or_else(|| AmeError::DecodeError("Tile Y offset overflow".to_string()))?;
                    changed = true;
                }
                if move_extra && tile.has_extra() {
                    tile.extra_x = tile
                        .extra_x
                        .checked_add(*dx)
                        .ok_or_else(|| {
                            AmeError::DecodeError("Tile extra X offset overflow".to_string())
                        })?;
                    tile.extra_y = tile
                        .extra_y
                        .checked_add(*dy)
                        .ok_or_else(|| {
                            AmeError::DecodeError("Tile extra Y offset overflow".to_string())
                        })?;
                    changed = true;
                }
            }
            Ok(changed)
        }
        TmpStructureOp::SetTilePos {
            slot,
            x,
            y,
            extra_x,
            extra_y,
        } => {
            if *slot >= doc.tiles.len() {
                return Err(AmeError::InvalidPath(format!(
                    "Tile slot {slot} out of range (total slots: {})",
                    doc.tiles.len()
                )));
            }
            let Some(tile) = doc.tiles[*slot].as_mut() else {
                return Err(AmeError::NotFound(format!("Tile slot {slot} is empty")));
            };
            let mut changed = false;
            if let Some(nx) = *x {
                if tile.x != nx {
                    tile.x = nx;
                    changed = true;
                }
            }
            if let Some(ny) = *y {
                if tile.y != ny {
                    tile.y = ny;
                    changed = true;
                }
            }
            if let Some(nex) = *extra_x {
                if tile.extra_x != nex {
                    tile.extra_x = nex;
                    changed = true;
                }
            }
            if let Some(ney) = *extra_y {
                if tile.extra_y != ney {
                    tile.extra_y = ney;
                    changed = true;
                }
            }
            Ok(changed)
        }
        TmpStructureOp::AddTile { grid_x, grid_y } => {
            let cur_bx = doc.blocks_x.max(1);
            let anchor = doc.tiles.iter().enumerate().find_map(|(i, t)| {
                let tile = t.as_ref()?;
                let agx = (i as u32) % cur_bx;
                let agy = (i as u32) / cur_bx;
                Some((agx as i64, agy as i64, tile.x as i64, tile.y as i64))
            });

            let target_slot = match (*grid_x, *grid_y) {
                (Some(gx), Some(gy)) => {
                    ensure_grid_capacity(doc, gx.saturating_add(1), gy.saturating_add(1))?;
                    let s = (gy as usize) * (doc.blocks_x as usize) + (gx as usize);
                    if doc.tiles.get(s).and_then(|t| t.as_ref()).is_some() {
                        return Err(AmeError::AlreadyExists(format!(
                            "Tile slot ({gx}, {gy}) is already occupied"
                        )));
                    }
                    s
                }
                (Some(gx), None) => {
                    ensure_grid_capacity(doc, gx.saturating_add(1), doc.blocks_y.max(1))?;
                    let bx = doc.blocks_x as usize;
                    let found = (0..doc.blocks_y as usize)
                        .map(|gy| gy * bx + gx as usize)
                        .find(|&s| doc.tiles[s].is_none());
                    if let Some(s) = found {
                        s
                    } else {
                        let new_gy = doc.blocks_y;
                        ensure_grid_capacity(doc, doc.blocks_x, new_gy.saturating_add(1))?;
                        (new_gy as usize) * (doc.blocks_x as usize) + gx as usize
                    }
                }
                (None, Some(gy)) => {
                    ensure_grid_capacity(doc, doc.blocks_x.max(1), gy.saturating_add(1))?;
                    let bx = doc.blocks_x as usize;
                    let row_start = (gy as usize) * bx;
                    let found = (0..bx)
                        .map(|gx| row_start + gx)
                        .find(|&s| doc.tiles[s].is_none());
                    if let Some(s) = found {
                        s
                    } else {
                        let new_gx = doc.blocks_x;
                        ensure_grid_capacity(doc, new_gx.saturating_add(1), doc.blocks_y)?;
                        (gy as usize) * (doc.blocks_x as usize) + new_gx as usize
                    }
                }
                (None, None) => alloc_empty_slot(doc)?,
            };

            let bx = doc.blocks_x.max(1);
            let tgx = ((target_slot as u32) % bx) as i64;
            let tgy = ((target_slot as u32) / bx) as i64;
            let (px64, py64) = if let Some((agx, agy, ax, ay)) = anchor {
                let dgx = tgx - agx;
                let dgy = tgy - agy;
                (
                    ax + (half_bw as i64) * (dgx - dgy),
                    ay + (half_bh as i64) * (dgx + dgy),
                )
            } else {
                (
                    (half_bw as i64) * (tgx - tgy),
                    (half_bh as i64) * (tgx + tgy),
                )
            };
            let px = i32::try_from(px64)
                .map_err(|_| AmeError::DecodeError("New tile X out of i32 range".to_string()))?;
            let py = i32::try_from(py64)
                .map_err(|_| AmeError::DecodeError("New tile Y out of i32 range".to_string()))?;

            doc.tiles[target_slot] = Some(TmpTile {
                x: px,
                y: py,
                extra_x: 0,
                extra_y: 0,
                extra_width: 0,
                extra_height: 0,
                flags: TMP_FLAG_ZDATA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![0u8; diamond_len],
                z_data: Some(vec![0u8; diamond_len]),
                extra_pixels: None,
                extra_z_data: None,
            });
            Ok(true)
        }
        TmpStructureOp::DuplicateTiles { slots } => {
            if slots.is_empty() {
                return Ok(false);
            }
            let mut seen = HashSet::new();
            let mut clones = Vec::new();
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                if let Some(Some(orig)) = doc.tiles.get(s) {
                    let mut dup = orig.clone();
                    dup.x = dup.x.saturating_add(half_bw);
                    dup.y = dup.y.saturating_add(half_bh);
                    if dup.has_extra() {
                        dup.extra_x = dup.extra_x.saturating_add(half_bw);
                        dup.extra_y = dup.extra_y.saturating_add(half_bh);
                    }
                    clones.push(dup);
                }
            }
            if clones.is_empty() {
                return Ok(false);
            }
            for dup in clones {
                let dst = alloc_empty_slot(doc)?;
                doc.tiles[dst] = Some(dup);
            }
            Ok(true)
        }
        TmpStructureOp::DeleteTiles { slots } => {
            let mut changed = false;
            for &s in slots {
                if let Some(slot_opt) = doc.tiles.get_mut(s) {
                    if slot_opt.is_some() {
                        *slot_opt = None;
                        changed = true;
                    }
                }
            }
            Ok(changed)
        }
        TmpStructureOp::ClearExtra { slots } => {
            let mut changed = false;
            for &s in slots {
                if let Some(Some(tile)) = doc.tiles.get_mut(s) {
                    let had_extra = (tile.flags & TMP_FLAG_EXTRA) != 0
                        || tile.extra_pixels.is_some()
                        || tile.extra_z_data.is_some()
                        || tile.extra_width != 0
                        || tile.extra_height != 0;
                    if had_extra {
                        tile.flags &= !TMP_FLAG_EXTRA;
                        tile.extra_x = 0;
                        tile.extra_y = 0;
                        tile.extra_width = 0;
                        tile.extra_height = 0;
                        tile.extra_pixels = None;
                        tile.extra_z_data = None;
                        changed = true;
                    }
                }
            }
            Ok(changed)
        }
        TmpStructureOp::ReorderTile { from_slot, to_slot } => {
            if *from_slot >= doc.tiles.len() || *to_slot >= doc.tiles.len() {
                return Err(AmeError::InvalidPath(format!(
                    "Reorder slot out of range ({from_slot} -> {to_slot}, total: {})",
                    doc.tiles.len()
                )));
            }
            if from_slot == to_slot {
                return Ok(false);
            }
            doc.tiles.swap(*from_slot, *to_slot);
            Ok(true)
        }
        TmpStructureOp::ReorderTiles { order } => {
            let n = doc.tiles.len();
            if order.len() != n {
                return Err(AmeError::InvalidPath(format!(
                    "Reorder permutation length mismatch (got {}, expected {n})",
                    order.len()
                )));
            }
            let mut seen = vec![false; n];
            let mut identity = true;
            for (dst, &src) in order.iter().enumerate() {
                if src >= n || seen[src] {
                    return Err(AmeError::InvalidPath(format!(
                        "Invalid reorder permutation index {src} (total slots: {n})"
                    )));
                }
                seen[src] = true;
                if src != dst {
                    identity = false;
                }
            }
            if identity {
                return Ok(false);
            }
            let mut old_tiles = std::mem::take(&mut doc.tiles);
            let mut next_tiles = Vec::with_capacity(n);
            for &src in order {
                next_tiles.push(old_tiles[src].take());
            }
            doc.tiles = next_tiles;
            Ok(true)
        }
        TmpStructureOp::ImplantExtra { from_slot, to_slot } => {
            let n = doc.tiles.len();
            if *from_slot >= n || *to_slot >= n {
                return Err(AmeError::InvalidPath(format!(
                    "Implant slot out of range ({from_slot} -> {to_slot}, total: {n})"
                )));
            }
            if from_slot == to_slot {
                return Ok(false);
            }
            let src_has_extra = doc.tiles[*from_slot]
                .as_ref()
                .map_or(false, |t| t.has_extra());
            if !src_has_extra {
                return Ok(false);
            }
            match doc.tiles[*to_slot].as_ref() {
                None => {
                    return Err(AmeError::NotFound(format!(
                        "Target tile slot {to_slot} is empty"
                    )));
                }
                Some(dst) if dst.has_extra() => {
                    return Err(AmeError::AlreadyExists(format!(
                        "Target tile slot {to_slot} already has extra data"
                    )));
                }
                Some(_) => {}
            }
            let (ex, ey, ew, eh, epix, ezd) = {
                let src = doc.tiles[*from_slot].as_mut().expect("checked src");
                let out = (
                    src.extra_x,
                    src.extra_y,
                    src.extra_width,
                    src.extra_height,
                    src.extra_pixels.take(),
                    src.extra_z_data.take(),
                );
                src.flags &= !TMP_FLAG_EXTRA;
                src.extra_x = 0;
                src.extra_y = 0;
                src.extra_width = 0;
                src.extra_height = 0;
                out
            };
            let dst = doc.tiles[*to_slot].as_mut().expect("checked dst");
            dst.flags |= TMP_FLAG_EXTRA;
            dst.extra_x = ex;
            dst.extra_y = ey;
            dst.extra_width = ew;
            dst.extra_height = eh;
            dst.extra_pixels = epix;
            let extra_len = (ew.max(0) as usize).saturating_mul(eh.max(0) as usize);
            if ezd.is_some() {
                dst.extra_z_data = ezd;
                if (dst.flags & TMP_FLAG_ZDATA) == 0 {
                    dst.flags |= TMP_FLAG_ZDATA;
                }
                if dst
                    .z_data
                    .as_ref()
                    .map_or(true, |v| v.len() != diamond_len)
                {
                    dst.z_data = Some(vec![0u8; diamond_len]);
                }
            } else if (dst.flags & TMP_FLAG_ZDATA) != 0 && extra_len > 0 {
                dst.extra_z_data = Some(vec![0u8; extra_len]);
            }
            Ok(true)
        }
        TmpStructureOp::ApplyBatchMeta {
            slots,
            height,
            land_type,
            ramp_type,
            radar_left,
            radar_right,
            has_damaged,
            ..
        } => {
            if slots.is_empty() {
                return Ok(false);
            }
            let mut seen = HashSet::new();
            let mut changed = false;
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                if let Some(h) = *height {
                    if tile.height != h {
                        tile.height = h;
                        changed = true;
                    }
                }
                if let Some(lt) = *land_type {
                    if tile.land_type != lt {
                        tile.land_type = lt;
                        changed = true;
                    }
                }
                if let Some(rt) = *ramp_type {
                    if tile.ramp_type != rt {
                        tile.ramp_type = rt;
                        changed = true;
                    }
                }
                if let Some(dmg) = *has_damaged {
                    let next_flags = if dmg {
                        tile.flags | TMP_FLAG_DAMAGED
                    } else {
                        tile.flags & !TMP_FLAG_DAMAGED
                    };
                    if tile.flags != next_flags {
                        tile.flags = next_flags;
                        changed = true;
                    }
                }
                if let Some(pal) = auto_radar_palette {
                    let (l, r) =
                        compute_auto_radar_colors(tile, doc.block_width, doc.block_height, false, pal);
                    if tile.radar_left != l || tile.radar_right != r {
                        tile.radar_left = l;
                        tile.radar_right = r;
                        changed = true;
                    }
                } else {
                    if let Some(rl) = *radar_left {
                        if tile.radar_left != rl {
                            tile.radar_left = rl;
                            changed = true;
                        }
                    }
                    if let Some(rr) = *radar_right {
                        if tile.radar_right != rr {
                            tile.radar_right = rr;
                            changed = true;
                        }
                    }
                }
            }
            Ok(changed)
        }
        TmpStructureOp::ApplyZDataPreset {
            targets,
            preset,
            min_z,
            max_z,
            invert,
        } => {
            let clamped_a = (*min_z).min(254);
            let clamped_b = (*max_z).min(254);
            let lo = clamped_a.min(clamped_b);
            let hi = clamped_a.max(clamped_b);
            // Validate preset name upfront even when no tiles match.
            let _ = eval_z_data_preset(preset, 0.5, 0.5, lo, hi, *invert)?;
            if targets.is_empty() {
                return Ok(false);
            }

            let merged = merge_selection_parts(targets);
            let mut changed = false;
            let u_denom = bw.saturating_sub(1).max(1) as f32;
            let v_denom = bh.saturating_sub(2).max(1) as f32;

            for (slot, (do_base, do_extra)) in merged {
                let Some(Some(tile)) = doc.tiles.get_mut(slot) else {
                    continue;
                };
                let can_extra = do_extra && tile.has_extra();
                if !do_base && !can_extra {
                    continue;
                }

                // Ensure base z_data buffer exists so encode_tmp persists TMP_FLAG_ZDATA cleanly.
                if (tile.flags & TMP_FLAG_ZDATA) == 0 {
                    tile.flags |= TMP_FLAG_ZDATA;
                    changed = true;
                }
                if tile
                    .z_data
                    .as_ref()
                    .map_or(true, |v| v.len() != diamond_len)
                {
                    tile.z_data = Some(vec![0u8; diamond_len]);
                    changed = true;
                }

                if do_base {
                    if let Some(ref mut zd) = tile.z_data {
                        let norm_key = preset.trim().to_ascii_lowercase();
                        let cell_ramp_mode = match norm_key.as_str() {
                            "cell_full" => Some(false),
                            "cell_half" => Some(true),
                            _ => None,
                        };
                        let mut preset_err: Option<AmeError> = None;
                        for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                            if preset_err.is_some() {
                                return;
                            }
                            if let Some(is_half) = cell_ramp_mode {
                                let raw_z = compute_iso_cell_z_row(row, bh, is_half);
                                let max_z = bh.saturating_sub(1).min(254) as u8;
                                let val = if *invert {
                                    max_z.saturating_sub(raw_z)
                                } else {
                                    raw_z
                                };
                                for j in 0..row_w {
                                    if let Some(cell) = zd.get_mut(data_off + j) {
                                        if *cell != val {
                                            *cell = val;
                                            changed = true;
                                        }
                                    }
                                }
                                return;
                            }
                            let v = (row as f32 / v_denom).clamp(0.0, 1.0);
                            for j in 0..row_w {
                                let u = ((x_off + j) as f32 / u_denom).clamp(0.0, 1.0);
                                match eval_z_data_preset(preset, u, v, lo, hi, *invert) {
                                    Ok(val) => {
                                        if let Some(cell) = zd.get_mut(data_off + j) {
                                            if *cell != val {
                                                *cell = val;
                                                changed = true;
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        preset_err = Some(e);
                                        break;
                                    }
                                }
                            }
                        });
                        if let Some(e) = preset_err {
                            return Err(e);
                        }
                    }
                }

                if can_extra {
                    let ew = tile.extra_width as usize;
                    let eh = tile.extra_height as usize;
                    let elen = ew.saturating_mul(eh);
                    if tile.extra_z_data.as_ref().map_or(true, |v| v.len() != elen) {
                        tile.extra_z_data = Some(vec![255u8; elen]);
                        changed = true;
                    }
                    let eu_denom = ew.saturating_sub(1).max(1) as f32;
                    let ev_denom = eh.saturating_sub(1).max(1) as f32;
                    let ep_ref = tile.extra_pixels.as_deref();
                    if let Some(ref mut ezd) = tile.extra_z_data {
                        for ey in 0..eh {
                            let v = (ey as f32 / ev_denom).clamp(0.0, 1.0);
                            for ex in 0..ew {
                                let idx = ey * ew + ex;
                                let opaque = ep_ref
                                    .and_then(|ep| ep.get(idx).copied())
                                    .map_or(false, |c| c != 0);
                                let val = if opaque {
                                    let u = (ex as f32 / eu_denom).clamp(0.0, 1.0);
                                    eval_z_data_preset(preset, u, v, lo, hi, *invert)?
                                } else {
                                    255u8
                                };
                                if let Some(cell) = ezd.get_mut(idx) {
                                    if *cell != val {
                                        *cell = val;
                                        changed = true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(changed)
        }
        TmpStructureOp::ApplyZDataBuffer {
            slots,
            target,
            width,
            height,
            data,
        } => {
            if slots.is_empty() {
                return Ok(false);
            }
            let bw = doc.block_width as usize;
            let bh = doc.block_height as usize;
            let diamond_len = (bw * bh) / 2;
            let w = *width as usize;
            let h = *height as usize;
            let expected_len = w
                .checked_mul(h)
                .ok_or_else(|| AmeError::DecodeError("Z-Data buffer dimensions overflow".to_string()))?;
            if data.len() != expected_len {
                return Err(AmeError::DecodeError(format!(
                    "Z-Data buffer length mismatch: expected {expected_len}, got {}",
                    data.len()
                )));
            }
            let norm_target = target.trim().to_ascii_lowercase();
            let mut changed = false;
            let mut seen = HashSet::new();
            match norm_target.as_str() {
                "base" => {
                    if w != bw || h != bh {
                        return Err(AmeError::DecodeError(format!(
                            "Base Z-Data dimensions ({w}x{h}) must match tile size ({bw}x{bh})"
                        )));
                    }
                    let mut packed = vec![255u8; diamond_len];
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let src_row = row * bw;
                        for j in 0..row_w {
                            packed[data_off + j] = data[src_row + x_off + j];
                        }
                    });
                    for &s in slots {
                        if !seen.insert(s) {
                            continue;
                        }
                        if let Some(Some(tile)) = doc.tiles.get_mut(s) {
                            if tile.z_data.as_deref() != Some(packed.as_slice())
                                || (tile.flags & TMP_FLAG_ZDATA) == 0
                            {
                                tile.z_data = Some(packed.clone());
                                tile.flags |= TMP_FLAG_ZDATA;
                                changed = true;
                            }
                        }
                    }
                    Ok(changed)
                }
                "extra" => {
                    if w == 0 || w > MAX_EXTRA_DIM || h == 0 || h > MAX_EXTRA_DIM || expected_len > MAX_EXTRA_PIXELS {
                        return Err(AmeError::DecodeError(format!(
                            "Extra Z-Data dimensions ({w}x{h}) exceed safety limits"
                        )));
                    }
                    for &s in slots {
                        if !seen.insert(s) {
                            continue;
                        }
                        let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                            continue;
                        };
                        if tile.z_data.as_ref().map_or(true, |v| v.len() != diamond_len) {
                            tile.z_data = Some(vec![255u8; diamond_len]);
                        }
                        if !tile.has_extra() {
                            tile.extra_x = tile.x;
                            tile.extra_y = tile.y;
                            tile.extra_width = w as i32;
                            tile.extra_height = h as i32;
                            tile.extra_pixels = Some(vec![0u8; expected_len]);
                            tile.extra_z_data = Some(data.clone());
                        } else {
                            let ow = tile.extra_width.max(0) as usize;
                            let oh = tile.extra_height.max(0) as usize;
                            let nw = ow.max(w);
                            let nh = oh.max(h);
                            let nlen = nw
                                .checked_mul(nh)
                                .filter(|&n| n <= MAX_EXTRA_PIXELS)
                                .ok_or_else(|| {
                                    AmeError::DecodeError(format!(
                                        "Expanded extra overlay ({nw}x{nh}) exceeds safety limit"
                                    ))
                                })?;
                            let mut next_pixels = vec![0u8; nlen];
                            if let Some(ref old_px) = tile.extra_pixels {
                                let copy_h = oh.min(nh);
                                let copy_w = ow.min(nw);
                                for y in 0..copy_h {
                                    let src_off = y * ow;
                                    let dst_off = y * nw;
                                    if src_off + copy_w <= old_px.len() {
                                        next_pixels[dst_off..dst_off + copy_w]
                                            .copy_from_slice(&old_px[src_off..src_off + copy_w]);
                                    }
                                }
                            }
                            let mut next_z = vec![255u8; nlen];
                            for y in 0..h {
                                let src_off = y * w;
                                let dst_off = y * nw;
                                next_z[dst_off..dst_off + w]
                                    .copy_from_slice(&data[src_off..src_off + w]);
                            }
                            tile.extra_width = nw as i32;
                            tile.extra_height = nh as i32;
                            tile.extra_pixels = Some(next_pixels);
                            tile.extra_z_data = Some(next_z);
                        }
                        tile.flags |= TMP_FLAG_EXTRA | TMP_FLAG_ZDATA;
                        changed = true;
                    }
                    Ok(changed)
                }
                other => Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported Z-Data target '{other}' (expected 'base' or 'extra')"
                ))),
            }
        }
        TmpStructureOp::GenerateExtraZFromImage {
            slots,
            mode,
            min_z,
            max_z,
        } => {
            if slots.is_empty() {
                return Ok(false);
            }
            let norm_mode = mode.trim().to_ascii_lowercase();
            if !matches!(
                norm_mode.as_str(),
                "vdown"
                    | "vup"
                    | "hright"
                    | "hleft"
                    | "mirrorv"
                    | "mirrorv_inv"
                    | "mirrorh"
                    | "mirrorh_inv"
                    | "canonical_face"
            ) {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported extra Z generation mode '{mode}'"
                )));
            }
            let (def_lo, def_hi) = if doc.block_width == 48 && doc.block_height == 24 {
                (13u8, 24u8)
            } else if doc.block_width == 60 && doc.block_height == 30 {
                (15u8, 30u8)
            } else {
                let bh_u = doc.block_height as usize;
                (
                    (bh_u / 2).min(254) as u8,
                    bh_u.saturating_sub(1).min(254) as u8,
                )
            };
            let a = min_z.unwrap_or(def_lo).min(254);
            let b = max_z.unwrap_or(def_hi).min(254);
            let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
            let diamond_len = ((doc.block_width as usize) * (doc.block_height as usize)) / 2;
            let mut changed = false;
            let mut seen = HashSet::new();

            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                if !tile.has_extra() {
                    continue;
                }
                let ew = tile.extra_width.max(0) as usize;
                let eh = tile.extra_height.max(0) as usize;
                let elen = ew.saturating_mul(eh);
                let Some(ep) = tile.extra_pixels.as_deref() else {
                    continue;
                };
                if elen == 0 || ep.is_empty() {
                    continue;
                }
                let mut buf = vec![255u8; elen];
                let w_denom = if ew > 1 { (ew - 1) as f64 } else { 0.0 };
                let h_denom = if eh > 1 { (eh - 1) as f64 } else { 0.0 };
                let mid_x = w_denom * 0.5;
                let mid_y = h_denom * 0.5;
                let lo_f = lo as f64;
                let hi_f = hi as f64;
                let span = hi_f - lo_f;
                let bw_i = doc.block_width as i32;
                let half_bh_i = (doc.block_height / 2) as i32;
                let max_rel_x = bw_i.saturating_sub(1) as i64;

                for py in 0..eh {
                    for px in 0..ew {
                        let idx = py * ew + px;
                        let color_idx = ep.get(idx).copied().unwrap_or(0);
                        if color_idx == 0 {
                            continue;
                        }
                        if norm_mode == "canonical_face" {
                            let rel_x = (px as i64) + (tile.extra_x as i64) - (tile.x as i64);
                            let clamped_x = rel_x.clamp(0, max_rel_x) as i32;
                            let edge_dist = clamped_x.min(bw_i.saturating_sub(1) - clamped_x);
                            buf[idx] = (half_bh_i + edge_dist / 2).clamp(0, 254) as u8;
                            continue;
                        }
                        let factor = match norm_mode.as_str() {
                            "vdown" => if h_denom > 0.0 { py as f64 / h_denom } else { 0.0 },
                            "vup" => if h_denom > 0.0 { 1.0 - (py as f64 / h_denom) } else { 0.0 },
                            "hright" => if w_denom > 0.0 { px as f64 / w_denom } else { 0.0 },
                            "hleft" => if w_denom > 0.0 { 1.0 - (px as f64 / w_denom) } else { 0.0 },
                            "mirrorv" => if mid_y > 0.0 { ((py as f64 - mid_y).abs() / mid_y).clamp(0.0, 1.0) } else { 0.0 },
                            "mirrorv_inv" => if mid_y > 0.0 { (1.0 - ((py as f64 - mid_y).abs() / mid_y)).clamp(0.0, 1.0) } else { 0.0 },
                            "mirrorh" => if mid_x > 0.0 { ((px as f64 - mid_x).abs() / mid_x).clamp(0.0, 1.0) } else { 0.0 },
                            "mirrorh_inv" => if mid_x > 0.0 { (1.0 - ((px as f64 - mid_x).abs() / mid_x)).clamp(0.0, 1.0) } else { 0.0 },
                            _ => 0.0,
                        };
                        let curved = factor.clamp(0.0, 1.0).powf(0.9);
                        let val = (lo_f + curved * span).floor().clamp(lo_f, hi_f) as u8;
                        buf[idx] = val;
                    }
                }
                if tile.z_data.as_ref().map_or(true, |v| v.len() != diamond_len) {
                    tile.z_data = Some(vec![255u8; diamond_len]);
                }
                tile.extra_z_data = Some(buf);
                tile.flags |= TMP_FLAG_ZDATA;
                changed = true;
            }
            Ok(changed)
        }
        TmpStructureOp::CreateExtra {
            slots,
            width,
            height,
            offset_x,
            offset_y,
        } => {
            if slots.is_empty() {
                return Ok(false);
            }
            let w = *width as usize;
            let h = *height as usize;
            let nlen = w
                .checked_mul(h)
                .filter(|&n| w > 0 && w <= MAX_EXTRA_DIM && h > 0 && h <= MAX_EXTRA_DIM && n <= MAX_EXTRA_PIXELS)
                .ok_or_else(|| {
                    AmeError::DecodeError(format!(
                        "Extra overlay dimensions ({w}x{h}) are invalid or exceed safety limits"
                    ))
                })?;
            let mut changed = false;
            let mut seen = HashSet::new();
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                let had_extra = tile.has_extra();
                let ow = tile.extra_width.max(0) as usize;
                let oh = tile.extra_height.max(0) as usize;
                let mut next_pixels = vec![0u8; nlen];
                if had_extra {
                    if let Some(ref old_px) = tile.extra_pixels {
                        let copy_h = oh.min(h);
                        let copy_w = ow.min(w);
                        for y in 0..copy_h {
                            let src_off = y * ow;
                            let dst_off = y * w;
                            if src_off + copy_w <= old_px.len() {
                                next_pixels[dst_off..dst_off + copy_w]
                                    .copy_from_slice(&old_px[src_off..src_off + copy_w]);
                            }
                        }
                    }
                }
                if !had_extra {
                    tile.extra_x = tile.x.saturating_add(offset_x.unwrap_or(0));
                    tile.extra_y = tile.y.saturating_add(offset_y.unwrap_or(0));
                } else {
                    if let Some(ox) = offset_x {
                        tile.extra_x = tile.x.saturating_add(*ox);
                    }
                    if let Some(oy) = offset_y {
                        tile.extra_y = tile.y.saturating_add(*oy);
                    }
                }
                tile.extra_width = w as i32;
                tile.extra_height = h as i32;
                tile.extra_pixels = Some(next_pixels);
                tile.flags |= TMP_FLAG_EXTRA;
                if (tile.flags & TMP_FLAG_ZDATA) != 0 || tile.extra_z_data.is_some() {
                    let mut next_z = vec![255u8; nlen];
                    if let Some(ref old_z) = tile.extra_z_data {
                        let copy_h = oh.min(h);
                        let copy_w = ow.min(w);
                        for y in 0..copy_h {
                            let src_off = y * ow;
                            let dst_off = y * w;
                            if src_off + copy_w <= old_z.len() {
                                next_z[dst_off..dst_off + copy_w]
                                    .copy_from_slice(&old_z[src_off..src_off + copy_w]);
                            }
                        }
                    }
                    tile.extra_z_data = Some(next_z);
                }
                changed = true;
            }
            Ok(changed)
        }
    }
}

/// Allocates an empty slot in `doc`, expanding grid dimensions if all current slots are occupied.
pub(crate) fn alloc_empty_tmp_slot(doc: &mut TmpDocument) -> AmeResult<usize> {
    alloc_empty_slot(doc)
}

/// Computes per-slot overlap flags using exact isometric diamond math (`|dx|*bh + |dy|*bw < bw*bh`)
/// for TS/RA2 tiles and exact `(x, y)` coordinate equality for classic 24x24 tiles.
fn compute_tile_overlap_flags(doc: &TmpDocument) -> Vec<bool> {
    let mut flags = vec![false; doc.tiles.len()];
    if doc.variant.is_classic() {
        let mut pos_counts: HashMap<(i32, i32), usize> = HashMap::new();
        for tile in doc.tiles.iter().flatten() {
            *pos_counts.entry((tile.x, tile.y)).or_insert(0) += 1;
        }
        for (slot, tile_opt) in doc.tiles.iter().enumerate() {
            if let Some(tile) = tile_opt {
                flags[slot] = pos_counts.get(&(tile.x, tile.y)).copied().unwrap_or(0) > 1;
            }
        }
        return flags;
    }
    let bw = i128::from(doc.block_width.max(1));
    let bh = i128::from(doc.block_height.max(1));
    let threshold = bw.saturating_mul(bh);
    let present: Vec<(usize, i128, i128)> = doc
        .tiles
        .iter()
        .enumerate()
        .filter_map(|(i, t)| t.as_ref().map(|tile| (i, i128::from(tile.x), i128::from(tile.y))))
        .collect();
    for a in 0..present.len() {
        let (ia, xa, ya) = present[a];
        for &(ib, xb, yb) in &present[(a + 1)..] {
            let dx = (xa - xb).abs();
            let dy = (ya - yb).abs();
            if dx.saturating_mul(bh).saturating_add(dy.saturating_mul(bw)) < threshold {
                flags[ia] = true;
                flags[ib] = true;
            }
        }
    }
    flags
}

/// Quantizes an opaque RGB8 color to the nearest non-zero palette index (`1..=255`) using
/// Perceptual Redmean distance.
pub fn quantize_rgb8_redmean(r: u8, g: u8, b: u8, palette_rgb8: &[[u8; 3]; 256]) -> u8 {
    let r0 = r as i64;
    let g0 = g as i64;
    let b0 = b as i64;
    let mut best_idx = 1u8;
    let mut best_dist = i64::MAX;
    for (i, &[pr, pg, pb]) in palette_rgb8.iter().enumerate().skip(1) {
        let dr = r0 - pr as i64;
        let dg = g0 - pg as i64;
        let db = b0 - pb as i64;
        let rmean = (r0 + pr as i64) / 2;
        let dist = (512 + rmean) * dr * dr + 1024 * dg * dg + (767 - rmean) * db * db;
        if dist < best_dist {
            best_dist = dist;
            best_idx = i as u8;
            if dist == 0 {
                break;
            }
        }
    }
    best_idx
}

fn default_grayscale_palette() -> [[u8; 3]; 256] {
    let mut pal = [[0u8; 3]; 256];
    for (i, slot) in pal.iter_mut().enumerate() {
        let v = i as u8;
        *slot = [v, v, v];
    }
    pal
}

/// Renders a specific TMP layer (`image`, `zdata`, `zdata_raw`, `placeholders`) and scope
/// (`merged`, `cell`, `extra`, `canvas`) into an RGBA8 buffer suitable for PNG export or clipboard copy.
pub fn render_tmp_layer_rgba(
    doc: &TmpDocument,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
    layer: &str,
    scope: &str,
    slot: Option<usize>,
    transparent_bg: bool,
) -> AmeResult<TmpCompositeRgba> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum LayerKind {
        Image,
        Zdata,
        ZdataRaw,
        Placeholders,
    }

    let norm_layer = layer.trim().to_ascii_lowercase();
    let norm_scope = scope.trim().to_ascii_lowercase();
    let layer_kind = match norm_layer.as_str() {
        "image" => LayerKind::Image,
        "zdata" => LayerKind::Zdata,
        "zdata_raw" => LayerKind::ZdataRaw,
        "placeholders" => LayerKind::Placeholders,
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported TMP layer '{other}' (expected 'image', 'zdata', 'zdata_raw', or 'placeholders')"
            )));
        }
    };
    let pal = palette_rgb8.copied().unwrap_or_else(default_grayscale_palette);
    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;

    let fill_void_bg = |rgba: &mut [u8]| {
        if !transparent_bg {
            for px in rgba.chunks_exact_mut(4) {
                if px[3] == 0 {
                    px[0] = 0;
                    px[1] = 0;
                    px[2] = 0;
                    px[3] = 255;
                }
            }
        }
    };

    match norm_scope.as_str() {
        "canvas" => {
            if layer_kind == LayerKind::ZdataRaw {
                let bounds = doc.compute_bounds()?;
                let cw = bounds.width as usize;
                let ch = bounds.height as usize;
                let mut rgba = vec![0u8; cw * ch * 4];
                let mut depth_buf = vec![u16::MAX; cw * ch];
                let half_bh = (bh / 2) as i32;
                let is_classic = doc.variant.is_classic();
                for tile in doc.tiles.iter().flatten() {
                    let elev = if is_classic {
                        0
                    } else {
                        (tile.height as i32) * half_bh
                    };
                    let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
                    let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
                    let base_depth = TMP_REAL_DEPTH_ORIGIN - ly - (bh as i32) - elev;
                    if let Some(ref zd) = tile.z_data {
                        if is_classic {
                            for row in 0..bh {
                                let py = ly + row as i32;
                                if py < 0 || py >= ch as i32 {
                                    continue;
                                }
                                for col in 0..bw {
                                    let px = lx + col as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let z = zd.get(row * bw + col).copied().unwrap_or(255);
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&[z, z, z, 255]);
                                }
                            }
                        } else {
                            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                                let py = ly + row as i32;
                                if py < 0 || py >= ch as i32 {
                                    return;
                                }
                                for j in 0..row_w {
                                    let px = lx + (x_off + j) as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let z = zd.get(data_off + j).copied().unwrap_or(255);
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    let pixel_depth = (base_depth + z as i32).clamp(0, 0xFFFE) as u16;
                                    if depth_buf[p_idx] >= pixel_depth {
                                        depth_buf[p_idx] = pixel_depth;
                                        rgba[p_idx * 4..p_idx * 4 + 4]
                                            .copy_from_slice(&[z, z, z, 255]);
                                    }
                                }
                            });
                        }
                    }
                    if !is_classic && tile.has_extra() {
                        if let (Some(ep), Some(ezd)) = (
                            tile.extra_pixels.as_deref(),
                            tile.extra_z_data.as_deref().filter(|v| !v.is_empty()),
                        ) {
                            let ew = tile.extra_width as usize;
                            let eh = tile.extra_height as usize;
                            let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                            let ely = (((tile.extra_y as i64) - (elev as i64))
                                - (bounds.origin_y as i64)) as i32;
                            for ey in 0..eh {
                                let py = ely + ey as i32;
                                if py < 0 || py >= ch as i32 {
                                    continue;
                                }
                                for ex in 0..ew {
                                    let px = elx + ex as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let e_idx = ey * ew + ex;
                                    if ep.get(e_idx).copied().unwrap_or(0) == 0 {
                                        continue;
                                    }
                                    let ez = ezd.get(e_idx).copied().unwrap_or(255);
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    let pixel_depth =
                                        (base_depth + ez as i32).clamp(0, 0xFFFE) as u16;
                                    if depth_buf[p_idx] >= pixel_depth {
                                        depth_buf[p_idx] = pixel_depth;
                                        rgba[p_idx * 4..p_idx * 4 + 4]
                                            .copy_from_slice(&[ez, ez, ez, 255]);
                                    }
                                }
                            }
                        }
                    }
                }
                fill_void_bg(&mut rgba);
                return Ok(TmpCompositeRgba {
                    width: bounds.width,
                    height: bounds.height,
                    rgba,
                });
            }
            let view_mode = match layer_kind {
                LayerKind::Image => TmpViewMode::Normal,
                LayerKind::Zdata => TmpViewMode::Zdata,
                LayerKind::Placeholders => TmpViewMode::Placeholders,
                LayerKind::ZdataRaw => unreachable!(),
            };
            if view_mode == TmpViewMode::Zdata && transparent_bg {
                let bounds = doc.compute_bounds()?;
                let cw = bounds.width as usize;
                let ch = bounds.height as usize;
                let mut rgba = vec![0u8; cw * ch * 4];
                let mut z_valid = vec![false; cw * ch];
                let half_bh = (bh / 2) as i32;
                for tile in doc.tiles.iter().flatten() {
                    let elev = if doc.variant.is_classic() {
                        0
                    } else {
                        (tile.height as i32) * half_bh
                    };
                    let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
                    let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
                    if let Some(ref zd) = tile.z_data {
                        if doc.variant.is_classic() {
                            for row in 0..bh {
                                let py = ly + row as i32;
                                if py < 0 || py >= ch as i32 {
                                    continue;
                                }
                                for col in 0..bw {
                                    let px = lx + col as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let z = zd.get(row * bw + col).copied().unwrap_or(255);
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    if z < 32 {
                                        rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&map_z_data_rgba(z));
                                        z_valid[p_idx] = true;
                                    } else if z != 255 && !z_valid[p_idx] {
                                        rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&[255, 0, 0, 255]);
                                    }
                                }
                            }
                        } else {
                            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                                let py = ly + row as i32;
                                if py < 0 || py >= ch as i32 {
                                    return;
                                }
                                for j in 0..row_w {
                                    let px = lx + (x_off + j) as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let z = zd.get(data_off + j).copied().unwrap_or(255);
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    if z < 32 {
                                        rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&map_z_data_rgba(z));
                                        z_valid[p_idx] = true;
                                    } else if z != 255 && !z_valid[p_idx] {
                                        rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&[255, 0, 0, 255]);
                                    }
                                }
                            });
                        }
                    }
                    if tile.has_extra() {
                        if let Some(ref ezd) = tile.extra_z_data {
                            let ew = tile.extra_width as usize;
                            let eh = tile.extra_height as usize;
                            let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                            let ely = (((tile.extra_y as i64) - (elev as i64))
                                - (bounds.origin_y as i64)) as i32;
                            for ey in 0..eh {
                                let py = ely + ey as i32;
                                if py < 0 || py >= ch as i32 {
                                    continue;
                                }
                                for ex in 0..ew {
                                    let px = elx + ex as i32;
                                    if px < 0 || px >= cw as i32 {
                                        continue;
                                    }
                                    let e_idx = ey * ew + ex;
                                    let z = ezd.get(e_idx).copied().unwrap_or(255);
                                    if z == 0 || z == 255 {
                                        continue;
                                    }
                                    let p_idx = (py as usize) * cw + (px as usize);
                                    if z < 32 {
                                        rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&map_z_data_rgba(z));
                                        z_valid[p_idx] = true;
                                    } else if !z_valid[p_idx] {
                                        let opaque = tile
                                            .extra_pixels
                                            .as_deref()
                                            .and_then(|ep| ep.get(e_idx).copied())
                                            .map_or(true, |c| c != 0);
                                        if opaque {
                                            rgba[p_idx * 4..p_idx * 4 + 4].copy_from_slice(&[255, 0, 0, 255]);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return Ok(TmpCompositeRgba {
                    width: bounds.width,
                    height: bounds.height,
                    rgba,
                });
            }
            let opts = TmpRenderOptions {
                show_extra: true,
                ..TmpRenderOptions::default()
            };
            let mut comp = render_tmp_composite(doc, Some(&pal), view_mode, &opts)?;
            fill_void_bg(&mut comp.rgba);
            Ok(comp)
        }
        "cell" => {
            let s = slot.ok_or_else(|| AmeError::InvalidPath("Slot index is required for cell scope".to_string()))?;
            let tile = doc
                .tiles
                .get(s)
                .and_then(|t| t.as_ref())
                .ok_or_else(|| AmeError::NotFound(format!("TMP tile slot {s} is empty")))?;
            if layer_kind == LayerKind::Placeholders {
                let single = TmpDocument {
                    variant: doc.variant,
                    blocks_x: 1,
                    blocks_y: 1,
                    block_width: doc.block_width,
                    block_height: doc.block_height,
                    tiles: vec![Some(TmpTile {
                        x: 0,
                        y: 0,
                        height: 0,
                        flags: tile.flags & !TMP_FLAG_EXTRA,
                        extra_x: 0,
                        extra_y: 0,
                        extra_width: 0,
                        extra_height: 0,
                        extra_pixels: None,
                        extra_z_data: None,
                        ..tile.clone()
                    })],
                };
                let mut comp = render_tmp_composite(
                    &single,
                    Some(&pal),
                    TmpViewMode::Placeholders,
                    &TmpRenderOptions {
                        show_extra: false,
                        ..TmpRenderOptions::default()
                    },
                )?;
                fill_void_bg(&mut comp.rgba);
                return Ok(comp);
            }
            let mut rgba = vec![0u8; bw * bh * 4];
            if doc.variant.is_classic() {
                for y in 0..bh {
                    for x in 0..bw {
                        let idx = y * bw + x;
                        let off = idx * 4;
                        match layer_kind {
                            LayerKind::Image => {
                                let c = tile.pixels.get(idx).copied().unwrap_or(0);
                                if c != 0 {
                                    let rgb = pal[c as usize];
                                    rgba[off..off + 4]
                                        .copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
                                }
                            }
                            LayerKind::ZdataRaw => {
                                if let Some(ref zd) = tile.z_data {
                                    let z = zd.get(idx).copied().unwrap_or(255);
                                    rgba[off..off + 4].copy_from_slice(&[z, z, z, 255]);
                                }
                            }
                            LayerKind::Zdata => {
                                if let Some(ref zd) = tile.z_data {
                                    let z = zd.get(idx).copied().unwrap_or(255);
                                    if z < 32 {
                                        rgba[off..off + 4].copy_from_slice(&map_z_data_rgba(z));
                                    } else if z != 255 {
                                        rgba[off..off + 4].copy_from_slice(&[255, 0, 0, 255]);
                                    }
                                }
                            }
                            LayerKind::Placeholders => {}
                        }
                    }
                }
            } else {
                for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                    for j in 0..row_w {
                        let off = (row * bw + x_off + j) * 4;
                        match layer_kind {
                            LayerKind::Image => {
                                let c = tile.pixels.get(data_off + j).copied().unwrap_or(0);
                                if c != 0 {
                                    let rgb = pal[c as usize];
                                    rgba[off..off + 4]
                                        .copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
                                }
                            }
                            LayerKind::ZdataRaw => {
                                if let Some(ref zd) = tile.z_data {
                                    let z = zd.get(data_off + j).copied().unwrap_or(255);
                                    rgba[off..off + 4].copy_from_slice(&[z, z, z, 255]);
                                }
                            }
                            LayerKind::Zdata => {
                                if let Some(ref zd) = tile.z_data {
                                    let z = zd.get(data_off + j).copied().unwrap_or(255);
                                    if z < 32 {
                                        rgba[off..off + 4].copy_from_slice(&map_z_data_rgba(z));
                                    } else if z != 255 {
                                        rgba[off..off + 4].copy_from_slice(&[255, 0, 0, 255]);
                                    }
                                }
                            }
                            LayerKind::Placeholders => {}
                        }
                    }
                });
            }
            fill_void_bg(&mut rgba);
            Ok(TmpCompositeRgba {
                width: doc.block_width,
                height: doc.block_height,
                rgba,
            })
        }
        "extra" => {
            let s = slot.ok_or_else(|| AmeError::InvalidPath("Slot index is required for extra scope".to_string()))?;
            let tile = doc
                .tiles
                .get(s)
                .and_then(|t| t.as_ref())
                .ok_or_else(|| AmeError::NotFound(format!("TMP tile slot {s} is empty")))?;
            if !tile.has_extra() {
                return Err(AmeError::NotFound(format!(
                    "TMP tile slot {s} has no extra overlay data"
                )));
            }
            let ew = tile.extra_width as usize;
            let eh = tile.extra_height as usize;
            let mut rgba = vec![0u8; ew * eh * 4];
            for ey in 0..eh {
                for ex in 0..ew {
                    let idx = ey * ew + ex;
                    let off = idx * 4;
                    match layer_kind {
                        LayerKind::Image => {
                            let c = tile
                                .extra_pixels
                                .as_deref()
                                .and_then(|ep| ep.get(idx).copied())
                                .unwrap_or(0);
                            if c != 0 {
                                let rgb = pal[c as usize];
                                rgba[off..off + 4].copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
                            }
                        }
                        LayerKind::Zdata => {
                            let z = tile
                                .extra_z_data
                                .as_deref()
                                .and_then(|ezd| ezd.get(idx).copied())
                                .unwrap_or(255);
                            if z < 32 {
                                rgba[off..off + 4].copy_from_slice(&map_z_data_rgba(z));
                            } else if z != 255 {
                                rgba[off..off + 4].copy_from_slice(&[255, 0, 0, 255]);
                            }
                        }
                        LayerKind::ZdataRaw => {
                            if let Some(ezd) = tile.extra_z_data.as_deref().filter(|v| !v.is_empty())
                            {
                                let c = tile
                                    .extra_pixels
                                    .as_deref()
                                    .and_then(|ep| ep.get(idx).copied())
                                    .unwrap_or(0);
                                if c != 0 {
                                    let ez = ezd.get(idx).copied().unwrap_or(255);
                                    rgba[off..off + 4].copy_from_slice(&[ez, ez, ez, 255]);
                                }
                            }
                        }
                        LayerKind::Placeholders => {
                            let c = tile
                                .extra_pixels
                                .as_deref()
                                .and_then(|ep| ep.get(idx).copied())
                                .unwrap_or(0);
                            if c != 0 {
                                rgba[off..off + 4].copy_from_slice(&[96, 172, 232, 255]);
                            }
                        }
                    }
                }
            }
            fill_void_bg(&mut rgba);
            Ok(TmpCompositeRgba {
                width: ew as u32,
                height: eh as u32,
                rgba,
            })
        }
        "merged" => {
            let s = slot.ok_or_else(|| AmeError::InvalidPath("Slot index is required for merged scope".to_string()))?;
            let tile = doc
                .tiles
                .get(s)
                .and_then(|t| t.as_ref())
                .ok_or_else(|| AmeError::NotFound(format!("TMP tile slot {s} is empty")))?;
            let single = TmpDocument {
                variant: doc.variant,
                blocks_x: 1,
                blocks_y: 1,
                block_width: doc.block_width,
                block_height: doc.block_height,
                tiles: vec![Some(TmpTile {
                    x: 0,
                    y: 0,
                    extra_x: tile.extra_x.saturating_sub(tile.x),
                    extra_y: tile.extra_y.saturating_sub(tile.y),
                    height: 0,
                    ..tile.clone()
                })],
            };
            render_tmp_layer_rgba(&single, Some(&pal), layer, "canvas", None, transparent_bg)
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported TMP export scope '{other}' (expected 'merged', 'cell', 'extra', or 'canvas')"
        ))),
    }
}

/// Imports an RGBA8 image into the specified TMP layer (`image`, `zdata`, or `zdata_raw`) and scope
/// (`merged`, `cell`, `extra`, or `canvas`), using Perceptual Redmean quantization for image pixels.
#[allow(clippy::too_many_arguments)]
pub fn import_tmp_layer_rgba(
    doc: &mut TmpDocument,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
    layer: &str,
    scope: &str,
    slots: &[usize],
    img_w: u32,
    img_h: u32,
    rgba: &[u8],
) -> AmeResult<bool> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum LayerImportKind {
        Image,
        Zdata,
        ZdataRaw,
    }

    if doc.is_classic_read_only() {
        return Err(AmeError::UnsupportedFormat(
            "Classic TD/RA1 TMP files are read-only and cannot be edited".to_string(),
        ));
    }
    let norm_layer = layer.trim().to_ascii_lowercase();
    let import_kind = match norm_layer.as_str() {
        "image" => LayerImportKind::Image,
        "zdata" => LayerImportKind::Zdata,
        "zdata_raw" => LayerImportKind::ZdataRaw,
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported TMP import layer '{other}' (expected 'image', 'zdata', or 'zdata_raw')"
            )));
        }
    };
    let is_zdata = matches!(import_kind, LayerImportKind::Zdata | LayerImportKind::ZdataRaw);
    let iw = img_w as usize;
    let ih = img_h as usize;
    let expected_rgba = iw
        .checked_mul(ih)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| AmeError::DecodeError("Import image dimensions overflow".to_string()))?;
    if iw == 0 || ih == 0 || rgba.len() < expected_rgba {
        return Err(AmeError::DecodeError("Invalid import RGBA image buffer".to_string()));
    }
    let pal = palette_rgb8.copied().unwrap_or_else(default_grayscale_palette);
    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let diamond_len = (bw * bh) / 2;

    let sample_byte = |px: usize, py: usize| -> u8 {
        let off = (py * iw + px) * 4;
        let r = rgba[off];
        let g = rgba[off + 1];
        let b = rgba[off + 2];
        let a = rgba[off + 3];
        match import_kind {
            LayerImportKind::Zdata => {
                if a < 128 {
                    255
                } else {
                    (((r as u32) * 31 + 127) / 255) as u8
                }
            }
            LayerImportKind::ZdataRaw => {
                if a < 128 {
                    255
                } else {
                    ((299u32 * r as u32 + 587u32 * g as u32 + 114u32 * b as u32 + 500) / 1000)
                        .min(255) as u8
                }
            }
            LayerImportKind::Image => {
                if a < 128 {
                    0
                } else {
                    quantize_rgb8_redmean(r, g, b, &pal)
                }
            }
        }
    };

    let norm_scope = scope.trim().to_ascii_lowercase();
    let mut changed = false;
    let mut seen = HashSet::new();

    match norm_scope.as_str() {
        "cell" => {
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                if is_zdata {
                    let mut zd = vec![255u8; diamond_len];
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        if row >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = x_off + j;
                            if sx < iw {
                                zd[data_off + j] = sample_byte(sx, row);
                            }
                        }
                    });
                    tile.z_data = Some(zd);
                    tile.flags |= TMP_FLAG_ZDATA;
                } else {
                    let mut px_buf = vec![0u8; diamond_len];
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        if row >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = x_off + j;
                            if sx < iw {
                                px_buf[data_off + j] = sample_byte(sx, row);
                            }
                        }
                    });
                    tile.pixels = px_buf;
                }
                changed = true;
            }
            Ok(changed)
        }
        "extra" => {
            if iw > MAX_EXTRA_DIM || ih > MAX_EXTRA_DIM || iw.saturating_mul(ih) > MAX_EXTRA_PIXELS {
                return Err(AmeError::DecodeError(format!(
                    "Extra import dimensions ({iw}x{ih}) exceed safety limits"
                )));
            }
            let mut buf = vec![if is_zdata { 255u8 } else { 0u8 }; iw * ih];
            for py in 0..ih {
                for px in 0..iw {
                    buf[py * iw + px] = sample_byte(px, py);
                }
            }
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                if !tile.has_extra() {
                    tile.extra_x = tile.x;
                    tile.extra_y = tile.y;
                }
                let ow = tile.extra_width.max(0) as usize;
                let oh = tile.extra_height.max(0) as usize;
                if is_zdata {
                    if tile.z_data.as_ref().map_or(true, |v| v.len() != diamond_len) {
                        tile.z_data = Some(vec![255u8; diamond_len]);
                    }
                    if !tile.has_extra() || ow != iw || oh != ih {
                        let mut next_px = vec![0u8; iw * ih];
                        if let Some(ref old_px) = tile.extra_pixels {
                            for y in 0..oh.min(ih) {
                                let cw = ow.min(iw);
                                if y * ow + cw <= old_px.len() {
                                    next_px[y * iw..y * iw + cw]
                                        .copy_from_slice(&old_px[y * ow..y * ow + cw]);
                                }
                            }
                        }
                        tile.extra_pixels = Some(next_px);
                    }
                    tile.extra_width = iw as i32;
                    tile.extra_height = ih as i32;
                    tile.extra_z_data = Some(buf.clone());
                    tile.flags |= TMP_FLAG_EXTRA | TMP_FLAG_ZDATA;
                } else {
                    if (tile.flags & TMP_FLAG_ZDATA) != 0 && (ow != iw || oh != ih) {
                        let mut next_z = vec![255u8; iw * ih];
                        if let Some(ref old_z) = tile.extra_z_data {
                            for y in 0..oh.min(ih) {
                                let cw = ow.min(iw);
                                if y * ow + cw <= old_z.len() {
                                    next_z[y * iw..y * iw + cw]
                                        .copy_from_slice(&old_z[y * ow..y * ow + cw]);
                                }
                            }
                        }
                        tile.extra_z_data = Some(next_z);
                    }
                    tile.extra_width = iw as i32;
                    tile.extra_height = ih as i32;
                    tile.extra_pixels = Some(buf.clone());
                    tile.flags |= TMP_FLAG_EXTRA;
                }
                changed = true;
            }
            Ok(changed)
        }
        "merged" => {
            for &s in slots {
                if !seen.insert(s) {
                    continue;
                }
                let Some(Some(tile)) = doc.tiles.get_mut(s) else {
                    continue;
                };
                let min_x = if tile.has_extra() {
                    tile.x.min(tile.extra_x)
                } else {
                    tile.x
                };
                let min_y = if tile.has_extra() {
                    tile.y.min(tile.extra_y)
                } else {
                    tile.y
                };
                let base_ox = tile.x.saturating_sub(min_x);
                let base_oy = tile.y.saturating_sub(min_y);
                if is_zdata {
                    let mut zd = vec![255u8; diamond_len];
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let sy = base_oy + row as i32;
                        if sy < 0 || sy as usize >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = base_ox + (x_off + j) as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                zd[data_off + j] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    });
                    tile.z_data = Some(zd);
                    tile.flags |= TMP_FLAG_ZDATA;
                } else {
                    let mut px_buf = vec![0u8; diamond_len];
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let sy = base_oy + row as i32;
                        if sy < 0 || sy as usize >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = base_ox + (x_off + j) as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                px_buf[data_off + j] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    });
                    tile.pixels = px_buf;
                }
                if tile.has_extra() {
                    let ew = tile.extra_width.max(0) as usize;
                    let eh = tile.extra_height.max(0) as usize;
                    let ex_off = tile.extra_x.saturating_sub(min_x);
                    let ey_off = tile.extra_y.saturating_sub(min_y);
                    let mut ebuf = vec![if is_zdata { 255u8 } else { 0u8 }; ew * eh];
                    for ey in 0..eh {
                        let sy = ey_off + ey as i32;
                        if sy < 0 || sy as usize >= ih {
                            continue;
                        }
                        for ex in 0..ew {
                            let sx = ex_off + ex as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                ebuf[ey * ew + ex] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    }
                    if is_zdata {
                        tile.extra_z_data = Some(ebuf);
                    } else {
                        tile.extra_pixels = Some(ebuf);
                    }
                }
                changed = true;
            }
            Ok(changed)
        }
        "canvas" => {
            let bounds = doc.compute_bounds()?;
            let half_bh = (bh / 2) as i32;
            for tile in doc.tiles.iter_mut().flatten() {
                let elev = (tile.height as i32) * half_bh;
                let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
                let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
                if is_zdata {
                    let mut zd = tile.z_data.take().unwrap_or_else(|| vec![255u8; diamond_len]);
                    if zd.len() != diamond_len {
                        zd.resize(diamond_len, 255u8);
                    }
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let sy = ly + row as i32;
                        if sy < 0 || sy as usize >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = lx + (x_off + j) as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                zd[data_off + j] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    });
                    tile.z_data = Some(zd);
                    tile.flags |= TMP_FLAG_ZDATA;
                } else {
                    if tile.pixels.len() != diamond_len {
                        tile.pixels.resize(diamond_len, 0u8);
                    }
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let sy = ly + row as i32;
                        if sy < 0 || sy as usize >= ih {
                            return;
                        }
                        for j in 0..row_w {
                            let sx = lx + (x_off + j) as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                tile.pixels[data_off + j] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    });
                }
                if tile.has_extra() {
                    let ew = tile.extra_width.max(0) as usize;
                    let eh = tile.extra_height.max(0) as usize;
                    let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                    let ely = (((tile.extra_y as i64) - (elev as i64))
                        - (bounds.origin_y as i64)) as i32;
                    let mut ebuf = if is_zdata {
                        tile.extra_z_data.take().unwrap_or_else(|| vec![255u8; ew * eh])
                    } else {
                        tile.extra_pixels.take().unwrap_or_else(|| vec![0u8; ew * eh])
                    };
                    if ebuf.len() != ew * eh {
                        ebuf.resize(ew * eh, if is_zdata { 255u8 } else { 0u8 });
                    }
                    for ey in 0..eh {
                        let sy = ely + ey as i32;
                        if sy < 0 || sy as usize >= ih {
                            continue;
                        }
                        for ex in 0..ew {
                            let sx = elx + ex as i32;
                            if sx >= 0 && (sx as usize) < iw {
                                ebuf[ey * ew + ex] = sample_byte(sx as usize, sy as usize);
                            }
                        }
                    }
                    if is_zdata {
                        tile.extra_z_data = Some(ebuf);
                    } else {
                        tile.extra_pixels = Some(ebuf);
                    }
                }
                changed = true;
            }
            Ok(changed)
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported TMP import scope '{other}' (expected 'merged', 'cell', 'extra', or 'canvas')"
        ))),
    }
}

/// Returns an elevation heatmap RGB color for tile `height`.
fn sample_height_color(height: u8, max_height: u8) -> [u8; 3] {
    const STOPS: [[u8; 3]; 6] = [
        [44, 72, 132],
        [36, 148, 168],
        [72, 196, 112],
        [232, 208, 72],
        [236, 118, 58],
        [248, 244, 238],
    ];
    let denom = (max_height.max(12)) as f32;
    let u = (height as f32 / denom).clamp(0.0, 1.0) * ((STOPS.len() - 1) as f32);
    let idx = (u.floor() as usize).min(STOPS.len() - 2);
    let frac = u - (idx as f32);
    let a = STOPS[idx];
    let b = STOPS[idx + 1];
    [
        (a[0] as f32 + (b[0] as f32 - a[0] as f32) * frac).round() as u8,
        (a[1] as f32 + (b[1] as f32 - a[1] as f32) * frac).round() as u8,
        (a[2] as f32 + (b[2] as f32 - a[2] as f32) * frac).round() as u8,
    ]
}

#[inline]
fn set_pixel(buf: &mut [u8], w: i32, h: i32, x: i32, y: i32, rgb: [u8; 3], alpha: u8) {
    if x < 0 || y < 0 || x >= w || y >= h {
        return;
    }
    let off = ((y as usize) * (w as usize) + (x as usize)) * 4;
    buf[off] = rgb[0];
    buf[off + 1] = rgb[1];
    buf[off + 2] = rgb[2];
    buf[off + 3] = alpha;
}

#[inline]
fn blend_pixel(buf: &mut [u8], w: i32, h: i32, x: i32, y: i32, rgb: [u8; 3], alpha: u8) {
    if x < 0 || y < 0 || x >= w || y >= h || alpha == 0 {
        return;
    }
    let off = ((y as usize) * (w as usize) + (x as usize)) * 4;
    let sa = alpha as u32;
    let da = buf[off + 3] as u32;
    if da == 0 || sa == 255 {
        buf[off] = rgb[0];
        buf[off + 1] = rgb[1];
        buf[off + 2] = rgb[2];
        buf[off + 3] = alpha;
        return;
    }
    let inv_sa = 255 - sa;
    let out_a = sa + (da * inv_sa + 127) / 255;
    if out_a == 0 {
        return;
    }
    for c in 0..3 {
        let src_p = (rgb[c] as u32) * sa;
        let dst_p = ((buf[off + c] as u32) * da * inv_sa + 127) / 255;
        buf[off + c] = ((src_p + dst_p + out_a / 2) / out_a).min(255) as u8;
    }
    buf[off + 3] = out_a.min(255) as u8;
}

/// Exact opaque 2:1 isometric diamond outline tracer (`2px` left + `2px` right per row).
/// When `grid_mask` is supplied, pixels already plotted are skipped for non-additive grids.
#[allow(clippy::too_many_arguments)]
fn draw_exact_iso_diamond(
    buf: &mut [u8],
    cw: i32,
    ch: i32,
    bx: i32,
    by: i32,
    bw: usize,
    bh: usize,
    rgb: [u8; 3],
    mut grid_mask: Option<&mut [bool]>,
) {
    let half_w = (bw / 2) as isize;
    let half_h = bh / 2;

    let mut plot = |x: i32, y: i32| {
        if x < 0 || y < 0 || x >= cw || y >= ch {
            return;
        }
        let idx = (y as usize) * (cw as usize) + (x as usize);
        let is_grid = if let Some(ref mut mask) = grid_mask {
            if mask[idx] {
                return;
            }
            mask[idx] = true;
            true
        } else {
            false
        };
        let off = idx * 4;
        if is_grid {
            let alpha: u32 = 102;
            let dst_a = buf[off + 3] as u32;
            if dst_a == 0 {
                buf[off] = rgb[0];
                buf[off + 1] = rgb[1];
                buf[off + 2] = rgb[2];
                buf[off + 3] = alpha as u8;
            } else {
                let inv = 255 - alpha;
                buf[off] = ((rgb[0] as u32 * alpha + buf[off] as u32 * inv + 127) / 255) as u8;
                buf[off + 1] = ((rgb[1] as u32 * alpha + buf[off + 1] as u32 * inv + 127) / 255) as u8;
                buf[off + 2] = ((rgb[2] as u32 * alpha + buf[off + 2] as u32 * inv + 127) / 255) as u8;
                buf[off + 3] = 255;
            }
        } else {
            buf[off] = rgb[0];
            buf[off + 1] = rgb[1];
            buf[off + 2] = rgb[2];
            buf[off + 3] = 255;
        }
    };

    for y in 0..bh {
        let ry = if y < half_h {
            y as isize
        } else {
            (bh as isize) - 2 - (y as isize)
        };
        if ry < 0 {
            continue;
        }
        let x_ofs = half_w - (ry + 1) * 2;
        let cx_line = (ry + 1) * 4;
        if cx_line <= 0 {
            continue;
        }
        let py = by.saturating_add(y as i32);
        let lx = bx.saturating_add(x_ofs as i32);
        let rx = bx.saturating_add((x_ofs + cx_line - 2) as i32);
        plot(lx, py);
        plot(lx.saturating_add(1), py);
        plot(rx, py);
        plot(rx.saturating_add(1), py);
    }
}

/// Exact opaque `1px` pixel-art rectangle outline (`a = 255`), optionally non-additive via `grid_mask`.
#[allow(clippy::too_many_arguments)]
fn draw_exact_pixel_rect(
    buf: &mut [u8],
    cw: i32,
    ch: i32,
    rx: i32,
    ry: i32,
    rw: usize,
    rh: usize,
    rgb: [u8; 3],
    mut grid_mask: Option<&mut [bool]>,
) {
    if rw == 0 || rh == 0 {
        return;
    }
    let mut plot = |x: i32, y: i32| {
        if x < 0 || y < 0 || x >= cw || y >= ch {
            return;
        }
        let idx = (y as usize) * (cw as usize) + (x as usize);
        let is_grid = if let Some(ref mut mask) = grid_mask {
            if mask[idx] {
                return;
            }
            mask[idx] = true;
            true
        } else {
            false
        };
        let off = idx * 4;
        if is_grid {
            let alpha: u32 = 102;
            let dst_a = buf[off + 3] as u32;
            if dst_a == 0 {
                buf[off] = rgb[0];
                buf[off + 1] = rgb[1];
                buf[off + 2] = rgb[2];
                buf[off + 3] = alpha as u8;
            } else {
                let inv = 255 - alpha;
                buf[off] = ((rgb[0] as u32 * alpha + buf[off] as u32 * inv + 127) / 255) as u8;
                buf[off + 1] = ((rgb[1] as u32 * alpha + buf[off + 1] as u32 * inv + 127) / 255) as u8;
                buf[off + 2] = ((rgb[2] as u32 * alpha + buf[off + 2] as u32 * inv + 127) / 255) as u8;
                buf[off + 3] = 255;
            }
        } else {
            buf[off] = rgb[0];
            buf[off + 1] = rgb[1];
            buf[off + 2] = rgb[2];
            buf[off + 3] = 255;
        }
    };
    let last_x = (rw - 1) as i32;
    let last_y = (rh - 1) as i32;
    for x in 0..rw as i32 {
        plot(rx.saturating_add(x), ry);
        plot(rx.saturating_add(x), ry.saturating_add(last_y));
    }
    for y in 1..last_y {
        plot(rx, ry.saturating_add(y));
        plot(rx.saturating_add(last_x), ry.saturating_add(y));
    }
}

/// Traces 4-connected opaque content silhouette pixels for `Placeholders` extra overlays.
#[allow(dead_code, clippy::too_many_arguments)]
fn draw_content_outline(
    buf: &mut [u8],
    cw: i32,
    ch: i32,
    bx: i32,
    by: i32,
    ew: usize,
    eh: usize,
    data: &[u8],
    is_z_data: bool,
    rgb: [u8; 3],
) {
    if ew == 0 || eh == 0 || data.len() < ew.saturating_mul(eh) {
        return;
    }
    let is_solid = |v: u8| -> bool {
        if is_z_data {
            v != 0 && v != 255
        } else {
            v != 0
        }
    };
    for ty in 0..eh {
        let row = ty * ew;
        for tx in 0..ew {
            let idx = row + tx;
            if !is_solid(data[idx]) {
                continue;
            }
            let edge = tx == 0
                || tx + 1 == ew
                || ty == 0
                || ty + 1 == eh
                || !is_solid(data[idx - ew])
                || !is_solid(data[idx + ew])
                || !is_solid(data[idx - 1])
                || !is_solid(data[idx + 1]);
            if edge {
                set_pixel(buf, cw, ch, bx.saturating_add(tx as i32), by.saturating_add(ty as i32), rgb, 255);
            }
        }
    }
}

/// Renders a dashed outline for absent isometric grid slots.
#[allow(clippy::too_many_arguments)]
fn draw_diamond_outline_dashed(
    buf: &mut [u8],
    cw: i32,
    ch: i32,
    lx: i32,
    ly: i32,
    bw: usize,
    bh: usize,
    rgb: [u8; 3],
    alpha: u8,
) {
    let half_w = (bw / 2) as isize;
    let half_h = bh / 2;
    for y in 0..bh {
        if (y & 1) != 0 {
            continue;
        }
        let ry = if y < half_h {
            y as isize
        } else {
            (bh as isize) - 2 - (y as isize)
        };
        if ry < 0 {
            continue;
        }
        let x_ofs = half_w - (ry + 1) * 2;
        let cx_line = (ry + 1) * 4;
        let py = ly.saturating_add(y as i32);
        let left_x = lx.saturating_add(x_ofs as i32);
        let right_x = lx.saturating_add((x_ofs + cx_line - 2) as i32);
        blend_pixel(buf, cw, ch, left_x, py, rgb, alpha);
        blend_pixel(buf, cw, ch, left_x.saturating_add(1), py, rgb, alpha);
        blend_pixel(buf, cw, ch, right_x, py, rgb, alpha);
        blend_pixel(buf, cw, ch, right_x.saturating_add(1), py, rgb, alpha);
    }
}

fn draw_rect_outline_dashed(
    buf: &mut [u8],
    cw: i32,
    ch: i32,
    lx: i32,
    ly: i32,
    rw: usize,
    rh: usize,
    rgb: [u8; 3],
    alpha: u8,
) {
    if rw == 0 || rh == 0 {
        return;
    }
    let last_x = (rw - 1) as i32;
    let last_y = (rh - 1) as i32;
    for x in 0..rw as i32 {
        if ((x as usize) & 2) == 0 {
            blend_pixel(buf, cw, ch, lx.saturating_add(x), ly, rgb, alpha);
            blend_pixel(buf, cw, ch, lx.saturating_add(x), ly.saturating_add(last_y), rgb, alpha);
        }
    }
    for y in 1..last_y {
        if ((y as usize) & 2) == 0 {
            blend_pixel(buf, cw, ch, lx, ly.saturating_add(y), rgb, alpha);
            blend_pixel(buf, cw, ch, lx.saturating_add(last_x), ly.saturating_add(y), rgb, alpha);
        }
    }
}

/// Downscales an RGBA8 thumbnail using crisp nearest-neighbor sampling when exceeding `MAX_THUMB_EDGE`.
fn cap_thumb_rgba(src: Vec<u8>, w: usize, h: usize) -> (u16, u16, Vec<u8>) {
    if w == 0 || h == 0 {
        return (0, 0, Vec::new());
    }
    if w <= MAX_THUMB_EDGE && h <= MAX_THUMB_EDGE {
        return (w as u16, h as u16, src);
    }
    let scale = (MAX_THUMB_EDGE as f64 / w as f64).min(MAX_THUMB_EDGE as f64 / h as f64);
    let dw = ((w as f64 * scale).round() as usize).clamp(1, MAX_THUMB_EDGE);
    let dh = ((h as f64 * scale).round() as usize).clamp(1, MAX_THUMB_EDGE);
    let mut dst = vec![0u8; dw * dh * 4];
    for dy in 0..dh {
        let sy = (dy * h) / dh;
        for dx in 0..dw {
            let sx = (dx * w) / dw;
            let so = (sy * w + sx) * 4;
            let doff = (dy * dw + dx) * 4;
            dst[doff..doff + 4].copy_from_slice(&src[so..so + 4]);
        }
    }
    (dw as u16, dh as u16, dst)
}

/// Renders a batch binary pack of per-tile RGBA8 thumbnails for the tile list sidebar.
///
/// Binary layout:
/// `[u32 count_le, (u32 slot_le, u8 kind, u16 width_le, u16 height_le, rgba[w * h * 4])*]`
///
/// Kind tags:
/// - `0`: base image (`[0, 0, 0, 0]` transparent for index `0` and outside diamond)
/// - `1`: base Z-Data mask (opaque `#000000` background, exact `0..31` gray / `255` black / `32..254` `#FF0000` LUT)
/// - `2`: extra overlay image (`[0, 0, 0, 0]` transparent for index `0`)
/// - `3`: extra Z-Data mask (opaque `#000000` background, valid `0..=31` grayscale ramp only)
pub fn render_tmp_tile_thumbs(
    doc: &TmpDocument,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
    slots: Option<&[usize]>,
) -> Vec<u8> {
    let fallback_pal;
    let pal: &[[u8; 3]; 256] = match palette_rgb8 {
        Some(p) => p,
        None => {
            fallback_pal = grayscale_palette_rgb8();
            &fallback_pal
        }
    };

    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let is_classic = doc.variant.is_classic();

    let mut target_slots: Vec<usize> = Vec::new();
    if let Some(req) = slots {
        let mut seen = HashSet::new();
        for &s in req {
            if s < doc.tiles.len() && seen.insert(s) && doc.tiles[s].is_some() {
                target_slots.push(s);
            }
        }
    } else {
        for (s, item) in doc.tiles.iter().enumerate() {
            if item.is_some() {
                target_slots.push(s);
            }
        }
    }

    let est_w = bw.min(MAX_THUMB_EDGE);
    let est_h = bh.min(MAX_THUMB_EDGE);
    let mut out = Vec::with_capacity(4 + target_slots.len() * (est_w * est_h * 4 * 2 + 18));
    out.extend_from_slice(&0u32.to_le_bytes());
    let mut count = 0u32;

    let push_entry = |buf: &mut Vec<u8>, cnt: &mut u32, slot: usize, kind: u8, w: u16, h: u16, rgba: &[u8]| {
        if w == 0 || h == 0 || rgba.len() != (w as usize) * (h as usize) * 4 {
            return;
        }
        buf.extend_from_slice(&(slot as u32).to_le_bytes());
        buf.push(kind);
        buf.extend_from_slice(&w.to_le_bytes());
        buf.extend_from_slice(&h.to_le_bytes());
        buf.extend_from_slice(rgba);
        *cnt = cnt.saturating_add(1);
    };

    for slot in target_slots {
        let Some(tile) = doc.tiles[slot].as_ref() else {
            continue;
        };

        // Base image thumbnail (kind = 0).
        let mut base_img = vec![0u8; bw * bh * 4];
        if is_classic {
            for py in 0..bh {
                for px in 0..bw {
                    let c_idx = tile.pixels.get(py * bw + px).copied().unwrap_or(0);
                    if c_idx != 0 {
                        let rgb = pal[c_idx as usize];
                        let off = (py * bw + px) * 4;
                        base_img[off] = rgb[0];
                        base_img[off + 1] = rgb[1];
                        base_img[off + 2] = rgb[2];
                        base_img[off + 3] = 255;
                    }
                }
            }
        } else {
            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                for j in 0..row_w {
                    let c_idx = tile.pixels.get(data_off + j).copied().unwrap_or(0);
                    if c_idx != 0 {
                        let rgb = pal[c_idx as usize];
                        let off = (row * bw + x_off + j) * 4;
                        base_img[off] = rgb[0];
                        base_img[off + 1] = rgb[1];
                        base_img[off + 2] = rgb[2];
                        base_img[off + 3] = 255;
                    }
                }
            });
        }
        let (tw, th, tbuf) = cap_thumb_rgba(base_img, bw, bh);
        push_entry(&mut out, &mut count, slot, 0, tw, th, &tbuf);

        if is_classic {
            continue;
        }

        // Base Z-Data thumbnail (kind = 1) over opaque black.
        if tile.has_z_data() {
            if let Some(ref zd) = tile.z_data {
                let mut base_z = vec![0u8; bw * bh * 4];
                for px in base_z.chunks_exact_mut(4) {
                    px[3] = 255;
                }
                for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                    for j in 0..row_w {
                        let z_val = zd.get(data_off + j).copied().unwrap_or(255);
                        let col = map_z_data_rgba(z_val);
                        let off = (row * bw + x_off + j) * 4;
                        base_z[off..off + 4].copy_from_slice(&col);
                    }
                });
                let (zw, zh, zbuf) = cap_thumb_rgba(base_z, bw, bh);
                push_entry(&mut out, &mut count, slot, 1, zw, zh, &zbuf);
            }
        }

        // Extra image thumbnail (kind = 2).
        if tile.has_extra() {
            let ew = tile.extra_width as usize;
            let eh = tile.extra_height as usize;
            if let Some(ref ep) = tile.extra_pixels {
                let mut extra_img = vec![0u8; ew * eh * 4];
                for ey in 0..eh {
                    for ex in 0..ew {
                        let idx = ey * ew + ex;
                        let c_idx = ep.get(idx).copied().unwrap_or(0);
                        if c_idx != 0 {
                            let rgb = pal[c_idx as usize];
                            let off = idx * 4;
                            extra_img[off] = rgb[0];
                            extra_img[off + 1] = rgb[1];
                            extra_img[off + 2] = rgb[2];
                            extra_img[off + 3] = 255;
                        }
                    }
                }
                let (xw, xh, xbuf) = cap_thumb_rgba(extra_img, ew, eh);
                push_entry(&mut out, &mut count, slot, 2, xw, xh, &xbuf);
            }

            // Extra Z-Data thumbnail (kind = 3) over opaque black: render valid 0..=31 depth ramp only.
            if let Some(ref ezd) = tile.extra_z_data {
                if !ezd.is_empty() {
                    let mut extra_z = vec![0u8; ew * eh * 4];
                    for px in extra_z.chunks_exact_mut(4) {
                        px[3] = 255;
                    }
                    for ey in 0..eh {
                        for ex in 0..ew {
                            let idx = ey * ew + ex;
                            let z_val = ezd.get(idx).copied().unwrap_or(255);
                            if z_val < 32 {
                                let col = map_z_data_rgba(z_val);
                                let off = idx * 4;
                                extra_z[off..off + 4].copy_from_slice(&col);
                            }
                        }
                    }
                    let (xzw, xzh, xzbuf) = cap_thumb_rgba(extra_z, ew, eh);
                    push_entry(&mut out, &mut count, slot, 3, xzw, xzh, &xzbuf);
                }
            }
        }
    }

    out[0..4].copy_from_slice(&count.to_le_bytes());
    out
}

/// Builds a grayscale fallback 256-entry RGB8 palette (`[i, i, i]`).
pub fn grayscale_palette_rgb8() -> [[u8; 3]; 256] {
    let mut pal = [[0u8; 3]; 256];
    for (i, slot) in pal.iter_mut().enumerate() {
        let v = i as u8;
        *slot = [v, v, v];
    }
    pal
}

const TMP_REAL_DEPTH_ORIGIN: i32 = 0x4000;

/// Encodes the resolved 16-bit shared depth buffer into lossless RGBA8 pixels for interactive testing.
/// Pixels with depth store `(hi, lo, winning_tile_height, 255)`; opaque pixels without Z-data store
/// `(0, 0, 255, 1)`; empty background pixels remain `(0, 0, 0, 0)`.
fn render_tmp_real_depth_rgba(
    doc: &TmpDocument,
    bounds: &TmpCanvasBounds,
    options: &TmpRenderOptions,
) -> TmpCompositeRgba {
    let cw = bounds.width as i32;
    let ch = bounds.height as i32;
    let pixel_count = (bounds.width as usize) * (bounds.height as usize);
    let mut depth_buf = vec![u16::MAX; pixel_count];
    let mut height_buf = vec![0u8; pixel_count];
    let mut no_z_buf = vec![false; pixel_count];

    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let half_bh = (bh / 2) as i32;
    let is_classic = doc.variant.is_classic();

    for (slot, slot_opt) in doc.tiles.iter().enumerate() {
        let Some(tile) = slot_opt else {
            continue;
        };
        if let Some(iso) = options.isolate_tile {
            if iso != slot {
                continue;
            }
        }
        let elev = if is_classic || options.flat_cells {
            0
        } else {
            (tile.height as i32) * half_bh
        };
        let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
        let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
        let base_depth = TMP_REAL_DEPTH_ORIGIN - ly - (bh as i32) - elev;
        let clamped_height = tile.height.min(254);

        if is_classic {
            continue;
        }

        if let Some(ref zd) = tile.z_data {
            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                let py = ly + row as i32;
                if py < 0 || py >= ch {
                    return;
                }
                let row_base = (py as usize) * (cw as usize);
                for j in 0..row_w {
                    let px = lx + (x_off + j) as i32;
                    if px < 0 || px >= cw {
                        continue;
                    }
                    let p_idx = row_base + (px as usize);
                    let z_val = zd.get(data_off + j).copied().unwrap_or(0) as i32;
                    let pixel_depth = (base_depth + z_val).clamp(0, 0xFFFE) as u16;
                    if depth_buf[p_idx] >= pixel_depth {
                        depth_buf[p_idx] = pixel_depth;
                        height_buf[p_idx] = clamped_height;
                    }
                }
            });
        } else {
            for_each_diamond_row(bw, bh, |row, x_off, row_w, _| {
                let py = ly + row as i32;
                if py < 0 || py >= ch {
                    return;
                }
                let row_base = (py as usize) * (cw as usize);
                for j in 0..row_w {
                    let px = lx + (x_off + j) as i32;
                    if px >= 0 && px < cw {
                        no_z_buf[row_base + (px as usize)] = true;
                    }
                }
            });
        }

        if options.show_extra && tile.has_extra() {
            let ew = tile.extra_width as usize;
            let eh = tile.extra_height as usize;
            let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
            let ely = (((tile.extra_y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
            let extra_px = tile.extra_pixels.as_deref();
            let extra_z = if tile.z_data.is_some() {
                tile.extra_z_data.as_deref()
            } else {
                None
            };
            for ey in 0..eh {
                let py = ely + ey as i32;
                if py < 0 || py >= ch {
                    continue;
                }
                let row_base = (py as usize) * (cw as usize);
                for ex in 0..ew {
                    let px = elx + ex as i32;
                    if px < 0 || px >= cw {
                        continue;
                    }
                    let e_idx = ey * ew + ex;
                    let c_idx = extra_px.and_then(|ep| ep.get(e_idx).copied()).unwrap_or(0);
                    if c_idx == 0 {
                        continue;
                    }
                    let p_idx = row_base + (px as usize);
                    if let Some(ezd) = extra_z {
                        let z_val = ezd.get(e_idx).copied().unwrap_or(0) as i32;
                        let pixel_depth = (base_depth + z_val).clamp(0, 0xFFFE) as u16;
                        if depth_buf[p_idx] >= pixel_depth {
                            depth_buf[p_idx] = pixel_depth;
                            height_buf[p_idx] = clamped_height;
                        }
                    } else {
                        no_z_buf[p_idx] = true;
                    }
                }
            }
        }
    }

    let mut rgba = vec![0u8; pixel_count * 4];
    for i in 0..pixel_count {
        let off = i * 4;
        let d = depth_buf[i];
        if d != u16::MAX {
            rgba[off] = (d >> 8) as u8;
            rgba[off + 1] = (d & 0xFF) as u8;
            rgba[off + 2] = height_buf[i];
            rgba[off + 3] = 255;
        } else if no_z_buf[i] {
            rgba[off + 2] = 255;
            rgba[off + 3] = 1;
        }
    }
    TmpCompositeRgba {
        width: bounds.width,
        height: bounds.height,
        rgba,
    }
}

/// Maps a raw Z-Data byte to cell-normalized grayscale across `0..=(bh - 1)` without
/// `> 31` alert tinting, used by `TmpViewMode::DepthAudit` composite rendering and PNG export.
#[inline]
fn map_depth_audit_gray(z: u8, bh: usize) -> u8 {
    let max_z = bh.saturating_sub(1).max(1) as u32;
    let clamped = (z as u32).min(max_z);
    ((clamped * 255 + max_z / 2) / max_z).min(255) as u8
}

/// Renders a composite RGBA8 image of `doc` using `palette_rgb8` (or grayscale fallback if `None`)
/// in the selected [`TmpViewMode`] with optional overlays, non-additive grid, and solid white
/// pixel-art selection borders.
pub fn render_tmp_composite(
    doc: &TmpDocument,
    palette_rgb8: Option<&[[u8; 3]; 256]>,
    mode: TmpViewMode,
    options: &TmpRenderOptions,
) -> AmeResult<TmpCompositeRgba> {
    let bounds = doc.compute_bounds_with_flat(options.flat_cells)?;
    if mode == TmpViewMode::RealZdata {
        return Ok(render_tmp_real_depth_rgba(doc, &bounds, options));
    }
    let cw = bounds.width as i32;
    let ch = bounds.height as i32;
    let pixel_count = (bounds.width as usize) * (bounds.height as usize);
    let mut rgba = vec![0u8; pixel_count * 4];

    // Z-Data and Depth Audit composites render over an opaque black canvas.
    if mode == TmpViewMode::Zdata || mode == TmpViewMode::DepthAudit {
        for px in rgba.chunks_exact_mut(4) {
            px[3] = 255;
        }
    }
    let mut z_valid_mask = if mode == TmpViewMode::Zdata {
        vec![false; pixel_count]
    } else {
        Vec::new()
    };
    let mut audit_depth_buf = if mode == TmpViewMode::DepthAudit {
        vec![u16::MAX; pixel_count]
    } else {
        Vec::new()
    };

    let fallback_pal;
    let pal: &[[u8; 3]; 256] = match palette_rgb8 {
        Some(p) => p,
        None => {
            fallback_pal = grayscale_palette_rgb8();
            &fallback_pal
        }
    };

    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let half_bh = (bh / 2) as i32;
    let half_bw = (bw / 2) as i32;
    let is_classic = doc.variant.is_classic();

    let mut max_h = 0u8;
    if mode == TmpViewMode::Height {
        for tile in doc.tiles.iter().flatten() {
            max_h = max_h.max(tile.height);
        }
    }

    let selected_map = merge_selection_parts(&options.selected_parts);

    if options.show_empty_slots {
        let bx = doc.blocks_x.max(1) as i64;
        let bw64 = bw as i64;
        let bh64 = bh as i64;
        let half_bw64 = half_bw as i64;
        let half_bh64 = half_bh as i64;
        let ox = bounds.origin_x as i64;
        let oy = bounds.origin_y as i64;
        let cw64 = cw as i64;
        let ch64 = ch as i64;
        for (slot, slot_opt) in doc.tiles.iter().enumerate() {
            if slot_opt.is_some() {
                continue;
            }
            if let Some(iso) = options.isolate_tile {
                if iso != slot {
                    continue;
                }
            }
            let slot64 = slot as i64;
            let gx = slot64 % bx;
            let gy = slot64 / bx;
            let (lx64, ly64) = if is_classic {
                (gx * bw64 - ox, gy * bh64 - oy)
            } else {
                (half_bw64 * (gx - gy) - ox, half_bh64 * (gx + gy) - oy)
            };
            if lx64 <= -bw64 || ly64 <= -bh64 || lx64 >= cw64 || ly64 >= ch64 {
                continue;
            }
            let (Ok(lx), Ok(ly)) = (i32::try_from(lx64), i32::try_from(ly64)) else {
                continue;
            };
            if is_classic {
                draw_rect_outline_dashed(&mut rgba, cw, ch, lx, ly, bw, bh, [148, 163, 184], 130);
            } else {
                draw_diamond_outline_dashed(&mut rgba, cw, ch, lx, ly, bw, bh, [148, 163, 184], 130);
            }
        }
    }

    for (slot, slot_opt) in doc.tiles.iter().enumerate() {
        let Some(tile) = slot_opt else {
            continue;
        };
        if let Some(iso) = options.isolate_tile {
            if iso != slot {
                continue;
            }
        }

        let elev = if is_classic || options.flat_cells {
            0
        } else {
            (tile.height as i32) * half_bh
        };
        let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
        let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
        let (sel_base, sel_extra) = selected_map.get(&slot).copied().unwrap_or((false, false));

        if is_classic {
            if mode == TmpViewMode::Placeholders {
                let fill = PLACEHOLDER_FILLS[slot % PLACEHOLDER_FILLS.len()];
                for py in 0..bh {
                    for px in 0..bw {
                        blend_pixel(&mut rgba, cw, ch, lx + px as i32, ly + py as i32, fill, 64);
                    }
                }
                let outline = if sel_base {
                    [255, 255, 255]
                } else {
                    [0, 255, 0]
                };
                draw_exact_pixel_rect(&mut rgba, cw, ch, lx, ly, bw, bh, outline, None);
                continue;
            }
            for py in 0..bh {
                for px in 0..bw {
                    let c_idx = tile.pixels.get(py * bw + px).copied().unwrap_or(0);
                    let rgb_opt = match mode {
                        TmpViewMode::Normal => {
                            if c_idx != 0 {
                                Some(pal[c_idx as usize])
                            } else {
                                None
                            }
                        }
                        TmpViewMode::Zdata | TmpViewMode::DepthAudit => Some([0, 0, 0]),
                        TmpViewMode::RealZdata => None,
                        TmpViewMode::Placeholders => None,
                        TmpViewMode::Height => Some(sample_height_color(tile.height, max_h)),
                        TmpViewMode::LandType => {
                            Some(LAND_TYPE_COLORS[(tile.land_type & 0x0F) as usize])
                        }
                        TmpViewMode::Radar => {
                            let (rl, rr) = if tile.radar_left == [0, 0, 0]
                                && tile.radar_right == [0, 0, 0]
                            {
                                compute_auto_radar_colors(tile, doc.block_width, doc.block_height, true, pal)
                            } else {
                                (tile.radar_left, tile.radar_right)
                            };
                            let frac = px as f32 / (bw.saturating_sub(1).max(1) as f32);
                            Some([
                                (rl[0] as f32 + (rr[0] as f32 - rl[0] as f32) * frac).round() as u8,
                                (rl[1] as f32 + (rr[1] as f32 - rl[1] as f32) * frac).round() as u8,
                                (rl[2] as f32 + (rr[2] as f32 - rl[2] as f32) * frac).round() as u8,
                            ])
                        }
                    };
                    if let Some(rgb) = rgb_opt {
                        set_pixel(&mut rgba, cw, ch, lx + px as i32, ly + py as i32, rgb, 255);
                    }
                }
            }
            continue;
        }

        match mode {
            TmpViewMode::Normal => {
                for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                    let py = ly + row as i32;
                    for j in 0..row_w {
                        let c_idx = tile.pixels.get(data_off + j).copied().unwrap_or(0);
                        if c_idx != 0 {
                            set_pixel(
                                &mut rgba,
                                cw,
                                ch,
                                lx + (x_off + j) as i32,
                                py,
                                pal[c_idx as usize],
                                255,
                            );
                        }
                    }
                });
                if options.show_extra && tile.has_extra() {
                    if let Some(ref ep) = tile.extra_pixels {
                        let ew = tile.extra_width as usize;
                        let eh = tile.extra_height as usize;
                        let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                        let ely = (((tile.extra_y as i64) - (elev as i64))
                            - (bounds.origin_y as i64)) as i32;
                        for ey in 0..eh {
                            let py = ely + ey as i32;
                            for ex in 0..ew {
                                let off = ey * ew + ex;
                                let c_idx = ep.get(off).copied().unwrap_or(0);
                                if c_idx != 0 {
                                    set_pixel(
                                        &mut rgba,
                                        cw,
                                        ch,
                                        elx + ex as i32,
                                        py,
                                        pal[c_idx as usize],
                                        255,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            TmpViewMode::Zdata => {
                if let Some(ref zd) = tile.z_data {
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let py = ly + row as i32;
                        if py < 0 || py >= ch {
                            return;
                        }
                        let row_base = (py as usize) * (cw as usize);
                        for j in 0..row_w {
                            let px = lx + (x_off + j) as i32;
                            if px < 0 || px >= cw {
                                continue;
                            }
                            let p_idx = row_base + (px as usize);
                            let z_val = zd.get(data_off + j).copied().unwrap_or(255);
                            if z_val < 32 {
                                let col = map_z_data_rgba(z_val);
                                let off = p_idx * 4;
                                rgba[off..off + 4].copy_from_slice(&col);
                                z_valid_mask[p_idx] = true;
                            } else if z_val == 255 {
                                if !z_valid_mask[p_idx] {
                                    let off = p_idx * 4;
                                    rgba[off] = 0;
                                    rgba[off + 1] = 0;
                                    rgba[off + 2] = 0;
                                    rgba[off + 3] = 255;
                                }
                            } else if !z_valid_mask[p_idx] {
                                let off = p_idx * 4;
                                rgba[off] = 255;
                                rgba[off + 1] = 0;
                                rgba[off + 2] = 0;
                                rgba[off + 3] = 255;
                            }
                        }
                    });
                }

                if options.show_extra && tile.has_extra() {
                    if let Some(ref ezd) = tile.extra_z_data {
                        let ew = tile.extra_width as usize;
                        let eh = tile.extra_height as usize;
                        let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                        let ely = (((tile.extra_y as i64) - (elev as i64))
                            - (bounds.origin_y as i64)) as i32;
                        for ey in 0..eh {
                            let py = ely + ey as i32;
                            if py < 0 || py >= ch {
                                continue;
                            }
                            let row_base = (py as usize) * (cw as usize);
                            for ex in 0..ew {
                                let e_idx = ey * ew + ex;
                                let z_val = ezd.get(e_idx).copied().unwrap_or(255);
                                if z_val == 0 || z_val == 255 {
                                    continue;
                                }
                                let px = elx + ex as i32;
                                if px < 0 || px >= cw {
                                    continue;
                                }
                                let p_idx = row_base + (px as usize);
                                if z_val < 32 {
                                    let col = map_z_data_rgba(z_val);
                                    let off = p_idx * 4;
                                    rgba[off..off + 4].copy_from_slice(&col);
                                    z_valid_mask[p_idx] = true;
                                } else if !z_valid_mask[p_idx] {
                                    let opaque = tile
                                        .extra_pixels
                                        .as_deref()
                                        .and_then(|ep| ep.get(e_idx).copied())
                                        .map_or(true, |c| c != 0);
                                    if opaque {
                                        let off = p_idx * 4;
                                        rgba[off] = 255;
                                        rgba[off + 1] = 0;
                                        rgba[off + 2] = 0;
                                        rgba[off + 3] = 255;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            TmpViewMode::Placeholders => {
                // Pure wireframe placeholders: green (#00FF00) for unselected, white (#FFFFFF) for selected.
                let base_color = if sel_base {
                    [255, 255, 255]
                } else {
                    [0, 255, 0]
                };
                draw_exact_iso_diamond(&mut rgba, cw, ch, lx, ly, bw, bh, base_color, None);

                if options.show_extra && tile.has_extra() {
                    let ew = tile.extra_width as usize;
                    let eh = tile.extra_height as usize;
                    let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                    let ely = (((tile.extra_y as i64) - (elev as i64))
                        - (bounds.origin_y as i64)) as i32;
                    let extra_color = if sel_extra {
                        [255, 255, 255]
                    } else {
                        [0, 255, 0]
                    };
                    draw_exact_pixel_rect(&mut rgba, cw, ch, elx, ely, ew, eh, extra_color, None);
                }
            }
            TmpViewMode::Height => {
                let base = sample_height_color(tile.height, max_h);
                for_each_diamond_row(bw, bh, |row, x_off, row_w, _| {
                    let py = ly + row as i32;
                    for j in 0..row_w {
                        set_pixel(&mut rgba, cw, ch, lx + (x_off + j) as i32, py, base, 255);
                    }
                });
            }
            TmpViewMode::LandType => {
                let base = LAND_TYPE_COLORS[(tile.land_type & 0x0F) as usize];
                for_each_diamond_row(bw, bh, |row, x_off, row_w, _| {
                    let py = ly + row as i32;
                    for j in 0..row_w {
                        set_pixel(&mut rgba, cw, ch, lx + (x_off + j) as i32, py, base, 255);
                    }
                });
            }
            TmpViewMode::Radar => {
                let rl = tile.radar_left;
                let rr = tile.radar_right;
                let denom = (bw.saturating_sub(1).max(1)) as f32;
                for_each_diamond_row(bw, bh, |row, x_off, row_w, _| {
                    let py = ly + row as i32;
                    for j in 0..row_w {
                        let frac = ((x_off + j) as f32 / denom).clamp(0.0, 1.0);
                        let rgb = [
                            (rl[0] as f32 + (rr[0] as f32 - rl[0] as f32) * frac).round() as u8,
                            (rl[1] as f32 + (rr[1] as f32 - rl[1] as f32) * frac).round() as u8,
                            (rl[2] as f32 + (rr[2] as f32 - rl[2] as f32) * frac).round() as u8,
                        ];
                        set_pixel(&mut rgba, cw, ch, lx + (x_off + j) as i32, py, rgb, 255);
                    }
                });
            }
            TmpViewMode::DepthAudit => {
                let base_depth = TMP_REAL_DEPTH_ORIGIN - ly - (bh as i32) - elev;
                if let Some(ref zd) = tile.z_data {
                    for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                        let py = ly + row as i32;
                        if py < 0 || py >= ch {
                            return;
                        }
                        let row_base = (py as usize) * (cw as usize);
                        for j in 0..row_w {
                            let px = lx + (x_off + j) as i32;
                            if px < 0 || px >= cw {
                                continue;
                            }
                            let Some(z_val) = zd.get(data_off + j).copied() else {
                                continue;
                            };
                            let p_idx = row_base + (px as usize);
                            let pixel_depth = (base_depth + z_val as i32).clamp(0, 0xFFFE) as u16;
                            if audit_depth_buf[p_idx] >= pixel_depth {
                                audit_depth_buf[p_idx] = pixel_depth;
                                let g = map_depth_audit_gray(z_val, bh);
                                let off = p_idx * 4;
                                rgba[off] = g;
                                rgba[off + 1] = g;
                                rgba[off + 2] = g;
                                rgba[off + 3] = 255;
                            }
                        }
                    });
                }

                if options.show_extra && tile.has_extra() {
                    if let (Some(ep), Some(ezd)) = (
                        tile.extra_pixels.as_deref(),
                        tile.extra_z_data.as_deref().filter(|v| !v.is_empty()),
                    ) {
                        let ew = tile.extra_width as usize;
                        let eh = tile.extra_height as usize;
                        let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                        let ely = (((tile.extra_y as i64) - (elev as i64))
                            - (bounds.origin_y as i64)) as i32;
                        for ey in 0..eh {
                            let py = ely + ey as i32;
                            if py < 0 || py >= ch {
                                continue;
                            }
                            let row_base = (py as usize) * (cw as usize);
                            for ex in 0..ew {
                                let px = elx + ex as i32;
                                if px < 0 || px >= cw {
                                    continue;
                                }
                                let e_idx = ey * ew + ex;
                                if ep.get(e_idx).copied().unwrap_or(0) == 0 {
                                    continue;
                                }
                                let Some(z_val) = ezd.get(e_idx).copied() else {
                                    continue;
                                };
                                let p_idx = row_base + (px as usize);
                                let pixel_depth =
                                    (base_depth + z_val as i32).clamp(0, 0xFFFE) as u16;
                                if audit_depth_buf[p_idx] >= pixel_depth {
                                    audit_depth_buf[p_idx] = pixel_depth;
                                    let g = map_depth_audit_gray(z_val, bh);
                                    let off = p_idx * 4;
                                    rgba[off] = g;
                                    rgba[off + 1] = g;
                                    rgba[off + 2] = g;
                                    rgba[off + 3] = 255;
                                }
                            }
                        }
                    }
                }
            }
            TmpViewMode::RealZdata => {}
        }

        if options.show_damaged && tile.has_damaged() {
            for_each_diamond_row(bw, bh, |row, x_off, row_w, _| {
                let py = ly + row as i32;
                for j in 0..row_w {
                    let gx = x_off + j;
                    if (gx + row) % 6 == 0 {
                        blend_pixel(&mut rgba, cw, ch, lx + gx as i32, py, [255, 168, 36], 150);
                    }
                }
            });
            draw_exact_iso_diamond(&mut rgba, cw, ch, lx, ly, bw, bh, [255, 168, 36], None);
        }
    }

    // Non-additive opaque game grid anchored to the first present tile.
    let grid_rgb: Option<[u8; 3]> = match options.grid_style.as_deref().map(str::trim) {
        Some(s) if s.eq_ignore_ascii_case("light") => Some([255, 255, 255]),
        Some(s) if s.eq_ignore_ascii_case("dark") => Some([16, 20, 30]),
        Some(s) if s.eq_ignore_ascii_case("none") || s.is_empty() => None,
        _ => {
            if options.show_grid {
                Some([255, 255, 255])
            } else {
                None
            }
        }
    };
    if let Some(rgb) = grid_rgb {
        let mut grid_mask = vec![false; pixel_count];
        let (ref_sx, ref_sy) = doc
            .tiles
            .iter()
            .flatten()
            .next()
            .map(|t| {
                let elev = if is_classic || options.flat_cells {
                    0i64
                } else {
                    (t.height as i64) * (half_bh as i64)
                };
                (
                    (t.x as i64) - (bounds.origin_x as i64),
                    (t.y as i64) - elev - (bounds.origin_y as i64),
                )
            })
            .unwrap_or((-(bounds.origin_x as i64), -(bounds.origin_y as i64)));

        if is_classic {
            let bw64 = bw.max(1) as i64;
            let bh64 = bh.max(1) as i64;
            let min_gx = (-ref_sx - bw64).div_euclid(bw64) - 1;
            let max_gx = ((cw as i64) - ref_sx).div_euclid(bw64) + 1;
            let min_gy = (-ref_sy - bh64).div_euclid(bh64) - 1;
            let max_gy = ((ch as i64) - ref_sy).div_euclid(bh64) + 1;
            for gy in min_gy..=max_gy {
                for gx in min_gx..=max_gx {
                    let rx = ref_sx + gx * bw64;
                    let ry = ref_sy + gy * bh64;
                    if let (Ok(rxi), Ok(ryi)) = (i32::try_from(rx), i32::try_from(ry)) {
                        draw_exact_pixel_rect(
                            &mut rgba,
                            cw,
                            ch,
                            rxi,
                            ryi,
                            bw,
                            bh,
                            rgb,
                            Some(&mut grid_mask),
                        );
                    }
                }
            }
        } else {
            let hbw64 = half_bw.max(1) as i64;
            let hbh64 = half_bh.max(1) as i64;
            let bw64 = bw as i64;
            let bh64 = bh as i64;
            let min_u = (-ref_sx - bw64).div_euclid(hbw64) - 1;
            let max_u = ((cw as i64) - ref_sx).div_euclid(hbw64) + 1;
            let min_v = (-ref_sy - bh64).div_euclid(hbh64) - 1;
            let max_v = ((ch as i64) - ref_sy).div_euclid(hbh64) + 1;
            for v in min_v..=max_v {
                let first_u = if ((min_u + v) & 1) == 0 {
                    min_u
                } else {
                    min_u + 1
                };
                let mut u = first_u;
                while u <= max_u {
                    let bx = ref_sx + hbw64 * u;
                    let by = ref_sy + hbh64 * v;
                    if bx + bw64 > 0 && bx < cw as i64 && by + bh64 > 0 && by < ch as i64 {
                        if let (Ok(bxi), Ok(byi)) = (i32::try_from(bx), i32::try_from(by)) {
                            draw_exact_iso_diamond(
                                &mut rgba,
                                cw,
                                ch,
                                bxi,
                                byi,
                                bw,
                                bh,
                                rgb,
                                Some(&mut grid_mask),
                            );
                        }
                    }
                    u += 2;
                }
            }
        }
    }

    // Solid opaque white (#FFFFFF) pixel-art selection borders drawn on top for crispness.
    if !selected_map.is_empty() {
        for (slot, (show_base, show_extra)) in &selected_map {
            if let Some(iso) = options.isolate_tile {
                if iso != *slot {
                    continue;
                }
            }
            let Some(Some(tile)) = doc.tiles.get(*slot) else {
                continue;
            };
            let elev = if is_classic || options.flat_cells {
                0
            } else {
                (tile.height as i32) * half_bh
            };
            let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
            let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
            if *show_base {
                if is_classic {
                    draw_exact_pixel_rect(&mut rgba, cw, ch, lx, ly, bw, bh, [255, 255, 255], None);
                } else {
                    draw_exact_iso_diamond(&mut rgba, cw, ch, lx, ly, bw, bh, [255, 255, 255], None);
                }
            }
            if *show_extra && !is_classic && tile.has_extra() {
                let ew = tile.extra_width as usize;
                let eh = tile.extra_height as usize;
                let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                let ely = (((tile.extra_y as i64) - (elev as i64)) - (bounds.origin_y as i64))
                    as i32;
                if mode != TmpViewMode::Placeholders || options.show_extra {
                    draw_exact_pixel_rect(
                        &mut rgba,
                        cw,
                        ch,
                        elx,
                        ely,
                        ew,
                        eh,
                        [255, 255, 255],
                        None,
                    );
                }
            }
        }
    }

    Ok(TmpCompositeRgba {
        width: bounds.width,
        height: bounds.height,
        rgba,
    })
}

/// Packs composite RGBA8 bytes into `[u32 width_le, u32 height_le, RGBA...]` (8-byte header).
#[allow(dead_code)]
pub fn pack_tmp_rgba_binary(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + rgba.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(rgba);
    out
}

/// Builds the compact 5-byte-per-pixel hover and click pick buffer for zero-IPC live inspection:
/// `[u32 width_le, u32 height_le, (i16 slot_le, u8 layer, u8 color_idx, u8 z_val) * w * h]`
///
/// Layer values: `0` = empty (`slot = -1`), `1` = isometric diamond, `2` = extra overlay, `3` = classic tile.
/// When `flat_cells` is `true`, ignores `height * (block_height / 2)` elevation to match composite rendering.
pub fn build_tmp_pick_buffer(
    doc: &TmpDocument,
    show_extra: bool,
    isolate_tile: Option<usize>,
    flat_cells: bool,
) -> AmeResult<Vec<u8>> {
    let bounds = doc.compute_bounds_with_flat(flat_cells)?;
    let cw = bounds.width as i32;
    let ch = bounds.height as i32;
    let pixel_count = (bounds.width as usize) * (bounds.height as usize);
    let mut out = Vec::with_capacity(8 + pixel_count * 5);
    out.extend_from_slice(&bounds.width.to_le_bytes());
    out.extend_from_slice(&bounds.height.to_le_bytes());

    let empty_slot_bytes = (-1i16).to_le_bytes();
    for _ in 0..pixel_count {
        out.push(empty_slot_bytes[0]);
        out.push(empty_slot_bytes[1]);
        out.push(0);
        out.push(0);
        out.push(0);
    }

    let write_pick = |buf: &mut [u8], x: i32, y: i32, slot: i16, layer: u8, c_idx: u8, z_val: u8, only_if_empty: bool| {
        if x < 0 || y < 0 || x >= cw || y >= ch {
            return;
        }
        let off = 8 + ((y as usize) * (cw as usize) + (x as usize)) * 5;
        if only_if_empty && buf[off + 2] != 0 {
            return;
        }
        let sb = slot.to_le_bytes();
        buf[off] = sb[0];
        buf[off + 1] = sb[1];
        buf[off + 2] = layer;
        buf[off + 3] = c_idx;
        buf[off + 4] = z_val;
    };

    let bw = doc.block_width as usize;
    let bh = doc.block_height as usize;
    let half_bh = (bh / 2) as i32;
    let is_classic = doc.variant.is_classic();

    for (slot, slot_opt) in doc.tiles.iter().enumerate() {
        let Some(tile) = slot_opt else {
            continue;
        };
        if let Some(iso) = isolate_tile {
            if iso != slot {
                continue;
            }
        }
        let slot_i16 = slot.min(i16::MAX as usize) as i16;
        let elev = if is_classic || flat_cells {
            0
        } else {
            (tile.height as i32) * half_bh
        };
        let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
        let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;

        if is_classic {
            for py in 0..bh {
                for px in 0..bw {
                    let c_idx = tile.pixels.get(py * bw + px).copied().unwrap_or(0);
                    write_pick(
                        &mut out,
                        lx + px as i32,
                        ly + py as i32,
                        slot_i16,
                        3,
                        c_idx,
                        0,
                        c_idx == 0,
                    );
                }
            }
        } else {
            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                let py = ly + row as i32;
                for j in 0..row_w {
                    let c_idx = tile.pixels.get(data_off + j).copied().unwrap_or(0);
                    let z_val = tile
                        .z_data
                        .as_ref()
                        .and_then(|zd| zd.get(data_off + j).copied())
                        .unwrap_or(0);
                    write_pick(
                        &mut out,
                        lx + (x_off + j) as i32,
                        py,
                        slot_i16,
                        1,
                        c_idx,
                        z_val,
                        c_idx == 0,
                    );
                }
            });

            if show_extra && tile.has_extra() {
                if let Some(ref ep) = tile.extra_pixels {
                    let ew = tile.extra_width as usize;
                    let eh = tile.extra_height as usize;
                    let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                    let ely = (((tile.extra_y as i64) - (elev as i64))
                        - (bounds.origin_y as i64)) as i32;
                    for ey in 0..eh {
                        let py = ely + ey as i32;
                        for ex in 0..ew {
                            let off = ey * ew + ex;
                            let c_idx = ep.get(off).copied().unwrap_or(0);
                            if c_idx != 0 {
                                let z_val = tile
                                    .extra_z_data
                                    .as_ref()
                                    .and_then(|ezd| ezd.get(off).copied())
                                    .unwrap_or(0);
                                write_pick(
                                    &mut out,
                                    elx + ex as i32,
                                    py,
                                    slot_i16,
                                    2,
                                    c_idx,
                                    z_val,
                                    false,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(out)
}

const AUDIT_STATE_HAS_MAIN: u8 = 0x01;
const AUDIT_STATE_HAS_MAIN_Z: u8 = 0x02;
const AUDIT_STATE_HAS_EXTRA_PX: u8 = 0x04;
const AUDIT_STATE_HAS_EXTRA_Z: u8 = 0x08;
const AUDIT_STATE_MAIN_ROW_REPEAT: u8 = 0x10;
const AUDIT_STATE_SEAM_EQUAL_Z: u8 = 0x20;
const AUDIT_STATE_EXTRA_BEHIND_MAIN: u8 = 0x40;
const AUDIT_STATE_MASK_GAP: u8 = 0x80;

const AUDIT_EXTRA_WINS: u8 = 0x01;
const AUDIT_EXTRA_COL_VARIES: u8 = 0x02;

#[derive(Clone, Copy)]
struct DepthAuditAcc {
    has_main: bool,
    has_main_z: bool,
    main_slot: u16,
    main_tile_height: u8,
    main_z: u8,
    main_final_depth: u16,
    main_local_x: u16,
    main_local_y: u16,
    main_row_repeat: bool,
    has_extra_px: bool,
    has_extra_z: bool,
    extra_slot: u16,
    extra_tile_height: u8,
    extra_z: u8,
    extra_final_depth: u16,
    extra_rel_x: i16,
    extra_col_varies: bool,
    in_extra_bbox_zero: bool,
    last_written_is_extra: bool,
}

impl Default for DepthAuditAcc {
    fn default() -> Self {
        Self {
            has_main: false,
            has_main_z: false,
            main_slot: 0xFFFF,
            main_tile_height: 0,
            main_z: 255,
            main_final_depth: 0xFFFF,
            main_local_x: 0xFFFF,
            main_local_y: 0xFFFF,
            main_row_repeat: false,
            has_extra_px: false,
            has_extra_z: false,
            extra_slot: 0xFFFF,
            extra_tile_height: 0,
            extra_z: 255,
            extra_final_depth: 0xFFFF,
            extra_rel_x: i16::MIN,
            extra_col_varies: false,
            in_extra_bbox_zero: false,
            last_written_is_extra: false,
        }
    }
}

/// Builds the binary Depth Audit buffer for interactive isometric Z-depth diagnostics.
///
/// Binary layout (little-endian):
/// - Header (20 bytes): `[u32 width, u32 height, u32 block_width, u32 block_height, u32 flags]`
///   (`flags & 1` marks classic read-only TMP files).
/// - Body (`width * height * 16` bytes, 16-byte record per pixel):
///   `[u8 state, u8 extra_flags, u16 slot, u8 tile_height, u8 main_z, u8 extra_z, u8 effective_z,
///     u16 final_depth, u16 local_x, u16 local_y, i16 rel_extra_x]`.
pub fn build_tmp_depth_audit_buffer(
    doc: &TmpDocument,
    options: &TmpRenderOptions,
) -> AmeResult<Vec<u8>> {
    let bounds = doc.compute_bounds_with_flat(options.flat_cells)?;
    let uw = bounds.width as usize;
    let uh = bounds.height as usize;
    let cw = bounds.width as i32;
    let ch = bounds.height as i32;
    let pixel_count = uw * uh;
    let is_classic = doc.variant.is_classic();
    let header_flags: u32 = if is_classic { 1 } else { 0 };

    let mut out = Vec::with_capacity(20 + pixel_count * 16);
    out.extend_from_slice(&bounds.width.to_le_bytes());
    out.extend_from_slice(&bounds.height.to_le_bytes());
    out.extend_from_slice(&doc.block_width.to_le_bytes());
    out.extend_from_slice(&doc.block_height.to_le_bytes());
    out.extend_from_slice(&header_flags.to_le_bytes());

    let mut grid = vec![DepthAuditAcc::default(); pixel_count];

    if !is_classic {
        let bw = doc.block_width as usize;
        let bh = doc.block_height as usize;
        let half_bh = (bh / 2) as i32;

        for (slot, slot_opt) in doc.tiles.iter().enumerate() {
            let Some(tile) = slot_opt else {
                continue;
            };
            if let Some(iso) = options.isolate_tile {
                if iso != slot {
                    continue;
                }
            }
            let slot_u16 = slot.min(0xFFFE) as u16;
            let elev = if options.flat_cells {
                0
            } else {
                (tile.height as i32) * half_bh
            };
            let lx = ((tile.x as i64) - (bounds.origin_x as i64)) as i32;
            let ly = (((tile.y as i64) - (elev as i64)) - (bounds.origin_y as i64)) as i32;
            let base_depth = TMP_REAL_DEPTH_ORIGIN - ly - (bh as i32) - elev;
            let zd_opt = tile.z_data.as_deref().filter(|v| !v.is_empty());

            let mut prev_row_span: Option<(usize, usize, usize, usize)> = None;
            for_each_diamond_row(bw, bh, |row, x_off, row_w, data_off| {
                let py = ly + row as i32;
                if py >= 0 && py < ch {
                    let row_base = (py as usize) * uw;
                    for j in 0..row_w {
                        let local_x = x_off + j;
                        let px = lx + local_x as i32;
                        if px < 0 || px >= cw {
                            continue;
                        }
                        let p_idx = row_base + (px as usize);
                        let acc = &mut grid[p_idx];
                        if let Some(z_val) = zd_opt.and_then(|zd| zd.get(data_off + j).copied()) {
                            let pixel_depth = (base_depth + z_val as i32).clamp(0, 0xFFFE) as u16;
                            if !acc.has_main_z || acc.main_final_depth >= pixel_depth {
                                let row_repeat = if row > 0 {
                                    if let Some((pr, px_off, pr_w, p_data_off)) = prev_row_span {
                                        if pr + 1 == row
                                            && local_x >= px_off
                                            && local_x < px_off + pr_w
                                        {
                                            let above_off = p_data_off + (local_x - px_off);
                                            zd_opt
                                                .and_then(|zd| zd.get(above_off).copied())
                                                .map_or(false, |az| az == z_val)
                                        } else {
                                            false
                                        }
                                    } else {
                                        false
                                    }
                                } else {
                                    false
                                };
                                acc.has_main = true;
                                acc.has_main_z = true;
                                acc.main_slot = slot_u16;
                                acc.main_tile_height = tile.height;
                                acc.main_z = z_val;
                                acc.main_final_depth = pixel_depth;
                                acc.main_local_x = local_x as u16;
                                acc.main_local_y = row as u16;
                                acc.main_row_repeat = row_repeat;
                                acc.last_written_is_extra = false;
                            }
                        } else if !acc.has_main_z {
                            acc.has_main = true;
                            acc.main_slot = slot_u16;
                            acc.main_tile_height = tile.height;
                            acc.main_local_x = local_x as u16;
                            acc.main_local_y = row as u16;
                            acc.main_row_repeat = false;
                            acc.last_written_is_extra = false;
                        }
                    }
                }
                prev_row_span = Some((row, x_off, row_w, data_off));
            });

            if options.show_extra && tile.has_extra() {
                if let Some(ep) = tile.extra_pixels.as_deref() {
                    let ew = tile.extra_width as usize;
                    let eh = tile.extra_height as usize;
                    let elx = ((tile.extra_x as i64) - (bounds.origin_x as i64)) as i32;
                    let ely = (((tile.extra_y as i64) - (elev as i64))
                        - (bounds.origin_y as i64)) as i32;
                    let ezd_opt = tile.extra_z_data.as_deref().filter(|v| !v.is_empty());

                    let mut col_varies = Vec::new();
                    if let Some(ezd) = ezd_opt {
                        col_varies.resize(ew, false);
                        for ex in 0..ew {
                            let mut first_z: Option<u8> = None;
                            for ey in 0..eh {
                                let e_idx = ey * ew + ex;
                                if ep.get(e_idx).copied().unwrap_or(0) == 0 {
                                    continue;
                                }
                                if let Some(zv) = ezd.get(e_idx).copied() {
                                    match first_z {
                                        None => first_z = Some(zv),
                                        Some(fz) if fz != zv => {
                                            col_varies[ex] = true;
                                            break;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }

                    for ey in 0..eh {
                        let py = ely + ey as i32;
                        if py < 0 || py >= ch {
                            continue;
                        }
                        let row_base = (py as usize) * uw;
                        for ex in 0..ew {
                            let px = elx + ex as i32;
                            if px < 0 || px >= cw {
                                continue;
                            }
                            let e_idx = ey * ew + ex;
                            let p_idx = row_base + (px as usize);
                            let acc = &mut grid[p_idx];
                            let c_idx = ep.get(e_idx).copied().unwrap_or(0);
                            if c_idx == 0 {
                                acc.in_extra_bbox_zero = true;
                                continue;
                            }
                            let rel_extra_x = ((ex as i64) + (tile.extra_x as i64)
                                - (tile.x as i64))
                                .clamp(-32767, 32767)
                                as i16;
                            if let Some(ez_val) = ezd_opt.and_then(|ezd| ezd.get(e_idx).copied()) {
                                let pixel_depth =
                                    (base_depth + ez_val as i32).clamp(0, 0xFFFE) as u16;
                                if !acc.has_extra_z || acc.extra_final_depth >= pixel_depth {
                                    acc.has_extra_px = true;
                                    acc.has_extra_z = true;
                                    acc.extra_slot = slot_u16;
                                    acc.extra_tile_height = tile.height;
                                    acc.extra_z = ez_val;
                                    acc.extra_final_depth = pixel_depth;
                                    acc.extra_rel_x = rel_extra_x;
                                    acc.extra_col_varies =
                                        col_varies.get(ex).copied().unwrap_or(false);
                                    acc.last_written_is_extra = true;
                                }
                            } else if !acc.has_extra_z {
                                acc.has_extra_px = true;
                                acc.extra_slot = slot_u16;
                                acc.extra_tile_height = tile.height;
                                acc.extra_rel_x = rel_extra_x;
                                acc.extra_col_varies = false;
                                acc.last_written_is_extra = true;
                            }
                        }
                    }
                }
            }
        }
    }

    for y in 0..uh {
        let row_base = y * uw;
        for x in 0..uw {
            let idx = row_base + x;
            let acc = grid[idx];
            let mut state = 0u8;
            let mut extra_flags = 0u8;

            if acc.has_main {
                state |= AUDIT_STATE_HAS_MAIN;
            }
            if acc.has_main_z {
                state |= AUDIT_STATE_HAS_MAIN_Z;
                if acc.main_row_repeat {
                    state |= AUDIT_STATE_MAIN_ROW_REPEAT;
                }
            }
            if acc.has_extra_px {
                state |= AUDIT_STATE_HAS_EXTRA_PX;
            }
            if acc.has_extra_z {
                state |= AUDIT_STATE_HAS_EXTRA_Z;
                if acc.extra_col_varies {
                    extra_flags |= AUDIT_EXTRA_COL_VARIES;
                }
            }

            let (extra_wins, slot, tile_height, effective_z, final_depth) =
                match (acc.has_main_z, acc.has_extra_z) {
                    (true, true) => {
                        if acc.extra_final_depth <= acc.main_final_depth {
                            if acc.extra_final_depth == acc.main_final_depth {
                                state |= AUDIT_STATE_SEAM_EQUAL_Z;
                            }
                            (
                                true,
                                acc.extra_slot,
                                acc.extra_tile_height,
                                acc.extra_z,
                                acc.extra_final_depth,
                            )
                        } else {
                            state |= AUDIT_STATE_EXTRA_BEHIND_MAIN;
                            (
                                false,
                                acc.main_slot,
                                acc.main_tile_height,
                                acc.main_z,
                                acc.main_final_depth,
                            )
                        }
                    }
                    (false, true) => (
                        true,
                        acc.extra_slot,
                        acc.extra_tile_height,
                        acc.extra_z,
                        acc.extra_final_depth,
                    ),
                    (true, false) => (
                        false,
                        acc.main_slot,
                        acc.main_tile_height,
                        acc.main_z,
                        acc.main_final_depth,
                    ),
                    (false, false) => {
                        if acc.has_extra_px && (!acc.has_main || acc.last_written_is_extra) {
                            (true, acc.extra_slot, acc.extra_tile_height, 255u8, 0xFFFFu16)
                        } else if acc.has_main {
                            (false, acc.main_slot, acc.main_tile_height, 255u8, 0xFFFFu16)
                        } else {
                            (false, 0xFFFFu16, 0u8, 255u8, 0xFFFFu16)
                        }
                    }
                };

            if extra_wins {
                extra_flags |= AUDIT_EXTRA_WINS;
            }

            if !acc.has_main && !acc.has_extra_px && acc.in_extra_bbox_zero {
                let mut adj_main = false;
                let mut adj_extra = false;
                if x > 0 {
                    let n = grid[idx - 1];
                    adj_main |= n.has_main;
                    adj_extra |= n.has_extra_px;
                }
                if x + 1 < uw {
                    let n = grid[idx + 1];
                    adj_main |= n.has_main;
                    adj_extra |= n.has_extra_px;
                }
                if y > 0 {
                    let n = grid[idx - uw];
                    adj_main |= n.has_main;
                    adj_extra |= n.has_extra_px;
                }
                if y + 1 < uh {
                    let n = grid[idx + uw];
                    adj_main |= n.has_main;
                    adj_extra |= n.has_extra_px;
                }
                if adj_main && adj_extra {
                    state |= AUDIT_STATE_MASK_GAP;
                }
            }

            let main_z = if acc.has_main_z { acc.main_z } else { 255u8 };
            let extra_z = if acc.has_extra_z { acc.extra_z } else { 255u8 };
            let local_x = if acc.has_main {
                acc.main_local_x
            } else {
                0xFFFFu16
            };
            let local_y = if acc.has_main {
                acc.main_local_y
            } else {
                0xFFFFu16
            };
            let rel_extra_x = if acc.has_extra_px {
                acc.extra_rel_x
            } else {
                i16::MIN
            };

            out.push(state);
            out.push(extra_flags);
            out.extend_from_slice(&slot.to_le_bytes());
            out.push(tile_height);
            out.push(main_z);
            out.push(extra_z);
            out.push(effective_z);
            out.extend_from_slice(&final_depth.to_le_bytes());
            out.extend_from_slice(&local_x.to_le_bytes());
            out.extend_from_slice(&local_y.to_le_bytes());
            out.extend_from_slice(&rel_extra_x.to_le_bytes());
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_sample_iso_doc(variant: TmpVariant) -> TmpDocument {
        let (bw, bh) = match variant {
            TmpVariant::Ts => (48u32, 24u32),
            _ => (60u32, 30u32),
        };
        let dlen = isometric_diamond_byte_len(bw, bh);
        let mut pixels = vec![10u8; dlen];
        pixels[0] = 42;
        let z_data = vec![24u8; dlen];
        let mut extra = vec![0u8; 4 * 4];
        extra[5] = 77;
        let mut extra_z = vec![0u8; 4 * 4];
        extra_z[5] = 50;

        let tile0 = TmpTile {
            x: 0,
            y: 0,
            extra_x: (bw / 2) as i32 - 2,
            extra_y: -4,
            extra_width: 4,
            extra_height: 4,
            flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA | TMP_FLAG_DAMAGED,
            height: 2,
            land_type: 9,
            ramp_type: 3,
            radar_left: [10, 20, 30],
            radar_right: [40, 50, 60],
            padding: [1, 2, 3],
            pixels,
            z_data: Some(z_data),
            extra_pixels: Some(extra),
            extra_z_data: Some(extra_z),
        };

        TmpDocument {
            variant,
            blocks_x: 2,
            blocks_y: 1,
            block_width: bw,
            block_height: bh,
            tiles: vec![Some(tile0), None],
        }
    }

    #[test]
    fn diamond_scanline_pixel_counts_match_exact_sizes() {
        let mut ts_sum = 0usize;
        for_each_diamond_row(48, 24, |_, _, w, _| ts_sum += w);
        assert_eq!(ts_sum, 576);

        let mut ra2_sum = 0usize;
        for_each_diamond_row(60, 30, |_, _, w, _| ra2_sum += w);
        assert_eq!(ra2_sum, 900);
    }

    #[test]
    fn isometric_tmp_ts_and_ra2_roundtrip_encode_parse_render_pick() {
        for variant in [TmpVariant::Ts, TmpVariant::Ra2] {
            let doc = make_sample_iso_doc(variant);
            let raw = encode_tmp(&doc).expect("encode isometric tmp");
            let parsed = parse_tmp(&raw).expect("parse isometric tmp");
            assert_eq!(parsed, doc);
            assert!(!parsed.is_classic_read_only());
            assert_eq!(parsed.valid_tile_count(), 1);
            assert_eq!(parsed.layer_counts(), (1, 1, 1));

            let bounds = parsed.compute_bounds().expect("bounds");
            // Extra overlay protrudes 4px above diamond top
            assert_eq!(bounds.height, parsed.block_height + 4);
            assert_eq!(bounds.width, parsed.block_width);

            let mut pal = grayscale_palette_rgb8();
            pal[10] = [20, 120, 40];
            pal[42] = [255, 0, 128];
            pal[77] = [10, 200, 250];

            for mode in [
                TmpViewMode::Normal,
                TmpViewMode::Zdata,
                TmpViewMode::RealZdata,
                TmpViewMode::Placeholders,
                TmpViewMode::Height,
                TmpViewMode::LandType,
                TmpViewMode::Radar,
            ] {
                let opts = TmpRenderOptions {
                    show_extra: true,
                    show_grid: false,
                    grid_style: Some("light".to_string()),
                    show_empty_slots: true,
                    show_damaged: true,
                    isolate_tile: None,
                    selected_parts: vec![TmpSelectionPart {
                        slot: 0,
                        part: TmpPartKind::Both,
                    }],
                    flat_cells: false,
                };
                let comp = render_tmp_composite(&parsed, Some(&pal), mode, &opts).expect("render");
                assert_eq!(comp.width, bounds.width);
                assert_eq!(comp.height, bounds.height);
                assert_eq!(comp.rgba.len(), (comp.width * comp.height * 4) as usize);
            }

            let packed_rgba = pack_tmp_rgba_binary(2, 1, &[1, 2, 3, 4, 5, 6, 7, 8]);
            assert_eq!(packed_rgba.len(), 16);

            let pick = build_tmp_pick_buffer(&parsed, true, None, false).expect("pick buffer");
            assert_eq!(pick.len(), 8 + (bounds.width * bounds.height * 5) as usize);
            // Extra pixel at (ex=1, ey=1) inside extra rect placed at ((bw/2 - 2), 0)
            let ex_px = (parsed.block_width / 2 - 2 + 1) as usize;
            let ex_py = 1usize;
            let p_off = 8 + (ex_py * bounds.width as usize + ex_px) * 5;
            assert_eq!(i16::from_le_bytes([pick[p_off], pick[p_off + 1]]), 0);
            assert_eq!(pick[p_off + 2], 2); // extra layer
            assert_eq!(pick[p_off + 3], 77);
            assert_eq!(pick[p_off + 4], 50);

            // Empty corner pixel (0, 0) must report slot = -1, layer = 0
            assert_eq!(i16::from_le_bytes([pick[8], pick[9]]), -1);
            assert_eq!(pick[10], 0);
        }
    }

    #[test]
    fn metadata_patch_and_auto_radar_update_isometric_tmp() {
        let mut doc = make_sample_iso_doc(TmpVariant::Ra2);
        let mut pal = grayscale_palette_rgb8();
        pal[10] = [100, 150, 200];
        pal[42] = [100, 150, 200];

        let patch = TmpTileMetaPatch {
            slot_index: 0,
            apply_all: false,
            height: Some(5),
            land_type: Some(11),
            ramp_type: Some(7),
            has_damaged: Some(false),
            ..Default::default()
        };
        let changed = apply_tmp_tile_patch(&mut doc, &patch, Some(&pal)).expect("apply patch");
        assert!(changed);
        let t0 = doc.tiles[0].as_ref().unwrap();
        assert_eq!(t0.height, 5);
        assert_eq!(t0.land_type, 11);
        assert_eq!(t0.ramp_type, 7);
        assert!(!t0.has_damaged());
        assert_eq!(t0.radar_left, [100, 150, 200]);
        assert_eq!(t0.radar_right, [100, 150, 200]);

        // Re-applying identical patch reports no change
        let again = apply_tmp_tile_patch(&mut doc, &patch, Some(&pal)).expect("idempotent patch");
        assert!(!again);
    }

    #[test]
    fn classic_ra1_and_td_parse_read_only_and_reject_encode() {
        // Minimal 2x1 Red Alert 1 24x24 classic TMP with 1 tile + 1 empty (0xFF) slot
        let tile_bytes = 24 * 24;
        let icons_ptr = 40u32;
        let color_map_ptr = icons_ptr + tile_bytes as u32;
        let map_ptr = color_map_ptr + 2;
        let total_size = map_ptr + 2;
        let mut ra = Vec::with_capacity(total_size as usize);
        ra.extend_from_slice(&24u16.to_le_bytes());
        ra.extend_from_slice(&24u16.to_le_bytes());
        ra.extend_from_slice(&1u16.to_le_bytes());
        ra.extend_from_slice(&0u16.to_le_bytes());
        ra.extend_from_slice(&2u16.to_le_bytes());
        ra.extend_from_slice(&1u16.to_le_bytes());
        ra.extend_from_slice(&total_size.to_le_bytes());
        ra.extend_from_slice(&icons_ptr.to_le_bytes());
        ra.extend_from_slice(&0u32.to_le_bytes());
        ra.extend_from_slice(&0u32.to_le_bytes());
        ra.extend_from_slice(&0u32.to_le_bytes());
        ra.extend_from_slice(&color_map_ptr.to_le_bytes());
        ra.extend_from_slice(&map_ptr.to_le_bytes());
        ra.extend(std::iter::repeat(15u8).take(tile_bytes));
        ra.extend_from_slice(&[9u8, 0u8]); // land_type = water on slot 0
        ra.extend_from_slice(&[0u8, 0xFFu8]);

        let parsed_ra = parse_tmp(&ra).expect("parse classic RA1 tmp");
        assert_eq!(parsed_ra.variant, TmpVariant::ClassicRa);
        assert!(parsed_ra.is_classic_read_only());
        assert_eq!(parsed_ra.valid_tile_count(), 1);
        assert_eq!(parsed_ra.tiles[0].as_ref().unwrap().land_type, 9);
        assert!(encode_tmp(&parsed_ra).is_err());

        let pick = build_tmp_pick_buffer(&parsed_ra, false, None, false).expect("classic pick");
        assert_eq!(pick[10], 3); // classic layer

        // Minimal 1-tile Tiberian Dawn 24x24 classic TMP
        let td_icons = 32u32;
        let td_map = td_icons + tile_bytes as u32;
        let td_size = td_map + 1;
        let mut td = Vec::with_capacity(td_size as usize);
        td.extend_from_slice(&24u16.to_le_bytes());
        td.extend_from_slice(&24u16.to_le_bytes());
        td.extend_from_slice(&1u16.to_le_bytes());
        td.extend_from_slice(&0u16.to_le_bytes());
        td.extend_from_slice(&td_size.to_le_bytes());
        td.extend_from_slice(&td_icons.to_le_bytes());
        td.extend_from_slice(&0u32.to_le_bytes());
        td.extend_from_slice(&0u32.to_le_bytes());
        td.extend_from_slice(&0u32.to_le_bytes());
        td.extend_from_slice(&td_map.to_le_bytes());
        td.extend(std::iter::repeat(8u8).take(tile_bytes));
        td.push(0u8);

        let parsed_td = parse_tmp(&td).expect("parse classic TD tmp");
        assert_eq!(parsed_td.variant, TmpVariant::ClassicTd);
        assert!(parsed_td.is_classic_read_only());
        assert!(encode_tmp(&parsed_td).is_err());
    }

    #[test]
    fn suggest_palette_covers_all_theaters_and_variants() {
        assert_eq!(suggest_tmp_palette("clat01.tem", 48, 24), ("isotem.pal".into(), "TS".into()));
        assert_eq!(suggest_tmp_palette("clat01.sno", 60, 30), ("isosno.pal".into(), "RA2".into()));
        assert_eq!(suggest_tmp_palette("road01.urb", 60, 30), ("isourb.pal".into(), "RA2".into()));
        assert_eq!(suggest_tmp_palette("road01.ubn", 60, 30), ("isoubn.pal".into(), "YR".into()));
        assert_eq!(suggest_tmp_palette("sand01.des", 60, 30), ("isodes.pal".into(), "YR".into()));
        assert_eq!(suggest_tmp_palette("moon01.lun", 60, 30), ("isolun.pal".into(), "YR".into()));
        assert_eq!(suggest_tmp_palette("wall01.int", 24, 24), ("interior.pal".into(), "RA1".into()));
        assert_eq!(suggest_tmp_palette("clear1.tem", 24, 24), ("temperat.pal".into(), "TD".into()));
    }

    #[test]
    fn empty_slot_outlines_skip_extreme_origins_without_overflow() {
        let opts = TmpRenderOptions {
            show_extra: false,
            show_empty_slots: true,
            ..TmpRenderOptions::default()
        };
        let make_blank_tile = |x: i32, y: i32, len: usize| TmpTile {
            x,
            y,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 0,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![0u8; len],
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        };

        for (ox, oy) in [(i32::MIN, i32::MIN), (i32::MAX - 10, i32::MAX - 10)] {
            let iso_doc = TmpDocument {
                variant: TmpVariant::Ts,
                blocks_x: 2,
                blocks_y: 2,
                block_width: 48,
                block_height: 24,
                tiles: vec![
                    Some(make_blank_tile(ox, oy, isometric_diamond_byte_len(48, 24))),
                    None,
                    None,
                    None,
                ],
            };
            let iso_rgba = render_tmp_composite(&iso_doc, None, TmpViewMode::Normal, &opts)
                .expect("isometric extreme origin render");
            assert_eq!((iso_rgba.width, iso_rgba.height), (48, 24));
            assert!(iso_rgba.rgba.iter().all(|&b| b == 0));

            let classic_doc = TmpDocument {
                variant: TmpVariant::ClassicRa,
                blocks_x: 2,
                blocks_y: 1,
                block_width: 24,
                block_height: 24,
                tiles: vec![Some(make_blank_tile(ox, oy, 24 * 24)), None],
            };
            let classic_rgba =
                render_tmp_composite(&classic_doc, None, TmpViewMode::Normal, &opts)
                    .expect("classic extreme origin render");
            assert_eq!((classic_rgba.width, classic_rgba.height), (24, 24));
            assert!(classic_rgba.rgba.iter().all(|&b| b == 0));
        }
    }

    #[test]
    fn zdata_lut_and_valid_mask_protect_grayscale_from_invalid_red() {
        assert_eq!(map_z_data_rgba(0), [0, 0, 0, 255]);
        assert_eq!(map_z_data_rgba(15), [123, 123, 123, 255]);
        assert_eq!(map_z_data_rgba(31), [255, 255, 255, 255]);
        assert_eq!(map_z_data_rgba(32), [255, 0, 0, 255]);
        assert_eq!(map_z_data_rgba(200), [255, 0, 0, 255]);
        assert_eq!(map_z_data_rgba(254), [255, 0, 0, 255]);
        assert_eq!(map_z_data_rgba(255), [0, 0, 0, 255]);

        // Extra Z=50 overlapping a valid base Z=24 pixel must NOT overwrite grayscale with red
        // and must NOT be counted as invalid when masked by valid base diamond depth.
        let mut doc = make_sample_iso_doc(TmpVariant::Ts);
        if let Some(t) = doc.tiles[0].as_mut() {
            t.extra_x = 22;
            t.extra_y = 4; // squarely inside the base diamond
            t.extra_z_data = Some(vec![50u8; 16]);
            t.extra_pixels = Some(vec![7u8; 16]);
        }
        let infos = doc.tile_infos();
        assert_eq!(infos[0].invalid_z_count, 0);
        assert!(infos[0].has_extra_z);
        assert!(!infos[0].overlapping);

        let comp = render_tmp_composite(&doc, None, TmpViewMode::Zdata, &TmpRenderOptions::default())
            .expect("zdata render");
        // Corner pixel outside diamond must be opaque black (#000000FF).
        assert_eq!(&comp.rgba[0..4], &[0, 0, 0, 255]);
        // Center pixel inside both diamond (valid Z=24) and extra (invalid Z=50) stays grayscale.
        let expected_gray = map_z_data_rgba(24);
        let center_off = (5usize * comp.width as usize + 23usize) * 4;
        assert_eq!(&comp.rgba[center_off..center_off + 4], &expected_gray);

        // Transparent extra pixels outside the base diamond are ignored; opaque ones are counted.
        if let Some(t) = doc.tiles[0].as_mut() {
            t.extra_x = 0;
            t.extra_y = -10;
            let mut ep = vec![0u8; 16];
            ep[0] = 7;
            ep[5] = 7;
            t.extra_pixels = Some(ep);
        }
        assert_eq!(doc.tile_infos()[0].invalid_z_count, 2);

        // Extra Z thumbnail leaves out-of-ramp 32..=254 bytes opaque black.
        let thumbs = render_tmp_tile_thumbs(&doc, None, None);
        let thumb_count = u32::from_le_bytes(thumbs[0..4].try_into().unwrap());
        assert_eq!(thumb_count, 4);
        let mut cursor = 4usize;
        let mut checked_extra_z = false;
        for _ in 0..thumb_count {
            let kind = thumbs[cursor + 4];
            let tw = u16::from_le_bytes(thumbs[cursor + 5..cursor + 7].try_into().unwrap()) as usize;
            let th = u16::from_le_bytes(thumbs[cursor + 7..cursor + 9].try_into().unwrap()) as usize;
            cursor += 9;
            let byte_len = tw * th * 4;
            if kind == 3 {
                assert!(thumbs[cursor..cursor + byte_len]
                    .chunks_exact(4)
                    .all(|px| px == [0, 0, 0, 255]));
                checked_extra_z = true;
            }
            cursor += byte_len;
        }
        assert!(checked_extra_z);

        // Legacy view mode alias "extra_only" deserializes cleanly as Normal.
        let legacy: TmpViewMode = serde_json::from_str("\"extra_only\"").expect("alias");
        assert_eq!(legacy, TmpViewMode::Normal);
    }

    #[test]
    fn solid_white_selection_borders_and_flat_cells_projection() {
        let mut doc = make_sample_iso_doc(TmpVariant::Ts);
        let dlen = isometric_diamond_byte_len(48, 24);
        // Add a second elevated tile at height=4 to verify flat_cells collapses vertical offset.
        doc.tiles[1] = Some(TmpTile {
            x: 24,
            y: 12,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 4,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![12u8; dlen],
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        });
        let b_elev = doc.compute_bounds_with_flat(false).expect("elevated bounds");
        let b_flat = doc.compute_bounds_with_flat(true).expect("flat bounds");
        assert_ne!(b_elev.height, b_flat.height);

        let pick_flat = build_tmp_pick_buffer(&doc, true, None, true).expect("flat pick");
        let pw = u32::from_le_bytes([pick_flat[0], pick_flat[1], pick_flat[2], pick_flat[3]]);
        let ph = u32::from_le_bytes([pick_flat[4], pick_flat[5], pick_flat[6], pick_flat[7]]);
        assert_eq!((pw, ph), (b_flat.width, b_flat.height));

        let opts = TmpRenderOptions {
            show_extra: true,
            grid_style: Some("dark".to_string()),
            selected_parts: vec![TmpSelectionPart {
                slot: 0,
                part: TmpPartKind::Both,
            }],
            flat_cells: true,
            ..TmpRenderOptions::default()
        };
        let comp = render_tmp_composite(&doc, None, TmpViewMode::Normal, &opts).expect("render");
        // Top diamond border of slot 0 (x=0, y=0, origin_y=-4 -> ly=4, row=0 -> x_ofs=22..26) is opaque #FFFFFF.
        let top_off = (4usize * comp.width as usize + 22usize) * 4;
        assert_eq!(&comp.rgba[top_off..top_off + 4], &[255, 255, 255, 255]);
        // Extra rect top-left corner (extra_x=22, extra_y=-4 -> elx=22, ely=0) is opaque #FFFFFF.
        let extra_off = 22usize * 4;
        assert_eq!(&comp.rgba[extra_off..extra_off + 4], &[255, 255, 255, 255]);
    }

    #[test]
    fn tile_thumbs_packer_emits_base_z_extra_and_extra_z() {
        let doc = make_sample_iso_doc(TmpVariant::Ts);
        let packed = render_tmp_tile_thumbs(&doc, None, None);
        let count = u32::from_le_bytes([packed[0], packed[1], packed[2], packed[3]]);
        assert_eq!(count, 4);
        let mut cursor = 4usize;
        let mut kinds = Vec::new();
        for _ in 0..count {
            let slot = u32::from_le_bytes([
                packed[cursor],
                packed[cursor + 1],
                packed[cursor + 2],
                packed[cursor + 3],
            ]);
            assert_eq!(slot, 0);
            let kind = packed[cursor + 4];
            let w = u16::from_le_bytes([packed[cursor + 5], packed[cursor + 6]]) as usize;
            let h = u16::from_le_bytes([packed[cursor + 7], packed[cursor + 8]]) as usize;
            cursor += 9;
            let rgba = &packed[cursor..cursor + w * h * 4];
            if kind == 1 || kind == 3 {
                // Z-Data thumbnails have opaque black corner background.
                assert_eq!(rgba[3], 255);
            } else if kind == 0 {
                // Base image outside diamond corner is transparent.
                assert_eq!(rgba[3], 0);
            }
            kinds.push(kind);
            cursor += w * h * 4;
        }
        assert_eq!(cursor, packed.len());
        assert_eq!(kinds, vec![0, 1, 2, 3]);
    }

    #[test]
    fn structure_ops_and_zdata_presets_mutate_and_roundtrip() {
        let mut doc = make_sample_iso_doc(TmpVariant::Ra2);
        // Move only extra by (+6, -2).
        let mv: TmpStructureOp = serde_json::from_str(
            r#"{"kind":"moveTiles","targets":[{"slot":0,"part":"extra"}],"dx":6,"dy":-2}"#,
        )
        .expect("deserialize moveTiles");
        let old_x = doc.tiles[0].as_ref().unwrap().x;
        let old_ex = doc.tiles[0].as_ref().unwrap().extra_x;
        assert!(apply_tmp_structure_op(&mut doc, &mv, None).expect("move"));
        assert_eq!(doc.tiles[0].as_ref().unwrap().x, old_x);
        assert_eq!(doc.tiles[0].as_ref().unwrap().extra_x, old_ex + 6);

        // AddTile fills empty slot 1.
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::AddTile { grid_x: None, grid_y: None }, None)
                .expect("add")
        );
        assert_eq!(doc.valid_tile_count(), 2);

        // Duplicate slot 0 expands grid when full.
        let prev_slots = doc.tiles.len();
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::DuplicateTiles { slots: vec![0] }, None)
                .expect("dup")
        );
        assert!(doc.tiles.len() >= prev_slots);
        assert_eq!(doc.valid_tile_count(), 3);

        // SetTilePos overlapping triggers TmpTileInfo::overlapping.
        let set_op: TmpStructureOp =
            serde_json::from_str(r#"{"kind":"setTilePos","slot":1,"x":0,"y":0}"#)
                .expect("deserialize setTilePos");
        assert!(apply_tmp_structure_op(&mut doc, &set_op, None).expect("set pos"));
        let infos = doc.tile_infos();
        assert!(infos[0].overlapping && infos[1].overlapping);

        // Apply procedural Z-Data presets and verify exact 0..=31 range + encode roundtrip.
        let preset_op: TmpStructureOp = serde_json::from_str(
            r#"{"kind":"applyZDataPreset","targets":[{"slot":0,"part":"both"}],"preset":"slope_se","minZ":3,"maxZ":27,"invert":false}"#,
        )
        .expect("deserialize applyZDataPreset");
        assert!(apply_tmp_structure_op(&mut doc, &preset_op, None).expect("preset"));
        let zd = doc.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap();
        assert!(zd.iter().all(|&v| (3..=27).contains(&v)));
        let ezd = doc.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        // Opaque extra pixel 5 is in 3..=27, transparent pixel 0 is void 255.
        assert!((3..=27).contains(&ezd[5]));
        assert_eq!(ezd[0], 255);

        let encoded = encode_tmp(&doc).expect("encode mutated tmp");
        let reparsed = parse_tmp(&encoded).expect("reparse mutated tmp");
        assert_eq!(reparsed, doc);

        // Reorder, ReorderTiles, ImplantExtra, ClearExtra, and DeleteTiles.
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::ReorderTile { from_slot: 0, to_slot: 1 }, None)
                .expect("reorder")
        );
        let n_slots = doc.tiles.len();
        let mut perm: Vec<usize> = (0..n_slots).collect();
        perm.swap(0, 1);
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::ReorderTiles { order: perm }, None)
                .expect("reorder tiles")
        );
        // Slot 0 now has extra again; implant it into slot 1 (which has no extra).
        if doc.tiles[0].as_ref().map_or(false, |t| t.has_extra())
            && doc.tiles[1].as_ref().map_or(false, |t| !t.has_extra())
        {
            assert!(
                apply_tmp_structure_op(
                    &mut doc,
                    &TmpStructureOp::ImplantExtra { from_slot: 0, to_slot: 1 },
                    None,
                )
                .expect("implant extra")
            );
            assert!(!doc.tiles[0].as_ref().unwrap().has_extra());
            assert!(doc.tiles[1].as_ref().unwrap().has_extra());
            let enc2 = encode_tmp(&doc).expect("encode after implant");
            assert_eq!(parse_tmp(&enc2).expect("reparse after implant"), doc);
        }
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::ClearExtra { slots: vec![1] }, None)
                .expect("clear extra")
        );
        assert!(!doc.tiles[1].as_ref().unwrap().has_extra());
        assert!(
            apply_tmp_structure_op(&mut doc, &TmpStructureOp::DeleteTiles { slots: vec![2] }, None)
                .expect("delete")
        );
        assert_eq!(doc.valid_tile_count(), 2);
    }

    #[test]
    fn diamond_overlap_apply_z_buffer_generate_extra_z_and_create_extra() {
        let make_tile = |x: i32, y: i32| TmpTile {
            x,
            y,
            extra_x: 0,
            extra_y: 0,
            extra_width: 0,
            extra_height: 0,
            flags: 0,
            height: 0,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![1u8; 900],
            z_data: None,
            extra_pixels: None,
            extra_z_data: None,
        };

        // Adjacent RA2 60x30 diamonds at (0,0) and (30,15) touch edges without overlapping.
        let mut doc = TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 2,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(make_tile(0, 0)), Some(make_tile(30, 15))],
        };
        let adj_infos = doc.tile_infos();
        assert!(!adj_infos[0].overlapping && !adj_infos[1].overlapping);

        // Moving tile 1 by 1 px inward makes |29|*30 + |15|*60 = 1770 < 1800 -> overlapping.
        doc.tiles[1].as_mut().unwrap().x = 29;
        let ov_infos = doc.tile_infos();
        assert!(ov_infos[0].overlapping && ov_infos[1].overlapping);

        // CreateExtra initializes extra overlay and preserves pixels on resize.
        let create_op = TmpStructureOp::CreateExtra {
            slots: vec![0],
            width: 8,
            height: 6,
            offset_x: Some(4),
            offset_y: Some(-2),
        };
        assert!(apply_tmp_structure_op(&mut doc, &create_op, None).expect("create extra"));
        {
            let t0 = doc.tiles[0].as_mut().unwrap();
            assert!(t0.has_extra());
            assert_eq!((t0.extra_x, t0.extra_y, t0.extra_width, t0.extra_height), (4, -2, 8, 6));
            let ep = t0.extra_pixels.as_mut().unwrap();
            ep[0] = 0; // transparent
            for px in ep.iter_mut().skip(1) {
                *px = 12;
            }
        }

        // GenerateExtraZFromImage across all 8 modes with RA2 default 15..=30 and 0 -> 255.
        for mode in [
            "vdown",
            "vup",
            "hright",
            "hleft",
            "mirrorv",
            "mirrorv_inv",
            "mirrorh",
            "mirrorh_inv",
        ] {
            let gen_op = TmpStructureOp::GenerateExtraZFromImage {
                slots: vec![0],
                mode: mode.to_string(),
                min_z: None,
                max_z: None,
            };
            assert!(apply_tmp_structure_op(&mut doc, &gen_op, None).expect(mode));
            let ezd = doc.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
            assert_eq!(ezd[0], 255);
            assert!(ezd.iter().skip(1).all(|&v| (15..=30).contains(&v)));
        }

        // ApplyZDataBuffer on base packs diamond rows and on extra expands dimensions cleanly.
        let base_buf = vec![18u8; 60 * 30];
        let base_op = TmpStructureOp::ApplyZDataBuffer {
            slots: vec![0],
            target: "base".to_string(),
            width: 60,
            height: 30,
            data: base_buf,
        };
        assert!(apply_tmp_structure_op(&mut doc, &base_op, None).expect("apply base z"));
        assert!(doc.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap().iter().all(|&z| z == 18));

        let extra_op = TmpStructureOp::ApplyZDataBuffer {
            slots: vec![0],
            target: "extra".to_string(),
            width: 10,
            height: 8,
            data: vec![22u8; 80],
        };
        assert!(apply_tmp_structure_op(&mut doc, &extra_op, None).expect("apply extra z"));
        let t0 = doc.tiles[0].as_ref().unwrap();
        assert_eq!((t0.extra_width, t0.extra_height), (10, 8));
        assert_eq!(t0.extra_z_data.as_ref().unwrap()[0], 22);
        // Existing pixel (1, 0) was preserved top-left when expanding 8x6 -> 10x8.
        assert_eq!(t0.extra_pixels.as_ref().unwrap()[1], 12);

        // TS default GenerateExtraZFromImage uses 13..=24.
        let mut ts_doc = TmpDocument {
            variant: TmpVariant::Ts,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 48,
            block_height: 24,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: 0,
                extra_width: 4,
                extra_height: 4,
                flags: TMP_FLAG_EXTRA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; 576],
                z_data: None,
                extra_pixels: Some(vec![9u8; 16]),
                extra_z_data: None,
            })],
        };
        assert!(apply_tmp_structure_op(
            &mut ts_doc,
            &TmpStructureOp::GenerateExtraZFromImage {
                slots: vec![0],
                mode: "vdown".to_string(),
                min_z: None,
                max_z: None,
            },
            None
        )
        .expect("ts gen"));
        let ts_ezd = ts_doc.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        assert_eq!(ts_ezd[0], 13);
        assert_eq!(ts_ezd[15], 24);
    }

    #[test]
    fn custom_isometric_sizes_roundtrip_render_zdata_and_reject_invalid() {
        assert!(is_valid_isometric_block_size(4, 2));
        assert!(is_valid_isometric_block_size(48, 24));
        assert!(is_valid_isometric_block_size(60, 30));
        assert!(is_valid_isometric_block_size(96, 48));
        assert!(is_valid_isometric_block_size(120, 60));
        assert!(is_valid_isometric_block_size(512, 256));
        assert!(is_valid_isometric_block_size(4096, 2048));
        assert!(!is_valid_isometric_block_size(0, 0));
        assert!(!is_valid_isometric_block_size(2, 1));
        assert!(!is_valid_isometric_block_size(50, 25));
        assert!(!is_valid_isometric_block_size(96, 40));
        assert!(!is_valid_isometric_block_size(4100, 2050));

        // Round-trip, dynamic Z-Data generation, rendering, pick buffer, and thumbs across custom sizes.
        for &(bw, bh, exp_tag) in &[
            (4u32, 2u32, "RA2"),
            (96u32, 48u32, "TS"),
            (120u32, 60u32, "RA2"),
            (512u32, 256u32, "RA2"),
        ] {
            let dlen = isometric_diamond_byte_len(bw, bh);
            let mut doc = TmpDocument {
                variant: TmpVariant::Custom,
                blocks_x: 1,
                blocks_y: 2,
                block_width: bw,
                block_height: bh,
                tiles: vec![
                    Some(TmpTile {
                        x: 0,
                        y: 0,
                        extra_x: 0,
                        extra_y: 0,
                        extra_width: 8,
                        extra_height: 8,
                        flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
                        height: 2,
                        land_type: 15,
                        ramp_type: 0,
                        radar_left: [100, 90, 70],
                        radar_right: [110, 95, 75],
                        padding: [0, 0, 0],
                        pixels: vec![12u8; dlen],
                        z_data: Some(vec![0u8; dlen]),
                        extra_pixels: Some(vec![15u8; 64]),
                        extra_z_data: Some(vec![20u8; 64]),
                    }),
                    Some(TmpTile {
                        x: -((bw / 2) as i32),
                        y: (bh / 2) as i32,
                        extra_x: 0,
                        extra_y: 0,
                        extra_width: 0,
                        extra_height: 0,
                        flags: TMP_FLAG_ZDATA,
                        height: 0,
                        land_type: 15,
                        ramp_type: 0,
                        radar_left: [80, 80, 80],
                        radar_right: [80, 80, 80],
                        padding: [0, 0, 0],
                        pixels: vec![22u8; dlen],
                        z_data: Some(vec![0u8; dlen]),
                        extra_pixels: None,
                        extra_z_data: None,
                    }),
                ],
            };

            // Dynamic cell_full and cell_half diamond Z-Data generation.
            assert!(apply_tmp_structure_op(
                &mut doc,
                &TmpStructureOp::ApplyZDataPreset {
                    targets: vec![TmpSelectionPart {
                        slot: 0,
                        part: TmpPartKind::Base,
                    }],
                    preset: "cell_full".to_string(),
                    min_z: 0,
                    max_z: 31,
                    invert: false,
                },
                None
            )
            .expect("apply cell_full"));
            assert!(apply_tmp_structure_op(
                &mut doc,
                &TmpStructureOp::ApplyZDataPreset {
                    targets: vec![TmpSelectionPart {
                        slot: 1,
                        part: TmpPartKind::Base,
                    }],
                    preset: "cell_half".to_string(),
                    min_z: 0,
                    max_z: 31,
                    invert: false,
                },
                None
            )
            .expect("apply cell_half"));

            if bh >= 48 {
                let z0 = doc.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap();
                let z1 = doc.tiles[1].as_ref().unwrap().z_data.as_ref().unwrap();
                let exp_top_full = (bh as usize).saturating_sub(1).min(255) as u8;
                let exp_bot_full = exp_top_full.saturating_sub((bh as usize).saturating_sub(2) as u8);
                let exp_top_half = ((bh as usize) / 2).min(255) as u8;
                assert_eq!(z0[0], exp_top_full);
                assert_eq!(z0[dlen - 1], exp_bot_full);
                assert_eq!(z1[0], exp_top_half);
                assert_eq!(z1[dlen - 1], exp_bot_full.min(exp_top_half));
            }

            let raw = encode_tmp(&doc).expect("encode custom iso tmp");
            let parsed = parse_tmp(&raw).expect("parse custom iso tmp");
            assert_eq!(parsed.variant, TmpVariant::Custom);
            assert_eq!(parsed.block_width, bw);
            assert_eq!(parsed.block_height, bh);
            assert_eq!(parsed.valid_tile_count(), 2);

            let (pal_name, tag) = suggest_tmp_palette("cliff02.tem", bw, bh);
            assert_eq!(pal_name, "isotem.pal");
            assert_eq!(tag, exp_tag);

            for mode in [
                TmpViewMode::Normal,
                TmpViewMode::Zdata,
                TmpViewMode::RealZdata,
                TmpViewMode::DepthAudit,
                TmpViewMode::Placeholders,
                TmpViewMode::Height,
                TmpViewMode::LandType,
                TmpViewMode::Radar,
            ] {
                let comp = render_tmp_composite(&parsed, None, mode, &TmpRenderOptions::default())
                    .expect("render custom iso composite");
                assert!(comp.width > 0 && comp.height > 0);
            }
            let pick = build_tmp_pick_buffer(&parsed, true, None, false).expect("pick buffer");
            assert!(pick.len() > 8);
            let thumbs = render_tmp_tile_thumbs(&parsed, None, None);
            assert!(thumbs.len() > 4);
        }

        // Invalid custom block dimensions must be rejected by encode_tmp.
        let bad_doc = TmpDocument {
            variant: TmpVariant::Custom,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 96,
            block_height: 40,
            tiles: vec![None],
        };
        assert!(encode_tmp(&bad_doc).is_err());
    }

    #[test]
    fn depth_audit_buffer_detects_repeats_seams_behind_gaps_and_preserves_zero() {
        // Verify TmpViewMode::DepthAudit serde wire representation.
        assert_eq!(
            serde_json::to_string(&TmpViewMode::DepthAudit).expect("serialize"),
            "\"depth_audit\""
        );
        let parsed_mode: TmpViewMode =
            serde_json::from_str("\"depth_audit\"").expect("deserialize");
        assert_eq!(parsed_mode, TmpViewMode::DepthAudit);

        let bw = 48usize;
        let bh = 24usize;
        let dlen = isometric_diamond_byte_len(bw as u32, bh as u32);

        // Build base diamond Z-Data with canonical 23..1 EXCEPT row 1 repeats row 0's value (23).
        let mut z_data = vec![0u8; dlen];
        for_each_diamond_row(bw, bh, |row, _x_off, row_w, data_off| {
            let z = if row == 1 {
                23u8
            } else {
                compute_iso_cell_z_row(row, bh, false)
            };
            for j in 0..row_w {
                z_data[data_off + j] = z;
            }
        });

        // Extra image covers (20..26, -1..5) (6x6):
        // Diamond row 0 is at y=0, x=22..26 (main_z = 23).
        // Diamond row 1 is at y=1, x=20..28 (main_z = 23, repeating row 0 at x=22..26).
        // Diamond row 2 is at y=2, x=18..30 (main_z = 21).
        //
        // Place specific opaque extra pixels:
        // - (ex=2, ey=1) -> screen (22, 0), diamond (22, 0): extra_z = 23 == main_z -> SEAM_EQUAL_Z + EXTRA_WINS
        // - (ex=3, ey=1) -> screen (23, 0), diamond (23, 0): extra_z = 25 > main_z(23) -> EXTRA_BEHIND_MAIN + !EXTRA_WINS
        // - (ex=4, ey=1) -> screen (24, 0), diamond (24, 0): extra_z = 0 < main_z(23) -> Z=0 preserved + EXTRA_WINS
        // - (ex=4, ey=0) -> screen (24, -1), outside diamond: extra_z = 0 -> Z=0 preserved outside diamond, same col 4 uniform (0,0)
        // - (ex=2, ey=2) -> screen (22, 1), diamond (22, 1): extra_z = 10 != 23 -> column 2 varies (EXTRA_COL_VARIES)
        // - (ex=1, ey=0) -> screen (21, -1), outside diamond: opaque extra_z = 15
        // - (ex=1, ey=1) -> screen (21, 0): extra_pixels = 0 (transparent!), NOT in main diamond (row 0 is 22..26),
        //   4-neighbors: up=(21,-1) has HAS_EXTRA_PX, right=(22,0) has HAS_MAIN, down=(21,1) has HAS_MAIN -> MASK_GAP!
        let ew = 6usize;
        let eh = 6usize;
        let mut ep = vec![0u8; ew * eh];
        let mut ez = vec![255u8; ew * eh];
        let set_extra = |ep: &mut [u8], ez: &mut [u8], ex: usize, ey: usize, px: u8, z: u8| {
            ep[ey * ew + ex] = px;
            ez[ey * ew + ex] = z;
        };
        set_extra(&mut ep, &mut ez, 2, 1, 7, 23); // seam equal Z at (22, 0)
        set_extra(&mut ep, &mut ez, 3, 1, 7, 25); // extra behind main at (23, 0)
        set_extra(&mut ep, &mut ez, 4, 1, 7, 0); // Z=0 over main at (24, 0)
        set_extra(&mut ep, &mut ez, 4, 0, 7, 0); // Z=0 outside main at (24, -1), col 4 uniform
        set_extra(&mut ep, &mut ez, 2, 2, 7, 10); // col 2 has 23 and 10 -> EXTRA_COL_VARIES
        set_extra(&mut ep, &mut ez, 1, 0, 7, 15); // neighbor above (21, 0) for MASK_GAP

        let tile0 = TmpTile {
            x: 0,
            y: 0,
            extra_x: 20,
            extra_y: -1,
            extra_width: ew as i32,
            extra_height: eh as i32,
            flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
            height: 2,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![5u8; dlen],
            z_data: Some(z_data),
            extra_pixels: Some(ep),
            extra_z_data: Some(ez),
        };

        // Add slot 1 with NO Z-Data to verify missing-Z detection.
        let tile1 = TmpTile {
            x: 48,
            y: 0,
            extra_x: 48,
            extra_y: 0,
            extra_width: 2,
            extra_height: 2,
            flags: TMP_FLAG_EXTRA,
            height: 0,
            land_type: 0,
            ramp_type: 0,
            radar_left: [0, 0, 0],
            radar_right: [0, 0, 0],
            padding: [0, 0, 0],
            pixels: vec![9u8; dlen],
            z_data: None,
            extra_pixels: Some(vec![3u8; 4]),
            extra_z_data: None,
        };

        let doc = TmpDocument {
            variant: TmpVariant::Ts,
            blocks_x: 2,
            blocks_y: 1,
            block_width: bw as u32,
            block_height: bh as u32,
            tiles: vec![Some(tile0), Some(tile1)],
        };

        // Use flat_cells=true so bounds.origin_x=0, bounds.origin_y=-1 (world y maps to screen y + 1).
        let opts = TmpRenderOptions {
            show_extra: true,
            flat_cells: true,
            ..TmpRenderOptions::default()
        };
        let bounds = doc.compute_bounds_with_flat(true).expect("bounds");
        assert_eq!(bounds.origin_x, 0);
        assert_eq!(bounds.origin_y, -1);

        let buf = build_tmp_depth_audit_buffer(&doc, &opts).expect("audit buffer");
        assert_eq!(buf.len(), 20 + (bounds.width * bounds.height * 16) as usize);
        assert_eq!(read_u32_le(&buf, 0), bounds.width);
        assert_eq!(read_u32_le(&buf, 4), bounds.height);
        assert_eq!(read_u32_le(&buf, 8), 48);
        assert_eq!(read_u32_le(&buf, 12), 24);
        assert_eq!(read_u32_le(&buf, 16), 0);

        let read_rec = |wx: i32, wy: i32| -> (u8, u8, u16, u8, u8, u8, u8, u16, u16, u16, i16) {
            let sx = (wx - bounds.origin_x) as usize;
            let sy = (wy - bounds.origin_y) as usize;
            let off = 20 + (sy * bounds.width as usize + sx) * 16;
            (
                buf[off],
                buf[off + 1],
                u16::from_le_bytes([buf[off + 2], buf[off + 3]]),
                buf[off + 4],
                buf[off + 5],
                buf[off + 6],
                buf[off + 7],
                u16::from_le_bytes([buf[off + 8], buf[off + 9]]),
                u16::from_le_bytes([buf[off + 10], buf[off + 11]]),
                u16::from_le_bytes([buf[off + 12], buf[off + 13]]),
                i16::from_le_bytes([buf[off + 14], buf[off + 15]]),
            )
        };

        let tile0_ly = 0 - bounds.origin_y; // 1
        let tile0_base_depth = TMP_REAL_DEPTH_ORIGIN - tile0_ly - bh as i32;

        // Seam equal Z at world (22, 0), col 2 varies.
        let (st, ef, slot, th, mz, ez_v, eff_z, fd, lx, ly, rx) = read_rec(22, 0);
        assert_eq!(
            st & (AUDIT_STATE_HAS_MAIN
                | AUDIT_STATE_HAS_MAIN_Z
                | AUDIT_STATE_HAS_EXTRA_PX
                | AUDIT_STATE_HAS_EXTRA_Z
                | AUDIT_STATE_SEAM_EQUAL_Z
                | AUDIT_STATE_EXTRA_BEHIND_MAIN
                | AUDIT_STATE_MAIN_ROW_REPEAT),
            AUDIT_STATE_HAS_MAIN
                | AUDIT_STATE_HAS_MAIN_Z
                | AUDIT_STATE_HAS_EXTRA_PX
                | AUDIT_STATE_HAS_EXTRA_Z
                | AUDIT_STATE_SEAM_EQUAL_Z
        );
        assert_eq!(ef, AUDIT_EXTRA_WINS | AUDIT_EXTRA_COL_VARIES);
        assert_eq!((slot, th, mz, ez_v, eff_z), (0, 2, 23, 23, 23));
        assert_eq!(fd, (tile0_base_depth + 23) as u16);
        assert_eq!((lx, ly, rx), (22, 0, 22));

        // Extra behind main at world (23, 0): extra_z=25 > main_z=23 -> Main wins, EXTRA_BEHIND_MAIN set.
        let (st, ef, slot, _th, mz, ez_v, eff_z, fd, lx, ly, rx) = read_rec(23, 0);
        assert_ne!(st & AUDIT_STATE_EXTRA_BEHIND_MAIN, 0);
        assert_eq!(st & AUDIT_STATE_SEAM_EQUAL_Z, 0);
        assert_eq!(ef & AUDIT_EXTRA_WINS, 0);
        assert_eq!((slot, mz, ez_v, eff_z), (0, 23, 25, 23));
        assert_eq!(fd, (tile0_base_depth + 23) as u16);
        assert_eq!((lx, ly, rx), (23, 0, 23));

        // Z=0 preserved on opaque extra over main at world (24, 0), and col 4 is uniform (not varying).
        let (st, ef, _slot, _th, mz, ez_v, eff_z, fd, _lx, _ly, rx) = read_rec(24, 0);
        assert_ne!(st & AUDIT_STATE_HAS_EXTRA_PX, 0);
        assert_ne!(st & AUDIT_STATE_HAS_EXTRA_Z, 0);
        assert_eq!(ef, AUDIT_EXTRA_WINS);
        assert_eq!((mz, ez_v, eff_z), (23, 0, 0));
        assert_eq!(fd, tile0_base_depth as u16);
        assert_eq!(rx, 24);

        // Z=0 preserved on opaque extra outside main diamond at world (24, -1).
        let (st, ef, slot, _th, mz, ez_v, eff_z, fd, lx, ly, rx) = read_rec(24, -1);
        assert_eq!(st, AUDIT_STATE_HAS_EXTRA_PX | AUDIT_STATE_HAS_EXTRA_Z);
        assert_eq!(ef, AUDIT_EXTRA_WINS);
        assert_eq!((slot, mz, ez_v, eff_z, fd), (0, 255, 0, 0, tile0_base_depth as u16));
        assert_eq!((lx, ly, rx), (0xFFFF, 0xFFFF, 24));

        // Repeated row detection at world (25, 1) (above is (25, 0) inside diamond with same Z=23)
        //    vs world (20, 1) (above (20, 0) is OUTSIDE diamond -> NOT repeated)
        //    vs world (25, 2) (above (25, 1) has Z=23 != 21 -> NOT repeated).
        let (st_rep, _, _, _, mz_rep, _, _, _, lx_rep, ly_rep, _) = read_rec(25, 1);
        assert_ne!(st_rep & AUDIT_STATE_MAIN_ROW_REPEAT, 0);
        assert_eq!((mz_rep, lx_rep, ly_rep), (23, 25, 1));
        let (st_edge, _, _, _, _, _, _, _, _, _, _) = read_rec(20, 1);
        assert_eq!(st_edge & AUDIT_STATE_MAIN_ROW_REPEAT, 0);
        let (st_step, _, _, _, mz_step, _, _, _, _, _, _) = read_rec(25, 2);
        assert_eq!(st_step & AUDIT_STATE_MAIN_ROW_REPEAT, 0);
        assert_eq!(mz_step, 21);

        // Diagonal mask gap at world (21, 0): transparent inside extra bbox, touches extra (21,-1) & main (22,0)/(21,1).
        let (st_gap, ef_gap, slot_gap, _, _, _, _, fd_gap, lx_gap, ly_gap, rx_gap) =
            read_rec(21, 0);
        assert_eq!(st_gap, AUDIT_STATE_MASK_GAP);
        assert_eq!(ef_gap, 0);
        assert_eq!((slot_gap, fd_gap, lx_gap, ly_gap, rx_gap), (0xFFFF, 0xFFFF, 0xFFFF, 0xFFFF, i16::MIN));

        // Missing-Z tile (slot 1): diamond pixel has HAS_MAIN without HAS_MAIN_Z; extra has HAS_EXTRA_PX without HAS_EXTRA_Z.
        let (st_noz_m, _, slot_noz_m, _, mz_noz, _, eff_noz, fd_noz, lx_noz, ly_noz, _) =
            read_rec(48 + 22, 0);
        assert_eq!(st_noz_m, AUDIT_STATE_HAS_MAIN);
        assert_eq!((slot_noz_m, mz_noz, eff_noz, fd_noz, lx_noz, ly_noz), (1, 255, 255, 0xFFFF, 22, 0));
        let (st_noz_e, ef_noz_e, slot_noz_e, _, _, ez_noz, eff_noz_e, fd_noz_e, _, _, rx_noz) =
            read_rec(48, 0);
        assert_eq!(st_noz_e, AUDIT_STATE_HAS_EXTRA_PX);
        assert_eq!(ef_noz_e, AUDIT_EXTRA_WINS);
        assert_eq!((slot_noz_e, ez_noz, eff_noz_e, fd_noz_e, rx_noz), (1, 255, 255, 0xFFFF, 0));

        // Composite render in DepthAudit mode preserves Z=0 on extra over bright base diamond and has no red alert for Z>31.
        let mut hd_doc = TmpDocument {
            variant: TmpVariant::Custom,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 96,
            block_height: 48,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 46,
                extra_y: 0,
                extra_width: 4,
                extra_height: 1,
                flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; isometric_diamond_byte_len(96, 48)],
                z_data: Some(vec![47u8; isometric_diamond_byte_len(96, 48)]),
                extra_pixels: Some(vec![5u8, 0, 5, 0]),
                extra_z_data: Some(vec![0u8, 0, 47, 0]),
            })],
        };
        let comp = render_tmp_composite(&hd_doc, None, TmpViewMode::DepthAudit, &TmpRenderOptions::default())
            .expect("render depth_audit");
        // (46, 0) has opaque extra Z=0 over main Z=47 -> extra wins -> [0, 0, 0, 255].
        assert_eq!(&comp.rgba[46 * 4..46 * 4 + 4], &[0, 0, 0, 255]);
        // (47, 0) has transparent extra over main Z=47 -> main Z=47 -> pure white [255, 255, 255, 255], NOT red!
        assert_eq!(&comp.rgba[47 * 4..47 * 4 + 4], &[255, 255, 255, 255]);
        // (48, 0) has opaque extra Z=47 -> pure white [255, 255, 255, 255], NOT red!
        assert_eq!(&comp.rgba[48 * 4..48 * 4 + 4], &[255, 255, 255, 255]);
        // Outside diamond corner (0, 0) -> opaque black background [0, 0, 0, 255].
        assert_eq!(&comp.rgba[0..4], &[0, 0, 0, 255]);

        // Classic TMP sets flags=1 and emits empty records.
        hd_doc.variant = TmpVariant::ClassicTd;
        let classic_buf = build_tmp_depth_audit_buffer(&hd_doc, &TmpRenderOptions::default())
            .expect("classic depth audit");
        assert_eq!(read_u32_le(&classic_buf, 16), 1);
        assert_eq!(classic_buf[20], 0);
        assert_eq!(u16::from_le_bytes([classic_buf[22], classic_buf[23]]), 0xFFFF);
        assert_eq!(i16::from_le_bytes([classic_buf[34], classic_buf[35]]), i16::MIN);
    }

    #[test]
    fn iso_cell_z_row_and_canonical_face_generalize_across_sizes() {
        // TS 48x24: rows 0..=22 -> full 23..=1, half min(12, 23 - row).
        assert_eq!(compute_iso_cell_z_row(0, 24, false), 23);
        assert_eq!(compute_iso_cell_z_row(11, 24, false), 12);
        assert_eq!(compute_iso_cell_z_row(22, 24, false), 1);
        assert_eq!(compute_iso_cell_z_row(0, 24, true), 12);
        assert_eq!(compute_iso_cell_z_row(11, 24, true), 12);
        assert_eq!(compute_iso_cell_z_row(12, 24, true), 11);
        assert_eq!(compute_iso_cell_z_row(22, 24, true), 1);

        // RA2 60x30: rows 0..=28 -> full 29..=1, half min(15, 29 - row).
        assert_eq!(compute_iso_cell_z_row(0, 30, false), 29);
        assert_eq!(compute_iso_cell_z_row(28, 30, false), 1);
        assert_eq!(compute_iso_cell_z_row(0, 30, true), 15);
        assert_eq!(compute_iso_cell_z_row(14, 30, true), 15);
        assert_eq!(compute_iso_cell_z_row(15, 30, true), 14);
        assert_eq!(compute_iso_cell_z_row(28, 30, true), 1);

        // 96x48: rows 0..=46 -> full 47..=1, half min(24, 47 - row).
        assert_eq!(compute_iso_cell_z_row(0, 48, false), 47);
        assert_eq!(compute_iso_cell_z_row(23, 48, false), 24);
        assert_eq!(compute_iso_cell_z_row(46, 48, false), 1);
        assert_eq!(compute_iso_cell_z_row(0, 48, true), 24);
        assert_eq!(compute_iso_cell_z_row(23, 48, true), 24);
        assert_eq!(compute_iso_cell_z_row(24, 48, true), 23);
        assert_eq!(compute_iso_cell_z_row(46, 48, true), 1);

        // GenerateExtraZFromImage canonical_face on 96x48: cols 0, 24, 48, 95 -> 24, 36, 47, 24.
        let dlen96 = isometric_diamond_byte_len(96, 48);
        let mut ep96 = vec![7u8; 96 * 2];
        ep96[96 + 5] = 0; // transparent pixel stays 255
        let mut doc96 = TmpDocument {
            variant: TmpVariant::Custom,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 96,
            block_height: 48,
            tiles: vec![Some(TmpTile {
                x: 10,
                y: 20,
                extra_x: 10,
                extra_y: 0,
                extra_width: 96,
                extra_height: 2,
                flags: TMP_FLAG_EXTRA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; dlen96],
                z_data: None,
                extra_pixels: Some(ep96),
                extra_z_data: None,
            })],
        };
        assert!(apply_tmp_structure_op(
            &mut doc96,
            &TmpStructureOp::GenerateExtraZFromImage {
                slots: vec![0],
                mode: "canonical_face".to_string(),
                min_z: None,
                max_z: None,
            },
            None
        )
        .expect("canonical_face 96x48"));
        let ezd96 = doc96.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        assert_eq!(ezd96[0], 24);
        assert_eq!(ezd96[24], 36);
        assert_eq!(ezd96[48], 47);
        assert_eq!(ezd96[95], 24);
        // Same values on row 1 for opaque columns; transparent pixel stays 255.
        assert_eq!(ezd96[96 + 48], 47);
        assert_eq!(ezd96[96 + 5], 255);

        // Custom default range in GenerateExtraZFromImage for 96x48 is (24, 47).
        assert!(apply_tmp_structure_op(
            &mut doc96,
            &TmpStructureOp::GenerateExtraZFromImage {
                slots: vec![0],
                mode: "vdown".to_string(),
                min_z: None,
                max_z: None,
            },
            None
        )
        .expect("vdown 96x48 default"));
        let ezd96_vd = doc96.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        assert_eq!(ezd96_vd[0], 24);
        assert_eq!(ezd96_vd[96], 47);

        // ApplyZDataPreset supports > 31 up to 254, and inverted cell_full inverts against bh - 1 (47).
        assert!(apply_tmp_structure_op(
            &mut doc96,
            &TmpStructureOp::ApplyZDataPreset {
                targets: vec![TmpSelectionPart {
                    slot: 0,
                    part: TmpPartKind::Base,
                }],
                preset: "cell_full".to_string(),
                min_z: 0,
                max_z: 47,
                invert: true,
            },
            None
        )
        .expect("inverted cell_full 96x48"));
        let z96_inv = doc96.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap();
        assert_eq!(z96_inv[0], 0);
        assert_eq!(z96_inv[dlen96 - 1], 46);

        assert!(apply_tmp_structure_op(
            &mut doc96,
            &TmpStructureOp::ApplyZDataPreset {
                targets: vec![TmpSelectionPart {
                    slot: 0,
                    part: TmpPartKind::Base,
                }],
                preset: "slope_s".to_string(),
                min_z: 40,
                max_z: 200,
                invert: false,
            },
            None
        )
        .expect("slope_s 40..200"));
        let z96_slope = doc96.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap();
        assert_eq!(z96_slope[0], 40);
        assert_eq!(z96_slope[dlen96 - 1], 200);

        // GenerateExtraZFromImage canonical_face on 48x24: cols 0, 12, 23, 24, 47 -> 12, 18, 23, 23, 12.
        let dlen48 = isometric_diamond_byte_len(48, 24);
        let mut doc48 = TmpDocument {
            variant: TmpVariant::Ts,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 48,
            block_height: 24,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: -12,
                extra_width: 48,
                extra_height: 1,
                flags: TMP_FLAG_EXTRA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; dlen48],
                z_data: None,
                extra_pixels: Some(vec![3u8; 48]),
                extra_z_data: None,
            })],
        };
        assert!(apply_tmp_structure_op(
            &mut doc48,
            &TmpStructureOp::GenerateExtraZFromImage {
                slots: vec![0],
                mode: "canonical_face".to_string(),
                min_z: None,
                max_z: None,
            },
            None
        )
        .expect("canonical_face 48x24"));
        let ezd48 = doc48.tiles[0].as_ref().unwrap().extra_z_data.as_ref().unwrap();
        assert_eq!(ezd48[0], 12);
        assert_eq!(ezd48[12], 18);
        assert_eq!(ezd48[23], 23);
        assert_eq!(ezd48[24], 23);
        assert_eq!(ezd48[47], 12);
    }

    #[test]
    fn zdata_raw_layer_export_and_import_roundtrip_and_depth_compositing() {
        let vals = [0u8, 1, 47, 128, 254, 255];
        let dlen = isometric_diamond_byte_len(48, 24);
        let mut base_z = vec![47u8; dlen];
        // Row 0 has 4 pixels (x=22..26), row 1 has 8 pixels (x=20..28).
        for (i, &v) in vals.iter().enumerate() {
            base_z[i] = v;
        }
        // Extra overlaps row 0 (22..26, y=0) plus protrudes above (y=-1):
        // (ex=0, ey=1) -> (22, 0) where base_z=0, extra_z=10 (extra behind main -> main 0 wins!)
        // (ex=1, ey=1) -> (23, 0) where base_z=1, extra_z=1 (equal -> extra 1 wins!)
        // (ex=2, ey=1) -> (24, 0) where base_z=47, extra_z=20 (closer -> extra 20 wins!)
        // (ex=3, ey=1) -> (25, 0) where base_z=128, extra_px=0 (transparent -> main 128 stays!)
        // (ex=0..4, ey=0) -> outside diamond, extra_z = [0, 47, 254, 255] with opaque px.
        let mut extra_px = vec![0u8; 8];
        let mut extra_z = vec![255u8; 8];
        extra_px[0] = 5;
        extra_z[0] = 0;
        extra_px[1] = 5;
        extra_z[1] = 47;
        extra_px[2] = 5;
        extra_z[2] = 254;
        extra_px[3] = 5;
        extra_z[3] = 255;
        extra_px[4] = 5;
        extra_z[4] = 10;
        extra_px[5] = 5;
        extra_z[5] = 1;
        extra_px[6] = 5;
        extra_z[6] = 20;
        extra_px[7] = 0; // transparent
        extra_z[7] = 5;

        let mut doc = TmpDocument {
            variant: TmpVariant::Ts,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 48,
            block_height: 24,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 22,
                extra_y: -1,
                extra_width: 4,
                extra_height: 2,
                flags: TMP_FLAG_EXTRA | TMP_FLAG_ZDATA,
                height: 0,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; dlen],
                z_data: Some(base_z.clone()),
                extra_pixels: Some(extra_px),
                extra_z_data: Some(extra_z.clone()),
            })],
        };

        // Export & import cell zdata_raw losslessly.
        let cell_raw = render_tmp_layer_rgba(&doc, None, "zdata_raw", "cell", Some(0), true)
            .expect("zdata_raw cell");
        assert_eq!(cell_raw.rgba[3], 0); // corner outside diamond is transparent
        let cell_raw_opaque = render_tmp_layer_rgba(&doc, None, "zdata_raw", "cell", Some(0), false)
            .expect("zdata_raw cell opaque bg");
        assert_eq!(&cell_raw_opaque.rgba[0..4], &[0, 0, 0, 255]);

        let mut copy_doc = doc.clone();
        copy_doc.tiles[0].as_mut().unwrap().z_data = Some(vec![77u8; dlen]);
        assert!(import_tmp_layer_rgba(
            &mut copy_doc,
            None,
            "zdata_raw",
            "cell",
            &[0],
            cell_raw.width,
            cell_raw.height,
            &cell_raw.rgba,
        )
        .expect("import zdata_raw cell"));
        assert_eq!(copy_doc.tiles[0].as_ref().unwrap().z_data.as_ref().unwrap(), &base_z);

        // Export extra zdata_raw preserves 0 and 255 on opaque pixels and keeps transparent pixel transparent.
        let extra_raw = render_tmp_layer_rgba(&doc, None, "zdata_raw", "extra", Some(0), true)
            .expect("zdata_raw extra");
        assert_eq!(&extra_raw.rgba[0..4], &[0, 0, 0, 255]);
        assert_eq!(&extra_raw.rgba[4..8], &[47, 47, 47, 255]);
        assert_eq!(&extra_raw.rgba[8..12], &[254, 254, 254, 255]);
        assert_eq!(&extra_raw.rgba[12..16], &[255, 255, 255, 255]);
        assert_eq!(extra_raw.rgba[7 * 4 + 3], 0);

        // Export merged/canvas zdata_raw applies engine depth test between base and opaque extra.
        let merged_raw = render_tmp_layer_rgba(&doc, None, "zdata_raw", "merged", Some(0), true)
            .expect("zdata_raw merged");
        let w = merged_raw.width as usize;
        // Row 0 of merged corresponds to world y = -1 (protruding extra).
        assert_eq!(&merged_raw.rgba[22 * 4..22 * 4 + 4], &[0, 0, 0, 255]);
        assert_eq!(&merged_raw.rgba[23 * 4..23 * 4 + 4], &[47, 47, 47, 255]);
        assert_eq!(&merged_raw.rgba[24 * 4..24 * 4 + 4], &[254, 254, 254, 255]);
        assert_eq!(&merged_raw.rgba[25 * 4..25 * 4 + 4], &[255, 255, 255, 255]);
        // Row 1 of merged corresponds to world y = 0 (diamond row 0 overlapped by extra row 1).
        let r1 = w;
        assert_eq!(&merged_raw.rgba[(r1 + 22) * 4..(r1 + 22) * 4 + 4], &[0, 0, 0, 255]); // base 0 beats extra 10
        assert_eq!(&merged_raw.rgba[(r1 + 23) * 4..(r1 + 23) * 4 + 4], &[1, 1, 1, 255]); // equal 1
        assert_eq!(&merged_raw.rgba[(r1 + 24) * 4..(r1 + 24) * 4 + 4], &[20, 20, 20, 255]); // extra 20 beats base 47
        assert_eq!(&merged_raw.rgba[(r1 + 25) * 4..(r1 + 25) * 4 + 4], &[128, 128, 128, 255]); // transparent extra -> base 128

        // Classic zdata layer remains 100% unchanged (47 still renders alert red, import scales to 0..31).
        let classic_z = render_tmp_layer_rgba(&doc, None, "zdata", "cell", Some(0), true)
            .expect("classic zdata cell");
        // Diamond pixel index 2 is at (24, 0) with z=47 -> alert red [255, 0, 0, 255].
        assert_eq!(&classic_z.rgba[24 * 4..24 * 4 + 4], &[255, 0, 0, 255]);
        let white_px = vec![255u8; 4 * 2 * 4];
        assert!(import_tmp_layer_rgba(&mut doc, None, "zdata", "extra", &[0], 4, 2, &white_px)
            .expect("classic zdata import"));
        assert!(doc.tiles[0]
            .as_ref()
            .unwrap()
            .extra_z_data
            .as_ref()
            .unwrap()
            .iter()
            .all(|&z| z == 31));
    }
}
