//! Pure-Rust exact GIF89a indexed animation encoder with SHP sprite compositing helpers.
//!
//! Produces standard GIF89a streams with a 256-color Global Color Table, optional
//! `NETSCAPE2.0` looping application extension, per-frame Graphic Control Extensions
//! (delay, disposal method, optional transparency index), and variable-width LSB-first
//! LZW compression (minimum code size 8, dictionary reset via Clear code at 4096).

use crate::error::{AmeError, AmeResult};
use crate::media::shp::{apply_remap_to_palette, ShpDocument, ShpFrame, ShpShadowMode};

const LZW_MIN_CODE_SIZE: u8 = 8;
const LZW_CLEAR_CODE: u16 = 256;
const LZW_EOI_CODE: u16 = 257;
const LZW_FIRST_CODE: u16 = 258;
const LZW_MAX_CODES: u16 = 4096;
/// Open-addressing hash table capacity (power of two > 2x `LZW_MAX_CODES` for low load factor).
const HASH_CAP: usize = 8192;
const HASH_MASK: usize = HASH_CAP - 1;

/// Single indexed frame passed to [`encode_gif89a_indexed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GifIndexedFrame {
    /// Row-major palette indices (`len == width as usize * height as usize`).
    pub indices: Vec<u8>,
    /// Frame display delay in centiseconds (`1/100` s).
    pub delay_cs: u16,
    /// GIF89a disposal method (`0` = unspecified, `1` = keep, `2` = restore background, `3` = restore previous).
    pub disposal: u8,
}

/// LSB-first bit packer writing GIF data sub-blocks of up to 255 bytes each.
struct GifSubBlockBitWriter<'a> {
    out: &'a mut Vec<u8>,
    sub_block: [u8; 255],
    sub_len: usize,
    bit_buf: u32,
    bit_count: u8,
}

impl<'a> GifSubBlockBitWriter<'a> {
    fn new(out: &'a mut Vec<u8>) -> Self {
        Self {
            out,
            sub_block: [0u8; 255],
            sub_len: 0,
            bit_buf: 0,
            bit_count: 0,
        }
    }

    #[inline]
    fn push_byte(&mut self, b: u8) {
        self.sub_block[self.sub_len] = b;
        self.sub_len += 1;
        if self.sub_len == 255 {
            self.flush_sub_block();
        }
    }

    #[inline]
    fn flush_sub_block(&mut self) {
        if self.sub_len > 0 {
            self.out.push(self.sub_len as u8);
            self.out.extend_from_slice(&self.sub_block[..self.sub_len]);
            self.sub_len = 0;
        }
    }

    #[inline]
    fn write_code(&mut self, code: u16, code_size: u8) {
        self.bit_buf |= (code as u32) << self.bit_count;
        self.bit_count += code_size;
        while self.bit_count >= 8 {
            self.push_byte((self.bit_buf & 0xFF) as u8);
            self.bit_buf >>= 8;
            self.bit_count -= 8;
        }
    }

    fn finish(mut self) {
        if self.bit_count > 0 {
            self.push_byte((self.bit_buf & 0xFF) as u8);
            self.bit_buf = 0;
            self.bit_count = 0;
        }
        self.flush_sub_block();
        // Zero-length block terminator
        self.out.push(0x00);
    }
}

/// Fast generation-stamped open-addressing dictionary for GIF LZW (`(prefix, byte) -> code`).
struct LzwDict {
    keys: Vec<u32>,
    vals: Vec<u16>,
    stamps: Vec<u32>,
    stamp_gen: u32,
}

impl LzwDict {
    fn new() -> Self {
        Self {
            keys: vec![0u32; HASH_CAP],
            vals: vec![0u16; HASH_CAP],
            stamps: vec![0u32; HASH_CAP],
            stamp_gen: 1,
        }
    }

    #[inline]
    fn reset(&mut self) {
        self.stamp_gen = self.stamp_gen.wrapping_add(1);
        if self.stamp_gen == 0 {
            self.stamps.fill(0);
            self.stamp_gen = 1;
        }
    }

    #[inline]
    fn slot_hash(key: u32) -> usize {
        ((key.wrapping_mul(2_654_435_761)) >> (32 - 13)) as usize & HASH_MASK
    }

    #[inline]
    fn find(&self, key: u32) -> Option<u16> {
        let mut idx = Self::slot_hash(key);
        loop {
            if self.stamps[idx] != self.stamp_gen {
                return None;
            }
            if self.keys[idx] == key {
                return Some(self.vals[idx]);
            }
            idx = (idx + 1) & HASH_MASK;
        }
    }

    #[inline]
    fn insert(&mut self, key: u32, code: u16) {
        let mut idx = Self::slot_hash(key);
        while self.stamps[idx] == self.stamp_gen {
            idx = (idx + 1) & HASH_MASK;
        }
        self.stamps[idx] = self.stamp_gen;
        self.keys[idx] = key;
        self.vals[idx] = code;
    }
}

fn write_lzw_image_data(out: &mut Vec<u8>, indices: &[u8], dict: &mut LzwDict) {
    out.push(LZW_MIN_CODE_SIZE);
    let mut bw = GifSubBlockBitWriter::new(out);

    dict.reset();
    let mut code_size: u8 = LZW_MIN_CODE_SIZE + 1; // 9 bits
    let mut next_code: u16 = LZW_FIRST_CODE; // 258
    bw.write_code(LZW_CLEAR_CODE, code_size);

    if let Some(&first) = indices.first() {
        let mut prefix = first as u16;
        for &sym in &indices[1..] {
            let key = ((prefix as u32) << 8) | (sym as u32);
            if let Some(found) = dict.find(key) {
                prefix = found;
            } else {
                bw.write_code(prefix, code_size);
                if next_code < LZW_MAX_CODES {
                    dict.insert(key, next_code);
                    next_code += 1;
                    // GIF89a step: decoder stays 1 code behind the encoder on dictionary growth,
                    // so bump width once next_code strictly exceeds (1 << code_size).
                    if next_code > (1u16 << code_size) && code_size < 12 {
                        code_size += 1;
                    }
                } else {
                    bw.write_code(LZW_CLEAR_CODE, code_size);
                    dict.reset();
                    code_size = LZW_MIN_CODE_SIZE + 1;
                    next_code = LZW_FIRST_CODE;
                }
                prefix = sym as u16;
            }
        }
        bw.write_code(prefix, code_size);
    }

    bw.write_code(LZW_EOI_CODE, code_size);
    bw.finish();
}

/// Encodes one or more 8-bit indexed frames into a standards-compliant GIF89a byte stream
/// using a 256-color Global Color Table.
pub fn encode_gif89a_indexed(
    width: u16,
    height: u16,
    palette: &[[u8; 3]; 256],
    transparent_index: Option<u8>,
    loop_count: Option<u16>,
    frames: &[GifIndexedFrame],
) -> AmeResult<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(AmeError::DecodeError(
            "Cannot encode GIF89a with zero width or height".to_string(),
        ));
    }
    if frames.is_empty() {
        return Err(AmeError::DecodeError(
            "Cannot encode GIF89a with zero frames".to_string(),
        ));
    }

    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| AmeError::DecodeError("GIF89a frame pixel count overflow".to_string()))?;

    for (i, frame) in frames.iter().enumerate() {
        if frame.indices.len() != expected_len {
            return Err(AmeError::DecodeError(format!(
                "GIF frame {i} index buffer length {} does not match {}x{} ({expected_len})",
                frame.indices.len(),
                width,
                height
            )));
        }
    }

    let est_size = 820 + frames.len().saturating_mul((expected_len / 2).max(32));
    let mut out = Vec::with_capacity(est_size);

    // Header (6 bytes)
    out.extend_from_slice(b"GIF89a");

    // Logical Screen Descriptor (7 bytes): GCT present (0x80), 8-bit res (0x70), 256 colors (0x07)
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.push(0xF7);
    out.push(transparent_index.unwrap_or(0));
    out.push(0x00);

    // Global Color Table (256 * 3 = 768 bytes)
    for &[r, g, b] in palette {
        out.push(r);
        out.push(g);
        out.push(b);
    }

    // Optional NETSCAPE2.0 looping application extension (0 = infinite)
    if let Some(loops) = loop_count {
        out.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        out.extend_from_slice(b"NETSCAPE2.0");
        out.extend_from_slice(&[0x03, 0x01]);
        out.extend_from_slice(&loops.to_le_bytes());
        out.push(0x00);
    }

    let mut dict = LzwDict::new();
    let transp_flag = if transparent_index.is_some() { 0x01u8 } else { 0x00u8 };
    let transp_byte = transparent_index.unwrap_or(0);

    for frame in frames {
        // Graphic Control Extension (8 bytes)
        let packed = ((frame.disposal & 0x07) << 2) | transp_flag;
        out.extend_from_slice(&[0x21, 0xF9, 0x04, packed]);
        out.extend_from_slice(&frame.delay_cs.to_le_bytes());
        out.push(transp_byte);
        out.push(0x00);

        // Image Descriptor (10 bytes): full canvas, no local color table, non-interlaced
        out.push(0x2C);
        out.extend_from_slice(&0u16.to_le_bytes()); // left
        out.extend_from_slice(&0u16.to_le_bytes()); // top
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.push(0x00);

        write_lzw_image_data(&mut out, &frame.indices, &mut dict);
    }

    // GIF trailer
    out.push(0x3B);
    Ok(out)
}

fn find_darkest_opaque_index(pal: &[[u8; 3]; 256]) -> u8 {
    let mut best_idx = 1u8;
    let mut best_luma = u32::MAX;
    for i in 1..256usize {
        let [r, g, b] = pal[i];
        let luma = 299 * (r as u32) + 587 * (g as u32) + 114 * (b as u32);
        if luma < best_luma {
            best_luma = luma;
            best_idx = i as u8;
            if luma == 0 {
                break;
            }
        }
    }
    best_idx
}

fn find_or_allocate_shadow_slot(
    pal: &mut [[u8; 3]; 256],
    shadow_rgb: [u8; 3],
    used: &[bool; 256],
) -> u8 {
    // Exact existing color match in 1..=255
    for i in 1..256usize {
        if pal[i] == shadow_rgb {
            return i as u8;
        }
    }
    // Unused slot in 1..=255 (assign exact 50% blended shadow RGB losslessly)
    for i in (1..256usize).rev() {
        if !used[i] {
            pal[i] = shadow_rgb;
            return i as u8;
        }
    }
    // All 255 sprite indices are occupied: pick nearest RGB entry in 1..=255
    let mut best_idx = 1u8;
    let mut best_dist = u32::MAX;
    for i in 1..256usize {
        let dr = pal[i][0] as i32 - shadow_rgb[0] as i32;
        let dg = pal[i][1] as i32 - shadow_rgb[1] as i32;
        let db = pal[i][2] as i32 - shadow_rgb[2] as i32;
        let d = (dr * dr + dg * dg + db * db) as u32;
        if d < best_dist {
            best_dist = d;
            best_idx = i as u8;
        }
    }
    best_idx
}

#[inline]
fn blit_shadow_subrect_indexed(
    dst: &mut [u8],
    canvas_w: usize,
    canvas_h: usize,
    frame: &ShpFrame,
    transparent_bg: bool,
    darkest_idx: u8,
    solid_shadow_idx: u8,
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
        let y = oy + row;
        let dst_row = y * canvas_w;
        for col in 0..avail_w {
            if frame.indices[src_row + col] != 0 {
                let x = ox + col;
                if transparent_bg {
                    if ((x + y) & 1) == 0 {
                        dst[dst_row + x] = darkest_idx;
                    }
                } else {
                    dst[dst_row + x] = solid_shadow_idx;
                }
            }
        }
    }
}

#[inline]
fn blit_sprite_subrect_indexed(
    dst: &mut [u8],
    canvas_w: usize,
    canvas_h: usize,
    frame: &ShpFrame,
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
            let sp = frame.indices[src_row + col];
            if sp != 0 {
                dst[dst_row + col] = sp;
            }
        }
    }
}

/// Encodes selected frames of an [`ShpDocument`] into a GIF89a image / animation.
///
/// Supports single-frame, range, or full-sequence export with optional house remap,
/// transparent or solid background, and `Normal` / `ShadowOnly` / `Composite` modes:
/// - With `transparent_bg == true`, shadows render as a 50% checkerboard dither using the
///   darkest opaque palette entry (preserving exact binary GIF transparency).
/// - With `transparent_bg == false`, shadows blend 50% toward black over `bg_rgb` using an
///   exact palette slot (reusing an existing match or allocating an unused index in `1..=255`).
#[allow(clippy::too_many_arguments)]
pub fn encode_gif_from_shp_frames(
    doc: &ShpDocument,
    frame_indices: &[usize],
    pal: &[[u8; 3]; 256],
    fps: u16,
    loop_count: Option<u16>,
    remap_rgb: Option<[u8; 3]>,
    shadow_mode: ShpShadowMode,
    transparent_bg: bool,
    bg_rgb: [u8; 3],
) -> AmeResult<Vec<u8>> {
    if doc.width == 0 || doc.height == 0 {
        return Err(AmeError::DecodeError(
            "Cannot export GIF from SHP with zero dimensions".to_string(),
        ));
    }
    if frame_indices.is_empty() {
        return Err(AmeError::DecodeError(
            "No SHP frames selected for GIF export".to_string(),
        ));
    }
    for &fi in frame_indices {
        if fi >= doc.frames.len() {
            return Err(AmeError::DecodeError(format!(
                "SHP frame index {fi} out of range (frame count {})",
                doc.frames.len()
            )));
        }
    }

    let w = doc.width as usize;
    let h = doc.height as usize;
    let pixel_count = w
        .checked_mul(h)
        .ok_or_else(|| AmeError::DecodeError("SHP GIF pixel count overflow".to_string()))?;
    let total_frames = doc.frames.len();
    let delay_cs = if fps == 0 {
        10
    } else {
        ((100.0 / fps as f64).round() as u16).max(2)
    };

    let mut out_pal = apply_remap_to_palette(pal, remap_rgb);
    let darkest_idx = find_darkest_opaque_index(&out_pal);

    let (transparent_index, disposal, solid_shadow_idx) = if transparent_bg {
        (Some(0u8), 2u8, darkest_idx)
    } else {
        out_pal[0] = bg_rgb;
        let slot = if shadow_mode == ShpShadowMode::Normal {
            darkest_idx
        } else {
            let mut used = [false; 256];
            used[0] = true;
            if shadow_mode == ShpShadowMode::Composite {
                for &fi in frame_indices {
                    for &px in &doc.frames[fi].indices {
                        used[px as usize] = true;
                    }
                }
            }
            let shadow_rgb = [bg_rgb[0] >> 1, bg_rgb[1] >> 1, bg_rgb[2] >> 1];
            find_or_allocate_shadow_slot(&mut out_pal, shadow_rgb, &used)
        };
        (None, 1u8, slot)
    };

    let mut gif_frames = Vec::with_capacity(frame_indices.len());
    for &fi in frame_indices {
        let paired_shadow = if total_frames >= 2 && (total_frames & 1) == 0 && fi < total_frames / 2
        {
            Some(fi + total_frames / 2)
        } else {
            None
        };

        let indices = match shadow_mode {
            ShpShadowMode::Normal => doc.frames[fi].expand_canvas(doc.width, doc.height),
            ShpShadowMode::ShadowOnly => {
                let s_idx = paired_shadow.unwrap_or(fi);
                let mut buf = vec![0u8; pixel_count];
                blit_shadow_subrect_indexed(
                    &mut buf,
                    w,
                    h,
                    &doc.frames[s_idx],
                    transparent_bg,
                    darkest_idx,
                    solid_shadow_idx,
                );
                buf
            }
            ShpShadowMode::Composite => {
                let mut buf = vec![0u8; pixel_count];
                if let Some(si) = paired_shadow {
                    blit_shadow_subrect_indexed(
                        &mut buf,
                        w,
                        h,
                        &doc.frames[si],
                        transparent_bg,
                        darkest_idx,
                        solid_shadow_idx,
                    );
                }
                blit_sprite_subrect_indexed(&mut buf, w, h, &doc.frames[fi]);
                buf
            }
        };

        gif_frames.push(GifIndexedFrame {
            indices,
            delay_cs,
            disposal,
        });
    }

    encode_gif89a_indexed(
        doc.width,
        doc.height,
        &out_pal,
        transparent_index,
        loop_count,
        &gif_frames,
    )
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use image::codecs::gif::GifDecoder;
    use image::AnimationDecoder;

    use super::*;
    use crate::media::shp::{ShpFormat, ShpFrameCompression};

    fn sample_palette() -> [[u8; 3]; 256] {
        let mut pal = [[0u8; 3]; 256];
        for i in 0..256 {
            pal[i] = [
                ((i * 5) & 0xFF) as u8,
                ((i * 11 + 17) & 0xFF) as u8,
                ((i * 19 + 43) & 0xFF) as u8,
            ];
        }
        pal[0] = [255, 0, 255];
        pal[1] = [0, 0, 0];
        for k in 0..16 {
            let v = (255usize.saturating_sub(k * 15)).max(16) as u8;
            pal[16 + k] = [v, 0, 0];
        }
        pal
    }

    #[test]
    fn gif89a_single_and_multi_frame_roundtrip_via_image_decoder() {
        let pal = sample_palette();
        let w = 16u16;
        let h = 12u16;
        let mut f0 = vec![0u8; (w * h) as usize];
        let mut f1 = vec![0u8; (w * h) as usize];
        for i in 0..f0.len() {
            f0[i] = if i % 4 == 0 { 0 } else { ((i % 200) + 1) as u8 };
            f1[i] = if i % 3 == 0 { 0 } else { 16 + (i % 16) as u8 };
        }

        let gif = encode_gif89a_indexed(
            w,
            h,
            &pal,
            Some(0),
            Some(0),
            &[
                GifIndexedFrame {
                    indices: f0.clone(),
                    delay_cs: 10,
                    disposal: 2,
                },
                GifIndexedFrame {
                    indices: f1.clone(),
                    delay_cs: 20,
                    disposal: 2,
                },
            ],
        )
        .expect("encode gif89a");

        assert_eq!(&gif[0..6], b"GIF89a");
        assert_eq!(*gif.last().unwrap(), 0x3B);
        assert!(gif.windows(11).any(|win| win == b"NETSCAPE2.0"));

        let dec = GifDecoder::new(Cursor::new(gif.as_slice())).expect("open gif decoder");
        let frames = dec.into_frames().collect_frames().expect("decode gif frames");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].buffer().dimensions(), (w as u32, h as u32));

        for y in 0..h {
            for x in 0..w {
                let idx0 = f0[(y * w + x) as usize];
                let px0 = frames[0].buffer().get_pixel(x as u32, y as u32).0;
                if idx0 == 0 {
                    assert_eq!(px0[3], 0);
                } else {
                    assert_eq!(px0, [pal[idx0 as usize][0], pal[idx0 as usize][1], pal[idx0 as usize][2], 255]);
                }

                let idx1 = f1[(y * w + x) as usize];
                let px1 = frames[1].buffer().get_pixel(x as u32, y as u32).0;
                if idx1 == 0 {
                    assert_eq!(px1[3], 0);
                } else {
                    assert_eq!(px1, [pal[idx1 as usize][0], pal[idx1 as usize][1], pal[idx1 as usize][2], 255]);
                }
            }
        }
    }

    #[test]
    fn gif89a_lzw_handles_code_width_growth_and_4096_clear_reset() {
        let pal = sample_palette();
        // High-entropy 128x128 frame (16,384 pixels) forces LZW through 9->10->11->12 bits & multiple Clear resets
        let w = 128u16;
        let h = 128u16;
        let mut state = 0x1234_5678u32;
        let mut pixels = vec![0u8; (w as usize) * (h as usize)];
        for px in &mut pixels {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *px = ((state >> 24) as u8).max(1);
        }

        let gif = encode_gif89a_indexed(
            w,
            h,
            &pal,
            None,
            None,
            &[GifIndexedFrame {
                indices: pixels.clone(),
                delay_cs: 7,
                disposal: 1,
            }],
        )
        .expect("encode large noisy gif");

        let dec = GifDecoder::new(Cursor::new(gif.as_slice())).expect("open large gif");
        let frames = dec.into_frames().collect_frames().expect("decode large gif");
        assert_eq!(frames.len(), 1);
        for y in 0..h {
            for x in 0..w {
                let idx = pixels[(y as usize) * (w as usize) + (x as usize)] as usize;
                let got = frames[0].buffer().get_pixel(x as u32, y as u32).0;
                assert_eq!(got, [pal[idx][0], pal[idx][1], pal[idx][2], 255]);
            }
        }
    }

    #[test]
    fn gif_from_shp_frames_composite_transparent_and_solid_shadow() {
        let pal = sample_palette();
        // Compact sub-rect frames with non-zero (cx, cy) offsets inside a 6x4 canvas
        let mut sp_canvas = vec![0u8; 6 * 4];
        sp_canvas[1 * 6 + 2] = 16; // sprite at (2, 1)
        let mut sh_canvas = vec![0u8; 6 * 4];
        for (sx, sy) in [(2, 1), (3, 1), (4, 1), (2, 2), (3, 2)] {
            sh_canvas[sy * 6 + sx] = 1;
        }
        let f_sp = ShpFrame::from_canvas(6, 4, &sp_canvas, ShpFrameCompression::Raw, [0, 0, 0], 1, None);
        let f_sh = ShpFrame::from_canvas(6, 4, &sh_canvas, ShpFrameCompression::Raw, [0, 0, 0], 1, None);
        assert_eq!((f_sp.cx, f_sp.cy, f_sp.cw, f_sp.ch), (2, 1, 1, 1));
        assert_eq!((f_sh.cx, f_sh.cy, f_sh.cw, f_sh.ch), (2, 1, 3, 2));

        let doc = ShpDocument {
            format: ShpFormat::Ts,
            width: 6,
            height: 4,
            frames: vec![f_sp, f_sh],
        };

        // Transparent background + Composite => canvas-aligned 50% checkerboard dither shadow
        let gif_t = encode_gif_from_shp_frames(
            &doc,
            &[0],
            &pal,
            15,
            Some(0),
            Some([0, 220, 40]),
            ShpShadowMode::Composite,
            true,
            [0, 0, 0],
        )
        .expect("encode transparent composite gif");
        let dec_t = GifDecoder::new(Cursor::new(gif_t.as_slice())).expect("decode transparent gif");
        let f_t = dec_t.into_frames().collect_frames().expect("frames");
        let img_t = f_t[0].buffer();
        assert_eq!(img_t.get_pixel(2, 1).0, [0, 220, 40, 255]); // remapped sprite at (2, 1)
        assert_eq!(img_t.get_pixel(3, 1).0, [0, 0, 0, 255]); // (3+1)=4 even -> darkest entry
        assert_eq!(img_t.get_pixel(4, 1).0[3], 0); // (4+1)=5 odd -> transparent checkerboard hole
        assert_eq!(img_t.get_pixel(2, 2).0, [0, 0, 0, 255]); // (2+2)=4 even -> darkest entry
        assert_eq!(img_t.get_pixel(3, 2).0[3], 0); // (3+2)=5 odd -> transparent hole
        assert_eq!(img_t.get_pixel(0, 0).0[3], 0); // outside sub-rect -> transparent

        // Solid background + Composite => exact 50% blended shadow over bg_rgb
        let gif_s = encode_gif_from_shp_frames(
            &doc,
            &[0],
            &pal,
            10,
            None,
            None,
            ShpShadowMode::Composite,
            false,
            [80, 120, 200],
        )
        .expect("encode solid composite gif");
        let dec_s = GifDecoder::new(Cursor::new(gif_s.as_slice())).expect("decode solid gif");
        let f_s = dec_s.into_frames().collect_frames().expect("frames");
        let img_s = f_s[0].buffer();
        assert_eq!(img_s.get_pixel(3, 1).0, [40, 60, 100, 255]); // 50% shadow over [80, 120, 200]
        assert_eq!(img_s.get_pixel(5, 0).0, [80, 120, 200, 255]); // solid background outside sub-rect
    }

    #[test]
    fn gif89a_rejects_invalid_inputs() {
        let pal = sample_palette();
        assert!(encode_gif89a_indexed(0, 4, &pal, None, None, &[]).is_err());
        assert!(encode_gif89a_indexed(4, 4, &pal, None, None, &[]).is_err());
        assert!(encode_gif89a_indexed(
            4,
            4,
            &pal,
            None,
            None,
            &[GifIndexedFrame {
                indices: vec![0; 10],
                delay_cs: 10,
                disposal: 1,
            }]
        )
        .is_err());
    }
}
