pub mod aud;
pub mod extra;
pub mod ima;
pub mod voc;
pub mod wav;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use serde::{Deserialize, Serialize};
use symphonia::core::io::MediaSource;

use crate::error::{AmeError, AmeResult};

/// Default number of normalized peak bars emitted for waveform visualization.
pub const DEFAULT_WAVEFORM_BARS: usize = 160;

#[derive(Debug, Clone)]
pub struct DecodedAudio {
    pub format: String,
    pub codec: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub samples_i16: Vec<i16>,
    pub container_size: u64,
    pub bitrate_kbps: Option<u32>,
    pub is_compressed: bool,
    pub chunk_count: Option<usize>,
    pub block_align: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioInfo {
    pub format: String,
    pub codec: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub duration_ms: u64,
    pub sample_frames: u64,
    pub file_size: u64,
    pub bitrate_kbps: Option<u32>,
    pub is_compressed: bool,
    pub compression_ratio: Option<f32>,
    pub chunk_count: Option<usize>,
    pub block_align: Option<u16>,
    pub bag_offset: Option<u64>,
    pub bag_flags: Option<u32>,
    pub bag_chunk_size: Option<u32>,
    pub waveform_peaks: Vec<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_url: Option<String>,
}

/// Seekable bounded view over an open `File` (either a standalone disk file or a slice inside a `.mix`),
/// allowing multi-gigabyte audio inspection and decoding without reading the entire file into RAM.
pub struct BoundedAudioReader {
    file: File,
    base_offset: u64,
    len: u64,
    pos: u64,
}

impl BoundedAudioReader {
    pub fn new(mut file: File, base_offset: u64, len: u64) -> AmeResult<Self> {
        file.seek(SeekFrom::Start(base_offset))?;
        Ok(Self {
            file,
            base_offset,
            len,
            pos: 0,
        })
    }

    pub fn byte_len_u64(&self) -> u64 {
        self.len
    }
}

impl Read for BoundedAudioReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.len || buf.is_empty() {
            return Ok(0);
        }
        let max_take = ((self.len - self.pos) as usize).min(buf.len());
        let n = self.file.read(&mut buf[..max_take])?;
        self.pos = self.pos.saturating_add(n as u64);
        Ok(n)
    }
}

impl Seek for BoundedAudioReader {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next: i128 = match style {
            SeekFrom::Start(off) => off as i128,
            SeekFrom::End(rel) => self.len as i128 + rel as i128,
            SeekFrom::Current(rel) => self.pos as i128 + rel as i128,
        };
        if next < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Seek before start of audio stream",
            ));
        }
        let clamped = (next as u64).min(self.len);
        self.file
            .seek(SeekFrom::Start(self.base_offset.saturating_add(clamped)))?;
        self.pos = clamped;
        Ok(self.pos)
    }
}

impl MediaSource for BoundedAudioReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

/// Fixed-memory (`8 KiB`) hierarchical peak accumulator that folds `2:1` whenever total frames
/// outgrow `4096 * bucket_frames`, enabling exact `160`-bar waveform summaries on arbitrarily
/// long audio streams (hours/gigabytes) with zero `Vec<i16>` sample accumulation.
pub(crate) struct PeakFoldAccumulator {
    buckets: Vec<u16>,
    bucket_frames: u64,
    total_frames: u64,
}

impl PeakFoldAccumulator {
    const CAP: usize = 4096;

    pub(crate) fn new() -> Self {
        Self {
            buckets: vec![0u16; Self::CAP],
            bucket_frames: 1,
            total_frames: 0,
        }
    }

    #[inline]
    pub(crate) fn push_frame_peak(&mut self, peak_u16: u16) {
        while (self.total_frames / self.bucket_frames) >= Self::CAP as u64 {
            let half = Self::CAP / 2;
            for i in 0..half {
                self.buckets[i] = self.buckets[i * 2].max(self.buckets[i * 2 + 1]);
            }
            self.buckets[half..Self::CAP].fill(0);
            self.bucket_frames = self.bucket_frames.saturating_mul(2);
        }
        let idx = (self.total_frames / self.bucket_frames) as usize;
        if peak_u16 > self.buckets[idx] {
            self.buckets[idx] = peak_u16;
        }
        self.total_frames = self.total_frames.saturating_add(1);
    }

    pub(crate) fn push_interleaved_i16(&mut self, samples: &[i16], channels: usize) {
        let ch = channels.max(1);
        for frame in samples.chunks_exact(ch) {
            let mut max_abs: u16 = 0;
            for &s in frame {
                let a = s.unsigned_abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
            self.push_frame_peak(max_abs);
        }
    }

    pub(crate) fn total_frames(&self) -> u64 {
        self.total_frames
    }

    pub(crate) fn into_bars(&self, bars: usize) -> Vec<f32> {
        if bars == 0 {
            return Vec::new();
        }
        if self.total_frames == 0 {
            return vec![0.0; bars];
        }
        let used = ((self.total_frames + self.bucket_frames - 1) / self.bucket_frames)
            .clamp(1, Self::CAP as u64) as usize;
        let mut peaks = Vec::with_capacity(bars);
        for b in 0..bars {
            let s = (b * used) / bars;
            let e = (((b + 1) * used) / bars).max(s + 1).min(used);
            let mut max_v: u16 = 0;
            for &v in &self.buckets[s..e] {
                if v > max_v {
                    max_v = v;
                }
            }
            peaks.push((max_v as f32 / 32768.0).clamp(0.0, 1.0));
        }
        peaks
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioOutputFormat {
    WavPcm16,
    WavImaAdpcm,
    AudImaAdpcm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioChannelMode {
    Keep,
    Mono,
    Stereo,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BagCompressionMode {
    KeepOrIma,
    ImaAdpcm,
    Pcm16,
}

#[derive(Debug, Clone)]
pub struct PreparedBagPayload {
    pub raw_data: Vec<u8>,
    pub sample_rate: u32,
    pub flags: u32,
    pub chunk_size: u32,
}

/// Compute `bars` normalized waveform peak magnitudes (`0.0..=1.0`) from interleaved `i16` samples.
pub fn build_waveform_peaks(samples_i16: &[i16], channels: u16, bars: usize) -> Vec<f32> {
    if bars == 0 {
        return Vec::new();
    }
    let ch = channels as usize;
    if samples_i16.is_empty() || ch == 0 {
        return vec![0.0; bars];
    }

    let total_frames = samples_i16.len() / ch;
    if total_frames == 0 {
        return vec![0.0; bars];
    }

    let mut peaks = Vec::with_capacity(bars);
    for b in 0..bars {
        let start_frame = (b * total_frames) / bars;
        let end_frame = (((b + 1) * total_frames) / bars)
            .max(start_frame + 1)
            .min(total_frames);
        let mut max_abs: i32 = 0;
        for f in start_frame..end_frame {
            let base = f * ch;
            for c in 0..ch {
                let v = (samples_i16[base + c] as i32).abs();
                if v > max_abs {
                    max_abs = v;
                }
            }
        }
        peaks.push((max_abs as f32 / 32768.0).clamp(0.0, 1.0));
    }
    peaks
}

/// Remix interleaved `i16` PCM samples between channel layouts (`Mono <-> Stereo`, or multi-channel fold-down).
pub fn remix_channels_i16(samples: &[i16], src_channels: u16, dst_channels: u16) -> Vec<i16> {
    if samples.is_empty() || src_channels == 0 || dst_channels == 0 {
        return Vec::new();
    }
    if src_channels == dst_channels {
        return samples.to_vec();
    }

    let src = src_channels as usize;
    let dst = dst_channels as usize;
    let frames = samples.len() / src;

    if src == 1 && dst == 2 {
        let mut out = Vec::with_capacity(frames * 2);
        for &s in &samples[..frames] {
            out.push(s);
            out.push(s);
        }
        return out;
    }

    if dst == 1 {
        let mut out = Vec::with_capacity(frames);
        for frame in samples.chunks_exact(src) {
            let sum: i32 = frame.iter().map(|&s| s as i32).sum();
            out.push((sum / src as i32).clamp(-32768, 32767) as i16);
        }
        return out;
    }

    if dst == 2 {
        let mut out = Vec::with_capacity(frames * 2);
        for frame in samples.chunks_exact(src) {
            let mut sum_l: i32 = 0;
            let mut cnt_l: i32 = 0;
            let mut sum_r: i32 = 0;
            let mut cnt_r: i32 = 0;
            for (i, &s) in frame.iter().enumerate() {
                if (i & 1) == 0 {
                    sum_l += s as i32;
                    cnt_l += 1;
                } else {
                    sum_r += s as i32;
                    cnt_r += 1;
                }
            }
            let l = if cnt_l > 0 { sum_l / cnt_l } else { 0 };
            let r = if cnt_r > 0 { sum_r / cnt_r } else { l };
            out.push(l.clamp(-32768, 32767) as i16);
            out.push(r.clamp(-32768, 32767) as i16);
        }
        return out;
    }

    // Generic fallback for any other channel count
    let mut out = Vec::with_capacity(frames * dst);
    for frame in samples.chunks_exact(src) {
        for c in 0..dst {
            out.push(frame[c % src]);
        }
    }
    out
}

/// Resample interleaved `i16` PCM samples using linear interpolation.
pub fn resample_interleaved_i16(
    samples: &[i16],
    channels: u16,
    src_rate: u32,
    dst_rate: u32,
) -> Vec<i16> {
    if samples.is_empty() || channels == 0 || src_rate == 0 || dst_rate == 0 || src_rate == dst_rate
    {
        return samples.to_vec();
    }

    let ch = channels as usize;
    let src_frames = samples.len() / ch;
    if src_frames == 0 {
        return Vec::new();
    }
    if src_frames == 1 {
        let dst_frames =
            ((dst_rate as u64 + src_rate as u64 / 2) / src_rate as u64).max(1) as usize;
        let mut out = Vec::with_capacity(dst_frames * ch);
        for _ in 0..dst_frames {
            out.extend_from_slice(&samples[..ch]);
        }
        return out;
    }

    let dst_frames = (((src_frames as u64).saturating_mul(dst_rate as u64)
        + (src_rate as u64 / 2))
        / src_rate as u64)
        .max(1) as usize;
    let ratio = src_rate as f64 / dst_rate as f64;
    let mut out = Vec::with_capacity(dst_frames * ch);

    for f in 0..dst_frames {
        let src_pos = f as f64 * ratio;
        let i0 = (src_pos.floor() as usize).min(src_frames - 1);
        let i1 = (i0 + 1).min(src_frames - 1);
        let frac = src_pos - i0 as f64;

        let base0 = i0 * ch;
        let base1 = i1 * ch;
        for c in 0..ch {
            let v0 = samples[base0 + c] as f64;
            let v1 = samples[base1 + c] as f64;
            let interp = v0 + (v1 - v0) * frac;
            out.push(interp.round().clamp(-32768.0, 32767.0) as i16);
        }
    }

    out
}

fn looks_like_aud_header(bytes: &[u8]) -> bool {
    if bytes.len() < 12 {
        return false;
    }
    let rate = u16::from_le_bytes([bytes[0], bytes[1]]);
    let size_in = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]);
    let size_out = u32::from_le_bytes([bytes[6], bytes[7], bytes[8], bytes[9]]);
    let flags = bytes[10];
    let comp = bytes[11];
    if !(4000..=48000).contains(&rate) || size_in == 0 || size_out < size_in || (flags & !0x03) != 0
    {
        return false;
    }
    if comp == 1 || comp == 99 {
        return bytes.len() < 20
            || u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]])
                == aud::AUD_CHUNK_ID;
    }
    false
}

fn looks_like_mpeg_sync(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && bytes[0] == 0xFF
        && (bytes[1] & 0xE0) == 0xE0
        && (bytes[1] & 0x18) != 0x08
        && (bytes[1] & 0x06) != 0x00
        && (bytes[2] & 0xF0) != 0xF0
        && (bytes[2] & 0x0C) != 0x0C
}

/// Decode any supported audio container (`WAV`, `AUD`, `VOC`, `MP3`, `OGG`, `FLAC`) into `DecodedAudio`.
pub fn decode_audio_bytes(name: &str, bytes: &[u8]) -> AmeResult<DecodedAudio> {
    if bytes.is_empty() {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }

    // High-confidence container magic signatures
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return wav::decode_wav(bytes);
    }
    if bytes.len() >= 20 && &bytes[0..20] == b"Creative Voice File\x1a" {
        return voc::decode_voc(bytes);
    }
    if bytes.len() >= 4 && (&bytes[0..4] == b"OggS" || &bytes[0..4] == b"fLaC") {
        return extra::decode_with_symphonia(name, bytes);
    }
    if bytes.len() >= 10 && &bytes[0..3] == b"ID3" {
        return extra::decode_with_symphonia(name, bytes);
    }

    // Extension routing
    if let Some(dot) = name.rfind('.') {
        match name[dot + 1..].to_ascii_lowercase().as_str() {
            "wav" => return wav::decode_wav(bytes),
            "aud" => return aud::decode_aud(bytes),
            "voc" => return voc::decode_voc(bytes),
            "mp3" | "ogg" | "flac" => return extra::decode_with_symphonia(name, bytes),
            _ => {}
        }
    }

    // Structural fallback for extensionless / unresolved MIX entries
    if looks_like_aud_header(bytes) {
        return aud::decode_aud(bytes);
    }
    if looks_like_mpeg_sync(bytes) {
        return extra::decode_with_symphonia(name, bytes);
    }

    Err(AmeError::UnsupportedFormat(format!(
        "Unsupported or unrecognized audio format: '{name}'"
    )))
}

/// Inspect audio metadata and build a 160-bar normalized waveform preview.
pub fn inspect_audio_bytes(
    name: &str,
    bytes: &[u8],
    bag_extra: Option<(u64, u32, u32)>,
) -> AmeResult<AudioInfo> {
    let decoded = decode_audio_bytes(name, bytes)?;
    let ch = decoded.channels.max(1) as u64;
    let sample_frames = (decoded.samples_i16.len() as u64) / ch;
    let duration_ms = if decoded.sample_rate > 0 {
        sample_frames.saturating_mul(1000) / decoded.sample_rate as u64
    } else {
        0
    };

    let uncompressed_pcm_bytes = (decoded.samples_i16.len() as u64).saturating_mul(2);
    let compression_ratio =
        if decoded.is_compressed && decoded.container_size > 0 && uncompressed_pcm_bytes > 0 {
            Some(uncompressed_pcm_bytes as f32 / decoded.container_size as f32)
        } else {
            None
        };

    let waveform_peaks =
        build_waveform_peaks(&decoded.samples_i16, decoded.channels, DEFAULT_WAVEFORM_BARS);

    let (bag_offset, bag_flags, bag_chunk_size) = match bag_extra {
        Some((off, flg, csz)) => (Some(off), Some(flg), Some(csz)),
        None => (None, None, None),
    };

    Ok(AudioInfo {
        format: decoded.format,
        codec: decoded.codec,
        sample_rate: decoded.sample_rate,
        channels: decoded.channels,
        bits_per_sample: decoded.bits_per_sample,
        duration_ms,
        sample_frames,
        file_size: decoded.container_size,
        bitrate_kbps: decoded.bitrate_kbps,
        is_compressed: decoded.is_compressed,
        compression_ratio,
        chunk_count: decoded.chunk_count,
        block_align: decoded.block_align,
        bag_offset,
        bag_flags,
        bag_chunk_size,
        waveform_peaks,
        stream_url: None,
    })
}

/// Inspect audio metadata and build a 160-bar waveform preview from a seekable `BoundedAudioReader`
/// without loading multi-hundred-megabyte files (`WAV`, `OGG`, `MP3`, `FLAC`) into memory.
pub fn inspect_audio_reader(name: &str, mut reader: BoundedAudioReader) -> AmeResult<AudioInfo> {
    let total_len = reader.byte_len_u64();
    if total_len == 0 {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }

    let mut head = [0u8; 64];
    let head_len = reader.read(&mut head)?;
    reader.seek(SeekFrom::Start(0))?;
    let head_slice = &head[..head_len];

    if head_slice.len() >= 12 && &head_slice[0..4] == b"RIFF" && &head_slice[8..12] == b"WAVE" {
        return wav::inspect_wav_reader(&mut reader, total_len, DEFAULT_WAVEFORM_BARS);
    }
    if (head_slice.len() >= 4 && (&head_slice[0..4] == b"OggS" || &head_slice[0..4] == b"fLaC"))
        || (head_slice.len() >= 10 && &head_slice[0..3] == b"ID3")
    {
        return extra::inspect_with_symphonia_source(
            name,
            Box::new(reader),
            total_len,
            DEFAULT_WAVEFORM_BARS,
        );
    }

    if let Some(dot) = name.rfind('.') {
        match name[dot + 1..].to_ascii_lowercase().as_str() {
            "wav" => {
                return wav::inspect_wav_reader(&mut reader, total_len, DEFAULT_WAVEFORM_BARS);
            }
            "mp3" | "ogg" | "flac" => {
                return extra::inspect_with_symphonia_source(
                    name,
                    Box::new(reader),
                    total_len,
                    DEFAULT_WAVEFORM_BARS,
                );
            }
            _ => {}
        }
    }

    if looks_like_mpeg_sync(head_slice) && !looks_like_aud_header(head_slice) {
        return extra::inspect_with_symphonia_source(
            name,
            Box::new(reader),
            total_len,
            DEFAULT_WAVEFORM_BARS,
        );
    }

    // Legacy Westwood `.aud` / `.voc` fallback
    if total_len > 512 * 1024 * 1024 {
        return Err(AmeError::DecodeError(
            "Legacy AUD/VOC stream exceeds 512 MiB safety limit.".to_string(),
        ));
    }
    let mut bytes = Vec::with_capacity(total_len as usize);
    reader.read_to_end(&mut bytes)?;
    inspect_audio_bytes(name, &bytes, None)
}

/// Decode any supported audio stream from a `BoundedAudioReader` into `DecodedAudio` without
/// first reading the entire raw container into a secondary `Vec<u8>`.
pub fn decode_audio_reader(name: &str, mut reader: BoundedAudioReader) -> AmeResult<DecodedAudio> {
    let total_len = reader.byte_len_u64();
    if total_len == 0 {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }

    let mut head = [0u8; 64];
    let head_len = reader.read(&mut head)?;
    reader.seek(SeekFrom::Start(0))?;
    let head_slice = &head[..head_len];

    if head_slice.len() >= 12 && &head_slice[0..4] == b"RIFF" && &head_slice[8..12] == b"WAVE" {
        return wav::decode_wav_reader(&mut reader, total_len);
    }
    if (head_slice.len() >= 4 && (&head_slice[0..4] == b"OggS" || &head_slice[0..4] == b"fLaC"))
        || (head_slice.len() >= 10 && &head_slice[0..3] == b"ID3")
    {
        return extra::decode_with_symphonia_source(name, Box::new(reader), total_len);
    }

    if let Some(dot) = name.rfind('.') {
        match name[dot + 1..].to_ascii_lowercase().as_str() {
            "wav" => return wav::decode_wav_reader(&mut reader, total_len),
            "mp3" | "ogg" | "flac" => {
                return extra::decode_with_symphonia_source(name, Box::new(reader), total_len);
            }
            _ => {}
        }
    }

    if looks_like_mpeg_sync(head_slice) && !looks_like_aud_header(head_slice) {
        return extra::decode_with_symphonia_source(name, Box::new(reader), total_len);
    }

    if total_len > 512 * 1024 * 1024 {
        return Err(AmeError::DecodeError(
            "Legacy AUD/VOC stream exceeds 512 MiB safety limit.".to_string(),
        ));
    }
    let mut bytes = Vec::with_capacity(total_len as usize);
    reader.read_to_end(&mut bytes)?;
    decode_audio_bytes(name, &bytes)
}

/// Decode any supported audio input into standard playable 16-bit PCM RIFF WAV bytes.
pub fn decode_audio_to_wav_pcm(name: &str, bytes: &[u8]) -> AmeResult<Vec<u8>> {
    let decoded = decode_audio_bytes(name, bytes)?;
    let (samples, channels) = if decoded.channels > 2 {
        (remix_channels_i16(&decoded.samples_i16, decoded.channels, 2), 2u16)
    } else {
        (decoded.samples_i16, decoded.channels.max(1))
    };
    Ok(wav::encode_wav_pcm16(&samples, decoded.sample_rate, channels))
}

/// Decode any supported audio stream from a `BoundedAudioReader` into playable 16-bit PCM RIFF WAV bytes.
pub fn decode_audio_to_wav_pcm_reader(name: &str, reader: BoundedAudioReader) -> AmeResult<Vec<u8>> {
    let decoded = decode_audio_reader(name, reader)?;
    let (samples, channels) = if decoded.channels > 2 {
        (remix_channels_i16(&decoded.samples_i16, decoded.channels, 2), 2u16)
    } else {
        (decoded.samples_i16, decoded.channels.max(1))
    };
    Ok(wav::encode_wav_pcm16(&samples, decoded.sample_rate, channels))
}

fn encode_converted_decoded_audio(
    decoded: DecodedAudio,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    target_sample_rate: Option<u32>,
) -> AmeResult<Vec<u8>> {
    let desired_channels: u16 = match channel_mode {
        AudioChannelMode::Keep => {
            if decoded.channels > 2 {
                2
            } else {
                decoded.channels.max(1)
            }
        }
        AudioChannelMode::Mono => 1,
        AudioChannelMode::Stereo => 2,
    };

    let mut samples = if desired_channels != decoded.channels {
        remix_channels_i16(&decoded.samples_i16, decoded.channels, desired_channels)
    } else {
        decoded.samples_i16
    };
    let channels = desired_channels;

    let mut sample_rate = decoded.sample_rate;
    if let Some(dst_rate) = target_sample_rate {
        if !(1000..=192_000).contains(&dst_rate) {
            return Err(AmeError::DecodeError(format!(
                "Target sample rate out of supported range (1000..=192000 Hz): {dst_rate}"
            )));
        }
        if dst_rate != sample_rate {
            samples = resample_interleaved_i16(&samples, channels, sample_rate, dst_rate);
            sample_rate = dst_rate;
        }
    }

    match output_format {
        AudioOutputFormat::WavPcm16 => Ok(wav::encode_wav_pcm16(&samples, sample_rate, channels)),
        AudioOutputFormat::WavImaAdpcm => {
            Ok(wav::encode_wav_ima_adpcm(&samples, sample_rate, channels))
        }
        AudioOutputFormat::AudImaAdpcm => {
            // Classic Westwood .aud requires 16-bit sample rate (<= 65535 Hz) and mono 16-bit IMA
            if sample_rate > u16::MAX as u32 {
                samples = resample_interleaved_i16(&samples, channels, sample_rate, 44100);
                sample_rate = 44100;
            }
            aud::encode_aud_ima(&samples, sample_rate, channels)
        }
    }
}

/// Convert audio bytes to `WavPcm16`, `WavImaAdpcm`, or `AudImaAdpcm` with optional channel remixing
/// and linear resampling.
pub fn convert_audio_bytes(
    name: &str,
    bytes: &[u8],
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    target_sample_rate: Option<u32>,
) -> AmeResult<Vec<u8>> {
    let decoded = decode_audio_bytes(name, bytes)?;
    encode_converted_decoded_audio(decoded, output_format, channel_mode, target_sample_rate)
}

/// Convert an audio stream directly from a `BoundedAudioReader` without buffering raw container bytes.
pub fn convert_audio_reader(
    name: &str,
    reader: BoundedAudioReader,
    output_format: AudioOutputFormat,
    channel_mode: AudioChannelMode,
    target_sample_rate: Option<u32>,
) -> AmeResult<Vec<u8>> {
    let decoded = decode_audio_reader(name, reader)?;
    encode_converted_decoded_audio(decoded, output_format, channel_mode, target_sample_rate)
}

/// Prepare raw `.bag` payload bytes and `.idx` metadata from any supported audio file.
pub fn prepare_bag_entry_payload(
    name: &str,
    bytes: &[u8],
    mode: BagCompressionMode,
) -> AmeResult<PreparedBagPayload> {
    if mode == BagCompressionMode::KeepOrIma {
        if let Some(fast) = wav::extract_wav_raw_bag_payload(bytes) {
            return Ok(fast);
        }
    }

    let decoded = decode_audio_bytes(name, bytes)?;
    let (samples, channels) = if decoded.channels > 2 {
        (remix_channels_i16(&decoded.samples_i16, decoded.channels, 2), 2u16)
    } else {
        (decoded.samples_i16, decoded.channels.max(1))
    };
    let stereo_bit: u32 = if channels == 2 { 1 } else { 0 };

    match mode {
        BagCompressionMode::Pcm16 => {
            let mut raw_data = Vec::with_capacity(samples.len().saturating_mul(2));
            for &s in &samples {
                raw_data.extend_from_slice(&s.to_le_bytes());
            }
            Ok(PreparedBagPayload {
                raw_data,
                sample_rate: decoded.sample_rate,
                flags: 4 | 2 | stereo_bit,
                chunk_size: 0,
            })
        }
        BagCompressionMode::ImaAdpcm | BagCompressionMode::KeepOrIma => {
            let block_align = 512usize * channels as usize;
            let raw_data = ima::encode_ima_adpcm_blocks(&samples, channels, block_align);
            Ok(PreparedBagPayload {
                raw_data,
                sample_rate: decoded.sample_rate,
                flags: 4 | 8 | stereo_bit,
                chunk_size: block_align as u32,
            })
        }
    }
}

/// Compute exact frame count of raw IMA-ADPCM blocks in a `.bag` entry.
fn ima_bag_sample_frames(size: u64, channels: u16, block_align: u64) -> u64 {
    let ch = channels.max(1) as u64;
    let header_bytes = 4 * ch;
    if block_align < header_bytes || size < header_bytes {
        return 0;
    }
    let full_blocks = size / block_align;
    let rem = size % block_align;
    let frames_per_block = ima::samples_per_ima_block(channels, block_align as usize) as u64;
    let rem_frames = if rem >= header_bytes {
        if ch == 1 {
            1 + (rem - 4) * 2
        } else {
            1 + ((rem - 8) / 8) * 8
        }
    } else {
        0
    };
    full_blocks
        .saturating_mul(frames_per_block)
        .saturating_add(rem_frames)
}

/// Wrap raw `.bag` sound bytes directly as a playable RIFF WAVE file (zero re-encoding).
pub fn wrap_bag_entry_as_wav(
    raw_data: &[u8],
    sample_rate: u32,
    flags: u32,
    chunk_size: u32,
) -> AmeResult<Vec<u8>> {
    if sample_rate == 0 {
        return Err(AmeError::DecodeError(
            "BAG sound entry specifies zero sample rate".to_string(),
        ));
    }

    let channels: u16 = if (flags & 0x01) != 0 { 2 } else { 1 };
    let is_ima = (flags & 0x08) != 0;
    let is_16bit = (flags & 0x02) != 0;

    if is_ima {
        let block_align = if chunk_size >= (4 * channels as u32) && chunk_size <= u16::MAX as u32 {
            chunk_size as u16
        } else {
            512 * channels
        };
        let frames =
            ima_bag_sample_frames(raw_data.len() as u64, channels, block_align as u64) as u32;
        Ok(wav::wrap_raw_ima_as_wav(
            raw_data,
            sample_rate,
            channels,
            block_align,
            frames,
        ))
    } else {
        let bits = if is_16bit { 16 } else { 8 };
        Ok(wav::wrap_raw_pcm_as_wav(
            raw_data,
            sample_rate,
            channels,
            bits,
        ))
    }
}

/// Decode a raw `.bag` sound entry directly into `DecodedAudio`.
#[allow(dead_code)]
pub fn decode_bag_entry_to_decoded(
    raw_data: &[u8],
    sample_rate: u32,
    flags: u32,
    chunk_size: u32,
) -> AmeResult<DecodedAudio> {
    let wav_bytes = wrap_bag_entry_as_wav(raw_data, sample_rate, flags, chunk_size)?;
    let mut decoded = wav::decode_wav(&wav_bytes)?;
    decoded.container_size = raw_data.len() as u64;
    Ok(decoded)
}

/// Fast O(1) duration estimate in milliseconds from `.idx` metadata alone (no `.bag` I/O).
pub fn estimate_bag_entry_duration_ms(
    size: u32,
    sample_rate: u32,
    flags: u32,
    chunk_size: u32,
) -> u64 {
    if size == 0 || sample_rate == 0 {
        return 0;
    }

    let channels: u16 = if (flags & 0x01) != 0 { 2 } else { 1 };
    let is_ima = (flags & 0x08) != 0;

    let total_frames = if is_ima {
        let block_align = if chunk_size >= (4 * channels as u32) {
            chunk_size as u64
        } else {
            512u64 * channels as u64
        };
        ima_bag_sample_frames(size as u64, channels, block_align)
    } else {
        let bytes_per_sample: u64 = if (flags & 0x02) != 0 { 2 } else { 1 };
        let frame_bytes = (channels as u64) * bytes_per_sample;
        (size as u64) / frame_bytes.max(1)
    };

    total_frames.saturating_mul(1000) / sample_rate as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_tone(frames: usize, channels: u16, rate: u32) -> Vec<i16> {
        let mut out = Vec::with_capacity(frames * channels as usize);
        for i in 0..frames {
            let t = i as f64 / rate as f64;
            let l = ((t * 440.0 * std::f64::consts::TAU).sin() * 18000.0) as i16;
            out.push(l);
            if channels == 2 {
                let r = ((t * 554.37 * std::f64::consts::TAU).sin() * 14000.0) as i16;
                out.push(r);
            }
        }
        out
    }

    #[test]
    fn remix_and_resample_behave_accurately() {
        // Mono -> Stereo -> Mono preserves values
        let mono = vec![1000i16, -2000, 3000, -4000];
        let stereo = remix_channels_i16(&mono, 1, 2);
        assert_eq!(stereo, vec![1000, 1000, -2000, -2000, 3000, 3000, -4000, -4000]);
        let back = remix_channels_i16(&stereo, 2, 1);
        assert_eq!(back, mono);

        // Resample 22050 -> 44100 doubles frame count cleanly
        let src = test_tone(1000, 2, 22050);
        let up = resample_interleaved_i16(&src, 2, 22050, 44100);
        assert_eq!(up.len(), 2000 * 2);

        // Waveform peaks normalized to 0.0..=1.0
        let peaks = build_waveform_peaks(&src, 2, 160);
        assert_eq!(peaks.len(), 160);
        assert!(peaks.iter().all(|&p| (0.0..=1.0).contains(&p)));
        assert!(peaks.iter().any(|&p| p > 0.4));
    }

    #[test]
    fn convert_audio_all_formats_and_inspect() {
        let pcm = test_tone(2205, 2, 22050); // 100 ms stereo
        let src_wav = wav::encode_wav_pcm16(&pcm, 22050, 2);

        let info = inspect_audio_bytes("tone.wav", &src_wav, None).expect("inspect wav");
        assert_eq!(info.format, "WAV");
        assert_eq!(info.sample_rate, 22050);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_ms, 100);
        assert_eq!(info.waveform_peaks.len(), 160);

        // Convert to WAV IMA-ADPCM mono at 11025 Hz
        let ima_wav = convert_audio_bytes(
            "tone.wav",
            &src_wav,
            AudioOutputFormat::WavImaAdpcm,
            AudioChannelMode::Mono,
            Some(11025),
        )
        .expect("convert wav ima");
        let dec_ima = decode_audio_bytes("out.wav", &ima_wav).expect("decode converted ima");
        assert_eq!(dec_ima.sample_rate, 11025);
        assert_eq!(dec_ima.channels, 1);
        assert!(dec_ima.is_compressed);

        // Convert to Westwood AUD IMA-ADPCM
        let aud_bytes = convert_audio_bytes(
            "tone.wav",
            &src_wav,
            AudioOutputFormat::AudImaAdpcm,
            AudioChannelMode::Keep,
            None,
        )
        .expect("convert aud");
        let dec_aud = decode_audio_bytes("out.aud", &aud_bytes).expect("decode aud");
        assert_eq!(dec_aud.format, "AUD");
        assert_eq!(dec_aud.channels, 1); // downmixed for Westwood .aud compatibility
        assert_eq!(dec_aud.sample_rate, 22050);

        // Playable PCM WAV decode helper
        let playable = decode_audio_to_wav_pcm("out.aud", &aud_bytes).expect("to wav pcm");
        assert_eq!(&playable[0..4], b"RIFF");
        assert_eq!(&playable[8..12], b"WAVE");
    }

    #[test]
    fn bag_payload_prepare_wrap_decode_and_duration_estimate() {
        let pcm = test_tone(22050, 2, 22050); // 1.000 sec stereo
        let src_wav = wav::encode_wav_pcm16(&pcm, 22050, 2);

        // PCM16 BAG path
        let pcm_bag =
            prepare_bag_entry_payload("sound.wav", &src_wav, BagCompressionMode::Pcm16)
                .expect("prepare pcm bag");
        assert_eq!(pcm_bag.flags, 4 | 2 | 1);
        assert_eq!(pcm_bag.chunk_size, 0);
        let dur_pcm = estimate_bag_entry_duration_ms(
            pcm_bag.raw_data.len() as u32,
            pcm_bag.sample_rate,
            pcm_bag.flags,
            pcm_bag.chunk_size,
        );
        assert_eq!(dur_pcm, 1000);
        let dec_pcm = decode_bag_entry_to_decoded(
            &pcm_bag.raw_data,
            pcm_bag.sample_rate,
            pcm_bag.flags,
            pcm_bag.chunk_size,
        )
        .expect("decode pcm bag");
        assert_eq!(dec_pcm.samples_i16, pcm);

        // IMA-ADPCM stereo BAG path
        let ima_bag =
            prepare_bag_entry_payload("sound.wav", &src_wav, BagCompressionMode::ImaAdpcm)
                .expect("prepare ima bag");
        assert_eq!(ima_bag.flags, 4 | 8 | 1);
        assert_eq!(ima_bag.chunk_size, 1024);
        let dur_ima = estimate_bag_entry_duration_ms(
            ima_bag.raw_data.len() as u32,
            ima_bag.sample_rate,
            ima_bag.flags,
            ima_bag.chunk_size,
        );
        assert!((995..=1005).contains(&dur_ima), "unexpected IMA duration estimate: {dur_ima} ms");

        let wrapped = wrap_bag_entry_as_wav(
            &ima_bag.raw_data,
            ima_bag.sample_rate,
            ima_bag.flags,
            ima_bag.chunk_size,
        )
        .expect("wrap ima bag");
        let dec_ima = decode_audio_bytes("wrapped.wav", &wrapped).expect("decode wrapped ima");
        assert_eq!(dec_ima.sample_rate, 22050);
        assert_eq!(dec_ima.channels, 2);
        assert!(dec_ima.samples_i16.len() >= pcm.len());
    }

    #[test]
    fn bounded_audio_reader_and_peak_fold_accumulator_handle_large_streams() {
        let mut fold = PeakFoldAccumulator::new();
        for f in 0..500_000usize {
            let amp = if (f / 5000) % 2 == 0 { 24_000 } else { 4_000 };
            fold.push_frame_peak(amp);
        }
        assert_eq!(fold.total_frames(), 500_000);
        let folded_peaks = fold.into_bars(DEFAULT_WAVEFORM_BARS);
        assert_eq!(folded_peaks.len(), DEFAULT_WAVEFORM_BARS);
        assert!(folded_peaks.iter().all(|&p| (0.0..=1.0).contains(&p)));
        assert!(folded_peaks.iter().any(|&p| p > 0.7));
        assert!(folded_peaks.iter().any(|&p| p < 0.2));

        // Embedded slice inside a larger file (simulating a MIX entry offset)
        let pcm = test_tone(44_100, 2, 44_100);
        let wav_bytes = wav::encode_wav_pcm16(&pcm, 44_100, 2);
        let tmp_path = std::env::temp_dir().join(format!(
            "ame_bounded_audio_test_{}.bin",
            std::process::id()
        ));
        let prefix = b"MIX_HEADER_PAD_1234567890";
        let suffix = b"TRAILING_ARCHIVE_ENTRIES";
        {
            use std::io::Write;
            let mut f = std::fs::File::create(&tmp_path).expect("create temp test file");
            f.write_all(prefix).unwrap();
            f.write_all(&wav_bytes).unwrap();
            f.write_all(suffix).unwrap();
        }

        let base_off = prefix.len() as u64;
        let slice_len = wav_bytes.len() as u64;

        let f_inspect = std::fs::File::open(&tmp_path).unwrap();
        let reader_inspect = BoundedAudioReader::new(f_inspect, base_off, slice_len).unwrap();
        let info_stream = inspect_audio_reader("embedded.wav", reader_inspect).expect("stream inspect");
        let info_mem = inspect_audio_bytes("embedded.wav", &wav_bytes, None).expect("mem inspect");
        assert_eq!(info_stream.format, "WAV");
        assert_eq!(info_stream.sample_rate, 44_100);
        assert_eq!(info_stream.channels, 2);
        assert_eq!(info_stream.sample_frames, info_mem.sample_frames);
        assert_eq!(info_stream.duration_ms, info_mem.duration_ms);
        assert_eq!(info_stream.waveform_peaks.len(), DEFAULT_WAVEFORM_BARS);

        let f_conv = std::fs::File::open(&tmp_path).unwrap();
        let reader_conv = BoundedAudioReader::new(f_conv, base_off, slice_len).unwrap();
        let converted = convert_audio_reader(
            "embedded.wav",
            reader_conv,
            AudioOutputFormat::WavImaAdpcm,
            AudioChannelMode::Mono,
            Some(22_050),
        )
        .expect("stream convert");
        let dec_conv = decode_audio_bytes("out.wav", &converted).expect("decode converted");
        assert_eq!(dec_conv.sample_rate, 22_050);
        assert_eq!(dec_conv.channels, 1);
        assert!(dec_conv.is_compressed);

        let _ = std::fs::remove_file(&tmp_path);
    }
}
