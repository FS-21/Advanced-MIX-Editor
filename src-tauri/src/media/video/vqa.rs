//! Pure-Rust Westwood VQA (v1/v2 8-bit Paletted & v3 15-bit Hi-Color) decoder and
//! multi-threaded encoder with Westwood LCW, SND0 PCM, SND1 WS-ADPCM, and SND2 IMA-ADPCM.

use std::io::{Cursor, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::Mutex;

use crate::error::{AmeError, AmeResult};
use crate::media::audio::ima::ImaState;
use crate::media::audio::{resample_interleaved_i16, DecodedAudio};
use crate::media::video::lcw::{compress_lcw_into, decompress_lcw, LcwScratch};
use crate::media::video::{
    apply_pcm_volume_gain, BatchProgress, VideoAudioTrackInfo, VideoByteSource,
    VideoConvertOptions, VideoInfo, VideoRateControl, VideoSourceReader,
};

const MAX_VQA_DIM: u32 = 4096;
const VQHD_SIZE: usize = 42;

const WS_STEP_2BIT: [i32; 4] = [-2, -1, 0, 1];
const WS_STEP_4BIT: [i32; 16] = [
    -9, -8, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 8,
];

/// 4x4 Bayer ordered dithering matrix normalized around zero (`-8..=+7`).
const BAYER_4X4: [[i32; 4]; 4] = [
    [-8, 0, -6, 2],
    [4, -4, 6, -2],
    [-5, 3, -7, 1],
    [7, -1, 5, -3],
];

#[derive(Debug, Clone)]
struct VqaHeader {
    version: u16,
    flags: u16,
    num_frames: u16,
    width: u16,
    height: u16,
    block_w: u8,
    block_h: u8,
    fps: u8,
    group_size: u8,
    sample_rate: u16,
    channels: u8,
    bits_per_sample: u8,
    is_hicolor: bool,
}

#[derive(Debug, Clone, Copy)]
enum AudioChunkKind {
    Snd0,
    Snd1,
    Snd2,
}

#[derive(Debug, Clone)]
struct ByteSlice {
    start: u64,
    len: u32,
}

#[derive(Debug, Clone)]
struct FrameRecord {
    /// Optional top-level `VQFL` codebook update chunks preceding this frame.
    vqfl_chunks: Vec<ByteSlice>,
    /// The `VQFR` or `VQFK` video frame chunk body.
    vqfr_chunk: ByteSlice,
}

#[derive(Debug, Clone)]
struct AudioChunkRef {
    kind: AudioChunkKind,
    slice: ByteSlice,
}

#[derive(Debug, Clone)]
struct ParsedVqaIndex {
    header: VqaHeader,
    frames: Vec<FrameRecord>,
    audio_chunks: Vec<AudioChunkRef>,
    audio_codec_label: Option<&'static str>,
    is_truncated: bool,
}

/// Pure-Rust stateful VQA decoder supporting v1/v2 8-bit and v3 15-bit Hi-Color archives,
/// streaming frames and audio on demand from a [`VideoByteSource`].
pub struct VqaDecoder {
    source: VideoByteSource,
    index: ParsedVqaIndex,
    info: VideoInfo,
    palette: [[u8; 4]; 256],
    codebook: Vec<u8>,
    cbp_buf: Vec<u8>,
    cbp_count: usize,
    cbp_compressed: bool,
    frame_rgba: Vec<u8>,
    current_frame: Option<usize>,
}

/// Quickly inspects a VQA file header and chunk layout without decoding pixel frames.
pub fn inspect_vqa(bytes: &[u8]) -> AmeResult<VideoInfo> {
    let mut reader = VideoSourceReader::Memory { bytes };
    let parsed = parse_vqa_index_reader(&mut reader)?;
    Ok(build_video_info(&parsed, bytes.len() as u64))
}

impl VqaDecoder {
    /// Opens a VQA stream over an on-demand [`VideoByteSource`] (scans chunk headers only,
    /// without buffering frame or audio payloads in RAM).
    pub fn open_source(source: VideoByteSource) -> AmeResult<Self> {
        let total_len = source.len();
        let index = source.with_reader(parse_vqa_index_reader)?;
        let info = build_video_info(&index, total_len);
        let pixel_bytes = (index.header.width as usize)
            .saturating_mul(index.header.height as usize)
            .saturating_mul(4);
        let mut frame_rgba = vec![0u8; pixel_bytes];
        for px in frame_rgba.chunks_exact_mut(4) {
            px[3] = 255;
        }
        Ok(Self {
            source,
            index,
            info,
            palette: [[0, 0, 0, 255]; 256],
            codebook: Vec::new(),
            cbp_buf: Vec::new(),
            cbp_count: 0,
            cbp_compressed: false,
            frame_rgba,
            current_frame: None,
        })
    }

    /// Opens an in-memory VQA buffer for stateful frame decoding and audio extraction.
    #[allow(dead_code)]
    pub fn open(bytes: Vec<u8>) -> AmeResult<Self> {
        Self::open_source(VideoByteSource::Memory(bytes))
    }

    /// Returns parsed video metadata.
    pub fn info(&self) -> &VideoInfo {
        &self.info
    }

    /// Decodes frame `frame_index` into packed RGBA8888 (`width * height * 4` bytes).
    /// Sequential requests are O(1); backward seeks cleanly rewind and decode forward.
    pub fn decode_frame_rgba(&mut self, frame_index: usize) -> AmeResult<Vec<u8>> {
        if self.index.frames.is_empty() {
            return Err(AmeError::DecodeError(
                "VQA file contains no video frames".to_string(),
            ));
        }
        if frame_index >= self.index.frames.len() {
            return Err(AmeError::DecodeError(format!(
                "VQA frame index {} out of range (total frames: {})",
                frame_index,
                self.index.frames.len()
            )));
        }

        if self.current_frame == Some(frame_index) {
            return Ok(self.frame_rgba.clone());
        }

        let start_frame = match self.current_frame {
            Some(cur) if frame_index > cur => cur + 1,
            _ => {
                self.reset_decoder_state();
                0
            }
        };

        for f in start_frame..=frame_index {
            self.decode_single_frame(f)?;
            self.current_frame = Some(f);
        }

        Ok(self.frame_rgba.clone())
    }

    /// Extracts the complete audio track (if present) as interleaved 16-bit PCM.
    pub fn extract_audio_pcm(&self) -> AmeResult<Option<DecodedAudio>> {
        if self.index.audio_chunks.is_empty() {
            return Ok(None);
        }

        let hdr = &self.index.header;
        let sample_rate = if hdr.sample_rate > 0 {
            hdr.sample_rate as u32
        } else {
            22050
        };
        let channels = if hdr.channels >= 2 { 2u16 } else { 1u16 };
        let bits = if hdr.bits_per_sample == 8 { 8u16 } else { 16u16 };

        let mut samples_i16: Vec<i16> = Vec::new();
        let mut st_l = ImaState::new(0, 0);
        let mut st_r = ImaState::new(0, 0);
        let mut is_compressed = false;
        let mut codec_name = "PCM 16-bit";

        let total_len = self.source.len();
        self.source.with_reader(|r| {
            let mut chunk_buf: Vec<u8> = Vec::new();
            for chunk in &self.index.audio_chunks {
                let clen = chunk.slice.len as u64;
                let end = chunk.slice.start.saturating_add(clen);
                if clen == 0 || end > total_len {
                    continue;
                }
                chunk_buf.resize(chunk.slice.len as usize, 0);
                r.read_exact_at(chunk.slice.start, &mut chunk_buf)?;
                let data = &chunk_buf[..];
                match chunk.kind {
                    AudioChunkKind::Snd0 => {
                        if bits == 8 {
                            codec_name = "PCM 8-bit";
                            samples_i16.reserve(data.len());
                            for &u in data {
                                samples_i16.push(((u as i32 - 128) << 8) as i16);
                            }
                        } else {
                            codec_name = "PCM 16-bit";
                            samples_i16.reserve(data.len() / 2);
                            for pair in data.chunks_exact(2) {
                                samples_i16.push(i16::from_le_bytes([pair[0], pair[1]]));
                            }
                        }
                    }
                    AudioChunkKind::Snd1 => {
                        is_compressed = true;
                        codec_name = "WS-ADPCM 8-bit";
                        decode_snd1_chunk(data, &mut samples_i16);
                    }
                    AudioChunkKind::Snd2 => {
                        is_compressed = true;
                        codec_name = "IMA-ADPCM 16-bit";
                        if channels == 1 {
                            let dec = st_l.decode_nibbles(data, data.len().saturating_mul(2));
                            samples_i16.extend_from_slice(&dec);
                        } else if hdr.version >= 3 {
                            // VQA v3 (Tiberian Sun / RA2) split-half stereo layout:
                            // first half = Left channel nibbles, second half = Right channel nibbles.
                            let half = data.len() / 2;
                            let left = st_l.decode_nibbles(&data[..half], half.saturating_mul(2));
                            let right =
                                st_r.decode_nibbles(&data[half..half * 2], half.saturating_mul(2));
                            let pairs = left.len().min(right.len());
                            samples_i16.reserve(pairs * 2);
                            for i in 0..pairs {
                                samples_i16.push(left[i]);
                                samples_i16.push(right[i]);
                            }
                        } else {
                            // VQA v1/v2 nibble-interleaved stereo (low = L, high = R)
                            samples_i16.reserve(data.len().saturating_mul(2));
                            for &byte in data {
                                samples_i16.push(st_l.decode_nibble(byte & 0x0F));
                                samples_i16.push(st_r.decode_nibble((byte >> 4) & 0x0F));
                            }
                        }
                    }
                }
            }
            Ok(())
        })?;

        if samples_i16.is_empty() {
            return Ok(None);
        }

        let bits_out = if matches!(self.index.audio_chunks[0].kind, AudioChunkKind::Snd1) {
            8
        } else if matches!(self.index.audio_chunks[0].kind, AudioChunkKind::Snd2) {
            16
        } else {
            bits
        };

        Ok(Some(DecodedAudio {
            format: "VQA".to_string(),
            codec: codec_name.to_string(),
            sample_rate,
            channels,
            bits_per_sample: bits_out,
            samples_i16,
            container_size: total_len,
            bitrate_kbps: None,
            is_compressed,
            chunk_count: Some(self.index.audio_chunks.len()),
            block_align: None,
        }))
    }

    fn reset_decoder_state(&mut self) {
        self.palette = [[0, 0, 0, 255]; 256];
        self.codebook.clear();
        self.cbp_buf.clear();
        self.cbp_count = 0;
        self.cbp_compressed = false;
        for px in self.frame_rgba.chunks_exact_mut(4) {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
            px[3] = 255;
        }
        self.current_frame = None;
    }

    fn decode_single_frame(&mut self, frame_idx: usize) -> AmeResult<()> {
        let vqfl_list = self.index.frames[frame_idx].vqfl_chunks.clone();
        let vqfr_slice = self.index.frames[frame_idx].vqfr_chunk.clone();

        for vqfl in vqfl_list {
            let chunk_bytes = self.source.read_range(vqfl.start, vqfl.len as usize)?;
            self.apply_subchunks_bytes(&chunk_bytes)?;
        }
        let vqfr_bytes = self
            .source
            .read_range(vqfr_slice.start, vqfr_slice.len as usize)?;
        self.apply_subchunks_bytes(&vqfr_bytes)?;
        Ok(())
    }

    fn apply_subchunks_bytes(&mut self, data: &[u8]) -> AmeResult<()> {
        let end = data.len();
        let mut pos = 0usize;
        let mut pending_vpt: Option<(bool, usize, usize)> = None;
        let mut pending_vptr: Option<(bool, usize, usize)> = None;
        let mut saw_cbp = false;

        while pos < end {
            // Skip occasional IFF alignment pad bytes between subchunks
            if data[pos] == 0 {
                pos += 1;
                continue;
            }
            if pos + 8 > end {
                break;
            }
            let tag = [data[pos], data[pos + 1], data[pos + 2], data[pos + 3]];
            let clen = u32::from_be_bytes([
                data[pos + 4],
                data[pos + 5],
                data[pos + 6],
                data[pos + 7],
            ]) as usize;
            let body_start = pos + 8;
            let body_end = body_start.saturating_add(clen).min(end);
            let body_len = body_end.saturating_sub(body_start);

            match &tag {
                b"CPL0" => {
                    let raw = &data[body_start..body_end];
                    load_palette_6bit(raw, &mut self.palette);
                }
                b"CPLZ" => {
                    let dec = decompress_lcw(&data[body_start..body_end])?;
                    load_palette_6bit(&dec, &mut self.palette);
                }
                b"CBF0" => {
                    self.codebook = data[body_start..body_end].to_vec();
                    self.cbp_buf.clear();
                    self.cbp_count = 0;
                }
                b"CBFZ" => {
                    self.codebook = decompress_lcw(&data[body_start..body_end])?;
                    self.cbp_buf.clear();
                    self.cbp_count = 0;
                }
                b"CBP0" => {
                    if self.cbp_count == 0 {
                        self.cbp_buf.clear();
                        self.cbp_compressed = false;
                    }
                    self.cbp_buf.extend_from_slice(&data[body_start..body_end]);
                    self.cbp_count += 1;
                    saw_cbp = true;
                }
                b"CBPZ" => {
                    if self.cbp_count == 0 {
                        self.cbp_buf.clear();
                        self.cbp_compressed = true;
                    }
                    self.cbp_buf.extend_from_slice(&data[body_start..body_end]);
                    self.cbp_count += 1;
                    saw_cbp = true;
                }
                b"VPT0" => {
                    pending_vpt = Some((false, body_start, body_len));
                }
                b"VPTZ" => {
                    pending_vpt = Some((true, body_start, body_len));
                }
                b"VPTR" => {
                    pending_vptr = Some((false, body_start, body_len));
                }
                b"VPRZ" => {
                    pending_vptr = Some((true, body_start, body_len));
                }
                _ => {}
            }

            let step = clen.saturating_add(clen & 1);
            pos = body_start.saturating_add(step);
        }

        if let Some((compressed, s, l)) = pending_vpt {
            let slice = &data[s..s + l];
            let vpt_data = if compressed {
                decompress_lcw(slice)?
            } else {
                slice.to_vec()
            };
            self.render_8bit_vpt(&vpt_data);
        }

        if let Some((compressed, s, l)) = pending_vptr {
            let slice = &data[s..s + l];
            let vptr_data = if compressed {
                decompress_lcw(slice)?
            } else {
                slice.to_vec()
            };
            self.render_hicolor_vptr(&vptr_data);
        }

        // Commit accumulated partial codebook after rendering the group_size-th frame
        let group_size = self.index.header.group_size.max(1) as usize;
        if saw_cbp && self.cbp_count >= group_size {
            if self.cbp_compressed {
                if let Ok(dec) = decompress_lcw(&self.cbp_buf) {
                    self.codebook = dec;
                }
            } else {
                self.codebook = self.cbp_buf.clone();
            }
            self.cbp_buf.clear();
            self.cbp_count = 0;
        }

        Ok(())
    }

    fn render_8bit_vpt(&mut self, vpt: &[u8]) {
        let w = self.index.header.width as usize;
        let h = self.index.header.height as usize;
        let bw = self.index.header.block_w.max(1) as usize;
        let bh = self.index.header.block_h.max(1) as usize;
        let bx_count = w / bw;
        let by_count = h / bh;
        let num_cells = bx_count.saturating_mul(by_count);
        if num_cells == 0 || vpt.len() < num_cells * 2 {
            return;
        }

        let block_bytes = bw * bh;
        let solid_marker: u8 = if bh == 4 { 0xFF } else { 0x0F };
        let version = self.index.header.version;

        for cell in 0..num_cells {
            let bx = cell % bx_count;
            let by = cell / bx_count;

            let (is_solid, color_idx, block_idx) = if version == 1 {
                let lo = vpt[cell * 2];
                let hi = vpt[cell * 2 + 1];
                if hi == 0xFF {
                    (true, lo as usize, 0usize)
                } else {
                    let raw = ((hi as usize) << 8) | (lo as usize);
                    (false, 0, raw >> 3)
                }
            } else {
                let lo = vpt[cell];
                let hi = vpt[num_cells + cell];
                if hi == solid_marker {
                    (true, lo as usize, 0usize)
                } else {
                    (false, 0, ((hi as usize) << 8) | (lo as usize))
                }
            };

            let x0 = bx * bw;
            let y0 = by * bh;

            if is_solid {
                let rgba = self.palette[color_idx & 0xFF];
                for dy in 0..bh {
                    let row = (y0 + dy) * w + x0;
                    for dx in 0..bw {
                        let dst = (row + dx) * 4;
                        if dst + 4 <= self.frame_rgba.len() {
                            self.frame_rgba[dst..dst + 4].copy_from_slice(&rgba);
                        }
                    }
                }
            } else {
                let cb_ofs = block_idx.saturating_mul(block_bytes);
                if cb_ofs + block_bytes <= self.codebook.len() {
                    for dy in 0..bh {
                        let row = (y0 + dy) * w + x0;
                        for dx in 0..bw {
                            let idx = self.codebook[cb_ofs + dy * bw + dx] as usize;
                            let rgba = self.palette[idx];
                            let dst = (row + dx) * 4;
                            if dst + 4 <= self.frame_rgba.len() {
                                self.frame_rgba[dst..dst + 4].copy_from_slice(&rgba);
                            }
                        }
                    }
                }
            }
        }
    }

    fn render_hicolor_vptr(&mut self, vptr: &[u8]) {
        let w = self.index.header.width as usize;
        let h = self.index.header.height as usize;
        let bw = self.index.header.block_w.max(1) as usize;
        let bh = self.index.header.block_h.max(1) as usize;
        let bx_count = w / bw;
        let by_count = h / bh;
        let num_cells = bx_count.saturating_mul(by_count);
        if num_cells == 0 {
            return;
        }

        let block_bytes = bw * bh * 2;
        let mut cell = 0usize;
        let mut pos = 0usize;

        while pos + 2 <= vptr.len() && cell < num_cells {
            let val = u16::from_le_bytes([vptr[pos], vptr[pos + 1]]);
            pos += 2;

            let action = (val >> 13) & 0x07;
            match action {
                0 => {
                    // Skip N unchanged blocks
                    let count = (val & 0x1FFF) as usize;
                    cell = cell.saturating_add(count);
                }
                1 => {
                    // Repeat 8-bit codebook block index an even number of times (2..=64)
                    let idx = (val & 0xFF) as usize;
                    let count = ((((val >> 8) & 0x1F) as usize) + 1) * 2;
                    for _ in 0..count {
                        if cell >= num_cells {
                            break;
                        }
                        self.blit_hicolor_block(cell, idx, w, bw, bh, bx_count, block_bytes);
                        cell += 1;
                    }
                }
                2 => {
                    // Write 8-bit block index, then read even count of additional 8-bit indices
                    let first_idx = (val & 0xFF) as usize;
                    let count = ((((val >> 8) & 0x1F) as usize) + 1) * 2;
                    self.blit_hicolor_block(cell, first_idx, w, bw, bh, bx_count, block_bytes);
                    cell += 1;
                    for _ in 0..count {
                        if pos >= vptr.len() || cell >= num_cells {
                            break;
                        }
                        let next_idx = vptr[pos] as usize;
                        pos += 1;
                        self.blit_hicolor_block(cell, next_idx, w, bw, bh, bx_count, block_bytes);
                        cell += 1;
                    }
                }
                3 => {
                    // Write single 13-bit codebook block index
                    let idx = (val & 0x1FFF) as usize;
                    self.blit_hicolor_block(cell, idx, w, bw, bh, bx_count, block_bytes);
                    cell += 1;
                }
                4 => {
                    // Reserved / unused in standard TS/RA2 VQA v3
                }
                5 => {
                    // Repeat 13-bit codebook block index `next_u8` times
                    if pos >= vptr.len() {
                        break;
                    }
                    let count = vptr[pos] as usize;
                    pos += 1;
                    let idx = (val & 0x1FFF) as usize;
                    for _ in 0..count {
                        if cell >= num_cells {
                            break;
                        }
                        self.blit_hicolor_block(cell, idx, w, bw, bh, bx_count, block_bytes);
                        cell += 1;
                    }
                }
                6 => {
                    // Extended / end-of-row or skip fallback
                    let skip = (val & 0x1FFF) as usize;
                    if skip == 0 {
                        break;
                    }
                    cell = cell.saturating_add(skip);
                }
                _ => {
                    break;
                }
            }
        }
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn blit_hicolor_block(
        &mut self,
        cell: usize,
        block_idx: usize,
        w: usize,
        bw: usize,
        bh: usize,
        bx_count: usize,
        block_bytes: usize,
    ) {
        let cb_ofs = block_idx.saturating_mul(block_bytes);
        if cb_ofs + block_bytes > self.codebook.len() {
            return;
        }
        let bx = cell % bx_count;
        let by = cell / bx_count;
        let x0 = bx * bw;
        let y0 = by * bh;

        for dy in 0..bh {
            let row = (y0 + dy) * w + x0;
            for dx in 0..bw {
                let src = cb_ofs + (dy * bw + dx) * 2;
                let px = u16::from_le_bytes([self.codebook[src], self.codebook[src + 1]]);
                let r5 = ((px >> 10) & 0x1F) as u8;
                let g5 = ((px >> 5) & 0x1F) as u8;
                let b5 = (px & 0x1F) as u8;
                let dst = (row + dx) * 4;
                if dst + 4 <= self.frame_rgba.len() {
                    self.frame_rgba[dst] = (r5 << 3) | (r5 >> 2);
                    self.frame_rgba[dst + 1] = (g5 << 3) | (g5 >> 2);
                    self.frame_rgba[dst + 2] = (b5 << 3) | (b5 >> 2);
                    self.frame_rgba[dst + 3] = 255;
                }
            }
        }
    }
}

fn load_palette_6bit(raw: &[u8], palette: &mut [[u8; 4]; 256]) {
    let entries = (raw.len() / 3).min(256);
    for i in 0..entries {
        let r6 = raw[i * 3] & 0x3F;
        let g6 = raw[i * 3 + 1] & 0x3F;
        let b6 = raw[i * 3 + 2] & 0x3F;
        palette[i] = [
            (r6 << 2) | (r6 >> 4),
            (g6 << 2) | (g6 >> 4),
            (b6 << 2) | (b6 >> 4),
            255,
        ];
    }
}

fn decode_snd1_chunk(data: &[u8], out: &mut Vec<i16>) {
    if data.len() < 4 {
        return;
    }
    let out_size = u16::from_le_bytes([data[0], data[1]]) as usize;
    let in_size = u16::from_le_bytes([data[2], data[3]]) as usize;
    let src = &data[4..data.len().min(4 + in_size)];

    if src.len() == out_size {
        out.reserve(src.len());
        for &u in src {
            out.push(((u as i32 - 128) << 8) as i16);
        }
        return;
    }

    let mut cur_sample: i32 = 0x80;
    let mut pos = 0usize;
    let mut written = 0usize;
    out.reserve(out_size);

    while pos < src.len() && written < out_size {
        let input = src[pos];
        pos += 1;
        let code = input >> 6;
        let count = (input & 0x3F) as usize;

        match code {
            0 => {
                for _ in 0..=count {
                    if pos >= src.len() || written >= out_size {
                        break;
                    }
                    let packed = src[pos];
                    pos += 1;
                    for shift in [0u8, 2, 4, 6] {
                        if written >= out_size {
                            break;
                        }
                        let idx = ((packed >> shift) & 0x03) as usize;
                        cur_sample = (cur_sample + WS_STEP_2BIT[idx]).clamp(0, 255);
                        out.push(((cur_sample - 128) << 8) as i16);
                        written += 1;
                    }
                }
            }
            1 => {
                for _ in 0..=count {
                    if pos >= src.len() || written >= out_size {
                        break;
                    }
                    let packed = src[pos];
                    pos += 1;
                    for nib in [packed & 0x0F, (packed >> 4) & 0x0F] {
                        if written >= out_size {
                            break;
                        }
                        cur_sample = (cur_sample + WS_STEP_4BIT[nib as usize]).clamp(0, 255);
                        out.push(((cur_sample - 128) << 8) as i16);
                        written += 1;
                    }
                }
            }
            2 => {
                if (count & 0x20) != 0 {
                    let raw5 = (count & 0x1F) as i32;
                    let delta = if (raw5 & 0x10) != 0 { raw5 - 32 } else { raw5 };
                    cur_sample = (cur_sample + delta).clamp(0, 255);
                    out.push(((cur_sample - 128) << 8) as i16);
                    written += 1;
                } else {
                    for _ in 0..=count {
                        if pos >= src.len() || written >= out_size {
                            break;
                        }
                        cur_sample = src[pos] as i32;
                        pos += 1;
                        out.push(((cur_sample - 128) << 8) as i16);
                        written += 1;
                    }
                }
            }
            _ => {
                let s16 = ((cur_sample - 128) << 8) as i16;
                let reps = (count + 1).min(out_size - written);
                out.resize(out.len() + reps, s16);
                written += reps;
            }
        }
    }
}

fn parse_vqa_index_reader(reader: &mut VideoSourceReader<'_>) -> AmeResult<ParsedVqaIndex> {
    let total_len = reader.len();
    if total_len < 12 {
        return Err(AmeError::DecodeError(
            "Invalid VQA header (expected FORM/WVQA container)".to_string(),
        ));
    }
    let mut form_hdr = [0u8; 12];
    reader.read_exact_at(0, &mut form_hdr)?;
    if &form_hdr[0..4] != b"FORM" || &form_hdr[8..12] != b"WVQA" {
        return Err(AmeError::DecodeError(
            "Invalid VQA header (expected FORM/WVQA container)".to_string(),
        ));
    }

    let form_size = u32::from_be_bytes([form_hdr[4], form_hdr[5], form_hdr[6], form_hdr[7]]) as u64;
    let is_truncated = total_len < 8u64.saturating_add(form_size);
    let form_end = 8u64.saturating_add(form_size).min(total_len);

    let mut pos = 12u64;
    let mut header_opt: Option<VqaHeader> = None;
    let mut frames: Vec<FrameRecord> = Vec::new();
    let mut pending_vqfl: Vec<ByteSlice> = Vec::new();
    let mut audio_chunks: Vec<AudioChunkRef> = Vec::new();
    let mut saw_vptr_or_vqfl = false;
    let mut audio_codec_label: Option<&'static str> = None;
    let mut chunk_hdr = [0u8; 8];
    let mut sub_hdr = [0u8; 8];

    while pos < form_end {
        if reader.read_u8_at(pos)? == 0 {
            pos += 1;
            continue;
        }
        if pos + 8 > form_end {
            break;
        }
        reader.read_exact_at(pos, &mut chunk_hdr)?;
        let tag = [chunk_hdr[0], chunk_hdr[1], chunk_hdr[2], chunk_hdr[3]];
        let clen = u32::from_be_bytes([chunk_hdr[4], chunk_hdr[5], chunk_hdr[6], chunk_hdr[7]]) as u64;
        let body_start = pos + 8;
        let body_end = body_start.saturating_add(clen).min(form_end);
        let body_len = body_end.saturating_sub(body_start);

        match &tag {
            b"VQHD" => {
                if (body_len as usize) < VQHD_SIZE {
                    return Err(AmeError::DecodeError(format!(
                        "VQHD header truncated ({} bytes; need {})",
                        body_len, VQHD_SIZE
                    )));
                }
                let mut h = [0u8; VQHD_SIZE];
                reader.read_exact_at(body_start, &mut h)?;
                let version = u16::from_le_bytes([h[0], h[1]]);
                let flags = u16::from_le_bytes([h[2], h[3]]);
                let num_frames = u16::from_le_bytes([h[4], h[5]]);
                let width = u16::from_le_bytes([h[6], h[7]]);
                let height = u16::from_le_bytes([h[8], h[9]]);
                let block_w = if h[10] == 0 { 4 } else { h[10] };
                let block_h = if h[11] == 0 { 2 } else { h[11] };
                let fps = if h[12] == 0 { 15 } else { h[12] };
                let group_size = if h[13] == 0 { 8 } else { h[13] };
                let mut sample_rate = u16::from_le_bytes([h[24], h[25]]);
                let mut channels = h[26];
                let mut bits_per_sample = h[27];
                if (flags & 0x01) != 0 {
                    if sample_rate == 0 {
                        sample_rate = 22050;
                    }
                    if channels == 0 {
                        channels = 1;
                    }
                    if bits_per_sample == 0 {
                        bits_per_sample = if version == 1 { 8 } else { 16 };
                    }
                }
                let num_colors = u16::from_le_bytes([h[14], h[15]]);
                let is_hicolor = version >= 3
                    || (flags & 0x10) != 0
                    || (version == 2 && num_colors == 0 && block_h == 4);

                if width == 0
                    || height == 0
                    || width as u32 > MAX_VQA_DIM
                    || height as u32 > MAX_VQA_DIM
                {
                    return Err(AmeError::DecodeError(format!(
                        "Invalid VQA dimensions: {}x{}",
                        width, height
                    )));
                }

                header_opt = Some(VqaHeader {
                    version,
                    flags,
                    num_frames,
                    width,
                    height,
                    block_w,
                    block_h,
                    fps,
                    group_size,
                    sample_rate,
                    channels,
                    bits_per_sample,
                    is_hicolor,
                });
            }
            b"VQFL" => {
                saw_vptr_or_vqfl = true;
                pending_vqfl.push(ByteSlice {
                    start: body_start,
                    len: body_len.min(u32::MAX as u64) as u32,
                });
            }
            b"VQFR" | b"VQFK" => {
                // Scan subchunk headers inside VQFR/VQFK without loading subchunk payloads
                let mut sub_pos = body_start;
                while sub_pos < body_end {
                    if reader.read_u8_at(sub_pos)? == 0 {
                        sub_pos += 1;
                        continue;
                    }
                    if sub_pos + 8 > body_end {
                        break;
                    }
                    reader.read_exact_at(sub_pos, &mut sub_hdr)?;
                    let stag = [sub_hdr[0], sub_hdr[1], sub_hdr[2], sub_hdr[3]];
                    let slen = u32::from_be_bytes([sub_hdr[4], sub_hdr[5], sub_hdr[6], sub_hdr[7]]) as u64;
                    let sb_start = sub_pos + 8;
                    let sb_end = sb_start.saturating_add(slen).min(body_end);
                    let sb_len = sb_end.saturating_sub(sb_start).min(u32::MAX as u64) as u32;

                    match &stag {
                        b"VPTR" | b"VPRZ" => {
                            saw_vptr_or_vqfl = true;
                        }
                        b"SND0" => {
                            audio_codec_label.get_or_insert("PCM");
                            audio_chunks.push(AudioChunkRef {
                                kind: AudioChunkKind::Snd0,
                                slice: ByteSlice {
                                    start: sb_start,
                                    len: sb_len,
                                },
                            });
                        }
                        b"SND1" => {
                            audio_codec_label.get_or_insert("WS-ADPCM");
                            audio_chunks.push(AudioChunkRef {
                                kind: AudioChunkKind::Snd1,
                                slice: ByteSlice {
                                    start: sb_start,
                                    len: sb_len,
                                },
                            });
                        }
                        b"SND2" => {
                            audio_codec_label.get_or_insert("IMA-ADPCM");
                            audio_chunks.push(AudioChunkRef {
                                kind: AudioChunkKind::Snd2,
                                slice: ByteSlice {
                                    start: sb_start,
                                    len: sb_len,
                                },
                            });
                        }
                        _ => {}
                    }

                    sub_pos = sb_start.saturating_add(slen.saturating_add(slen & 1));
                }

                frames.push(FrameRecord {
                    vqfl_chunks: std::mem::take(&mut pending_vqfl),
                    vqfr_chunk: ByteSlice {
                        start: body_start,
                        len: body_len.min(u32::MAX as u64) as u32,
                    },
                });
            }
            b"SND0" => {
                audio_codec_label.get_or_insert("PCM");
                audio_chunks.push(AudioChunkRef {
                    kind: AudioChunkKind::Snd0,
                    slice: ByteSlice {
                        start: body_start,
                        len: body_len.min(u32::MAX as u64) as u32,
                    },
                });
            }
            b"SND1" => {
                audio_codec_label.get_or_insert("WS-ADPCM");
                audio_chunks.push(AudioChunkRef {
                    kind: AudioChunkKind::Snd1,
                    slice: ByteSlice {
                        start: body_start,
                        len: body_len.min(u32::MAX as u64) as u32,
                    },
                });
            }
            b"SND2" => {
                audio_codec_label.get_or_insert("IMA-ADPCM");
                audio_chunks.push(AudioChunkRef {
                    kind: AudioChunkKind::Snd2,
                    slice: ByteSlice {
                        start: body_start,
                        len: body_len.min(u32::MAX as u64) as u32,
                    },
                });
            }
            _ => {}
        }

        let step = clen.saturating_add(clen & 1);
        pos = body_start.saturating_add(step);
    }

    let mut header = header_opt.ok_or_else(|| {
        AmeError::DecodeError("VQA archive is missing VQHD header chunk".to_string())
    })?;
    if saw_vptr_or_vqfl {
        header.is_hicolor = true;
    }

    Ok(ParsedVqaIndex {
        header,
        frames,
        audio_chunks,
        audio_codec_label,
        is_truncated,
    })
}

fn build_video_info(parsed: &ParsedVqaIndex, file_size: u64) -> VideoInfo {
    let hdr = &parsed.header;
    let frame_count = if parsed.is_truncated && hdr.num_frames > 0 {
        (hdr.num_frames as u32).max(parsed.frames.len() as u32)
    } else if !parsed.frames.is_empty() {
        parsed.frames.len() as u32
    } else {
        hdr.num_frames as u32
    };
    let fps = (hdr.fps.max(1)) as f64;
    let duration_ms = ((frame_count as f64 / fps) * 1000.0).round() as u64;

    let revision = if hdr.is_hicolor {
        format!("VQA v{} Hi-Color", hdr.version.max(3))
    } else {
        format!("VQA v{} 8-bit", hdr.version)
    };
    let codec = if hdr.is_hicolor {
        "VQA 15-bit Hi-Color".to_string()
    } else {
        format!("VQA 8-bit Paletted ({}x{})", hdr.block_w, hdr.block_h)
    };

    let mut audio_tracks = Vec::new();
    if !parsed.audio_chunks.is_empty() || (hdr.flags & 0x01) != 0 {
        let sr = if hdr.sample_rate > 0 {
            hdr.sample_rate as u32
        } else {
            22050
        };
        let ch = if hdr.channels >= 2 { 2u16 } else { 1u16 };
        let bits = if hdr.bits_per_sample == 8 { 8u16 } else { 16u16 };
        let acodec = match parsed.audio_codec_label {
            Some("PCM") => {
                if bits == 8 {
                    "PCM 8-bit"
                } else {
                    "PCM 16-bit"
                }
            }
            Some(other) => other,
            None => "IMA-ADPCM",
        };
        audio_tracks.push(VideoAudioTrackInfo {
            index: 0,
            track_id: Some(0),
            sample_rate: sr,
            channels: ch,
            bits_per_sample: bits,
            codec: acodec.to_string(),
        });
    }

    VideoInfo {
        format: "VQA".to_string(),
        revision,
        codec,
        width: hdr.width as u32,
        height: hdr.height as u32,
        frame_count,
        fps,
        duration_ms,
        has_alpha: false,
        is_native_html5: false,
        file_size,
        audio_tracks,
    }
}

// ============================================================================
// Pure-Rust Multi-Threaded VQA Encoder (Hi-Color v3 & 8-bit Paletted v2)
// ============================================================================

/// Compile-time 5-bit-to-8-bit channel expansion table as `f32` (`(c5 << 3) | (c5 >> 2)`).
const EXPAND_5BIT_F32: [f32; 32] = {
    let mut lut = [0.0f32; 32];
    let mut i = 0usize;
    while i < 32 {
        lut[i] = ((i << 3) | (i >> 2)) as f32;
        i += 1;
    }
    lut
};

/// Returns the number of worker threads to use across all logical CPU cores,
/// scaled by `work_items / min_items_per_thread` so tiny jobs avoid spawn overhead.
#[inline]
fn worker_thread_count(work_items: usize, min_items_per_thread: usize) -> usize {
    if work_items <= min_items_per_thread {
        return 1;
    }
    let avail = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let needed = work_items.div_ceil(min_items_per_thread.max(1));
    avail.min(needed).max(1)
}

#[inline]
fn rgb8_to_rgb555(r: u8, g: u8, b: u8) -> u16 {
    let r5 = (r >> 3) as u16;
    let g5 = (g >> 3) as u16;
    let b5 = (b >> 3) as u16;
    (r5 << 10) | (g5 << 5) | b5
}

#[inline(always)]
fn rgb_to_weighted_yuv(r: f32, g: f32, b: f32) -> [f32; 3] {
    // Perceptual BT.601 YUV with 2x luma weight
    let y = 0.299 * r + 0.587 * g + 0.114 * b;
    let cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
    let cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
    [y * 2.0, cb, cr]
}

#[inline(always)]
fn expand_block_555_to_yuv<const NPX: usize, const D: usize>(blk: &[u16; NPX]) -> [f32; D] {
    let mut out = [0.0f32; D];
    for p in 0..NPX {
        let px = blk[p] as usize;
        let r = EXPAND_5BIT_F32[(px >> 10) & 31];
        let g = EXPAND_5BIT_F32[(px >> 5) & 31];
        let b = EXPAND_5BIT_F32[px & 31];
        let yuv = rgb_to_weighted_yuv(r, g, b);
        let o = p * 3;
        out[o] = yuv[0];
        out[o + 1] = yuv[1];
        out[o + 2] = yuv[2];
    }
    out
}

#[inline]
fn weighted_yuv_to_rgb(wy: f32, cb: f32, cr: f32) -> [u8; 3] {
    let y = wy * 0.5;
    let r = (y + 1.402 * cr).round().clamp(0.0, 255.0) as u8;
    let g = (y - 0.344136 * cb - 0.714136 * cr).round().clamp(0.0, 255.0) as u8;
    let b = (y + 1.772 * cb).round().clamp(0.0, 255.0) as u8;
    [r, g, b]
}

fn pad_frame_to_grid(rgba: &[u8], src_w: usize, src_h: usize, dst_w: usize, dst_h: usize) -> Vec<u8> {
    if src_w == dst_w && src_h == dst_h && rgba.len() >= dst_w * dst_h * 4 {
        return rgba[..dst_w * dst_h * 4].to_vec();
    }
    let mut out = vec![0u8; dst_w * dst_h * 4];
    for y in 0..dst_h {
        let sy = y.min(src_h.saturating_sub(1));
        for x in 0..dst_w {
            let sx = x.min(src_w.saturating_sub(1));
            let s_idx = (sy * src_w + sx) * 4;
            let d_idx = (y * dst_w + x) * 4;
            if s_idx + 4 <= rgba.len() {
                out[d_idx..d_idx + 4].copy_from_slice(&rgba[s_idx..s_idx + 4]);
            } else {
                out[d_idx + 3] = 255;
            }
        }
    }
    out
}

fn frame_luma_mad(a: &[u8], b: &[u8]) -> f32 {
    let n = a.len().min(b.len()) / 4;
    if n == 0 {
        return 0.0;
    }
    let step = (n / 1024).max(1);
    let mut sum = 0.0f32;
    let mut count = 0usize;
    let mut i = 0usize;
    while i < n {
        let p = i * 4;
        let ya = 0.299 * a[p] as f32 + 0.587 * a[p + 1] as f32 + 0.114 * a[p + 2] as f32;
        let yb = 0.299 * b[p] as f32 + 0.587 * b[p + 1] as f32 + 0.114 * b[p + 2] as f32;
        sum += (ya - yb).abs();
        count += 1;
        i += step;
    }
    sum / count.max(1) as f32
}

fn write_iff_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(tag);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    if (payload.len() & 1) != 0 {
        out.push(0);
    }
}

fn write_iff_chunk_prefer_lcw_with_scratch(
    out: &mut Vec<u8>,
    raw_tag: &[u8; 4],
    lcw_tag: &[u8; 4],
    raw: &[u8],
    new_format: bool,
    lcw_buf: &mut Vec<u8>,
    lcw_scratch: &mut LcwScratch,
) {
    compress_lcw_into(raw, new_format, lcw_buf, lcw_scratch);
    if lcw_buf.len() < raw.len() {
        write_iff_chunk(out, lcw_tag, lcw_buf);
    } else {
        write_iff_chunk(out, raw_tag, raw);
    }
}

/// Portable SIMD-friendly squared Euclidean distance with partial-distance early exit every 12 floats.
#[inline(always)]
fn dist_sq_bounded_scalar<const D: usize>(a: &[f32; D], b: &[f32; D], limit: f32) -> f32 {
    let mut total = 0.0f32;
    let mut i = 0usize;
    while i + 12 <= D {
        let mut s0 = 0.0f32;
        let mut s1 = 0.0f32;
        let mut s2 = 0.0f32;
        let mut s3 = 0.0f32;
        let mut k = 0usize;
        while k < 3 {
            let off = i + k * 4;
            let d0 = a[off] - b[off];
            let d1 = a[off + 1] - b[off + 1];
            let d2 = a[off + 2] - b[off + 2];
            let d3 = a[off + 3] - b[off + 3];
            s0 += d0 * d0;
            s1 += d1 * d1;
            s2 += d2 * d2;
            s3 += d3 * d3;
            k += 1;
        }
        total += (s0 + s1) + (s2 + s3);
        if i + 12 < D && total > limit {
            return total;
        }
        i += 12;
    }
    while i < D {
        let d = a[i] - b[i];
        total += d * d;
        i += 1;
    }
    total
}

/// Branchless AVX2+FMA squared Euclidean distance for 24-float (`4x2` RGB/YUV) blocks using 3x YMM FMA.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn dist_sq_d24_avx2(a: *const f32, b: *const f32) -> f32 {
    use std::arch::x86_64::*;

    let d0 = _mm256_sub_ps(_mm256_loadu_ps(a), _mm256_loadu_ps(b));
    let d1 = _mm256_sub_ps(_mm256_loadu_ps(a.add(8)), _mm256_loadu_ps(b.add(8)));
    let d2 = _mm256_sub_ps(_mm256_loadu_ps(a.add(16)), _mm256_loadu_ps(b.add(16)));

    let mut acc = _mm256_mul_ps(d0, d0);
    acc = _mm256_fmadd_ps(d1, d1, acc);
    acc = _mm256_fmadd_ps(d2, d2, acc);

    let hi = _mm256_extractf128_ps(acc, 1);
    let lo = _mm256_castps256_ps128(acc);
    let s = _mm_add_ps(lo, hi);
    let sh = _mm_shuffle_ps(s, s, 0xB1);
    let p = _mm_add_ps(s, sh);
    _mm_cvtss_f32(_mm_add_ss(p, _mm_movehl_ps(p, p)))
}

/// AVX2+FMA bounded squared Euclidean distance for 48-float (`4x4` YUV) blocks with early exit at 24 floats.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn dist_sq_bounded_d48_avx2(a: *const f32, b: *const f32, limit: f32) -> f32 {
    use std::arch::x86_64::*;

    let d0 = _mm256_sub_ps(_mm256_loadu_ps(a), _mm256_loadu_ps(b));
    let d1 = _mm256_sub_ps(_mm256_loadu_ps(a.add(8)), _mm256_loadu_ps(b.add(8)));
    let d2 = _mm256_sub_ps(_mm256_loadu_ps(a.add(16)), _mm256_loadu_ps(b.add(16)));

    let mut acc0 = _mm256_mul_ps(d0, d0);
    acc0 = _mm256_fmadd_ps(d1, d1, acc0);
    acc0 = _mm256_fmadd_ps(d2, d2, acc0);

    let hi0 = _mm256_extractf128_ps(acc0, 1);
    let lo0 = _mm256_castps256_ps128(acc0);
    let s0 = _mm_add_ps(lo0, hi0);
    let sh0 = _mm_shuffle_ps(s0, s0, 0xB1);
    let p0 = _mm_add_ps(s0, sh0);
    let half0 = _mm_cvtss_f32(_mm_add_ss(p0, _mm_movehl_ps(p0, p0)));
    if half0 > limit {
        return half0;
    }

    let d3 = _mm256_sub_ps(_mm256_loadu_ps(a.add(24)), _mm256_loadu_ps(b.add(24)));
    let d4 = _mm256_sub_ps(_mm256_loadu_ps(a.add(32)), _mm256_loadu_ps(b.add(32)));
    let d5 = _mm256_sub_ps(_mm256_loadu_ps(a.add(40)), _mm256_loadu_ps(b.add(40)));

    let mut acc1 = _mm256_mul_ps(d3, d3);
    acc1 = _mm256_fmadd_ps(d4, d4, acc1);
    acc1 = _mm256_fmadd_ps(d5, d5, acc1);

    let hi1 = _mm256_extractf128_ps(acc1, 1);
    let lo1 = _mm256_castps256_ps128(acc1);
    let s1 = _mm_add_ps(lo1, hi1);
    let sh1 = _mm_shuffle_ps(s1, s1, 0xB1);
    let p1 = _mm_add_ps(s1, sh1);
    let half1 = _mm_cvtss_f32(_mm_add_ss(p1, _mm_movehl_ps(p1, p1)));
    half0 + half1
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn dist_sq_bounded_avx2_dispatch<const D: usize>(
    a: &[f32; D],
    b: &[f32; D],
    limit: f32,
) -> f32 {
    if D == 48 {
        dist_sq_bounded_d48_avx2(a.as_ptr(), b.as_ptr(), limit)
    } else if D == 24 {
        dist_sq_d24_avx2(a.as_ptr(), b.as_ptr())
    } else {
        dist_sq_bounded_scalar::<D>(a, b, limit)
    }
}

#[inline(always)]
fn dist_sq_bounded_with_flag<const D: usize>(
    a: &[f32; D],
    b: &[f32; D],
    limit: f32,
    use_avx2: bool,
) -> f32 {
    #[cfg(target_arch = "x86_64")]
    if use_avx2 && (D == 48 || D == 24) {
        // SAFETY: `use_avx2` verified both `avx2` and `fma` via `is_x86_feature_detected!`.
        return unsafe { dist_sq_bounded_avx2_dispatch::<D>(a, b, limit) };
    }
    #[cfg(not(target_arch = "x86_64"))]
    let _ = use_avx2;
    dist_sq_bounded_scalar::<D>(a, b, limit)
}

/// Exact squared Euclidean distance matching the active SIMD/scalar kernel's accumulation order.
#[cfg(test)]
#[inline(always)]
fn dist_sq_f32<const D: usize>(a: &[f32; D], b: &[f32; D]) -> f32 {
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma");
    #[cfg(not(target_arch = "x86_64"))]
    let use_avx2 = false;
    dist_sq_bounded_with_flag::<D>(a, b, f32::INFINITY, use_avx2)
}

/// 1D unit-vector projection axis used to sort centroids for exact outward pruning.
#[derive(Clone, Copy, Debug)]
enum SortKeyMode {
    /// Channel-0 mean (`sum(v[3*p]) / sqrt(P)`): optimal for weighted YUV `[2Y, Cb, Cr]` blocks.
    Channel0Mean,
    /// Total mean (`sum(v[i]) / sqrt(D)`): optimal for RGB `[R, G, B]` blocks where channels correlate.
    TotalMean,
}

/// Compact orthonormal subspace + residual-norm summary of a fixed-dimension block vector.
///
/// For any two blocks `a, b`:
/// - `(a.proj - b.proj)^2 <= dist_sq(a, b)` (exact Cauchy-Schwarz along a unit vector).
/// - `sum_{i=0..7} (a.meta[i] - b.meta[i])^2 <= dist_sq(a, b)` (exact Parseval + reverse
///   triangle inequality on 6 mutually orthonormal subspace projections + orthogonal residual norm).
#[derive(Clone, Copy, Debug, Default)]
struct BlockSummary {
    proj: f32,
    meta: [f32; 8],
    norm_l2: f32,
}

#[inline]
fn compute_block_summary<const D: usize>(v: &[f32; D], mode: SortKeyMode) -> BlockSummary {
    if D == 48 {
        // 4x4 pixels x 3 channels: 4 disjoint 2x2 ch0 quadrants + ch1 DC + ch2 DC (6 orthonormal axes)
        const TL: [usize; 4] = [0, 1, 4, 5];
        const TR: [usize; 4] = [2, 3, 6, 7];
        const BL: [usize; 4] = [8, 9, 12, 13];
        const BR: [usize; 4] = [10, 11, 14, 15];
        const INV_SQRT_48: f32 = 0.144_337_57;

        let mut q_tl = 0.0f32;
        let mut q_tr = 0.0f32;
        let mut q_bl = 0.0f32;
        let mut q_br = 0.0f32;
        let mut sum_c1 = 0.0f32;
        let mut sum_c2 = 0.0f32;

        for idx in 0..4 {
            let p_tl = TL[idx] * 3;
            let p_tr = TR[idx] * 3;
            let p_bl = BL[idx] * 3;
            let p_br = BR[idx] * 3;
            q_tl += v[p_tl];
            q_tr += v[p_tr];
            q_bl += v[p_bl];
            q_br += v[p_br];
            sum_c1 += (v[p_tl + 1] + v[p_tr + 1]) + (v[p_bl + 1] + v[p_br + 1]);
            sum_c2 += (v[p_tl + 2] + v[p_tr + 2]) + (v[p_bl + 2] + v[p_br + 2]);
        }

        let m0 = 0.5 * q_tl;
        let m1 = 0.5 * q_tr;
        let m2 = 0.5 * q_bl;
        let m3 = 0.5 * q_br;
        let m4 = 0.25 * sum_c1;
        let m5 = 0.25 * sum_c2;

        let mean_tl = 0.25 * q_tl;
        let mean_tr = 0.25 * q_tr;
        let mean_bl = 0.25 * q_bl;
        let mean_br = 0.25 * q_br;
        let mean_c1 = 0.0625 * sum_c1;
        let mean_c2 = 0.0625 * sum_c2;

        let mut res_sq = 0.0f32;
        for idx in 0..4 {
            let p_tl = TL[idx] * 3;
            let d0 = v[p_tl] - mean_tl;
            let d1 = v[p_tl + 1] - mean_c1;
            let d2 = v[p_tl + 2] - mean_c2;
            res_sq += d0 * d0 + d1 * d1 + d2 * d2;

            let p_tr = TR[idx] * 3;
            let d0 = v[p_tr] - mean_tr;
            let d1 = v[p_tr + 1] - mean_c1;
            let d2 = v[p_tr + 2] - mean_c2;
            res_sq += d0 * d0 + d1 * d1 + d2 * d2;

            let p_bl = BL[idx] * 3;
            let d0 = v[p_bl] - mean_bl;
            let d1 = v[p_bl + 1] - mean_c1;
            let d2 = v[p_bl + 2] - mean_c2;
            res_sq += d0 * d0 + d1 * d1 + d2 * d2;

            let p_br = BR[idx] * 3;
            let d0 = v[p_br] - mean_br;
            let d1 = v[p_br + 1] - mean_c1;
            let d2 = v[p_br + 2] - mean_c2;
            res_sq += d0 * d0 + d1 * d1 + d2 * d2;
        }

        let sigma = res_sq.sqrt();
        let norm_est = m0.abs() + m1.abs() + m2.abs() + m3.abs() + m4.abs() + m5.abs() + sigma;
        let sum_c0 = (q_tl + q_tr) + (q_bl + q_br);
        let proj = match mode {
            SortKeyMode::Channel0Mean => 0.25 * sum_c0,
            SortKeyMode::TotalMean => (sum_c0 + sum_c1 + sum_c2) * INV_SQRT_48,
        };

        return BlockSummary {
            proj,
            meta: [m0, m1, m2, m3, m4, m5, sigma, 0.0],
            norm_l2: norm_est,
        };
    }

    if D == 24 {
        // 4x2 pixels x 3 channels: per-channel R/G/B means + 3 orthogonal 2x1 spatial Haar axes
        const INV_SQRT_8: f32 = 0.353_553_38;
        const INV_SQRT_24: f32 = 0.204_124_14;
        const INV_6: f32 = 1.0 / 6.0;
        const INV_24: f32 = 1.0 / 24.0;

        let mut sb = [0.0f32; 4];
        let mut sum_r = 0.0f32;
        let mut sum_g = 0.0f32;
        let mut sum_b = 0.0f32;

        for bk in 0..4 {
            let base = bk * 6;
            let r0 = v[base];
            let g0 = v[base + 1];
            let b0 = v[base + 2];
            let r1 = v[base + 3];
            let g1 = v[base + 4];
            let b1 = v[base + 5];
            sb[bk] = (r0 + g0 + b0) + (r1 + g1 + b1);
            sum_r += r0 + r1;
            sum_g += g0 + g1;
            sum_b += b0 + b1;
        }

        let m0 = sum_r * INV_SQRT_8;
        let m1 = sum_g * INV_SQRT_8;
        let m2 = sum_b * INV_SQRT_8;
        let m3 = ((sb[0] + sb[1]) - (sb[2] + sb[3])) * INV_SQRT_24;
        let m4 = ((sb[0] + sb[2]) - (sb[1] + sb[3])) * INV_SQRT_24;
        let m5 = ((sb[0] + sb[3]) - (sb[1] + sb[2])) * INV_SQRT_24;

        let mean_r = sum_r * 0.125;
        let mean_g = sum_g * 0.125;
        let mean_b = sum_b * 0.125;
        let sum_all = (sb[0] + sb[1]) + (sb[2] + sb[3]);
        let mean_all = sum_all * INV_24;

        let mut res_sq = 0.0f32;
        for bk in 0..4 {
            let delta = sb[bk] * INV_6 - mean_all;
            let rh = mean_r + delta;
            let gh = mean_g + delta;
            let bh = mean_b + delta;
            let base = bk * 6;
            let er0 = v[base] - rh;
            let eg0 = v[base + 1] - gh;
            let eb0 = v[base + 2] - bh;
            let er1 = v[base + 3] - rh;
            let eg1 = v[base + 4] - gh;
            let eb1 = v[base + 5] - bh;
            res_sq += (er0 * er0 + eg0 * eg0 + eb0 * eb0) + (er1 * er1 + eg1 * eg1 + eb1 * eb1);
        }

        let sigma = res_sq.sqrt();
        let norm_est = m0.abs() + m1.abs() + m2.abs() + m3.abs() + m4.abs() + m5.abs() + sigma;
        let proj = match mode {
            SortKeyMode::TotalMean => sum_all * INV_SQRT_24,
            SortKeyMode::Channel0Mean => m0,
        };

        return BlockSummary {
            proj,
            meta: [m0, m1, m2, m3, m4, m5, sigma, 0.0],
            norm_l2: norm_est,
        };
    }

    // Generic fallback for any other dimension D
    if D > 0 && D % 3 == 0 {
        let p = D / 3;
        let inv_p = 1.0 / (p as f32);
        let inv_sqrt_p = inv_p.sqrt();
        let mut s0 = 0.0f32;
        let mut s1 = 0.0f32;
        let mut s2 = 0.0f32;
        for idx in 0..p {
            s0 += v[idx * 3];
            s1 += v[idx * 3 + 1];
            s2 += v[idx * 3 + 2];
        }
        let m0 = s0 * inv_sqrt_p;
        let m1 = s1 * inv_sqrt_p;
        let m2 = s2 * inv_sqrt_p;
        let mean0 = s0 * inv_p;
        let mean1 = s1 * inv_p;
        let mean2 = s2 * inv_p;
        let mut res_sq = 0.0f32;
        for idx in 0..p {
            let d0 = v[idx * 3] - mean0;
            let d1 = v[idx * 3 + 1] - mean1;
            let d2 = v[idx * 3 + 2] - mean2;
            res_sq += d0 * d0 + d1 * d1 + d2 * d2;
        }
        let sigma = res_sq.sqrt();
        let norm_est = m0.abs() + m1.abs() + m2.abs() + sigma;
        let proj = match mode {
            SortKeyMode::Channel0Mean => m0,
            SortKeyMode::TotalMean => (s0 + s1 + s2) / (D as f32).sqrt(),
        };
        BlockSummary {
            proj,
            meta: [m0, m1, m2, sigma, 0.0, 0.0, 0.0, 0.0],
            norm_l2: norm_est,
        }
    } else if D > 0 {
        let inv_d = 1.0 / (D as f32);
        let sum: f32 = v.iter().copied().sum();
        let mean = sum * inv_d;
        let m0 = sum * inv_d.sqrt();
        let res_sq: f32 = v
            .iter()
            .map(|&x| {
                let d = x - mean;
                d * d
            })
            .sum();
        let sigma = res_sq.sqrt();
        BlockSummary {
            proj: m0,
            meta: [m0, sigma, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            norm_l2: m0.abs() + sigma,
        }
    } else {
        BlockSummary::default()
    }
}

/// Cache-friendly, projection-sorted SoA index over centroids supporting **100% mathematically exact**
/// nearest-centroid lookup via:
/// - Binary search + interleaved outward 8-wide (AVX2+FMA) / 4-wide (SSE2/NEON) SoA lower-bound scan,
/// - Exact 1D Cauchy-Schwarz termination + 6D orthonormal subspace + residual-norm lower bound,
/// - Partial-distance early exit (`dist_sq_bounded`) every 12 floats,
/// - Exact duplicate-centroid deduplication (preserving lowest original index).
struct CentroidIndex<const D: usize> {
    n: usize,
    use_avx2: bool,
    keys: Vec<f32>,
    m0: Vec<f32>,
    m1: Vec<f32>,
    m2: Vec<f32>,
    m3: Vec<f32>,
    m4: Vec<f32>,
    m5: Vec<f32>,
    m6: Vec<f32>,
    orig_idx: Vec<u32>,
    vecs: Vec<[f32; D]>,
    scratch_order: Vec<(f32, u32)>,
    scratch_summaries: Vec<BlockSummary>,
}

impl<const D: usize> CentroidIndex<D> {
    fn with_capacity(k: usize) -> Self {
        #[cfg(target_arch = "x86_64")]
        let use_avx2 = is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma");
        #[cfg(not(target_arch = "x86_64"))]
        let use_avx2 = false;

        let cap = k + 8;
        Self {
            n: 0,
            use_avx2,
            keys: Vec::with_capacity(cap),
            m0: Vec::with_capacity(cap),
            m1: Vec::with_capacity(cap),
            m2: Vec::with_capacity(cap),
            m3: Vec::with_capacity(cap),
            m4: Vec::with_capacity(cap),
            m5: Vec::with_capacity(cap),
            m6: Vec::with_capacity(cap),
            orig_idx: Vec::with_capacity(cap),
            vecs: Vec::with_capacity(cap),
            scratch_order: Vec::with_capacity(k),
            scratch_summaries: Vec::with_capacity(k),
        }
    }

    #[cfg(test)]
    fn build(centroids: &[[f32; D]], mode: SortKeyMode) -> Self {
        let mut index = Self::with_capacity(centroids.len());
        index.rebuild_from(centroids, mode);
        index
    }

    fn rebuild_from(&mut self, centroids: &[[f32; D]], mode: SortKeyMode) {
        self.n = 0;
        self.keys.clear();
        self.m0.clear();
        self.m1.clear();
        self.m2.clear();
        self.m3.clear();
        self.m4.clear();
        self.m5.clear();
        self.m6.clear();
        self.orig_idx.clear();
        self.vecs.clear();
        self.scratch_order.clear();
        self.scratch_summaries.clear();

        for (ci, cent) in centroids.iter().enumerate() {
            let sum = compute_block_summary(cent, mode);
            self.scratch_summaries.push(sum);
            self.scratch_order.push((sum.proj, ci as u32));
        }

        // Deterministic sort by (proj, orig_idx) so exact duplicates appear in ascending orig_idx order
        self.scratch_order
            .sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        const MAX_DUP_LOOKBACK: usize = 8;
        for &(proj, orig) in &self.scratch_order {
            let ci = orig as usize;
            let cent = &centroids[ci];

            // Skip bit-identical duplicate centroids (keeping lowest orig_idx -> identical brute-force result)
            let mut is_dup = false;
            let mut back = self.keys.len();
            let mut checked = 0usize;
            while back > 0 && checked < MAX_DUP_LOOKBACK && self.keys[back - 1] == proj {
                back -= 1;
                checked += 1;
                if self.vecs[back] == *cent {
                    is_dup = true;
                    break;
                }
            }
            if is_dup {
                continue;
            }

            let m = &self.scratch_summaries[ci].meta;
            self.keys.push(proj);
            self.m0.push(m[0]);
            self.m1.push(m[1]);
            self.m2.push(m[2]);
            self.m3.push(m[3]);
            self.m4.push(m[4]);
            self.m5.push(m[5]);
            self.m6.push(m[6]);
            self.orig_idx.push(orig);
            self.vecs.push(*cent);
        }

        self.n = self.keys.len();
        // Pad 8 sentinel lanes so 8-wide SIMD loads never require tail bounds checks
        for _ in 0..8 {
            self.keys.push(f32::INFINITY);
            self.m0.push(f32::INFINITY);
            self.m1.push(f32::INFINITY);
            self.m2.push(f32::INFINITY);
            self.m3.push(f32::INFINITY);
            self.m4.push(f32::INFINITY);
            self.m5.push(f32::INFINITY);
            self.m6.push(f32::INFINITY);
            self.orig_idx.push(u32::MAX);
            self.vecs.push([0.0f32; D]);
        }
    }

    /// Returns `(best_orig_index, exact_dist_sq)` guaranteed identical to brute-force `dist_sq_f32`
    /// (including lowest-index tie-breaking).
    #[inline]
    fn find_nearest(&self, v: &[f32; D], q: &BlockSummary) -> (u32, f32) {
        #[cfg(target_arch = "x86_64")]
        if self.use_avx2 && self.n > 0 {
            // SAFETY: `self.use_avx2` verified both `avx2` and `fma` via `is_x86_feature_detected!`.
            return unsafe { self.find_nearest_avx2(v, q) };
        }
        #[cfg(not(target_arch = "x86_64"))]
        let _ = self.use_avx2;
        self.find_nearest_scalar(v, q)
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2,fma")]
    unsafe fn find_nearest_avx2(&self, v: &[f32; D], q: &BlockSummary) -> (u32, f32) {
        use std::arch::x86_64::*;

        let n = self.n;
        debug_assert!(n > 0);
        let q_proj = q.proj;
        let mid = self.keys[..n].partition_point(|&k| k < q_proj);

        let mut best_orig = u32::MAX;
        let mut best_d = f32::MAX;

        // Seed from immediate 4 neighbors around `q_proj` to collapse the search radius immediately
        let seed_lo = mid.saturating_sub(2);
        let seed_hi = (mid + 2).min(n);
        for ci in seed_lo..seed_hi {
            let orig = *self.orig_idx.get_unchecked(ci);
            let d = dist_sq_bounded_avx2_dispatch::<D>(v, self.vecs.get_unchecked(ci), best_d);
            if d < best_d || (d == best_d && orig < best_orig) {
                best_d = d;
                best_orig = orig;
                if best_d == 0.0 {
                    return (best_orig, 0.0);
                }
            }
        }

        let bd_sqrt0 = best_d.sqrt();
        let err0 = (q.norm_l2 + bd_sqrt0) * 1.2e-5 + 1e-12;
        let mut radius = bd_sqrt0 + err0;
        let mut best_d_prune = radius * radius;

        let q0 = _mm256_set1_ps(q.meta[0]);
        let q1 = _mm256_set1_ps(q.meta[1]);
        let q2 = _mm256_set1_ps(q.meta[2]);
        let q3 = _mm256_set1_ps(q.meta[3]);
        let q4 = _mm256_set1_ps(q.meta[4]);
        let q5 = _mm256_set1_ps(q.meta[5]);
        let q6 = _mm256_set1_ps(q.meta[6]);
        let mut v_prune = _mm256_set1_ps(best_d_prune);

        macro_rules! scan_chunk8 {
            ($base:expr) => {{
                let idx = $base;
                let d0 = _mm256_sub_ps(q0, _mm256_loadu_ps(self.m0.as_ptr().add(idx)));
                let d1 = _mm256_sub_ps(q1, _mm256_loadu_ps(self.m1.as_ptr().add(idx)));
                let d2 = _mm256_sub_ps(q2, _mm256_loadu_ps(self.m2.as_ptr().add(idx)));
                let d3 = _mm256_sub_ps(q3, _mm256_loadu_ps(self.m3.as_ptr().add(idx)));
                let d4 = _mm256_sub_ps(q4, _mm256_loadu_ps(self.m4.as_ptr().add(idx)));
                let d5 = _mm256_sub_ps(q5, _mm256_loadu_ps(self.m5.as_ptr().add(idx)));
                let d6 = _mm256_sub_ps(q6, _mm256_loadu_ps(self.m6.as_ptr().add(idx)));
                let mut lb = _mm256_mul_ps(d0, d0);
                lb = _mm256_fmadd_ps(d1, d1, lb);
                lb = _mm256_fmadd_ps(d2, d2, lb);
                lb = _mm256_fmadd_ps(d3, d3, lb);
                lb = _mm256_fmadd_ps(d4, d4, lb);
                lb = _mm256_fmadd_ps(d5, d5, lb);
                lb = _mm256_fmadd_ps(d6, d6, lb);
                let cmp = _mm256_cmp_ps(lb, v_prune, _CMP_LE_OQ);
                let mut mask = _mm256_movemask_ps(cmp) as u32;
                while mask != 0 {
                    let lane = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    let ci = idx + lane;
                    let orig = *self.orig_idx.get_unchecked(ci);
                    if orig == u32::MAX {
                        continue;
                    }
                    let d =
                        dist_sq_bounded_avx2_dispatch::<D>(v, self.vecs.get_unchecked(ci), best_d);
                    if d < best_d || (d == best_d && orig < best_orig) {
                        best_d = d;
                        best_orig = orig;
                        if best_d == 0.0 {
                            return (best_orig, 0.0);
                        }
                        let bd_sqrt = best_d.sqrt();
                        let err = (q.norm_l2 + bd_sqrt) * 1.2e-5 + 1e-12;
                        radius = bd_sqrt + err;
                        best_d_prune = radius * radius;
                        v_prune = _mm256_set1_ps(best_d_prune);
                    }
                }
            }};
        }

        // Expand outward in contiguous 8-wide SoA slabs while either side remains inside `radius`
        let mut r = seed_hi;
        let mut l = seed_lo;
        while l > 0 && r < n {
            let dl = q_proj - *self.keys.get_unchecked(l - 1);
            let dr = *self.keys.get_unchecked(r) - q_proj;
            let l_ok = dl <= radius;
            let r_ok = dr <= radius;
            if !l_ok {
                l = 0;
                if !r_ok {
                    return (best_orig, best_d);
                }
                break;
            }
            if !r_ok {
                r = n;
                break;
            }
            if dl <= dr {
                if l >= 8 {
                    l -= 8;
                    scan_chunk8!(l);
                } else {
                    scan_chunk8!(0);
                    l = 0;
                }
            } else {
                scan_chunk8!(r);
                r = (r + 8).min(n);
            }
        }

        while l > 0 && (q_proj - *self.keys.get_unchecked(l - 1)) <= radius {
            if l >= 8 {
                l -= 8;
                scan_chunk8!(l);
            } else {
                scan_chunk8!(0);
                l = 0;
            }
        }

        while r < n && (*self.keys.get_unchecked(r) - q_proj) <= radius {
            scan_chunk8!(r);
            r = (r + 8).min(n);
        }

        (best_orig, best_d)
    }

    #[inline]
    fn find_nearest_scalar(&self, v: &[f32; D], q: &BlockSummary) -> (u32, f32) {
        let n = self.n;
        debug_assert!(n > 0);
        let qm = &q.meta;
        let q_proj = q.proj;

        let mid = self.keys[..n].partition_point(|&k| k < q_proj);
        let mut r = mid;
        let mut l_next = mid;

        let mut best_orig = u32::MAX;
        let mut best_d = f32::MAX;
        let mut best_d_prune = f32::MAX;
        let mut radius = f32::INFINITY;

        macro_rules! update_best {
            ($d:expr, $orig:expr) => {{
                let d = $d;
                let orig = $orig;
                if d < best_d || (d == best_d && orig < best_orig) {
                    best_d = d;
                    best_orig = orig;
                    if best_d == 0.0 {
                        return (best_orig, 0.0);
                    }
                    let bd_sqrt = best_d.sqrt();
                    let err = (q.norm_l2 + bd_sqrt) * 1.2e-5 + 1e-12;
                    radius = bd_sqrt + err;
                    best_d_prune = radius * radius;
                }
            }};
        }

        macro_rules! eval_idx {
            ($idx:expr) => {{
                let idx = $idx;
                let d0 = qm[0] - self.m0[idx];
                let d1 = qm[1] - self.m1[idx];
                let d2 = qm[2] - self.m2[idx];
                let d3 = qm[3] - self.m3[idx];
                let d4 = qm[4] - self.m4[idx];
                let d5 = qm[5] - self.m5[idx];
                let d6 = qm[6] - self.m6[idx];
                let lb = ((d0 * d0 + d1 * d1) + (d2 * d2 + d3 * d3))
                    + ((d4 * d4 + d5 * d5) + d6 * d6);
                if lb <= best_d_prune {
                    let d = dist_sq_bounded_scalar::<D>(v, &self.vecs[idx], best_d);
                    update_best!(d, self.orig_idx[idx]);
                }
            }};
        }

        macro_rules! scan_chunk4 {
            ($base:expr) => {{
                let base = $base;
                let mut lbs = [0.0f32; 4];
                for lane in 0..4 {
                    let idx = base + lane;
                    let d0 = qm[0] - self.m0[idx];
                    let d1 = qm[1] - self.m1[idx];
                    let d2 = qm[2] - self.m2[idx];
                    let d3 = qm[3] - self.m3[idx];
                    let d4 = qm[4] - self.m4[idx];
                    let d5 = qm[5] - self.m5[idx];
                    let d6 = qm[6] - self.m6[idx];
                    lbs[lane] = ((d0 * d0 + d1 * d1) + (d2 * d2 + d3 * d3))
                        + ((d4 * d4 + d5 * d5) + d6 * d6);
                }
                for lane in 0..4 {
                    if lbs[lane] <= best_d_prune {
                        let ci = base + lane;
                        let orig = self.orig_idx[ci];
                        if orig != u32::MAX {
                            let d = dist_sq_bounded_scalar::<D>(v, &self.vecs[ci], best_d);
                            update_best!(d, orig);
                        }
                    }
                }
            }};
        }

        // Seed from immediate bracket neighbors around `q_proj` to collapse the search radius immediately
        if r < n {
            let d = dist_sq_bounded_scalar::<D>(v, &self.vecs[r], best_d);
            update_best!(d, self.orig_idx[r]);
            r += 1;
        }
        if l_next > 0 {
            l_next -= 1;
            if best_orig == u32::MAX {
                let d = dist_sq_bounded_scalar::<D>(v, &self.vecs[l_next], best_d);
                update_best!(d, self.orig_idx[l_next]);
            } else {
                eval_idx!(l_next);
            }
        }

        // Interleaved closest-first outward scan in 4-wide SoA chunks for SSE2/NEON auto-vectorization
        while l_next > 0 && r < n {
            let dl = q_proj - self.keys[l_next - 1];
            let dr = self.keys[r] - q_proj;
            let l_ok = dl <= radius;
            let r_ok = dr <= radius;
            if !l_ok {
                l_next = 0;
                if !r_ok {
                    return (best_orig, best_d);
                }
                break;
            }
            if !r_ok {
                r = n;
                break;
            }
            if dl <= dr {
                if l_next >= 4 {
                    l_next -= 4;
                    scan_chunk4!(l_next);
                } else {
                    l_next -= 1;
                    eval_idx!(l_next);
                }
            } else if r + 4 <= n {
                scan_chunk4!(r);
                r += 4;
            } else {
                eval_idx!(r);
                r += 1;
            }
        }

        while l_next > 0 && (q_proj - self.keys[l_next - 1]) <= radius {
            if l_next >= 4 {
                l_next -= 4;
                scan_chunk4!(l_next);
            } else {
                l_next -= 1;
                eval_idx!(l_next);
            }
        }

        while r < n && (self.keys[r] - q_proj) <= radius {
            if r + 4 <= n {
                scan_chunk4!(r);
                r += 4;
            } else {
                eval_idx!(r);
                r += 1;
            }
        }

        (best_orig, best_d)
    }
}

/// Multi-threaded Mini-Batch K-Means clustering over fixed-dimension `D` perceptual block vectors
/// using exact projection-sorted Cauchy-Schwarz + orthonormal subspace pruning across all CPU cores.
/// Deterministic across runs and across thread counts.
fn kmeans_parallel_with_summaries<const D: usize>(
    samples: &[[f32; D]],
    sample_summaries: Option<&[BlockSummary]>,
    k_target: usize,
    iters: usize,
    mode: SortKeyMode,
    cancel: &AtomicBool,
) -> AmeResult<Vec<[f32; D]>> {
    if samples.is_empty() {
        return Ok(vec![[0.0f32; D]]);
    }
    let k = k_target.clamp(1, samples.len());
    if k == samples.len() {
        return Ok(samples.to_vec());
    }

    // Deterministic spread initialization across sample set
    let mut centroids: Vec<[f32; D]> = Vec::with_capacity(k);
    for c in 0..k {
        let idx = ((c as u64 * samples.len() as u64) / k as u64) as usize;
        centroids.push(samples[idx]);
    }

    let batch_size = samples.len().min(6144);
    let stride = (samples.len() / batch_size).max(1);
    let max_active = samples.len().div_ceil(stride);

    let mut index = CentroidIndex::<D>::with_capacity(k);
    let mut active_indices: Vec<usize> = Vec::with_capacity(max_active);
    let mut assignments: Vec<u32> = Vec::with_capacity(max_active);
    let mut total_sums: Vec<[f32; D]> = vec![[0.0f32; D]; k];
    let mut total_counts: Vec<u32> = vec![0u32; k];
    let mut touched: Vec<usize> = Vec::with_capacity(k);

    for iter in 0..iters {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        index.rebuild_from(&centroids, mode);

        // Subsample stride offset rotates each mini-batch iteration
        let start_offset = iter % stride;
        active_indices.clear();
        let mut idx = start_offset;
        while idx < samples.len() {
            active_indices.push(idx);
            idx += stride;
        }
        assignments.resize(active_indices.len(), 0);

        let num_threads = worker_thread_count(active_indices.len(), 128);
        let idx_ref = &index;

        if num_threads <= 1 {
            if let Some(sums) = sample_summaries {
                for (&si, out_a) in active_indices.iter().zip(assignments.iter_mut()) {
                    *out_a = idx_ref.find_nearest(&samples[si], &sums[si]).0;
                }
            } else {
                for (&si, out_a) in active_indices.iter().zip(assignments.iter_mut()) {
                    let s = compute_block_summary(&samples[si], mode);
                    *out_a = idx_ref.find_nearest(&samples[si], &s).0;
                }
            }
        } else {
            let chunk_len = active_indices.len().div_ceil(num_threads).max(1);
            std::thread::scope(|scope| {
                let mut idx_chunks = active_indices.chunks(chunk_len);
                let mut out_chunks = assignments.chunks_mut(chunk_len);
                let first_idx = idx_chunks.next();
                let first_out = out_chunks.next();

                for (ic, oc) in idx_chunks.zip(out_chunks) {
                    scope.spawn(move || {
                        if let Some(sums) = sample_summaries {
                            for (i, (&si, out_a)) in ic.iter().zip(oc.iter_mut()).enumerate() {
                                if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                                    return;
                                }
                                *out_a = idx_ref.find_nearest(&samples[si], &sums[si]).0;
                            }
                        } else {
                            for (i, (&si, out_a)) in ic.iter().zip(oc.iter_mut()).enumerate() {
                                if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                                    return;
                                }
                                let s = compute_block_summary(&samples[si], mode);
                                *out_a = idx_ref.find_nearest(&samples[si], &s).0;
                            }
                        }
                    });
                }

                // Execute first slice on the calling thread to avoid an extra OS thread spawn
                if let (Some(ic), Some(oc)) = (first_idx, first_out) {
                    if let Some(sums) = sample_summaries {
                        for (i, (&si, out_a)) in ic.iter().zip(oc.iter_mut()).enumerate() {
                            if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            *out_a = idx_ref.find_nearest(&samples[si], &sums[si]).0;
                        }
                    } else {
                        for (i, (&si, out_a)) in ic.iter().zip(oc.iter_mut()).enumerate() {
                            if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            let s = compute_block_summary(&samples[si], mode);
                            *out_a = idx_ref.find_nearest(&samples[si], &s).0;
                        }
                    }
                }
            });
            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
        }

        // Deterministic sequential centroid accumulation (invariant to thread count)
        touched.clear();
        for (&si, &best) in active_indices.iter().zip(assignments.iter()) {
            let ci = best as usize;
            if total_counts[ci] == 0 {
                touched.push(ci);
            }
            total_counts[ci] += 1;
            let v = &samples[si];
            let s = &mut total_sums[ci];
            for j in 0..D {
                s[j] += v[j];
            }
        }

        for &ci in &touched {
            let inv = 1.0 / total_counts[ci] as f32;
            let s = &mut total_sums[ci];
            let c = &mut centroids[ci];
            for j in 0..D {
                c[j] = s[j] * inv;
                s[j] = 0.0;
            }
            total_counts[ci] = 0;
        }
    }

    Ok(centroids)
}

/// Multi-threaded nearest-centroid index assignment writing into a reusable `out` buffer.
fn assign_indices_with_index_into<const D: usize>(
    blocks: &[[f32; D]],
    summaries: &[BlockSummary],
    index: &CentroidIndex<D>,
    out: &mut Vec<u16>,
    cancel: &AtomicBool,
) -> AmeResult<()> {
    out.clear();
    if blocks.is_empty() {
        return Ok(());
    }
    debug_assert_eq!(blocks.len(), summaries.len());
    out.resize(blocks.len(), 0u16);
    let num_threads = worker_thread_count(blocks.len(), 256);

    if num_threads <= 1 {
        for (i, ((b, s), dst)) in blocks
            .iter()
            .zip(summaries.iter())
            .zip(out.iter_mut())
            .enumerate()
        {
            if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            *dst = index.find_nearest(b, s).0 as u16;
        }
        return Ok(());
    }

    let chunk_len = blocks.len().div_ceil(num_threads).max(1);
    std::thread::scope(|scope| {
        let mut blk_chunks = blocks.chunks(chunk_len);
        let mut sum_chunks = summaries.chunks(chunk_len);
        let mut out_chunks = out.chunks_mut(chunk_len);
        let first = (blk_chunks.next(), sum_chunks.next(), out_chunks.next());

        for ((bc, sc), oc) in blk_chunks.zip(sum_chunks).zip(out_chunks) {
            scope.spawn(move || {
                for (i, ((b, s), dst)) in bc.iter().zip(sc.iter()).zip(oc.iter_mut()).enumerate() {
                    if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    *dst = index.find_nearest(b, s).0 as u16;
                }
            });
        }

        if let (Some(bc), Some(sc), Some(oc)) = first {
            for (i, ((b, s), dst)) in bc.iter().zip(sc.iter()).zip(oc.iter_mut()).enumerate() {
                if (i & 255) == 0 && cancel.load(Ordering::Relaxed) {
                    break;
                }
                *dst = index.find_nearest(b, s).0 as u16;
            }
        }
    });

    if cancel.load(Ordering::Relaxed) {
        return Err(AmeError::Cancelled);
    }
    Ok(())
}

/// Multi-threaded exact nearest-centroid assignment returning `(best_index, squared_error)` per block.
#[cfg(test)]
fn assign_nearest_parallel<const D: usize>(
    blocks: &[[f32; D]],
    centroids: &[[f32; D]],
    mode: SortKeyMode,
) -> Vec<(u16, f32)> {
    if blocks.is_empty() || centroids.is_empty() {
        return Vec::new();
    }
    let index = CentroidIndex::<D>::build(centroids, mode);
    let mut out = vec![(0u16, 0.0f32); blocks.len()];
    let num_threads = worker_thread_count(blocks.len(), 256);

    if num_threads <= 1 {
        for (b, dst) in blocks.iter().zip(out.iter_mut()) {
            let s = compute_block_summary(b, mode);
            let (idx, d) = index.find_nearest(b, &s);
            *dst = (idx as u16, d);
        }
        return out;
    }

    let chunk_len = blocks.len().div_ceil(num_threads).max(1);
    let idx_ref = &index;
    std::thread::scope(|scope| {
        let mut blk_chunks = blocks.chunks(chunk_len);
        let mut out_chunks = out.chunks_mut(chunk_len);
        let first = (blk_chunks.next(), out_chunks.next());

        for (bc, oc) in blk_chunks.zip(out_chunks) {
            scope.spawn(move || {
                for (b, dst) in bc.iter().zip(oc.iter_mut()) {
                    let s = compute_block_summary(b, mode);
                    let (ci, d) = idx_ref.find_nearest(b, &s);
                    *dst = (ci as u16, d);
                }
            });
        }

        if let (Some(bc), Some(oc)) = first {
            for (b, dst) in bc.iter().zip(oc.iter_mut()) {
                let s = compute_block_summary(b, mode);
                let (ci, d) = idx_ref.find_nearest(b, &s);
                *dst = (ci as u16, d);
            }
        }
    });

    out
}

const VPTR_SKIP: u16 = u16::MAX;
const HICOLOR_MEMO_SIZE: usize = 2048;
const HICOLOR_TILE_CELLS: usize = 256;
const MAX_KMEANS_TRAIN_BLOCKS: usize = 36_864;

#[inline(always)]
fn load_remapped_cell(cells: &[AtomicU16], idx: usize, remap: &[u16]) -> u16 {
    let raw = cells[idx].load(Ordering::Relaxed);
    if raw == VPTR_SKIP {
        VPTR_SKIP
    } else {
        remap[raw as usize]
    }
}

/// Encodes per-block VPTR commands (`VPTR_SKIP` = skip unchanged block, `0..8191` = remapped codebook index)
/// directly into a reusable `out` buffer so VPTR packing and LCW compression run concurrently per worker.
fn encode_vptr_stream_remapped(cells: &[AtomicU16], remap: &[u16], out: &mut Vec<u8>) {
    out.clear();
    let reserve_hint = cells.len();
    if out.capacity() < reserve_hint {
        out.reserve(reserve_hint - out.capacity());
    }
    let n = cells.len();
    let mut i = 0usize;

    while i < n {
        let cur = load_remapped_cell(cells, i, remap);
        // Skip run (`action 0`, up to 0x1FFF)
        if cur == VPTR_SKIP {
            let mut run = 1usize;
            while i + run < n
                && run < 0x1FFF
                && cells[i + run].load(Ordering::Relaxed) == VPTR_SKIP
            {
                run += 1;
            }
            let word = run as u16;
            out.extend_from_slice(&word.to_le_bytes());
            i += run;
            continue;
        }

        // Identical block repeat run
        let mut rep = 1usize;
        while i + rep < n && rep < 255 && load_remapped_cell(cells, i + rep, remap) == cur {
            rep += 1;
        }
        if rep >= 2 {
            if cur < 256 {
                // Action 1: even count 2..=64 in 2 bytes
                let even = (rep.min(64)) & !1;
                let count_bits = ((even / 2) - 1) as u16;
                let word = (1u16 << 13) | (count_bits << 8) | (cur & 0xFF);
                out.extend_from_slice(&word.to_le_bytes());
                i += even;
                continue;
            }
            if rep >= 3 {
                // Action 5: 13-bit index + 1-byte repeat count (3 bytes total for 3..=255 blocks)
                let word = (5u16 << 13) | (cur & 0x1FFF);
                out.extend_from_slice(&word.to_le_bytes());
                out.push(rep as u8);
                i += rep;
                continue;
            }
        }

        // Run of 8-bit block indices (`action 2`: 1 base + even count of u8 indices)
        if cur < 256 {
            let mut small_run = 1usize;
            while i + small_run < n && small_run < 65 {
                let v = load_remapped_cell(cells, i + small_run, remap);
                if v != VPTR_SKIP && v < 256 {
                    small_run += 1;
                } else {
                    break;
                }
            }
            if small_run >= 3 {
                // Consume 1 + even count (so total odd in 3..=65)
                let extra_even = (small_run - 1) & !1;
                let count_bits = ((extra_even / 2) - 1) as u16;
                let word = (2u16 << 13) | (count_bits << 8) | (cur & 0xFF);
                out.extend_from_slice(&word.to_le_bytes());
                for k in 1..=extra_even {
                    let v = load_remapped_cell(cells, i + k, remap);
                    out.push((v & 0xFF) as u8);
                }
                i += 1 + extra_even;
                continue;
            }
        }

        // Single 13-bit codebook block (`action 3`)
        let word = (3u16 << 13) | (cur & 0x1FFF);
        out.extend_from_slice(&word.to_le_bytes());
        i += 1;
    }
}

/// Fast median-cut 256-color 6-bit Westwood palette builder for 8-bit VQA groups.
fn build_group_palette_6bit(frames_rgba: &[Vec<u8>]) -> ([[u8; 3]; 256], [u8; 768]) {
    // 5-bit-per-channel color histogram (32^3 = 32768 buckets)
    let mut hist = vec![0u32; 32768];
    for frame in frames_rgba {
        let px_count = frame.len() / 4;
        let stride = (px_count / 16384).max(1);
        let mut p = 0usize;
        while p < px_count {
            let o = p * 4;
            let r5 = (frame[o] >> 3) as usize;
            let g5 = (frame[o + 1] >> 3) as usize;
            let b5 = (frame[o + 2] >> 3) as usize;
            hist[(r5 << 10) | (g5 << 5) | b5] = hist[(r5 << 10) | (g5 << 5) | b5].saturating_add(1);
            p += stride;
        }
    }

    let mut entries: Vec<(u8, u8, u8, u32)> = Vec::new();
    for (idx, &cnt) in hist.iter().enumerate() {
        if cnt > 0 {
            let r5 = ((idx >> 10) & 31) as u8;
            let g5 = ((idx >> 5) & 31) as u8;
            let b5 = (idx & 31) as u8;
            entries.push((
                (r5 << 3) | (r5 >> 2),
                (g5 << 3) | (g5 >> 2),
                (b5 << 3) | (b5 >> 2),
                cnt,
            ));
        }
    }

    if entries.is_empty() {
        entries.push((0, 0, 0, 1));
    }

    // Median-cut boxes up to 256 colors
    let mut boxes: Vec<Vec<(u8, u8, u8, u32)>> = vec![entries];
    while boxes.len() < 256 {
        let mut best_box = None;
        let mut best_score = 0u64;
        let mut best_axis = 0usize;
        for (bi, b) in boxes.iter().enumerate() {
            if b.len() < 2 {
                continue;
            }
            let (mut rmin, mut rmax) = (255u8, 0u8);
            let (mut gmin, mut gmax) = (255u8, 0u8);
            let (mut bmin, mut bmax) = (255u8, 0u8);
            let mut pop = 0u64;
            for &(r, g, bl, c) in b {
                rmin = rmin.min(r);
                rmax = rmax.max(r);
                gmin = gmin.min(g);
                gmax = gmax.max(g);
                bmin = bmin.min(bl);
                bmax = bmax.max(bl);
                pop += c as u64;
            }
            let dr = (rmax - rmin) as u64;
            let dg = (gmax - gmin) as u64;
            let db = (bmax - bmin) as u64;
            let (axis, range) = if dg >= dr && dg >= db {
                (1, dg)
            } else if dr >= db {
                (0, dr)
            } else {
                (2, db)
            };
            let score = range * (pop.max(1));
            if score > best_score {
                best_score = score;
                best_box = Some(bi);
                best_axis = axis;
            }
        }
        let Some(bi) = best_box else {
            break;
        };
        let mut bx = boxes.swap_remove(bi);
        match best_axis {
            0 => bx.sort_unstable_by_key(|e| e.0),
            1 => bx.sort_unstable_by_key(|e| e.1),
            _ => bx.sort_unstable_by_key(|e| e.2),
        }
        let total: u64 = bx.iter().map(|e| e.3 as u64).sum();
        let half = total / 2;
        let mut acc = 0u64;
        let mut split = 1usize;
        for (i, e) in bx.iter().enumerate() {
            acc += e.3 as u64;
            if acc >= half && i + 1 < bx.len() {
                split = i + 1;
                break;
            }
        }
        let right = bx.split_off(split);
        boxes.push(bx);
        boxes.push(right);
    }

    let mut pal_rgb8 = [[0u8; 3]; 256];
    let mut pal_raw6 = [0u8; 768];
    for (i, bx) in boxes.iter().take(256).enumerate() {
        let mut sr = 0u64;
        let mut sg = 0u64;
        let mut sb = 0u64;
        let mut sw = 0u64;
        for &(r, g, b, w) in bx {
            let wu = w as u64;
            sr += r as u64 * wu;
            sg += g as u64 * wu;
            sb += b as u64 * wu;
            sw += wu;
        }
        let r8 = if sw > 0 { (sr / sw) as u8 } else { 0 };
        let g8 = if sw > 0 { (sg / sw) as u8 } else { 0 };
        let b8 = if sw > 0 { (sb / sw) as u8 } else { 0 };
        let r6 = r8 >> 2;
        let g6 = g8 >> 2;
        let b6 = b8 >> 2;
        pal_raw6[i * 3] = r6;
        pal_raw6[i * 3 + 1] = g6;
        pal_raw6[i * 3 + 2] = b6;
        pal_rgb8[i] = [
            (r6 << 2) | (r6 >> 4),
            (g6 << 2) | (g6 >> 4),
            (b6 << 2) | (b6 >> 4),
        ];
    }

    (pal_rgb8, pal_raw6)
}

/// Exact multi-threaded 5-bit RGB palette LUT builder using exact `(2*dr^2 + 4*dg^2)` pruning.
/// Produces a 100% bit-for-bit identical 32,768-byte LUT to exhaustive 32x32x32x256 search.
fn build_palette_lut_5bit(pal: &[[u8; 3]; 256]) -> Vec<u8> {
    let mut lut = vec![0u8; 32768];
    let num_threads = worker_thread_count(32, 4);

    let fill_r_slice = |r5_start: usize, lut_slice: &mut [u8]| {
        let mut cands: Vec<(i32, i32, u8)> = Vec::with_capacity(256);
        for (local_r, r_chunk) in lut_slice.chunks_exact_mut(1024).enumerate() {
            let r5 = r5_start + local_r;
            let r = ((r5 << 3) | (r5 >> 2)) as i32;
            for g5 in 0..32usize {
                let g = ((g5 << 3) | (g5 >> 2)) as i32;
                let mut min_base = i32::MAX;
                let mut bases = [0i32; 256];
                for (pi, p) in pal.iter().enumerate() {
                    let dr = r - p[0] as i32;
                    let dg = g - p[1] as i32;
                    let base = dr * dr * 2 + dg * dg * 4;
                    bases[pi] = base;
                    if base < min_base {
                        min_base = base;
                    }
                }
                // Any entry with base > min_base + 255^2 can never beat or tie the min_base entry
                let cutoff = min_base + 255 * 255;
                cands.clear();
                for (pi, &base) in bases.iter().enumerate() {
                    if base <= cutoff {
                        cands.push((base, pal[pi][2] as i32, pi as u8));
                    }
                }
                cands.sort_unstable_by_key(|&(base, _, pi)| (base, pi));

                let g_base = g5 << 5;
                for b5 in 0..32usize {
                    let b = ((b5 << 3) | (b5 >> 2)) as i32;
                    let mut best = 0u8;
                    let mut best_d = i32::MAX;
                    for &(base, pb, pi) in &cands {
                        if base > best_d {
                            break;
                        }
                        let db = b - pb;
                        let d = base + db * db;
                        if d < best_d || (d == best_d && pi < best) {
                            best_d = d;
                            best = pi;
                        }
                    }
                    r_chunk[g_base | b5] = best;
                }
            }
        }
    };

    if num_threads <= 1 {
        fill_r_slice(0, &mut lut);
    } else {
        let r_per_thread = 32usize.div_ceil(num_threads).max(1);
        std::thread::scope(|scope| {
            let mut chunks = lut.chunks_mut(r_per_thread * 1024).enumerate();
            let first = chunks.next();
            for (ti, slice) in chunks {
                let r5_start = ti * r_per_thread;
                scope.spawn(move || fill_r_slice(r5_start, slice));
            }
            if let Some((ti, slice)) = first {
                fill_r_slice(ti * r_per_thread, slice);
            }
        });
    }
    lut
}

struct PreparedVqaAudio {
    samples: Vec<i16>,
    sample_rate: u16,
    channels: u8,
    compressed: bool,
    st_l: ImaState,
    st_r: ImaState,
    cursor_frames: usize,
    total_frames: usize,
}

impl PreparedVqaAudio {
    fn from_option(audio: Option<&DecodedAudio>, options: &VideoConvertOptions) -> Option<Self> {
        if options.strip_audio {
            return None;
        }
        let src = audio?;
        if src.samples_i16.is_empty() || src.sample_rate == 0 {
            return None;
        }
        let channels = if src.channels >= 2 { 2u16 } else { 1u16 };
        let mut samples = if src.sample_rate > u16::MAX as u32 {
            resample_interleaved_i16(&src.samples_i16, channels, src.sample_rate, 44100)
        } else {
            src.samples_i16.clone()
        };
        let target_sr = if src.sample_rate > u16::MAX as u32 {
            44100u16
        } else {
            src.sample_rate as u16
        };
        apply_pcm_volume_gain(&mut samples, options.audio_volume_percent);
        let total_frames = samples.len() / channels as usize;
        if total_frames == 0 {
            return None;
        }
        Some(Self {
            samples,
            sample_rate: target_sr,
            channels: channels as u8,
            compressed: options.vqa_audio_compressed,
            st_l: ImaState::new(0, 0),
            st_r: ImaState::new(0, 0),
            cursor_frames: 0,
            total_frames,
        })
    }

    fn estimated_total_bytes(&self, num_video_frames: usize) -> u64 {
        let ch = self.channels as u64;
        let total_samples = self.total_frames as u64 * ch;
        let payload = if self.compressed {
            total_samples.div_ceil(2)
        } else {
            total_samples * 2
        };
        payload + (num_video_frames as u64) * 10
    }

    fn emit_frame_chunk(
        &mut self,
        frame_idx: usize,
        num_video_frames: usize,
        fps: f64,
        vqa_version: u16,
        out: &mut Vec<u8>,
    ) {
        if self.cursor_frames >= self.total_frames {
            return;
        }
        let mut target_end = if frame_idx + 1 >= num_video_frames {
            self.total_frames
        } else {
            (((frame_idx + 1) as f64 / fps) * self.sample_rate as f64).round() as usize
        };
        target_end = target_end.min(self.total_frames);
        if self.compressed && frame_idx + 1 < num_video_frames {
            // Keep per-frame audio chunk even-aligned for crisp nibble packing
            let delta = target_end.saturating_sub(self.cursor_frames);
            target_end = self.cursor_frames + (delta & !1);
        }
        if target_end <= self.cursor_frames {
            return;
        }

        let ch = self.channels as usize;
        let slice = &self.samples[self.cursor_frames * ch..target_end * ch];
        self.cursor_frames = target_end;

        if self.compressed {
            let encoded = if ch == 1 {
                self.st_l.encode_nibbles(slice)
            } else if vqa_version >= 3 {
                // VQA v3 split-half stereo: all Left nibbles then all Right nibbles
                let frames_n = slice.len() / 2;
                let mut left = Vec::with_capacity(frames_n);
                let mut right = Vec::with_capacity(frames_n);
                for pair in slice.chunks_exact(2) {
                    left.push(pair[0]);
                    right.push(pair[1]);
                }
                let mut buf = self.st_l.encode_nibbles(&left);
                buf.extend_from_slice(&self.st_r.encode_nibbles(&right));
                buf
            } else {
                // VQA v2 nibble-interleaved stereo (low = L, high = R)
                let mut buf = Vec::with_capacity(slice.len() / 2);
                for pair in slice.chunks_exact(2) {
                    let lo = self.st_l.encode_sample(pair[0]);
                    let hi = self.st_r.encode_sample(pair[1]);
                    buf.push(lo | (hi << 4));
                }
                buf
            };
            write_iff_chunk(out, b"SND2", &encoded);
        } else {
            let mut raw = Vec::with_capacity(slice.len() * 2);
            for &s in slice {
                raw.extend_from_slice(&s.to_le_bytes());
            }
            write_iff_chunk(out, b"SND0", &raw);
        }
    }
}

#[inline(always)]
fn hash_block_555<const NPX: usize>(blk: &[u16; NPX]) -> usize {
    let mut h: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut i = 0usize;
    while i + 4 <= NPX {
        let w = (blk[i] as u64)
            | ((blk[i + 1] as u64) << 16)
            | ((blk[i + 2] as u64) << 32)
            | ((blk[i + 3] as u64) << 48);
        h = (h ^ w).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        i += 4;
    }
    while i < NPX {
        h = (h ^ (blk[i] as u64)).wrapping_mul(0x94D0_49BB_1331_11EB);
        i += 1;
    }
    ((h ^ (h >> 32)).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 53) as usize
}

#[inline(always)]
fn hash_u64_block(mut x: u64) -> usize {
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    (x ^ (x >> 31)) as usize
}

#[inline]
fn emit_monotonic_progress(
    reported: &mut u32,
    target: u32,
    total: u32,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) {
    let clamped = target.min(total);
    if clamped > *reported {
        *reported = clamped;
        on_progress(clamped, total, "encoding");
    }
}

/// Reusable per-worker LCW compressor context pooled across all keyframe groups.
struct LcwWorkerCtx {
    scratch: LcwScratch,
    lcw_buf: Vec<u8>,
    raw_buf: Vec<u8>,
}

/// Reusable heap workspace for VQA Hi-Color group encoding using compact `[u16; NPX]` RGB555 blocks,
/// eliminating hundreds of megabytes of `[f32; D]` DRAM traffic and page-fault churn per group.
struct HicolorGroupScratch<const NPX: usize, const D: usize> {
    all_blocks_555: Vec<[u16; NPX]>,
    group_cells: Vec<AtomicU16>,
    changed_indices: Vec<u32>,
    train_indices: Vec<u32>,
    train_vecs: Vec<[f32; D]>,
    train_sums: Vec<BlockSummary>,
    remap: Vec<u16>,
    quant_index: CentroidIndex<D>,
}

impl<const NPX: usize, const D: usize> HicolorGroupScratch<NPX, D> {
    fn new() -> Self {
        Self {
            all_blocks_555: Vec::new(),
            group_cells: Vec::new(),
            changed_indices: Vec::new(),
            train_indices: Vec::new(),
            train_vecs: Vec::new(),
            train_sums: Vec::new(),
            remap: Vec::new(),
            quant_index: CentroidIndex::<D>::with_capacity(0),
        }
    }
}

#[derive(Clone, Copy, Default)]
struct DedupSlot8Bit {
    key: u64,
    count: u32,
    unique_id: u32,
}

struct Frame8BitData {
    vpt_raw: Vec<u8>,
    ns_pos: Vec<u32>,
    ns_keys: Vec<u64>,
    ns_uids: Vec<u32>,
}

impl Frame8BitData {
    fn new() -> Self {
        Self {
            vpt_raw: Vec::new(),
            ns_pos: Vec::new(),
            ns_keys: Vec::new(),
            ns_uids: Vec::new(),
        }
    }
}

/// Reusable heap workspace for VQA 8-bit paletted group encoding with open-addressed `u64` (`[u8; 8]`)
/// block deduplication across frames so K-Means and nearest-neighbor search run only on unique blocks.
struct PalettedGroupScratch {
    frames: Vec<Mutex<Frame8BitData>>,
    dedup_table: Vec<DedupSlot8Bit>,
    unique_keys: Vec<u64>,
    unique_counts: Vec<u32>,
    unique_vecs: Vec<[f32; 24]>,
    unique_sums: Vec<BlockSummary>,
    unique_assigned: Vec<u16>,
    train_vecs: Vec<[f32; 24]>,
    train_sums: Vec<BlockSummary>,
    quant_index: CentroidIndex<24>,
}

impl PalettedGroupScratch {
    fn new() -> Self {
        Self {
            frames: Vec::new(),
            dedup_table: Vec::new(),
            unique_keys: Vec::new(),
            unique_counts: Vec::new(),
            unique_vecs: Vec::new(),
            unique_sums: Vec::new(),
            unique_assigned: Vec::new(),
            train_vecs: Vec::new(),
            train_sums: Vec::new(),
            quant_index: CentroidIndex::<24>::with_capacity(0),
        }
    }
}

/// Encodes one VQA v3 Hi-Color keyframe group for either `4x4` (`BH=4, NPX=16, D=48`)
/// or `4x2` (`BH=2, NPX=8, D=24`) blocks, populating `scratch.group_cells` and `scratch.remap`.
#[allow(clippy::too_many_arguments)]
fn encode_hicolor_group_blocks<const BH: usize, const NPX: usize, const D: usize>(
    group_frames: &[Vec<u8>],
    enc_w: usize,
    bx_count: usize,
    by_count: usize,
    num_blocks: usize,
    delta_err: f32,
    scratch: &mut HicolorGroupScratch<NPX, D>,
    cancel: &AtomicBool,
    group_start: usize,
    total_frames_u32: u32,
    reported_progress: &mut u32,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) -> AmeResult<(Vec<u8>, usize)> {
    let group_len = group_frames.len();
    let num_cells = bx_count * by_count;
    let total_blocks = group_len * num_cells;
    let total_rows = group_len * by_count;
    if scratch.all_blocks_555.len() < total_blocks {
        scratch.all_blocks_555.resize(total_blocks, [0u16; NPX]);
    }
    let all_blocks_555 = &mut scratch.all_blocks_555[..total_blocks];

    let extract_rows = |row_start: usize, blk_slice: &mut [[u16; NPX]]| {
        for (local_row, row_blks) in blk_slice.chunks_exact_mut(bx_count).enumerate() {
            if (local_row & 15) == 0 && cancel.load(Ordering::Relaxed) {
                return;
            }
            let global_row = row_start + local_row;
            let fi = global_row / by_count;
            let by = global_row % by_count;
            let rgba = &group_frames[fi];

            for (bx, dst_blk) in row_blks.iter_mut().enumerate() {
                let mut blk555 = [0u16; NPX];
                let mut k = 0usize;
                for dy in 0..BH {
                    let bayer_row = &BAYER_4X4[dy & 3];
                    let row_px = (by * BH + dy) * enc_w + bx * 4;
                    for dx in 0..4 {
                        let p = (row_px + dx) * 4;
                        let d = bayer_row[dx] >> 1;
                        let r5 = (((rgba[p] as i32 + d).clamp(0, 255) as u16) >> 3) & 31;
                        let g5 = (((rgba[p + 1] as i32 + d).clamp(0, 255) as u16) >> 3) & 31;
                        let b5 = (((rgba[p + 2] as i32 + d).clamp(0, 255) as u16) >> 3) & 31;
                        blk555[k] = (r5 << 10) | (g5 << 5) | b5;
                        k += 1;
                    }
                }
                *dst_blk = blk555;
            }
        }
    };

    let ext_threads = worker_thread_count(total_blocks, 1024).min(total_rows.max(1));
    if ext_threads <= 1 {
        extract_rows(0, all_blocks_555);
    } else {
        let rows_per_thread = total_rows.div_ceil(ext_threads).max(1);
        let chunk_blocks = rows_per_thread * bx_count;
        std::thread::scope(|scope| {
            let mut b_chunks = all_blocks_555.chunks_mut(chunk_blocks).enumerate();
            let first = b_chunks.next();

            for (ti, bc) in b_chunks {
                let row_start = ti * rows_per_thread;
                scope.spawn(move || extract_rows(row_start, bc));
            }
            if let Some((ti, bc)) = first {
                extract_rows(ti * rows_per_thread, bc);
            }
        });
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AmeError::Cancelled);
    }

    // Build motion-preferential K-Means training pool from Frame 0 + temporally changed blocks
    scratch.changed_indices.clear();
    if group_len > 1 && num_cells > 0 {
        let rem_blocks = total_blocks - num_cells;
        let scan_stride = (rem_blocks / 131_072).max(1);
        let mut idx = num_cells;
        while idx < total_blocks {
            if all_blocks_555[idx] != all_blocks_555[idx - num_cells] {
                scratch.changed_indices.push(idx as u32);
            }
            idx += scan_stride;
        }
    }

    let motion_cap = (MAX_KMEANS_TRAIN_BLOCKS * 2) / 3;
    let motion_take = scratch.changed_indices.len().min(motion_cap);
    let f0_take = (MAX_KMEANS_TRAIN_BLOCKS - motion_take).min(num_cells).max(1);

    scratch.train_indices.clear();
    if f0_take >= num_cells {
        for ci in 0..num_cells {
            scratch.train_indices.push(ci as u32);
        }
    } else {
        for k in 0..f0_take {
            let ci = ((k as u64 * num_cells as u64) / f0_take as u64) as u32;
            scratch.train_indices.push(ci);
        }
    }
    if motion_take > 0 {
        let clen = scratch.changed_indices.len();
        if motion_take >= clen {
            scratch
                .train_indices
                .extend_from_slice(&scratch.changed_indices);
        } else {
            for k in 0..motion_take {
                let pos = ((k as u64 * clen as u64) / motion_take as u64) as usize;
                scratch.train_indices.push(scratch.changed_indices[pos]);
            }
        }
    }

    // Expand only the subsampled training blocks into `[f32; D]` + `BlockSummary`
    let train_len = scratch.train_indices.len();
    scratch.train_vecs.resize(train_len, [0.0f32; D]);
    scratch
        .train_sums
        .resize(train_len, BlockSummary::default());
    {
        let blocks_ref = &*all_blocks_555;
        let idx_slice = &scratch.train_indices[..];
        let expand_threads = worker_thread_count(train_len, 512);
        if expand_threads <= 1 {
            for ((&bi, dst_v), dst_s) in idx_slice
                .iter()
                .zip(scratch.train_vecs.iter_mut())
                .zip(scratch.train_sums.iter_mut())
            {
                let v = expand_block_555_to_yuv::<NPX, D>(&blocks_ref[bi as usize]);
                *dst_s = compute_block_summary(&v, SortKeyMode::Channel0Mean);
                *dst_v = v;
            }
        } else {
            let chunk_n = train_len.div_ceil(expand_threads).max(1);
            std::thread::scope(|scope| {
                let mut ic = idx_slice.chunks(chunk_n);
                let mut vc = scratch.train_vecs.chunks_mut(chunk_n);
                let mut sc = scratch.train_sums.chunks_mut(chunk_n);
                let first = (ic.next(), vc.next(), sc.next());
                for ((i_sub, v_sub), s_sub) in ic.zip(vc).zip(sc) {
                    scope.spawn(move || {
                        for ((&bi, dst_v), dst_s) in
                            i_sub.iter().zip(v_sub.iter_mut()).zip(s_sub.iter_mut())
                        {
                            let v = expand_block_555_to_yuv::<NPX, D>(&blocks_ref[bi as usize]);
                            *dst_s = compute_block_summary(&v, SortKeyMode::Channel0Mean);
                            *dst_v = v;
                        }
                    });
                }
                if let (Some(i_sub), Some(v_sub), Some(s_sub)) = first {
                    for ((&bi, dst_v), dst_s) in
                        i_sub.iter().zip(v_sub.iter_mut()).zip(s_sub.iter_mut())
                    {
                        let v = expand_block_555_to_yuv::<NPX, D>(&blocks_ref[bi as usize]);
                        *dst_s = compute_block_summary(&v, SortKeyMode::Channel0Mean);
                        *dst_v = v;
                    }
                }
            });
        }
    }

    let k_actual = num_blocks.min(train_len).clamp(1, 8191);
    let centroids = kmeans_parallel_with_summaries::<D>(
        &scratch.train_vecs,
        Some(&scratch.train_sums),
        k_actual,
        6,
        SortKeyMode::Channel0Mean,
        cancel,
    )?;

    emit_monotonic_progress(
        reported_progress,
        (group_start + group_len / 2) as u32,
        total_frames_u32,
        on_progress,
    );

    // Snap centroids to RGB555 and deduplicate identical blocks before nearest-centroid indexing
    let mut snapped_raw: Vec<([u16; NPX], usize)> = Vec::with_capacity(centroids.len());
    for (ci, cent) in centroids.iter().enumerate() {
        let mut blk555 = [0u16; NPX];
        for p in 0..NPX {
            let rgb = weighted_yuv_to_rgb(cent[p * 3], cent[p * 3 + 1], cent[p * 3 + 2]);
            blk555[p] = rgb8_to_rgb555(rgb[0], rgb[1], rgb[2]);
        }
        snapped_raw.push((blk555, ci));
    }
    snapped_raw.sort_unstable();
    let mut unique_snapped: Vec<(usize, [u16; NPX])> = Vec::with_capacity(snapped_raw.len());
    for &(ref blk, ci) in &snapped_raw {
        if unique_snapped.last().map(|x| &x.1) != Some(blk) {
            unique_snapped.push((ci, *blk));
        }
    }
    unique_snapped.sort_unstable_by_key(|&(ci, _)| ci);

    let mut snapped_blocks: Vec<[u16; NPX]> = Vec::with_capacity(unique_snapped.len());
    let mut quant_centroids: Vec<[f32; D]> = Vec::with_capacity(unique_snapped.len());
    for &(_, ref blk) in &unique_snapped {
        snapped_blocks.push(*blk);
        quant_centroids.push(expand_block_555_to_yuv::<NPX, D>(blk));
    }

    scratch
        .quant_index
        .rebuild_from(&quant_centroids, SortKeyMode::Channel0Mean);
    if scratch.group_cells.len() < total_blocks {
        scratch
            .group_cells
            .resize_with(total_blocks, || AtomicU16::new(VPTR_SKIP));
    }

    // Cell-partitioned dynamic tile assignment across the entire group (single thread barrier)
    let delta_thresh_sq = delta_err * delta_err * (D as f32);
    let num_tiles = num_cells.div_ceil(HICOLOR_TILE_CELLS);
    let assign_threads = worker_thread_count(num_cells, HICOLOR_TILE_CELLS).min(num_tiles.max(1));
    let next_tile = AtomicUsize::new(0);
    let use_avx2 = scratch.quant_index.use_avx2;

    {
        let blocks_555_ref = &scratch.all_blocks_555[..total_blocks];
        let group_cells_ref = &scratch.group_cells[..total_blocks];
        let idx_ref = &scratch.quant_index;
        let qcent_ref = &quant_centroids;
        let next_tile_ref = &next_tile;

        let run_assign_worker = || {
            let mut memo: Vec<([u16; NPX], u16, bool)> =
                vec![([0u16; NPX], 0u16, false); HICOLOR_MEMO_SIZE];
            let mut prev_tile_vecs: Vec<[f32; D]> = vec![[0.0f32; D]; HICOLOR_TILE_CELLS];
            let mut prev_tile_idx = [VPTR_SKIP; HICOLOR_TILE_CELLS];

            loop {
                if cancel.load(Ordering::Relaxed) {
                    return;
                }
                let tile_id = next_tile_ref.fetch_add(1, Ordering::Relaxed);
                if tile_id >= num_tiles {
                    return;
                }
                let cell_start = tile_id * HICOLOR_TILE_CELLS;
                let cell_end = (cell_start + HICOLOR_TILE_CELLS).min(num_cells);
                let tile_len = cell_end - cell_start;

                for local_i in 0..group_len {
                    if (local_i & 3) == 0 && cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let frame_off = local_i * num_cells;
                    let cur_slice = &blocks_555_ref[frame_off + cell_start..frame_off + cell_end];
                    let dst_slice = &group_cells_ref[frame_off + cell_start..frame_off + cell_end];

                    if local_i == 0 {
                        for i in 0..tile_len {
                            let cur_555 = cur_slice[i];
                            let slot = hash_block_555(&cur_555);
                            let best_idx = if memo[slot].2 && memo[slot].0 == cur_555 {
                                memo[slot].1
                            } else {
                                let yuv = expand_block_555_to_yuv::<NPX, D>(&cur_555);
                                let s = compute_block_summary(&yuv, SortKeyMode::Channel0Mean);
                                let idx = idx_ref.find_nearest(&yuv, &s).0 as u16;
                                memo[slot] = (cur_555, idx, true);
                                idx
                            };
                            prev_tile_vecs[i] = qcent_ref[best_idx as usize];
                            prev_tile_idx[i] = best_idx;
                            dst_slice[i].store(best_idx, Ordering::Relaxed);
                        }
                    } else {
                        let prev_off = (local_i - 1) * num_cells;
                        let prev_slice =
                            &blocks_555_ref[prev_off + cell_start..prev_off + cell_end];
                        for i in 0..tile_len {
                            let cur_555 = cur_slice[i];
                            if cur_555 == prev_slice[i] {
                                dst_slice[i].store(VPTR_SKIP, Ordering::Relaxed);
                                continue;
                            }
                            let slot = hash_block_555(&cur_555);
                            if memo[slot].2 && memo[slot].0 == cur_555 {
                                let best_idx = memo[slot].1;
                                if best_idx == prev_tile_idx[i] {
                                    dst_slice[i].store(VPTR_SKIP, Ordering::Relaxed);
                                    continue;
                                }
                                let yuv = expand_block_555_to_yuv::<NPX, D>(&cur_555);
                                if dist_sq_bounded_with_flag::<D>(
                                    &yuv,
                                    &prev_tile_vecs[i],
                                    delta_thresh_sq,
                                    use_avx2,
                                ) <= delta_thresh_sq
                                {
                                    dst_slice[i].store(VPTR_SKIP, Ordering::Relaxed);
                                    continue;
                                }
                                prev_tile_vecs[i] = qcent_ref[best_idx as usize];
                                prev_tile_idx[i] = best_idx;
                                dst_slice[i].store(best_idx, Ordering::Relaxed);
                            } else {
                                let yuv = expand_block_555_to_yuv::<NPX, D>(&cur_555);
                                if dist_sq_bounded_with_flag::<D>(
                                    &yuv,
                                    &prev_tile_vecs[i],
                                    delta_thresh_sq,
                                    use_avx2,
                                ) <= delta_thresh_sq
                                {
                                    dst_slice[i].store(VPTR_SKIP, Ordering::Relaxed);
                                    continue;
                                }
                                let s = compute_block_summary(&yuv, SortKeyMode::Channel0Mean);
                                let best_idx = idx_ref.find_nearest(&yuv, &s).0 as u16;
                                memo[slot] = (cur_555, best_idx, true);
                                if best_idx == prev_tile_idx[i] {
                                    dst_slice[i].store(VPTR_SKIP, Ordering::Relaxed);
                                    continue;
                                }
                                prev_tile_vecs[i] = qcent_ref[best_idx as usize];
                                prev_tile_idx[i] = best_idx;
                                dst_slice[i].store(best_idx, Ordering::Relaxed);
                            }
                        }
                    }
                }
            }
        };

        if assign_threads <= 1 {
            run_assign_worker();
        } else {
            std::thread::scope(|scope| {
                for _ in 1..assign_threads {
                    scope.spawn(run_assign_worker);
                }
                run_assign_worker();
            });
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AmeError::Cancelled);
    }

    // Frequency-sort used centroids descending so the top-256 hottest blocks occupy indices 0..=255
    let u_len = snapped_blocks.len();
    let mut counts = vec![0u32; u_len];
    for cell_atom in &scratch.group_cells[..total_blocks] {
        let v = cell_atom.load(Ordering::Relaxed);
        if v != VPTR_SKIP {
            counts[v as usize] += 1;
        }
    }
    let mut order: Vec<usize> = (0..u_len).filter(|&ci| counts[ci] > 0).collect();
    if order.is_empty() {
        order.push(0);
    }
    order.sort_unstable_by(|&a, &b| counts[b].cmp(&counts[a]).then_with(|| a.cmp(&b)));

    scratch.remap.clear();
    scratch.remap.resize(u_len, 0u16);
    let mut cb_raw = Vec::with_capacity(order.len() * NPX * 2);
    for (new_idx, &old_idx) in order.iter().enumerate() {
        scratch.remap[old_idx] = new_idx as u16;
        for &px555 in &snapped_blocks[old_idx] {
            cb_raw.extend_from_slice(&px555.to_le_bytes());
        }
    }

    emit_monotonic_progress(
        reported_progress,
        (group_start + (group_len * 3) / 4) as u32,
        total_frames_u32,
        on_progress,
    );

    Ok((cb_raw, order.len()))
}

fn write_vqa_zero_placeholder<W: Write + ?Sized>(writer: &mut W, mut len: u64) -> AmeResult<()> {
    let zeros = [0u8; 8192];
    while len > 0 {
        let take = (len as usize).min(zeros.len());
        writer.write_all(&zeros[..take])?;
        len -= take as u64;
    }
    Ok(())
}

/// Encodes RGBA frames + optional audio into a Westwood VQA file (v3 Hi-Color 15-bit or v2 8-bit)
/// returned as an in-memory byte vector.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn encode_vqa(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    hicolor: bool,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) -> AmeResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    encode_vqa_to_writer(
        width,
        height,
        fps,
        frame_count,
        get_frame,
        audio,
        hicolor,
        options,
        cancel,
        on_progress,
        &mut cursor,
    )?;
    Ok(cursor.into_inner())
}

/// Streams Westwood VQA (v3 Hi-Color 15-bit or v2 8-bit) directly into a seekable writer
/// (e.g. `BufWriter<File>`) with constant low RAM usage, patching `FORM`/`VQHD`/`FINF` in place.
#[allow(clippy::too_many_arguments)]
pub fn encode_vqa_to_writer<W: Write + Seek + ?Sized>(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    hicolor: bool,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    writer: &mut W,
) -> AmeResult<()> {
    if frame_count == 0 {
        return Err(AmeError::DecodeError(
            "Cannot encode VQA with zero frames".to_string(),
        ));
    }
    if frame_count > u16::MAX as usize {
        return Err(AmeError::DecodeError(format!(
            "VQA format supports at most {} frames (got {})",
            u16::MAX,
            frame_count
        )));
    }
    if width == 0 || height == 0 || width > MAX_VQA_DIM || height > MAX_VQA_DIM {
        return Err(AmeError::DecodeError(format!(
            "Invalid VQA output dimensions: {}x{}",
            width, height
        )));
    }

    let block_w: usize = 4;
    let block_h: usize = if hicolor && (height as usize) % 4 == 0 {
        4
    } else {
        2
    };
    let enc_w = ((width as usize).max(block_w) + block_w - 1) / block_w * block_w;
    let enc_h = ((height as usize).max(block_h) + block_h - 1) / block_h * block_h;
    let bx_count = enc_w / block_w;
    let by_count = enc_h / block_h;
    let num_cells = bx_count * by_count;

    let fps_u8 = fps.round().clamp(1.0, 60.0) as u8;
    let eff_fps = fps_u8 as f64;
    let vqa_version: u16 = if hicolor { 3 } else { 2 };

    let mut prep_audio = PreparedVqaAudio::from_option(audio, options);
    let est_audio_bytes = prep_audio
        .as_ref()
        .map(|a| a.estimated_total_bytes(frame_count))
        .unwrap_or(0);

    // Fixed container overhead (FORM + VQHD + LINF/CINF + FINF)
    let fixed_overhead = 12u64
        + (8 + VQHD_SIZE as u64)
        + if hicolor { 24 } else { 0 }
        + (8 + (frame_count as u64) * 4);

    let (mut num_blocks, mut max_kf_dist, mut delta_err, target_video_budget) =
        match options.rate_control {
            VideoRateControl::Quality { quality } => {
                let q = (quality.clamp(1, 100) as f32) / 100.0;
                let nb = (256.0 + q * (3200.0 - 256.0)).round() as usize;
                let kf = (40.0 - q * 25.0).round() as usize;
                let de = 4.5 - q * 3.7;
                (nb, kf.clamp(15, 40), de.clamp(0.8, 4.5), None)
            }
            VideoRateControl::TargetSize { max_bytes } => {
                let video_budget = max_bytes.saturating_sub(fixed_overhead + est_audio_bytes);
                let bpf = (video_budget as f64) / (frame_count as f64);
                let init_kf = if bpf < 1500.0 {
                    36usize
                } else if bpf < 5000.0 {
                    24usize
                } else {
                    16usize
                };
                let eff_span = init_kf.min(frame_count).max(1) as f64;
                let cb_bytes_per_block = if hicolor {
                    (block_w * block_h * 2) as f64
                } else {
                    8.0
                };
                let init_nb = ((bpf * eff_span * 0.32) / cb_bytes_per_block)
                    .round()
                    .clamp(24.0, 2400.0) as usize;
                let init_de = if bpf < 1500.0 {
                    12.0f32
                } else if bpf < 4000.0 {
                    6.5f32
                } else {
                    2.5f32
                };
                (init_nb, init_kf, init_de, Some(video_budget))
            }
        };

    let max_allowed_blocks = if hicolor { 8191usize } else { 3500usize };
    num_blocks = num_blocks.clamp(16, max_allowed_blocks);

    let start_pos = writer.stream_position()?;
    let finf_len = frame_count * 4;
    let body_base_offset = fixed_overhead;
    write_vqa_zero_placeholder(writer, body_base_offset)?;

    let mut body_len: u64 = 0;
    let mut frame_buf: Vec<u8> = Vec::with_capacity(65_536);
    let mut frame_rel_offsets: Vec<(u64, u32)> = Vec::with_capacity(frame_count);
    let mut max_blocks_used: u16 = 0;
    let mut max_frame_chunk: u16 = 0;
    let mut actual_video_bytes: u64 = 0;

    // Reusable scratch workspaces and persistent per-worker LCW hash tables across all groups
    let mut scratch_48: HicolorGroupScratch<16, 48> = HicolorGroupScratch::new();
    let mut scratch_24: HicolorGroupScratch<8, 24> = HicolorGroupScratch::new();
    let mut scratch_8bit = PalettedGroupScratch::new();
    let mut lcw_pool: Vec<LcwWorkerCtx> = Vec::new();
    let total_frames_u32 = frame_count as u32;
    let mut reported_progress: u32 = 0;

    let mut frame_cursor = 0usize;
    let mut carry_frame: Option<Vec<u8>> = None;

    while frame_cursor < frame_count {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        // Load one keyframe group (splitting early on automatic scene cuts); keep the opening
        // group short so live FPS, ETA, and output size appear immediately after startup.
        let mut group_frames: Vec<Vec<u8>> = Vec::new();
        let group_start = frame_cursor;
        let group_frame_limit = if group_start == 0 {
            max_kf_dist.min(8)
        } else {
            max_kf_dist
        };

        while frame_cursor < frame_count && group_frames.len() < group_frame_limit {
            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            let raw = if let Some(cached) = carry_frame.take() {
                cached
            } else {
                let f = get_frame(frame_cursor)?;
                if width as usize == enc_w && height as usize == enc_h && f.len() == enc_w * enc_h * 4 {
                    f
                } else {
                    pad_frame_to_grid(&f, width as usize, height as usize, enc_w, enc_h)
                }
            };

            if let Some(prev) = group_frames.last() {
                if group_frames.len() >= 2 && frame_luma_mad(prev, &raw) > 42.0 {
                    // Scene cut detected — start a fresh codebook group on this frame
                    carry_frame = Some(raw);
                    break;
                }
            }

            group_frames.push(raw);
            frame_cursor += 1;

            let decode_ticks = group_frames.len() / 4;
            if decode_ticks > 0 {
                emit_monotonic_progress(
                    &mut reported_progress,
                    (group_start + decode_ticks) as u32,
                    total_frames_u32,
                    on_progress,
                );
            }
        }

        let group_len = group_frames.len();
        if group_len == 0 {
            break;
        }

        // Closed-loop TargetSize controller before each group
        if let Some(total_video_budget) = target_video_budget {
            if group_start > 0 {
                let expected = (total_video_budget as f64) * (group_start as f64 / frame_count as f64);
                let ratio = actual_video_bytes as f64 / expected.max(1.0);
                if ratio > 1.05 {
                    let shrink = (1.0 / ratio).clamp(0.45, 0.90);
                    num_blocks = ((num_blocks as f64 * shrink).round() as usize)
                        .clamp(16, max_allowed_blocks);
                    delta_err = (delta_err * (ratio as f32).clamp(1.15, 2.0)).clamp(0.8, 36.0);
                    max_kf_dist = (max_kf_dist + 4).min(48);
                } else if ratio < 0.80 {
                    let grow = (1.0 / ratio.max(0.5)).clamp(1.05, 1.35);
                    num_blocks = ((num_blocks as f64 * grow).round() as usize)
                        .clamp(32, max_allowed_blocks.min(2400));
                    delta_err = (delta_err * 0.88).clamp(0.8, 36.0);
                }
                // Hard remaining-budget clamp on final stretches
                let rem_budget = total_video_budget.saturating_sub(actual_video_bytes);
                let rem_frames = (frame_count - group_start).max(1) as u64;
                let rem_bpf = rem_budget / rem_frames;
                if rem_bpf < 512 {
                    num_blocks = num_blocks.min(24);
                    delta_err = delta_err.max(22.0);
                }
            }
        }

        if hicolor {
            // === VQA v3 Hi-Color 15-bit Encoding (4x4 standard, or 4x2 for heights like 140x110) ===
            let total_group_cells = group_len * num_cells;
            let (cb_raw, quant_count, group_cells_ref, remap_ref) = if block_h == 4 {
                let (cb, qc) = encode_hicolor_group_blocks::<4, 16, 48>(
                    &group_frames,
                    enc_w,
                    bx_count,
                    by_count,
                    num_blocks,
                    delta_err,
                    &mut scratch_48,
                    cancel,
                    group_start,
                    total_frames_u32,
                    &mut reported_progress,
                    on_progress,
                )?;
                (
                    cb,
                    qc,
                    &scratch_48.group_cells[..total_group_cells],
                    &scratch_48.remap[..],
                )
            } else {
                let (cb, qc) = encode_hicolor_group_blocks::<2, 8, 24>(
                    &group_frames,
                    enc_w,
                    bx_count,
                    by_count,
                    num_blocks,
                    delta_err,
                    &mut scratch_24,
                    cancel,
                    group_start,
                    total_frames_u32,
                    &mut reported_progress,
                    on_progress,
                )?;
                (
                    cb,
                    qc,
                    &scratch_24.group_cells[..total_group_cells],
                    &scratch_24.remap[..],
                )
            };
            for buf in group_frames.drain(..) {
                crate::state::recycle_thread_stream_rgba_buf(buf);
            }
            max_blocks_used = max_blocks_used.max(quant_count.min(u16::MAX as usize) as u16);

            // Dynamic work-queue VPTR stream packing + LCW compression across all CPU cores
            let est_lcw_bytes = cb_raw.len() + total_group_cells * 2;
            let total_tasks = group_len + 1;
            let lcw_threads = if est_lcw_bytes >= 16_384 {
                worker_thread_count(total_tasks, 1)
            } else {
                1
            };
            while lcw_pool.len() < lcw_threads.max(1) {
                lcw_pool.push(LcwWorkerCtx {
                    scratch: LcwScratch::new(),
                    lcw_buf: Vec::new(),
                    raw_buf: Vec::new(),
                });
            }

            let rem_ticks = (group_start + group_len).saturating_sub(reported_progress as usize);
            let tick_threshold = group_len.saturating_sub(rem_ticks);

            let mut vqfl_body = Vec::new();
            let mut vqfr_bodies: Vec<Vec<u8>>;

            if lcw_threads <= 1 {
                let ctx = &mut lcw_pool[0];
                write_iff_chunk_prefer_lcw_with_scratch(
                    &mut vqfl_body,
                    b"CBF0",
                    b"CBFZ",
                    &cb_raw,
                    true,
                    &mut ctx.lcw_buf,
                    &mut ctx.scratch,
                );
                vqfr_bodies = Vec::with_capacity(group_len);
                for fi in 0..group_len {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(AmeError::Cancelled);
                    }
                    let f_cells = &group_cells_ref[fi * num_cells..(fi + 1) * num_cells];
                    encode_vptr_stream_remapped(f_cells, remap_ref, &mut ctx.raw_buf);
                    let mut body = Vec::with_capacity(ctx.raw_buf.len() + 16);
                    write_iff_chunk_prefer_lcw_with_scratch(
                        &mut body,
                        b"VPTR",
                        b"VPRZ",
                        &ctx.raw_buf,
                        true,
                        &mut ctx.lcw_buf,
                        &mut ctx.scratch,
                    );
                    vqfr_bodies.push(body);
                    if fi >= tick_threshold {
                        let next_prog = reported_progress.saturating_add(1);
                        emit_monotonic_progress(
                            &mut reported_progress,
                            next_prog,
                            total_frames_u32,
                            on_progress,
                        );
                    }
                }
            } else {
                let slots: Vec<Mutex<Vec<u8>>> =
                    (0..total_tasks).map(|_| Mutex::new(Vec::new())).collect();
                let next_task = AtomicUsize::new(0);
                let progress = BatchProgress::new(reported_progress, total_frames_u32, lcw_threads);
                let cb_ref = &cb_raw;
                let slots_ref = &slots;
                let next_task_ref = &next_task;
                let progress_ref = &progress;

                std::thread::scope(|scope| {
                    for ctx in &mut lcw_pool[..lcw_threads] {
                        scope.spawn(move || {
                            let _guard = progress_ref.worker_guard();
                            loop {
                                if cancel.load(Ordering::Relaxed) {
                                    return;
                                }
                                let task_id = next_task_ref.fetch_add(1, Ordering::Relaxed);
                                if task_id >= total_tasks {
                                    return;
                                }
                                if task_id == 0 {
                                    let mut body = Vec::with_capacity(cb_ref.len() + 16);
                                    write_iff_chunk_prefer_lcw_with_scratch(
                                        &mut body,
                                        b"CBF0",
                                        b"CBFZ",
                                        cb_ref,
                                        true,
                                        &mut ctx.lcw_buf,
                                        &mut ctx.scratch,
                                    );
                                    *slots_ref[0].lock().unwrap_or_else(|e| e.into_inner()) = body;
                                } else {
                                    let fi = task_id - 1;
                                    let f_cells =
                                        &group_cells_ref[fi * num_cells..(fi + 1) * num_cells];
                                    encode_vptr_stream_remapped(
                                        f_cells,
                                        remap_ref,
                                        &mut ctx.raw_buf,
                                    );
                                    let mut body = Vec::with_capacity(ctx.raw_buf.len() + 16);
                                    write_iff_chunk_prefer_lcw_with_scratch(
                                        &mut body,
                                        b"VPTR",
                                        b"VPRZ",
                                        &ctx.raw_buf,
                                        true,
                                        &mut ctx.lcw_buf,
                                        &mut ctx.scratch,
                                    );
                                    *slots_ref[task_id]
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner()) = body;
                                    if fi >= tick_threshold {
                                        progress_ref.advance(1);
                                    }
                                }
                            }
                        });
                    }
                    reported_progress =
                        progress.drain_until_done(reported_progress, "encoding", on_progress);
                });
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let mut iter = slots
                    .into_iter()
                    .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()));
                vqfl_body = iter.next().unwrap_or_default();
                vqfr_bodies = iter.collect();
            }

            // Emit ordered chunks + audio for the group directly into the output stream
            for (local_i, vqfr_body) in vqfr_bodies.iter().enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let global_f = group_start + local_i;
                let frame_start_pos = body_len;
                let mut finf_flags = 0u32;
                frame_buf.clear();

                // Emit VQFL codebook update BEFORE sound chunk on the first frame of each group
                if local_i == 0 {
                    finf_flags |= 0x4000_0000;
                    let v_before = frame_buf.len();
                    write_iff_chunk(&mut frame_buf, b"VQFL", &vqfl_body);
                    actual_video_bytes += (frame_buf.len() - v_before) as u64;
                }

                // Emit frame audio chunk (SND2 or SND0)
                if let Some(ref mut aud) = prep_audio {
                    aud.emit_frame_chunk(
                        global_f,
                        frame_count,
                        eff_fps,
                        vqa_version,
                        &mut frame_buf,
                    );
                }

                max_frame_chunk =
                    max_frame_chunk.max(vqfr_body.len().min(u16::MAX as usize) as u16);

                let v_before = frame_buf.len();
                write_iff_chunk(&mut frame_buf, b"VQFR", vqfr_body);
                actual_video_bytes += (frame_buf.len() - v_before) as u64;

                let next_body_len = body_len
                    .checked_add(frame_buf.len() as u64)
                    .ok_or_else(|| AmeError::Io("VQA output byte size overflow.".to_string()))?;
                let next_form_payload = (body_base_offset - 8).saturating_add(next_body_len);
                if next_form_payload > u32::MAX as u64 {
                    return Err(AmeError::Io(
                        "Encoded VQA output exceeded the 4 GiB IFF FORM container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                    ));
                }
                writer.write_all(&frame_buf)?;
                body_len = next_body_len;

                frame_rel_offsets.push((frame_start_pos, finf_flags));
            }
            emit_monotonic_progress(
                &mut reported_progress,
                (group_start + group_len) as u32,
                total_frames_u32,
                on_progress,
            );
        } else {
            // === VQA v2 8-bit Paletted Encoding (4x2 blocks, solid hi = 0x0F) ===
            let (pal_rgb8, pal_raw6) = build_group_palette_6bit(&group_frames);
            let lut = build_palette_lut_5bit(&pal_rgb8);

            while scratch_8bit.frames.len() < group_len {
                scratch_8bit.frames.push(Mutex::new(Frame8BitData::new()));
            }
            for f_mtx in &mut scratch_8bit.frames[..group_len] {
                let f = f_mtx.get_mut().unwrap_or_else(|e| e.into_inner());
                f.vpt_raw.resize(num_cells * 2, 0);
                f.ns_pos.clear();
                f.ns_keys.clear();
                f.ns_uids.clear();
                if f.ns_pos.capacity() < num_cells / 4 {
                    let add = (num_cells / 4) - f.ns_pos.capacity();
                    f.ns_pos.reserve(add);
                    f.ns_keys.reserve(add);
                }
            }

            let extract_into_frame = |rgba: &[u8], f: &mut Frame8BitData| {
                let (vpt_lo, vpt_hi) = f.vpt_raw.split_at_mut(num_cells);
                for by in 0..by_count {
                    let bayer_y0 = &BAYER_4X4[(by & 1) << 1];
                    let bayer_y1 = &BAYER_4X4[((by & 1) << 1) | 1];
                    let row0_base = (by * 2) * enc_w;
                    let row1_base = (by * 2 + 1) * enc_w;

                    for bx in 0..bx_count {
                        let cell_idx = by * bx_count + bx;
                        let x0 = bx * 4;
                        let mut idxs = [0u8; 8];

                        for dx in 0..4 {
                            let p0 = (row0_base + x0 + dx) * 4;
                            let d0 = bayer_y0[dx] >> 1;
                            let r5 = (((rgba[p0] as i32 + d0).clamp(0, 255) as usize) >> 3) & 31;
                            let g5 =
                                (((rgba[p0 + 1] as i32 + d0).clamp(0, 255) as usize) >> 3) & 31;
                            let b5 =
                                (((rgba[p0 + 2] as i32 + d0).clamp(0, 255) as usize) >> 3) & 31;
                            idxs[dx] = lut[(r5 << 10) | (g5 << 5) | b5];

                            let p1 = (row1_base + x0 + dx) * 4;
                            let d1 = bayer_y1[dx] >> 1;
                            let r5 = (((rgba[p1] as i32 + d1).clamp(0, 255) as usize) >> 3) & 31;
                            let g5 =
                                (((rgba[p1 + 1] as i32 + d1).clamp(0, 255) as usize) >> 3) & 31;
                            let b5 =
                                (((rgba[p1 + 2] as i32 + d1).clamp(0, 255) as usize) >> 3) & 31;
                            idxs[4 + dx] = lut[(r5 << 10) | (g5 << 5) | b5];
                        }

                        // Branchless 64-bit solid-block check (all 8 bytes equal idxs[0])
                        let first = idxs[0];
                        let w = u64::from_le_bytes(idxs);
                        if w == (first as u64).wrapping_mul(0x0101_0101_0101_0101) {
                            vpt_lo[cell_idx] = first;
                            vpt_hi[cell_idx] = 0x0F;
                        } else {
                            f.ns_pos.push(cell_idx as u32);
                            f.ns_keys.push(w);
                        }
                    }
                }
            };

            let ext8_threads = if group_len * enc_w * enc_h >= 65_536 {
                worker_thread_count(group_len, 1)
            } else {
                1
            };

            if ext8_threads <= 1 {
                for fi in 0..group_len {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(AmeError::Cancelled);
                    }
                    let f = scratch_8bit.frames[fi]
                        .get_mut()
                        .unwrap_or_else(|e| e.into_inner());
                    extract_into_frame(&group_frames[fi], f);
                }
            } else {
                let next_fi = AtomicUsize::new(0);
                let frames_ref = &scratch_8bit.frames[..group_len];
                let next_fi_ref = &next_fi;
                let run_ext = || loop {
                    if cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let fi = next_fi_ref.fetch_add(1, Ordering::Relaxed);
                    if fi >= group_len {
                        return;
                    }
                    let mut f = frames_ref[fi].lock().unwrap_or_else(|e| e.into_inner());
                    extract_into_frame(&group_frames[fi], &mut f);
                };
                std::thread::scope(|scope| {
                    for _ in 1..ext8_threads {
                        scope.spawn(run_ext);
                    }
                    run_ext();
                });
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
            }
            for buf in group_frames.drain(..) {
                crate::state::recycle_thread_stream_rgba_buf(buf);
            }

            // Deduplicate non-solid `u64` (`[u8; 8]`) blocks across the group in exact frame order
            // Note: `0u64` is `[0; 8]`, which is always solid and therefore a collision-free empty sentinel.
            let total_ns: usize = scratch_8bit.frames[..group_len]
                .iter_mut()
                .map(|m| m.get_mut().unwrap_or_else(|e| e.into_inner()).ns_keys.len())
                .sum();

            scratch_8bit.unique_keys.clear();
            scratch_8bit.unique_counts.clear();
            if total_ns > 0 {
                let needed_cap = (total_ns.saturating_mul(2))
                    .checked_next_power_of_two()
                    .unwrap_or(1 << 24)
                    .max(1024);
                if scratch_8bit.dedup_table.len() < needed_cap {
                    scratch_8bit
                        .dedup_table
                        .resize(needed_cap, DedupSlot8Bit::default());
                }
                let table = &mut scratch_8bit.dedup_table[..needed_cap];
                table.fill(DedupSlot8Bit::default());
                let mask = needed_cap - 1;

                for f_mtx in &mut scratch_8bit.frames[..group_len] {
                    let f = f_mtx.get_mut().unwrap_or_else(|e| e.into_inner());
                    if f.ns_uids.capacity() < f.ns_keys.len() {
                        let add = f.ns_keys.len() - f.ns_uids.capacity();
                        f.ns_uids.reserve(add);
                    }
                    for &w in &f.ns_keys {
                        debug_assert_ne!(w, 0);
                        let mut slot = hash_u64_block(w) & mask;
                        let uid = loop {
                            let entry = &mut table[slot];
                            if entry.key == w {
                                entry.count = entry.count.saturating_add(1);
                                scratch_8bit.unique_counts[entry.unique_id as usize] = entry.count;
                                break entry.unique_id;
                            }
                            if entry.key == 0 {
                                let id = scratch_8bit.unique_keys.len() as u32;
                                *entry = DedupSlot8Bit {
                                    key: w,
                                    count: 1,
                                    unique_id: id,
                                };
                                scratch_8bit.unique_keys.push(w);
                                scratch_8bit.unique_counts.push(1);
                                break id;
                            }
                            slot = (slot + 1) & mask;
                        };
                        f.ns_uids.push(uid);
                    }
                }
            }

            let num_unique = scratch_8bit.unique_keys.len();
            let k_limit = num_blocks.clamp(1, 3500);
            let mut cb_raw: Vec<u8>;

            if num_unique == 0 {
                // Every cell across the entire group is solid
                cb_raw = vec![0u8; 8];
                scratch_8bit.unique_assigned.clear();
                max_blocks_used = max_blocks_used.max(1);
                emit_monotonic_progress(
                    &mut reported_progress,
                    (group_start + (group_len * 3) / 4) as u32,
                    total_frames_u32,
                    on_progress,
                );
            } else if num_unique <= k_limit {
                // Every unique non-solid 4x2 block fits directly in the codebook with zero loss
                cb_raw = Vec::with_capacity(num_unique * 8);
                scratch_8bit.unique_assigned.clear();
                scratch_8bit.unique_assigned.reserve(num_unique);
                for (uid, &w) in scratch_8bit.unique_keys.iter().enumerate() {
                    cb_raw.extend_from_slice(&w.to_le_bytes());
                    scratch_8bit.unique_assigned.push(uid as u16);
                }
                max_blocks_used = max_blocks_used.max(num_unique as u16);
                emit_monotonic_progress(
                    &mut reported_progress,
                    (group_start + (group_len * 3) / 4) as u32,
                    total_frames_u32,
                    on_progress,
                );
            } else {
                // Parallel expansion of unique `u64` blocks into `[f32; 24]` + `BlockSummary`
                scratch_8bit.unique_vecs.resize(num_unique, [0.0f32; 24]);
                scratch_8bit
                    .unique_sums
                    .resize(num_unique, BlockSummary::default());
                {
                    let keys_ref = &scratch_8bit.unique_keys[..];
                    let exp_threads = worker_thread_count(num_unique, 512);
                    let expand_slice = |ks: &[u64],
                                        vs: &mut [[f32; 24]],
                                        ss: &mut [BlockSummary]| {
                        for ((&w, dst_v), dst_s) in
                            ks.iter().zip(vs.iter_mut()).zip(ss.iter_mut())
                        {
                            let idxs = w.to_le_bytes();
                            let mut vec24 = [0.0f32; 24];
                            for p in 0..8 {
                                let rgb = pal_rgb8[idxs[p] as usize];
                                vec24[p * 3] = rgb[0] as f32;
                                vec24[p * 3 + 1] = rgb[1] as f32;
                                vec24[p * 3 + 2] = rgb[2] as f32;
                            }
                            *dst_s = compute_block_summary(&vec24, SortKeyMode::TotalMean);
                            *dst_v = vec24;
                        }
                    };
                    if exp_threads <= 1 {
                        expand_slice(
                            keys_ref,
                            &mut scratch_8bit.unique_vecs,
                            &mut scratch_8bit.unique_sums,
                        );
                    } else {
                        let chunk_n = num_unique.div_ceil(exp_threads).max(1);
                        std::thread::scope(|scope| {
                            let mut kc = keys_ref.chunks(chunk_n);
                            let mut vc = scratch_8bit.unique_vecs.chunks_mut(chunk_n);
                            let mut sc = scratch_8bit.unique_sums.chunks_mut(chunk_n);
                            let first = (kc.next(), vc.next(), sc.next());
                            for ((k_sub, v_sub), s_sub) in kc.zip(vc).zip(sc) {
                                scope.spawn(move || expand_slice(k_sub, v_sub, s_sub));
                            }
                            if let (Some(k_sub), Some(v_sub), Some(s_sub)) = first {
                                expand_slice(k_sub, v_sub, s_sub);
                            }
                        });
                    }
                }

                // Build frequency-weighted training sample pool so frequent structures guide centroids
                scratch_8bit.train_vecs.clear();
                scratch_8bit.train_sums.clear();
                let u_stride = (num_unique / MAX_KMEANS_TRAIN_BLOCKS).max(1);
                let mut ui = 0usize;
                while ui < num_unique && scratch_8bit.train_vecs.len() < MAX_KMEANS_TRAIN_BLOCKS {
                    let cnt = scratch_8bit.unique_counts[ui];
                    let weight = if cnt > 128 {
                        4usize
                    } else if cnt > 16 {
                        3
                    } else if cnt > 2 {
                        2
                    } else {
                        1
                    };
                    let take =
                        weight.min(MAX_KMEANS_TRAIN_BLOCKS - scratch_8bit.train_vecs.len());
                    let v = scratch_8bit.unique_vecs[ui];
                    let s = scratch_8bit.unique_sums[ui];
                    for _ in 0..take {
                        scratch_8bit.train_vecs.push(v);
                        scratch_8bit.train_sums.push(s);
                    }
                    ui += u_stride;
                }

                let k_actual = k_limit.min(scratch_8bit.train_vecs.len()).max(1);
                let centroids = kmeans_parallel_with_summaries::<24>(
                    &scratch_8bit.train_vecs,
                    Some(&scratch_8bit.train_sums),
                    k_actual,
                    5,
                    SortKeyMode::TotalMean,
                    cancel,
                )?;

                emit_monotonic_progress(
                    &mut reported_progress,
                    (group_start + group_len / 2) as u32,
                    total_frames_u32,
                    on_progress,
                );

                // Snap each 4x2 centroid back to 8 palette indices and deduplicate identical blocks
                let mut snapped_u64: Vec<(u64, usize)> = Vec::with_capacity(centroids.len());
                for (ci, cent) in centroids.iter().enumerate() {
                    let mut blk8 = [0u8; 8];
                    for p in 0..8 {
                        let r5 = ((cent[p * 3].round().clamp(0.0, 255.0) as usize) >> 3) & 31;
                        let g5 = ((cent[p * 3 + 1].round().clamp(0.0, 255.0) as usize) >> 3) & 31;
                        let b5 = ((cent[p * 3 + 2].round().clamp(0.0, 255.0) as usize) >> 3) & 31;
                        blk8[p] = lut[(r5 << 10) | (g5 << 5) | b5];
                    }
                    snapped_u64.push((u64::from_le_bytes(blk8), ci));
                }
                snapped_u64.sort_unstable();
                let mut unique_cb_u64: Vec<(usize, u64)> = Vec::with_capacity(snapped_u64.len());
                for &(w, ci) in &snapped_u64 {
                    if unique_cb_u64.last().map(|x| x.1) != Some(w) {
                        unique_cb_u64.push((ci, w));
                    }
                }
                unique_cb_u64.sort_unstable_by_key(|&(ci, _)| ci);

                cb_raw = Vec::with_capacity(unique_cb_u64.len() * 8);
                let mut quant_centroids: Vec<[f32; 24]> = Vec::with_capacity(unique_cb_u64.len());
                for &(_, w) in &unique_cb_u64 {
                    let blk8 = w.to_le_bytes();
                    cb_raw.extend_from_slice(&blk8);
                    let mut qv = [0.0f32; 24];
                    for p in 0..8 {
                        let rgb = pal_rgb8[blk8[p] as usize];
                        qv[p * 3] = rgb[0] as f32;
                        qv[p * 3 + 1] = rgb[1] as f32;
                        qv[p * 3 + 2] = rgb[2] as f32;
                    }
                    quant_centroids.push(qv);
                }
                max_blocks_used =
                    max_blocks_used.max(quant_centroids.len().min(u16::MAX as usize) as u16);

                // Assign nearest centroid ONLY across the deduplicated unique blocks
                scratch_8bit
                    .quant_index
                    .rebuild_from(&quant_centroids, SortKeyMode::TotalMean);
                assign_indices_with_index_into::<24>(
                    &scratch_8bit.unique_vecs,
                    &scratch_8bit.unique_sums,
                    &scratch_8bit.quant_index,
                    &mut scratch_8bit.unique_assigned,
                    cancel,
                )?;

                emit_monotonic_progress(
                    &mut reported_progress,
                    (group_start + (group_len * 3) / 4) as u32,
                    total_frames_u32,
                    on_progress,
                );
            }

            // Dynamic work-queue scatter + LCW compression across all CPU cores
            // Task 0 compresses `CPL0/CPLZ` + `CBF0/CBFZ` independently of Frame 0's `VPT0/VPTZ`.
            let total_vpt_bytes = group_len * num_cells * 2 + cb_raw.len();
            let total_tasks = group_len + 1;
            let lcw8_threads = if total_vpt_bytes >= 16_384 {
                worker_thread_count(total_tasks, 1)
            } else {
                1
            };
            while lcw_pool.len() < lcw8_threads.max(1) {
                lcw_pool.push(LcwWorkerCtx {
                    scratch: LcwScratch::new(),
                    lcw_buf: Vec::new(),
                    raw_buf: Vec::new(),
                });
            }

            let rem_ticks = (group_start + group_len).saturating_sub(reported_progress as usize);
            let tick_threshold = group_len.saturating_sub(rem_ticks);
            let mut vqfr_bodies: Vec<Vec<u8>>;

            if lcw8_threads <= 1 {
                let ctx = &mut lcw_pool[0];
                let unique_assigned_ref = &scratch_8bit.unique_assigned[..];
                vqfr_bodies = Vec::with_capacity(group_len);
                for fi in 0..group_len {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(AmeError::Cancelled);
                    }
                    let f = scratch_8bit.frames[fi]
                        .get_mut()
                        .unwrap_or_else(|e| e.into_inner());
                    {
                        let (vpt_lo, vpt_hi) = f.vpt_raw.split_at_mut(num_cells);
                        for (&cell_u32, &uid) in f.ns_pos.iter().zip(f.ns_uids.iter()) {
                            let ci = cell_u32 as usize;
                            let bidx = unique_assigned_ref[uid as usize];
                            vpt_lo[ci] = (bidx & 0xFF) as u8;
                            vpt_hi[ci] = ((bidx >> 8) & 0xFF) as u8;
                        }
                    }
                    let mut body = Vec::new();
                    if fi == 0 {
                        write_iff_chunk_prefer_lcw_with_scratch(
                            &mut body,
                            b"CPL0",
                            b"CPLZ",
                            &pal_raw6,
                            false,
                            &mut ctx.lcw_buf,
                            &mut ctx.scratch,
                        );
                        write_iff_chunk_prefer_lcw_with_scratch(
                            &mut body,
                            b"CBF0",
                            b"CBFZ",
                            &cb_raw,
                            false,
                            &mut ctx.lcw_buf,
                            &mut ctx.scratch,
                        );
                    }
                    write_iff_chunk_prefer_lcw_with_scratch(
                        &mut body,
                        b"VPT0",
                        b"VPTZ",
                        &f.vpt_raw,
                        false,
                        &mut ctx.lcw_buf,
                        &mut ctx.scratch,
                    );
                    vqfr_bodies.push(body);
                    if fi >= tick_threshold {
                        let next_prog = reported_progress.saturating_add(1);
                        emit_monotonic_progress(
                            &mut reported_progress,
                            next_prog,
                            total_frames_u32,
                            on_progress,
                        );
                    }
                }
            } else {
                let slots: Vec<Mutex<Vec<u8>>> =
                    (0..total_tasks).map(|_| Mutex::new(Vec::new())).collect();
                let next_task = AtomicUsize::new(0);
                let progress =
                    BatchProgress::new(reported_progress, total_frames_u32, lcw8_threads);
                let unique_assigned_ref = &scratch_8bit.unique_assigned[..];
                let frames_ref = &scratch_8bit.frames[..group_len];
                let pal_ref = &pal_raw6;
                let cb_ref = &cb_raw;
                let slots_ref = &slots;
                let next_task_ref = &next_task;
                let progress_ref = &progress;

                std::thread::scope(|scope| {
                    for ctx in &mut lcw_pool[..lcw8_threads] {
                        scope.spawn(move || {
                            let _guard = progress_ref.worker_guard();
                            loop {
                                if cancel.load(Ordering::Relaxed) {
                                    return;
                                }
                                let task_id = next_task_ref.fetch_add(1, Ordering::Relaxed);
                                if task_id >= total_tasks {
                                    return;
                                }
                                if task_id == 0 {
                                    let mut prefix = Vec::with_capacity(cb_ref.len() + 800);
                                    write_iff_chunk_prefer_lcw_with_scratch(
                                        &mut prefix,
                                        b"CPL0",
                                        b"CPLZ",
                                        pal_ref,
                                        false,
                                        &mut ctx.lcw_buf,
                                        &mut ctx.scratch,
                                    );
                                    write_iff_chunk_prefer_lcw_with_scratch(
                                        &mut prefix,
                                        b"CBF0",
                                        b"CBFZ",
                                        cb_ref,
                                        false,
                                        &mut ctx.lcw_buf,
                                        &mut ctx.scratch,
                                    );
                                    *slots_ref[0].lock().unwrap_or_else(|e| e.into_inner()) =
                                        prefix;
                                } else {
                                    let fi = task_id - 1;
                                    let mut f =
                                        frames_ref[fi].lock().unwrap_or_else(|e| e.into_inner());
                                    {
                                        let f_ref = &mut *f;
                                        let (vpt_lo, vpt_hi) =
                                            f_ref.vpt_raw.split_at_mut(num_cells);
                                        for (&cell_u32, &uid) in
                                            f_ref.ns_pos.iter().zip(f_ref.ns_uids.iter())
                                        {
                                            let ci = cell_u32 as usize;
                                            let bidx = unique_assigned_ref[uid as usize];
                                            vpt_lo[ci] = (bidx & 0xFF) as u8;
                                            vpt_hi[ci] = ((bidx >> 8) & 0xFF) as u8;
                                        }
                                    }
                                    let mut vpt_chunk = Vec::new();
                                    write_iff_chunk_prefer_lcw_with_scratch(
                                        &mut vpt_chunk,
                                        b"VPT0",
                                        b"VPTZ",
                                        &f.vpt_raw,
                                        false,
                                        &mut ctx.lcw_buf,
                                        &mut ctx.scratch,
                                    );
                                    drop(f);
                                    *slots_ref[task_id]
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner()) = vpt_chunk;
                                    if fi >= tick_threshold {
                                        progress_ref.advance(1);
                                    }
                                }
                            }
                        });
                    }
                    reported_progress =
                        progress.drain_until_done(reported_progress, "encoding", on_progress);
                });
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let mut iter = slots
                    .into_iter()
                    .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()));
                let mut prefix0 = iter.next().unwrap_or_default();
                vqfr_bodies = Vec::with_capacity(group_len);
                if let Some(vpt0) = iter.next() {
                    prefix0.extend_from_slice(&vpt0);
                    vqfr_bodies.push(prefix0);
                }
                vqfr_bodies.extend(iter);
            }

            // Emit ordered audio + VQFR chunks directly into the output stream
            for (local_i, vqfr_body) in vqfr_bodies.iter().enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let global_f = group_start + local_i;
                let frame_start_pos = body_len;
                let mut finf_flags = 0u32;
                if local_i == 0 {
                    finf_flags |= 0x4000_0000;
                }
                frame_buf.clear();

                // Emit frame audio chunk before VQFR
                if let Some(ref mut aud) = prep_audio {
                    aud.emit_frame_chunk(
                        global_f,
                        frame_count,
                        eff_fps,
                        vqa_version,
                        &mut frame_buf,
                    );
                }

                max_frame_chunk =
                    max_frame_chunk.max(vqfr_body.len().min(u16::MAX as usize) as u16);

                let v_before = frame_buf.len();
                write_iff_chunk(&mut frame_buf, b"VQFR", vqfr_body);
                actual_video_bytes += (frame_buf.len() - v_before) as u64;

                let next_body_len = body_len
                    .checked_add(frame_buf.len() as u64)
                    .ok_or_else(|| AmeError::Io("VQA output byte size overflow.".to_string()))?;
                let next_form_payload = (body_base_offset - 8).saturating_add(next_body_len);
                if next_form_payload > u32::MAX as u64 {
                    return Err(AmeError::Io(
                        "Encoded VQA output exceeded the 4 GiB IFF FORM container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                    ));
                }
                writer.write_all(&frame_buf)?;
                body_len = next_body_len;

                frame_rel_offsets.push((frame_start_pos, finf_flags));
            }
            emit_monotonic_progress(
                &mut reported_progress,
                (group_start + group_len) as u32,
                total_frames_u32,
                on_progress,
            );
        }
    }

    // Build 42-byte VQHD header
    let mut vqhd = [0u8; VQHD_SIZE];
    let has_audio = prep_audio.is_some();
    let mut vqhd_flags: u16 = 0;
    if has_audio {
        vqhd_flags |= 0x01;
    }
    if hicolor {
        vqhd_flags |= 0x10;
    }
    vqhd[0..2].copy_from_slice(&vqa_version.to_le_bytes());
    vqhd[2..4].copy_from_slice(&vqhd_flags.to_le_bytes());
    vqhd[4..6].copy_from_slice(&(frame_count as u16).to_le_bytes());
    vqhd[6..8].copy_from_slice(&(enc_w as u16).to_le_bytes());
    vqhd[8..10].copy_from_slice(&(enc_h as u16).to_le_bytes());
    vqhd[10] = block_w as u8;
    vqhd[11] = block_h as u8;
    vqhd[12] = fps_u8;
    vqhd[13] = max_kf_dist.clamp(1, 255) as u8;
    vqhd[14..16].copy_from_slice(&(if hicolor { 0u16 } else { 256u16 }).to_le_bytes());
    vqhd[16..18].copy_from_slice(&max_blocks_used.to_le_bytes());
    vqhd[18..20].copy_from_slice(&0u16.to_le_bytes()); // x_pos
    vqhd[20..22].copy_from_slice(&0u16.to_le_bytes()); // y_pos
    vqhd[22..24].copy_from_slice(&max_frame_chunk.to_le_bytes());
    if let Some(ref aud) = prep_audio {
        vqhd[24..26].copy_from_slice(&aud.sample_rate.to_le_bytes());
        vqhd[26] = aud.channels;
        vqhd[27] = 16;
    }

    // Patch final IFF FORM/WVQA header + VQHD + LINF/CINF + FINF in place at stream start
    let mut header_chunks: Vec<u8> = Vec::with_capacity((body_base_offset as usize).saturating_sub(12));
    write_iff_chunk(&mut header_chunks, b"VQHD", &vqhd);
    if hicolor {
        write_iff_chunk(&mut header_chunks, b"LINF", &[0u8; 4]);
        write_iff_chunk(&mut header_chunks, b"CINF", &[0u8; 4]);
    }

    let mut finf_raw = Vec::with_capacity(finf_len);
    for (rel_ofs, flags_bits) in &frame_rel_offsets {
        let abs_ofs = body_base_offset.saturating_add(*rel_ofs);
        let half_ofs = ((abs_ofs / 2) as u32) & 0x0FFF_FFFF;
        finf_raw.extend_from_slice(&(half_ofs | *flags_bits).to_le_bytes());
    }
    write_iff_chunk(&mut header_chunks, b"FINF", &finf_raw);

    debug_assert_eq!(12u64 + header_chunks.len() as u64, body_base_offset);
    let form_payload_size = 4u64
        .saturating_add(header_chunks.len() as u64)
        .saturating_add(body_len);
    if form_payload_size > u32::MAX as u64 {
        return Err(AmeError::Io(
            "Encoded VQA output exceeded the 4 GiB IFF FORM container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
        ));
    }

    let mut form_hdr = [0u8; 12];
    form_hdr[0..4].copy_from_slice(b"FORM");
    form_hdr[4..8].copy_from_slice(&(form_payload_size as u32).to_be_bytes());
    form_hdr[8..12].copy_from_slice(b"WVQA");

    writer.seek(SeekFrom::Start(start_pos))?;
    writer.write_all(&form_hdr)?;
    writer.write_all(&header_chunks)?;
    writer.seek(SeekFrom::Start(start_pos + body_base_offset + body_len))?;
    writer.flush()?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::video::VideoOutputFormat;

    fn make_synthetic_frames(w: usize, h: usize, count: usize) -> Vec<Vec<u8>> {
        let mut frames = Vec::with_capacity(count);
        for f in 0..count {
            let mut rgba = vec![0u8; w * h * 4];
            for y in 0..h {
                for x in 0..w {
                    let i = (y * w + x) * 4;
                    let r = ((x * 4 + f * 12) % 256) as u8;
                    let g = ((y * 4) % 256) as u8;
                    let b = if (x + f * 3) % 32 < 16 { 200 } else { 40 };
                    rgba[i] = r;
                    rgba[i + 1] = g;
                    rgba[i + 2] = b;
                    rgba[i + 3] = 255;
                }
            }
            frames.push(rgba);
        }
        frames
    }

    fn make_test_audio(frames_n: usize, channels: u16, sr: u32) -> DecodedAudio {
        let mut samples = Vec::with_capacity(frames_n * channels as usize);
        for i in 0..frames_n {
            let t = i as f64 / sr as f64;
            let l = ((t * 440.0 * std::f64::consts::TAU).sin() * 14000.0) as i16;
            samples.push(l);
            if channels == 2 {
                let r = ((t * 660.0 * std::f64::consts::TAU).sin() * 12000.0) as i16;
                samples.push(r);
            }
        }
        DecodedAudio {
            format: "WAV".to_string(),
            codec: "PCM 16-bit".to_string(),
            sample_rate: sr,
            channels,
            bits_per_sample: 16,
            samples_i16: samples,
            container_size: 0,
            bitrate_kbps: None,
            is_compressed: false,
            chunk_count: None,
            block_align: None,
        }
    }

    fn default_opts(fmt: VideoOutputFormat, rate_control: VideoRateControl) -> VideoConvertOptions {
        VideoConvertOptions {
            output_format: fmt,
            rate_control,
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: false,
            vqa_audio_compressed: true,
        }
    }

    #[test]
    fn vqa_hicolor_roundtrip_with_stereo_snd2_audio() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 6);
        let audio = make_test_audio(8820, 2, 22050);
        let opts = default_opts(
            VideoOutputFormat::VqaHiColor,
            VideoRateControl::Quality { quality: 80 },
        );
        let cancel = AtomicBool::new(false);
        let mut progress_calls = 0usize;
        let mut last_progress_frame = 0u32;

        let encoded = encode_vqa(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            true,
            &opts,
            &cancel,
            &mut |f, _, _| {
                progress_calls += 1;
                last_progress_frame = f;
            },
        )
        .expect("encode hicolor vqa");

        assert!(encoded.starts_with(b"FORM"));
        assert_eq!(&encoded[8..12], b"WVQA");
        assert!(progress_calls >= 1);
        assert_eq!(last_progress_frame, 6);

        let info = inspect_vqa(&encoded).expect("inspect vqa");
        assert_eq!(info.format, "VQA");
        assert_eq!(info.width, w);
        assert_eq!(info.height, h);
        assert_eq!(info.frame_count, 6);
        assert_eq!(info.audio_tracks.len(), 1);
        assert_eq!(info.audio_tracks[0].channels, 2);

        let mut dec = VqaDecoder::open(encoded).expect("open vqa");
        let f0 = dec.decode_frame_rgba(0).expect("decode f0");
        assert_eq!(f0.len(), (w * h * 4) as usize);
        let f5 = dec.decode_frame_rgba(5).expect("decode f5");
        assert_eq!(f5.len(), (w * h * 4) as usize);
        // Seek backward to frame 2
        let f2 = dec.decode_frame_rgba(2).expect("seek f2");
        assert_eq!(f2.len(), (w * h * 4) as usize);

        // Verify audio extraction
        let dec_aud = dec
            .extract_audio_pcm()
            .expect("extract audio")
            .expect("has audio");
        assert_eq!(dec_aud.sample_rate, 22050);
        assert_eq!(dec_aud.channels, 2);
        assert!(dec_aud.samples_i16.len() > 8000);
    }

    #[test]
    fn vqa_8bit_roundtrip_with_mono_snd2_audio() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 5);
        let audio = make_test_audio(7350, 1, 22050);
        let opts = default_opts(
            VideoOutputFormat::Vqa8Bit,
            VideoRateControl::Quality { quality: 75 },
        );
        let cancel = AtomicBool::new(false);

        let encoded = encode_vqa(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            false,
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode 8bit vqa");

        let info = inspect_vqa(&encoded).expect("inspect 8bit");
        assert_eq!(info.frame_count, 5);
        assert!(info.codec.contains("8-bit"));

        let mut dec = VqaDecoder::open(encoded).expect("open 8bit");
        for i in 0..5 {
            let rgba = dec.decode_frame_rgba(i).expect("decode 8bit frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
        }
        let dec_aud = dec.extract_audio_pcm().unwrap().unwrap();
        assert_eq!(dec_aud.channels, 1);
        assert!(dec_aud.samples_i16.len() > 6000);
    }

    #[test]
    fn vqa_target_size_budget_compliance() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 20);
        let max_bytes = 24_000u64;
        let mut opts = default_opts(
            VideoOutputFormat::VqaHiColor,
            VideoRateControl::TargetSize { max_bytes },
        );
        opts.strip_audio = true;
        let cancel = AtomicBool::new(false);

        let encoded = encode_vqa(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            None,
            true,
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode target-size vqa");

        assert!(
            encoded.len() as u64 <= max_bytes,
            "TargetSize VQA {} bytes exceeded max_bytes {}",
            encoded.len(),
            max_bytes
        );

        let mut dec = VqaDecoder::open(encoded).expect("open target-size vqa");
        let last = dec.decode_frame_rgba(19).expect("decode last frame");
        assert_eq!(last.len(), (w * h * 4) as usize);
    }

    #[test]
    fn vqa_fileslice_nonzero_offset_streaming_roundtrip() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 4);
        let audio = make_test_audio(5880, 1, 22050);
        let opts = default_opts(
            VideoOutputFormat::VqaHiColor,
            VideoRateControl::Quality { quality: 80 },
        );
        let cancel = AtomicBool::new(false);
        let encoded = encode_vqa(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            true,
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode vqa");

        let prefix_pad = 513usize;
        let mut container = vec![0x33u8; prefix_pad];
        container.extend_from_slice(&encoded);
        container.extend_from_slice(&[0x77u8; 64]);

        let tmp_path = std::env::temp_dir().join(format!(
            "ame_vqa_slice_test_{}_{}.bin",
            std::process::id(),
            encoded.len()
        ));
        std::fs::write(&tmp_path, &container).expect("write temp vqa container");

        let source = VideoByteSource::FileSlice {
            path: tmp_path.clone(),
            base_offset: prefix_pad as u64,
            len: encoded.len() as u64,
        };
        let mut dec = VqaDecoder::open_source(source).expect("open FileSlice VqaDecoder");
        assert_eq!(dec.info().frame_count, 4);
        for i in 0..4 {
            let rgba = dec.decode_frame_rgba(i).expect("decode streamed vqa frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
        }
        let dec_aud = dec
            .extract_audio_pcm()
            .expect("extract streamed vqa audio")
            .expect("has audio");
        assert_eq!(dec_aud.sample_rate, 22050);
        assert!(dec_aud.samples_i16.len() > 4000);

        // Verify zero persistent OS file lock on Windows
        std::fs::remove_file(&tmp_path).expect("delete temp vqa container without lock");
    }

    struct Lcg(u64);
    impl Lcg {
        fn next_u32(&mut self) -> u32 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.0 >> 32) as u32
        }
        fn next_f32(&mut self) -> f32 {
            (self.next_u32() as f32) / (u32::MAX as f32)
        }
    }

    fn brute_force_nearest<const D: usize>(
        query: &[f32; D],
        centroids: &[[f32; D]],
    ) -> (u32, f32) {
        let mut best_idx = 0u32;
        let mut best_d = f32::MAX;
        for (ci, c) in centroids.iter().enumerate() {
            let d = dist_sq_f32(query, c);
            if d < best_d {
                best_d = d;
                best_idx = ci as u32;
            }
        }
        (best_idx, best_d)
    }

    #[test]
    fn centroid_index_exact_match_vs_bruteforce_d48() {
        let mut rng = Lcg(0xDEAD_BEEF_CAFE_1234);
        let mut centroids: Vec<[f32; 48]> = Vec::with_capacity(1200);

        // Include realistic weighted-YUV blocks, flat/solid blocks, high-contrast edges, and exact duplicates
        for i in 0..1000 {
            let mut v = [0.0f32; 48];
            let base_y = rng.next_f32() * 510.0;
            let base_u = rng.next_f32() * 256.0 - 128.0;
            let base_v = rng.next_f32() * 256.0 - 128.0;
            let amp = if i % 5 == 0 { 0.0 } else { rng.next_f32() * 90.0 };
            for p in 0..16 {
                let edge = if p < 8 { amp } else { -amp };
                v[p * 3] = (base_y + edge + (rng.next_f32() - 0.5) * 20.0).clamp(0.0, 510.0);
                v[p * 3 + 1] = (base_u + (rng.next_f32() - 0.5) * 30.0).clamp(-128.0, 128.0);
                v[p * 3 + 2] = (base_v + (rng.next_f32() - 0.5) * 30.0).clamp(-128.0, 128.0);
            }
            centroids.push(v);
        }
        // Inject exact duplicate solid black & duplicated random centroids (letterbox stress test)
        for _ in 0..100 {
            centroids.push([0.0f32; 48]);
        }
        for i in 0..100 {
            centroids.push(centroids[i * 3]);
        }

        let mut queries: Vec<[f32; 48]> = Vec::with_capacity(2000);
        for i in 0..1800 {
            let mut v = [0.0f32; 48];
            let base_y = rng.next_f32() * 510.0;
            let base_u = rng.next_f32() * 256.0 - 128.0;
            let base_v = rng.next_f32() * 256.0 - 128.0;
            let amp = if i % 4 == 0 { 0.0 } else { rng.next_f32() * 120.0 };
            for p in 0..16 {
                let sign = if (p & 1) == 0 { 1.0 } else { -1.0 };
                v[p * 3] = (base_y + sign * amp).clamp(0.0, 510.0);
                v[p * 3 + 1] = (base_u + (rng.next_f32() - 0.5) * 40.0).clamp(-128.0, 128.0);
                v[p * 3 + 2] = (base_v + (rng.next_f32() - 0.5) * 40.0).clamp(-128.0, 128.0);
            }
            queries.push(v);
        }
        // Exact hits (zero distance) and near-black queries
        for i in 0..100 {
            queries.push(centroids[i * 10]);
        }
        for i in 0..100 {
            let mut v = [0.0f32; 48];
            v[(i % 16) * 3] = (i as f32) * 0.25;
            queries.push(v);
        }

        let assigned = assign_nearest_parallel::<48>(&queries, &centroids, SortKeyMode::Channel0Mean);
        assert_eq!(assigned.len(), queries.len());

        for (qi, (q, &(acc_idx, acc_d))) in queries.iter().zip(assigned.iter()).enumerate() {
            let (bf_idx, bf_d) = brute_force_nearest(q, &centroids);
            assert_eq!(
                acc_d, bf_d,
                "D=48 query {}: accelerated dist {} != brute-force dist {} (acc_idx={}, bf_idx={})",
                qi, acc_d, bf_d, acc_idx, bf_idx
            );
            assert_eq!(
                acc_idx as u32, bf_idx,
                "D=48 query {}: accelerated idx {} != brute-force idx {} at dist {}",
                qi, acc_idx, bf_idx, bf_d
            );
        }
    }

    #[test]
    fn centroid_index_exact_match_vs_bruteforce_d24_and_scales() {
        let mut rng = Lcg(0x1337_C0DE_9876_5432);
        let mut centroids: Vec<[f32; 24]> = Vec::with_capacity(1100);

        for i in 0..1000 {
            let mut v = [0.0f32; 24];
            let br = rng.next_f32() * 255.0;
            let bg = rng.next_f32() * 255.0;
            let bb = rng.next_f32() * 255.0;
            let spread = if i % 6 == 0 { 0.0 } else { rng.next_f32() * 80.0 };
            for p in 0..8 {
                v[p * 3] = (br + (rng.next_f32() - 0.5) * spread).clamp(0.0, 255.0);
                v[p * 3 + 1] = (bg + (rng.next_f32() - 0.5) * spread).clamp(0.0, 255.0);
                v[p * 3 + 2] = (bb + (rng.next_f32() - 0.5) * spread).clamp(0.0, 255.0);
            }
            centroids.push(v);
        }
        for _ in 0..50 {
            centroids.push([128.0f32; 24]);
        }
        for i in 0..50 {
            centroids.push(centroids[i * 5]);
        }

        let mut queries: Vec<[f32; 24]> = Vec::with_capacity(2000);
        for _ in 0..1900 {
            let mut v = [0.0f32; 24];
            let br = rng.next_f32() * 255.0;
            let bg = rng.next_f32() * 255.0;
            let bb = rng.next_f32() * 255.0;
            for p in 0..8 {
                v[p * 3] = (br + (rng.next_f32() - 0.5) * 90.0).clamp(0.0, 255.0);
                v[p * 3 + 1] = (bg + (rng.next_f32() - 0.5) * 90.0).clamp(0.0, 255.0);
                v[p * 3 + 2] = (bb + (rng.next_f32() - 0.5) * 90.0).clamp(0.0, 255.0);
            }
            queries.push(v);
        }
        for i in 0..100 {
            queries.push(centroids[i * 9]);
        }

        let assigned = assign_nearest_parallel::<24>(&queries, &centroids, SortKeyMode::TotalMean);
        for (qi, (q, &(acc_idx, acc_d))) in queries.iter().zip(assigned.iter()).enumerate() {
            let (bf_idx, bf_d) = brute_force_nearest(q, &centroids);
            assert_eq!(
                acc_d, bf_d,
                "D=24 query {}: accelerated dist {} != brute-force dist {}",
                qi, acc_d, bf_d
            );
            assert_eq!(
                acc_idx as u32, bf_idx,
                "D=24 query {}: accelerated idx {} != brute-force idx {}",
                qi, acc_idx, bf_idx
            );
        }

        // Also test extreme tiny [0..1] and large [0..10000] scales for rounding-safety
        for &scale in &[1e-2f32, 1.0f32, 1e4f32] {
            let mut sc_cents = Vec::with_capacity(200);
            for _ in 0..200 {
                let mut v = [0.0f32; 24];
                for x in &mut v {
                    *x = (rng.next_f32() - 0.5) * scale;
                }
                sc_cents.push(v);
            }
            let idx = CentroidIndex::<24>::build(&sc_cents, SortKeyMode::TotalMean);
            for _ in 0..300 {
                let mut q = [0.0f32; 24];
                for x in &mut q {
                    *x = (rng.next_f32() - 0.5) * scale;
                }
                let qs = compute_block_summary(&q, SortKeyMode::TotalMean);
                let (acc_idx, acc_d) = idx.find_nearest(&q, &qs);
                let (bf_idx, bf_d) = brute_force_nearest(&q, &sc_cents);
                assert_eq!(acc_d, bf_d, "scale {} dist mismatch", scale);
                assert_eq!(acc_idx, bf_idx, "scale {} idx mismatch", scale);
            }
        }
    }

    #[test]
    fn palette_lut_5bit_exact_match_vs_bruteforce() {
        let mut rng = Lcg(0xAABB_CCDD_EEFF_0011);
        let mut pal = [[0u8; 3]; 256];
        for i in 0..256 {
            if i >= 240 {
                // Force duplicate palette entries to test exact lowest-index tie-breaking
                pal[i] = pal[i - 240];
            } else {
                pal[i] = [
                    (rng.next_u32() & 0xFF) as u8,
                    (rng.next_u32() & 0xFF) as u8,
                    (rng.next_u32() & 0xFF) as u8,
                ];
            }
        }

        let fast_lut = build_palette_lut_5bit(&pal);
        assert_eq!(fast_lut.len(), 32768);

        for r5 in 0..32usize {
            let r = ((r5 << 3) | (r5 >> 2)) as i32;
            for g5 in 0..32usize {
                let g = ((g5 << 3) | (g5 >> 2)) as i32;
                for b5 in 0..32usize {
                    let b = ((b5 << 3) | (b5 >> 2)) as i32;
                    let mut best = 0u8;
                    let mut best_d = i32::MAX;
                    for (pi, p) in pal.iter().enumerate() {
                        let dr = r - p[0] as i32;
                        let dg = g - p[1] as i32;
                        let db = b - p[2] as i32;
                        let d = dr * dr * 2 + dg * dg * 4 + db * db;
                        if d < best_d {
                            best_d = d;
                            best = pi as u8;
                        }
                    }
                    let idx = (r5 << 10) | (g5 << 5) | b5;
                    assert_eq!(
                        fast_lut[idx], best,
                        "LUT mismatch at ({}, {}, {})",
                        r5, g5, b5
                    );
                }
            }
        }
    }

    #[test]
    fn kmeans_parallel_is_deterministic() {
        let mut rng = Lcg(0x4242_1337_7777_9999);
        let mut samples = Vec::with_capacity(800);
        for _ in 0..800 {
            let mut v = [0.0f32; 48];
            let base = rng.next_f32() * 400.0;
            for p in 0..16 {
                v[p * 3] = base + rng.next_f32() * 60.0;
                v[p * 3 + 1] = rng.next_f32() * 100.0 - 50.0;
                v[p * 3 + 2] = rng.next_f32() * 100.0 - 50.0;
            }
            samples.push(v);
        }
        let summaries: Vec<BlockSummary> = samples
            .iter()
            .map(|v| compute_block_summary(v, SortKeyMode::Channel0Mean))
            .collect();
        let cancel = AtomicBool::new(false);

        let c1 = kmeans_parallel_with_summaries::<48>(
            &samples,
            Some(&summaries),
            64,
            6,
            SortKeyMode::Channel0Mean,
            &cancel,
        )
        .expect("kmeans run 1");
        let c2 = kmeans_parallel_with_summaries::<48>(
            &samples,
            None,
            64,
            6,
            SortKeyMode::Channel0Mean,
            &cancel,
        )
        .expect("kmeans run 2");

        assert_eq!(c1, c2, "kmeans_parallel must be bit-for-bit deterministic");
    }

    #[test]
    fn vqa_multithreaded_hicolor_and_8bit_roundtrip() {
        // Large enough (192x128 x 8 frames) to exercise every multi-threaded stage:
        // parallel extraction, parallel K-Means, parallel index assignment, parallel LUT, and parallel LCW.
        let w = 192u32;
        let h = 128u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 8);
        let cancel = AtomicBool::new(false);

        for &hicolor in &[true, false] {
            let fmt = if hicolor {
                VideoOutputFormat::VqaHiColor
            } else {
                VideoOutputFormat::Vqa8Bit
            };
            let mut opts = default_opts(fmt, VideoRateControl::Quality { quality: 65 });
            opts.strip_audio = true;

            let encoded = encode_vqa(
                w,
                h,
                15.0,
                frames.len(),
                &mut |idx| Ok(frames[idx].clone()),
                None,
                hicolor,
                &opts,
                &cancel,
                &mut |_, _, _| {},
            )
            .expect("encode multi-threaded vqa");

            let info = inspect_vqa(&encoded).expect("inspect multi-threaded vqa");
            assert_eq!(info.width, w);
            assert_eq!(info.height, h);
            assert_eq!(info.frame_count, 8);

            let mut dec = VqaDecoder::open(encoded).expect("open multi-threaded vqa");
            for i in 0..8 {
                let rgba = dec.decode_frame_rgba(i).expect("decode multi-threaded frame");
                assert_eq!(rgba.len(), (w * h * 4) as usize);
            }
        }
    }

    #[test]
    fn vqa_hicolor_and_8bit_140x110_sidebar_exact_dimensions() {
        let w = 140u32;
        let h = 110u32;
        let frames = make_synthetic_frames(w as usize, h as usize, 4);
        let cancel = AtomicBool::new(false);

        for &hicolor in &[true, false] {
            let fmt = if hicolor {
                VideoOutputFormat::VqaHiColor
            } else {
                VideoOutputFormat::Vqa8Bit
            };
            let mut opts = default_opts(fmt, VideoRateControl::Quality { quality: 70 });
            opts.strip_audio = true;

            let encoded = encode_vqa(
                w,
                h,
                15.0,
                frames.len(),
                &mut |idx| Ok(frames[idx].clone()),
                None,
                hicolor,
                &opts,
                &cancel,
                &mut |_, _, _| {},
            )
            .expect("encode 140x110 sidebar vqa");

            let info = inspect_vqa(&encoded).expect("inspect 140x110 vqa");
            assert_eq!(info.width, 140);
            assert_eq!(info.height, 110);
            assert_eq!(info.frame_count, 4);

            let mut dec = VqaDecoder::open(encoded).expect("open 140x110 vqa");
            for i in 0..4 {
                let rgba = dec.decode_frame_rgba(i).expect("decode 140x110 frame");
                assert_eq!(rgba.len(), (w * h * 4) as usize);
            }
        }
    }

    #[test]
    fn vqa_multigroup_smooth_progress_dedup_and_delta_skip() {
        // 160x120 x 18 frames exercises multiple keyframe groups (group 0 = 8 frames, group 1 = 10 frames),
        // static background delta skip + memo hits, 8-bit u64 deduplication (both lossless and K-Means paths),
        // scratch workspace reuse across groups, and smooth intra-group monotonic progress callbacks.
        let w = 160u32;
        let h = 120u32;
        let frame_n = 18usize;
        let mut frames = Vec::with_capacity(frame_n);
        for f in 0..frame_n {
            let mut rgba = vec![0u8; (w * h * 4) as usize];
            for y in 0..(h as usize) {
                for x in 0..(w as usize) {
                    let i = (y * (w as usize) + x) * 4;
                    if y < 24 || y >= 96 {
                        // Static letterbox bars (tests solid 0u64 sentinel + exact 32B delta skip)
                        rgba[i] = 0;
                        rgba[i + 1] = 0;
                        rgba[i + 2] = 0;
                        rgba[i + 3] = 255;
                    } else if x >= (f * 6) % 120 && x < ((f * 6) % 120) + 28 {
                        // Moving foreground sprite (tests motion-preferential sampling + non-solid blocks)
                        rgba[i] = ((x * 7 + y * 3) & 0xFF) as u8;
                        rgba[i + 1] = ((y * 5 + f * 13) & 0xFF) as u8;
                        rgba[i + 2] = 220;
                        rgba[i + 3] = 255;
                    } else {
                        // Static textured background (tests memo cache + u64 dedup across frames)
                        rgba[i] = ((x ^ y) & 0x7F) as u8;
                        rgba[i + 1] = (((x + y) * 2) & 0x7F) as u8;
                        rgba[i + 2] = 80;
                        rgba[i + 3] = 255;
                    }
                }
            }
            frames.push(rgba);
        }

        let cancel = AtomicBool::new(false);
        for &(hicolor, quality) in &[(true, 80u8), (false, 80u8), (false, 5u8)] {
            let fmt = if hicolor {
                VideoOutputFormat::VqaHiColor
            } else {
                VideoOutputFormat::Vqa8Bit
            };
            let mut opts = default_opts(fmt, VideoRateControl::Quality { quality });
            opts.strip_audio = true;

            let mut history: Vec<u32> = Vec::new();
            let encoded = encode_vqa(
                w,
                h,
                15.0,
                frames.len(),
                &mut |idx| Ok(frames[idx].clone()),
                None,
                hicolor,
                &opts,
                &cancel,
                &mut |done, total, stage| {
                    assert_eq!(total, frame_n as u32);
                    assert_eq!(stage, "encoding");
                    if let Some(&prev) = history.last() {
                        assert!(done > prev, "progress must increase strictly monotonically");
                    }
                    history.push(done);
                },
            )
            .expect("encode multigroup vqa");

            // Smooth intra-group progress must fire substantially more than once per group (2 groups -> > 4 ticks)
            assert!(
                history.len() > 4,
                "expected smooth intra-group progress ticks, got {:?}",
                history
            );
            assert_eq!(history.last().copied(), Some(frame_n as u32));

            let mut dec = VqaDecoder::open(encoded).expect("open multigroup vqa");
            assert_eq!(dec.info().frame_count, frame_n as u32);
            for f in 0..frame_n {
                let out = dec.decode_frame_rgba(f).expect("decode multigroup frame");
                assert_eq!(out.len(), (w * h * 4) as usize);
                // Top letterbox bar must remain black
                assert!(out[0] <= 8 && out[1] <= 8 && out[2] <= 8);
            }
        }
    }
}
