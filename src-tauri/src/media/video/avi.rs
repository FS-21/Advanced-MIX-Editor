//! Pure-Rust RIFF AVI 1.0 decoder (MJPEG, uncompressed RGB/DIB, PCM, IMA-ADPCM)
//! and MJPEG + 16-bit PCM encoder with Quality and closed-loop TargetSize rate control.

use std::io::{Cursor, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, ImageFormat};

use crate::error::{AmeError, AmeResult};
use crate::media::audio::ima::decode_ima_adpcm_blocks;
use crate::media::audio::DecodedAudio;
use crate::media::video::{
    apply_pcm_volume_gain, recommended_video_ram_budget, video_worker_threads, BatchProgress,
    VideoAudioTrackInfo, VideoByteSource, VideoConvertOptions, VideoInfo, VideoRateControl,
    VideoSourceReader,
};

const MAX_AVI_DIM: u32 = 8192;

/// Standard JPEG baseline Huffman table segment (DHT `0xFFC4`) injected when legacy
/// MJPEG AVI frames omit embedded Huffman tables.
const STANDARD_MJPEG_DHT: &[u8] = &[
    0xFF, 0xC4, 0x01, 0xA2, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    0x09, 0x0A, 0x0B, 0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09,
    0x0A, 0x0B, 0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04,
    0x00, 0x00, 0x01, 0x7D, 0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41,
    0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xA1, 0x08, 0x23, 0x42,
    0xB1, 0xC1, 0x15, 0x52, 0xD1, 0xF0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0A, 0x16, 0x17,
    0x18, 0x19, 0x1A, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A, 0x73, 0x74, 0x75, 0x76, 0x77,
    0x78, 0x79, 0x7A, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8A, 0x92, 0x93, 0x94, 0x95,
    0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xB2,
    0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7, 0xC8,
    0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA, 0xE1, 0xE2, 0xE3, 0xE4,
    0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF1, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8, 0xF9,
    0xFA, 0x11, 0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07, 0x05, 0x04, 0x04, 0x00,
    0x01, 0x02, 0x77, 0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41,
    0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xA1, 0xB1, 0xC1,
    0x09, 0x23, 0x33, 0x52, 0xF0, 0x15, 0x62, 0x72, 0xD1, 0x0A, 0x16, 0x24, 0x34, 0xE1, 0x25,
    0xF1, 0x17, 0x18, 0x19, 0x1A, 0x26, 0x27, 0x28, 0x29, 0x2A, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A, 0x73, 0x74, 0x75, 0x76, 0x77,
    0x78, 0x79, 0x7A, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8A, 0x92, 0x93, 0x94,
    0x95, 0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA,
    0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7,
    0xC8, 0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA, 0xE2, 0xE3, 0xE4,
    0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8, 0xF9, 0xFA,
];

#[derive(Debug, Clone, PartialEq, Eq)]
enum AviVideoCodec {
    Mjpeg,
    UncompressedRgb { bit_count: u16, top_down: bool },
    Unsupported(String),
}

#[derive(Debug, Clone)]
struct AviAudioStream {
    stream_idx: usize,
    format_tag: u16,
    channels: u16,
    sample_rate: u32,
    block_align: u16,
    bits_per_sample: u16,
}

#[derive(Debug, Clone)]
struct ChunkSlice {
    start: u64,
    len: u32,
}

#[derive(Debug, Clone)]
struct ParsedAvi {
    width: u32,
    height: u32,
    fps: f64,
    codec: AviVideoCodec,
    header_frame_count: u32,
    is_truncated: bool,
    video_frames: Vec<ChunkSlice>,
    audio_stream: Option<AviAudioStream>,
    audio_chunks: Vec<ChunkSlice>,
}

/// Pure-Rust RIFF AVI decoder for MJPEG and uncompressed RGB/DIB streams,
/// streaming individual frames and audio chunks on demand from a [`VideoByteSource`].
pub struct AviDecoder {
    source: VideoByteSource,
    parsed: ParsedAvi,
    info: VideoInfo,
    last_frame: Option<(usize, Vec<u8>)>,
}

/// Inspects a RIFF AVI file header and stream table without decoding frames.
pub fn inspect_avi(bytes: &[u8]) -> AmeResult<VideoInfo> {
    let mut reader = VideoSourceReader::Memory { bytes };
    let parsed = parse_avi_structure_reader(&mut reader)?;
    Ok(build_avi_video_info(&parsed, bytes.len() as u64))
}

impl AviDecoder {
    /// Opens an AVI stream over an on-demand [`VideoByteSource`] (parses headers & chunk index
    /// only, without buffering video/audio payloads in RAM).
    /// Returns `AmeError::UnsupportedFormat` naming the FourCC if the video codec is unsupported.
    pub fn open_source(source: VideoByteSource) -> AmeResult<Self> {
        let total_len = source.len();
        let parsed = source.with_reader(parse_avi_structure_reader)?;
        if let AviVideoCodec::Unsupported(ref fourcc) = parsed.codec {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported AVI video codec '{}' (supported: MJPG, uncompressed RGB/DIB)",
                fourcc
            )));
        }
        let info = build_avi_video_info(&parsed, total_len);
        Ok(Self {
            source,
            parsed,
            info,
            last_frame: None,
        })
    }

    /// Opens an in-memory AVI buffer for frame decoding and audio extraction.
    #[allow(dead_code)]
    pub fn open(bytes: Vec<u8>) -> AmeResult<Self> {
        Self::open_source(VideoByteSource::Memory(bytes))
    }

    /// Returns parsed video metadata.
    pub fn info(&self) -> &VideoInfo {
        &self.info
    }

    /// Decodes frame `frame_index` into packed RGBA8888 (`width * height * 4` bytes).
    pub fn decode_frame_rgba(&mut self, frame_index: usize) -> AmeResult<Vec<u8>> {
        if self.parsed.video_frames.is_empty() {
            return Err(AmeError::DecodeError(
                "AVI file contains no decodable video frames".to_string(),
            ));
        }
        if frame_index >= self.parsed.video_frames.len() {
            return Err(AmeError::DecodeError(format!(
                "AVI frame index {} out of range (total frames: {})",
                frame_index,
                self.parsed.video_frames.len()
            )));
        }

        if let Some((cached_idx, ref rgba)) = self.last_frame {
            if cached_idx == frame_index {
                return Ok(rgba.clone());
            }
        }

        let slice = &self.parsed.video_frames[frame_index];
        // Handle 0-byte "drop/repeat" AVI frames by returning the previous frame or black
        if slice.len == 0 {
            if let Some((_, ref prev)) = self.last_frame {
                return Ok(prev.clone());
            }
            let mut black = vec![0u8; (self.parsed.width * self.parsed.height * 4) as usize];
            for px in black.chunks_exact_mut(4) {
                px[3] = 255;
            }
            return Ok(black);
        }

        let data = self.source.read_range(slice.start, slice.len as usize)?;

        let rgba = match &self.parsed.codec {
            AviVideoCodec::Mjpeg => decode_mjpeg_frame(&data)?,
            AviVideoCodec::UncompressedRgb {
                bit_count,
                top_down,
            } => decode_dib_rgb_frame(
                &data,
                self.parsed.width as usize,
                self.parsed.height as usize,
                *bit_count,
                *top_down,
            )?,
            AviVideoCodec::Unsupported(fourcc) => {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported AVI video codec '{}' (supported: MJPG, uncompressed RGB/DIB)",
                    fourcc
                )));
            }
        };

        self.last_frame = Some((frame_index, rgba.clone()));
        Ok(rgba)
    }

    /// Extracts the audio track (if present and PCM/IMA-ADPCM) as interleaved 16-bit PCM.
    pub fn extract_audio_pcm(&self) -> AmeResult<Option<DecodedAudio>> {
        let Some(ref stream) = self.parsed.audio_stream else {
            return Ok(None);
        };
        if self.parsed.audio_chunks.is_empty() || stream.sample_rate == 0 || stream.channels == 0 {
            return Ok(None);
        }

        let total_len = self.source.len();
        let total_raw: usize = self
            .parsed
            .audio_chunks
            .iter()
            .map(|c| c.len as usize)
            .sum();
        let mut raw = Vec::with_capacity(total_raw);
        self.source.with_reader(|r| {
            let mut buf: Vec<u8> = Vec::new();
            for c in &self.parsed.audio_chunks {
                let clen = c.len as u64;
                if clen == 0 || c.start >= total_len {
                    continue;
                }
                let avail = clen.min(total_len - c.start) as usize;
                buf.resize(avail, 0);
                r.read_exact_at(c.start, &mut buf)?;
                raw.extend_from_slice(&buf);
            }
            Ok(())
        })?;

        match stream.format_tag {
            0x0001 => {
                // Uncompressed PCM
                let mut samples = Vec::new();
                if stream.bits_per_sample == 8 {
                    samples.reserve(raw.len());
                    for &u in &raw {
                        samples.push(((u as i32 - 128) << 8) as i16);
                    }
                } else {
                    samples.reserve(raw.len() / 2);
                    for pair in raw.chunks_exact(2) {
                        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
                    }
                }
                Ok(Some(DecodedAudio {
                    format: "AVI".to_string(),
                    codec: if stream.bits_per_sample == 8 {
                        "PCM 8-bit".to_string()
                    } else {
                        "PCM 16-bit".to_string()
                    },
                    sample_rate: stream.sample_rate,
                    channels: stream.channels,
                    bits_per_sample: stream.bits_per_sample.max(8),
                    samples_i16: samples,
                    container_size: total_len,
                    bitrate_kbps: None,
                    is_compressed: false,
                    chunk_count: Some(self.parsed.audio_chunks.len()),
                    block_align: Some(stream.block_align),
                }))
            }
            0x0011 => {
                // IMA-ADPCM
                let samples =
                    decode_ima_adpcm_blocks(&raw, stream.channels, stream.block_align as usize);
                Ok(Some(DecodedAudio {
                    format: "AVI".to_string(),
                    codec: "IMA-ADPCM 4-bit".to_string(),
                    sample_rate: stream.sample_rate,
                    channels: stream.channels,
                    bits_per_sample: 4,
                    samples_i16: samples,
                    container_size: total_len,
                    bitrate_kbps: None,
                    is_compressed: true,
                    chunk_count: Some(self.parsed.audio_chunks.len()),
                    block_align: Some(stream.block_align),
                }))
            }
            other => Err(AmeError::UnsupportedFormat(format!(
                "Unsupported AVI audio format tag 0x{other:04X} (supported: PCM, IMA-ADPCM)"
            ))),
        }
    }
}

fn decode_mjpeg_frame(data: &[u8]) -> AmeResult<Vec<u8>> {
    if let Ok(img) = image::load_from_memory_with_format(data, ImageFormat::Jpeg) {
        return Ok(img.to_rgba8().into_raw());
    }

    // Legacy MJPEG streams sometimes omit the standard DHT table (0xFFC4).
    // Inject STANDARD_MJPEG_DHT right before the SOS marker (0xFFDA) and retry once.
    if data.len() >= 4 && data[0] == 0xFF && data[1] == 0xD8 && !jpeg_has_dht(data) {
        if let Some(sos_pos) = find_jpeg_sos(data) {
            let mut patched = Vec::with_capacity(data.len() + STANDARD_MJPEG_DHT.len());
            patched.extend_from_slice(&data[..sos_pos]);
            patched.extend_from_slice(STANDARD_MJPEG_DHT);
            patched.extend_from_slice(&data[sos_pos..]);
            if let Ok(img) = image::load_from_memory_with_format(&patched, ImageFormat::Jpeg) {
                return Ok(img.to_rgba8().into_raw());
            }
        }
    }

    Err(AmeError::DecodeError(
        "Failed to decode MJPEG frame from AVI stream".to_string(),
    ))
}

fn jpeg_has_dht(data: &[u8]) -> bool {
    let mut i = 2usize;
    while i + 4 <= data.len() {
        if data[i] != 0xFF {
            break;
        }
        let marker = data[i + 1];
        if marker == 0xC4 {
            return true;
        }
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        let seg_len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        if seg_len < 2 {
            break;
        }
        i = i.saturating_add(2 + seg_len);
    }
    false
}

fn find_jpeg_sos(data: &[u8]) -> Option<usize> {
    let mut i = 2usize;
    while i + 4 <= data.len() {
        if data[i] != 0xFF {
            return None;
        }
        let marker = data[i + 1];
        if marker == 0xDA {
            return Some(i);
        }
        if marker == 0xD9 {
            return None;
        }
        let seg_len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
        if seg_len < 2 {
            return None;
        }
        i = i.saturating_add(2 + seg_len);
    }
    None
}

fn decode_dib_rgb_frame(
    data: &[u8],
    width: usize,
    height: usize,
    bit_count: u16,
    top_down: bool,
) -> AmeResult<Vec<u8>> {
    let bpp = match bit_count {
        24 => 3usize,
        32 => 4usize,
        other => {
            return Err(AmeError::UnsupportedFormat(format!(
                "Unsupported uncompressed AVI bit depth: {other}-bit (supported: 24-bit, 32-bit)"
            )));
        }
    };
    let stride = (width * bpp + 3) & !3;
    let needed = stride.saturating_mul(height);
    if data.len() < needed {
        return Err(AmeError::DecodeError(format!(
            "AVI uncompressed frame truncated ({} bytes available, need {})",
            data.len(),
            needed
        )));
    }

    let mut rgba = vec![0u8; width * height * 4];
    for y in 0..height {
        let src_y = if top_down { y } else { height - 1 - y };
        let src_row = src_y * stride;
        let dst_row = y * width * 4;
        for x in 0..width {
            let s = src_row + x * bpp;
            let d = dst_row + x * 4;
            rgba[d] = data[s + 2];
            rgba[d + 1] = data[s + 1];
            rgba[d + 2] = data[s];
            rgba[d + 3] = 255;
        }
    }
    Ok(rgba)
}

fn format_fourcc(raw: [u8; 4]) -> String {
    if raw == [0, 0, 0, 0] {
        return "RGB".to_string();
    }
    let mut s = String::with_capacity(4);
    for b in raw {
        if (0x20..=0x7E).contains(&b) {
            s.push(b as char);
        } else {
            s.push('?');
        }
    }
    s.trim().to_string()
}

fn parse_two_digit_stream_idx(tag: &[u8; 4]) -> Option<usize> {
    if tag[0].is_ascii_digit() && tag[1].is_ascii_digit() {
        Some(((tag[0] - b'0') as usize) * 10 + (tag[1] - b'0') as usize)
    } else {
        None
    }
}

fn parse_avi_structure_reader(reader: &mut VideoSourceReader<'_>) -> AmeResult<ParsedAvi> {
    let total_len = reader.len();
    if total_len < 12 {
        return Err(AmeError::DecodeError(
            "Invalid AVI header (expected RIFF/AVI container)".to_string(),
        ));
    }
    let mut riff_hdr = [0u8; 12];
    reader.read_exact_at(0, &mut riff_hdr)?;
    if &riff_hdr[0..4] != b"RIFF" || &riff_hdr[8..12] != b"AVI " {
        return Err(AmeError::DecodeError(
            "Invalid AVI header (expected RIFF/AVI container)".to_string(),
        ));
    }

    let riff_size = u32::from_le_bytes([riff_hdr[4], riff_hdr[5], riff_hdr[6], riff_hdr[7]]) as u64;
    let is_truncated = total_len < 8u64.saturating_add(riff_size);
    let riff_end = 8u64.saturating_add(riff_size).min(total_len);

    let mut avih_usec_per_frame: u32 = 0;
    let mut avih_total_frames: u32 = 0;
    let mut avih_width: u32 = 0;
    let mut avih_height: u32 = 0;

    let mut video_stream_idx: Option<usize> = None;
    let mut video_fps: Option<f64> = None;
    let mut video_strh_frames: u32 = 0;
    let mut video_width: u32 = 0;
    let mut video_height: u32 = 0;
    let mut video_codec = AviVideoCodec::Unsupported("UNKNOWN".to_string());
    let mut audio_stream: Option<AviAudioStream> = None;
    let mut movi_range: Option<(u64, u64)> = None;
    let mut idx1_range: Option<(u64, u64)> = None;

    let mut pos = 12u64;
    let mut chdr = [0u8; 8];
    let mut list_type = [0u8; 4];

    while pos + 8 <= riff_end {
        reader.read_exact_at(pos, &mut chdr)?;
        let tag = [chdr[0], chdr[1], chdr[2], chdr[3]];
        let clen = u32::from_le_bytes([chdr[4], chdr[5], chdr[6], chdr[7]]) as u64;
        let body_start = pos + 8;
        let body_end = body_start.saturating_add(clen).min(riff_end);

        if &tag == b"LIST" && body_start + 4 <= body_end {
            reader.read_exact_at(body_start, &mut list_type)?;
            let list_body_start = body_start + 4;
            if &list_type == b"hdrl" {
                let hdrl_len = body_end.saturating_sub(list_body_start).min(4 * 1024 * 1024) as usize;
                let hdrl_bytes = reader.read_range(list_body_start, hdrl_len)?;
                let mut hpos = 0usize;
                let mut cur_stream_idx = 0usize;
                while hpos + 8 <= hdrl_bytes.len() {
                    let htag = [
                        hdrl_bytes[hpos],
                        hdrl_bytes[hpos + 1],
                        hdrl_bytes[hpos + 2],
                        hdrl_bytes[hpos + 3],
                    ];
                    let hlen = u32::from_le_bytes([
                        hdrl_bytes[hpos + 4],
                        hdrl_bytes[hpos + 5],
                        hdrl_bytes[hpos + 6],
                        hdrl_bytes[hpos + 7],
                    ]) as usize;
                    let hb_start = hpos + 8;
                    let hb_end = hb_start.saturating_add(hlen).min(hdrl_bytes.len());

                    if &htag == b"avih" && hb_start + 40 <= hb_end {
                        avih_usec_per_frame = u32::from_le_bytes([
                            hdrl_bytes[hb_start],
                            hdrl_bytes[hb_start + 1],
                            hdrl_bytes[hb_start + 2],
                            hdrl_bytes[hb_start + 3],
                        ]);
                        avih_total_frames = u32::from_le_bytes([
                            hdrl_bytes[hb_start + 16],
                            hdrl_bytes[hb_start + 17],
                            hdrl_bytes[hb_start + 18],
                            hdrl_bytes[hb_start + 19],
                        ]);
                        avih_width = u32::from_le_bytes([
                            hdrl_bytes[hb_start + 32],
                            hdrl_bytes[hb_start + 33],
                            hdrl_bytes[hb_start + 34],
                            hdrl_bytes[hb_start + 35],
                        ]);
                        avih_height = u32::from_le_bytes([
                            hdrl_bytes[hb_start + 36],
                            hdrl_bytes[hb_start + 37],
                            hdrl_bytes[hb_start + 38],
                            hdrl_bytes[hb_start + 39],
                        ]);
                    } else if &htag == b"LIST"
                        && hb_start + 4 <= hb_end
                        && &hdrl_bytes[hb_start..hb_start + 4] == b"strl"
                    {
                        parse_strl_chunk(
                            &hdrl_bytes,
                            hb_start + 4,
                            hb_end,
                            cur_stream_idx,
                            &mut video_stream_idx,
                            &mut video_fps,
                            &mut video_strh_frames,
                            &mut video_width,
                            &mut video_height,
                            &mut video_codec,
                            &mut audio_stream,
                        );
                        cur_stream_idx += 1;
                    }

                    hpos = hb_start.saturating_add(hlen.saturating_add(hlen & 1));
                }
            } else if &list_type == b"movi" {
                movi_range = Some((list_body_start, body_end));
            }
        } else if &tag == b"idx1" && body_end > body_start {
            idx1_range = Some((body_start, body_end));
        }

        pos = body_start.saturating_add(clen.saturating_add(clen & 1));
    }

    let width = if video_width > 0 { video_width } else { avih_width };
    let height = if video_height > 0 {
        video_height
    } else {
        avih_height
    };
    if width == 0 || height == 0 || width > MAX_AVI_DIM || height > MAX_AVI_DIM {
        return Err(AmeError::DecodeError(format!(
            "Invalid AVI dimensions: {}x{}",
            width, height
        )));
    }

    let fps = video_fps
        .filter(|&f| f.is_finite() && f > 0.0 && f <= 240.0)
        .or_else(|| {
            if avih_usec_per_frame > 0 {
                Some(1_000_000.0 / avih_usec_per_frame as f64)
            } else {
                None
            }
        })
        .unwrap_or(15.0);

    let v_stream = video_stream_idx.unwrap_or(0);
    let a_stream = audio_stream.as_ref().map(|a| a.stream_idx);

    let mut video_frames: Vec<ChunkSlice> = Vec::new();
    let mut audio_chunks: Vec<ChunkSlice> = Vec::new();

    // Fast path: parse `idx1` table directly (O(1) file read, zero seeks across movi!)
    let mut used_idx1 = false;
    if let (Some((m_start, _)), Some((idx_start, idx_end))) = (movi_range, idx1_range) {
        let idx_len = idx_end.saturating_sub(idx_start);
        if idx_len >= 16 && idx_len <= 32 * 1024 * 1024 {
            let idx_bytes = reader.read_range(idx_start, idx_len as usize)?;
            used_idx1 = try_parse_idx1(
                reader,
                &idx_bytes,
                m_start.saturating_sub(4),
                v_stream,
                a_stream,
                &mut video_frames,
                &mut audio_chunks,
            );
        }
    }

    // Fallback when `idx1` is absent or truncated: scan `movi` chunk headers via seek
    if !used_idx1 {
        video_frames.clear();
        audio_chunks.clear();
        if let Some((m_start, m_end)) = movi_range {
            collect_movi_chunks_reader(
                reader,
                m_start,
                m_end,
                v_stream,
                a_stream,
                &mut video_frames,
                &mut audio_chunks,
            )?;
        }
    }

    let header_frame_count = if video_strh_frames > 0 {
        video_strh_frames
    } else {
        avih_total_frames
    };

    Ok(ParsedAvi {
        width,
        height,
        fps,
        codec: video_codec,
        header_frame_count,
        is_truncated,
        video_frames,
        audio_stream,
        audio_chunks,
    })
}

fn try_parse_idx1(
    reader: &mut VideoSourceReader<'_>,
    idx_bytes: &[u8],
    movi_fourcc_pos: u64,
    v_stream: usize,
    a_stream: Option<usize>,
    video_frames: &mut Vec<ChunkSlice>,
    audio_chunks: &mut Vec<ChunkSlice>,
) -> bool {
    let total_len = reader.len();
    let mut detected_base: Option<u64> = None;
    let mut probe = [0u8; 4];

    for entry in idx_bytes.chunks_exact(16) {
        let tag = [entry[0], entry[1], entry[2], entry[3]];
        let Some(sidx) = parse_two_digit_stream_idx(&tag) else {
            continue;
        };
        let kind = [tag[2].to_ascii_lowercase(), tag[3].to_ascii_lowercase()];
        let is_video = sidx == v_stream && (&kind == b"dc" || &kind == b"db");
        let is_audio = a_stream == Some(sidx) && &kind == b"wb";
        if !is_video && !is_audio {
            continue;
        }
        let raw_off = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as u64;
        let size = u32::from_le_bytes([entry[12], entry[13], entry[14], entry[15]]);

        // Detect whether idx1 offsets are relative to the 'movi' FourCC or absolute from byte 0
        let base = match detected_base {
            Some(b) => b,
            None => {
                let rel_pos = movi_fourcc_pos.saturating_add(raw_off);
                if rel_pos + 8 <= total_len
                    && reader.read_exact_at(rel_pos, &mut probe).is_ok()
                    && probe == tag
                {
                    detected_base = Some(movi_fourcc_pos);
                    movi_fourcc_pos
                } else if raw_off + 8 <= total_len
                    && reader.read_exact_at(raw_off, &mut probe).is_ok()
                    && probe == tag
                {
                    detected_base = Some(0);
                    0
                } else {
                    return false;
                }
            }
        };

        let body_start = base.saturating_add(raw_off).saturating_add(8);
        if body_start > total_len {
            continue;
        }
        let clamped_len = (size as u64).min(total_len - body_start) as u32;
        let slice = ChunkSlice {
            start: body_start,
            len: clamped_len,
        };
        if is_video {
            video_frames.push(slice);
        } else {
            audio_chunks.push(slice);
        }
    }

    !video_frames.is_empty()
}

#[allow(clippy::too_many_arguments)]
fn parse_strl_chunk(
    bytes: &[u8],
    start: usize,
    end: usize,
    stream_idx: usize,
    video_stream_idx: &mut Option<usize>,
    video_fps: &mut Option<f64>,
    video_strh_frames: &mut u32,
    video_width: &mut u32,
    video_height: &mut u32,
    video_codec: &mut AviVideoCodec,
    audio_stream: &mut Option<AviAudioStream>,
) {
    let mut fcc_type = [0u8; 4];
    let mut fcc_handler = [0u8; 4];
    let mut scale: u32 = 0;
    let mut rate: u32 = 0;
    let mut length: u32 = 0;
    let mut strf_slice: Option<&[u8]> = None;

    let mut pos = start;
    while pos + 8 <= end {
        let tag = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
        let clen = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let b_start = pos + 8;
        let b_end = b_start.saturating_add(clen).min(end);

        if &tag == b"strh" && b_start + 28 <= b_end {
            fcc_type.copy_from_slice(&bytes[b_start..b_start + 4]);
            fcc_handler.copy_from_slice(&bytes[b_start + 4..b_start + 8]);
            scale = u32::from_le_bytes([
                bytes[b_start + 20],
                bytes[b_start + 21],
                bytes[b_start + 22],
                bytes[b_start + 23],
            ]);
            rate = u32::from_le_bytes([
                bytes[b_start + 24],
                bytes[b_start + 25],
                bytes[b_start + 26],
                bytes[b_start + 27],
            ]);
            if b_start + 36 <= b_end {
                length = u32::from_le_bytes([
                    bytes[b_start + 32],
                    bytes[b_start + 33],
                    bytes[b_start + 34],
                    bytes[b_start + 35],
                ]);
            }
        } else if &tag == b"strf" {
            strf_slice = Some(&bytes[b_start..b_end]);
        }

        pos = b_start.saturating_add(clen.saturating_add(clen & 1));
    }

    if &fcc_type == b"vids" && video_stream_idx.is_none() {
        *video_stream_idx = Some(stream_idx);
        *video_strh_frames = length;
        if scale > 0 && rate > 0 {
            *video_fps = Some(rate as f64 / scale as f64);
        }
        if let Some(strf) = strf_slice {
            if strf.len() >= 40 {
                let bi_w = i32::from_le_bytes([strf[4], strf[5], strf[6], strf[7]]);
                let bi_h = i32::from_le_bytes([strf[8], strf[9], strf[10], strf[11]]);
                let bit_count = u16::from_le_bytes([strf[14], strf[15]]);
                let comp = [strf[16], strf[17], strf[18], strf[19]];
                *video_width = bi_w.unsigned_abs();
                *video_height = bi_h.unsigned_abs();

                let comp_up = [
                    comp[0].to_ascii_uppercase(),
                    comp[1].to_ascii_uppercase(),
                    comp[2].to_ascii_uppercase(),
                    comp[3].to_ascii_uppercase(),
                ];
                let handler_up = [
                    fcc_handler[0].to_ascii_uppercase(),
                    fcc_handler[1].to_ascii_uppercase(),
                    fcc_handler[2].to_ascii_uppercase(),
                    fcc_handler[3].to_ascii_uppercase(),
                ];

                if &comp_up == b"MJPG"
                    || &comp_up == b"JPEG"
                    || &handler_up == b"MJPG"
                    || &handler_up == b"JPEG"
                {
                    *video_codec = AviVideoCodec::Mjpeg;
                } else if comp == [0, 0, 0, 0] || &comp_up == b"DIB " || &comp_up == b"RGB " {
                    *video_codec = AviVideoCodec::UncompressedRgb {
                        bit_count,
                        top_down: bi_h < 0,
                    };
                } else {
                    let label = if comp != [0, 0, 0, 0] {
                        format_fourcc(comp)
                    } else {
                        format_fourcc(fcc_handler)
                    };
                    *video_codec = AviVideoCodec::Unsupported(label);
                }
            }
        }
    } else if &fcc_type == b"auds" && audio_stream.is_none() {
        if let Some(strf) = strf_slice {
            if strf.len() >= 16 {
                let format_tag = u16::from_le_bytes([strf[0], strf[1]]);
                let channels = u16::from_le_bytes([strf[2], strf[3]]);
                let sample_rate = u32::from_le_bytes([strf[4], strf[5], strf[6], strf[7]]);
                let block_align = u16::from_le_bytes([strf[12], strf[13]]);
                let bits_per_sample = u16::from_le_bytes([strf[14], strf[15]]);
                *audio_stream = Some(AviAudioStream {
                    stream_idx,
                    format_tag,
                    channels,
                    sample_rate,
                    block_align,
                    bits_per_sample,
                });
            }
        }
    }
}

fn collect_movi_chunks_reader(
    reader: &mut VideoSourceReader<'_>,
    start: u64,
    end: u64,
    v_stream: usize,
    a_stream: Option<usize>,
    video_frames: &mut Vec<ChunkSlice>,
    audio_chunks: &mut Vec<ChunkSlice>,
) -> AmeResult<()> {
    let mut pos = start;
    let mut chdr = [0u8; 8];
    let mut sub = [0u8; 4];

    while pos + 8 <= end {
        reader.read_exact_at(pos, &mut chdr)?;
        let tag = [chdr[0], chdr[1], chdr[2], chdr[3]];
        let clen = u32::from_le_bytes([chdr[4], chdr[5], chdr[6], chdr[7]]) as u64;
        let b_start = pos + 8;
        let b_end = b_start.saturating_add(clen).min(end);
        let b_len = b_end.saturating_sub(b_start).min(u32::MAX as u64) as u32;

        if &tag == b"LIST" && b_start + 4 <= b_end {
            reader.read_exact_at(b_start, &mut sub)?;
            if &sub == b"rec " {
                collect_movi_chunks_reader(
                    reader,
                    b_start + 4,
                    b_end,
                    v_stream,
                    a_stream,
                    video_frames,
                    audio_chunks,
                )?;
            }
        } else if let Some(sidx) = parse_two_digit_stream_idx(&tag) {
            let kind = [tag[2].to_ascii_lowercase(), tag[3].to_ascii_lowercase()];
            if sidx == v_stream && (&kind == b"dc" || &kind == b"db") {
                video_frames.push(ChunkSlice {
                    start: b_start,
                    len: b_len,
                });
            } else if a_stream == Some(sidx) && &kind == b"wb" {
                audio_chunks.push(ChunkSlice {
                    start: b_start,
                    len: b_len,
                });
            }
        }

        pos = b_start.saturating_add(clen.saturating_add(clen & 1));
    }
    Ok(())
}

fn build_avi_video_info(parsed: &ParsedAvi, file_size: u64) -> VideoInfo {
    let frame_count = if parsed.is_truncated && parsed.header_frame_count > 0 {
        parsed
            .header_frame_count
            .max(parsed.video_frames.len() as u32)
    } else if !parsed.video_frames.is_empty() {
        parsed.video_frames.len() as u32
    } else {
        parsed.header_frame_count
    };
    let duration_ms = if parsed.fps > 0.0 {
        ((frame_count as f64 / parsed.fps) * 1000.0).round() as u64
    } else {
        0
    };
    let codec = match &parsed.codec {
        AviVideoCodec::Mjpeg => "MJPEG".to_string(),
        AviVideoCodec::UncompressedRgb { bit_count, .. } => format!("RGB {bit_count}-bit"),
        AviVideoCodec::Unsupported(fcc) => format!("Unsupported ({fcc})"),
    };

    let mut audio_tracks = Vec::new();
    if let Some(ref a) = parsed.audio_stream {
        let acodec = match a.format_tag {
            0x0001 => {
                if a.bits_per_sample == 8 {
                    "PCM 8-bit".to_string()
                } else {
                    "PCM 16-bit".to_string()
                }
            }
            0x0011 => "IMA-ADPCM 4-bit".to_string(),
            other => format!("Format 0x{other:04X}"),
        };
        audio_tracks.push(VideoAudioTrackInfo {
            index: 0,
            track_id: Some(a.stream_idx as u32),
            sample_rate: a.sample_rate,
            channels: a.channels,
            bits_per_sample: a.bits_per_sample.max(4),
            codec: acodec,
        });
    }

    VideoInfo {
        format: "AVI".to_string(),
        revision: "AVI 1.0".to_string(),
        codec,
        width: parsed.width,
        height: parsed.height,
        frame_count,
        fps: parsed.fps,
        duration_ms,
        has_alpha: false,
        is_native_html5: false,
        file_size,
        audio_tracks,
    }
}

// ============================================================================
// Pure-Rust RIFF AVI 1.0 MJPEG + PCM 16-bit Encoder
// ============================================================================

fn encode_jpeg_rgb_into(
    rgb: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    out: &mut Vec<u8>,
) -> AmeResult<()> {
    out.clear();
    let est_cap = ((width as usize).saturating_mul(height as usize) / 3).max(4096);
    out.reserve(est_cap);
    let mut enc = JpegEncoder::new_with_quality(out, quality.clamp(1, 100));
    enc.encode(rgb, width, height, ExtendedColorType::Rgb8)
        .map_err(|e| AmeError::DecodeError(format!("JPEG frame encode failed: {e}")))?;
    Ok(())
}

#[inline]
unsafe fn rgba_to_rgb24_scalar_ptr(src: &[u8], dst_ptr: *mut u8, start_pixel: usize, pixels: usize) {
    let mut p = start_pixel;
    while p + 4 <= pixels {
        let s = &src[p * 4..p * 4 + 16];
        let d = dst_ptr.add(p * 3);
        *d = s[0];
        *d.add(1) = s[1];
        *d.add(2) = s[2];
        *d.add(3) = s[4];
        *d.add(4) = s[5];
        *d.add(5) = s[6];
        *d.add(6) = s[8];
        *d.add(7) = s[9];
        *d.add(8) = s[10];
        *d.add(9) = s[12];
        *d.add(10) = s[13];
        *d.add(11) = s[14];
        p += 4;
    }
    while p < pixels {
        let s = &src[p * 4..p * 4 + 4];
        let d = dst_ptr.add(p * 3);
        *d = s[0];
        *d.add(1) = s[1];
        *d.add(2) = s[2];
        p += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "ssse3")]
unsafe fn rgba_to_rgb24_ssse3_ptr(src: &[u8], dst_ptr: *mut u8, pixels: usize) {
    use std::arch::x86_64::*;

    let shuf = _mm_setr_epi8(0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14, -1, -1, -1, -1);
    let src_ptr = src.as_ptr();
    let mut p = 0usize;

    while p + 10 <= pixels {
        let v0 = _mm_loadu_si128(src_ptr.add(p * 4) as *const __m128i);
        let v1 = _mm_loadu_si128(src_ptr.add(p * 4 + 16) as *const __m128i);
        let r0 = _mm_shuffle_epi8(v0, shuf);
        let r1 = _mm_shuffle_epi8(v1, shuf);
        _mm_storeu_si128(dst_ptr.add(p * 3) as *mut __m128i, r0);
        _mm_storeu_si128(dst_ptr.add(p * 3 + 12) as *mut __m128i, r1);
        p += 8;
    }
    while p + 6 <= pixels {
        let v0 = _mm_loadu_si128(src_ptr.add(p * 4) as *const __m128i);
        let r0 = _mm_shuffle_epi8(v0, shuf);
        _mm_storeu_si128(dst_ptr.add(p * 3) as *mut __m128i, r0);
        p += 4;
    }
    if p < pixels {
        rgba_to_rgb24_scalar_ptr(src, dst_ptr, p, pixels);
    }
}

fn rgba_to_rgb24_into(
    rgba: &[u8],
    width: u32,
    height: u32,
    rgb_out: &mut Vec<u8>,
) -> AmeResult<()> {
    let pixels = (width as usize).saturating_mul(height as usize);
    let rgba_len = pixels.saturating_mul(4);
    if rgba.len() < rgba_len {
        return Err(AmeError::DecodeError(format!(
            "RGBA frame buffer too small ({} bytes for {}x{})",
            rgba.len(),
            width,
            height
        )));
    }
    let rgb_len = pixels.saturating_mul(3);
    rgb_out.clear();
    rgb_out.reserve(rgb_len);
    let src = &rgba[..rgba_len];
    let dst_ptr = rgb_out.as_mut_ptr();

    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("ssse3") {
            unsafe {
                rgba_to_rgb24_ssse3_ptr(src, dst_ptr, pixels);
                rgb_out.set_len(rgb_len);
            }
            return Ok(());
        }
    }

    unsafe {
        rgba_to_rgb24_scalar_ptr(src, dst_ptr, 0, pixels);
        rgb_out.set_len(rgb_len);
    }
    Ok(())
}

fn encode_avi_mjpeg_frame_into(
    rgba: &[u8],
    width: u32,
    height: u32,
    initial_q: u8,
    per_frame_ceiling: Option<u64>,
    rgb_scratch: &mut Vec<u8>,
    jpeg_out: &mut Vec<u8>,
) -> AmeResult<u8> {
    rgba_to_rgb24_into(rgba, width, height, rgb_scratch)?;
    let mut cur_q = initial_q;
    encode_jpeg_rgb_into(rgb_scratch, width, height, cur_q, jpeg_out)?;

    // Closed-loop per-frame ceiling enforcement for TargetSize
    if let Some(max_this_frame) = per_frame_ceiling {
        let mut retries = 0usize;
        while (jpeg_out.len() as u64) > max_this_frame && cur_q > 6 && retries < 6 {
            let ratio = (max_this_frame as f64) / (jpeg_out.len().max(1) as f64);
            let next_q = ((cur_q as f64) * ratio.sqrt())
                .floor()
                .clamp(6.0, (cur_q - 2) as f64) as u8;
            cur_q = next_q;
            encode_jpeg_rgb_into(rgb_scratch, width, height, cur_q, jpeg_out)?;
            retries += 1;
        }
    }

    Ok(cur_q)
}

fn push_riff_chunk(out: &mut Vec<u8>, tag: &[u8; 4], body: &[u8]) {
    out.extend_from_slice(tag);
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    if (body.len() & 1) != 0 {
        out.push(0);
    }
}

fn push_riff_list(out: &mut Vec<u8>, list_type: &[u8; 4], content: &[u8]) {
    out.extend_from_slice(b"LIST");
    out.extend_from_slice(&((4 + content.len()) as u32).to_le_bytes());
    out.extend_from_slice(list_type);
    out.extend_from_slice(content);
    if (content.len() & 1) != 0 {
        out.push(0);
    }
}

fn write_riff_chunk_to_writer<W: Write + ?Sized>(
    writer: &mut W,
    fourcc: &[u8; 4],
    payload: &[u8],
) -> AmeResult<u64> {
    let mut hdr = [0u8; 8];
    hdr[0..4].copy_from_slice(fourcc);
    hdr[4..8].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    writer.write_all(&hdr)?;
    writer.write_all(payload)?;
    let pad = payload.len() & 1;
    if pad == 1 {
        writer.write_all(&[0u8])?;
    }
    Ok(8 + payload.len() as u64 + pad as u64)
}

#[allow(clippy::too_many_arguments)]
fn build_avi_prefix(
    width: u32,
    height: u32,
    eff_fps: f64,
    frame_count: usize,
    audio_meta: Option<(u32, u16, usize)>,
    max_video_chunk: u32,
    max_audio_chunk: u32,
    movi_content_len: u64,
    idx1_chunk_len: u64,
) -> Vec<u8> {
    let has_audio = audio_meta.is_some();
    let usec_per_frame = (1_000_000.0 / eff_fps).round() as u32;
    let duration_secs = (frame_count as f64 / eff_fps).max(0.001);
    let max_bytes_per_sec = ((movi_content_len as f64) / duration_secs).round() as u32;
    let num_streams: u32 = if has_audio { 2 } else { 1 };

    let mut avih = [0u8; 56];
    avih[0..4].copy_from_slice(&usec_per_frame.to_le_bytes());
    avih[4..8].copy_from_slice(&max_bytes_per_sec.to_le_bytes());
    avih[12..16].copy_from_slice(&0x0000_0110u32.to_le_bytes()); // AVIF_HASINDEX | AVIF_ISINTERLEAVED
    avih[16..20].copy_from_slice(&(frame_count as u32).to_le_bytes());
    avih[24..28].copy_from_slice(&num_streams.to_le_bytes());
    avih[28..32].copy_from_slice(&max_video_chunk.to_le_bytes());
    avih[32..36].copy_from_slice(&width.to_le_bytes());
    avih[36..40].copy_from_slice(&height.to_le_bytes());

    let fps_scale = 1000u32;
    let fps_rate = (eff_fps * 1000.0).round() as u32;
    let mut v_strh = [0u8; 56];
    v_strh[0..4].copy_from_slice(b"vids");
    v_strh[4..8].copy_from_slice(b"MJPG");
    v_strh[20..24].copy_from_slice(&fps_scale.to_le_bytes());
    v_strh[24..28].copy_from_slice(&fps_rate.to_le_bytes());
    v_strh[32..36].copy_from_slice(&(frame_count as u32).to_le_bytes());
    v_strh[36..40].copy_from_slice(&max_video_chunk.to_le_bytes());
    v_strh[40..44].copy_from_slice(&u32::MAX.to_le_bytes());
    v_strh[52..54].copy_from_slice(&(width as i16).to_le_bytes());
    v_strh[54..56].copy_from_slice(&(height as i16).to_le_bytes());

    let mut v_strf = [0u8; 40];
    v_strf[0..4].copy_from_slice(&40u32.to_le_bytes());
    v_strf[4..8].copy_from_slice(&(width as i32).to_le_bytes());
    v_strf[8..12].copy_from_slice(&(height as i32).to_le_bytes());
    v_strf[12..14].copy_from_slice(&1u16.to_le_bytes());
    v_strf[14..16].copy_from_slice(&24u16.to_le_bytes());
    v_strf[16..20].copy_from_slice(b"MJPG");
    v_strf[20..24].copy_from_slice(&(width * height * 3).to_le_bytes());

    let mut v_strl = Vec::new();
    push_riff_chunk(&mut v_strl, b"strh", &v_strh);
    push_riff_chunk(&mut v_strl, b"strf", &v_strf);

    let mut hdrl = Vec::new();
    push_riff_chunk(&mut hdrl, b"avih", &avih);
    push_riff_list(&mut hdrl, b"strl", &v_strl);

    if let Some((sr, ch, total_audio_frames)) = audio_meta {
        let block_align = ch * 2;
        let avg_bytes_per_sec = sr * block_align as u32;

        let mut a_strh = [0u8; 56];
        a_strh[0..4].copy_from_slice(b"auds");
        a_strh[20..24].copy_from_slice(&(block_align as u32).to_le_bytes());
        a_strh[24..28].copy_from_slice(&avg_bytes_per_sec.to_le_bytes());
        a_strh[32..36].copy_from_slice(&(total_audio_frames as u32).to_le_bytes());
        a_strh[36..40].copy_from_slice(&max_audio_chunk.to_le_bytes());
        a_strh[40..44].copy_from_slice(&u32::MAX.to_le_bytes());
        a_strh[44..48].copy_from_slice(&(block_align as u32).to_le_bytes());

        let mut a_strf = [0u8; 18];
        a_strf[0..2].copy_from_slice(&1u16.to_le_bytes()); // PCM
        a_strf[2..4].copy_from_slice(&ch.to_le_bytes());
        a_strf[4..8].copy_from_slice(&sr.to_le_bytes());
        a_strf[8..12].copy_from_slice(&avg_bytes_per_sec.to_le_bytes());
        a_strf[12..14].copy_from_slice(&block_align.to_le_bytes());
        a_strf[14..16].copy_from_slice(&16u16.to_le_bytes());
        a_strf[16..18].copy_from_slice(&0u16.to_le_bytes());

        let mut a_strl = Vec::new();
        push_riff_chunk(&mut a_strl, b"strh", &a_strh);
        push_riff_chunk(&mut a_strl, b"strf", &a_strf);
        push_riff_list(&mut hdrl, b"strl", &a_strl);
    }

    let mut hdrl_list = Vec::new();
    push_riff_list(&mut hdrl_list, b"hdrl", &hdrl);

    let movi_list_size = 4u64.saturating_add(movi_content_len);
    let movi_pad = movi_content_len & 1;
    let avi_body_len = 4u64
        .saturating_add(hdrl_list.len() as u64)
        .saturating_add(8)
        .saturating_add(movi_list_size)
        .saturating_add(movi_pad)
        .saturating_add(idx1_chunk_len);

    let mut prefix = Vec::with_capacity(12 + hdrl_list.len() + 12);
    prefix.extend_from_slice(b"RIFF");
    prefix.extend_from_slice(&(avi_body_len as u32).to_le_bytes());
    prefix.extend_from_slice(b"AVI ");
    prefix.extend_from_slice(&hdrl_list);
    prefix.extend_from_slice(b"LIST");
    prefix.extend_from_slice(&(movi_list_size as u32).to_le_bytes());
    prefix.extend_from_slice(b"movi");
    prefix
}

/// Encodes RGBA frames + optional audio into a standard RIFF AVI 1.0 (`MJPG` + `PCM 16-bit` + `idx1`)
/// returned as an in-memory byte vector.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn encode_avi_mjpeg(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) -> AmeResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    encode_avi_mjpeg_to_writer(
        width,
        height,
        fps,
        frame_count,
        get_frame,
        audio,
        options,
        cancel,
        on_progress,
        &mut cursor,
    )?;
    Ok(cursor.into_inner())
}

/// Streams a standard RIFF AVI 1.0 (`MJPG` + `PCM 16-bit` + `idx1`) directly into a seekable writer
/// (`BufWriter<File>`) with constant low RAM usage, patching `RIFF`/`hdrl`/`movi` sizes at the end.
#[allow(clippy::too_many_arguments)]
pub fn encode_avi_mjpeg_to_writer<W: Write + Seek + ?Sized>(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    writer: &mut W,
) -> AmeResult<()> {
    if frame_count == 0 {
        return Err(AmeError::DecodeError(
            "Cannot encode AVI with zero frames".to_string(),
        ));
    }
    if width == 0 || height == 0 || width > MAX_AVI_DIM || height > MAX_AVI_DIM {
        return Err(AmeError::DecodeError(format!(
            "Invalid AVI output dimensions: {}x{}",
            width, height
        )));
    }

    let eff_fps = if fps.is_finite() && fps > 0.0 {
        fps.clamp(1.0, 120.0)
    } else {
        15.0
    };

    // Prepare optional 16-bit PCM audio track with volume gain
    let mut audio_pcm: Option<(Vec<i16>, u32, u16)> = None;
    if !options.strip_audio {
        if let Some(src) = audio {
            if !src.samples_i16.is_empty() && src.sample_rate > 0 {
                let ch = if src.channels >= 2 { 2u16 } else { 1u16 };
                let mut pcm = src.samples_i16.clone();
                apply_pcm_volume_gain(&mut pcm, options.audio_volume_percent);
                audio_pcm = Some((pcm, src.sample_rate, ch));
            }
        }
    }

    let has_audio = audio_pcm.is_some();
    let total_audio_bytes: u64 = audio_pcm
        .as_ref()
        .map(|(pcm, _, _)| (pcm.len() as u64) * 2)
        .unwrap_or(0);

    // Estimate fixed AVI container overhead (RIFF + hdrl + movi header + per-chunk headers + idx1)
    let est_chunks = frame_count as u64 * if has_audio { 2 } else { 1 };
    let fixed_overhead: u64 = 12 + 400 + 12 + total_audio_bytes + est_chunks * (10 + 16) + 8;

    let (fixed_quality, target_video_budget) = match options.rate_control {
        VideoRateControl::Quality { quality } => {
            let q = quality.clamp(1, 100) as f64;
            let jpeg_q = (25.0 + ((q - 1.0) * 70.0 / 99.0)).round().clamp(25.0, 95.0) as u8;
            (jpeg_q, None)
        }
        VideoRateControl::TargetSize { max_bytes } => {
            let v_budget = max_bytes.saturating_sub(fixed_overhead);
            (72u8, Some(v_budget))
        }
    };

    let mut q_pid = fixed_quality as f64;
    let mut prev_err = 0.0f64;
    let mut actual_video_bytes: u64 = 0;

    let total_audio_frames = audio_pcm
        .as_ref()
        .map(|(pcm, _, ch)| pcm.len() / (*ch as usize))
        .unwrap_or(0);
    let audio_meta_header = audio_pcm
        .as_ref()
        .map(|(_, sr, ch)| (*sr, *ch, total_audio_frames));

    let start_pos = writer.stream_position()?;
    let placeholder_prefix =
        build_avi_prefix(width, height, eff_fps, frame_count, audio_meta_header, 0, 0, 0, 0);
    let prefix_len = placeholder_prefix.len() as u64;
    writer.write_all(&placeholder_prefix)?;

    let mut movi_content_len: u64 = 0;
    let mut idx1_entries: Vec<([u8; 4], u32, u32)> = Vec::with_capacity(est_chunks as usize);
    let mut max_video_chunk: u32 = 0;
    let mut max_audio_chunk: u32 = 0;
    let mut audio_cursor_frames = 0usize;

    let avi_batch_ram_budget =
        recommended_video_ram_budget(192 * 1024 * 1024, 512 * 1024 * 1024, 15);
    let num_threads = video_worker_threads();
    let per_frame_est = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4)
        .max(1);
    let max_frames_cap = if target_video_budget.is_some() {
        num_threads.max(1)
    } else {
        num_threads.saturating_mul(2).max(1)
    };
    let max_batch = (avi_batch_ram_budget / per_frame_est).clamp(1, max_frames_cap);

    let mut worker_rgb_scratches: Vec<Vec<u8>> =
        (0..num_threads.max(1)).map(|_| Vec::new()).collect();
    let mut slot_states: Vec<Mutex<(Vec<u8>, u8, Option<AmeError>)>> = (0..max_batch)
        .map(|_| Mutex::new((Vec::new(), fixed_quality, None)))
        .collect();

    let total_u32 = frame_count as u32;
    let mut completed_frames: u32 = 0;
    let mut batch_start = 0usize;

    while batch_start < frame_count {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        let batch_end = (batch_start + max_batch).min(frame_count);
        let batch_len = batch_end - batch_start;

        // Sequentially fetch RGBA frames for this batch on the coordinator thread
        let mut batch_rgba: Vec<Vec<u8>> = Vec::with_capacity(batch_len);
        for f in batch_start..batch_end {
            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            batch_rgba.push(get_frame(f)?);
        }

        let initial_q = if target_video_budget.is_some() {
            q_pid.round().clamp(6.0, 95.0) as u8
        } else {
            fixed_quality
        };
        let per_frame_ceiling = target_video_budget.map(|v_budget| {
            let rem_frames = (frame_count - batch_start).max(1) as u64;
            let rem_budget = v_budget.saturating_sub(actual_video_bytes);
            (rem_budget / rem_frames).max(512)
        });

        let workers = num_threads.min(batch_len);
        if workers <= 1 {
            let rgb_scratch = &mut worker_rgb_scratches[0];
            for (offset, rgba) in batch_rgba.iter().enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let slot = slot_states[offset]
                    .get_mut()
                    .unwrap_or_else(|e| e.into_inner());
                let used_q = encode_avi_mjpeg_frame_into(
                    rgba,
                    width,
                    height,
                    initial_q,
                    per_frame_ceiling,
                    rgb_scratch,
                    &mut slot.0,
                )?;
                slot.1 = used_q;
                slot.2 = None;
                completed_frames = completed_frames.saturating_add(1);
                on_progress(completed_frames.min(total_u32), total_u32, "encoding");
            }
        } else {
            for slot_mutex in &mut slot_states[..batch_len] {
                let slot = slot_mutex.get_mut().unwrap_or_else(|e| e.into_inner());
                slot.1 = initial_q;
                slot.2 = Some(AmeError::Cancelled);
            }

            let next_idx = AtomicUsize::new(0);
            let progress = BatchProgress::new(completed_frames, total_u32, workers);
            let batch_rgba_ref = &batch_rgba;
            let slots_ref = &slot_states[..batch_len];
            let next_idx_ref = &next_idx;

            std::thread::scope(|s| {
                let progress_ref = &progress;
                for rgb_scratch in worker_rgb_scratches.iter_mut().take(workers) {
                    s.spawn(move || {
                        let _guard = progress_ref.worker_guard();
                        loop {
                            let idx = next_idx_ref.fetch_add(1, Ordering::Relaxed);
                            if idx >= batch_len {
                                break;
                            }
                            let mut slot =
                                slots_ref[idx].lock().unwrap_or_else(|e| e.into_inner());
                            if cancel.load(Ordering::Relaxed) {
                                slot.2 = Some(AmeError::Cancelled);
                                return;
                            }
                            let (ref mut jpeg_buf, ref mut used_q, ref mut err_slot) = *slot;
                            match encode_avi_mjpeg_frame_into(
                                &batch_rgba_ref[idx],
                                width,
                                height,
                                initial_q,
                                per_frame_ceiling,
                                rgb_scratch,
                                jpeg_buf,
                            ) {
                                Ok(q) => {
                                    *used_q = q;
                                    *err_slot = None;
                                }
                                Err(e) => {
                                    *err_slot = Some(e);
                                    return;
                                }
                            }
                            drop(slot);
                            progress_ref.advance(1);
                        }
                    });
                }
                completed_frames =
                    progress.drain_until_done(completed_frames, "encoding", on_progress);
            });
        }

        drop(batch_rgba);

        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        let mut sum_used_q: u64 = 0;
        for (offset, slot_mutex) in slot_states[..batch_len].iter_mut().enumerate() {
            let f = batch_start + offset;
            let slot = slot_mutex.get_mut().unwrap_or_else(|e| e.into_inner());
            if let Some(err) = slot.2.take() {
                return Err(err);
            }
            let jpeg = &slot.0;
            let used_q = slot.1;
            sum_used_q += used_q as u64;

            if target_video_budget.is_some() {
                actual_video_bytes += (jpeg.len() as u64) + ((jpeg.len() as u64) & 1);
            } else {
                actual_video_bytes += jpeg.len() as u64;
            }

            // Write `00dc` video chunk directly into the output stream
            let v_ofs_u64 = 4u64.saturating_add(movi_content_len);
            let v_len = jpeg.len() as u32;
            let v_written = write_riff_chunk_to_writer(writer, b"00dc", jpeg)?;
            let next_movi_len = movi_content_len.saturating_add(v_written);
            let est_idx1_after = 8u64.saturating_add((idx1_entries.len() as u64 + 2) * 16);
            if prefix_len.saturating_add(next_movi_len).saturating_add(est_idx1_after)
                > u32::MAX as u64
            {
                return Err(AmeError::Io(
                    "Encoded AVI 1.0 output exceeded the 4 GiB RIFF container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                ));
            }
            movi_content_len = next_movi_len;
            max_video_chunk = max_video_chunk.max(v_len);
            idx1_entries.push((*b"00dc", v_ofs_u64 as u32, v_len));

            // Interleave `01wb` PCM 16-bit audio slice for this frame
            if let Some((ref pcm, sr, ch)) = audio_pcm {
                if audio_cursor_frames < total_audio_frames {
                    let target_end = if f + 1 >= frame_count {
                        total_audio_frames
                    } else {
                        (((f + 1) as f64 / eff_fps) * (sr as f64)).round() as usize
                    }
                    .min(total_audio_frames);

                    if target_end > audio_cursor_frames {
                        let ch_u = ch as usize;
                        let slice = &pcm[audio_cursor_frames * ch_u..target_end * ch_u];
                        audio_cursor_frames = target_end;

                        let mut raw = Vec::with_capacity(slice.len() * 2);
                        for &s in slice {
                            raw.extend_from_slice(&s.to_le_bytes());
                        }
                        let a_ofs_u64 = 4u64.saturating_add(movi_content_len);
                        let a_len = raw.len() as u32;
                        let a_written = write_riff_chunk_to_writer(writer, b"01wb", &raw)?;
                        let next_movi_len = movi_content_len.saturating_add(a_written);
                        let est_idx1_after =
                            8u64.saturating_add((idx1_entries.len() as u64 + 2) * 16);
                        if prefix_len
                            .saturating_add(next_movi_len)
                            .saturating_add(est_idx1_after)
                            > u32::MAX as u64
                        {
                            return Err(AmeError::Io(
                                "Encoded AVI 1.0 output exceeded the 4 GiB RIFF container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                            ));
                        }
                        movi_content_len = next_movi_len;
                        max_audio_chunk = max_audio_chunk.max(a_len);
                        idx1_entries.push((*b"01wb", a_ofs_u64 as u32, a_len));
                    }
                }
            }
        }

        // Closed-loop PID calibration across batches for TargetSize
        if let Some(v_budget) = target_video_budget {
            let mean_q = sum_used_q as f64 / batch_len.max(1) as f64;
            let ideal_so_far = (v_budget as f64) * (batch_end as f64 / frame_count as f64);
            let err = (ideal_so_far - actual_video_bytes as f64) / (v_budget.max(1) as f64);
            let deriv = err - prev_err;
            prev_err = err;
            q_pid = (mean_q + err * 120.0 + deriv * 35.0).clamp(6.0, 95.0);
        }

        batch_start = batch_end;
    }

    if completed_frames < total_u32 {
        on_progress(total_u32, total_u32, "encoding");
    }

    // Pad movi list payload if odd (even chunks are already 2-byte aligned, keep parity safe)
    if (movi_content_len & 1) == 1 {
        writer.write_all(&[0u8])?;
    }

    // Stream `idx1` index chunk directly to output
    let idx1_payload_len = (idx1_entries.len() as u64).saturating_mul(16);
    let idx1_chunk_len = 8u64.saturating_add(idx1_payload_len);
    let total_file_size = prefix_len
        .saturating_add(movi_content_len)
        .saturating_add(movi_content_len & 1)
        .saturating_add(idx1_chunk_len);
    if total_file_size > u32::MAX as u64 {
        return Err(AmeError::Io(
            "Encoded AVI 1.0 output exceeded the 4 GiB RIFF container limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
        ));
    }

    let mut idx1_hdr = [0u8; 8];
    idx1_hdr[0..4].copy_from_slice(b"idx1");
    idx1_hdr[4..8].copy_from_slice(&(idx1_payload_len as u32).to_le_bytes());
    writer.write_all(&idx1_hdr)?;
    let mut idx1_entry_buf = [0u8; 16];
    for (cid, ofs, sz) in idx1_entries {
        idx1_entry_buf[0..4].copy_from_slice(&cid);
        idx1_entry_buf[4..8].copy_from_slice(&0x0000_0010u32.to_le_bytes()); // AVIIF_KEYFRAME
        idx1_entry_buf[8..12].copy_from_slice(&ofs.to_le_bytes());
        idx1_entry_buf[12..16].copy_from_slice(&sz.to_le_bytes());
        writer.write_all(&idx1_entry_buf)?;
    }

    // Patch final RIFF + hdrl + movi headers in place at stream start
    let final_prefix = build_avi_prefix(
        width,
        height,
        eff_fps,
        frame_count,
        audio_meta_header,
        max_video_chunk,
        max_audio_chunk,
        movi_content_len,
        idx1_chunk_len,
    );
    debug_assert_eq!(final_prefix.len() as u64, prefix_len);
    writer.seek(SeekFrom::Start(start_pos))?;
    writer.write_all(&final_prefix)?;
    writer.seek(SeekFrom::Start(start_pos + total_file_size))?;
    writer.flush()?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::video::VideoOutputFormat;

    fn make_color_frames(w: usize, h: usize, count: usize) -> Vec<Vec<u8>> {
        let mut frames = Vec::with_capacity(count);
        for f in 0..count {
            let mut rgba = vec![0u8; w * h * 4];
            for y in 0..h {
                for x in 0..w {
                    let i = (y * w + x) * 4;
                    rgba[i] = ((x * 3 + f * 20) % 256) as u8;
                    rgba[i + 1] = ((y * 4) % 256) as u8;
                    rgba[i + 2] = (((x + y) * 2) % 256) as u8;
                    rgba[i + 3] = 255;
                }
            }
            frames.push(rgba);
        }
        frames
    }

    fn make_pcm_audio(frames_n: usize, channels: u16, sr: u32) -> DecodedAudio {
        let mut samples = Vec::with_capacity(frames_n * channels as usize);
        for i in 0..frames_n {
            let t = i as f64 / sr as f64;
            let l = ((t * 520.0 * std::f64::consts::TAU).sin() * 15000.0) as i16;
            samples.push(l);
            if channels == 2 {
                let r = ((t * 780.0 * std::f64::consts::TAU).sin() * 13000.0) as i16;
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

    #[test]
    fn avi_mjpeg_pcm_encode_decode_roundtrip() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_color_frames(w as usize, h as usize, 5);
        let audio = make_pcm_audio(7350, 2, 22050);
        let opts = VideoConvertOptions {
            output_format: VideoOutputFormat::AviMjpeg,
            rate_control: VideoRateControl::Quality { quality: 85 },
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: false,
            vqa_audio_compressed: true,
        };
        let cancel = AtomicBool::new(false);

        let avi_bytes = encode_avi_mjpeg(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode avi");

        assert!(avi_bytes.starts_with(b"RIFF"));
        assert_eq!(&avi_bytes[8..12], b"AVI ");

        let info = inspect_avi(&avi_bytes).expect("inspect avi");
        assert_eq!(info.format, "AVI");
        assert_eq!(info.codec, "MJPEG");
        assert_eq!(info.width, w);
        assert_eq!(info.height, h);
        assert_eq!(info.frame_count, 5);
        assert_eq!(info.audio_tracks.len(), 1);
        assert_eq!(info.audio_tracks[0].channels, 2);

        let mut dec = AviDecoder::open(avi_bytes).expect("open avi");
        for i in 0..5 {
            let rgba = dec.decode_frame_rgba(i).expect("decode avi frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
        }

        let dec_aud = dec
            .extract_audio_pcm()
            .expect("extract avi pcm")
            .expect("has audio");
        assert_eq!(dec_aud.sample_rate, 22050);
        assert_eq!(dec_aud.channels, 2);
        assert_eq!(dec_aud.samples_i16, audio.samples_i16);
    }

    #[test]
    fn avi_target_size_controller_respects_budget() {
        let w = 96u32;
        let h = 64u32;
        let frames = make_color_frames(w as usize, h as usize, 10);
        let max_bytes = 22_000u64;
        let opts = VideoConvertOptions {
            output_format: VideoOutputFormat::AviMjpeg,
            rate_control: VideoRateControl::TargetSize { max_bytes },
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: true,
            vqa_audio_compressed: true,
        };
        let cancel = AtomicBool::new(false);

        let avi_bytes = encode_avi_mjpeg(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            None,
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode target-size avi");

        assert!(
            avi_bytes.len() as u64 <= max_bytes,
            "TargetSize AVI {} bytes exceeded max_bytes {}",
            avi_bytes.len(),
            max_bytes
        );

        let mut dec = AviDecoder::open(avi_bytes).expect("open target-size avi");
        let last = dec.decode_frame_rgba(9).expect("decode last frame");
        assert_eq!(last.len(), (w * h * 4) as usize);
    }

    #[test]
    fn avi_fileslice_nonzero_offset_streaming_roundtrip() {
        let w = 64u32;
        let h = 48u32;
        let frames = make_color_frames(w as usize, h as usize, 4);
        let audio = make_pcm_audio(5880, 2, 22050);
        let opts = VideoConvertOptions {
            output_format: VideoOutputFormat::AviMjpeg,
            rate_control: VideoRateControl::Quality { quality: 82 },
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: false,
            vqa_audio_compressed: true,
        };
        let cancel = AtomicBool::new(false);
        let avi_bytes = encode_avi_mjpeg(
            w,
            h,
            15.0,
            frames.len(),
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode avi");

        let prefix_pad = 409usize;
        let mut container = vec![0x42u8; prefix_pad];
        container.extend_from_slice(&avi_bytes);
        container.extend_from_slice(&[0x24u8; 88]);

        let tmp_path = std::env::temp_dir().join(format!(
            "ame_avi_slice_test_{}_{}.bin",
            std::process::id(),
            avi_bytes.len()
        ));
        std::fs::write(&tmp_path, &container).expect("write temp avi container");

        let source = VideoByteSource::FileSlice {
            path: tmp_path.clone(),
            base_offset: prefix_pad as u64,
            len: avi_bytes.len() as u64,
        };
        let mut dec = AviDecoder::open_source(source).expect("open FileSlice AviDecoder");
        assert_eq!(dec.info().frame_count, 4);
        for i in 0..4 {
            let rgba = dec.decode_frame_rgba(i).expect("decode streamed avi frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
        }
        let dec_aud = dec
            .extract_audio_pcm()
            .expect("extract streamed avi audio")
            .expect("has audio");
        assert_eq!(dec_aud.samples_i16, audio.samples_i16);

        // Verify zero persistent OS file lock on Windows
        std::fs::remove_file(&tmp_path).expect("delete temp avi container without lock");
    }

    #[test]
    fn avi_mjpeg_multi_frame_parallel_batch_roundtrip() {
        let w = 96u32;
        let h = 64u32;
        let count = 40usize;
        let mut frames = Vec::with_capacity(count);
        for f in 0..count {
            let r_val = ((f * 6 + 10) % 240) as u8;
            let b_val = (240usize.saturating_sub(f * 5)) as u8;
            let mut rgba = vec![255u8; (w * h * 4) as usize];
            for y in 0..h {
                for x in 0..w {
                    let i = ((y * w + x) * 4) as usize;
                    rgba[i] = r_val;
                    rgba[i + 1] = ((x + y) % 180) as u8;
                    rgba[i + 2] = b_val;
                }
            }
            frames.push(rgba);
        }

        let audio = make_pcm_audio(58_800, 2, 22_050);
        let opts_q = VideoConvertOptions {
            output_format: VideoOutputFormat::AviMjpeg,
            rate_control: VideoRateControl::Quality { quality: 84 },
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: false,
            vqa_audio_compressed: true,
        };
        let cancel = AtomicBool::new(false);
        let mut max_prog = 0u32;
        let avi_bytes = encode_avi_mjpeg(
            w,
            h,
            15.0,
            count,
            &mut |idx| Ok(frames[idx].clone()),
            Some(&audio),
            &opts_q,
            &cancel,
            &mut |cur, total, _| {
                assert_eq!(total, count as u32);
                assert!(cur >= max_prog, "progress regressed: {cur} < {max_prog}");
                max_prog = cur;
            },
        )
        .expect("encode 40-frame parallel AVI");
        assert_eq!(max_prog, count as u32);

        let info = inspect_avi(&avi_bytes).expect("inspect 40-frame AVI");
        assert_eq!(info.frame_count, count as u32);
        assert_eq!(info.width, w);
        assert_eq!(info.height, h);

        let mut dec = AviDecoder::open(avi_bytes).expect("open 40-frame AVI");
        for f in 0..count {
            let rgba = dec.decode_frame_rgba(f).expect("decode parallel AVI frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
            let exp_r = ((f * 6 + 10) % 240) as i32;
            let exp_b = (240usize.saturating_sub(f * 5)) as i32;
            let mid = ((h / 2) * w + (w / 2)) as usize * 4;
            assert!(
                (rgba[mid] as i32 - exp_r).abs() <= 16 && (rgba[mid + 2] as i32 - exp_b).abs() <= 16,
                "frame {f} order/color mismatch: got ({},{}) expected ({exp_r},{exp_b})",
                rgba[mid],
                rgba[mid + 2]
            );
        }
        let dec_aud = dec
            .extract_audio_pcm()
            .expect("extract audio")
            .expect("has audio");
        assert_eq!(dec_aud.samples_i16, audio.samples_i16);

        // TargetSize across multi-frame parallel batches
        let max_bytes = 75_000u64;
        let opts_ts = VideoConvertOptions {
            output_format: VideoOutputFormat::AviMjpeg,
            rate_control: VideoRateControl::TargetSize { max_bytes },
            strip_audio: true,
            ..opts_q
        };
        let avi_ts = encode_avi_mjpeg(
            w,
            h,
            15.0,
            count,
            &mut |idx| Ok(frames[idx].clone()),
            None,
            &opts_ts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode 40-frame TargetSize AVI");
        assert!(
            avi_ts.len() as u64 <= max_bytes,
            "multi-frame TargetSize AVI {} > {}",
            avi_ts.len(),
            max_bytes
        );
        let mut dec_ts = AviDecoder::open(avi_ts).expect("open TargetSize AVI");
        assert_eq!(dec_ts.info().frame_count, count as u32);
        for &probe in &[0usize, 19, 39] {
            let rgba = dec_ts.decode_frame_rgba(probe).expect("decode TargetSize frame");
            assert_eq!(rgba.len(), (w * h * 4) as usize);
        }
    }

    #[test]
    fn rgba_to_rgb24_scratch_handles_all_tail_lengths_and_reuse() {
        let mut scratch = Vec::new();
        for pixels in [1usize, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 65, 7, 33] {
            let mut rgba = Vec::with_capacity(pixels * 4);
            let mut expected = Vec::with_capacity(pixels * 3);
            for p in 0..pixels {
                let r = ((p * 17 + 3) & 255) as u8;
                let g = ((p * 31 + 9) & 255) as u8;
                let b = ((p * 47 + 21) & 255) as u8;
                let a = ((p * 13 + 200) & 255) as u8;
                rgba.extend_from_slice(&[r, g, b, a]);
                expected.extend_from_slice(&[r, g, b]);
            }
            rgba_to_rgb24_into(&rgba, pixels as u32, 1, &mut scratch)
                .expect("convert rgba to rgb24");
            assert_eq!(scratch, expected, "RGBA->RGB24 mismatch at pixels={pixels}");
        }
    }
}
