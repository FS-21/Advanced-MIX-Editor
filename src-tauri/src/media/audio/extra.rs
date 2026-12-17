//! Symphonia-backed decoder and streaming inspector for MP3, OGG Vorbis, and FLAC audio files.

use std::io::Cursor;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{
    CodecType, DecoderOptions, CODEC_TYPE_FLAC, CODEC_TYPE_MP1, CODEC_TYPE_MP2, CODEC_TYPE_MP3,
    CODEC_TYPE_NULL, CODEC_TYPE_VORBIS,
};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;

use crate::error::{AmeError, AmeResult};
use crate::media::audio::{AudioInfo, DecodedAudio, PeakFoldAccumulator};

/// Upper bound for full in-RAM PCM sample vector allocation during full-file format conversion
/// (`1.2e9` interleaved `i16` samples = ~3.47 hours @ 48 kHz stereo or ~15.1 hours @ 22.05 kHz mono).
/// Note: `inspect_with_symphonia_source` does NOT buffer samples and has NO duration limit.
const MAX_CONVERT_DECODED_SAMPLES: usize = 1_200_000_000;

fn symphonia_labels(codec_type: CodecType) -> (&'static str, &'static str) {
    match codec_type {
        CODEC_TYPE_MP1 | CODEC_TYPE_MP2 | CODEC_TYPE_MP3 => ("MP3", "MP3"),
        CODEC_TYPE_VORBIS => ("OGG", "Vorbis"),
        CODEC_TYPE_FLAC => ("FLAC", "FLAC"),
        _ => ("AUDIO", "Compressed Audio"),
    }
}

fn build_hint(name: &str) -> Hint {
    let mut hint = Hint::new();
    if let Some(dot) = name.rfind('.') {
        let ext = name[dot + 1..].to_ascii_lowercase();
        if matches!(ext.as_str(), "mp3" | "ogg" | "flac") {
            hint.with_extension(&ext);
        }
    }
    hint
}

/// Decode MP3, OGG Vorbis, or FLAC audio bytes into interleaved `i16` PCM via `symphonia`.
pub fn decode_with_symphonia(name: &str, bytes: &[u8]) -> AmeResult<DecodedAudio> {
    if bytes.is_empty() {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }
    let len = bytes.len() as u64;
    decode_with_symphonia_source(name, Box::new(Cursor::new(bytes.to_vec())), len)
}

/// Stream-decode MP3, OGG Vorbis, or FLAC from any seekable `MediaSource` into `DecodedAudio`.
pub fn decode_with_symphonia_source(
    name: &str,
    source: Box<dyn MediaSource>,
    container_size: u64,
) -> AmeResult<DecodedAudio> {
    if container_size == 0 {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }

    let hint = build_hint(name);
    let mss = MediaSourceStream::new(source, Default::default());

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| AmeError::DecodeError(format!("Failed to probe audio container: {e}")))?;

    let mut format_reader = probed.format;

    let track = format_reader
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| AmeError::DecodeError("No supported audio track found".to_string()))?;

    let track_id = track.id;
    let codec_type = track.codec_params.codec;
    let mut sample_rate = track.codec_params.sample_rate.unwrap_or(0);
    let mut channels = track
        .codec_params
        .channels
        .map(|c| c.count() as u16)
        .unwrap_or(0);
    let bits_per_sample = track.codec_params.bits_per_sample.unwrap_or(16) as u16;
    let est_frames = track.codec_params.n_frames.unwrap_or(0);

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| AmeError::UnsupportedFormat(format!("Unsupported audio codec: {e}")))?;

    let init_cap = (est_frames.saturating_mul(channels.max(1) as u64) as usize).min(16_000_000);
    let mut samples_i16: Vec<i16> = Vec::with_capacity(init_cap);
    let mut sample_buf: Option<SampleBuffer<i16>> = None;

    loop {
        let packet = match format_reader.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                if !samples_i16.is_empty() {
                    break;
                }
                return Err(AmeError::DecodeError(format!("Audio packet error: {e}")));
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded_buf) => {
                let spec = *decoded_buf.spec();
                if sample_rate == 0 {
                    sample_rate = spec.rate;
                }
                if channels == 0 {
                    channels = spec.channels.count() as u16;
                }
                let needed_cap = decoded_buf
                    .capacity()
                    .saturating_mul(spec.channels.count().max(1));
                let buf = match sample_buf.as_mut() {
                    Some(b) if b.capacity() >= needed_cap => b,
                    _ => {
                        sample_buf =
                            Some(SampleBuffer::<i16>::new(decoded_buf.capacity() as u64, spec));
                        sample_buf.as_mut().expect("sample buffer initialized")
                    }
                };
                buf.copy_interleaved_ref(decoded_buf);
                let slice = buf.samples();
                let next_total = samples_i16.len().saturating_add(slice.len());
                if next_total > MAX_CONVERT_DECODED_SAMPLES {
                    return Err(AmeError::DecodeError(
                        "Decoded audio exceeds maximum in-memory conversion length".to_string(),
                    ));
                }
                if samples_i16.capacity() < next_total {
                    samples_i16
                        .try_reserve(slice.len().max(65_536))
                        .map_err(|_| {
                            AmeError::DecodeError(
                                "Insufficient system RAM to buffer decoded audio for conversion."
                                    .to_string(),
                            )
                        })?;
                }
                samples_i16.extend_from_slice(slice);
            }
            Err(SymphoniaError::DecodeError(_)) => {
                continue;
            }
            Err(SymphoniaError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => {
                if !samples_i16.is_empty() {
                    break;
                }
                return Err(AmeError::DecodeError(format!("Audio decode error: {e}")));
            }
        }
    }

    if sample_rate == 0 || channels == 0 {
        return Err(AmeError::DecodeError(
            "Unable to determine audio sample rate or channel count".to_string(),
        ));
    }

    let (format_label, codec_label) = symphonia_labels(codec_type);
    let bitrate_kbps = if !samples_i16.is_empty() {
        let frames = samples_i16.len() as f64 / channels as f64;
        let secs = frames / sample_rate as f64;
        if secs > 0.0 {
            Some(((container_size as f64 * 8.0) / secs / 1000.0).round() as u32)
        } else {
            None
        }
    } else {
        None
    };

    Ok(DecodedAudio {
        format: format_label.to_string(),
        codec: codec_label.to_string(),
        sample_rate,
        channels,
        bits_per_sample,
        samples_i16,
        container_size,
        bitrate_kbps,
        is_compressed: true,
        chunk_count: None,
        block_align: None,
    })
}

/// Inspect MP3, OGG Vorbis, or FLAC of arbitrary duration/size in constant (`< 64 KiB`) memory:
/// - For clips longer than 90s with known `n_frames`, probes `bars` evenly-spaced seek points (`< 35 ms`).
/// - For shorter clips or unindexed streams, folds decoded packet peaks into `PeakFoldAccumulator` (`8 KiB`).
pub fn inspect_with_symphonia_source(
    name: &str,
    source: Box<dyn MediaSource>,
    container_size: u64,
    bars: usize,
) -> AmeResult<AudioInfo> {
    if container_size == 0 {
        return Err(AmeError::DecodeError("Audio file is empty".to_string()));
    }

    let hint = build_hint(name);
    let mss = MediaSourceStream::new(source, Default::default());

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| AmeError::DecodeError(format!("Failed to probe audio container: {e}")))?;

    let mut format_reader = probed.format;

    let track = format_reader
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| AmeError::DecodeError("No supported audio track found".to_string()))?;

    let track_id = track.id;
    let codec_type = track.codec_params.codec;
    let mut sample_rate = track.codec_params.sample_rate.unwrap_or(0);
    let mut channels = track
        .codec_params
        .channels
        .map(|c| c.count() as u16)
        .unwrap_or(0);
    let bits_per_sample = track.codec_params.bits_per_sample.unwrap_or(16) as u16;
    let known_n_frames = track.codec_params.n_frames;

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| AmeError::UnsupportedFormat(format!("Unsupported audio codec: {e}")))?;

    let mut sample_buf: Option<SampleBuffer<i16>> = None;

    // Fast seek-probe path for long audio (> 90 seconds) when container reports total frame count
    if let Some(total_frames) = known_n_frames {
        if sample_rate > 0
            && bars > 0
            && total_frames > (sample_rate as u64).saturating_mul(90)
        {
            let total_secs = total_frames as f64 / sample_rate as f64;
            let mut peaks = vec![0.0f32; bars];
            let mut seek_supported = true;

            for b in 0..bars {
                let target_sec = ((b as f64 + 0.2) / bars as f64) * total_secs;
                if b > 0 {
                    if format_reader
                        .seek(
                            SeekMode::Coarse,
                            SeekTo::Time {
                                time: Time::from(target_sec.max(0.0)),
                                track_id: Some(track_id),
                            },
                        )
                        .is_err()
                    {
                        if b == 1 {
                            seek_supported = false;
                        }
                        break;
                    }
                    decoder.reset();
                }

                let mut decoded_packets = 0usize;
                let mut guard_packets = 0usize;
                let mut bar_max: u16 = 0;

                while decoded_packets < 2 && guard_packets < 16 {
                    guard_packets += 1;
                    let pkt = match format_reader.next_packet() {
                        Ok(p) => p,
                        Err(SymphoniaError::ResetRequired) => {
                            decoder.reset();
                            continue;
                        }
                        Err(_) => break,
                    };
                    if pkt.track_id() != track_id {
                        continue;
                    }
                    if let Ok(decoded_buf) = decoder.decode(&pkt) {
                        let spec = *decoded_buf.spec();
                        if channels == 0 {
                            channels = spec.channels.count() as u16;
                        }
                        let needed_cap = decoded_buf
                            .capacity()
                            .saturating_mul(spec.channels.count().max(1));
                        let buf = match sample_buf.as_mut() {
                            Some(sb) if sb.capacity() >= needed_cap => sb,
                            _ => {
                                sample_buf = Some(SampleBuffer::<i16>::new(
                                    decoded_buf.capacity() as u64,
                                    spec,
                                ));
                                sample_buf.as_mut().expect("sample buffer initialized")
                            }
                        };
                        buf.copy_interleaved_ref(decoded_buf);
                        for &s in buf.samples() {
                            let a = s.unsigned_abs();
                            if a > bar_max {
                                bar_max = a;
                            }
                        }
                        decoded_packets += 1;
                    }
                }
                peaks[b] = (bar_max as f32 / 32768.0).clamp(0.0, 1.0);
            }

            if seek_supported && channels > 0 {
                return Ok(build_symphonia_audio_info(
                    codec_type,
                    sample_rate,
                    channels,
                    bits_per_sample,
                    total_frames,
                    container_size,
                    peaks,
                ));
            }

            // Rewind to beginning if seek failed on probe 1
            let _ = format_reader.seek(
                SeekMode::Coarse,
                SeekTo::Time {
                    time: Time::from(0.0),
                    track_id: Some(track_id),
                },
            );
            decoder.reset();
        }
    }

    // Constant-memory (`8 KiB`) full-pass streaming peak folding (unlimited duration)
    let mut fold = PeakFoldAccumulator::new();
    loop {
        let packet = match format_reader.next_packet() {
            Ok(pkt) => pkt,
            Err(SymphoniaError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                if fold.total_frames() > 0 {
                    break;
                }
                return Err(AmeError::DecodeError(format!("Audio packet error: {e}")));
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded_buf) => {
                let spec = *decoded_buf.spec();
                if sample_rate == 0 {
                    sample_rate = spec.rate;
                }
                if channels == 0 {
                    channels = spec.channels.count() as u16;
                }
                let ch_usize = spec.channels.count().max(1);
                let needed_cap = decoded_buf.capacity().saturating_mul(ch_usize);
                let buf = match sample_buf.as_mut() {
                    Some(b) if b.capacity() >= needed_cap => b,
                    _ => {
                        sample_buf =
                            Some(SampleBuffer::<i16>::new(decoded_buf.capacity() as u64, spec));
                        sample_buf.as_mut().expect("sample buffer initialized")
                    }
                };
                buf.copy_interleaved_ref(decoded_buf);
                fold.push_interleaved_i16(buf.samples(), ch_usize);
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(SymphoniaError::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => {
                if fold.total_frames() > 0 {
                    break;
                }
                return Err(AmeError::DecodeError(format!("Audio decode error: {e}")));
            }
        }
    }

    if sample_rate == 0 || channels == 0 {
        return Err(AmeError::DecodeError(
            "Unable to determine audio sample rate or channel count".to_string(),
        ));
    }

    let sample_frames = fold.total_frames().max(known_n_frames.unwrap_or(0));
    let peaks = fold.into_bars(bars);
    Ok(build_symphonia_audio_info(
        codec_type,
        sample_rate,
        channels,
        bits_per_sample,
        sample_frames,
        container_size,
        peaks,
    ))
}

fn build_symphonia_audio_info(
    codec_type: CodecType,
    sample_rate: u32,
    channels: u16,
    bits_per_sample: u16,
    sample_frames: u64,
    container_size: u64,
    waveform_peaks: Vec<f32>,
) -> AudioInfo {
    let (format_label, codec_label) = symphonia_labels(codec_type);
    let duration_ms = if sample_rate > 0 {
        sample_frames.saturating_mul(1000) / sample_rate as u64
    } else {
        0
    };
    let bitrate_kbps = if sample_frames > 0 && sample_rate > 0 {
        let secs = sample_frames as f64 / sample_rate as f64;
        if secs > 0.0 {
            Some(((container_size as f64 * 8.0) / secs / 1000.0).round() as u32)
        } else {
            None
        }
    } else {
        None
    };
    let uncompressed_pcm_bytes = sample_frames
        .saturating_mul(channels.max(1) as u64)
        .saturating_mul(2);
    let compression_ratio = if container_size > 0 && uncompressed_pcm_bytes > 0 {
        Some(uncompressed_pcm_bytes as f32 / container_size as f32)
    } else {
        None
    };

    AudioInfo {
        format: format_label.to_string(),
        codec: codec_label.to_string(),
        sample_rate,
        channels,
        bits_per_sample,
        duration_ms,
        sample_frames,
        file_size: container_size,
        bitrate_kbps,
        is_compressed: true,
        compression_ratio,
        chunk_count: None,
        block_align: None,
        bag_offset: None,
        bag_flags: None,
        bag_chunk_size: None,
        waveform_peaks,
        stream_url: None,
    }
}
