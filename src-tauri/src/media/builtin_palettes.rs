//! Embedded original vanilla game palettes bundled as lowest-priority fallbacks
//! when no contextual, archive, folder, or game profile palette is present.

use std::sync::OnceLock;

use crate::media::pal::{parse_palette, preview_strip_from_palette};
use crate::media::{MediaTarget, PaletteSource};

/// Total number of bundled original vanilla `.pal` files.
pub const BUILTIN_PALETTE_COUNT: usize = 48;

/// Descriptor for a single embedded 768-byte vanilla palette asset.
#[derive(Debug, Clone, Copy)]
pub struct BuiltinPaletteAsset {
    pub id: &'static str,
    pub file_name: &'static str,
    #[allow(dead_code)]
    pub game_code: &'static str,
    pub game_tag: &'static str,
    pub game_name: &'static str,
    pub bytes: &'static [u8; 768],
}

macro_rules! pal_asset {
    ($code:literal, $tag:literal, $game_name:literal, $file:literal) => {
        BuiltinPaletteAsset {
            id: concat!($code, "/", $file),
            file_name: $file,
            game_code: $code,
            game_tag: $tag,
            game_name: $game_name,
            bytes: include_bytes!(concat!("../../assets/palettes/", $code, "/", $file)),
        }
    };
}

/// Canonical ordered registry of embedded original vanilla palettes (`TD`, `RA1`, `TS`, `RA2`, `YR`).
pub const BUILTIN_PALETTES: [BuiltinPaletteAsset; BUILTIN_PALETTE_COUNT] = [
    // Tiberian Dawn
    pal_asset!("td", "TD", "Tiberian Dawn", "temperat.pal"),
    // Red Alert
    pal_asset!("ra1", "RA1", "Red Alert", "egopal.pal"),
    pal_asset!("ra1", "RA1", "Red Alert", "interior.pal"),
    pal_asset!("ra1", "RA1", "Red Alert", "snow.pal"),
    pal_asset!("ra1", "RA1", "Red Alert", "temperat.pal"),
    // Tiberian Sun
    pal_asset!("ts", "TS", "Tiberian Sun", "anim.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "cameo.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "dropship.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "isosno.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "isotem.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "mousepal.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "palette.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "snow.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "temperat.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "unitsno.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "unittem.pal"),
    pal_asset!("ts", "TS", "Tiberian Sun", "waypoint.pal"),
    // Red Alert 2
    pal_asset!("ra2", "RA2", "Red Alert 2", "alpha_image.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "anim.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "cameo.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "citysno.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "citytem.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "cityurb.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "isosno.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "isotem.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "isourb.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "mousepal.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "palette.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "snow.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "temperat.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "unitsno.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "unittem.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "uniturb.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "urban.pal"),
    pal_asset!("ra2", "RA2", "Red Alert 2", "waypoint.pal"),
    // Yuri's Revenge
    pal_asset!("yr", "YR", "Yuri's Revenge", "desert.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "isodes.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "isolun.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "isoubn.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "libdes.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "liblun.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "libubn.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "lunar.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "observer.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "unitdes.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "unitlun.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "unitubn.pal"),
    pal_asset!("yr", "YR", "Yuri's Revenge", "urbann.pal"),
];

static BUILTIN_SOURCES_CACHE: OnceLock<Vec<PaletteSource>> = OnceLock::new();

/// Resolves an embedded palette asset by its `"{code}/{filename}"` identifier (case-insensitive).
pub fn lookup_builtin_palette(id: &str) -> Option<&'static BuiltinPaletteAsset> {
    let normalized = id.trim().replace('\\', "/");
    BUILTIN_PALETTES
        .iter()
        .find(|asset| asset.id.eq_ignore_ascii_case(&normalized))
}

/// Returns the short filename shown for a built-in palette target.
pub fn builtin_palette_display_name(id: &str) -> String {
    if let Some(asset) = lookup_builtin_palette(id) {
        return asset.file_name.to_string();
    }
    id.trim()
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(id)
        .to_string()
}

/// Returns the descriptive tooltip string shown for a built-in palette target.
pub fn builtin_palette_tooltip(id: &str) -> String {
    if let Some(asset) = lookup_builtin_palette(id) {
        return format!("Original · {} · {}", asset.game_name, asset.file_name);
    }
    format!("Original · {}", id.trim())
}

/// Returns cached [`PaletteSource`] records for all 48 embedded vanilla palettes,
/// grouped in canonical order (`TD`, `RA1`, `TS`, `RA2`, `YR`).
pub fn builtin_palette_sources() -> &'static [PaletteSource] {
    BUILTIN_SOURCES_CACHE
        .get_or_init(|| {
            let mut out = Vec::with_capacity(BUILTIN_PALETTE_COUNT);
            for asset in &BUILTIN_PALETTES {
                let preview_strip = match parse_palette(asset.bytes) {
                    Ok(info) => preview_strip_from_palette(&info.colors_rgb8),
                    Err(_) => vec![[0, 0, 0]; 32],
                };
                out.push(PaletteSource {
                    id: format!("builtin:{}", asset.id),
                    name: asset.file_name.to_string(),
                    origin_kind: "builtin".to_string(),
                    origin_label: format!("Original · {}", asset.game_name),
                    full_path_tooltip: format!(
                        "Original · {} · {}",
                        asset.game_name, asset.file_name
                    ),
                    target: MediaTarget::BuiltinPalette {
                        id: asset.id.to_string(),
                    },
                    preview_strip,
                    game_tag: Some(asset.game_tag.to_string()),
                });
            }
            out
        })
        .as_slice()
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::media::read_target_bytes;

    #[test]
    fn all_builtin_palettes_are_unique_valid_and_grouped() {
        let sources = builtin_palette_sources();
        assert_eq!(sources.len(), 48);

        let mut seen = HashSet::new();
        let mut counts = [0usize; 5];
        for (asset, src) in BUILTIN_PALETTES.iter().zip(sources.iter()) {
            assert_eq!(asset.bytes.len(), 768);
            assert!(seen.insert(asset.id), "duplicate builtin id {}", asset.id);
            assert_eq!(asset.id, asset.id.to_ascii_lowercase());
            let parsed = parse_palette(asset.bytes).expect("parse builtin palette");
            assert_eq!(parsed.colors_rgb8.len(), 256);
            assert_eq!(src.id, format!("builtin:{}", asset.id));
            assert_eq!(src.name, asset.file_name);
            assert_eq!(src.origin_kind, "builtin");
            assert_eq!(src.origin_label, format!("Original · {}", asset.game_name));
            assert_eq!(src.game_tag.as_deref(), Some(asset.game_tag));
            assert_eq!(src.preview_strip.len(), 32);

            match asset.game_tag {
                "TD" => counts[0] += 1,
                "RA1" => counts[1] += 1,
                "TS" => counts[2] += 1,
                "RA2" => counts[3] += 1,
                "YR" => counts[4] += 1,
                other => panic!("unexpected game_tag {other}"),
            }
        }
        assert_eq!(counts, [1, 4, 12, 18, 13]);
    }

    #[test]
    fn lookup_and_read_target_bytes_respect_limit_and_serde() {
        let hit = lookup_builtin_palette("TS\\ISOTEM.PAL").expect("case-insensitive lookup");
        assert_eq!(hit.id, "ts/isotem.pal");
        assert!(lookup_builtin_palette("ts/missing.pal").is_none());

        let target = MediaTarget::BuiltinPalette {
            id: "ts/isotem.pal".to_string(),
        };
        let json = serde_json::to_string(&target).expect("serialize target");
        assert_eq!(json, r#"{"kind":"builtinPalette","id":"ts/isotem.pal"}"#);
        let back: MediaTarget = serde_json::from_str(&json).expect("deserialize target");
        assert_eq!(back, target);
        assert_eq!(target.display_name(), "isotem.pal");
        assert_eq!(target.full_tooltip(), "Original · Tiberian Sun · isotem.pal");

        let bytes = read_target_bytes(&target, 1024).expect("read builtin bytes");
        assert_eq!(bytes.len(), 768);
        assert!(read_target_bytes(&target, 100).is_err());
    }
}
