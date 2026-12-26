//! Pure-Rust Command & Conquer / Dune II SHP sprite format codecs.
//!
//! Supported container formats:
//! - **TS / RA2 / YR (`ShpFormat::Ts`)**: Read & Write (raw + scanline RLE-Zero, tight bounding
//!   boxes, radar color, 8-byte data alignment).
//! - **TD / RA1 (`ShpFormat::Td`)**: Read & Write (LCW / Format80 keyframes, Format40 XOR deltas
//!   against previous frame `0x20` and reference frame `0x40`, cycle-guarded resolution, raw `0x00`).
//! - **Dune II (`ShpFormat::Dune2`)**: Read-Only (v1.07 `u32` and v1.00 `u16` offset tables,
//!   fixed 16-byte / variable-length remap lookup tables, LCW + flat RLE-Zero).

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::cps::decompress_lcw;
use crate::media::video::lcw::compress_lcw;

/// Maximum accepted width or height for any decoded SHP canvas or frame.
const MAX_SHP_DIM: usize = 4096;
/// Maximum accepted frame count for any decoded SHP file (`u16::MAX`).
const MAX_SHP_FRAMES: usize = 65_535;
/// Maximum pixels allowed for a single logical frame canvas (`4096 x 4096`).
const MAX_SINGLE_FRAME_PIXELS: usize = MAX_SHP_DIM * MAX_SHP_DIM;
/// Maximum aggregate **stored** compact sub-rectangle pixels across all frames (512 MiB cap).
const MAX_TOTAL_SHP_PIXELS: usize = 512 * 1024 * 1024;
/// Maximum consecutive XOR delta frames emitted by `encode_shp_td` before inserting an LCW keyframe.
const MAX_TD_XOR_CHAIN: usize = 16;
/// Maximum 24-bit file offset representable in TD/RA1 SHP offset tables.
const MAX_TD_FILE_OFFSET: usize = 0x00FF_FFFF;

/// Canonical 16-step fallback brightness curve for house-color remap band (`16..=31`).
const DEFAULT_REMAP_CURVE: [f64; 16] = [
    1.000, 0.937, 0.875, 0.812, 0.749, 0.686, 0.624, 0.561,
    0.498, 0.435, 0.373, 0.310, 0.247, 0.184, 0.125, 0.071,
];

/// Supported SHP sprite container dialect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShpFormat {
    /// Tiberian Sun / Red Alert 2 / Yuri's Revenge (Read / Write).
    Ts,
    /// Tiberian Dawn / Red Alert 1 (Read / Write).
    Td,
    /// Dune II v1.00 / v1.07 (Read-Only).
    Dune2,
    /// Westwood Studios Animation `.wsa` (Dune II / TD / RA1, Read-Only).
    Wsa,
}

/// Per-frame compression encoding recorded in an SHP file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShpFrameCompression {
    Empty,
    Raw,
    RleZero,
    Lcw,
    XorPrev,
    XorRef,
    Dune2LcwRle,
    Dune2Rle,
}

/// Shadow preview / export compositing mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShpShadowMode {
    Normal,
    ShadowOnly,
    Composite,
}

/// Single decoded SHP frame storing its compact clipped sub-rectangle `(cx, cy, cw, ch)`.
///
/// Invariants:
/// - `0 <= cx`, `0 <= cy`, `cx + cw <= doc.width`, `cy + ch <= doc.height`
/// - `indices.len() == cw as usize * ch as usize` (`0` = transparent)
/// - Empty frames store `cw == 0`, `ch == 0`, and `indices = Vec::new()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShpFrame {
    pub cx: u16,
    pub cy: u16,
    pub cw: u16,
    pub ch: u16,
    pub compression: ShpFrameCompression,
    pub radar_color: [u8; 3],
    pub flags: u32,
    pub ref_frame: Option<usize>,
    /// Row-major palette indices for the clipped sub-rectangle `(cw x ch)` at `(cx, cy)`.
    pub indices: Vec<u8>,
}

impl ShpFrame {
    /// Creates an empty transparent frame occupying zero pixel bytes.
    pub fn empty(radar_color: [u8; 3]) -> Self {
        Self {
            cx: 0,
            cy: 0,
            cw: 0,
            ch: 0,
            compression: ShpFrameCompression::Empty,
            radar_color,
            flags: 0,
            ref_frame: None,
            indices: Vec::new(),
        }
    }

    /// Returns the number of pixel bytes stored in this frame's compact index buffer.
    #[inline]
    pub fn storage_bytes(&self) -> usize {
        self.indices.len()
    }

    /// Allocates a zero-initialized `canvas_w x canvas_h` buffer and blits `self.indices` at
    /// `(cx, cy)` with strict bounds clipping.
    pub fn expand_canvas(&self, canvas_w: u16, canvas_h: u16) -> Vec<u8> {
        let dw = canvas_w as usize;
        let dh = canvas_h as usize;
        let Some(total) = dw.checked_mul(dh) else {
            return Vec::new();
        };
        let mut out = vec![0u8; total];
        let sw = self.cw as usize;
        let sh = self.ch as usize;
        if sw == 0 || sh == 0 || self.indices.is_empty() || dw == 0 || dh == 0 {
            return out;
        }
        let ox = self.cx as usize;
        let oy = self.cy as usize;
        if ox >= dw || oy >= dh {
            return out;
        }
        let copy_w = sw.min(dw - ox);
        let copy_h = sh.min(dh - oy);
        for row in 0..copy_h {
            let src_off = row * sw;
            if src_off >= self.indices.len() {
                break;
            }
            let avail_w = copy_w.min(self.indices.len() - src_off);
            let dst_off = (oy + row) * dw + ox;
            out[dst_off..dst_off + avail_w]
                .copy_from_slice(&self.indices[src_off..src_off + avail_w]);
        }
        out
    }

    /// Tight-trims a full `canvas_w x canvas_h` buffer via [`compute_tight_bbox`] and stores only
    /// the resulting `tw * th` bytes, updating `cx`/`cy`/`cw`/`ch` and `compression`.
    pub fn set_from_canvas(&mut self, canvas_w: u16, canvas_h: u16, full: &[u8]) {
        let (tx, ty, tw, th) = compute_tight_bbox(full, canvas_w, canvas_h);
        if tw == 0 || th == 0 {
            self.cx = 0;
            self.cy = 0;
            self.cw = 0;
            self.ch = 0;
            self.indices = Vec::new();
            self.compression = ShpFrameCompression::Empty;
            return;
        }
        let stride = canvas_w as usize;
        let tx_u = tx as usize;
        let ty_u = ty as usize;
        let tw_u = tw as usize;
        let th_u = th as usize;
        let mut compact = Vec::with_capacity(tw_u * th_u);
        for row in 0..th_u {
            let src_off = (ty_u + row) * stride + tx_u;
            let src_end = src_off + tw_u;
            if src_end <= full.len() {
                compact.extend_from_slice(&full[src_off..src_end]);
            } else {
                let avail = full.len().saturating_sub(src_off);
                if avail > 0 {
                    compact.extend_from_slice(&full[src_off..src_off + avail]);
                }
                compact.resize(compact.len() + (tw_u - avail), 0);
            }
        }
        self.cx = tx;
        self.cy = ty;
        self.cw = tw;
        self.ch = th;
        self.indices = compact;
        if self.compression == ShpFrameCompression::Empty {
            self.compression = ShpFrameCompression::Raw;
        }
    }

    /// Constructs a compact [`ShpFrame`] by tight-trimming a full `canvas_w x canvas_h` buffer.
    pub fn from_canvas(
        canvas_w: u16,
        canvas_h: u16,
        full: &[u8],
        compression: ShpFrameCompression,
        radar_color: [u8; 3],
        flags: u32,
        ref_frame: Option<usize>,
    ) -> Self {
        let mut frame = Self {
            cx: 0,
            cy: 0,
            cw: 0,
            ch: 0,
            compression,
            radar_color,
            flags,
            ref_frame,
            indices: Vec::new(),
        };
        frame.set_from_canvas(canvas_w, canvas_h, full);
        frame
    }

    /// O(1) lookup returning the palette index at logical canvas coordinate `(x, y)`,
    /// or `0` outside `[cx..cx+cw) x [cy..cy+ch)`.
    #[inline]
    #[allow(dead_code)]
    pub fn pixel_at(&self, x: u16, y: u16) -> u8 {
        if x < self.cx || y < self.cy {
            return 0;
        }
        let lx = (x - self.cx) as usize;
        let ly = (y - self.cy) as usize;
        let sw = self.cw as usize;
        let sh = self.ch as usize;
        if lx >= sw || ly >= sh {
            return 0;
        }
        self.indices.get(ly * sw + lx).copied().unwrap_or(0)
    }
}

/// Decoded SHP sprite document holding all compact frames on a uniform logical canvas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShpDocument {
    pub format: ShpFormat,
    pub width: u16,
    pub height: u16,
    pub frames: Vec<ShpFrame>,
}

impl ShpDocument {
    /// Returns the total pixel bytes stored across all compact frames in this document.
    pub fn storage_bytes(&self) -> usize {
        self.frames.iter().map(|f| f.storage_bytes()).sum()
    }
}

/// Serializable metadata summary for a single SHP frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShpFrameMeta {
    pub index: usize,
    pub cx: u16,
    pub cy: u16,
    pub cw: u16,
    pub ch: u16,
    pub compression: ShpFrameCompression,
    pub radar_color: [u8; 3],
    pub is_empty: bool,
}

/// Serializable metadata summary for an SHP sprite file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShpInfo {
    pub format: ShpFormat,
    pub format_label: String,
    pub read_only: bool,
    pub width: u16,
    pub height: u16,
    pub frame_count: usize,
    pub file_size: u64,
    pub has_likely_shadows: bool,
    pub suggested_palette_hint: Option<String>,
    pub frames: Vec<ShpFrameMeta>,
}

/// Options controlling RGBA8888 rendering of an SHP frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShpRenderOptions {
    pub transparent_zero: bool,
    pub remap_rgb: Option<[u8; 3]>,
    pub shadow_mode: ShpShadowMode,
    pub bg_rgba: [u8; 4],
}

impl Default for ShpRenderOptions {
    fn default() -> Self {
        Self {
            transparent_zero: true,
            remap_rgb: None,
            shadow_mode: ShpShadowMode::Normal,
            bg_rgba: [0, 0, 0, 0],
        }
    }
}

#[inline]
fn read_u16_le(bytes: &[u8], off: usize) -> Option<u16> {
    let slice = bytes.get(off..off.checked_add(2)?)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

#[inline]
fn read_u32_le(bytes: &[u8], off: usize) -> Option<u32> {
    let slice = bytes.get(off..off.checked_add(4)?)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn check_canvas_dims(width: usize, height: usize, count: usize) -> AmeResult<usize> {
    if width == 0 || height == 0 || width > MAX_SHP_DIM || height > MAX_SHP_DIM {
        return Err(AmeError::DecodeError(format!(
            "Invalid SHP dimensions: {width}x{height}"
        )));
    }
    if count == 0 || count > MAX_SHP_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "Invalid SHP frame count: {count}"
        )));
    }
    let frame_pixels = width
        .checked_mul(height)
        .ok_or_else(|| AmeError::DecodeError("SHP frame pixel count overflow".to_string()))?;
    if frame_pixels > MAX_SINGLE_FRAME_PIXELS {
        return Err(AmeError::DecodeError(format!(
            "SHP single frame canvas ({frame_pixels} pixels) exceeds safety limit"
        )));
    }
    Ok(frame_pixels)
}

#[inline]
fn add_stored_pixels(total_stored: &mut usize, added: usize) -> AmeResult<()> {
    let next = total_stored.checked_add(added).ok_or_else(|| {
        AmeError::DecodeError("SHP stored sub-rectangle pixel count overflow".to_string())
    })?;
    if next > MAX_TOTAL_SHP_PIXELS {
        return Err(AmeError::DecodeError(format!(
            "SHP stored pixel data ({next} bytes) exceeds 512 MiB safety limit"
        )));
    }
    *total_stored = next;
    Ok(())
}

fn validate_compact_frame(idx: usize, frame: &ShpFrame, doc_w: u16, doc_h: u16) -> AmeResult<()> {
    let sw = frame.cw as usize;
    let sh = frame.ch as usize;
    let expected = sw
        .checked_mul(sh)
        .ok_or_else(|| AmeError::DecodeError(format!("SHP frame {idx} sub-rect overflow")))?;
    if frame.indices.len() != expected {
        return Err(AmeError::DecodeError(format!(
            "SHP frame {idx} compact index length {} does not match sub-rect {}x{} ({expected})",
            frame.indices.len(),
            frame.cw,
            frame.ch
        )));
    }
    if sw > 0 && sh > 0 {
        let right = (frame.cx as usize).saturating_add(sw);
        let bottom = (frame.cy as usize).saturating_add(sh);
        if right > doc_w as usize || bottom > doc_h as usize {
            return Err(AmeError::DecodeError(format!(
                "SHP frame {idx} sub-rect ({}, {}, {}, {}) exceeds canvas {}x{}",
                frame.cx, frame.cy, frame.cw, frame.ch, doc_w, doc_h
            )));
        }
    }
    Ok(())
}

// ============================================================================
// Format40 (Westwood XOR Delta) Decompressor & Compressor
// ============================================================================

/// Decompresses a Westwood Format40 (XOR delta with RLE skip) stream in-place onto `dst`.
///
/// Strictly bounds-checks every opcode and never panics on truncated or malformed inputs.
pub fn decompress_format40(src: &[u8], dst: &mut [u8]) -> AmeResult<()> {
    let mut s = 0usize;
    let mut d = 0usize;
    let dst_len = dst.len();

    while s < src.len() {
        let cmd = src[s];
        s += 1;

        if (cmd & 0x80) == 0 {
            if cmd == 0 {
                // Short XOR fill: 0x00, count (u8), value (u8)
                if s + 2 > src.len() {
                    return Err(AmeError::DecodeError(
                        "Truncated Format40 short XOR fill".to_string(),
                    ));
                }
                let count = src[s] as usize;
                let val = src[s + 1];
                s += 2;
                let end = d.checked_add(count).ok_or_else(|| {
                    AmeError::DecodeError("Format40 short XOR fill overflow".to_string())
                })?;
                if end > dst_len {
                    return Err(AmeError::DecodeError(format!(
                        "Format40 short XOR fill exceeds output bounds ({end} > {dst_len})"
                    )));
                }
                for b in &mut dst[d..end] {
                    *b ^= val;
                }
                d = end;
            } else {
                // Short XOR literal copy: 0x01..=0x7F
                let count = cmd as usize;
                if s.checked_add(count).map_or(true, |se| se > src.len()) {
                    return Err(AmeError::DecodeError(
                        "Truncated Format40 short XOR copy".to_string(),
                    ));
                }
                let end = d.checked_add(count).ok_or_else(|| {
                    AmeError::DecodeError("Format40 short XOR copy overflow".to_string())
                })?;
                if end > dst_len {
                    return Err(AmeError::DecodeError(format!(
                        "Format40 short XOR copy exceeds output bounds ({end} > {dst_len})"
                    )));
                }
                for (out_b, &in_b) in dst[d..end].iter_mut().zip(&src[s..s + count]) {
                    *out_b ^= in_b;
                }
                s += count;
                d = end;
            }
        } else {
            let low = (cmd & 0x7F) as usize;
            if low > 0 {
                // Short skip: 0x81..=0xFF (1..=127 unchanged bytes)
                let end = d.checked_add(low).ok_or_else(|| {
                    AmeError::DecodeError("Format40 short skip overflow".to_string())
                })?;
                if end > dst_len {
                    return Err(AmeError::DecodeError(format!(
                        "Format40 short skip exceeds output bounds ({end} > {dst_len})"
                    )));
                }
                d = end;
            } else {
                // Long command prefix: 0x80 followed by u16 LE word
                if s + 2 > src.len() {
                    return Err(AmeError::DecodeError(
                        "Truncated Format40 long command word".to_string(),
                    ));
                }
                let word = u16::from_le_bytes([src[s], src[s + 1]]) as usize;
                s += 2;

                if word == 0 {
                    // Explicit end-of-stream terminator (0x80 0x00 0x00)
                    return Ok(());
                }

                if (word & 0x8000) == 0 {
                    // Long skip (1..=32767 unchanged bytes)
                    let end = d.checked_add(word).ok_or_else(|| {
                        AmeError::DecodeError("Format40 long skip overflow".to_string())
                    })?;
                    if end > dst_len {
                        return Err(AmeError::DecodeError(format!(
                            "Format40 long skip exceeds output bounds ({end} > {dst_len})"
                        )));
                    }
                    d = end;
                } else if (word & 0x4000) == 0 {
                    // Long XOR literal copy (0..=16383 bytes)
                    let count = word & 0x3FFF;
                    if s.checked_add(count).map_or(true, |se| se > src.len()) {
                        return Err(AmeError::DecodeError(
                            "Truncated Format40 long XOR copy".to_string(),
                        ));
                    }
                    let end = d.checked_add(count).ok_or_else(|| {
                        AmeError::DecodeError("Format40 long XOR copy overflow".to_string())
                    })?;
                    if end > dst_len {
                        return Err(AmeError::DecodeError(format!(
                            "Format40 long XOR copy exceeds output bounds ({end} > {dst_len})"
                        )));
                    }
                    for (out_b, &in_b) in dst[d..end].iter_mut().zip(&src[s..s + count]) {
                        *out_b ^= in_b;
                    }
                    s += count;
                    d = end;
                } else {
                    // Long XOR fill (0..=16383 bytes of one constant XOR value)
                    let count = word & 0x3FFF;
                    if s >= src.len() {
                        return Err(AmeError::DecodeError(
                            "Truncated Format40 long XOR fill value".to_string(),
                        ));
                    }
                    let val = src[s];
                    s += 1;
                    let end = d.checked_add(count).ok_or_else(|| {
                        AmeError::DecodeError("Format40 long XOR fill overflow".to_string())
                    })?;
                    if end > dst_len {
                        return Err(AmeError::DecodeError(format!(
                            "Format40 long XOR fill exceeds output bounds ({end} > {dst_len})"
                        )));
                    }
                    for b in &mut dst[d..end] {
                        *b ^= val;
                    }
                    d = end;
                }
            }
        }
    }

    Ok(())
}

/// Compresses the XOR difference between `base` and `target` into a canonical Format40 stream
/// terminated by `[0x80, 0x00, 0x00]`.
pub fn compress_format40(base: &[u8], target: &[u8]) -> Vec<u8> {
    let len = base.len().min(target.len());
    let mut out = Vec::with_capacity(len / 4 + 8);
    let mut i = 0usize;

    while i < len {
        let x0 = base[i] ^ target[i];

        // Skip run of unchanged pixels (xor == 0)
        if x0 == 0 {
            let start = i;
            while i < len && (base[i] ^ target[i]) == 0 {
                i += 1;
            }
            // Trailing unchanged pixels need no skip before the terminator
            if i == len {
                break;
            }
            let mut rem = i - start;
            while rem > 0 {
                if rem <= 127 {
                    out.push(0x80 | (rem as u8));
                    rem = 0;
                } else {
                    let chunk = rem.min(0x7FFF);
                    out.push(0x80);
                    out.extend_from_slice(&(chunk as u16).to_le_bytes());
                    rem -= chunk;
                }
            }
            continue;
        }

        // Constant non-zero XOR fill run (length >= 3 saves space over literal copy)
        let mut run = 1usize;
        while i + run < len && (base[i + run] ^ target[i + run]) == x0 {
            run += 1;
        }
        if run >= 3 {
            let mut rem = run;
            while rem > 0 {
                if rem <= 255 {
                    out.push(0x00);
                    out.push(rem as u8);
                    out.push(x0);
                    rem = 0;
                } else {
                    let chunk = rem.min(0x3FFF);
                    let word = 0xC000u16 | (chunk as u16);
                    out.push(0x80);
                    out.extend_from_slice(&word.to_le_bytes());
                    out.push(x0);
                    rem -= chunk;
                }
            }
            i += run;
            continue;
        }

        // Literal XOR copy run: keep isolated single zeros inside the run to avoid split overhead
        let lit_start = i;
        while i < len {
            let xv = base[i] ^ target[i];
            if xv == 0 {
                let mut z = 1usize;
                while i + z < len && (base[i + z] ^ target[i + z]) == 0 {
                    z += 1;
                }
                if i + z == len || z >= 2 {
                    break;
                }
                i += 1;
                continue;
            }
            let mut same = 1usize;
            while i + same < len && same < 4 && (base[i + same] ^ target[i + same]) == xv {
                same += 1;
            }
            if same >= 4 {
                break;
            }
            i += 1;
        }

        let mut pos = lit_start;
        while pos < i {
            let rem = i - pos;
            if rem <= 127 {
                out.push(rem as u8);
                for k in pos..pos + rem {
                    out.push(base[k] ^ target[k]);
                }
                pos += rem;
            } else {
                let chunk = rem.min(0x3FFF);
                let word = 0x8000u16 | (chunk as u16);
                out.push(0x80);
                out.extend_from_slice(&word.to_le_bytes());
                for k in pos..pos + chunk {
                    out.push(base[k] ^ target[k]);
                }
                pos += chunk;
            }
        }
    }

    out.extend_from_slice(&[0x80, 0x00, 0x00]);
    out
}

// ============================================================================
// TS / RA2 / YR SHP Parser & Encoder
// ============================================================================

/// Parses a Tiberian Sun / Red Alert 2 / Yuri's Revenge (`ShpFormat::Ts`) SHP file directly into
/// compact clipped sub-rectangle frames without ever allocating full `width * height` buffers.
pub fn parse_shp_ts(bytes: &[u8]) -> AmeResult<ShpDocument> {
    if bytes.len() < 8 {
        return Err(AmeError::DecodeError(
            "TS SHP buffer shorter than 8-byte global header".to_string(),
        ));
    }

    let zero = read_u16_le(bytes, 0).unwrap_or(1);
    if zero != 0 {
        return Err(AmeError::DecodeError(format!(
            "Invalid TS SHP header marker: expected 0, found {zero}"
        )));
    }

    let width = read_u16_le(bytes, 2).unwrap_or(0);
    let height = read_u16_le(bytes, 4).unwrap_or(0);
    let count = read_u16_le(bytes, 6).unwrap_or(0) as usize;
    let _frame_pixels = check_canvas_dims(width as usize, height as usize, count)?;

    let headers_bytes = count
        .checked_mul(24)
        .and_then(|v| v.checked_add(8))
        .ok_or_else(|| AmeError::DecodeError("TS SHP frame header table overflow".to_string()))?;
    if bytes.len() < headers_bytes {
        return Err(AmeError::DecodeError(format!(
            "Truncated TS SHP header table: need {headers_bytes} bytes, have {}",
            bytes.len()
        )));
    }

    let w_usize = width as usize;
    let h_usize = height as usize;
    let mut frames = Vec::with_capacity(count);
    let mut total_stored = 0usize;
    let mut saw_valid_offset = false;
    let mut saw_past_eof_offset = false;

    for i in 0..count {
        let p = 8 + i * 24;
        let cx = read_u16_le(bytes, p).unwrap_or(0);
        let cy = read_u16_le(bytes, p + 2).unwrap_or(0);
        let cw = read_u16_le(bytes, p + 4).unwrap_or(0);
        let ch = read_u16_le(bytes, p + 6).unwrap_or(0);
        let flags = read_u32_le(bytes, p + 8).unwrap_or(0);
        let radar_color = [bytes[p + 12], bytes[p + 13], bytes[p + 14]];
        let _reserved_zero = read_u32_le(bytes, p + 16).unwrap_or(0);
        let offset = read_u32_le(bytes, p + 20).unwrap_or(0) as usize;

        if (cw as usize) > MAX_SHP_DIM || (ch as usize) > MAX_SHP_DIM {
            return Err(AmeError::DecodeError(format!(
                "TS SHP frame {i} has implausible sub-dimensions {cw}x{ch}"
            )));
        }

        if offset > 0 && offset < headers_bytes {
            return Err(AmeError::DecodeError(format!(
                "TS SHP frame {i} offset {offset} overlaps header table (ends at {headers_bytes})"
            )));
        }

        if offset == 0 || cw == 0 || ch == 0 {
            frames.push(ShpFrame {
                cx: 0,
                cy: 0,
                cw: 0,
                ch: 0,
                compression: ShpFrameCompression::Empty,
                radar_color,
                flags,
                ref_frame: None,
                indices: Vec::new(),
            });
            continue;
        }

        if offset >= bytes.len() {
            saw_past_eof_offset = true;
            frames.push(ShpFrame {
                cx: 0,
                cy: 0,
                cw: 0,
                ch: 0,
                compression: ShpFrameCompression::Empty,
                radar_color,
                flags,
                ref_frame: None,
                indices: Vec::new(),
            });
            continue;
        }

        saw_valid_offset = true;
        let is_rle = (flags & 0x02) != 0;
        let cx_signed = (cx as i16) as isize;
        let cy_signed = (cy as i16) as isize;
        let cw_usize = cw as usize;
        let ch_usize = ch as usize;

        // Intersect frame sub-rect with logical canvas [0..width) x [0..height)
        let vis_x0 = cx_signed.clamp(0, w_usize as isize) as usize;
        let vis_x1 = (cx_signed + cw_usize as isize).clamp(0, w_usize as isize) as usize;
        let vis_y0 = cy_signed.clamp(0, h_usize as isize) as usize;
        let vis_y1 = (cy_signed + ch_usize as isize).clamp(0, h_usize as isize) as usize;
        let vis_w = vis_x1.saturating_sub(vis_x0);
        let vis_h = vis_y1.saturating_sub(vis_y0);

        if vis_w == 0 || vis_h == 0 {
            if is_rle {
                if offset + 2 > bytes.len() {
                    return Err(AmeError::DecodeError(format!(
                        "Truncated TS SHP RLE scanline header at frame {i} row 0"
                    )));
                }
                let line_len = u16::from_le_bytes([bytes[offset], bytes[offset + 1]]) as usize;
                if line_len < 2 || offset.checked_add(line_len).map_or(true, |e| e > bytes.len()) {
                    return Err(AmeError::DecodeError(format!(
                        "Invalid TS SHP RLE scanline length {line_len} at frame {i} row 0"
                    )));
                }
            }
            frames.push(ShpFrame {
                cx: 0,
                cy: 0,
                cw: 0,
                ch: 0,
                compression: ShpFrameCompression::Empty,
                radar_color,
                flags,
                ref_frame: None,
                indices: Vec::new(),
            });
            continue;
        }

        let skip_left = (vis_x0 as isize - cx_signed) as usize;
        let skip_top = (vis_y0 as isize - cy_signed) as usize;
        let sub_pixels = vis_w.checked_mul(vis_h).ok_or_else(|| {
            AmeError::DecodeError("TS SHP sub-rectangle pixel count overflow".to_string())
        })?;
        add_stored_pixels(&mut total_stored, sub_pixels)?;
        let mut indices = vec![0u8; sub_pixels];

        if is_rle {
            let mut pos = offset;
            for row in 0..ch_usize {
                if pos.checked_add(2).map_or(true, |e| e > bytes.len()) {
                    if row == 0 {
                        return Err(AmeError::DecodeError(format!(
                            "Truncated TS SHP RLE scanline header at frame {i} row 0"
                        )));
                    }
                    break;
                }
                let line_len = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]) as usize;
                let line_end = match pos.checked_add(line_len) {
                    Some(e) if line_len >= 2 && e <= bytes.len() => e,
                    _ => {
                        if row == 0 {
                            return Err(AmeError::DecodeError(format!(
                                "Invalid TS SHP RLE scanline length {line_len} at frame {i} row 0"
                            )));
                        }
                        break;
                    }
                };

                if row >= skip_top && row < skip_top + vis_h {
                    let dst_row_off = (row - skip_top) * vis_w;
                    let mut cur = pos + 2;
                    let mut col = 0usize;
                    while cur < line_end && col < cw_usize {
                        let val = bytes[cur];
                        cur += 1;
                        if val == 0 {
                            if cur >= line_end {
                                break;
                            }
                            let run = bytes[cur] as usize;
                            cur += 1;
                            col = col.saturating_add(run).min(cw_usize);
                        } else {
                            if col >= skip_left && col < skip_left + vis_w {
                                indices[dst_row_off + (col - skip_left)] = val;
                            }
                            col += 1;
                        }
                    }
                }

                pos = line_end;
            }
        } else {
            let avail = bytes.len() - offset;
            if avail < cw_usize {
                return Err(AmeError::DecodeError(format!(
                    "Truncated TS SHP raw frame {i}: need at least 1 row ({cw_usize} bytes) at {offset}, only {avail} available"
                )));
            }

            for row in skip_top..(skip_top + vis_h) {
                let Some(src_row_start) = row
                    .checked_mul(cw_usize)
                    .and_then(|o| o.checked_add(offset))
                    .and_then(|o| o.checked_add(skip_left))
                else {
                    break;
                };
                if src_row_start >= bytes.len() {
                    break;
                }
                let copy_w = vis_w.min(bytes.len() - src_row_start);
                let dst_row_off = (row - skip_top) * vis_w;
                indices[dst_row_off..dst_row_off + copy_w]
                    .copy_from_slice(&bytes[src_row_start..src_row_start + copy_w]);
            }
        }

        frames.push(ShpFrame {
            cx: vis_x0 as u16,
            cy: vis_y0 as u16,
            cw: vis_w as u16,
            ch: vis_h as u16,
            compression: if is_rle {
                ShpFrameCompression::RleZero
            } else {
                ShpFrameCompression::Raw
            },
            radar_color,
            flags,
            ref_frame: None,
            indices,
        });
    }

    if saw_past_eof_offset && !saw_valid_offset {
        return Err(AmeError::DecodeError(
            "TS SHP frame offset(s) point past EOF with no valid frame data".to_string(),
        ));
    }

    Ok(ShpDocument {
        format: ShpFormat::Ts,
        width,
        height,
        frames,
    })
}

fn encode_ts_rle_zero(sub: &[u8], w: usize, h: usize) -> AmeResult<Vec<u8>> {
    let mut out = Vec::with_capacity(sub.len() / 2 + h * 4);
    let mut line = Vec::with_capacity(w + 16);

    for row in 0..h {
        line.clear();
        let row_off = row * w;
        let mut x = 0usize;
        while x < w {
            let v = sub[row_off + x];
            if v == 0 {
                let mut run = 0usize;
                while x < w && sub[row_off + x] == 0 && run < 255 {
                    run += 1;
                    x += 1;
                }
                line.push(0);
                line.push(run as u8);
            } else {
                line.push(v);
                x += 1;
            }
        }
        let line_len = line.len() + 2;
        if line_len > u16::MAX as usize {
            return Err(AmeError::DecodeError(format!(
                "TS SHP RLE scanline exceeds 65535 bytes ({line_len})"
            )));
        }
        out.extend_from_slice(&(line_len as u16).to_le_bytes());
        out.extend_from_slice(&line);
    }

    Ok(out)
}

/// Encodes an [`ShpDocument`] as a TS / RA2 / YR (`ShpFormat::Ts`) binary SHP file.
pub fn encode_shp_ts(
    doc: &ShpDocument,
    use_rle: bool,
    auto_trim: bool,
    auto_radar: bool,
    pal: Option<&[[u8; 3]; 256]>,
) -> AmeResult<Vec<u8>> {
    if doc.width == 0 || doc.height == 0 || doc.frames.is_empty() {
        return Err(AmeError::DecodeError(
            "Cannot encode TS SHP with zero dimensions or zero frames".to_string(),
        ));
    }
    if doc.frames.len() > u16::MAX as usize {
        return Err(AmeError::DecodeError(format!(
            "TS SHP supports at most {} frames (got {})",
            u16::MAX,
            doc.frames.len()
        )));
    }

    struct PendingTsFrame {
        cx: u16,
        cy: u16,
        cw: u16,
        ch: u16,
        flags: u16,
        size: u16,
        radar: [u8; 3],
        offset: u32,
        blob: Vec<u8>,
    }

    let headers_size = 8usize + doc.frames.len() * 24;
    let mut cur_offset = headers_size;
    let mut pending = Vec::with_capacity(doc.frames.len());

    for (idx, frame) in doc.frames.iter().enumerate() {
        validate_compact_frame(idx, frame, doc.width, doc.height)?;

        if frame.cw == 0 || frame.ch == 0 || frame.indices.is_empty() {
            pending.push(PendingTsFrame {
                cx: 0,
                cy: 0,
                cw: 0,
                ch: 0,
                flags: 0,
                size: 0,
                radar: [0, 0, 0],
                offset: 0,
                blob: Vec::new(),
            });
            continue;
        }

        // Trim directly inside the compact sub-rectangle without expanding width * height
        let (tx, ty, cw, ch) = if auto_trim {
            compute_tight_bbox(&frame.indices, frame.cw, frame.ch)
        } else if frame.compression == ShpFrameCompression::Empty
            && frame.indices.iter().all(|&b| b == 0)
        {
            (0, 0, 0, 0)
        } else {
            (0, 0, frame.cw, frame.ch)
        };

        if cw == 0 || ch == 0 {
            pending.push(PendingTsFrame {
                cx: 0,
                cy: 0,
                cw: 0,
                ch: 0,
                flags: 0,
                size: 0,
                radar: [0, 0, 0],
                offset: 0,
                blob: Vec::new(),
            });
            continue;
        }

        let cx = frame.cx + tx;
        let cy = frame.cy + ty;
        let cw_u = cw as usize;
        let ch_u = ch as usize;
        let already_exact = tx == 0 && ty == 0 && cw == frame.cw && ch == frame.ch;

        let trimmed_buf: Vec<u8>;
        let sub_slice: &[u8] = if already_exact {
            &frame.indices
        } else {
            let src_stride = frame.cw as usize;
            let tx_u = tx as usize;
            let ty_u = ty as usize;
            let mut tmp = Vec::with_capacity(cw_u * ch_u);
            for row in 0..ch_u {
                let src_off = (ty_u + row) * src_stride + tx_u;
                tmp.extend_from_slice(&frame.indices[src_off..src_off + cw_u]);
            }
            trimmed_buf = tmp;
            &trimmed_buf
        };

        let has_zero = sub_slice.contains(&0);
        let blob = if use_rle {
            encode_ts_rle_zero(sub_slice, cw_u, ch_u)?
        } else {
            sub_slice.to_vec()
        };

        let is_transparent = has_zero || cw < doc.width || ch < doc.height;
        let mut flags: u16 = 0;
        if is_transparent {
            flags |= 0x01;
        }
        if use_rle {
            flags |= 0x02;
        }

        let radar = if auto_radar {
            pal.map(|p| compute_radar_color(sub_slice, p))
                .unwrap_or(frame.radar_color)
        } else {
            frame.radar_color
        };

        // Align every frame payload to an 8-byte file offset
        let pad = (8 - (cur_offset & 7)) & 7;
        cur_offset = cur_offset
            .checked_add(pad)
            .ok_or_else(|| AmeError::DecodeError("TS SHP file offset overflow".to_string()))?;
        if cur_offset > u32::MAX as usize {
            return Err(AmeError::MixLimitExceeded(
                "TS SHP exceeds 4 GiB offset limit".to_string(),
            ));
        }
        let data_offset = cur_offset as u32;
        cur_offset = cur_offset
            .checked_add(blob.len())
            .ok_or_else(|| AmeError::DecodeError("TS SHP file size overflow".to_string()))?;

        pending.push(PendingTsFrame {
            cx,
            cy,
            cw,
            ch,
            flags,
            size: (blob.len().min(u16::MAX as usize)) as u16,
            radar,
            offset: data_offset,
            blob,
        });
    }

    let total_size = (cur_offset + 7) & !7;
    let mut out = vec![0u8; total_size];

    // 8-byte global header
    out[0..2].copy_from_slice(&0u16.to_le_bytes());
    out[2..4].copy_from_slice(&doc.width.to_le_bytes());
    out[4..6].copy_from_slice(&doc.height.to_le_bytes());
    out[6..8].copy_from_slice(&(doc.frames.len() as u16).to_le_bytes());

    // 24-byte frame headers + aligned payloads
    for (i, pf) in pending.iter().enumerate() {
        let p = 8 + i * 24;
        out[p..p + 2].copy_from_slice(&pf.cx.to_le_bytes());
        out[p + 2..p + 4].copy_from_slice(&pf.cy.to_le_bytes());
        out[p + 4..p + 6].copy_from_slice(&pf.cw.to_le_bytes());
        out[p + 6..p + 8].copy_from_slice(&pf.ch.to_le_bytes());
        out[p + 8..p + 10].copy_from_slice(&pf.flags.to_le_bytes());
        out[p + 10..p + 12].copy_from_slice(&pf.size.to_le_bytes());
        out[p + 12] = pf.radar[0];
        out[p + 13] = pf.radar[1];
        out[p + 14] = pf.radar[2];
        out[p + 15] = 0;
        out[p + 16..p + 20].copy_from_slice(&0u32.to_le_bytes());
        out[p + 20..p + 24].copy_from_slice(&pf.offset.to_le_bytes());

        if pf.offset > 0 && !pf.blob.is_empty() {
            let start = pf.offset as usize;
            out[start..start + pf.blob.len()].copy_from_slice(&pf.blob);
        }
    }

    Ok(out)
}

// ============================================================================
// TD / RA1 SHP Parser & Encoder
// ============================================================================

#[derive(Clone, Copy)]
struct TdIndexEntry {
    data_offset: usize,
    fmt: u8,
    ref_offset: usize,
    ref_fmt: u8,
}

fn resolve_td_ref_index(
    i: usize,
    entry: TdIndexEntry,
    count: usize,
    table_end: usize,
    offset_to_frame: &HashMap<usize, usize>,
) -> Option<usize> {
    if entry.fmt == 0x20 {
        if entry.ref_offset >= table_end {
            if let Some(&idx) = offset_to_frame.get(&entry.ref_offset) {
                return Some(idx);
            }
        }
        return i.checked_sub(1);
    }

    // Format 0x40: reference frame specified by file offset (canonical) or direct frame index
    if let Some(&idx) = offset_to_frame.get(&entry.ref_offset) {
        return Some(idx);
    }
    if entry.ref_offset < count && (entry.ref_fmt != 0 || entry.ref_offset > 0) {
        return Some(entry.ref_offset);
    }
    if entry.ref_offset == 0 && entry.ref_fmt == 0x48 && count > 0 {
        return Some(0);
    }
    i.checked_sub(1)
}

#[allow(clippy::too_many_arguments)]
fn decode_td_frame_recursive(
    i: usize,
    bytes: &[u8],
    entries: &[TdIndexEntry],
    table_end: usize,
    width: u16,
    height: u16,
    frame_pixels: usize,
    offset_to_frame: &HashMap<usize, usize>,
    cache: &mut [Option<ShpFrame>],
    total_stored: &mut usize,
    visiting: &mut [bool],
) -> AmeResult<Vec<u8>> {
    if let Some(ref existing) = cache[i] {
        return Ok(existing.expand_canvas(width, height));
    }
    if visiting[i] {
        return Err(AmeError::DecodeError(format!(
            "Cycle detected in TD/RA1 SHP XOR delta reference chain at frame {i}"
        )));
    }
    visiting[i] = true;

    let entry = entries[i];
    let mut ref_used: Option<usize> = None;
    let result = match entry.fmt {
        0x80 => {
            if entry.data_offset < table_end || entry.data_offset >= bytes.len() {
                Err(AmeError::DecodeError(format!(
                    "TD SHP LCW frame {i} offset {} out of bounds",
                    entry.data_offset
                )))
            } else {
                let mut decoded = decompress_lcw(&bytes[entry.data_offset..], frame_pixels)?;
                if decoded.len() < frame_pixels {
                    decoded.resize(frame_pixels, 0);
                }
                Ok(decoded)
            }
        }
        0x40 | 0x20 => {
            if entry.data_offset < table_end || entry.data_offset >= bytes.len() {
                Err(AmeError::DecodeError(format!(
                    "TD SHP XOR frame {i} offset {} out of bounds",
                    entry.data_offset
                )))
            } else {
                let ref_idx =
                    resolve_td_ref_index(i, entry, entries.len(), table_end, offset_to_frame)
                        .ok_or_else(|| {
                            AmeError::DecodeError(format!(
                                "TD SHP XOR frame {i} has no valid reference frame"
                            ))
                        })?;
                if ref_idx == i {
                    Err(AmeError::DecodeError(format!(
                        "TD SHP XOR frame {i} references itself"
                    )))
                } else {
                    ref_used = Some(ref_idx);
                    let mut buf = decode_td_frame_recursive(
                        ref_idx,
                        bytes,
                        entries,
                        table_end,
                        width,
                        height,
                        frame_pixels,
                        offset_to_frame,
                        cache,
                        total_stored,
                        visiting,
                    )?;
                    decompress_format40(&bytes[entry.data_offset..], &mut buf)?;
                    Ok(buf)
                }
            }
        }
        0x00 => {
            if entry.data_offset == 0 {
                Ok(vec![0u8; frame_pixels])
            } else {
                let end = entry.data_offset.checked_add(frame_pixels).ok_or_else(|| {
                    AmeError::DecodeError("TD SHP raw frame offset overflow".to_string())
                })?;
                if entry.data_offset < table_end || end > bytes.len() {
                    Err(AmeError::DecodeError(format!(
                        "TD SHP raw frame {i} truncated at offset {}",
                        entry.data_offset
                    )))
                } else {
                    Ok(bytes[entry.data_offset..end].to_vec())
                }
            }
        }
        other => Err(AmeError::DecodeError(format!(
            "Unsupported TD SHP frame {i} format code 0x{other:02X}"
        ))),
    };

    visiting[i] = false;
    let decoded = result?;
    let compression = match entry.fmt {
        0x80 => ShpFrameCompression::Lcw,
        0x40 => ShpFrameCompression::XorRef,
        0x20 => ShpFrameCompression::XorPrev,
        0x00 if entry.data_offset == 0 => ShpFrameCompression::Empty,
        _ => ShpFrameCompression::Raw,
    };
    let compact = ShpFrame::from_canvas(
        width,
        height,
        &decoded,
        compression,
        [0, 0, 0],
        entry.fmt as u32,
        ref_used,
    );
    add_stored_pixels(total_stored, compact.storage_bytes())?;
    cache[i] = Some(compact);
    Ok(decoded)
}

/// Parses a Tiberian Dawn / Red Alert 1 (`ShpFormat::Td`) SHP file.
pub fn parse_shp_td(bytes: &[u8]) -> AmeResult<ShpDocument> {
    if bytes.len() < 14 + 16 {
        return Err(AmeError::DecodeError(
            "TD SHP buffer shorter than minimum header + sentinel table".to_string(),
        ));
    }

    let count = read_u16_le(bytes, 0).unwrap_or(0) as usize;
    let hdr_x = read_u16_le(bytes, 2).unwrap_or(1);
    let hdr_y = read_u16_le(bytes, 4).unwrap_or(1);
    let width = read_u16_le(bytes, 6).unwrap_or(0);
    let height = read_u16_le(bytes, 8).unwrap_or(0);
    let _delta_size = read_u16_le(bytes, 10).unwrap_or(0);
    let _hdr_flags = read_u16_le(bytes, 12).unwrap_or(0);

    if hdr_x != 0 || hdr_y != 0 {
        return Err(AmeError::DecodeError(format!(
            "Invalid TD SHP header origin ({hdr_x}, {hdr_y}); expected (0, 0)"
        )));
    }

    let frame_pixels = check_canvas_dims(width as usize, height as usize, count)?;

    let table_entries = count
        .checked_add(2)
        .ok_or_else(|| AmeError::DecodeError("TD SHP table count overflow".to_string()))?;
    let table_end = table_entries
        .checked_mul(8)
        .and_then(|v| v.checked_add(14))
        .ok_or_else(|| AmeError::DecodeError("TD SHP table size overflow".to_string()))?;
    if bytes.len() < table_end {
        return Err(AmeError::DecodeError(format!(
            "Truncated TD SHP offset table: need {table_end} bytes, have {}",
            bytes.len()
        )));
    }

    let mut entries = Vec::with_capacity(count);
    let mut offset_to_frame = HashMap::with_capacity(count);

    for i in 0..count {
        let p = 14 + i * 8;
        let word0 = read_u32_le(bytes, p).unwrap_or(0);
        let word1 = read_u32_le(bytes, p + 4).unwrap_or(0);
        let fmt = (word0 >> 24) as u8;
        let data_offset = (word0 & 0x00FF_FFFF) as usize;
        let ref_fmt = (word1 >> 24) as u8;
        let ref_offset = (word1 & 0x00FF_FFFF) as usize;

        if !matches!(fmt, 0x00 | 0x20 | 0x40 | 0x80) {
            return Err(AmeError::DecodeError(format!(
                "Invalid TD SHP frame {i} format byte 0x{fmt:02X}"
            )));
        }
        if fmt != 0x00 || data_offset != 0 {
            if data_offset < table_end || data_offset > bytes.len() {
                return Err(AmeError::DecodeError(format!(
                    "TD SHP frame {i} offset {data_offset} outside [{table_end}..={}]",
                    bytes.len()
                )));
            }
            offset_to_frame.entry(data_offset).or_insert(i);
        }

        entries.push(TdIndexEntry {
            data_offset,
            fmt,
            ref_offset,
            ref_fmt,
        });
    }

    // Validate EOF sentinel entry at index [count]
    let eof_word = read_u32_le(bytes, 14 + count * 8).unwrap_or(0);
    let eof_off = (eof_word & 0x00FF_FFFF) as usize;
    if eof_off > bytes.len() || (eof_off > 0 && eof_off < table_end) {
        return Err(AmeError::DecodeError(format!(
            "Invalid TD SHP EOF sentinel offset {eof_off} (table_end={table_end}, len={})",
            bytes.len()
        )));
    }

    let mut cache: Vec<Option<ShpFrame>> = vec![None; count];
    let mut total_stored = 0usize;
    let mut visiting = vec![false; count];

    for i in 0..count {
        if cache[i].is_none() {
            let _ = decode_td_frame_recursive(
                i,
                bytes,
                &entries,
                table_end,
                width,
                height,
                frame_pixels,
                &offset_to_frame,
                &mut cache,
                &mut total_stored,
                &mut visiting,
            )?;
        }
    }

    let frames = cache
        .into_iter()
        .map(|slot| slot.unwrap_or_else(|| ShpFrame::empty([0, 0, 0])))
        .collect();

    Ok(ShpDocument {
        format: ShpFormat::Td,
        width,
        height,
        frames,
    })
}

/// Encodes an [`ShpDocument`] as a Tiberian Dawn / Red Alert 1 (`ShpFormat::Td`) binary SHP file.
///
/// When `use_xor_delta` is `true`, each non-keyframe selects the smallest payload among:
/// - LCW (`0x80`) keyframe (resets XOR chain depth to 0),
/// - Format40 XOR delta against the previous frame (`0x20`),
/// - Format40 XOR delta against the latest LCW keyframe (`0x40`, resets chain depth to 1),
/// while strictly capping consecutive XOR delta chains at `<= 16` frames.
pub fn encode_shp_td(doc: &ShpDocument, use_xor_delta: bool) -> AmeResult<Vec<u8>> {
    if doc.width == 0 || doc.height == 0 || doc.frames.is_empty() {
        return Err(AmeError::DecodeError(
            "Cannot encode TD SHP with zero dimensions or zero frames".to_string(),
        ));
    }
    if doc.frames.len() > u16::MAX as usize {
        return Err(AmeError::DecodeError(format!(
            "TD SHP supports at most {} frames (got {})",
            u16::MAX,
            doc.frames.len()
        )));
    }

    let count = doc.frames.len();
    let frame_pixels = (doc.width as usize)
        .checked_mul(doc.height as usize)
        .ok_or_else(|| AmeError::DecodeError("SHP frame pixel count overflow".to_string()))?;

    let table_end = 14usize + (count + 2) * 8;
    let mut cur_offset = table_end;

    struct PendingTdFrame {
        word0: u32,
        word1: u32,
        blob: Vec<u8>,
    }

    let mut pending = Vec::with_capacity(count);
    let mut last_key_idx = 0usize;
    let mut last_key_offset = table_end;
    let mut last_key_full = Vec::new();
    let mut prev_full = Vec::new();
    let mut prev_offset = table_end;
    let mut prev_fmt = 0x80u8;
    let mut xor_chain_len = 0usize;
    let mut max_delta_size = 0usize;

    for (i, frame) in doc.frames.iter().enumerate() {
        validate_compact_frame(i, frame, doc.width, doc.height)?;

        if cur_offset > MAX_TD_FILE_OFFSET {
            return Err(AmeError::MixLimitExceeded(
                "TD/RA1 SHP exceeds 16 MiB 24-bit offset table limit".to_string(),
            ));
        }

        let cur_full = frame.expand_canvas(doc.width, doc.height);
        debug_assert_eq!(cur_full.len(), frame_pixels);
        let lcw_blob = compress_lcw(&cur_full, false);

        let (fmt, ref_word, blob) = if !use_xor_delta || i == 0 || xor_chain_len >= MAX_TD_XOR_CHAIN
        {
            last_key_idx = i;
            last_key_offset = cur_offset;
            last_key_full = cur_full.clone();
            xor_chain_len = 0;
            (0x80u8, 0u32, lcw_blob)
        } else {
            let prev_delta = compress_format40(&prev_full, &cur_full);
            let key_delta = if last_key_idx != i - 1 {
                Some(compress_format40(&last_key_full, &cur_full))
            } else {
                None
            };

            // Start with LCW keyframe as baseline; switch to XOR delta only when strictly smaller.
            let mut chosen_fmt = 0x80u8;
            let mut chosen_ref = 0u32;
            let mut chosen_blob = lcw_blob;
            let mut next_chain = 0usize;

            if let Some(kd) = key_delta {
                if kd.len() < chosen_blob.len() {
                    chosen_fmt = 0x40;
                    chosen_ref = (0x80u32 << 24) | (last_key_offset as u32 & 0x00FF_FFFF);
                    chosen_blob = kd;
                    next_chain = 1;
                }
            }

            if prev_delta.len() < chosen_blob.len() {
                if last_key_idx == i - 1 {
                    // Previous frame IS the latest LCW keyframe: prefer 0x40 to keep chain depth 1
                    chosen_fmt = 0x40;
                    chosen_ref = (0x80u32 << 24) | (last_key_offset as u32 & 0x00FF_FFFF);
                    next_chain = 1;
                } else {
                    chosen_fmt = 0x20;
                    chosen_ref = ((prev_fmt as u32) << 24) | (prev_offset as u32 & 0x00FF_FFFF);
                    next_chain = xor_chain_len + 1;
                }
                chosen_blob = prev_delta;
            }

            if chosen_fmt == 0x80 {
                last_key_idx = i;
                last_key_offset = cur_offset;
                last_key_full = cur_full.clone();
            }
            xor_chain_len = next_chain;
            (chosen_fmt, chosen_ref, chosen_blob)
        };

        prev_full = cur_full;

        max_delta_size = max_delta_size.max(blob.len());
        let word0 = ((fmt as u32) << 24) | (cur_offset as u32 & 0x00FF_FFFF);
        prev_offset = cur_offset;
        prev_fmt = fmt;
        cur_offset = cur_offset
            .checked_add(blob.len())
            .ok_or_else(|| AmeError::DecodeError("TD SHP file size overflow".to_string()))?;

        pending.push(PendingTdFrame {
            word0,
            word1: ref_word,
            blob,
        });
    }

    if cur_offset > MAX_TD_FILE_OFFSET {
        return Err(AmeError::MixLimitExceeded(
            "TD/RA1 SHP total size exceeds 16 MiB 24-bit offset table limit".to_string(),
        ));
    }

    let delta_size = max_delta_size.min(u16::MAX as usize) as u16;
    let mut out = Vec::with_capacity(cur_offset);

    // 14-byte global header
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // x
    out.extend_from_slice(&0u16.to_le_bytes()); // y
    out.extend_from_slice(&doc.width.to_le_bytes());
    out.extend_from_slice(&doc.height.to_le_bytes());
    out.extend_from_slice(&delta_size.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // flags

    // (count + 2) * 8-byte offset table
    for pf in &pending {
        out.extend_from_slice(&pf.word0.to_le_bytes());
        out.extend_from_slice(&pf.word1.to_le_bytes());
    }
    // EOF entry
    out.extend_from_slice(&(cur_offset as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    // Zero terminator entry
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());

    // Frame payloads
    for pf in &pending {
        out.extend_from_slice(&pf.blob);
    }

    Ok(out)
}

// ============================================================================
// Dune II SHP Parser (Read-Only: v1.07 u32 & v1.00 u16 offset tables)
// ============================================================================

fn parse_dune2_offset_table(bytes: &[u8], count: usize) -> Option<(Vec<usize>, usize)> {
    // Try v1.07 (32-bit LE offsets) first, then v1.00 (16-bit LE offsets).
    for is_v107 in [true, false] {
        let entry_size = if is_v107 { 4usize } else { 2usize };
        let table_bytes = count.checked_add(1)?.checked_mul(entry_size)?;
        let header_end = 2usize.checked_add(table_bytes)?;
        if header_end > bytes.len() {
            continue;
        }

        let mut raw = Vec::with_capacity(count + 1);
        for i in 0..=count {
            let p = 2 + i * entry_size;
            let v = if is_v107 {
                read_u32_le(bytes, p)? as usize
            } else {
                read_u16_le(bytes, p)? as usize
            };
            raw.push(v);
        }

        // Canonical v1.07 offsets are relative to byte 2 (first offset == table_bytes);
        // canonical v1.00 offsets are absolute (first offset == table_bytes + 2).
        // Support both conventions strictly so non-Dune2 binaries never false-positive.
        let base = if raw[0] == table_bytes {
            2usize
        } else if raw[0] == header_end {
            0usize
        } else {
            continue;
        };

        let eof = base.checked_add(raw[count])?;
        if eof < header_end || eof > bytes.len() {
            continue;
        }
        // Reject arbitrary files whose trailing offset stops far short of file end
        if bytes.len() - eof > 16 {
            continue;
        }

        let mut abs = Vec::with_capacity(count + 1);
        let mut valid = true;
        for &r in &raw {
            let Some(a) = base.checked_add(r) else {
                valid = false;
                break;
            };
            if a < header_end || a > eof {
                valid = false;
                break;
            }
            abs.push(a);
        }
        if !valid {
            continue;
        }

        return Some((abs, eof));
    }

    None
}

fn decode_dune2_rle_zero(src: &[u8], expected_pixels: usize) -> Vec<u8> {
    let mut out = vec![0u8; expected_pixels];
    let mut s = 0usize;
    let mut d = 0usize;

    while s < src.len() && d < expected_pixels {
        let v = src[s];
        s += 1;
        if v == 0 {
            if s >= src.len() {
                break;
            }
            let run = src[s] as usize;
            s += 1;
            d = d.saturating_add(run).min(expected_pixels);
        } else {
            out[d] = v;
            d += 1;
        }
    }

    out
}

/// Parses a Dune II SHP sprite file (v1.07 `u32` or v1.00 `u16` offsets) as read-only.
pub fn parse_shp_dune2(bytes: &[u8]) -> AmeResult<ShpDocument> {
    if bytes.len() < 16 {
        return Err(AmeError::DecodeError(
            "Dune II SHP buffer too short".to_string(),
        ));
    }

    let count = read_u16_le(bytes, 0).unwrap_or(0) as usize;
    if count == 0 || count > MAX_SHP_FRAMES {
        return Err(AmeError::DecodeError(format!(
            "Invalid Dune II SHP frame count: {count}"
        )));
    }

    // Reject TD/RA1 headers explicitly (x == 0 && y == 0 in bytes 2..6)
    if bytes.get(2..6) == Some(&[0, 0, 0, 0]) {
        return Err(AmeError::DecodeError(
            "Not a Dune II SHP offset table".to_string(),
        ));
    }

    let (offsets, eof) = parse_dune2_offset_table(bytes, count).ok_or_else(|| {
        AmeError::DecodeError("Invalid Dune II SHP v1.00/v1.07 offset table".to_string())
    })?;

    struct RawDune2Frame {
        fw: u16,
        fh: u16,
        flags: u32,
        compression: ShpFrameCompression,
        pixels: Vec<u8>,
    }

    let mut raw_frames = Vec::with_capacity(count);
    let mut max_w = 0u16;
    let mut max_h = 0u16;

    for i in 0..count {
        let off = offsets[i];
        if off == eof {
            raw_frames.push(RawDune2Frame {
                fw: 0,
                fh: 0,
                flags: 0,
                compression: ShpFrameCompression::Empty,
                pixels: Vec::new(),
            });
            continue;
        }

        if off.checked_add(10).map_or(true, |e| e > eof) {
            return Err(AmeError::DecodeError(format!(
                "Truncated Dune II SHP frame {i} header at offset {off}"
            )));
        }

        let flags = read_u16_le(bytes, off).unwrap_or(0);
        if (flags & !0x0007) != 0 {
            return Err(AmeError::DecodeError(format!(
                "Invalid Dune II SHP frame {i} flags 0x{flags:04X}"
            )));
        }
        let slices = bytes[off + 2];
        let fw = read_u16_le(bytes, off + 3).unwrap_or(0);
        let fh = bytes[off + 5] as u16;
        let file_size = read_u16_le(bytes, off + 6).unwrap_or(0) as usize;
        let data_size = read_u16_le(bytes, off + 8).unwrap_or(0) as usize;

        if slices == 0 || fw == 0 || (fw as usize) > MAX_SHP_DIM || fh == 0 {
            return Err(AmeError::DecodeError(format!(
                "Invalid Dune II SHP frame {i} dimensions {fw}x{fh} (slices={slices})"
            )));
        }
        if file_size < 10 {
            return Err(AmeError::DecodeError(format!(
                "Invalid Dune II SHP frame {i} encoded size {file_size}"
            )));
        }

        let frame_end = off.checked_add(file_size).ok_or_else(|| {
            AmeError::DecodeError("Dune II SHP frame size overflow".to_string())
        })?;
        if frame_end > bytes.len() {
            return Err(AmeError::DecodeError(format!(
                "Dune II SHP frame {i} extends past EOF ({frame_end} > {})",
                bytes.len()
            )));
        }

        let mut cursor = off + 10;
        let remap_table: Option<&[u8]> = if (flags & 0x04) != 0 {
            if cursor >= frame_end {
                return Err(AmeError::DecodeError(format!(
                    "Truncated Dune II SHP frame {i} variable remap table length"
                )));
            }
            let tbl_len = bytes[cursor] as usize;
            cursor += 1;
            let tbl_end = cursor.checked_add(tbl_len).ok_or_else(|| {
                AmeError::DecodeError("Dune II SHP remap table overflow".to_string())
            })?;
            if tbl_end > frame_end {
                return Err(AmeError::DecodeError(format!(
                    "Truncated Dune II SHP frame {i} variable remap table"
                )));
            }
            let tbl = &bytes[cursor..tbl_end];
            cursor = tbl_end;
            Some(tbl)
        } else if (flags & 0x01) != 0 {
            let tbl_end = cursor + 16;
            if tbl_end > frame_end {
                return Err(AmeError::DecodeError(format!(
                    "Truncated Dune II SHP frame {i} 16-byte remap table"
                )));
            }
            let tbl = &bytes[cursor..tbl_end];
            cursor = tbl_end;
            Some(tbl)
        } else {
            None
        };

        let payload = &bytes[cursor..frame_end];
        let expected_pixels = (fw as usize)
            .checked_mul(fh as usize)
            .ok_or_else(|| AmeError::DecodeError("Dune II SHP frame pixel overflow".to_string()))?;

        let (compression, mut pixels) = if (flags & 0x02) != 0 {
            (
                ShpFrameCompression::Dune2Rle,
                decode_dune2_rle_zero(payload, expected_pixels),
            )
        } else {
            let lcw_expected = if data_size > 0 {
                data_size
            } else {
                expected_pixels
            };
            let rle_buf = decompress_lcw(payload, lcw_expected)?;
            (
                ShpFrameCompression::Dune2LcwRle,
                decode_dune2_rle_zero(&rle_buf, expected_pixels),
            )
        };

        if let Some(tbl) = remap_table {
            for px in &mut pixels {
                if let Some(&mapped) = tbl.get(*px as usize) {
                    *px = mapped;
                }
            }
        }

        max_w = max_w.max(fw);
        max_h = max_h.max(fh);
        raw_frames.push(RawDune2Frame {
            fw,
            fh,
            flags: flags as u32,
            compression,
            pixels,
        });
    }

    if max_w == 0 || max_h == 0 {
        return Err(AmeError::DecodeError(
            "Dune II SHP contains no non-empty frames".to_string(),
        ));
    }

    let _canvas_pixels = check_canvas_dims(max_w as usize, max_h as usize, count)?;
    let mut total_stored = 0usize;
    let mut frames = Vec::with_capacity(count);

    for rf in raw_frames {
        let frame = if rf.compression == ShpFrameCompression::Empty || rf.fw == 0 || rf.fh == 0 {
            ShpFrame::empty([0, 0, 0])
        } else {
            // Dune II frames sit at top-left (0, 0) of (max_w x max_h), so tight-trimming inside
            // (fw x fh) yields exact canvas coordinates without allocating max_w * max_h.
            ShpFrame::from_canvas(rf.fw, rf.fh, &rf.pixels, rf.compression, [0, 0, 0], rf.flags, None)
        };
        add_stored_pixels(&mut total_stored, frame.storage_bytes())?;
        frames.push(frame);
    }

    Ok(ShpDocument {
        format: ShpFormat::Dune2,
        width: max_w,
        height: max_h,
        frames,
    })
}

/// Auto-detects and parses an SHP sprite in strict `TS -> TD -> Dune2` order without swallowing
/// the underlying parser diagnostic.
pub fn detect_and_parse_shp(bytes: &[u8]) -> AmeResult<ShpDocument> {
    if bytes.len() < 8 {
        return Err(AmeError::DecodeError(format!(
            "SHP buffer too short ({} bytes; need at least 8 bytes)",
            bytes.len()
        )));
    }
    let ts_err = match parse_shp_ts(bytes) {
        Ok(doc) => return Ok(doc),
        Err(e) => e,
    };
    if bytes[0] == 0 && bytes[1] == 0 {
        return Err(AmeError::DecodeError(format!(
            "Failed to decode SHP (TS): {ts_err}"
        )));
    }
    let td_err = match parse_shp_td(bytes) {
        Ok(doc) => return Ok(doc),
        Err(e) => e,
    };
    let d2_err = match parse_shp_dune2(bytes) {
        Ok(doc) => return Ok(doc),
        Err(e) => e,
    };
    Err(AmeError::DecodeError(format!(
        "Unrecognized or corrupt SHP sprite (TS: {ts_err}; TD: {td_err}; Dune II: {d2_err})"
    )))
}

/// Encodes an [`ShpDocument`] into the requested writable [`ShpFormat`].
///
/// Returns [`AmeError::UnsupportedFormat`] for [`ShpFormat::Dune2`] (read-only).
pub fn encode_shp(
    doc: &ShpDocument,
    format: ShpFormat,
    use_compression: bool,
    auto_trim: bool,
    auto_radar: bool,
    pal: Option<&[[u8; 3]; 256]>,
) -> AmeResult<Vec<u8>> {
    match format {
        ShpFormat::Ts => encode_shp_ts(doc, use_compression, auto_trim, auto_radar, pal),
        ShpFormat::Td => encode_shp_td(doc, use_compression),
        ShpFormat::Dune2 => Err(AmeError::UnsupportedFormat(
            "Dune II SHP format is read-only and cannot be encoded".to_string(),
        )),
        ShpFormat::Wsa => Err(AmeError::UnsupportedFormat(
            "WSA animation format is read-only and cannot be encoded".to_string(),
        )),
    }
}

// ============================================================================
// Inspection, Remap, Bounding Box & RGBA Rendering Helpers
// ============================================================================

/// Computes the tight non-zero pixel bounding box `(cx, cy, cw, ch)`.
///
/// Returns `(0, 0, 0, 0)` when all pixels are transparent (`0`).
pub fn compute_tight_bbox(indices: &[u8], w: u16, h: u16) -> (u16, u16, u16, u16) {
    let wu = w as usize;
    let hu = h as usize;
    if wu == 0 || hu == 0 || indices.is_empty() {
        return (0, 0, 0, 0);
    }

    let mut min_x = wu;
    let mut min_y = hu;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut found = false;

    for y in 0..hu {
        let row_off = y.saturating_mul(wu);
        if row_off >= indices.len() {
            break;
        }
        let row_end = (row_off + wu).min(indices.len());
        let row = &indices[row_off..row_end];
        for (x, &px) in row.iter().enumerate() {
            if px != 0 {
                if !found {
                    found = true;
                    min_x = x;
                    max_x = x;
                    min_y = y;
                    max_y = y;
                } else {
                    if x < min_x {
                        min_x = x;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                    if y < min_y {
                        min_y = y;
                    }
                    if y > max_y {
                        max_y = y;
                    }
                }
            }
        }
    }

    if !found {
        (0, 0, 0, 0)
    } else {
        (
            min_x as u16,
            min_y as u16,
            (max_x - min_x + 1) as u16,
            (max_y - min_y + 1) as u16,
        )
    }
}

/// Computes the average RGB8 radar minimap color over all non-zero pixels in `indices`.
///
/// Returns `[0, 0, 0]` when no opaque pixels exist.
pub fn compute_radar_color(indices: &[u8], pal: &[[u8; 3]; 256]) -> [u8; 3] {
    let mut r_sum = 0u64;
    let mut g_sum = 0u64;
    let mut b_sum = 0u64;
    let mut count = 0u64;

    for &px in indices {
        if px != 0 {
            let [r, g, b] = pal[px as usize];
            r_sum += r as u64;
            g_sum += g as u64;
            b_sum += b as u64;
            count += 1;
        }
    }

    if count == 0 {
        return [0, 0, 0];
    }

    let half = count / 2;
    [
        ((r_sum + half) / count).min(255) as u8,
        ((g_sum + half) / count).min(255) as u8,
        ((b_sum + half) / count).min(255) as u8,
    ]
}

/// Applies a house-color remap swatch onto the classic C&C remap band (`16..=31`),
/// brightest at index `16` down to darkest at index `31`, preserving the base palette's
/// relative value curve when present.
pub fn apply_remap_to_palette(
    base_pal: &[[u8; 3]; 256],
    remap_rgb: Option<[u8; 3]>,
) -> [[u8; 3]; 256] {
    let mut out = *base_pal;
    let Some([tr, tg, tb]) = remap_rgb else {
        return out;
    };

    // Inspect base value curve across indices 16..=31 (HSV V = max channel)
    let mut base_v = [0u8; 16];
    let mut max_v = 0u8;
    for i in 0..16 {
        let [r, g, b] = base_pal[16 + i];
        let v = r.max(g).max(b);
        base_v[i] = v;
        if v > max_v {
            max_v = v;
        }
    }

    let use_base_curve = max_v >= 64 && base_v[0] > base_v[15];

    for i in 0..16 {
        let scale = if use_base_curve {
            (base_v[i] as f64 / max_v as f64).clamp(0.05, 1.0)
        } else {
            DEFAULT_REMAP_CURVE[i]
        };
        out[16 + i] = [
            ((tr as f64) * scale).round().clamp(0.0, 255.0) as u8,
            ((tg as f64) * scale).round().clamp(0.0, 255.0) as u8,
            ((tb as f64) * scale).round().clamp(0.0, 255.0) as u8,
        ];
    }

    out
}

/// Porter-Duff `source-over` compositing of 50% dark shadow `[0, 0, 0, 128]` onto `bg`.
#[inline]
fn composite_half_shadow(bg: [u8; 4]) -> [u8; 4] {
    if bg[3] == 0 {
        return [0, 0, 0, 128];
    }
    if bg[3] == 255 {
        return [bg[0] >> 1, bg[1] >> 1, bg[2] >> 1, 255];
    }
    let sa = 128.0 / 255.0;
    let da = (bg[3] as f64) / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        return [0, 0, 0, 0];
    }
    let k = (da * (1.0 - sa)) / out_a;
    [
        ((bg[0] as f64) * k).round().clamp(0.0, 255.0) as u8,
        ((bg[1] as f64) * k).round().clamp(0.0, 255.0) as u8,
        ((bg[2] as f64) * k).round().clamp(0.0, 255.0) as u8,
        (out_a * 255.0).round().clamp(0.0, 255.0) as u8,
    ]
}

#[inline]
fn blit_shadow_rgba(
    rgba: &mut [u8],
    canvas_w: usize,
    canvas_h: usize,
    frame: &ShpFrame,
    shadow_rgba: [u8; 4],
) {
    let sw = frame.cw as usize;
    let sh = frame.ch as usize;
    let ox = frame.cx as usize;
    let oy = frame.cy as usize;
    if sw == 0 || sh == 0 || frame.indices.is_empty() || ox >= canvas_w || oy >= canvas_h {
        return;
    }
    let copy_w = sw.min(canvas_w - ox);
    let copy_h = sh.min(canvas_h - oy);
    for row in 0..copy_h {
        let src_row = row * sw;
        if src_row >= frame.indices.len() {
            break;
        }
        let avail_w = copy_w.min(frame.indices.len() - src_row);
        let dst_row = (oy + row) * canvas_w + ox;
        for col in 0..avail_w {
            if frame.indices[src_row + col] != 0 {
                let p = (dst_row + col) * 4;
                rgba[p..p + 4].copy_from_slice(&shadow_rgba);
            }
        }
    }
}

#[inline]
fn blit_sprite_rgba(
    rgba: &mut [u8],
    canvas_w: usize,
    canvas_h: usize,
    frame: &ShpFrame,
    pal: &[[u8; 3]; 256],
) {
    let sw = frame.cw as usize;
    let sh = frame.ch as usize;
    let ox = frame.cx as usize;
    let oy = frame.cy as usize;
    if sw == 0 || sh == 0 || frame.indices.is_empty() || ox >= canvas_w || oy >= canvas_h {
        return;
    }
    let copy_w = sw.min(canvas_w - ox);
    let copy_h = sh.min(canvas_h - oy);
    for row in 0..copy_h {
        let src_row = row * sw;
        if src_row >= frame.indices.len() {
            break;
        }
        let avail_w = copy_w.min(frame.indices.len() - src_row);
        let dst_row = (oy + row) * canvas_w + ox;
        for col in 0..avail_w {
            let idx = frame.indices[src_row + col];
            if idx != 0 {
                let [r, g, b] = pal[idx as usize];
                let p = (dst_row + col) * 4;
                rgba[p] = r;
                rgba[p + 1] = g;
                rgba[p + 2] = b;
                rgba[p + 3] = 255;
            }
        }
    }
}

/// Renders frame `frame_idx` of `doc` into a tightly packed RGBA8888 buffer
/// (`width * height * 4` bytes) by blitting compact sub-rectangles directly onto the backdrop.
pub fn render_shp_frame_rgba(
    doc: &ShpDocument,
    frame_idx: usize,
    pal: &[[u8; 3]; 256],
    opts: &ShpRenderOptions,
) -> Vec<u8> {
    let cw = doc.width as usize;
    let ch = doc.height as usize;
    let pixel_count = cw.saturating_mul(ch);
    let eff_pal = apply_remap_to_palette(pal, opts.remap_rgb);
    let bg = if opts.transparent_zero {
        opts.bg_rgba
    } else {
        let [r, g, b] = eff_pal[0];
        [r, g, b, 255]
    };

    let mut rgba = vec![0u8; pixel_count * 4];
    if bg != [0, 0, 0, 0] {
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&bg);
        }
    }
    if frame_idx >= doc.frames.len() || cw == 0 || ch == 0 {
        return rgba;
    }

    let n = doc.frames.len();
    let paired_shadow_idx = if n >= 2 && (n & 1) == 0 && frame_idx < n / 2 {
        Some(frame_idx + n / 2)
    } else {
        None
    };
    let shadow_px_rgba = composite_half_shadow(bg);

    match opts.shadow_mode {
        ShpShadowMode::Normal => {
            blit_sprite_rgba(&mut rgba, cw, ch, &doc.frames[frame_idx], &eff_pal);
        }
        ShpShadowMode::ShadowOnly => {
            let s_frame_idx = paired_shadow_idx.unwrap_or(frame_idx);
            blit_shadow_rgba(&mut rgba, cw, ch, &doc.frames[s_frame_idx], shadow_px_rgba);
        }
        ShpShadowMode::Composite => {
            if let Some(si) = paired_shadow_idx {
                blit_shadow_rgba(&mut rgba, cw, ch, &doc.frames[si], shadow_px_rgba);
            }
            blit_sprite_rgba(&mut rgba, cw, ch, &doc.frames[frame_idx], &eff_pal);
        }
    }

    rgba
}

/// Heuristically detects whether a TS/RA2/YR SHP stores paired shadow frames in its second half
/// (even frame count `>= 2`, second half non-empty and predominantly `{0, 1}`).
pub fn detect_likely_shadows(doc: &ShpDocument) -> bool {
    if doc.format != ShpFormat::Ts {
        return false;
    }
    let n = doc.frames.len();
    if n < 2 || (n & 1) != 0 {
        return false;
    }

    let half = n / 2;
    let mut total_nonzero = 0u64;
    let mut ones_count = 0u64;

    for frame in &doc.frames[half..] {
        for &px in &frame.indices {
            if px != 0 {
                total_nonzero += 1;
                if px == 1 {
                    ones_count += 1;
                }
            }
        }
    }

    total_nonzero > 0 && (ones_count * 100 >= total_nonzero * 90)
}

/// Suggests a conventional default palette filename for an SHP sprite based on filename and game.
pub fn suggest_palette_hint(file_name: &str, game_hint: Option<&str>) -> Option<String> {
    let leaf = Path::new(file_name)
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| file_name.to_ascii_lowercase());

    if leaf.contains("icon") || leaf.contains("icnh") {
        return Some("cameo.pal".to_string());
    }
    if leaf.contains("mouse") {
        return Some("mousepal.pal".to_string());
    }
    if leaf.contains("anim")
        || leaf.contains("expl")
        || leaf.contains("smoke")
        || leaf.contains("fire")
    {
        return Some("anim.pal".to_string());
    }

    if let Some(hint) = game_hint {
        let h = hint.to_ascii_lowercase();
        if h == "td"
            || h == "ra"
            || h == "ra1"
            || h == "dune2"
            || h == "dune"
            || h.contains("tiberian dawn")
            || h.contains("red alert 1")
            || h == "red alert"
        {
            return Some("temperat.pal".to_string());
        }
    }

    Some("unittem.pal".to_string())
}

/// Builds a serializable [`ShpInfo`] descriptor from a decoded [`ShpDocument`].
pub fn build_shp_info(
    doc: &ShpDocument,
    file_size: u64,
    file_name: &str,
    game_hint: Option<&str>,
) -> ShpInfo {
    let format_label = match doc.format {
        ShpFormat::Ts => "SHP (TS / RA2 / YR)".to_string(),
        ShpFormat::Td => "SHP (TD / RA1)".to_string(),
        ShpFormat::Dune2 => "SHP (Dune II — Read-Only)".to_string(),
        ShpFormat::Wsa => "WSA (Westwood Animation — Read-Only)".to_string(),
    };
    let effective_hint = game_hint.or(match doc.format {
        ShpFormat::Td | ShpFormat::Dune2 | ShpFormat::Wsa => Some("td"),
        ShpFormat::Ts => Some("ts"),
    });

    let frames = doc
        .frames
        .iter()
        .enumerate()
        .map(|(index, f)| ShpFrameMeta {
            index,
            cx: f.cx,
            cy: f.cy,
            cw: f.cw,
            ch: f.ch,
            compression: f.compression,
            radar_color: f.radar_color,
            is_empty: f.compression == ShpFrameCompression::Empty
                || f.cw == 0
                || f.ch == 0
                || f.indices.is_empty()
                || f.indices.iter().all(|&b| b == 0),
        })
        .collect();

    ShpInfo {
        format: doc.format,
        format_label,
        read_only: matches!(doc.format, ShpFormat::Dune2 | ShpFormat::Wsa),
        width: doc.width,
        height: doc.height,
        frame_count: doc.frames.len(),
        file_size,
        has_likely_shadows: detect_likely_shadows(doc),
        suggested_palette_hint: suggest_palette_hint(file_name, effective_hint),
        frames,
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn test_palette() -> [[u8; 3]; 256] {
        let mut pal = [[0u8; 3]; 256];
        for i in 0..256 {
            pal[i] = [i as u8, ((i * 3) & 0xFF) as u8, ((255 - i) & 0xFF) as u8];
        }
        // Classic descending red remap ramp in indices 16..=31
        for k in 0..16 {
            let v = (255usize.saturating_sub(k * 15)).max(24) as u8;
            pal[16 + k] = [v, v / 8, v / 8];
        }
        pal
    }

    fn make_frame(w: u16, h: u16, indices: Vec<u8>) -> ShpFrame {
        ShpFrame::from_canvas(w, h, &indices, ShpFrameCompression::Raw, [0, 0, 0], 0, None)
    }

    fn encode_dune2_rle(pixels: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut i = 0usize;
        while i < pixels.len() {
            if pixels[i] == 0 {
                let mut run = 0usize;
                while i < pixels.len() && pixels[i] == 0 && run < 255 {
                    run += 1;
                    i += 1;
                }
                out.push(0);
                out.push(run as u8);
            } else {
                out.push(pixels[i]);
                i += 1;
            }
        }
        out
    }

    fn build_dune2_shp(v107: bool, frames: &[(u16, u8, u16, Option<&[u8]>, &[u8])]) -> Vec<u8> {
        let count = frames.len();
        let entry_size = if v107 { 4usize } else { 2usize };
        let table_bytes = (count + 1) * entry_size;
        let base = if v107 { 2usize } else { 0usize };
        let header_end = 2 + table_bytes;

        let mut blobs = Vec::with_capacity(count);
        let mut offsets = Vec::with_capacity(count + 1);
        let mut cur = header_end;

        for &(fw, fh, flags, remap, raw_pixels) in frames {
            offsets.push(cur - base);
            let rle = encode_dune2_rle(raw_pixels);
            let data_size = rle.len() as u16;
            let payload = if (flags & 0x02) != 0 {
                rle
            } else {
                compress_lcw(&rle, false)
            };

            let mut blob = Vec::new();
            let remap_bytes = match (flags & 0x04 != 0, remap) {
                (true, Some(t)) => 1 + t.len(),
                (false, Some(t)) => t.len(),
                _ => 0,
            };
            let file_size = (10 + remap_bytes + payload.len()) as u16;
            blob.extend_from_slice(&flags.to_le_bytes());
            blob.push(fh); // slices
            blob.extend_from_slice(&fw.to_le_bytes());
            blob.push(fh);
            blob.extend_from_slice(&file_size.to_le_bytes());
            blob.extend_from_slice(&data_size.to_le_bytes());
            if let Some(t) = remap {
                if (flags & 0x04) != 0 {
                    blob.push(t.len() as u8);
                }
                blob.extend_from_slice(t);
            }
            blob.extend_from_slice(&payload);
            cur += blob.len();
            blobs.push(blob);
        }
        offsets.push(cur - base);

        let mut out = Vec::with_capacity(cur);
        out.extend_from_slice(&(count as u16).to_le_bytes());
        for off in offsets {
            if v107 {
                out.extend_from_slice(&(off as u32).to_le_bytes());
            } else {
                out.extend_from_slice(&(off as u16).to_le_bytes());
            }
        }
        for b in blobs {
            out.extend_from_slice(&b);
        }
        out
    }

    #[test]
    fn format40_roundtrip_short_and_long_opcodes() {
        let len = 40_000usize;
        let mut base = vec![0x11u8; len];
        for (i, b) in base.iter_mut().enumerate() {
            *b = ((i * 17 + 3) & 0xFF) as u8;
        }
        let mut target = base.clone();
        // Short literal change + isolated zero
        target[5] ^= 0x42;
        target[7] ^= 0x19;
        // Short XOR fill (12 bytes)
        for b in &mut target[20..32] {
            *b ^= 0x5A;
        }
        // Long skip (> 127 and > 32767 boundary) + long XOR fill (400 bytes)
        for b in &mut target[33_000..33_400] {
            *b ^= 0xA5;
        }
        // Long XOR literal run (260 varying bytes)
        for k in 0..260 {
            target[34_000 + k] ^= ((k * 7 + 1) & 0xFF) as u8;
        }

        let delta = compress_format40(&base, &target);
        assert!(delta.ends_with(&[0x80, 0x00, 0x00]));
        assert!(delta.len() < 1000, "delta should be compact, got {}", delta.len());

        let mut recon = base.clone();
        decompress_format40(&delta, &mut recon).expect("decompress_format40");
        assert_eq!(recon, target);

        // Identical frames compress to just the 3-byte terminator
        let empty_delta = compress_format40(&base, &base);
        assert_eq!(empty_delta, vec![0x80, 0x00, 0x00]);
    }

    #[test]
    fn format40_rejects_truncated_and_oob_without_panic() {
        let mut dst = [0u8; 8];
        assert!(decompress_format40(&[0x00, 3], &mut dst).is_err());
        assert!(decompress_format40(&[0x05, 1, 2], &mut dst).is_err());
        assert!(decompress_format40(&[0x80, 0x01], &mut dst).is_err());
        assert!(decompress_format40(&[0x8F], &mut dst).is_err());
        assert!(decompress_format40(&[0x80, 0x10, 0x00], &mut dst).is_err());
        assert!(decompress_format40(&[0x80, 0x04, 0xC0], &mut dst).is_err());
    }

    #[test]
    fn shp_ts_rle_and_raw_roundtrip_with_trim_radar_and_empty_frame() {
        let pal = test_palette();
        let w = 24u16;
        let h = 20u16;
        let mut f0 = vec![0u8; (w * h) as usize];
        for y in 4..12 {
            for x in 6..18 {
                f0[y * w as usize + x] = if (x + y) % 5 == 0 { 0 } else { 20 };
            }
        }
        let f1 = vec![0u8; (w * h) as usize]; // empty
        let mut f2 = vec![0u8; (w * h) as usize];
        f2[0] = 99;
        f2[(h as usize - 1) * w as usize + (w as usize - 1)] = 100;

        let doc = ShpDocument {
            format: ShpFormat::Ts,
            width: w,
            height: h,
            frames: vec![make_frame(w, h, f0.clone()), make_frame(w, h, f1.clone()), make_frame(w, h, f2.clone())],
        };

        for use_rle in [true, false] {
            let encoded = encode_shp_ts(&doc, use_rle, true, true, Some(&pal)).expect("encode TS");
            let parsed = detect_and_parse_shp(&encoded).expect("detect & parse TS");
            assert_eq!(parsed.format, ShpFormat::Ts);
            assert_eq!(parsed.width, w);
            assert_eq!(parsed.height, h);
            assert_eq!(parsed.frames.len(), 3);
            assert_eq!((parsed.frames[0].cx, parsed.frames[0].cy, parsed.frames[0].cw, parsed.frames[0].ch), (6, 4, 12, 8));
            assert_eq!(parsed.frames[0].indices.len(), 12 * 8);
            assert_eq!(parsed.frames[0].expand_canvas(w, h), f0);
            assert_eq!(parsed.frames[0].pixel_at(6, 4), f0[4 * w as usize + 6]);
            assert_eq!(parsed.frames[0].pixel_at(0, 0), 0);
            assert_eq!(parsed.frames[0].radar_color, pal[20]);
            assert_eq!(parsed.frames[0].compression, if use_rle { ShpFrameCompression::RleZero } else { ShpFrameCompression::Raw });
            assert_eq!(parsed.frames[1].compression, ShpFrameCompression::Empty);
            assert!(parsed.frames[1].indices.is_empty());
            assert_eq!(parsed.frames[1].expand_canvas(w, h), f1);
            assert_eq!(parsed.frames[2].expand_canvas(w, h), f2);
        }
    }

    #[test]
    fn shp_td_xor_delta_chain_cap_and_cycle_guard() {
        let w = 32u16;
        let h = 24u16;
        let n = (w * h) as usize;
        let mut base = vec![0u8; n];
        for i in 0..n {
            base[i] = ((i * 13 + 7) % 251 + 1) as u8;
        }
        // Build 22 frames differing by 2 pixels each so XOR delta wins AND hits the 16-frame chain cap
        let mut frames = Vec::with_capacity(22);
        let mut cur = base.clone();
        for f in 0..22usize {
            if f > 0 {
                cur[(f * 19) % n] ^= 0x33;
                cur[(f * 37 + 5) % n] ^= 0x55;
            }
            frames.push(make_frame(w, h, cur.clone()));
        }
        let doc = ShpDocument {
            format: ShpFormat::Td,
            width: w,
            height: h,
            frames,
        };

        let encoded_delta = encode_shp_td(&doc, true).expect("encode TD delta");
        let encoded_lcw = encode_shp_td(&doc, false).expect("encode TD lcw");
        assert!(encoded_delta.len() < encoded_lcw.len(), "XOR delta should beat all-LCW");

        let parsed = detect_and_parse_shp(&encoded_delta).expect("detect & parse TD");
        assert_eq!(parsed.format, ShpFormat::Td);
        assert_eq!(parsed.frames.len(), 22);
        assert_eq!(parsed.frames[0].compression, ShpFrameCompression::Lcw);
        // Frame 17 must force a fresh LCW keyframe because chain cap is 16
        assert_eq!(parsed.frames[17].compression, ShpFrameCompression::Lcw);
        assert!(parsed.frames.iter().any(|f| matches!(f.compression, ShpFrameCompression::XorPrev | ShpFrameCompression::XorRef)));
        for (i, pf) in parsed.frames.iter().enumerate() {
            assert_eq!(pf.indices.len(), pf.cw as usize * pf.ch as usize);
            assert_eq!(
                pf.expand_canvas(w, h),
                doc.frames[i].expand_canvas(w, h),
                "TD frame {i} mismatch"
            );
        }

        // Verify cycle guard rejects a mutual XOR reference cycle without infinite recursion
        let mut cyclic = encoded_delta.clone();
        let off0 = read_u32_le(&cyclic, 14).unwrap() & 0x00FF_FFFF;
        let off1 = read_u32_le(&cyclic, 14 + 8).unwrap() & 0x00FF_FFFF;
        cyclic[14..18].copy_from_slice(&((0x40u32 << 24) | off0).to_le_bytes());
        cyclic[18..22].copy_from_slice(&((0x40u32 << 24) | off1).to_le_bytes());
        cyclic[22..26].copy_from_slice(&((0x40u32 << 24) | off1).to_le_bytes());
        cyclic[26..30].copy_from_slice(&((0x40u32 << 24) | off0).to_le_bytes());
        assert!(parse_shp_td(&cyclic).is_err(), "cyclic XOR reference must error");
    }

    #[test]
    fn shp_dune2_v107_and_v100_parse_and_read_only_reject() {
        let remap16: [u8; 16] = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150];
        let var_remap: [u8; 4] = [0, 77, 88, 99];
        let f0_raw = [0, 0, 1, 2, 3, 0, 0, 0, 4, 5, 0, 0]; // 4x3
        let f1_raw = [1, 2, 0, 0, 3, 0]; // 3x2

        for v107 in [true, false] {
            let bytes = build_dune2_shp(
                v107,
                &[
                    (4, 3, 0x01, Some(&remap16), &f0_raw),     // LCW + RLE + 16B remap
                    (3, 2, 0x02 | 0x04, Some(&var_remap), &f1_raw), // no-LCW RLE + var remap
                ],
            );
            let doc = detect_and_parse_shp(&bytes).expect("detect & parse Dune2");
            assert_eq!(doc.format, ShpFormat::Dune2);
            assert_eq!((doc.width, doc.height), (4, 3));
            assert_eq!(doc.frames[0].compression, ShpFrameCompression::Dune2LcwRle);
            assert_eq!(doc.frames[1].compression, ShpFrameCompression::Dune2Rle);
            assert_eq!(doc.frames[0].indices.len(), doc.frames[0].cw as usize * doc.frames[0].ch as usize);
            assert_eq!(doc.frames[1].indices.len(), doc.frames[1].cw as usize * doc.frames[1].ch as usize);
            let f0_exp = doc.frames[0].expand_canvas(4, 3);
            let f1_exp = doc.frames[1].expand_canvas(4, 3);
            assert_eq!(f0_exp[2], 10);
            assert_eq!(f0_exp[3], 20);
            assert_eq!(f0_exp[8], 40);
            assert_eq!(doc.frames[0].pixel_at(2, 0), 10);
            assert_eq!(doc.frames[0].pixel_at(0, 2), 40);
            assert_eq!(f1_exp[0], 77);
            assert_eq!(f1_exp[1], 88);
            assert_eq!(f1_exp[5], 99); // (x=1, y=1) on 4x3 canvas (1 * 4 + 1)
            assert_eq!(doc.frames[1].pixel_at(1, 1), 99);
            assert_eq!(doc.frames[1].pixel_at(3, 2), 0);

            // Must be strictly read-only
            let info = build_shp_info(&doc, bytes.len() as u64, "unit.shp", None);
            assert!(info.read_only);
            assert_eq!(info.suggested_palette_hint.as_deref(), Some("temperat.pal"));
            let err = encode_shp(&doc, ShpFormat::Dune2, true, true, false, None).unwrap_err();
            assert!(matches!(err, AmeError::UnsupportedFormat(_)));
        }
    }

    #[test]
    fn corrupt_and_random_inputs_never_panic() {
        assert!(detect_and_parse_shp(&[]).is_err());
        assert!(detect_and_parse_shp(&[0; 7]).is_err());
        assert!(detect_and_parse_shp(&[0; 64]).is_err());
        assert!(detect_and_parse_shp(b"\x89PNG\r\n\x1a\nnot_a_shp_file_at_all").is_err());
        // Truncated TS RLE frame
        let mut bad_ts = vec![0u8; 8 + 24 + 4];
        bad_ts[2..4].copy_from_slice(&4u16.to_le_bytes());
        bad_ts[4..6].copy_from_slice(&4u16.to_le_bytes());
        bad_ts[6..8].copy_from_slice(&1u16.to_le_bytes());
        bad_ts[12..14].copy_from_slice(&4u16.to_le_bytes()); // cw
        bad_ts[14..16].copy_from_slice(&4u16.to_le_bytes()); // ch
        bad_ts[16..18].copy_from_slice(&3u16.to_le_bytes()); // RLE
        bad_ts[28..32].copy_from_slice(&32u32.to_le_bytes()); // offset
        bad_ts[32..34].copy_from_slice(&99u16.to_le_bytes()); // bogus row-0 line_len
        assert!(parse_shp_ts(&bad_ts).is_err());
        let ts_diag = detect_and_parse_shp(&bad_ts).unwrap_err().to_string();
        assert!(
            ts_diag.contains("Failed to decode SHP (TS):"),
            "TS error reason must be surfaced verbatim, got: {ts_diag}"
        );

        // TS SHP with truncated trailing RLE row (row > 0) decodes gracefully
        let mut trunc_rle = vec![0u8; 8 + 24 + 4];
        trunc_rle[2..4].copy_from_slice(&4u16.to_le_bytes());
        trunc_rle[4..6].copy_from_slice(&2u16.to_le_bytes());
        trunc_rle[6..8].copy_from_slice(&1u16.to_le_bytes());
        trunc_rle[12..14].copy_from_slice(&4u16.to_le_bytes()); // cw
        trunc_rle[14..16].copy_from_slice(&2u16.to_le_bytes()); // ch = 2 rows
        trunc_rle[16..18].copy_from_slice(&3u16.to_le_bytes()); // RLE
        trunc_rle[28..32].copy_from_slice(&32u32.to_le_bytes());
        // Row 0 valid (len = 4: [4, 0, 7, 8]); row 1 missing (EOF)
        trunc_rle[32..36].copy_from_slice(&[4, 0, 7, 8]);
        let parsed_trunc = parse_shp_ts(&trunc_rle).expect("graceful trailing RLE truncation");
        assert_eq!(parsed_trunc.frames[0].pixel_at(0, 0), 7);
        assert_eq!(parsed_trunc.frames[0].pixel_at(1, 0), 8);
        assert_eq!(parsed_trunc.frames[0].pixel_at(0, 1), 0);

        // TS SHP with slightly truncated raw trailing bytes (>= 1 row present) decodes gracefully
        let mut trunc_raw = vec![0u8; 8 + 24 + 6];
        trunc_raw[2..4].copy_from_slice(&4u16.to_le_bytes());
        trunc_raw[4..6].copy_from_slice(&2u16.to_le_bytes());
        trunc_raw[6..8].copy_from_slice(&1u16.to_le_bytes());
        trunc_raw[12..14].copy_from_slice(&4u16.to_le_bytes());
        trunc_raw[14..16].copy_from_slice(&2u16.to_le_bytes());
        trunc_raw[16..18].copy_from_slice(&1u16.to_le_bytes()); // Raw
        trunc_raw[28..32].copy_from_slice(&32u32.to_le_bytes());
        trunc_raw[32..38].copy_from_slice(&[11, 12, 13, 14, 15, 16]);
        let parsed_raw = parse_shp_ts(&trunc_raw).expect("graceful trailing raw truncation");
        assert_eq!(parsed_raw.frames[0].pixel_at(3, 0), 14);
        assert_eq!(parsed_raw.frames[0].pixel_at(1, 1), 16);
        assert_eq!(parsed_raw.frames[0].pixel_at(2, 1), 0);

        // All-past-EOF offset table still fails cleanly
        let mut oob_ts = vec![0u8; 8 + 24];
        oob_ts[2..4].copy_from_slice(&4u16.to_le_bytes());
        oob_ts[4..6].copy_from_slice(&4u16.to_le_bytes());
        oob_ts[6..8].copy_from_slice(&1u16.to_le_bytes());
        oob_ts[12..14].copy_from_slice(&4u16.to_le_bytes());
        oob_ts[14..16].copy_from_slice(&4u16.to_le_bytes());
        oob_ts[28..32].copy_from_slice(&999u32.to_le_bytes());
        assert!(parse_shp_ts(&oob_ts).is_err());
    }

    #[test]
    fn shp_ts_sparse_large_canvas_3000_frames_compact_storage() {
        let pal = test_palette();
        let w = 640u16;
        let h = 480u16;
        let half = 1500usize;
        let total = half * 2; // 3,000 frames => 921.6 MiB logical canvas

        let sprite_sub = vec![20u8; 16 * 16];
        let shadow_sub = vec![1u8; 16 * 16];
        let mut frames = Vec::with_capacity(total);
        for i in 0..half {
            let cx = 200 + (i % 64) as u16;
            let cy = 180 + (i % 32) as u16;
            frames.push(ShpFrame {
                cx,
                cy,
                cw: 16,
                ch: 16,
                compression: ShpFrameCompression::RleZero,
                radar_color: pal[20],
                flags: 3,
                ref_frame: None,
                indices: sprite_sub.clone(),
            });
        }
        for i in 0..half {
            let cx = 216 + (i % 64) as u16;
            let cy = 190 + (i % 32) as u16;
            frames.push(ShpFrame {
                cx,
                cy,
                cw: 16,
                ch: 16,
                compression: ShpFrameCompression::RleZero,
                radar_color: [0, 0, 0],
                flags: 3,
                ref_frame: None,
                indices: shadow_sub.clone(),
            });
        }

        let doc = ShpDocument {
            format: ShpFormat::Ts,
            width: w,
            height: h,
            frames,
        };
        assert_eq!(doc.storage_bytes(), total * 16 * 16);
        assert!(doc.storage_bytes() < 1024 * 1024);

        let encoded = encode_shp_ts(&doc, true, true, false, None).expect("encode 3000-frame TS");
        let parsed = detect_and_parse_shp(&encoded).expect("parse 3000-frame TS");
        assert_eq!(parsed.format, ShpFormat::Ts);
        assert_eq!((parsed.width, parsed.height), (640, 480));
        assert_eq!(parsed.frames.len(), total);
        assert_eq!(parsed.storage_bytes(), total * 16 * 16);
        assert!(detect_likely_shadows(&parsed));

        // Check Composite render places sprite & shadow at exact logical coordinates
        let rgba = render_shp_frame_rgba(
            &parsed,
            5,
            &pal,
            &ShpRenderOptions {
                transparent_zero: true,
                remap_rgb: None,
                shadow_mode: ShpShadowMode::Composite,
                bg_rgba: [0, 0, 0, 0],
            },
        );
        let sp_off = (185usize * 640 + 205) * 4;
        assert_eq!(
            &rgba[sp_off..sp_off + 4],
            &[pal[20][0], pal[20][1], pal[20][2], 255]
        );
        let sh_off = (195usize * 640 + 225) * 4;
        assert_eq!(&rgba[sh_off..sh_off + 4], &[0, 0, 0, 128]);
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);

        // Verify ShpFrame::empty / set_from_canvas roundtrip
        let mut f = ShpFrame::empty([1, 2, 3]);
        assert_eq!(f.storage_bytes(), 0);
        let mut canvas = vec![0u8; 10 * 8];
        canvas[2 * 10 + 3] = 42;
        f.set_from_canvas(10, 8, &canvas);
        assert_eq!((f.cx, f.cy, f.cw, f.ch), (3, 2, 1, 1));
        assert_eq!(f.compression, ShpFrameCompression::Raw);
        assert_eq!(f.pixel_at(3, 2), 42);
        assert_eq!(f.expand_canvas(10, 8), canvas);
        f.set_from_canvas(10, 8, &[0u8; 10 * 8]);
        assert_eq!(f.compression, ShpFrameCompression::Empty);
        assert_eq!(f.storage_bytes(), 0);
    }

    #[test]
    fn remap_shadow_detection_rendering_and_palette_hints() {
        let pal = test_palette();
        let remapped = apply_remap_to_palette(&pal, Some([36, 120, 255]));
        assert_eq!(remapped[15], pal[15]);
        assert_eq!(remapped[32], pal[32]);
        assert!(remapped[16][2] > remapped[31][2], "index 16 must be brighter than 31");
        assert!(remapped[16][2] > remapped[16][0], "blue swatch must dominate R channel");

        // 2-frame TS doc: frame 0 sprite pixel at (0,0), frame 1 shadow (index 1) at (1,0) & (0,0)
        let doc = ShpDocument {
            format: ShpFormat::Ts,
            width: 2,
            height: 2,
            frames: vec![
                make_frame(2, 2, vec![16, 0, 0, 0]),
                make_frame(2, 2, vec![1, 1, 0, 0]),
            ],
        };
        assert!(detect_likely_shadows(&doc));

        let rgba_comp = render_shp_frame_rgba(
            &doc,
            0,
            &pal,
            &ShpRenderOptions {
                transparent_zero: true,
                remap_rgb: Some([0, 200, 0]),
                shadow_mode: ShpShadowMode::Composite,
                bg_rgba: [0, 0, 0, 0],
            },
        );
        // (0,0): opaque remapped sprite overrides shadow
        assert_eq!(&rgba_comp[0..4], &[0, 200, 0, 255]);
        // (1,0): 50% dark shadow over transparent background
        assert_eq!(&rgba_comp[4..8], &[0, 0, 0, 128]);
        // (0,1): untouched transparent background
        assert_eq!(&rgba_comp[8..12], &[0, 0, 0, 0]);

        let rgba_shadow = render_shp_frame_rgba(
            &doc,
            0,
            &pal,
            &ShpRenderOptions {
                transparent_zero: true,
                remap_rgb: None,
                shadow_mode: ShpShadowMode::ShadowOnly,
                bg_rgba: [100, 200, 50, 255],
            },
        );
        assert_eq!(&rgba_shadow[0..4], &[50, 100, 25, 255]);
        assert_eq!(&rgba_shadow[8..12], &[100, 200, 50, 255]);

        assert_eq!(suggest_palette_hint("e1icon.shp", Some("ra2")).as_deref(), Some("cameo.pal"));
        assert_eq!(suggest_palette_hint("MOUSE.SHP", Some("ts")).as_deref(), Some("mousepal.pal"));
        assert_eq!(suggest_palette_hint("bigexpl1.shp", Some("yr")).as_deref(), Some("anim.pal"));
        assert_eq!(suggest_palette_hint("gtnk.shp", Some("ra2")).as_deref(), Some("unittem.pal"));
        assert_eq!(suggest_palette_hint("mtnk.shp", Some("ra1")).as_deref(), Some("temperat.pal"));
    }
}
