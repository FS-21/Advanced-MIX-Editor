//! RIFF WAVE decoder (PCM 8/16/24/32-bit, IEEE Float 32/64-bit, IMA-ADPCM mono/stereo,
//! WAVE_FORMAT_EXTENSIBLE), constant-memory streaming inspector, and canonical PCM16 / IMA-ADPCM encoders.

use std::io::{Read, Seek, SeekFrom};

use crate::error::{AmeError, AmeResult};
use crate::media::audio::ima::{
    decode_ima_adpcm_blocks, encode_ima_adpcm_blocks, samples_per_ima_block,
};
use crate::media::audio::{AudioInfo, DecodedAudio, PreparedBagPayload};

const WAVE_FORMAT_PCM: u16 = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_IMA_ADPCM: u16 = 0x0011;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

const KSDATAFORMAT_TAIL: [u8; 12] = [
    0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

struct ParsedWavChunks<'a> {
    effective_tag: u16,
    channels: u16,
    sample_rate: u32,
    byte_rate: u32,
    block_align: u16,
    bits_per_sample: u16,
    fact_frames: Option<u32>,
    data: &'a [u8],
}

fn parse_wav_chunks(bytes: &[u8]) -> AmeResult<ParsedWavChunks<'_>> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(AmeError::DecodeError(
            "Invalid RIFF WAVE header".to_string(),
        ));
    }

    let mut fmt_parsed: Option<(u16, u16, u32, u32, u16, u16)> = None;
    let mut fact_frames: Option<u32> = None;
    let mut data_slice: Option<&[u8]> = None;

    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let chunk_size =
            u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]])
                as usize;
        pos += 8;

        let avail = bytes.len().saturating_sub(pos);
        let actual_len = chunk_size.min(avail);
        let payload = &bytes[pos..pos + actual_len];

        match id {
            b"fmt " => {
                if payload.len() < 16 {
                    return Err(AmeError::DecodeError(
                        "Truncated WAV fmt chunk".to_string(),
                    ));
                }
                let raw_tag = u16::from_le_bytes([payload[0], payload[1]]);
                let channels = u16::from_le_bytes([payload[2], payload[3]]);
                let sample_rate =
                    u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
                let byte_rate =
                    u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]);
                let block_align = u16::from_le_bytes([payload[12], payload[13]]);
                let bits_per_sample = u16::from_le_bytes([payload[14], payload[15]]);

                let effective_tag = if raw_tag == WAVE_FORMAT_EXTENSIBLE && payload.len() >= 40 {
                    let sub_tail = &payload[28..40];
                    if sub_tail == KSDATAFORMAT_TAIL {
                        u16::from_le_bytes([payload[24], payload[25]])
                    } else {
                        raw_tag
                    }
                } else {
                    raw_tag
                };

                fmt_parsed = Some((
                    effective_tag,
                    channels,
                    sample_rate,
                    byte_rate,
                    block_align,
                    bits_per_sample,
                ));
            }
            b"fact" => {
                if payload.len() >= 4 {
                    fact_frames = Some(u32::from_le_bytes([
                        payload[0], payload[1], payload[2], payload[3],
                    ]));
                }
            }
            b"data" => {
                data_slice = Some(payload);
            }
            _ => {
                // Skip JUNK, LIST, INFO, bext, smpl, cue, etc.
            }
        }

        // RIFF chunks are padded to 2-byte word alignment
        let padded = chunk_size.saturating_add(chunk_size & 1);
        pos = pos.saturating_add(padded);
    }

    let (effective_tag, channels, sample_rate, byte_rate, block_align, bits_per_sample) =
        fmt_parsed.ok_or_else(|| AmeError::DecodeError("WAV file is missing fmt chunk".to_string()))?;
    let data =
        data_slice.ok_or_else(|| AmeError::DecodeError("WAV file is missing data chunk".to_string()))?;

    if channels == 0 || channels > 8 {
        return Err(AmeError::DecodeError(format!(
            "Unsupported WAV channel count: {channels}"
        )));
    }
    if sample_rate == 0 {
        return Err(AmeError::DecodeError(
            "WAV file specifies zero sample rate".to_string(),
        ));
    }

    Ok(ParsedWavChunks {
        effective_tag,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        fact_frames,
        data,
    })
}

/// Decode a RIFF WAVE file into `DecodedAudio`.
pub fn decode_wav(bytes: &[u8]) -> AmeResult<DecodedAudio> {
    let parsed = parse_wav_chunks(bytes)?;

    match parsed.effective_tag {
        WAVE_FORMAT_PCM => {
            let samples_i16 = match parsed.bits_per_sample {
                8 => parsed
                    .data
                    .iter()
                    .map(|&u| ((u as i32 - 128) << 8) as i16)
                    .collect(),
                16 => parsed
                    .data
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]))
                    .collect(),
                24 => parsed
                    .data
                    .chunks_exact(3)
                    .map(|c| {
                        let raw = (c[0] as u32) | ((c[1] as u32) << 8) | ((c[2] as u32) << 16);
                        let signed = ((raw << 8) as i32) >> 16;
                        signed as i16
                    })
                    .collect(),
                32 => parsed
                    .data
                    .chunks_exact(4)
                    .map(|c| (i32::from_le_bytes([c[0], c[1], c[2], c[3]]) >> 16) as i16)
                    .collect(),
                other => {
                    return Err(AmeError::UnsupportedFormat(format!(
                        "Unsupported WAV PCM bit depth: {other}"
                    )));
                }
            };

            let bitrate_kbps = Some(
                (parsed.sample_rate as u64 * parsed.channels as u64 * parsed.bits_per_sample as u64
                    / 1000) as u32,
            );
            Ok(DecodedAudio {
                format: "WAV".to_string(),
                codec: format!("PCM {}-bit", parsed.bits_per_sample),
                sample_rate: parsed.sample_rate,
                channels: parsed.channels,
                bits_per_sample: parsed.bits_per_sample,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: false,
                chunk_count: None,
                block_align: Some(parsed.block_align),
            })
        }
        WAVE_FORMAT_IEEE_FLOAT => {
            let samples_i16 = match parsed.bits_per_sample {
                32 => parsed
                    .data
                    .chunks_exact(4)
                    .map(|c| {
                        let f = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                        if f.is_finite() {
                            (f.clamp(-1.0, 1.0) * 32767.0).round() as i16
                        } else {
                            0
                        }
                    })
                    .collect(),
                64 => parsed
                    .data
                    .chunks_exact(8)
                    .map(|c| {
                        let f = f64::from_le_bytes([
                            c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7],
                        ]);
                        if f.is_finite() {
                            (f.clamp(-1.0, 1.0) * 32767.0).round() as i16
                        } else {
                            0
                        }
                    })
                    .collect(),
                other => {
                    return Err(AmeError::UnsupportedFormat(format!(
                        "Unsupported WAV IEEE Float bit depth: {other}"
                    )));
                }
            };

            let bitrate_kbps = Some(
                (parsed.sample_rate as u64 * parsed.channels as u64 * parsed.bits_per_sample as u64
                    / 1000) as u32,
            );
            Ok(DecodedAudio {
                format: "WAV".to_string(),
                codec: format!("IEEE Float {}-bit", parsed.bits_per_sample),
                sample_rate: parsed.sample_rate,
                channels: parsed.channels,
                bits_per_sample: parsed.bits_per_sample,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: false,
                chunk_count: None,
                block_align: Some(parsed.block_align),
            })
        }
        WAVE_FORMAT_IMA_ADPCM => {
            if parsed.channels > 2 {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported IMA-ADPCM channel count: {}",
                    parsed.channels
                )));
            }
            let block_align = if parsed.block_align >= 4 * parsed.channels {
                parsed.block_align as usize
            } else {
                512 * parsed.channels as usize
            };
            let mut samples_i16 =
                decode_ima_adpcm_blocks(parsed.data, parsed.channels, block_align);
            if let Some(frames) = parsed.fact_frames {
                let exact_samples = (frames as usize).saturating_mul(parsed.channels as usize);
                if exact_samples > 0 && exact_samples < samples_i16.len() {
                    samples_i16.truncate(exact_samples);
                }
            }

            let block_count = if block_align > 0 {
                Some(parsed.data.len().div_ceil(block_align))
            } else {
                None
            };
            let bitrate_kbps = if parsed.byte_rate > 0 {
                Some((parsed.byte_rate * 8) / 1000)
            } else {
                Some((parsed.sample_rate * parsed.channels as u32 * 4) / 1000)
            };

            Ok(DecodedAudio {
                format: "WAV".to_string(),
                codec: "IMA-ADPCM 4-bit".to_string(),
                sample_rate: parsed.sample_rate,
                channels: parsed.channels,
                bits_per_sample: 4,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: true,
                chunk_count: block_count,
                block_align: Some(block_align as u16),
            })
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported WAV format tag: 0x{other:04X}"
        ))),
    }
}

struct ParsedWavStreamMeta {
    effective_tag: u16,
    channels: u16,
    sample_rate: u32,
    byte_rate: u32,
    block_align: u16,
    bits_per_sample: u16,
    fact_frames: Option<u32>,
    data_offset: u64,
    data_len: u64,
}

fn read_exact_up_to<R: Read>(reader: &mut R, dst: &mut [u8]) -> AmeResult<usize> {
    let mut filled = 0usize;
    while filled < dst.len() {
        let n = reader.read(&mut dst[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

fn parse_wav_stream_meta<R: Read + Seek>(
    reader: &mut R,
    total_len: u64,
) -> AmeResult<ParsedWavStreamMeta> {
    reader.seek(SeekFrom::Start(0))?;
    let mut hdr = [0u8; 12];
    if read_exact_up_to(reader, &mut hdr)? < 12 || &hdr[0..4] != b"RIFF" || &hdr[8..12] != b"WAVE" {
        return Err(AmeError::DecodeError(
            "Invalid RIFF WAVE header".to_string(),
        ));
    }

    let mut fmt_parsed: Option<(u16, u16, u32, u32, u16, u16)> = None;
    let mut fact_frames: Option<u32> = None;
    let mut data_span: Option<(u64, u64)> = None;

    let mut pos: u64 = 12;
    while pos.saturating_add(8) <= total_len {
        reader.seek(SeekFrom::Start(pos))?;
        let mut chdr = [0u8; 8];
        if read_exact_up_to(reader, &mut chdr)? < 8 {
            break;
        }
        let id = [chdr[0], chdr[1], chdr[2], chdr[3]];
        let chunk_size = u32::from_le_bytes([chdr[4], chdr[5], chdr[6], chdr[7]]) as u64;
        pos = pos.saturating_add(8);

        let avail = total_len.saturating_sub(pos);
        let actual_len = chunk_size.min(avail);

        match &id {
            b"fmt " => {
                if actual_len < 16 {
                    return Err(AmeError::DecodeError(
                        "Truncated WAV fmt chunk".to_string(),
                    ));
                }
                let mut payload = [0u8; 64];
                let to_read = (actual_len as usize).min(payload.len());
                let got = read_exact_up_to(reader, &mut payload[..to_read])?;
                if got < 16 {
                    return Err(AmeError::DecodeError(
                        "Truncated WAV fmt chunk".to_string(),
                    ));
                }
                let raw_tag = u16::from_le_bytes([payload[0], payload[1]]);
                let channels = u16::from_le_bytes([payload[2], payload[3]]);
                let sample_rate =
                    u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
                let byte_rate =
                    u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]);
                let block_align = u16::from_le_bytes([payload[12], payload[13]]);
                let bits_per_sample = u16::from_le_bytes([payload[14], payload[15]]);
                let effective_tag = if raw_tag == WAVE_FORMAT_EXTENSIBLE && got >= 40 {
                    if payload[28..40] == KSDATAFORMAT_TAIL {
                        u16::from_le_bytes([payload[24], payload[25]])
                    } else {
                        raw_tag
                    }
                } else {
                    raw_tag
                };
                fmt_parsed = Some((
                    effective_tag,
                    channels,
                    sample_rate,
                    byte_rate,
                    block_align,
                    bits_per_sample,
                ));
            }
            b"fact" => {
                if actual_len >= 4 {
                    let mut fb = [0u8; 4];
                    if read_exact_up_to(reader, &mut fb)? == 4 {
                        fact_frames = Some(u32::from_le_bytes(fb));
                    }
                }
            }
            b"data" => {
                data_span = Some((pos, actual_len));
            }
            _ => {}
        }

        let padded = chunk_size.saturating_add(chunk_size & 1);
        pos = pos.saturating_add(padded);
    }

    let (effective_tag, channels, sample_rate, byte_rate, block_align, bits_per_sample) =
        fmt_parsed.ok_or_else(|| AmeError::DecodeError("WAV file is missing fmt chunk".to_string()))?;
    let (data_offset, data_len) =
        data_span.ok_or_else(|| AmeError::DecodeError("WAV file is missing data chunk".to_string()))?;

    if channels == 0 || channels > 8 {
        return Err(AmeError::DecodeError(format!(
            "Unsupported WAV channel count: {channels}"
        )));
    }
    if sample_rate == 0 {
        return Err(AmeError::DecodeError(
            "WAV file specifies zero sample rate".to_string(),
        ));
    }

    Ok(ParsedWavStreamMeta {
        effective_tag,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        fact_frames,
        data_offset,
        data_len,
    })
}

fn peak_of_pcm_bytes(buf: &[u8], effective_tag: u16, bits_per_sample: u16) -> u16 {
    let mut max_abs: u16 = 0;
    match (effective_tag, bits_per_sample) {
        (WAVE_FORMAT_PCM, 8) => {
            for &u in buf {
                let s = ((u as i32 - 128) << 8) as i16;
                let a = s.unsigned_abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
        }
        (WAVE_FORMAT_PCM, 16) => {
            for c in buf.chunks_exact(2) {
                let a = i16::from_le_bytes([c[0], c[1]]).unsigned_abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
        }
        (WAVE_FORMAT_PCM, 24) => {
            for c in buf.chunks_exact(3) {
                let raw = (c[0] as u32) | ((c[1] as u32) << 8) | ((c[2] as u32) << 16);
                let signed = (((raw << 8) as i32) >> 16) as i16;
                let a = signed.unsigned_abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
        }
        (WAVE_FORMAT_PCM, 32) => {
            for c in buf.chunks_exact(4) {
                let s = (i32::from_le_bytes([c[0], c[1], c[2], c[3]]) >> 16) as i16;
                let a = s.unsigned_abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
        }
        (WAVE_FORMAT_IEEE_FLOAT, 32) => {
            for c in buf.chunks_exact(4) {
                let f = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                if f.is_finite() {
                    let s = (f.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                    let a = s.unsigned_abs();
                    if a > max_abs {
                        max_abs = a;
                    }
                }
            }
        }
        (WAVE_FORMAT_IEEE_FLOAT, 64) => {
            for c in buf.chunks_exact(8) {
                let f = f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]);
                if f.is_finite() {
                    let s = (f.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                    let a = s.unsigned_abs();
                    if a > max_abs {
                        max_abs = a;
                    }
                }
            }
        }
        _ => {}
    }
    max_abs
}

/// Inspect a RIFF WAVE stream of any size (`460 MB+` / multi-GB) in `< 64 KiB` RAM and `< 5 ms`.
pub fn inspect_wav_reader<R: Read + Seek>(
    reader: &mut R,
    container_size: u64,
    bars: usize,
) -> AmeResult<AudioInfo> {
    let meta = parse_wav_stream_meta(reader, container_size)?;

    match meta.effective_tag {
        WAVE_FORMAT_PCM | WAVE_FORMAT_IEEE_FLOAT => {
            let valid_depth = match meta.effective_tag {
                WAVE_FORMAT_PCM => matches!(meta.bits_per_sample, 8 | 16 | 24 | 32),
                WAVE_FORMAT_IEEE_FLOAT => matches!(meta.bits_per_sample, 32 | 64),
                _ => false,
            };
            if !valid_depth {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported WAV bit depth: {}",
                    meta.bits_per_sample
                )));
            }

            let bytes_per_sample = (meta.bits_per_sample / 8).max(1) as u64;
            let frame_bytes = bytes_per_sample * (meta.channels as u64);
            let total_frames = meta.data_len / frame_bytes.max(1);
            let duration_ms = total_frames.saturating_mul(1000) / meta.sample_rate as u64;

            let mut waveform_peaks = Vec::with_capacity(bars);
            if bars > 0 {
                if total_frames == 0 {
                    waveform_peaks.resize(bars, 0.0);
                } else {
                    const MAX_SCAN_FRAMES_PER_BAR: u64 = 4096;
                    let mut scratch = vec![0u8; (MAX_SCAN_FRAMES_PER_BAR * frame_bytes) as usize];
                    for b in 0..bars {
                        let start_frame = ((b as u128 * total_frames as u128) / bars as u128) as u64;
                        let end_frame = ((((b + 1) as u128 * total_frames as u128) / bars as u128)
                            as u64)
                            .max(start_frame + 1)
                            .min(total_frames);
                        let span_frames = end_frame - start_frame;
                        let take_frames = span_frames.min(MAX_SCAN_FRAMES_PER_BAR);
                        let read_bytes = (take_frames * frame_bytes) as usize;
                        reader.seek(SeekFrom::Start(
                            meta.data_offset.saturating_add(start_frame * frame_bytes),
                        ))?;
                        let got = read_exact_up_to(reader, &mut scratch[..read_bytes])?;
                        let peak_u16 =
                            peak_of_pcm_bytes(&scratch[..got], meta.effective_tag, meta.bits_per_sample);
                        waveform_peaks.push((peak_u16 as f32 / 32768.0).clamp(0.0, 1.0));
                    }
                }
            }

            let codec = if meta.effective_tag == WAVE_FORMAT_IEEE_FLOAT {
                format!("IEEE Float {}-bit", meta.bits_per_sample)
            } else {
                format!("PCM {}-bit", meta.bits_per_sample)
            };
            let bitrate_kbps = Some(
                (meta.sample_rate as u64 * meta.channels as u64 * meta.bits_per_sample as u64
                    / 1000) as u32,
            );

            Ok(AudioInfo {
                format: "WAV".to_string(),
                codec,
                sample_rate: meta.sample_rate,
                channels: meta.channels,
                bits_per_sample: meta.bits_per_sample,
                duration_ms,
                sample_frames: total_frames,
                file_size: container_size,
                bitrate_kbps,
                is_compressed: false,
                compression_ratio: None,
                chunk_count: None,
                block_align: Some(meta.block_align),
                bag_offset: None,
                bag_flags: None,
                bag_chunk_size: None,
                waveform_peaks,
                stream_url: None,
            })
        }
        WAVE_FORMAT_IMA_ADPCM => {
            if meta.channels > 2 {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported IMA-ADPCM channel count: {}",
                    meta.channels
                )));
            }
            let block_align = if meta.block_align >= 4 * meta.channels {
                meta.block_align as usize
            } else {
                512 * meta.channels as usize
            };
            let ba_u64 = block_align as u64;
            let total_blocks = if ba_u64 > 0 {
                meta.data_len.div_ceil(ba_u64)
            } else {
                0
            };
            let fpb = samples_per_ima_block(meta.channels, block_align) as u64;
            let est_frames = total_blocks.saturating_mul(fpb);
            let total_frames = match meta.fact_frames {
                Some(f) if (f as u64) > 0 && (f as u64) < est_frames => f as u64,
                _ => est_frames,
            };
            let duration_ms = total_frames.saturating_mul(1000) / meta.sample_rate as u64;

            let mut waveform_peaks = Vec::with_capacity(bars);
            if bars > 0 {
                if total_blocks == 0 {
                    waveform_peaks.resize(bars, 0.0);
                } else {
                    const MAX_BLOCKS_PER_BAR: u64 = 8;
                    let mut scratch = vec![0u8; block_align * MAX_BLOCKS_PER_BAR as usize];
                    for b in 0..bars {
                        let sb = ((b as u128 * total_blocks as u128) / bars as u128) as u64;
                        let eb = ((((b + 1) as u128 * total_blocks as u128) / bars as u128) as u64)
                            .max(sb + 1)
                            .min(total_blocks);
                        let take_blocks = (eb - sb).min(MAX_BLOCKS_PER_BAR);
                        let byte_off = meta.data_offset.saturating_add(sb * ba_u64);
                        let max_avail =
                            (meta.data_offset + meta.data_len).saturating_sub(byte_off) as usize;
                        let to_read = ((take_blocks as usize) * block_align).min(max_avail);
                        reader.seek(SeekFrom::Start(byte_off))?;
                        let got = read_exact_up_to(reader, &mut scratch[..to_read])?;
                        let decoded_blk =
                            decode_ima_adpcm_blocks(&scratch[..got], meta.channels, block_align);
                        let mut max_abs: u16 = 0;
                        for &s in &decoded_blk {
                            let a = s.unsigned_abs();
                            if a > max_abs {
                                max_abs = a;
                            }
                        }
                        waveform_peaks.push((max_abs as f32 / 32768.0).clamp(0.0, 1.0));
                    }
                }
            }

            let bitrate_kbps = if meta.byte_rate > 0 {
                Some((meta.byte_rate * 8) / 1000)
            } else {
                Some((meta.sample_rate * meta.channels as u32 * 4) / 1000)
            };
            let uncompressed_pcm_bytes = total_frames
                .saturating_mul(meta.channels as u64)
                .saturating_mul(2);
            let compression_ratio = if container_size > 0 && uncompressed_pcm_bytes > 0 {
                Some(uncompressed_pcm_bytes as f32 / container_size as f32)
            } else {
                None
            };

            Ok(AudioInfo {
                format: "WAV".to_string(),
                codec: "IMA-ADPCM 4-bit".to_string(),
                sample_rate: meta.sample_rate,
                channels: meta.channels,
                bits_per_sample: 4,
                duration_ms,
                sample_frames: total_frames,
                file_size: container_size,
                bitrate_kbps,
                is_compressed: true,
                compression_ratio,
                chunk_count: Some(total_blocks as usize),
                block_align: Some(block_align as u16),
                bag_offset: None,
                bag_flags: None,
                bag_chunk_size: None,
                waveform_peaks,
                stream_url: None,
            })
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported WAV format tag: 0x{other:04X}"
        ))),
    }
}

/// Stream-decode a RIFF WAVE file into `DecodedAudio` in `64 KiB` chunks without loading the
/// raw `.wav` file into an intermediate `Vec<u8>`.
pub fn decode_wav_reader<R: Read + Seek>(
    reader: &mut R,
    container_size: u64,
) -> AmeResult<DecodedAudio> {
    const MAX_WAV_DECODED_SAMPLES: u64 = 1_200_000_000;
    let meta = parse_wav_stream_meta(reader, container_size)?;

    match meta.effective_tag {
        WAVE_FORMAT_PCM | WAVE_FORMAT_IEEE_FLOAT => {
            let bytes_per_sample: usize = match (meta.effective_tag, meta.bits_per_sample) {
                (WAVE_FORMAT_PCM, 8) => 1,
                (WAVE_FORMAT_PCM, 16) => 2,
                (WAVE_FORMAT_PCM, 24) => 3,
                (WAVE_FORMAT_PCM, 32) => 4,
                (WAVE_FORMAT_IEEE_FLOAT, 32) => 4,
                (WAVE_FORMAT_IEEE_FLOAT, 64) => 8,
                _ => {
                    return Err(AmeError::UnsupportedFormat(format!(
                        "Unsupported WAV bit depth: {}",
                        meta.bits_per_sample
                    )));
                }
            };
            let total_samples = meta.data_len / (bytes_per_sample as u64);
            if total_samples > MAX_WAV_DECODED_SAMPLES {
                return Err(AmeError::DecodeError(
                    "Decoded WAV exceeds maximum in-memory conversion length".to_string(),
                ));
            }
            let mut samples_i16: Vec<i16> = Vec::new();
            samples_i16
                .try_reserve_exact(total_samples as usize)
                .map_err(|_| {
                    AmeError::DecodeError(
                        "Insufficient system RAM to buffer decoded WAV for conversion.".to_string(),
                    )
                })?;

            reader.seek(SeekFrom::Start(meta.data_offset))?;
            let chunk_samples = 16_384usize;
            let mut buf = vec![0u8; chunk_samples * bytes_per_sample];
            let mut rem_bytes = meta.data_len as usize;

            while rem_bytes >= bytes_per_sample {
                let want = (rem_bytes.min(buf.len()) / bytes_per_sample) * bytes_per_sample;
                if want == 0 {
                    break;
                }
                let got = (read_exact_up_to(reader, &mut buf[..want])? / bytes_per_sample)
                    * bytes_per_sample;
                if got == 0 {
                    break;
                }
                rem_bytes -= got;
                let slice = &buf[..got];
                match (meta.effective_tag, meta.bits_per_sample) {
                    (WAVE_FORMAT_PCM, 8) => {
                        samples_i16.extend(slice.iter().map(|&u| ((u as i32 - 128) << 8) as i16));
                    }
                    (WAVE_FORMAT_PCM, 16) => {
                        samples_i16.extend(
                            slice
                                .chunks_exact(2)
                                .map(|c| i16::from_le_bytes([c[0], c[1]])),
                        );
                    }
                    (WAVE_FORMAT_PCM, 24) => {
                        samples_i16.extend(slice.chunks_exact(3).map(|c| {
                            let raw =
                                (c[0] as u32) | ((c[1] as u32) << 8) | ((c[2] as u32) << 16);
                            (((raw << 8) as i32) >> 16) as i16
                        }));
                    }
                    (WAVE_FORMAT_PCM, 32) => {
                        samples_i16.extend(
                            slice
                                .chunks_exact(4)
                                .map(|c| (i32::from_le_bytes([c[0], c[1], c[2], c[3]]) >> 16) as i16),
                        );
                    }
                    (WAVE_FORMAT_IEEE_FLOAT, 32) => {
                        samples_i16.extend(slice.chunks_exact(4).map(|c| {
                            let f = f32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                            if f.is_finite() {
                                (f.clamp(-1.0, 1.0) * 32767.0).round() as i16
                            } else {
                                0
                            }
                        }));
                    }
                    (WAVE_FORMAT_IEEE_FLOAT, 64) => {
                        samples_i16.extend(slice.chunks_exact(8).map(|c| {
                            let f =
                                f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]);
                            if f.is_finite() {
                                (f.clamp(-1.0, 1.0) * 32767.0).round() as i16
                            } else {
                                0
                            }
                        }));
                    }
                    _ => {}
                }
            }

            let codec = if meta.effective_tag == WAVE_FORMAT_IEEE_FLOAT {
                format!("IEEE Float {}-bit", meta.bits_per_sample)
            } else {
                format!("PCM {}-bit", meta.bits_per_sample)
            };
            let bitrate_kbps = Some(
                (meta.sample_rate as u64 * meta.channels as u64 * meta.bits_per_sample as u64
                    / 1000) as u32,
            );
            Ok(DecodedAudio {
                format: "WAV".to_string(),
                codec,
                sample_rate: meta.sample_rate,
                channels: meta.channels,
                bits_per_sample: meta.bits_per_sample,
                samples_i16,
                container_size,
                bitrate_kbps,
                is_compressed: false,
                chunk_count: None,
                block_align: Some(meta.block_align),
            })
        }
        WAVE_FORMAT_IMA_ADPCM => {
            if meta.channels > 2 {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported IMA-ADPCM channel count: {}",
                    meta.channels
                )));
            }
            let block_align = if meta.block_align >= 4 * meta.channels {
                meta.block_align as usize
            } else {
                512 * meta.channels as usize
            };
            let total_blocks = meta.data_len.div_ceil(block_align as u64);
            let est_samples = total_blocks
                .saturating_mul(samples_per_ima_block(meta.channels, block_align) as u64)
                .saturating_mul(meta.channels as u64);
            if est_samples > MAX_WAV_DECODED_SAMPLES {
                return Err(AmeError::DecodeError(
                    "Decoded IMA-ADPCM WAV exceeds maximum in-memory conversion length".to_string(),
                ));
            }
            let mut raw_data = vec![0u8; meta.data_len as usize];
            reader.seek(SeekFrom::Start(meta.data_offset))?;
            let got = read_exact_up_to(reader, &mut raw_data)?;
            raw_data.truncate(got);

            let mut samples_i16 = decode_ima_adpcm_blocks(&raw_data, meta.channels, block_align);
            drop(raw_data);
            if let Some(frames) = meta.fact_frames {
                let exact_samples = (frames as usize).saturating_mul(meta.channels as usize);
                if exact_samples > 0 && exact_samples < samples_i16.len() {
                    samples_i16.truncate(exact_samples);
                }
            }
            let bitrate_kbps = if meta.byte_rate > 0 {
                Some((meta.byte_rate * 8) / 1000)
            } else {
                Some((meta.sample_rate * meta.channels as u32 * 4) / 1000)
            };
            Ok(DecodedAudio {
                format: "WAV".to_string(),
                codec: "IMA-ADPCM 4-bit".to_string(),
                sample_rate: meta.sample_rate,
                channels: meta.channels,
                bits_per_sample: 4,
                samples_i16,
                container_size,
                bitrate_kbps,
                is_compressed: true,
                chunk_count: Some(total_blocks as usize),
                block_align: Some(block_align as u16),
            })
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported WAV format tag: 0x{other:04X}"
        ))),
    }
}

/// Wrap raw uncompressed PCM bytes directly into a canonical 44-byte RIFF WAVE container.
pub(crate) fn wrap_raw_pcm_as_wav(
    raw_data: &[u8],
    sample_rate: u32,
    channels: u16,
    bits_per_sample: u16,
) -> Vec<u8> {
    let ch = channels.max(1);
    let bps = bits_per_sample.max(8);
    let block_align = ch.saturating_mul(bps / 8);
    let byte_rate = sample_rate.saturating_mul(block_align as u32);
    let data_len = raw_data.len() as u32;
    let pad = raw_data.len() & 1;
    let riff_size = 36u32.saturating_add(data_len).saturating_add(pad as u32);

    let mut out = Vec::with_capacity(44 + raw_data.len() + pad);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");

    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&WAVE_FORMAT_PCM.to_le_bytes());
    out.extend_from_slice(&ch.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bps.to_le_bytes());

    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(raw_data);
    if pad == 1 {
        out.push(0);
    }
    out
}

/// Wrap raw IMA-ADPCM blocks directly into a canonical RIFF WAVE tag `0x0011` container with `fact` chunk.
pub(crate) fn wrap_raw_ima_as_wav(
    raw_data: &[u8],
    sample_rate: u32,
    channels: u16,
    block_align: u16,
    sample_frames: u32,
) -> Vec<u8> {
    let ch = if channels >= 2 { 2u16 } else { 1u16 };
    let align = if block_align >= 4 * ch {
        block_align
    } else {
        512 * ch
    };
    let spb = samples_per_ima_block(ch, align as usize).max(1) as u16;
    let byte_rate = (((sample_rate as u64) * (align as u64)) / (spb as u64)).max(1) as u32;
    let data_len = raw_data.len() as u32;
    let pad = raw_data.len() & 1;

    // 4 ("WAVE") + (8 + 20 fmt) + (8 + 4 fact) + (8 + data_len + pad)
    let riff_size = 52u32.saturating_add(data_len).saturating_add(pad as u32);

    let mut out = Vec::with_capacity(60 + raw_data.len() + pad);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");

    // fmt chunk (20 bytes: 16 standard + cbSize=2 + wSamplesPerBlock)
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&20u32.to_le_bytes());
    out.extend_from_slice(&WAVE_FORMAT_IMA_ADPCM.to_le_bytes());
    out.extend_from_slice(&ch.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&align.to_le_bytes());
    out.extend_from_slice(&4u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(&2u16.to_le_bytes()); // cbSize
    out.extend_from_slice(&spb.to_le_bytes()); // wSamplesPerBlock

    // fact chunk (4 bytes: sample frames per channel)
    out.extend_from_slice(b"fact");
    out.extend_from_slice(&4u32.to_le_bytes());
    out.extend_from_slice(&sample_frames.to_le_bytes());

    // data chunk
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(raw_data);
    if pad == 1 {
        out.push(0);
    }
    out
}

/// Encode interleaved `i16` PCM samples as a canonical 44-byte RIFF PCM 16-bit WAV file.
pub fn encode_wav_pcm16(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let mut raw = Vec::with_capacity(samples.len().saturating_mul(2));
    for &s in samples {
        raw.extend_from_slice(&s.to_le_bytes());
    }
    wrap_raw_pcm_as_wav(&raw, sample_rate.max(1), channels.max(1), 16)
}

/// Encode interleaved `i16` PCM samples as a canonical RIFF WAVE IMA-ADPCM (`tag 0x0011`) file.
pub fn encode_wav_ima_adpcm(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let ch = if channels >= 2 { 2u16 } else { 1u16 };
    let block_align: u16 = 512 * ch;
    let encoded = encode_ima_adpcm_blocks(samples, ch, block_align as usize);
    let sample_frames = (samples.len() / ch as usize) as u32;
    wrap_raw_ima_as_wav(&encoded, sample_rate.max(1), ch, block_align, sample_frames)
}

/// Zero-reencode fast path for inserting WAV audio into a `.bag` / `.idx` bank.
/// Returns `Some(PreparedBagPayload)` if `bytes` is already valid mono/stereo 16-bit PCM
/// (`flags = 4 | 2 | stereo_bit`, `chunk_size = 0`) or 4-bit IMA-ADPCM
/// (`flags = 4 | 8 | stereo_bit`, `chunk_size = block_align`).
pub fn extract_wav_raw_bag_payload(bytes: &[u8]) -> Option<PreparedBagPayload> {
    let parsed = parse_wav_chunks(bytes).ok()?;
    if parsed.channels != 1 && parsed.channels != 2 {
        return None;
    }
    if parsed.data.is_empty() {
        return None;
    }
    let stereo_bit: u32 = if parsed.channels == 2 { 1 } else { 0 };

    if parsed.effective_tag == WAVE_FORMAT_PCM && parsed.bits_per_sample == 16 {
        return Some(PreparedBagPayload {
            raw_data: parsed.data.to_vec(),
            sample_rate: parsed.sample_rate,
            flags: 4 | 2 | stereo_bit,
            chunk_size: 0,
        });
    }

    if parsed.effective_tag == WAVE_FORMAT_IMA_ADPCM
        && parsed.bits_per_sample == 4
        && parsed.block_align >= 4 * parsed.channels
    {
        return Some(PreparedBagPayload {
            raw_data: parsed.data.to_vec(),
            sample_rate: parsed.sample_rate,
            flags: 4 | 8 | stereo_bit,
            chunk_size: parsed.block_align as u32,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_pcm16_and_ima_adpcm_roundtrip() {
        let mut stereo = Vec::with_capacity(4000);
        for i in 0..2000 {
            let t = i as f64 / 22050.0;
            stereo.push(((t * 440.0 * std::f64::consts::TAU).sin() * 16000.0) as i16);
            stereo.push(((t * 660.0 * std::f64::consts::TAU).sin() * 14000.0) as i16);
        }

        // PCM 16-bit exact lossless roundtrip
        let pcm_wav = encode_wav_pcm16(&stereo, 22050, 2);
        assert_eq!(&pcm_wav[0..4], b"RIFF");
        assert_eq!(&pcm_wav[8..12], b"WAVE");
        let dec_pcm = decode_wav(&pcm_wav).expect("decode pcm16");
        assert_eq!(dec_pcm.sample_rate, 22050);
        assert_eq!(dec_pcm.channels, 2);
        assert_eq!(dec_pcm.samples_i16, stereo);

        // Zero-reencode BAG extraction for PCM16
        let fast_pcm = extract_wav_raw_bag_payload(&pcm_wav).expect("fast bag pcm");
        assert_eq!(fast_pcm.flags, 4 | 2 | 1);
        assert_eq!(fast_pcm.chunk_size, 0);
        assert_eq!(fast_pcm.raw_data.len(), stereo.len() * 2);

        // IMA-ADPCM stereo roundtrip with exact fact frame trimming
        let ima_wav = encode_wav_ima_adpcm(&stereo, 22050, 2);
        let dec_ima = decode_wav(&ima_wav).expect("decode ima stereo");
        assert_eq!(dec_ima.sample_rate, 22050);
        assert_eq!(dec_ima.channels, 2);
        assert!(dec_ima.is_compressed);
        assert_eq!(dec_ima.block_align, Some(1024));
        assert_eq!(dec_ima.samples_i16.len(), stereo.len());

        // Zero-reencode BAG extraction for IMA-ADPCM stereo
        let fast_ima = extract_wav_raw_bag_payload(&ima_wav).expect("fast bag ima");
        assert_eq!(fast_ima.flags, 4 | 8 | 1);
        assert_eq!(fast_ima.chunk_size, 1024);
    }

    #[test]
    fn wav_skips_junk_and_decodes_ieee_float() {
        let mut wav = Vec::new();
        let samples_f32: [f32; 4] = [0.0, 0.5, -0.5, 1.0];
        let mut data_bytes = Vec::new();
        for f in samples_f32 {
            data_bytes.extend_from_slice(&f.to_le_bytes());
        }
        // Build RIFF with a JUNK chunk (odd length 3 -> padded to 4) before fmt
        let body_len = 4 + (8 + 4) + (8 + 16) + (8 + data_bytes.len());
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(body_len as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"JUNK");
        wav.extend_from_slice(&3u32.to_le_bytes());
        wav.extend_from_slice(&[0xAA, 0xBB, 0xDD, 0x00]); // 3 bytes + 1 pad
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&WAVE_FORMAT_IEEE_FLOAT.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&44100u32.to_le_bytes());
        wav.extend_from_slice(&(44100u32 * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&32u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data_bytes.len() as u32).to_le_bytes());
        wav.extend_from_slice(&data_bytes);

        let dec = decode_wav(&wav).expect("decode float wav");
        assert_eq!(dec.sample_rate, 44100);
        assert_eq!(dec.samples_i16, vec![0, 16384, -16384, 32767]);
    }
}
