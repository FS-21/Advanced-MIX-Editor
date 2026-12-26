//! Pure-Rust Westwood Studios Animation (`.wsa`) decoder for Dune II, Tiberian Dawn, and Red Alert 1.
//!
//! Supported header variants (auto-detected via strict offset-table validation):
//! - **C&C TD / RA1 (14-byte header)**: `num_frames`, `x`, `y`, `width`, `height`, `delta`, `flags`
//! - **Dune II v1.07 (10-byte header)**: `num_frames`, `width`, `height`, `delta`, `flags`
//! - **Dune II v1.00 (8-byte header)**: `num_frames`, `width`, `height`, `delta` (no palette)
//!
//! Each animation frame is decoded via Westwood **Format80 (LCW)** into a **Format40 (XOR delta)**
//! command stream applied sequentially onto a persistent `width x height` 8-bit indexed canvas.

use crate::error::{AmeError, AmeResult};
use crate::media::cps::decompress_lcw;
use crate::media::pal::expand_6bit_to_8bit;
use crate::media::shp::{decompress_format40, ShpDocument, ShpFormat, ShpFrame, ShpFrameCompression};

const MAX_WSA_DIM: usize = 4096;
const MAX_WSA_FRAMES: usize = 65_535;
const MAX_SINGLE_FRAME_PIXELS: usize = MAX_WSA_DIM * MAX_WSA_DIM;
const MAX_TOTAL_WSA_PIXELS: usize = 512 * 1024 * 1024;
const WSA_PALETTE_BYTES: usize = 768;

/// Decoded Westwood `.wsa` animation together with its optional embedded 256-color RGB8 palette.
#[derive(Debug, Clone)]
pub struct ParsedWsa {
    pub doc: ShpDocument,
    pub embedded_palette: Option<Vec<[u8; 3]>>,
}

#[derive(Debug, Clone)]
struct WsaLayout {
    num_frames: usize,
    width: u16,
    height: u16,
    delta_buf_size: usize,
    table_end: usize,
    has_palette: bool,
    offset_add: usize,
    offsets: Vec<usize>,
}

#[inline]
fn read_u16_le(bytes: &[u8], off: usize) -> Option<u16> {
    let s = bytes.get(off..off.checked_add(2)?)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

#[inline]
fn read_u32_le(bytes: &[u8], off: usize) -> Option<u32> {
    let s = bytes.get(off..off.checked_add(4)?)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn validate_offset_table(
    bytes: &[u8],
    header_len: usize,
    num_frames: usize,
    width: u16,
    height: u16,
    delta_buf_size: usize,
    has_palette: bool,
) -> Option<WsaLayout> {
    if num_frames == 0 || num_frames > MAX_WSA_FRAMES {
        return None;
    }
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || w > MAX_WSA_DIM || h > MAX_WSA_DIM {
        return None;
    }
    if w.checked_mul(h).map_or(true, |p| p > MAX_SINGLE_FRAME_PIXELS) {
        return None;
    }

    let entry_count = num_frames.checked_add(2)?;
    let table_bytes = entry_count.checked_mul(4)?;
    let table_end = header_len.checked_add(table_bytes)?;
    let pal_bytes = if has_palette { WSA_PALETTE_BYTES } else { 0 };
    let data_start = table_end.checked_add(pal_bytes)?;
    if data_start > bytes.len() {
        return None;
    }

    let mut offsets = Vec::with_capacity(entry_count);
    for i in 0..entry_count {
        let off = read_u32_le(bytes, header_len + i * 4)? as usize;
        offsets.push(off);
    }

    let end_raw = if offsets[num_frames + 1] != 0 {
        offsets[num_frames + 1]
    } else {
        offsets[num_frames]
    };
    if end_raw == 0 {
        return None;
    }

    let first_nonzero = offsets.iter().take(num_frames + 1).copied().find(|&o| o != 0)?;

    // Classic Westwood WSA stores frame offsets *excluding* the 768-byte palette block when
    // HasPalette is set, so true file offsets equal `raw_offset + 768`. Some third-party encoders
    // store absolute post-palette offsets directly (`offset_add = 0`).
    let add_candidates: &[usize] = if has_palette {
        &[WSA_PALETTE_BYTES, 0]
    } else {
        &[0]
    };

    for &add in add_candidates {
        let Some(first_abs) = first_nonzero.checked_add(add) else {
            continue;
        };
        let Some(end_abs) = end_raw.checked_add(add) else {
            continue;
        };
        if first_abs != data_start {
            continue;
        }
        // Require the offset table's declared end to match file length (allowing at most small
        // trailing padding on some archival rips).
        if end_abs > bytes.len() || bytes.len() - end_abs > 16 {
            continue;
        }

        // Verify monotonicity across all non-zero frame offsets.
        let mut prev_abs = data_start;
        let mut monotonic = true;
        for &raw in &offsets[..=num_frames] {
            if raw == 0 {
                continue;
            }
            let Some(abs) = raw.checked_add(add) else {
                monotonic = false;
                break;
            };
            if abs < prev_abs || abs > end_abs {
                monotonic = false;
                break;
            }
            prev_abs = abs;
        }
        if !monotonic {
            continue;
        }

        return Some(WsaLayout {
            num_frames,
            width,
            height,
            delta_buf_size,
            table_end,
            has_palette,
            offset_add: add,
            offsets,
        });
    }

    None
}

fn detect_wsa_layout(bytes: &[u8]) -> Option<WsaLayout> {
    if bytes.len() < 16 {
        return None;
    }
    let num_frames = read_u16_le(bytes, 0)? as usize;

    // C&C TD / RA1 (14-byte header: frames, x, y, w, h, delta, flags)
    if bytes.len() >= 14 {
        let w = read_u16_le(bytes, 6)?;
        let h = read_u16_le(bytes, 8)?;
        let delta = read_u16_le(bytes, 10)? as usize;
        let flags = read_u16_le(bytes, 12)?;
        let flag_pal = (flags & 0x0001) != 0;
        if let Some(layout) = validate_offset_table(bytes, 14, num_frames, w, h, delta, flag_pal) {
            return Some(layout);
        }
        // Handle TD/RA1 variants where bytes 10..14 store a 32-bit delta without separate flags.
        if let Some(layout) = validate_offset_table(bytes, 14, num_frames, w, h, delta, !flag_pal) {
            return Some(layout);
        }
    }

    // Dune II v1.07 (10-byte header: frames, w, h, delta, flags)
    if bytes.len() >= 10 {
        let w = read_u16_le(bytes, 2)?;
        let h = read_u16_le(bytes, 4)?;
        let delta = read_u16_le(bytes, 6)? as usize;
        let flags = read_u16_le(bytes, 8)?;
        let flag_pal = (flags & 0x0001) != 0;
        if let Some(layout) = validate_offset_table(bytes, 10, num_frames, w, h, delta, flag_pal) {
            return Some(layout);
        }
        if let Some(layout) = validate_offset_table(bytes, 10, num_frames, w, h, delta, !flag_pal) {
            return Some(layout);
        }
    }

    // Dune II v1.00 (8-byte header: frames, w, h, delta — never has palette)
    let w = read_u16_le(bytes, 2)?;
    let h = read_u16_le(bytes, 4)?;
    let delta = read_u16_le(bytes, 6)? as usize;
    validate_offset_table(bytes, 8, num_frames, w, h, delta, false)
}

fn parse_embedded_wsa_palette(bytes: &[u8], table_end: usize) -> Option<Vec<[u8; 3]>> {
    let raw = bytes.get(table_end..table_end.checked_add(WSA_PALETTE_BYTES)?)?;
    let is_6bit = raw.iter().all(|&b| b <= 63);
    let mut colors = Vec::with_capacity(256);
    for i in 0..256 {
        let r = raw[i * 3];
        let g = raw[i * 3 + 1];
        let b = raw[i * 3 + 2];
        if is_6bit {
            colors.push([
                expand_6bit_to_8bit(r),
                expand_6bit_to_8bit(g),
                expand_6bit_to_8bit(b),
            ]);
        } else {
            colors.push([r, g, b]);
        }
    }
    Some(colors)
}

/// Parses a Westwood `.wsa` animation file into a read-only [`ShpDocument`] (`ShpFormat::Wsa`)
/// with an optional embedded 256-color RGB8 palette.
pub fn parse_wsa(bytes: &[u8]) -> AmeResult<ParsedWsa> {
    let layout = detect_wsa_layout(bytes).ok_or_else(|| {
        AmeError::DecodeError("Unrecognized or invalid Westwood WSA animation header".to_string())
    })?;

    let embedded_palette = if layout.has_palette {
        parse_embedded_wsa_palette(bytes, layout.table_end)
    } else {
        None
    };

    let frame_pixels = (layout.width as usize) * (layout.height as usize);
    let lcw_cap = frame_pixels
        .saturating_mul(2)
        .max(layout.delta_buf_size.saturating_add(512))
        .clamp(4096, 8 * 1024 * 1024);

    let mut canvas = vec![0u8; frame_pixels];
    let mut frames = Vec::with_capacity(layout.num_frames);
    let mut total_stored = 0usize;

    for i in 0..layout.num_frames {
        let start_raw = layout.offsets[i];
        let end_raw = layout.offsets[i + 1];

        if start_raw != 0 && end_raw > start_raw {
            let start = start_raw.checked_add(layout.offset_add).ok_or_else(|| {
                AmeError::DecodeError(format!("WSA frame {i} offset overflow"))
            })?;
            let end = end_raw.checked_add(layout.offset_add).ok_or_else(|| {
                AmeError::DecodeError(format!("WSA frame {i} end offset overflow"))
            })?;
            let slice = bytes.get(start..end).ok_or_else(|| {
                AmeError::DecodeError(format!(
                    "WSA frame {i} range {start}..{end} out of bounds ({} bytes)",
                    bytes.len()
                ))
            })?;
            if !slice.is_empty() {
                let delta_stream = decompress_lcw(slice, lcw_cap).map_err(|e| {
                    AmeError::DecodeError(format!("WSA frame {i} LCW decode failed: {e}"))
                })?;
                if !delta_stream.is_empty() {
                    decompress_format40(&delta_stream, &mut canvas).map_err(|e| {
                        AmeError::DecodeError(format!(
                            "WSA frame {i} Format40 XOR delta failed: {e}"
                        ))
                    })?;
                }
            }
        }

        let frame = ShpFrame::from_canvas(
            layout.width,
            layout.height,
            &canvas,
            ShpFrameCompression::XorPrev,
            [0, 0, 0],
            0,
            if i > 0 { Some(i - 1) } else { None },
        );
        total_stored = total_stored.saturating_add(frame.storage_bytes());
        if total_stored > MAX_TOTAL_WSA_PIXELS {
            return Err(AmeError::MixLimitExceeded(
                "WSA animation exceeds maximum decoded pixel memory budget".to_string(),
            ));
        }
        frames.push(frame);
    }

    Ok(ParsedWsa {
        doc: ShpDocument {
            format: ShpFormat::Wsa,
            width: layout.width,
            height: layout.height,
            frames,
        },
        embedded_palette,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::shp::compress_format40;
    use crate::media::video::lcw::compress_lcw;

    fn build_test_wsa(
        header_variant: &str,
        width: u16,
        height: u16,
        raw_frames: &[Vec<u8>],
        palette_6bit: Option<&[[u8; 3]; 256]>,
        include_loop_frame: bool,
        skip_first_frame_offset: bool,
    ) -> Vec<u8> {
        let n = raw_frames.len();
        let frame_pixels = (width as usize) * (height as usize);
        let mut prev = vec![0u8; frame_pixels];
        let mut blobs: Vec<Vec<u8>> = Vec::new();
        let mut max_delta = 0usize;

        for (idx, f) in raw_frames.iter().enumerate() {
            if idx == 0 && skip_first_frame_offset {
                blobs.push(Vec::new());
                prev = vec![0u8; frame_pixels];
                continue;
            }
            let f40 = compress_format40(&prev, f);
            max_delta = max_delta.max(f40.len());
            let lcw = compress_lcw(&f40, false);
            blobs.push(lcw);
            prev = f.clone();
        }
        if include_loop_frame && !raw_frames.is_empty() {
            let f40 = compress_format40(&prev, &raw_frames[0]);
            max_delta = max_delta.max(f40.len());
            blobs.push(compress_lcw(&f40, false));
        }

        let header_len = match header_variant {
            "cnc" => 14,
            "dune107" => 10,
            "dune100" => 8,
            _ => unreachable!(),
        };
        let table_end = header_len + (n + 2) * 4;
        let has_pal = palette_6bit.is_some();
        let delta_field = max_delta.saturating_sub(37).min(u16::MAX as usize) as u16;
        let flags: u16 = if has_pal { 1 } else { 0 };

        let mut out = Vec::new();
        out.extend_from_slice(&(n as u16).to_le_bytes());
        if header_variant == "cnc" {
            out.extend_from_slice(&0i16.to_le_bytes());
            out.extend_from_slice(&0i16.to_le_bytes());
        }
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&delta_field.to_le_bytes());
        if header_variant != "dune100" {
            out.extend_from_slice(&flags.to_le_bytes());
        }

        // Write Westwood pre-palette offsets (`table_end` base, +768 applied on decode).
        let mut cur = table_end;
        for (idx, blob) in blobs.iter().enumerate() {
            if idx == 0 && skip_first_frame_offset {
                out.extend_from_slice(&0u32.to_le_bytes());
            } else {
                out.extend_from_slice(&(cur as u32).to_le_bytes());
                cur += blob.len();
            }
        }
        if include_loop_frame {
            out.extend_from_slice(&(cur as u32).to_le_bytes());
        } else {
            out.extend_from_slice(&(cur as u32).to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
        }

        if let Some(pal) = palette_6bit {
            for rgb in pal {
                out.push(rgb[0]);
                out.push(rgb[1]);
                out.push(rgb[2]);
            }
        }
        for blob in &blobs {
            out.extend_from_slice(blob);
        }
        out
    }

    #[test]
    fn test_parse_wsa_cnc_with_embedded_palette_and_loop() {
        let mut pal = [[0u8; 3]; 256];
        pal[1] = [63, 0, 0];
        pal[2] = [0, 63, 32];

        let mut f0 = vec![0u8; 16 * 12];
        f0[0] = 1;
        f0[20] = 2;
        let mut f1 = f0.clone();
        f1[20] = 1;
        f1[45] = 2;

        let bytes = build_test_wsa("cnc", 16, 12, &[f0.clone(), f1.clone()], Some(&pal), true, false);
        let parsed = parse_wsa(&bytes).expect("valid C&C WSA");
        assert_eq!(parsed.doc.format, ShpFormat::Wsa);
        assert_eq!(parsed.doc.width, 16);
        assert_eq!(parsed.doc.height, 12);
        assert_eq!(parsed.doc.frames.len(), 2);
        assert_eq!(parsed.doc.frames[0].expand_canvas(16, 12), f0);
        assert_eq!(parsed.doc.frames[1].expand_canvas(16, 12), f1);

        let epal = parsed.embedded_palette.expect("embedded palette");
        assert_eq!(epal.len(), 256);
        assert_eq!(epal[1], [255, 0, 0]);
        assert_eq!(epal[2][1], 255);
    }

    #[test]
    fn test_parse_wsa_dune2_v107_and_v100_without_palette() {
        let f0 = vec![3u8; 8 * 8];
        let mut f1 = f0.clone();
        f1[7] = 9;

        let b107 = build_test_wsa("dune107", 8, 8, &[f0.clone(), f1.clone()], None, false, false);
        let p107 = parse_wsa(&b107).expect("valid Dune II v1.07 WSA");
        assert!(p107.embedded_palette.is_none());
        assert_eq!(p107.doc.frames[0].expand_canvas(8, 8), f0);
        assert_eq!(p107.doc.frames[1].expand_canvas(8, 8), f1);

        let b100 = build_test_wsa("dune100", 8, 8, &[f0.clone(), f1.clone()], None, false, false);
        let p100 = parse_wsa(&b100).expect("valid Dune II v1.00 WSA");
        assert!(p100.embedded_palette.is_none());
        assert_eq!(p100.doc.frames[1].expand_canvas(8, 8), f1);
    }

    #[test]
    fn test_parse_wsa_chained_missing_initial_frame() {
        let f0 = vec![0u8; 8 * 8];
        let mut f1 = vec![0u8; 8 * 8];
        f1[10] = 5;
        let bytes = build_test_wsa("dune107", 8, 8, &[f0.clone(), f1.clone()], None, false, true);
        let parsed = parse_wsa(&bytes).expect("valid chained WSA");
        assert_eq!(parsed.doc.frames.len(), 2);
        assert_eq!(parsed.doc.frames[0].expand_canvas(8, 8), f0);
        assert_eq!(parsed.doc.frames[1].expand_canvas(8, 8), f1);
    }
}
