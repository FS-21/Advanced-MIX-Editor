//! Pure-Rust sequential video container demuxer for Matroska / WebM (`.mkv`, `.webm`) and
//! ISO BMFF (`.mp4`, `.m4v`, `.mov`), designed to stream compressed video packets directly from
//! a [`VideoByteSource`] (disk file or nested `.mix` slice) into the browser WebCodecs
//! `VideoDecoder` with zero seeks, zero full-file RAM loads, and zero external crates.

use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use serde::Serialize;

use crate::error::{AmeError, AmeResult};
use crate::media::video::VideoByteSource;

/// Magic header for raw binary `AMDP` packet batches transferred over Tauri IPC.
pub const DEMUX_BATCH_MAGIC: &[u8; 4] = b"AMDP";
/// Sequential read-ahead buffer size for EBML/MP4 streaming (512 KiB).
const EBML_BUF_CAP: usize = 512 * 1024;
/// Maximum single compressed video packet we will read into memory (32 MiB sanity cap).
const MAX_PACKET_BYTES: usize = 32 * 1024 * 1024;
/// Maximum Matroska `CodecPrivate` or MP4 `stsd` config box size (1 MiB).
const MAX_CONFIG_BYTES: usize = 1024 * 1024;
/// Maximum `moov` metadata size we will scan for MP4 sample tables (64 MiB).
const MAX_MP4_MOOV_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DemuxTrackInfo {
    pub container: String,
    pub codec: String,
    pub codec_fallbacks: Vec<String>,
    pub description: Option<Vec<u8>>,
    pub coded_width: u32,
    pub coded_height: u32,
    pub duration_ms: Option<u64>,
    pub default_frame_duration_us: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct DemuxPacket {
    pub is_keyframe: bool,
    pub pts_us: i64,
    pub duration_us: u32,
    pub data: Vec<u8>,
}

/// Serializes a batch of [`DemuxPacket`]s into a zero-copy `AMDP` binary IPC buffer.
pub fn pack_demux_batch(packets: &[DemuxPacket], eof: bool) -> Vec<u8> {
    let payload_total: usize = packets.iter().map(|p| 17 + p.data.len()).sum();
    let mut out = Vec::with_capacity(12 + payload_total);
    out.extend_from_slice(DEMUX_BATCH_MAGIC);
    out.extend_from_slice(&(packets.len() as u32).to_le_bytes());
    let batch_flags: u32 = if eof { 1 } else { 0 };
    out.extend_from_slice(&batch_flags.to_le_bytes());
    for pkt in packets {
        out.push(if pkt.is_keyframe { 1 } else { 0 });
        out.extend_from_slice(&pkt.pts_us.to_le_bytes());
        out.extend_from_slice(&pkt.duration_us.to_le_bytes());
        out.extend_from_slice(&(pkt.data.len() as u32).to_le_bytes());
        out.extend_from_slice(&pkt.data);
    }
    out
}

/// Unified streaming demuxer over a [`VideoByteSource`].
pub enum VideoDemuxer {
    Mkv(MkvDemuxer),
    Mp4(Mp4Demuxer),
}

impl VideoDemuxer {
    /// Opens either a Matroska/WebM or ISO BMFF MP4/MOV container from `source`.
    pub fn open(source: VideoByteSource) -> AmeResult<Self> {
        let len = source.len();
        if len < 12 {
            return Err(AmeError::UnsupportedFormat(
                "Video container too small for sequential demuxing.".to_string(),
            ));
        }
        let head = source.read_range(0, 32.min(len as usize))?;
        if head.len() >= 4 && head[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
            return Ok(Self::Mkv(MkvDemuxer::open(source)?));
        }
        if head.len() >= 8
            && matches!(
                &head[4..8],
                b"ftyp" | b"moov" | b"mdat" | b"free" | b"skip" | b"wide"
            )
        {
            return Ok(Self::Mp4(Mp4Demuxer::open(source)?));
        }
        Err(AmeError::UnsupportedFormat(
            "Container is neither Matroska/WebM nor ISO BMFF MP4/MOV.".to_string(),
        ))
    }

    pub fn info(&self) -> &DemuxTrackInfo {
        match self {
            Self::Mkv(d) => &d.info,
            Self::Mp4(d) => &d.info,
        }
    }

    /// Reads up to `max_packets` compressed video packets (bounded by `max_bytes`), returning
    /// `(packets, eof)`.
    pub fn read_batch(
        &mut self,
        max_packets: usize,
        max_bytes: usize,
    ) -> AmeResult<(Vec<DemuxPacket>, bool)> {
        match self {
            Self::Mkv(d) => d.read_batch(max_packets, max_bytes),
            Self::Mp4(d) => d.read_batch(max_packets, max_bytes),
        }
    }
}

// ============================================================================
// Codec Config -> WebCodecs Codec String Helpers (AVC, HEVC, VP8, VP9, AV1)
// ============================================================================

fn build_avc_codec_strings(avcc: &[u8]) -> (String, Vec<String>) {
    if avcc.len() >= 4 && avcc[0] == 1 {
        let primary = format!("avc1.{:02X}{:02X}{:02X}", avcc[1], avcc[2], avcc[3]);
        let alt = format!("avc3.{:02X}{:02X}{:02X}", avcc[1], avcc[2], avcc[3]);
        return (primary, vec![alt]);
    }
    ("avc1.640028".to_string(), vec!["avc1.4D4028".to_string()])
}

/// Builds ISO/IEC 14496-15 Annex E.3 compliant WebCodecs HEVC codec strings (`hvc1...` & `hev1...`)
/// from an `hvcC` (`HEVCDecoderConfigurationRecord`) byte slice.
fn build_hevc_codec_strings(hvcc: &[u8], prefer_hev1: bool) -> (String, Vec<String>) {
    let suffix = if hvcc.len() >= 13 {
        let p_byte = hvcc[1];
        let profile_space = match (p_byte >> 6) & 0x03 {
            1 => "A",
            2 => "B",
            3 => "C",
            _ => "",
        };
        let tier = if (p_byte & 0x20) != 0 { 'H' } else { 'L' };
        let profile_idc = p_byte & 0x1F;

        let compat_be = u32::from_be_bytes([hvcc[2], hvcc[3], hvcc[4], hvcc[5]]);
        let compat_rev = compat_be.reverse_bits();

        let level_idc = hvcc[12];
        let mut last_nz = 0usize;
        for i in 0..6 {
            if hvcc[6 + i] != 0 {
                last_nz = i + 1;
            }
        }
        let mut s = format!("{}{}.{:X}.{}{}", profile_space, profile_idc, compat_rev, tier, level_idc);
        if last_nz == 0 {
            s.push_str(".0");
        } else {
            for i in 0..last_nz {
                s.push_str(&format!(".{:02X}", hvcc[6 + i]));
            }
        }
        s
    } else {
        "1.6.L120.90".to_string()
    };

    let hvc1 = format!("hvc1.{suffix}");
    let hev1 = format!("hev1.{suffix}");
    if prefer_hev1 {
        (hev1, vec![hvc1])
    } else {
        (hvc1, vec![hev1])
    }
}

fn build_vp9_codec_strings_from_mkv(private: Option<&[u8]>) -> (String, Vec<String>) {
    let mut profile = 0u8;
    let mut level = 41u8;
    let mut bit_depth = 8u8;
    if let Some(buf) = private {
        // Matroska VP9 CodecPrivate: sequence of [feature_id: u8, len: u8, val...]
        let mut pos = 0usize;
        while pos + 2 <= buf.len() {
            let fid = buf[pos];
            let flen = buf[pos + 1] as usize;
            pos += 2;
            if pos + flen > buf.len() {
                break;
            }
            if flen == 1 {
                match fid {
                    1 => profile = buf[pos],
                    2 => level = buf[pos],
                    3 => bit_depth = buf[pos],
                    _ => {}
                }
            }
            pos += flen;
        }
    }
    let primary = format!("vp09.{:02}.{:02}.{:02}", profile, level, bit_depth);
    let mut fallbacks = Vec::new();
    if primary != "vp09.00.41.08" {
        fallbacks.push("vp09.00.41.08".to_string());
    }
    if primary != "vp09.02.41.10" {
        fallbacks.push("vp09.02.41.10".to_string());
    }
    (primary, fallbacks)
}

fn build_vp9_codec_strings_from_vpcc(vpcc: &[u8]) -> (String, Vec<String>) {
    // FullBox: 4 bytes version/flags, then profile(u8), level(u8), bitDepth(4b)+chroma(3b)+fullRange(1b)
    if vpcc.len() >= 7 {
        let profile = vpcc[4];
        let level = vpcc[5];
        let bit_depth = (vpcc[6] >> 4) & 0x0F;
        let bd = if bit_depth == 10 || bit_depth == 12 {
            bit_depth
        } else {
            8
        };
        let primary = format!("vp09.{:02}.{:02}.{:02}", profile, level, bd);
        return (primary, vec!["vp09.00.41.08".to_string()]);
    }
    ("vp09.00.41.08".to_string(), vec!["vp09.02.41.10".to_string()])
}

fn build_av1_codec_strings(av1c: Option<&[u8]>) -> (String, Vec<String>) {
    if let Some(buf) = av1c {
        if buf.len() >= 4 && (buf[0] & 0x80) != 0 {
            let seq_profile = (buf[1] >> 5) & 0x07;
            let seq_level_idx = buf[1] & 0x1F;
            let seq_tier = if (buf[2] & 0x80) != 0 { 'H' } else { 'M' };
            let high_bitdepth = (buf[2] & 0x40) != 0;
            let twelve_bit = (buf[2] & 0x20) != 0;
            let bit_depth = if high_bitdepth {
                if twelve_bit && seq_profile == 2 {
                    12
                } else {
                    10
                }
            } else {
                8
            };
            let primary = format!(
                "av01.{}.{:02}{}.{:02}",
                seq_profile, seq_level_idx, seq_tier, bit_depth
            );
            return (primary, vec!["av01.0.08M.08".to_string()]);
        }
    }
    ("av01.0.08M.08".to_string(), vec!["av01.0.08M.10".to_string()])
}

// ============================================================================
// Buffered Sequential Reader Over VideoByteSource
// ============================================================================

struct BufferedSource {
    source: VideoByteSource,
    open_file: Option<(File, u64)>,
    total_len: u64,
    pos: u64,
    buf_start: u64,
    buf: Vec<u8>,
}

impl BufferedSource {
    fn new(source: VideoByteSource) -> Self {
        let (open_file, total_len) = match &source {
            VideoByteSource::Memory(bytes) => (None, bytes.len() as u64),
            VideoByteSource::FileSlice {
                path,
                base_offset,
                len,
            } => match File::open(path) {
                Ok(file) => {
                    let file_len = file.metadata().map(|m| m.len()).unwrap_or(*len);
                    let clamped_base = (*base_offset).min(file_len);
                    let clamped_len = (*len).min(file_len.saturating_sub(clamped_base));
                    (Some((file, clamped_base)), clamped_len)
                }
                Err(_) => (None, *len),
            },
        };
        Self {
            source,
            open_file,
            total_len,
            pos: 0,
            buf_start: 0,
            buf: Vec::new(),
        }
    }

    fn read_source_range(&mut self, offset: u64, len: usize) -> AmeResult<Vec<u8>> {
        if offset >= self.total_len || len == 0 {
            return Ok(Vec::new());
        }
        let avail = (self.total_len - offset).min(len as u64) as usize;
        if let Some((ref mut file, base_offset)) = self.open_file {
            let abs = base_offset.checked_add(offset).ok_or_else(|| {
                AmeError::DecodeError("FileSlice absolute offset overflow".to_string())
            })?;
            let mut out = vec![0u8; avail];
            file.seek(SeekFrom::Start(abs))?;
            file.read_exact(&mut out)?;
            return Ok(out);
        }
        self.source.read_range(offset, avail)
    }

    #[inline]
    fn pos(&self) -> u64 {
        self.pos
    }

    #[inline]
    fn len(&self) -> u64 {
        self.total_len
    }

    fn seek_to(&mut self, target: u64) {
        self.pos = target.min(self.total_len);
    }

    fn ensure_buffered(&mut self, need: usize) -> AmeResult<usize> {
        if self.pos >= self.total_len {
            return Ok(0);
        }
        let buf_end = self.buf_start.saturating_add(self.buf.len() as u64);
        if self.pos >= self.buf_start && self.pos < buf_end {
            let avail = (buf_end - self.pos) as usize;
            if avail >= need {
                return Ok(avail);
            }
        }
        let remaining = (self.total_len - self.pos) as usize;
        let to_read = remaining.min(need.max(EBML_BUF_CAP));
        self.buf = self.read_source_range(self.pos, to_read)?;
        self.buf_start = self.pos;
        Ok(self.buf.len())
    }

    fn peek_u8(&mut self) -> AmeResult<Option<u8>> {
        if self.ensure_buffered(1)? == 0 {
            return Ok(None);
        }
        let idx = (self.pos - self.buf_start) as usize;
        Ok(Some(self.buf[idx]))
    }

    fn read_u8(&mut self) -> AmeResult<Option<u8>> {
        let b = self.peek_u8()?;
        if b.is_some() {
            self.pos += 1;
        }
        Ok(b)
    }

    fn read_exact_vec(&mut self, len: usize) -> AmeResult<Vec<u8>> {
        if len == 0 {
            return Ok(Vec::new());
        }
        if self.pos.saturating_add(len as u64) > self.total_len {
            return Err(AmeError::DecodeError(
                "Unexpected EOF reading demuxed video container.".to_string(),
            ));
        }
        // Serve directly from buffer when already buffered; otherwise read directly from source
        let buf_end = self.buf_start.saturating_add(self.buf.len() as u64);
        if self.pos >= self.buf_start && self.pos.saturating_add(len as u64) <= buf_end {
            let start = (self.pos - self.buf_start) as usize;
            let out = self.buf[start..start + len].to_vec();
            self.pos += len as u64;
            return Ok(out);
        }
        if len <= EBML_BUF_CAP / 2 {
            let avail = self.ensure_buffered(len)?;
            if avail < len {
                return Err(AmeError::DecodeError(
                    "Truncated read from demuxed video container.".to_string(),
                ));
            }
            let start = (self.pos - self.buf_start) as usize;
            let out = self.buf[start..start + len].to_vec();
            self.pos += len as u64;
            return Ok(out);
        }
        let out = self.read_source_range(self.pos, len)?;
        if out.len() < len {
            return Err(AmeError::DecodeError(
                "Truncated direct read from demuxed video container.".to_string(),
            ));
        }
        self.pos += len as u64;
        Ok(out)
    }
}

// ============================================================================
// Matroska / WebM (EBML) Streaming Demuxer
// ============================================================================

const EBML_ID_HEADER: u32 = 0x1A45_DFA3;
const EBML_ID_SEGMENT: u32 = 0x1853_8067;
const EBML_ID_SEEK_HEAD: u32 = 0x114D_9B74;
const EBML_ID_SEEK: u32 = 0x4DBB;
const EBML_ID_SEEK_ID: u32 = 0x53AB;
const EBML_ID_SEEK_POS: u32 = 0x53AC;
const EBML_ID_INFO: u32 = 0x1549_A966;
const EBML_ID_TIMECODE_SCALE: u32 = 0x2AD7_B1;
const EBML_ID_DURATION: u32 = 0x4489;
const EBML_ID_TRACKS: u32 = 0x1654_AE6B;
const EBML_ID_TRACK_ENTRY: u32 = 0xAE;
const EBML_ID_TRACK_NUMBER: u32 = 0xD7;
const EBML_ID_TRACK_TYPE: u32 = 0x83;
const EBML_ID_FLAG_DEFAULT: u32 = 0x88;
const EBML_ID_DEFAULT_DURATION: u32 = 0x23E3_83;
const EBML_ID_CODEC_ID: u32 = 0x86;
const EBML_ID_CODEC_PRIVATE: u32 = 0x63A2;
const EBML_ID_VIDEO: u32 = 0xE0;
const EBML_ID_PIXEL_WIDTH: u32 = 0xB0;
const EBML_ID_PIXEL_HEIGHT: u32 = 0xBA;
const EBML_ID_CONTENT_ENCODINGS: u32 = 0x6D80;
const EBML_ID_CONTENT_ENCODING: u32 = 0x6240;
const EBML_ID_CONTENT_ENC_SCOPE: u32 = 0x5032;
const EBML_ID_CONTENT_ENC_TYPE: u32 = 0x5033;
const EBML_ID_CONTENT_COMPRESSION: u32 = 0x5034;
const EBML_ID_CONTENT_COMP_ALGO: u32 = 0x4254;
const EBML_ID_CONTENT_COMP_SETTINGS: u32 = 0x4255;
const EBML_ID_CLUSTER: u32 = 0x1F43_B675;
const EBML_ID_CLUSTER_TIMECODE: u32 = 0xE7;
const EBML_ID_SIMPLE_BLOCK: u32 = 0xA3;
const EBML_ID_BLOCK_GROUP: u32 = 0xA0;
const EBML_ID_BLOCK: u32 = 0xA1;
const EBML_ID_BLOCK_DURATION: u32 = 0x9B;
const EBML_ID_REF_BLOCK: u32 = 0xFB;
const EBML_ID_CUES: u32 = 0x1C53_BB6B;
const EBML_ID_TAGS: u32 = 0x1254_C367;
const EBML_ID_ATTACHMENTS: u32 = 0x1941_A469;
const EBML_ID_CHAPTERS: u32 = 0x1043_A770;

fn is_segment_level_id(id: u32) -> bool {
    matches!(
        id,
        EBML_ID_SEGMENT
            | EBML_ID_SEEK_HEAD
            | EBML_ID_INFO
            | EBML_ID_TRACKS
            | EBML_ID_CLUSTER
            | EBML_ID_CUES
            | EBML_ID_TAGS
            | EBML_ID_ATTACHMENTS
            | EBML_ID_CHAPTERS
    )
}

fn read_ebml_id(src: &mut BufferedSource, end: u64) -> AmeResult<Option<(u32, u64)>> {
    if src.pos() >= end {
        return Ok(None);
    }
    let start = src.pos();
    let Some(first) = src.read_u8()? else {
        return Ok(None);
    };
    if first == 0 {
        return Err(AmeError::DecodeError(
            "Invalid zero leading byte in EBML element ID.".to_string(),
        ));
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 4 || start.saturating_add(len as u64) > end {
        return Err(AmeError::DecodeError(
            "Invalid or truncated EBML element ID.".to_string(),
        ));
    }
    let mut val = first as u32;
    for _ in 1..len {
        let b = src
            .read_u8()?
            .ok_or_else(|| AmeError::DecodeError("Truncated EBML ID.".to_string()))?;
        val = (val << 8) | (b as u32);
    }
    Ok(Some((val, start)))
}

/// Reads an EBML data size VINT. Returns `Ok(None)` when the VINT encodes "unknown size" (all 1s).
fn read_ebml_size(src: &mut BufferedSource, end: u64) -> AmeResult<Option<u64>> {
    if src.pos() >= end {
        return Err(AmeError::DecodeError("Truncated EBML size.".to_string()));
    }
    let first = src
        .read_u8()?
        .ok_or_else(|| AmeError::DecodeError("Truncated EBML size.".to_string()))?;
    if first == 0 {
        return Err(AmeError::DecodeError("Invalid 0x00 EBML size.".to_string()));
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || src.pos().saturating_add((len - 1) as u64) > end {
        return Err(AmeError::DecodeError("Truncated EBML size.".to_string()));
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut val = (first & mask) as u64;
    let mut all_ones = (first & mask) == mask;
    for _ in 1..len {
        let b = src
            .read_u8()?
            .ok_or_else(|| AmeError::DecodeError("Truncated EBML size.".to_string()))?;
        if b != 0xFF {
            all_ones = false;
        }
        val = (val << 8) | (b as u64);
    }
    if all_ones {
        Ok(None)
    } else {
        Ok(Some(val))
    }
}

fn read_ebml_uint(src: &mut BufferedSource, len: usize) -> AmeResult<u64> {
    if len > 8 {
        return Err(AmeError::DecodeError("EBML uint exceeds 8 bytes.".to_string()));
    }
    let bytes = src.read_exact_vec(len)?;
    let mut v = 0u64;
    for b in bytes {
        v = (v << 8) | (b as u64);
    }
    Ok(v)
}

fn read_ebml_float(src: &mut BufferedSource, len: usize) -> AmeResult<f64> {
    let bytes = src.read_exact_vec(len)?;
    match len {
        0 => Ok(0.0),
        4 => Ok(f32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as f64),
        8 => Ok(f64::from_be_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ])),
        _ => Err(AmeError::DecodeError(format!(
            "Unsupported EBML float length: {len}"
        ))),
    }
}

fn parse_vint_slice(data: &[u8], pos: &mut usize) -> Option<u64> {
    if *pos >= data.len() {
        return None;
    }
    let first = data[*pos];
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || *pos + len > data.len() {
        return None;
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut val = (first & mask) as u64;
    for i in 1..len {
        val = (val << 8) | (data[*pos + i] as u64);
    }
    *pos += len;
    Some(val)
}

fn parse_signed_vint_slice(data: &[u8], pos: &mut usize) -> Option<i64> {
    if *pos >= data.len() {
        return None;
    }
    let first = data[*pos];
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || *pos + len > data.len() {
        return None;
    }
    let uval = parse_vint_slice(data, pos)?;
    let bits = 7 * len;
    let bias = (1u64 << (bits - 1)) - 1;
    Some(uval as i64 - bias as i64)
}

#[derive(Default, Clone)]
struct ParsedMkvTrack {
    track_number: u64,
    track_type: u64,
    flag_default: bool,
    default_duration_ns: u64,
    codec_id: String,
    codec_private: Option<Vec<u8>>,
    pixel_width: u32,
    pixel_height: u32,
    strip_header: Option<Vec<u8>>,
    unsupported_encoding: bool,
}

pub struct MkvDemuxer {
    src: BufferedSource,
    segment_end: u64,
    timecode_scale_ns: u64,
    video_track_num: u64,
    default_frame_duration_us: u32,
    strip_header: Option<Vec<u8>>,
    in_cluster: bool,
    cluster_end: u64,
    cluster_unknown_size: bool,
    cluster_timecode: u64,
    eof: bool,
    info: DemuxTrackInfo,
}

impl MkvDemuxer {
    fn open(source: VideoByteSource) -> AmeResult<Self> {
        let mut src = BufferedSource::new(source);
        let file_len = src.len();

        // Validate EBML header
        let (ebml_id, _) = read_ebml_id(&mut src, file_len)?
            .ok_or_else(|| AmeError::DecodeError("Empty EBML stream.".to_string()))?;
        if ebml_id != EBML_ID_HEADER {
            return Err(AmeError::UnsupportedFormat(
                "Missing EBML header.".to_string(),
            ));
        }
        let ebml_size = read_ebml_size(&mut src, file_len)?
            .ok_or_else(|| AmeError::DecodeError("EBML header has unknown size.".to_string()))?;
        let mut is_webm = false;
        let ebml_end = src.pos().saturating_add(ebml_size).min(file_len);
        if ebml_size <= 4096 {
            let hdr_bytes = src.read_exact_vec(ebml_size as usize)?;
            if hdr_bytes.windows(4).any(|w| w == b"webm") {
                is_webm = true;
            }
        }
        src.seek_to(ebml_end);

        // Locate Segment
        let mut segment_data_start = None;
        let mut segment_end = file_len;
        while let Some((id, _)) = read_ebml_id(&mut src, file_len)? {
            let sz = read_ebml_size(&mut src, file_len)?;
            let data_start = src.pos();
            if id == EBML_ID_SEGMENT {
                segment_data_start = Some(data_start);
                segment_end = sz
                    .map(|s| data_start.saturating_add(s).min(file_len))
                    .unwrap_or(file_len);
                break;
            }
            match sz {
                Some(s) => src.seek_to(data_start.saturating_add(s).min(file_len)),
                None => break,
            }
        }

        let seg_start = segment_data_start
            .ok_or_else(|| AmeError::DecodeError("Matroska Segment element not found.".to_string()))?;
        src.seek_to(seg_start);

        let mut timecode_scale_ns: u64 = 1_000_000;
        let mut duration_ticks: Option<f64> = None;
        let mut tracks: Vec<ParsedMkvTrack> = Vec::new();
        let mut seek_info_pos: Option<u64> = None;
        let mut seek_tracks_pos: Option<u64> = None;
        let mut first_cluster_pos: Option<u64> = None;

        while src.pos() < segment_end {
            let Some((id, elem_start)) = read_ebml_id(&mut src, segment_end)? else {
                break;
            };
            let sz = read_ebml_size(&mut src, segment_end)?;
            let body_start = src.pos();
            let body_end = sz
                .map(|s| body_start.saturating_add(s).min(segment_end))
                .unwrap_or(segment_end);

            match id {
                EBML_ID_SEEK_HEAD => {
                    Self::parse_seek_head(
                        &mut src,
                        body_end,
                        seg_start,
                        &mut seek_info_pos,
                        &mut seek_tracks_pos,
                    )?;
                    src.seek_to(body_end);
                }
                EBML_ID_INFO => {
                    Self::parse_info(&mut src, body_end, &mut timecode_scale_ns, &mut duration_ticks)?;
                    src.seek_to(body_end);
                }
                EBML_ID_TRACKS => {
                    Self::parse_tracks(&mut src, body_end, &mut tracks)?;
                    src.seek_to(body_end);
                }
                EBML_ID_CLUSTER => {
                    first_cluster_pos = Some(elem_start);
                    break;
                }
                _ => {
                    if sz.is_none() {
                        break;
                    }
                    src.seek_to(body_end);
                }
            }
        }

        // Handle rare MKVs whose Info/Tracks are placed after Clusters and indexed via SeekHead
        if duration_ticks.is_none() {
            if let Some(abs_pos) = seek_info_pos {
                if abs_pos < segment_end {
                    src.seek_to(abs_pos);
                    if let Ok(Some((EBML_ID_INFO, _))) = read_ebml_id(&mut src, segment_end) {
                        if let Ok(Some(s)) = read_ebml_size(&mut src, segment_end) {
                            let end = src.pos().saturating_add(s).min(segment_end);
                            let _ = Self::parse_info(
                                &mut src,
                                end,
                                &mut timecode_scale_ns,
                                &mut duration_ticks,
                            );
                        }
                    }
                }
            }
        }
        if tracks.is_empty() {
            if let Some(abs_pos) = seek_tracks_pos {
                if abs_pos < segment_end {
                    src.seek_to(abs_pos);
                    if let Ok(Some((EBML_ID_TRACKS, _))) = read_ebml_id(&mut src, segment_end) {
                        if let Ok(Some(s)) = read_ebml_size(&mut src, segment_end) {
                            let end = src.pos().saturating_add(s).min(segment_end);
                            let _ = Self::parse_tracks(&mut src, end, &mut tracks);
                        }
                    }
                }
            }
        }

        let video_track = tracks
            .iter()
            .filter(|t| t.track_type == 1 && t.track_number > 0)
            .max_by_key(|t| (t.flag_default as u8, t.pixel_width > 0 && t.pixel_height > 0))
            .cloned()
            .ok_or_else(|| {
                AmeError::UnsupportedFormat("No supported video track found in Matroska.".to_string())
            })?;

        if video_track.unsupported_encoding {
            return Err(AmeError::UnsupportedFormat(
                "Matroska video track uses unsupported content compression/encryption.".to_string(),
            ));
        }

        let (codec, codec_fallbacks, description) = match video_track.codec_id.as_str() {
            "V_MPEG4/ISO/AVC" => {
                let desc = video_track.codec_private.clone().ok_or_else(|| {
                    AmeError::UnsupportedFormat("AVC track missing avcC CodecPrivate.".to_string())
                })?;
                let (c, fb) = build_avc_codec_strings(&desc);
                (c, fb, Some(desc))
            }
            "V_MPEGH/ISO/HEVC" => {
                let desc = video_track.codec_private.clone().ok_or_else(|| {
                    AmeError::UnsupportedFormat("HEVC track missing hvcC CodecPrivate.".to_string())
                })?;
                let (c, fb) = build_hevc_codec_strings(&desc, false);
                (c, fb, Some(desc))
            }
            "V_VP9" => {
                let (c, fb) = build_vp9_codec_strings_from_mkv(video_track.codec_private.as_deref());
                (c, fb, None)
            }
            "V_VP8" => ("vp8".to_string(), Vec::new(), None),
            "V_AV1" => {
                let (c, fb) = build_av1_codec_strings(video_track.codec_private.as_deref());
                (c, fb, None)
            }
            other => {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported Matroska video codec for WebCodecs: {other}"
                )));
            }
        };

        let duration_ms = duration_ticks.and_then(|d| {
            let ms = (d * (timecode_scale_ns as f64)) / 1_000_000.0;
            if ms.is_finite() && ms > 0.0 {
                Some(ms.round() as u64)
            } else {
                None
            }
        });
        let default_dur_us = if video_track.default_duration_ns > 0 {
            ((video_track.default_duration_ns / 1000).min(u32::MAX as u64)) as u32
        } else {
            0
        };

        let cluster_start = first_cluster_pos.unwrap_or(segment_end);
        src.seek_to(cluster_start);

        let info = DemuxTrackInfo {
            container: if is_webm { "WebM" } else { "MKV" }.to_string(),
            codec,
            codec_fallbacks,
            description,
            coded_width: video_track.pixel_width,
            coded_height: video_track.pixel_height,
            duration_ms,
            default_frame_duration_us: if default_dur_us > 0 {
                Some(default_dur_us)
            } else {
                None
            },
        };

        Ok(Self {
            src,
            segment_end,
            timecode_scale_ns: timecode_scale_ns.max(1),
            video_track_num: video_track.track_number,
            default_frame_duration_us: default_dur_us,
            strip_header: video_track.strip_header,
            in_cluster: false,
            cluster_end: segment_end,
            cluster_unknown_size: false,
            cluster_timecode: 0,
            eof: first_cluster_pos.is_none(),
            info,
        })
    }

    fn parse_seek_head(
        src: &mut BufferedSource,
        end: u64,
        seg_start: u64,
        seek_info_pos: &mut Option<u64>,
        seek_tracks_pos: &mut Option<u64>,
    ) -> AmeResult<()> {
        while src.pos() < end {
            let Some((id, _)) = read_ebml_id(src, end)? else {
                break;
            };
            let Some(sz) = read_ebml_size(src, end)? else {
                break;
            };
            let body_end = src.pos().saturating_add(sz).min(end);
            if id == EBML_ID_SEEK {
                let mut target_id = 0u32;
                let mut rel_pos: Option<u64> = None;
                while src.pos() < body_end {
                    let Some((sid, _)) = read_ebml_id(src, body_end)? else {
                        break;
                    };
                    let Some(ssz) = read_ebml_size(src, body_end)? else {
                        break;
                    };
                    let sb_end = src.pos().saturating_add(ssz).min(body_end);
                    if sid == EBML_ID_SEEK_ID && ssz <= 4 {
                        target_id = read_ebml_uint(src, ssz as usize)? as u32;
                    } else if sid == EBML_ID_SEEK_POS && ssz <= 8 {
                        rel_pos = Some(read_ebml_uint(src, ssz as usize)?);
                    }
                    src.seek_to(sb_end);
                }
                if let Some(rp) = rel_pos {
                    let abs = seg_start.saturating_add(rp);
                    if target_id == EBML_ID_INFO && seek_info_pos.is_none() {
                        *seek_info_pos = Some(abs);
                    } else if target_id == EBML_ID_TRACKS && seek_tracks_pos.is_none() {
                        *seek_tracks_pos = Some(abs);
                    }
                }
            }
            src.seek_to(body_end);
        }
        Ok(())
    }

    fn parse_info(
        src: &mut BufferedSource,
        end: u64,
        timecode_scale_ns: &mut u64,
        duration_ticks: &mut Option<f64>,
    ) -> AmeResult<()> {
        while src.pos() < end {
            let Some((id, _)) = read_ebml_id(src, end)? else {
                break;
            };
            let Some(sz) = read_ebml_size(src, end)? else {
                break;
            };
            let body_end = src.pos().saturating_add(sz).min(end);
            match id {
                EBML_ID_TIMECODE_SCALE if sz <= 8 => {
                    let v = read_ebml_uint(src, sz as usize)?;
                    if v > 0 {
                        *timecode_scale_ns = v;
                    }
                }
                EBML_ID_DURATION if sz == 4 || sz == 8 => {
                    *duration_ticks = Some(read_ebml_float(src, sz as usize)?);
                }
                _ => {}
            }
            src.seek_to(body_end);
        }
        Ok(())
    }

    fn parse_tracks(
        src: &mut BufferedSource,
        end: u64,
        out: &mut Vec<ParsedMkvTrack>,
    ) -> AmeResult<()> {
        while src.pos() < end {
            let Some((id, _)) = read_ebml_id(src, end)? else {
                break;
            };
            let Some(sz) = read_ebml_size(src, end)? else {
                break;
            };
            let body_end = src.pos().saturating_add(sz).min(end);
            if id == EBML_ID_TRACK_ENTRY {
                let mut tr = ParsedMkvTrack {
                    flag_default: true,
                    ..Default::default()
                };
                while src.pos() < body_end {
                    let Some((tid, _)) = read_ebml_id(src, body_end)? else {
                        break;
                    };
                    let Some(tsz) = read_ebml_size(src, body_end)? else {
                        break;
                    };
                    let tb_end = src.pos().saturating_add(tsz).min(body_end);
                    match tid {
                        EBML_ID_TRACK_NUMBER if tsz <= 8 => {
                            tr.track_number = read_ebml_uint(src, tsz as usize)?;
                        }
                        EBML_ID_TRACK_TYPE if tsz <= 8 => {
                            tr.track_type = read_ebml_uint(src, tsz as usize)?;
                        }
                        EBML_ID_FLAG_DEFAULT if tsz <= 8 => {
                            tr.flag_default = read_ebml_uint(src, tsz as usize)? != 0;
                        }
                        EBML_ID_DEFAULT_DURATION if tsz <= 8 => {
                            tr.default_duration_ns = read_ebml_uint(src, tsz as usize)?;
                        }
                        EBML_ID_CODEC_ID if tsz <= 128 => {
                            let bytes = src.read_exact_vec(tsz as usize)?;
                            tr.codec_id = String::from_utf8_lossy(&bytes)
                                .trim_end_matches('\0')
                                .to_string();
                        }
                        EBML_ID_CODEC_PRIVATE if tsz as usize <= MAX_CONFIG_BYTES => {
                            tr.codec_private = Some(src.read_exact_vec(tsz as usize)?);
                        }
                        EBML_ID_VIDEO => {
                            while src.pos() < tb_end {
                                let Some((vid, _)) = read_ebml_id(src, tb_end)? else {
                                    break;
                                };
                                let Some(vsz) = read_ebml_size(src, tb_end)? else {
                                    break;
                                };
                                let vb_end = src.pos().saturating_add(vsz).min(tb_end);
                                if vid == EBML_ID_PIXEL_WIDTH && vsz <= 8 {
                                    tr.pixel_width = read_ebml_uint(src, vsz as usize)? as u32;
                                } else if vid == EBML_ID_PIXEL_HEIGHT && vsz <= 8 {
                                    tr.pixel_height = read_ebml_uint(src, vsz as usize)? as u32;
                                }
                                src.seek_to(vb_end);
                            }
                        }
                        EBML_ID_CONTENT_ENCODINGS => {
                            Self::parse_content_encodings(src, tb_end, &mut tr)?;
                        }
                        _ => {}
                    }
                    src.seek_to(tb_end);
                }
                out.push(tr);
            }
            src.seek_to(body_end);
        }
        Ok(())
    }

    fn parse_content_encodings(
        src: &mut BufferedSource,
        end: u64,
        tr: &mut ParsedMkvTrack,
    ) -> AmeResult<()> {
        while src.pos() < end {
            let Some((id, _)) = read_ebml_id(src, end)? else {
                break;
            };
            let Some(sz) = read_ebml_size(src, end)? else {
                break;
            };
            let enc_end = src.pos().saturating_add(sz).min(end);
            if id == EBML_ID_CONTENT_ENCODING {
                let mut scope: u64 = 1;
                let mut enc_type: u64 = 0;
                let mut comp_algo: u64 = 0;
                let mut comp_settings: Option<Vec<u8>> = None;
                let mut saw_compression = false;

                while src.pos() < enc_end {
                    let Some((eid, _)) = read_ebml_id(src, enc_end)? else {
                        break;
                    };
                    let Some(esz) = read_ebml_size(src, enc_end)? else {
                        break;
                    };
                    let eb_end = src.pos().saturating_add(esz).min(enc_end);
                    match eid {
                        EBML_ID_CONTENT_ENC_SCOPE if esz <= 8 => {
                            scope = read_ebml_uint(src, esz as usize)?;
                        }
                        EBML_ID_CONTENT_ENC_TYPE if esz <= 8 => {
                            enc_type = read_ebml_uint(src, esz as usize)?;
                        }
                        EBML_ID_CONTENT_COMPRESSION => {
                            saw_compression = true;
                            while src.pos() < eb_end {
                                let Some((cid, _)) = read_ebml_id(src, eb_end)? else {
                                    break;
                                };
                                let Some(csz) = read_ebml_size(src, eb_end)? else {
                                    break;
                                };
                                let cb_end = src.pos().saturating_add(csz).min(eb_end);
                                if cid == EBML_ID_CONTENT_COMP_ALGO && csz <= 8 {
                                    comp_algo = read_ebml_uint(src, csz as usize)?;
                                } else if cid == EBML_ID_CONTENT_COMP_SETTINGS && csz <= 1024 {
                                    comp_settings = Some(src.read_exact_vec(csz as usize)?);
                                }
                                src.seek_to(cb_end);
                            }
                        }
                        _ => {}
                    }
                    src.seek_to(eb_end);
                }

                if (scope & 1) != 0 {
                    if enc_type != 0 {
                        tr.unsupported_encoding = true;
                    } else if saw_compression {
                        if comp_algo == 3 {
                            tr.strip_header = comp_settings;
                        } else {
                            tr.unsupported_encoding = true;
                        }
                    }
                }
            }
            src.seek_to(enc_end);
        }
        Ok(())
    }

    fn emit_block_frames(
        &self,
        block_bytes: &[u8],
        is_keyframe: bool,
        block_dur_us: u32,
        out: &mut Vec<DemuxPacket>,
        accum_bytes: &mut usize,
    ) {
        let mut pos = 0usize;
        let Some(track_num) = parse_vint_slice(block_bytes, &mut pos) else {
            return;
        };
        if track_num != self.video_track_num || pos + 3 > block_bytes.len() {
            return;
        }
        let rel_tc = i16::from_be_bytes([block_bytes[pos], block_bytes[pos + 1]]) as i64;
        let flags = block_bytes[pos + 2];
        pos += 3;

        let lacing = (flags >> 1) & 0x03;
        let base_ticks = (self.cluster_timecode as i64).saturating_add(rel_tc);
        let base_pts_us =
            ((base_ticks as i128).saturating_mul(self.timecode_scale_ns as i128) / 1000) as i64;
        let frame_dur = if block_dur_us > 0 {
            block_dur_us
        } else {
            self.default_frame_duration_us
        };

        let mut push_frame = |frame_slice: &[u8], frame_idx: usize| {
            if frame_slice.is_empty() && self.strip_header.is_none() {
                return;
            }
            let data = if let Some(ref hdr) = self.strip_header {
                let mut v = Vec::with_capacity(hdr.len() + frame_slice.len());
                v.extend_from_slice(hdr);
                v.extend_from_slice(frame_slice);
                v
            } else {
                frame_slice.to_vec()
            };
            *accum_bytes = accum_bytes.saturating_add(data.len());
            out.push(DemuxPacket {
                is_keyframe: is_keyframe && frame_idx == 0,
                pts_us: base_pts_us.saturating_add((frame_idx as i64) * (frame_dur as i64)),
                duration_us: frame_dur,
                data,
            });
        };

        if lacing == 0 {
            push_frame(&block_bytes[pos..], 0);
            return;
        }
        if pos >= block_bytes.len() {
            return;
        }
        let num_frames = block_bytes[pos] as usize + 1;
        pos += 1;

        match lacing {
            1 => {
                // Xiph lacing
                let mut sizes = Vec::with_capacity(num_frames);
                for _ in 0..num_frames - 1 {
                    let mut s = 0usize;
                    while pos < block_bytes.len() {
                        let b = block_bytes[pos];
                        pos += 1;
                        s += b as usize;
                        if b < 255 {
                            break;
                        }
                    }
                    sizes.push(s);
                }
                let mut fpos = pos;
                for (i, sz) in sizes.into_iter().enumerate() {
                    if fpos + sz > block_bytes.len() {
                        return;
                    }
                    push_frame(&block_bytes[fpos..fpos + sz], i);
                    fpos += sz;
                }
                if fpos <= block_bytes.len() {
                    push_frame(&block_bytes[fpos..], num_frames - 1);
                }
            }
            2 => {
                // Fixed-size lacing
                let rem = block_bytes.len().saturating_sub(pos);
                let each = rem / num_frames;
                if each == 0 {
                    return;
                }
                for i in 0..num_frames {
                    let s = pos + i * each;
                    push_frame(&block_bytes[s..s + each], i);
                }
            }
            3 => {
                // EBML lacing
                let mut sizes = Vec::with_capacity(num_frames);
                let Some(first_sz) = parse_vint_slice(block_bytes, &mut pos) else {
                    return;
                };
                let mut cur = first_sz as i64;
                sizes.push(cur.max(0) as usize);
                for _ in 1..num_frames - 1 {
                    let Some(delta) = parse_signed_vint_slice(block_bytes, &mut pos) else {
                        return;
                    };
                    cur = cur.saturating_add(delta);
                    if cur < 0 {
                        return;
                    }
                    sizes.push(cur as usize);
                }
                let mut fpos = pos;
                for (i, sz) in sizes.into_iter().enumerate() {
                    if fpos + sz > block_bytes.len() {
                        return;
                    }
                    push_frame(&block_bytes[fpos..fpos + sz], i);
                    fpos += sz;
                }
                if fpos <= block_bytes.len() {
                    push_frame(&block_bytes[fpos..], num_frames - 1);
                }
            }
            _ => {}
        }
    }

    fn read_batch(
        &mut self,
        max_packets: usize,
        max_bytes: usize,
    ) -> AmeResult<(Vec<DemuxPacket>, bool)> {
        let mut out = Vec::with_capacity(max_packets.min(128));
        let mut accum_bytes = 0usize;

        while !self.eof && out.len() < max_packets && accum_bytes < max_bytes {
            if !self.in_cluster {
                if self.src.pos() >= self.segment_end {
                    self.eof = true;
                    break;
                }
                let Some((id, _)) = read_ebml_id(&mut self.src, self.segment_end)? else {
                    self.eof = true;
                    break;
                };
                let sz = read_ebml_size(&mut self.src, self.segment_end)?;
                let body_start = self.src.pos();
                if id == EBML_ID_CLUSTER {
                    self.in_cluster = true;
                    self.cluster_timecode = 0;
                    self.cluster_unknown_size = sz.is_none();
                    self.cluster_end = sz
                        .map(|s| body_start.saturating_add(s).min(self.segment_end))
                        .unwrap_or(self.segment_end);
                } else {
                    match sz {
                        Some(s) => self.src.seek_to(body_start.saturating_add(s).min(self.segment_end)),
                        None => {
                            self.eof = true;
                            break;
                        }
                    }
                }
                continue;
            }

            if self.src.pos() >= self.cluster_end {
                self.in_cluster = false;
                continue;
            }

            let Some((id, elem_start)) = read_ebml_id(&mut self.src, self.cluster_end)? else {
                self.in_cluster = false;
                continue;
            };
            if self.cluster_unknown_size && is_segment_level_id(id) {
                self.src.seek_to(elem_start);
                self.in_cluster = false;
                continue;
            }
            let sz = read_ebml_size(&mut self.src, self.cluster_end)?;
            let body_start = self.src.pos();
            let Some(sz_val) = sz else {
                self.in_cluster = false;
                continue;
            };
            let body_end = body_start.saturating_add(sz_val).min(self.cluster_end);

            match id {
                EBML_ID_CLUSTER_TIMECODE if sz_val <= 8 => {
                    self.cluster_timecode = read_ebml_uint(&mut self.src, sz_val as usize)?;
                }
                EBML_ID_SIMPLE_BLOCK if sz_val >= 4 && (sz_val as usize) <= MAX_PACKET_BYTES => {
                    // Quick track-number peek before allocating payload for audio/subtitle tracks
                    let head_len = (sz_val as usize).min(12);
                    let probe = self.src.read_exact_vec(head_len)?;
                    let mut p = 0usize;
                    let is_vid = parse_vint_slice(&probe, &mut p)
                        .map(|tn| tn == self.video_track_num)
                        .unwrap_or(false);
                    if is_vid {
                        let rem = (sz_val as usize) - head_len;
                        let mut full = Vec::with_capacity(sz_val as usize);
                        full.extend_from_slice(&probe);
                        if rem > 0 {
                            full.extend_from_slice(&self.src.read_exact_vec(rem)?);
                        }
                        let is_key = p + 2 < full.len() && (full[p + 2] & 0x80) != 0;
                        self.emit_block_frames(&full, is_key, 0, &mut out, &mut accum_bytes);
                    }
                }
                EBML_ID_BLOCK_GROUP if (sz_val as usize) <= MAX_PACKET_BYTES => {
                    let mut block_bytes: Option<Vec<u8>> = None;
                    let mut has_ref = false;
                    let mut dur_us = 0u32;
                    while self.src.pos() < body_end {
                        let Some((bid, _)) = read_ebml_id(&mut self.src, body_end)? else {
                            break;
                        };
                        let Some(bsz) = read_ebml_size(&mut self.src, body_end)? else {
                            break;
                        };
                        let bb_end = self.src.pos().saturating_add(bsz).min(body_end);
                        match bid {
                            EBML_ID_BLOCK
                                if bsz >= 4 && (bsz as usize) <= MAX_PACKET_BYTES =>
                            {
                                let head_len = (bsz as usize).min(12);
                                let probe = self.src.read_exact_vec(head_len)?;
                                let mut p = 0usize;
                                let is_vid = parse_vint_slice(&probe, &mut p)
                                    .map(|tn| tn == self.video_track_num)
                                    .unwrap_or(false);
                                if is_vid {
                                    let rem = (bsz as usize) - head_len;
                                    let mut full = Vec::with_capacity(bsz as usize);
                                    full.extend_from_slice(&probe);
                                    if rem > 0 {
                                        full.extend_from_slice(&self.src.read_exact_vec(rem)?);
                                    }
                                    block_bytes = Some(full);
                                }
                            }
                            EBML_ID_REF_BLOCK => {
                                has_ref = true;
                            }
                            EBML_ID_BLOCK_DURATION if bsz <= 8 => {
                                let ticks = read_ebml_uint(&mut self.src, bsz as usize)?;
                                dur_us = ((ticks as u128 * self.timecode_scale_ns as u128) / 1000)
                                    .min(u32::MAX as u128) as u32;
                            }
                            _ => {}
                        }
                        self.src.seek_to(bb_end);
                    }
                    if let Some(blk) = block_bytes {
                        self.emit_block_frames(&blk, !has_ref, dur_us, &mut out, &mut accum_bytes);
                    }
                }
                _ => {}
            }
            self.src.seek_to(body_end);
        }

        Ok((out, self.eof))
    }
}

// ============================================================================
// ISO BMFF (MP4 / M4V / MOV) Sample-Table Demuxer
// ============================================================================

#[derive(Debug, Clone, Copy)]
struct Mp4SampleEntry {
    offset: u64,
    size: u32,
    pts_us: i64,
    duration_us: u32,
    is_keyframe: bool,
}

pub struct Mp4Demuxer {
    source: VideoByteSource,
    samples: Vec<Mp4SampleEntry>,
    cursor: usize,
    info: DemuxTrackInfo,
}

fn read_be_u16(b: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([b[off], b[off + 1]])
}

fn read_be_u32(b: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

fn read_be_i32(b: &[u8], off: usize) -> i32 {
    i32::from_be_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

fn read_be_u64(b: &[u8], off: usize) -> u64 {
    u64::from_be_bytes([
        b[off],
        b[off + 1],
        b[off + 2],
        b[off + 3],
        b[off + 4],
        b[off + 5],
        b[off + 6],
        b[off + 7],
    ])
}

/// Iterates direct child ISO BMFF boxes inside `buf`, yielding `(fourcc, body_slice)`.
fn iter_mp4_boxes(buf: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + 8 <= buf.len() {
        let raw_size = read_be_u32(buf, pos) as u64;
        let fourcc = [buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]];
        let (hdr_len, box_size) = if raw_size == 1 {
            if pos + 16 > buf.len() {
                break;
            }
            (16usize, read_be_u64(buf, pos + 8))
        } else if raw_size == 0 {
            (8usize, (buf.len() - pos) as u64)
        } else {
            (8usize, raw_size)
        };
        if box_size < hdr_len as u64 {
            break;
        }
        let end = (pos as u64).saturating_add(box_size).min(buf.len() as u64) as usize;
        if end < pos + hdr_len {
            break;
        }
        out.push((fourcc, &buf[pos + hdr_len..end]));
        if end <= pos {
            break;
        }
        pos = end;
    }
    out
}

impl Mp4Demuxer {
    fn open(source: VideoByteSource) -> AmeResult<Self> {
        let file_len = source.len();
        let mut pos = 0u64;
        let mut moov_bytes: Option<Vec<u8>> = None;

        while pos + 8 <= file_len {
            let hdr = source.read_range(pos, 16.min((file_len - pos) as usize))?;
            if hdr.len() < 8 {
                break;
            }
            let raw_size = read_be_u32(&hdr, 0) as u64;
            let fourcc = [hdr[4], hdr[5], hdr[6], hdr[7]];
            let (hdr_len, box_size) = if raw_size == 1 {
                if hdr.len() < 16 {
                    break;
                }
                (16u64, read_be_u64(&hdr, 8))
            } else if raw_size == 0 {
                (8u64, file_len - pos)
            } else {
                (8u64, raw_size)
            };
            if box_size < hdr_len {
                break;
            }
            let body_len = box_size.saturating_sub(hdr_len).min(file_len - (pos + hdr_len));
            if &fourcc == b"moov" {
                if body_len > MAX_MP4_MOOV_BYTES {
                    return Err(AmeError::UnsupportedFormat(
                        "MP4 moov box exceeds metadata limit.".to_string(),
                    ));
                }
                moov_bytes = Some(source.read_range(pos + hdr_len, body_len as usize)?);
                break;
            }
            let next = pos.saturating_add(box_size);
            if next <= pos {
                break;
            }
            pos = next;
        }

        let moov = moov_bytes
            .ok_or_else(|| AmeError::UnsupportedFormat("MP4 moov atom not found.".to_string()))?;

        for (tag, trak_body) in iter_mp4_boxes(&moov) {
            if &tag != b"trak" {
                continue;
            }
            if let Ok(Some(demuxer)) = Self::try_build_from_trak(&source, trak_body) {
                return Ok(demuxer);
            }
        }

        Err(AmeError::UnsupportedFormat(
            "No supported non-fragmented video track found in MP4.".to_string(),
        ))
    }

    fn try_build_from_trak(
        source: &VideoByteSource,
        trak_body: &[u8],
    ) -> AmeResult<Option<Self>> {
        let mdia = iter_mp4_boxes(trak_body)
            .into_iter()
            .find(|(t, _)| t == b"mdia")
            .map(|(_, b)| b);
        let Some(mdia) = mdia else {
            return Ok(None);
        };

        let mdia_children = iter_mp4_boxes(mdia);
        let hdlr = mdia_children
            .iter()
            .find(|(t, _)| t == b"hdlr")
            .map(|(_, b)| *b);
        let Some(hdlr) = hdlr else {
            return Ok(None);
        };
        if hdlr.len() < 12 || &hdlr[8..12] != b"vide" {
            return Ok(None);
        }

        let mdhd = mdia_children
            .iter()
            .find(|(t, _)| t == b"mdhd")
            .map(|(_, b)| *b);
        let (timescale, duration_ticks) = if let Some(m) = mdhd {
            if !m.is_empty() && m[0] == 1 && m.len() >= 32 {
                (read_be_u32(m, 20), read_be_u64(m, 24))
            } else if m.len() >= 20 {
                (read_be_u32(m, 12), read_be_u32(m, 16) as u64)
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        if timescale == 0 {
            return Ok(None);
        }

        let minf = mdia_children
            .iter()
            .find(|(t, _)| t == b"minf")
            .map(|(_, b)| *b);
        let Some(minf) = minf else {
            return Ok(None);
        };
        let stbl = iter_mp4_boxes(minf)
            .into_iter()
            .find(|(t, _)| t == b"stbl")
            .map(|(_, b)| b);
        let Some(stbl) = stbl else {
            return Ok(None);
        };

        let stbl_boxes = iter_mp4_boxes(stbl);
        let stsd = stbl_boxes.iter().find(|(t, _)| t == b"stsd").map(|(_, b)| *b);
        let stts = stbl_boxes.iter().find(|(t, _)| t == b"stts").map(|(_, b)| *b);
        let ctts = stbl_boxes.iter().find(|(t, _)| t == b"ctts").map(|(_, b)| *b);
        let stsc = stbl_boxes.iter().find(|(t, _)| t == b"stsc").map(|(_, b)| *b);
        let stsz = stbl_boxes.iter().find(|(t, _)| t == b"stsz").map(|(_, b)| *b);
        let stco = stbl_boxes.iter().find(|(t, _)| t == b"stco").map(|(_, b)| *b);
        let co64 = stbl_boxes.iter().find(|(t, _)| t == b"co64").map(|(_, b)| *b);
        let stss = stbl_boxes.iter().find(|(t, _)| t == b"stss").map(|(_, b)| *b);

        let (Some(stsd), Some(stts), Some(stsc), Some(stsz)) = (stsd, stts, stsc, stsz) else {
            return Ok(None);
        };

        // Parse stsd: 4 bytes version/flags + 4 bytes entry_count + first VisualSampleEntry box
        if stsd.len() < 16 {
            return Ok(None);
        }
        let entries = iter_mp4_boxes(&stsd[8..]);
        let Some((codec_tag, entry_body)) = entries.first().copied() else {
            return Ok(None);
        };
        if entry_body.len() < 78 {
            return Ok(None);
        }
        let coded_width = read_be_u16(entry_body, 24) as u32;
        let coded_height = read_be_u16(entry_body, 26) as u32;
        let cfg_boxes = iter_mp4_boxes(&entry_body[78..]);

        let (codec, codec_fallbacks, description) = match &codec_tag {
            b"avc1" | b"avc3" => {
                let Some((_, avcc)) = cfg_boxes.iter().find(|(t, _)| t == b"avcC") else {
                    return Ok(None);
                };
                if avcc.len() > MAX_CONFIG_BYTES {
                    return Ok(None);
                }
                let (c, fb) = build_avc_codec_strings(avcc);
                (c, fb, Some(avcc.to_vec()))
            }
            b"hvc1" | b"hev1" => {
                let Some((_, hvcc)) = cfg_boxes.iter().find(|(t, _)| t == b"hvcC") else {
                    return Ok(None);
                };
                if hvcc.len() > MAX_CONFIG_BYTES {
                    return Ok(None);
                }
                let (c, fb) = build_hevc_codec_strings(hvcc, &codec_tag == b"hev1");
                (c, fb, Some(hvcc.to_vec()))
            }
            b"vp09" => {
                let vpcc = cfg_boxes
                    .iter()
                    .find(|(t, _)| t == b"vpcC")
                    .map(|(_, b)| *b);
                let (c, fb) = vpcc
                    .map(build_vp9_codec_strings_from_vpcc)
                    .unwrap_or_else(|| ("vp09.00.41.08".to_string(), Vec::new()));
                (c, fb, None)
            }
            b"vp08" => ("vp8".to_string(), Vec::new(), None),
            b"av01" => {
                let av1c = cfg_boxes
                    .iter()
                    .find(|(t, _)| t == b"av1C")
                    .map(|(_, b)| *b);
                let (c, fb) = build_av1_codec_strings(av1c);
                (c, fb, None)
            }
            _ => return Ok(None),
        };

        // Parse stsz (sample sizes)
        if stsz.len() < 12 {
            return Ok(None);
        }
        let uniform_size = read_be_u32(stsz, 4);
        let sample_count = read_be_u32(stsz, 8) as usize;
        if sample_count == 0 {
            // Fragmented MP4 (fMP4) — fall back cleanly to HTML5 <video>
            return Ok(None);
        }
        let mut sizes: Vec<u32> = Vec::with_capacity(sample_count);
        if uniform_size > 0 {
            sizes.resize(sample_count, uniform_size);
        } else {
            if stsz.len() < 12 + sample_count.saturating_mul(4) {
                return Ok(None);
            }
            for i in 0..sample_count {
                sizes.push(read_be_u32(stsz, 12 + i * 4));
            }
        }

        // Parse chunk offsets (stco or co64)
        let chunk_offsets: Vec<u64> = if let Some(b) = co64 {
            if b.len() < 8 {
                return Ok(None);
            }
            let n = read_be_u32(b, 4) as usize;
            if b.len() < 8 + n.saturating_mul(8) {
                return Ok(None);
            }
            (0..n).map(|i| read_be_u64(b, 8 + i * 8)).collect()
        } else if let Some(b) = stco {
            if b.len() < 8 {
                return Ok(None);
            }
            let n = read_be_u32(b, 4) as usize;
            if b.len() < 8 + n.saturating_mul(4) {
                return Ok(None);
            }
            (0..n).map(|i| read_be_u32(b, 8 + i * 4) as u64).collect()
        } else {
            return Ok(None);
        };
        if chunk_offsets.is_empty() {
            return Ok(None);
        }

        // Parse stsc (sample-to-chunk mapping)
        if stsc.len() < 8 {
            return Ok(None);
        }
        let stsc_count = read_be_u32(stsc, 4) as usize;
        if stsc_count == 0 || stsc.len() < 8 + stsc_count.saturating_mul(12) {
            return Ok(None);
        }
        let mut stsc_runs: Vec<(usize, usize)> = Vec::with_capacity(stsc_count);
        for i in 0..stsc_count {
            let first_chunk = read_be_u32(stsc, 8 + i * 12) as usize;
            let spc = read_be_u32(stsc, 12 + i * 12) as usize;
            if first_chunk == 0 || spc == 0 {
                return Ok(None);
            }
            stsc_runs.push((first_chunk - 1, spc));
        }

        // Compute file offset of every sample
        let mut sample_offsets: Vec<u64> = Vec::with_capacity(sample_count);
        let mut s_idx = 0usize;
        for run_i in 0..stsc_runs.len() {
            let start_chunk = stsc_runs[run_i].0;
            let spc = stsc_runs[run_i].1;
            let end_chunk = if run_i + 1 < stsc_runs.len() {
                stsc_runs[run_i + 1].0.min(chunk_offsets.len())
            } else {
                chunk_offsets.len()
            };
            for ch in start_chunk..end_chunk {
                let mut cur_off = chunk_offsets[ch];
                for _ in 0..spc {
                    if s_idx >= sample_count {
                        break;
                    }
                    sample_offsets.push(cur_off);
                    cur_off = cur_off.saturating_add(sizes[s_idx] as u64);
                    s_idx += 1;
                }
                if s_idx >= sample_count {
                    break;
                }
            }
        }
        if sample_offsets.len() != sample_count {
            return Ok(None);
        }

        // Parse stts (decode durations)
        if stts.len() < 8 {
            return Ok(None);
        }
        let stts_entries = read_be_u32(stts, 4) as usize;
        if stts.len() < 8 + stts_entries.saturating_mul(8) {
            return Ok(None);
        }
        let mut dts_list: Vec<(i64, u32)> = Vec::with_capacity(sample_count);
        let mut cur_dts = 0i64;
        for i in 0..stts_entries {
            let cnt = read_be_u32(stts, 8 + i * 8) as usize;
            let delta = read_be_u32(stts, 12 + i * 8);
            for _ in 0..cnt {
                if dts_list.len() >= sample_count {
                    break;
                }
                dts_list.push((cur_dts, delta));
                cur_dts = cur_dts.saturating_add(delta as i64);
            }
        }
        while dts_list.len() < sample_count {
            let last_delta = dts_list.last().map(|x| x.1).unwrap_or(1);
            dts_list.push((cur_dts, last_delta));
            cur_dts = cur_dts.saturating_add(last_delta as i64);
        }

        // Parse optional ctts (composition time offsets for B-frames)
        let mut ctts_offsets: Vec<i64> = vec![0i64; sample_count];
        if let Some(c) = ctts {
            if c.len() >= 8 {
                let version = c[0];
                let entries = read_be_u32(c, 4) as usize;
                if c.len() >= 8 + entries.saturating_mul(8) {
                    let mut idx = 0usize;
                    for i in 0..entries {
                        let cnt = read_be_u32(c, 8 + i * 8) as usize;
                        let off = if version == 1 {
                            read_be_i32(c, 12 + i * 8) as i64
                        } else {
                            read_be_u32(c, 12 + i * 8) as i64
                        };
                        for _ in 0..cnt {
                            if idx >= sample_count {
                                break;
                            }
                            ctts_offsets[idx] = off;
                            idx += 1;
                        }
                    }
                }
            }
        }

        // Parse optional stss (sync/keyframe indices; if absent, all frames are keyframes)
        let sync_set: Option<HashSet<usize>> = if let Some(s) = stss {
            if s.len() >= 8 {
                let n = read_be_u32(s, 4) as usize;
                if s.len() >= 8 + n.saturating_mul(4) {
                    let mut set = HashSet::with_capacity(n);
                    for i in 0..n {
                        let one_based = read_be_u32(s, 8 + i * 4) as usize;
                        if one_based > 0 {
                            set.insert(one_based - 1);
                        }
                    }
                    Some(set)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let ts_i128 = timescale as i128;
        let mut samples = Vec::with_capacity(sample_count);
        for i in 0..sample_count {
            let (dts, delta) = dts_list[i];
            let pts_ticks = dts.saturating_add(ctts_offsets[i]);
            let pts_us = ((pts_ticks as i128).saturating_mul(1_000_000) / ts_i128) as i64;
            let duration_us =
                (((delta as i128).saturating_mul(1_000_000) / ts_i128).max(1) as u64)
                    .min(u32::MAX as u64) as u32;
            let is_keyframe = match sync_set {
                Some(ref set) => set.contains(&i),
                None => true,
            };
            samples.push(Mp4SampleEntry {
                offset: sample_offsets[i],
                size: sizes[i],
                pts_us,
                duration_us,
                is_keyframe,
            });
        }

        let duration_ms = if duration_ticks > 0 {
            Some(((duration_ticks as u128 * 1000) / (timescale as u128)) as u64)
        } else {
            None
        };
        let default_dur = samples.first().map(|s| s.duration_us);

        Ok(Some(Self {
            source: source.clone(),
            samples,
            cursor: 0,
            info: DemuxTrackInfo {
                container: "MP4".to_string(),
                codec,
                codec_fallbacks,
                description,
                coded_width,
                coded_height,
                duration_ms,
                default_frame_duration_us: default_dur,
            },
        }))
    }

    fn read_batch(
        &mut self,
        max_packets: usize,
        max_bytes: usize,
    ) -> AmeResult<(Vec<DemuxPacket>, bool)> {
        let mut out = Vec::with_capacity(max_packets.min(128));
        let mut accum_bytes = 0usize;
        let file_len = self.source.len();

        while self.cursor < self.samples.len() && out.len() < max_packets && accum_bytes < max_bytes {
            let s = self.samples[self.cursor];
            self.cursor += 1;
            let sz = s.size as usize;
            if sz == 0 || sz > MAX_PACKET_BYTES || s.offset.saturating_add(s.size as u64) > file_len {
                continue;
            }
            let data = self.source.read_range(s.offset, sz)?;
            accum_bytes = accum_bytes.saturating_add(data.len());
            out.push(DemuxPacket {
                is_keyframe: s.is_keyframe,
                pts_us: s.pts_us,
                duration_us: s.duration_us,
                data,
            });
        }

        let eof = self.cursor >= self.samples.len();
        Ok((out, eof))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ebml_vint_size(val: u64) -> Vec<u8> {
        if val < 0x7F {
            vec![0x80 | (val as u8)]
        } else if val < 0x3FFF {
            vec![0x40 | ((val >> 8) as u8), (val & 0xFF) as u8]
        } else {
            vec![
                0x20 | ((val >> 16) as u8),
                ((val >> 8) & 0xFF) as u8,
                (val & 0xFF) as u8,
            ]
        }
    }

    fn ebml_elem(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(body.len() as u64));
        out.extend_from_slice(body);
        out
    }

    fn mp4_box(fourcc: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(fourcc);
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn hevc_and_avc_codec_strings_match_webcodecs_spec() {
        // Main 10 Level 4.0: profile_idc=2, compat=0x20000000 (rev=4), tier=L, level=120, constraints=B0
        let hvcc = [
            1u8, 0x02, 0x20, 0x00, 0x00, 0x00, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x00, 120,
        ];
        let (c, fb) = build_hevc_codec_strings(&hvcc, false);
        assert_eq!(c, "hvc1.2.4.L120.B0");
        assert_eq!(fb, vec!["hev1.2.4.L120.B0".to_string()]);

        let avcc = [1u8, 0x64, 0x00, 0x28, 0xFF, 0xE1];
        let (ac, afb) = build_avc_codec_strings(&avcc);
        assert_eq!(ac, "avc1.640028");
        assert_eq!(afb, vec!["avc3.640028".to_string()]);
    }

    #[test]
    fn mkv_demuxer_streams_hevc_packets_with_header_stripping_and_skips_audio() {
        let hvcc = vec![
            1u8, 0x02, 0x20, 0x00, 0x00, 0x00, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x00, 120,
        ];

        // Build minimal valid MKV with 1 HEVC video track (Track 1) + 1 audio track (Track 2)
        let ebml_hdr = ebml_elem(&[0x1A, 0x45, 0xDF, 0xA3], &ebml_elem(&[0x42, 0x82], b"matroska"));

        let mut info_body = Vec::new();
        info_body.extend(ebml_elem(&[0x2A, 0xD7, 0xB1], &1_000_000u32.to_be_bytes()[1..]));
        info_body.extend(ebml_elem(&[0x44, 0x89], &1000.0f32.to_be_bytes()));
        let info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &info_body);

        let mut vid_dim = Vec::new();
        vid_dim.extend(ebml_elem(&[0xB0], &1920u16.to_be_bytes()));
        vid_dim.extend(ebml_elem(&[0xBA], &1080u16.to_be_bytes()));

        let mut comp_body = Vec::new();
        comp_body.extend(ebml_elem(&[0x42, 0x54], &[3u8])); // HeaderStripping
        comp_body.extend(ebml_elem(&[0x42, 0x55], &[0xAA, 0xBB]));
        let enc_entry = ebml_elem(&[0x62, 0x40], &ebml_elem(&[0x50, 0x34], &comp_body));
        let encs = ebml_elem(&[0x6D, 0x80], &enc_entry);

        let mut tr1 = Vec::new();
        tr1.extend(ebml_elem(&[0xD7], &[1u8]));
        tr1.extend(ebml_elem(&[0x83], &[1u8])); // Video
        tr1.extend(ebml_elem(&[0x86], b"V_MPEGH/ISO/HEVC"));
        tr1.extend(ebml_elem(&[0x63, 0xA2], &hvcc));
        tr1.extend(ebml_elem(&[0xE0], &vid_dim));
        tr1.extend(encs);

        let mut tr2 = Vec::new();
        tr2.extend(ebml_elem(&[0xD7], &[2u8]));
        tr2.extend(ebml_elem(&[0x83], &[2u8])); // Audio
        tr2.extend(ebml_elem(&[0x86], b"A_AAC"));

        let mut tracks_body = Vec::new();
        tracks_body.extend(ebml_elem(&[0xAE], &tr1));
        tracks_body.extend(ebml_elem(&[0xAE], &tr2));
        let tracks = ebml_elem(&[0x16, 0x54, 0xAE, 0x6B], &tracks_body);

        // Cluster at timecode 100 ms with: keyframe video, audio block (ignored), delta video
        let mut cl_body = Vec::new();
        cl_body.extend(ebml_elem(&[0xE7], &[100u8]));
        let mut sb1 = vec![0x81, 0x00, 0x00, 0x80]; // Track 1, rel 0, keyframe
        sb1.extend_from_slice(&[1, 2, 3]);
        cl_body.extend(ebml_elem(&[0xA3], &sb1));
        let sb_aud = vec![0x82, 0x00, 0x10, 0x80, 9, 9, 9]; // Track 2 (audio)
        cl_body.extend(ebml_elem(&[0xA3], &sb_aud));
        let mut sb2 = vec![0x81, 0x00, 42, 0x00]; // Track 1, rel +42ms, delta
        sb2.extend_from_slice(&[4, 5]);
        cl_body.extend(ebml_elem(&[0xA3], &sb2));
        let cluster = ebml_elem(&[0x1F, 0x43, 0xB6, 0x75], &cl_body);

        let mut seg_body = Vec::new();
        seg_body.extend(info);
        seg_body.extend(tracks);
        seg_body.extend(cluster);
        let segment = ebml_elem(&[0x18, 0x53, 0x80, 0x67], &seg_body);

        let mut mkv = Vec::new();
        mkv.extend(ebml_hdr);
        mkv.extend(segment);

        let mut demux = VideoDemuxer::open(VideoByteSource::Memory(mkv)).expect("open MKV");
        assert_eq!(demux.info().container, "MKV");
        assert_eq!(demux.info().codec, "hvc1.2.4.L120.B0");
        assert_eq!(demux.info().coded_width, 1920);
        assert_eq!(demux.info().coded_height, 1080);

        let (pkts, eof) = demux.read_batch(16, 1024 * 1024).expect("read batch");
        assert!(eof);
        assert_eq!(pkts.len(), 2);
        assert!(pkts[0].is_keyframe);
        assert_eq!(pkts[0].pts_us, 100_000);
        assert_eq!(pkts[0].data, vec![0xAA, 0xBB, 1, 2, 3]);
        assert!(!pkts[1].is_keyframe);
        assert_eq!(pkts[1].pts_us, 142_000);
        assert_eq!(pkts[1].data, vec![0xAA, 0xBB, 4, 5]);

        let wire = pack_demux_batch(&pkts, eof);
        assert_eq!(&wire[0..4], DEMUX_BATCH_MAGIC);
        assert_eq!(u32::from_le_bytes([wire[4], wire[5], wire[6], wire[7]]), 2);
        assert_eq!(u32::from_le_bytes([wire[8], wire[9], wire[10], wire[11]]), 1);
    }

    #[test]
    fn mp4_demuxer_streams_avc_samples_with_ctts_and_stss() {
        let ftyp = mp4_box(b"ftyp", b"isom\x00\x00\x02\x00isomavc1");
        let pkt0 = b"KEYFRAME_PAYLOAD";
        let pkt1 = b"DELTA_BFRAME";
        let mut mdat_payload = Vec::new();
        mdat_payload.extend_from_slice(pkt0);
        mdat_payload.extend_from_slice(pkt1);
        let mdat_offset = (ftyp.len() + 8) as u32;
        let mdat = mp4_box(b"mdat", &mdat_payload);

        // mdhd v0: timescale=1000, duration=80
        let mut mdhd_body = vec![0u8; 24];
        mdhd_body[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mdhd_body[16..20].copy_from_slice(&80u32.to_be_bytes());
        let mdhd = mp4_box(b"mdhd", &mdhd_body);

        let mut hdlr_body = vec![0u8; 24];
        hdlr_body[8..12].copy_from_slice(b"vide");
        let hdlr = mp4_box(b"hdlr", &hdlr_body);

        let avcc = mp4_box(b"avcC", &[1, 0x64, 0x00, 0x28, 0xFF, 0xE1]);
        let mut avc1_body = vec![0u8; 78];
        avc1_body[24..26].copy_from_slice(&1280u16.to_be_bytes());
        avc1_body[26..28].copy_from_slice(&720u16.to_be_bytes());
        avc1_body.extend_from_slice(&avcc);
        let avc1 = mp4_box(b"avc1", &avc1_body);
        let mut stsd_body = vec![0u8; 8];
        stsd_body[4..8].copy_from_slice(&1u32.to_be_bytes());
        stsd_body.extend_from_slice(&avc1);
        let stsd = mp4_box(b"stsd", &stsd_body);

        let mut stts_body = vec![0u8; 16];
        stts_body[4..8].copy_from_slice(&1u32.to_be_bytes());
        stts_body[8..12].copy_from_slice(&2u32.to_be_bytes());
        stts_body[12..16].copy_from_slice(&40u32.to_be_bytes());
        let stts = mp4_box(b"stts", &stts_body);

        // ctts v0: sample 0 offset +20ms, sample 1 offset +60ms
        let mut ctts_body = vec![0u8; 24];
        ctts_body[4..8].copy_from_slice(&2u32.to_be_bytes());
        ctts_body[8..12].copy_from_slice(&1u32.to_be_bytes());
        ctts_body[12..16].copy_from_slice(&20u32.to_be_bytes());
        ctts_body[16..20].copy_from_slice(&1u32.to_be_bytes());
        ctts_body[20..24].copy_from_slice(&60u32.to_be_bytes());
        let ctts = mp4_box(b"ctts", &ctts_body);

        let mut stsc_body = vec![0u8; 20];
        stsc_body[4..8].copy_from_slice(&1u32.to_be_bytes());
        stsc_body[8..12].copy_from_slice(&1u32.to_be_bytes());
        stsc_body[12..16].copy_from_slice(&2u32.to_be_bytes());
        stsc_body[16..20].copy_from_slice(&1u32.to_be_bytes());
        let stsc = mp4_box(b"stsc", &stsc_body);

        let mut stsz_body = vec![0u8; 20];
        stsz_body[8..12].copy_from_slice(&2u32.to_be_bytes());
        stsz_body[12..16].copy_from_slice(&(pkt0.len() as u32).to_be_bytes());
        stsz_body[16..20].copy_from_slice(&(pkt1.len() as u32).to_be_bytes());
        let stsz = mp4_box(b"stsz", &stsz_body);

        let mut stco_body = vec![0u8; 12];
        stco_body[4..8].copy_from_slice(&1u32.to_be_bytes());
        stco_body[8..12].copy_from_slice(&mdat_offset.to_be_bytes());
        let stco = mp4_box(b"stco", &stco_body);

        let mut stss_body = vec![0u8; 12];
        stss_body[4..8].copy_from_slice(&1u32.to_be_bytes());
        stss_body[8..12].copy_from_slice(&1u32.to_be_bytes());
        let stss = mp4_box(b"stss", &stss_body);

        let mut stbl_body = Vec::new();
        stbl_body.extend(stsd);
        stbl_body.extend(stts);
        stbl_body.extend(ctts);
        stbl_body.extend(stsc);
        stbl_body.extend(stsz);
        stbl_body.extend(stco);
        stbl_body.extend(stss);
        let stbl = mp4_box(b"stbl", &stbl_body);
        let minf = mp4_box(b"minf", &stbl);
        let mut mdia_body = Vec::new();
        mdia_body.extend(mdhd);
        mdia_body.extend(hdlr);
        mdia_body.extend(minf);
        let mdia = mp4_box(b"mdia", &mdia_body);
        let trak = mp4_box(b"trak", &mdia);
        let moov = mp4_box(b"moov", &trak);

        let mut mp4 = Vec::new();
        mp4.extend(ftyp);
        mp4.extend(mdat);
        mp4.extend(moov);

        let mut demux = VideoDemuxer::open(VideoByteSource::Memory(mp4)).expect("open MP4");
        assert_eq!(demux.info().container, "MP4");
        assert_eq!(demux.info().codec, "avc1.640028");
        assert_eq!(demux.info().coded_width, 1280);
        assert_eq!(demux.info().coded_height, 720);
        assert_eq!(demux.info().duration_ms, Some(80));

        let (pkts, eof) = demux.read_batch(16, 1024 * 1024).expect("read batch");
        assert!(eof);
        assert_eq!(pkts.len(), 2);
        assert!(pkts[0].is_keyframe);
        assert_eq!(pkts[0].pts_us, 20_000);
        assert_eq!(pkts[0].data, pkt0);
        assert!(!pkts[1].is_keyframe);
        assert_eq!(pkts[1].pts_us, 100_000);
        assert_eq!(pkts[1].data, pkt1);
    }
}
