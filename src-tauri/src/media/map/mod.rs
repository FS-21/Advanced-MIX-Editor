//! Pure-Rust isometric Command & Conquer map engine (`TS`/`FS`/`RA2`/`YR`):
//! LZO1X-1 / Format5 / Format80 / tolerant Base64 codecs, lossless `[PreviewPack]` injection,
//! theater INI tileset catalog, HD isometric terrain renderer,
//! software VXL rasterizer, and Z-buffered map object compositor.

pub mod lzo;
pub mod objects;
pub mod parser;
pub mod terrain;
pub mod vxl_soft;

pub use parser::{
    inject_preview_pack, parse_map, MapDocument, MapLighting, MapRect, MapSpawnPoint,
};
pub use terrain::{
    encode_rgba_jpeg, encode_rgba_png, normalize_map_render_mode, pack_map_preview_binary,
    probe_map_vfs, render_map_preview, render_map_preview_with_progress, resize_rgba_bilinear,
    resize_rgba_bilinear_cancellable, resolve_effective_engine, rgba_to_rgb24, MapAssetSource,
    MapRenderRequest, MapVfsProbeResult,
};
