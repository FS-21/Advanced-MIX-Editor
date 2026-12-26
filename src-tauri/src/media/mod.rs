pub mod audio;
pub mod builtin_palettes;
pub mod cps;
pub mod csf;
pub mod dds;
pub mod fnt;
pub mod gif_enc;
pub mod hva;
pub mod images;
pub mod map;
pub mod pal;
pub mod pcx;
pub mod quantize;
pub mod shp;
pub mod shp_resize;
pub mod tmp;
pub mod video;
pub mod vpl;
pub mod vxl;
pub mod vxl_normals;
pub mod wsa;

use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::mix::reader::{extract_mix_entry_to_writer, read_mix_entry_slice_info};
use crate::mix::{Location, NestedMixStep, TransferResult};

/// Default maximum media file size loaded into memory (64 MiB).
pub const DEFAULT_MAX_MEDIA_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MediaTarget {
    Disk {
        path: String,
    },
    MixEntry {
        #[serde(rename = "rootPath")]
        root_path: String,
        #[serde(rename = "nestedChain", default)]
        nested_chain: Vec<NestedMixStep>,
        #[serde(rename = "entryId")]
        entry_id: u32,
        #[serde(rename = "entryName")]
        entry_name: String,
    },
    BagEntry {
        parent: Box<Location>,
        #[serde(rename = "bagName")]
        bag_name: String,
        #[serde(rename = "idxName")]
        idx_name: String,
        #[serde(rename = "entryName")]
        entry_name: String,
    },
    BuiltinPalette {
        id: String,
    },
}

fn format_location_tooltip(loc: &Location) -> String {
    match loc {
        Location::Dir { path } => path.clone(),
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            if nested_chain.is_empty() {
                root_path.clone()
            } else {
                let mut parts = Vec::with_capacity(nested_chain.len() + 1);
                parts.push(root_path.clone());
                for step in nested_chain {
                    parts.push(step.name.clone());
                }
                parts.join(" > ")
            }
        }
        Location::Bag {
            parent, bag_name, ..
        } => format!("{} > {}", format_location_tooltip(parent), bag_name),
    }
}

impl MediaTarget {
    /// Returns the leaf file name for display or format detection.
    pub fn display_name(&self) -> String {
        match self {
            MediaTarget::Disk { path } => Path::new(path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone()),
            MediaTarget::MixEntry { entry_name, .. } => entry_name.clone(),
            MediaTarget::BagEntry { entry_name, .. } => entry_name.clone(),
            MediaTarget::BuiltinPalette { id } => {
                builtin_palettes::builtin_palette_display_name(id)
            }
        }
    }

    /// Returns a human-readable full path tooltip string for UI presentation.
    pub fn full_tooltip(&self) -> String {
        match self {
            MediaTarget::Disk { path } => path.clone(),
            MediaTarget::MixEntry {
                root_path,
                nested_chain,
                entry_name,
                ..
            } => {
                let mut parts = Vec::with_capacity(nested_chain.len() + 2);
                parts.push(root_path.clone());
                for step in nested_chain {
                    parts.push(step.name.clone());
                }
                parts.push(entry_name.clone());
                parts.join(" > ")
            }
            MediaTarget::BagEntry {
                parent,
                bag_name,
                entry_name,
                ..
            } => format!(
                "{} > {} > {}",
                format_location_tooltip(parent),
                bag_name,
                entry_name
            ),
            MediaTarget::BuiltinPalette { id } => builtin_palettes::builtin_palette_tooltip(id),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PaletteFormat {
    Westwood6Bit,
    Westwood8Bit,
    JascPal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PaletteApplyMode {
    IndexSwap,
    Exact3dNeighborhood,
    PerceptualRedmean,
    RedmeanDither,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputImageFormat {
    Png,
    Pcx,
    Bmp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub is_indexed: bool,
    pub has_alpha: bool,
    pub has_embedded_palette: bool,
    pub unique_colors: Option<usize>,
    pub bpp: u8,
    pub is_svg: bool,
    pub svg_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaletteInfo {
    pub format: String,
    pub is_six_bit: bool,
    pub entry_count: usize,
    pub colors_rgb8: Vec<[u8; 3]>,
    pub colors_rgb6: Vec<[u8; 3]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaletteSource {
    pub id: String,
    pub name: String,
    pub origin_kind: String,
    pub origin_label: String,
    pub full_path_tooltip: String,
    pub target: MediaTarget,
    pub preview_strip: Vec<[u8; 3]>,
    pub game_tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoritePaletteEntry {
    pub id: String,
    pub alias: String,
    pub target: MediaTarget,
    pub profile_id: Option<String>,
    pub game_tag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSaveDest {
    pub location: Location,
    pub file_name: String,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSaveResult {
    pub saved_name: String,
    pub saved_path: String,
    pub transfer_result: Option<TransferResult>,
}

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub info: ImageInfo,
    pub rgba: Vec<u8>,
    pub indexed: Option<Vec<u8>>,
    pub palette: Option<[[u8; 3]; 256]>,
}

/// Read raw bytes from a disk file or MIX/nested MIX entry, enforcing `max_bytes`.
/// Passing `0` for `max_bytes` uses `DEFAULT_MAX_MEDIA_BYTES` (64 MiB).
pub fn read_target_bytes(target: &MediaTarget, max_bytes: u64) -> AmeResult<Vec<u8>> {
    let limit = if max_bytes == 0 {
        DEFAULT_MAX_MEDIA_BYTES
    } else {
        max_bytes
    };

    match target {
        MediaTarget::Disk { path } => {
            let file_path = Path::new(path);
            let meta = std::fs::metadata(file_path).map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    AmeError::NotFound(format!("File not found: {path}"))
                } else {
                    AmeError::Io(e.to_string())
                }
            })?;
            if !meta.is_file() {
                return Err(AmeError::InvalidPath(format!(
                    "Target is not a regular file: {path}"
                )));
            }
            let size = meta.len();
            if size > limit {
                return Err(AmeError::DecodeError(format!(
                    "Media file size ({size} bytes) exceeds limit ({limit} bytes)"
                )));
            }
            let file = File::open(file_path)?;
            let mut buf = Vec::with_capacity(size as usize);
            let mut limited = file.take(limit.saturating_add(1));
            limited.read_to_end(&mut buf)?;
            if buf.len() as u64 > limit {
                return Err(AmeError::DecodeError(format!(
                    "Media file exceeded size limit ({limit} bytes) while reading"
                )));
            }
            Ok(buf)
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let root = Path::new(root_path);
            let (_abs_offset, size) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            if size > limit {
                return Err(AmeError::DecodeError(format!(
                    "MIX entry size ({size} bytes) exceeds limit ({limit} bytes)"
                )));
            }
            let mut buf = Vec::with_capacity(size as usize);
            extract_mix_entry_to_writer(root, nested_chain, *entry_id, &mut buf)?;
            if buf.len() as u64 > limit {
                return Err(AmeError::DecodeError(format!(
                    "MIX entry exceeded size limit ({limit} bytes)"
                )));
            }
            Ok(buf)
        }
        MediaTarget::BagEntry {
            parent,
            bag_name,
            idx_name,
            entry_name,
        } => {
            let (wav_bytes, _) =
                crate::mix::bag::read_bag_entry_wav_bytes(parent, bag_name, idx_name, entry_name)?;
            if wav_bytes.len() as u64 > limit {
                return Err(AmeError::DecodeError(format!(
                    "BAG entry WAV size ({} bytes) exceeds limit ({limit} bytes)",
                    wav_bytes.len()
                )));
            }
            Ok(wav_bytes)
        }
        MediaTarget::BuiltinPalette { id } => {
            let asset = builtin_palettes::lookup_builtin_palette(id).ok_or_else(|| {
                AmeError::NotFound(format!("Built-in palette not found: {id}"))
            })?;
            let size = asset.bytes.len() as u64;
            if size > limit {
                return Err(AmeError::DecodeError(format!(
                    "Built-in palette size ({size} bytes) exceeds limit ({limit} bytes)"
                )));
            }
            Ok(asset.bytes.to_vec())
        }
    }
}
