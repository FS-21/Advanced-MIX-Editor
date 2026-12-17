//! Westwood `.aud` audio decoder (WS-ADPCM 8-bit, IMA-ADPCM 16-bit, uncompressed PCM)
//! and IMA-ADPCM 16-bit `.aud` encoder.

use crate::error::{AmeError, AmeResult};
use crate::media::audio::ima::ImaState;
use crate::media::audio::{remix_channels_i16, DecodedAudio};

/// Chunk marker signature for Westwood `.aud` compressed chunks.
pub const AUD_CHUNK_ID: u32 = 0x0000_DEAF;

const WS_STEP_2BIT: [i32; 4] = [-2, -1, 0, 1];
const WS_STEP_4BIT: [i32; 16] = [
    -9, -8, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 8,
];

/// Decode a Westwood `.aud` file (compression 0 = raw PCM, 1 = WS-ADPCM 8-bit, 99 = IMA-ADPCM 16-bit).
pub fn decode_aud(bytes: &[u8]) -> AmeResult<DecodedAudio> {
    if bytes.len() < 12 {
        return Err(AmeError::DecodeError(format!(
            "AUD header truncated: expected at least 12 bytes, got {}",
            bytes.len()
        )));
    }

    let sample_rate = u16::from_le_bytes([bytes[0], bytes[1]]) as u32;
    let _size_in = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]);
    let size_out = u32::from_le_bytes([bytes[6], bytes[7], bytes[8], bytes[9]]);
    let flags = bytes[10];
    let compression = bytes[11];

    if sample_rate == 0 {
        return Err(AmeError::DecodeError(
            "AUD header specifies zero sample rate".to_string(),
        ));
    }

    let channels: u16 = if (flags & 0x01) != 0 { 2 } else { 1 };
    let is_16bit = (flags & 0x02) != 0;
    let payload = &bytes[12..];

    match compression {
        0 => {
            // Uncompressed raw PCM payload
            let mut samples_i16 = Vec::new();
            if is_16bit {
                samples_i16.reserve(payload.len() / 2);
                for chunk in payload.chunks_exact(2) {
                    samples_i16.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                }
            } else {
                samples_i16.reserve(payload.len());
                for &u in payload {
                    samples_i16.push(((u as i32 - 128) << 8) as i16);
                }
            }
            let bits = if is_16bit { 16 } else { 8 };
            let bitrate_kbps = Some((sample_rate * channels as u32 * bits as u32) / 1000);
            Ok(DecodedAudio {
                format: "AUD".to_string(),
                codec: if is_16bit {
                    "PCM 16-bit".to_string()
                } else {
                    "PCM 8-bit".to_string()
                },
                sample_rate,
                channels,
                bits_per_sample: bits,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: false,
                chunk_count: None,
                block_align: None,
            })
        }
        1 => {
            // Westwood 8-bit WS-ADPCM chunked stream
            let est_samples = (size_out as usize).min(64_000_000);
            let mut samples_i16 = Vec::with_capacity(est_samples);
            let mut pos = 0usize;
            let mut chunk_count = 0usize;

            while pos + 8 <= payload.len() {
                let c_in = u16::from_le_bytes([payload[pos], payload[pos + 1]]) as usize;
                let c_out = u16::from_le_bytes([payload[pos + 2], payload[pos + 3]]) as usize;
                let c_id = u32::from_le_bytes([
                    payload[pos + 4],
                    payload[pos + 5],
                    payload[pos + 6],
                    payload[pos + 7],
                ]);
                pos += 8;

                if c_id != AUD_CHUNK_ID {
                    if chunk_count == 0 {
                        return Err(AmeError::DecodeError(format!(
                            "Invalid AUD chunk signature: 0x{c_id:08X} (expected 0x0000DEAF)"
                        )));
                    }
                    break;
                }
                let avail = payload.len().saturating_sub(pos);
                let chunk_len = c_in.min(avail);
                let chunk_data = &payload[pos..pos + chunk_len];
                pos += chunk_len;
                chunk_count += 1;

                decode_ws_adpcm_chunk(chunk_data, c_out, &mut samples_i16);
                if samples_i16.len() > 200_000_000 {
                    return Err(AmeError::DecodeError(
                        "Decoded AUD stream exceeds maximum supported length".to_string(),
                    ));
                }
            }

            if chunk_count == 0 {
                return Err(AmeError::DecodeError(
                    "AUD WS-ADPCM file contains no valid audio chunks".to_string(),
                ));
            }

            let bitrate_kbps = estimate_bitrate_kbps(bytes.len(), samples_i16.len(), channels, sample_rate);
            Ok(DecodedAudio {
                format: "AUD".to_string(),
                codec: "WS-ADPCM 8-bit".to_string(),
                sample_rate,
                channels,
                bits_per_sample: 8,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: true,
                chunk_count: Some(chunk_count),
                block_align: None,
            })
        }
        99 => {
            // Westwood 16-bit IMA-ADPCM chunked stream (continuous ImaState across chunks)
            let est_samples = ((size_out / 2) as usize).min(64_000_000);
            let mut samples_i16 = Vec::with_capacity(est_samples);
            let mut pos = 0usize;
            let mut chunk_count = 0usize;
            let mut st_l = ImaState::new(0, 0);
            let mut st_r = ImaState::new(0, 0);

            while pos + 8 <= payload.len() {
                let c_in = u16::from_le_bytes([payload[pos], payload[pos + 1]]) as usize;
                let c_out = u16::from_le_bytes([payload[pos + 2], payload[pos + 3]]) as usize;
                let c_id = u32::from_le_bytes([
                    payload[pos + 4],
                    payload[pos + 5],
                    payload[pos + 6],
                    payload[pos + 7],
                ]);
                pos += 8;

                if c_id != AUD_CHUNK_ID {
                    if chunk_count == 0 {
                        return Err(AmeError::DecodeError(format!(
                            "Invalid AUD chunk signature: 0x{c_id:08X} (expected 0x0000DEAF)"
                        )));
                    }
                    break;
                }
                let avail = payload.len().saturating_sub(pos);
                let chunk_len = c_in.min(avail);
                let chunk_data = &payload[pos..pos + chunk_len];
                pos += chunk_len;
                chunk_count += 1;

                let expected_samples = (c_out / 2).min(chunk_data.len().saturating_mul(2));
                if channels == 1 {
                    let decoded = st_l.decode_nibbles(chunk_data, expected_samples);
                    samples_i16.extend_from_slice(&decoded);
                } else {
                    let mut emitted = 0usize;
                    for &byte in chunk_data {
                        if emitted >= expected_samples {
                            break;
                        }
                        samples_i16.push(st_l.decode_nibble(byte & 0x0F));
                        emitted += 1;
                        if emitted >= expected_samples {
                            break;
                        }
                        samples_i16.push(st_r.decode_nibble((byte >> 4) & 0x0F));
                        emitted += 1;
                    }
                }

                if samples_i16.len() > 200_000_000 {
                    return Err(AmeError::DecodeError(
                        "Decoded AUD stream exceeds maximum supported length".to_string(),
                    ));
                }
            }

            if chunk_count == 0 {
                return Err(AmeError::DecodeError(
                    "AUD IMA-ADPCM file contains no valid audio chunks".to_string(),
                ));
            }

            let bitrate_kbps = estimate_bitrate_kbps(bytes.len(), samples_i16.len(), channels, sample_rate);
            Ok(DecodedAudio {
                format: "AUD".to_string(),
                codec: "IMA-ADPCM 16-bit".to_string(),
                sample_rate,
                channels,
                bits_per_sample: 16,
                samples_i16,
                container_size: bytes.len() as u64,
                bitrate_kbps,
                is_compressed: true,
                chunk_count: Some(chunk_count),
                block_align: None,
            })
        }
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported AUD compression type: {other} (supported: 0=PCM, 1=WS-ADPCM, 99=IMA-ADPCM)"
        ))),
    }
}

fn decode_ws_adpcm_chunk(src: &[u8], expected_out: usize, out: &mut Vec<i16>) {
    if src.len() == expected_out {
        for &u in src {
            out.push(((u as i32 - 128) << 8) as i16);
        }
        return;
    }

    let mut cur_sample: i32 = 0x80;
    let mut pos = 0usize;
    let mut written = 0usize;

    while pos < src.len() && written < expected_out {
        let input = src[pos];
        pos += 1;
        let code = input >> 6;
        let count = (input & 0x3F) as usize;

        match code {
            0 => {
                // 2-bit deltas: (count + 1) bytes, 4 samples per byte (LSB first)
                for _ in 0..=count {
                    if pos >= src.len() || written >= expected_out {
                        break;
                    }
                    let packed = src[pos];
                    pos += 1;
                    for shift in [0u8, 2, 4, 6] {
                        if written >= expected_out {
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
                // 4-bit deltas: (count + 1) bytes, 2 samples per byte (low nibble first)
                for _ in 0..=count {
                    if pos >= src.len() || written >= expected_out {
                        break;
                    }
                    let packed = src[pos];
                    pos += 1;
                    for nib in [packed & 0x0F, (packed >> 4) & 0x0F] {
                        if written >= expected_out {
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
                    // Single signed 5-bit delta (-16..=+15)
                    let raw5 = (count & 0x1F) as i32;
                    let delta = if (raw5 & 0x10) != 0 {
                        raw5 - 32
                    } else {
                        raw5
                    };
                    cur_sample = (cur_sample + delta).clamp(0, 255);
                    out.push(((cur_sample - 128) << 8) as i16);
                    written += 1;
                } else {
                    // Literal copy of (count + 1) unsigned 8-bit samples
                    for _ in 0..=count {
                        if pos >= src.len() || written >= expected_out {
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
                // code == 3: RLE repeat of cur_sample (count + 1) times
                let s16 = ((cur_sample - 128) << 8) as i16;
                let reps = (count + 1).min(expected_out - written);
                out.resize(out.len() + reps, s16);
                written += reps;
            }
        }
    }
}

/// Encode PCM `i16` samples into a Westwood `.aud` file (mono 16-bit IMA-ADPCM, `flags = 0x02`, `compression = 0x63`).
///
/// Multi-channel inputs are downmixed to mono for classic Westwood `.aud` engine compatibility.
pub fn encode_aud_ima(samples: &[i16], sample_rate: u32, channels: u16) -> AmeResult<Vec<u8>> {
    if sample_rate == 0 || sample_rate > u16::MAX as u32 {
        return Err(AmeError::DecodeError(format!(
            "AUD sample rate out of 16-bit range (1..=65535 Hz): {sample_rate}"
        )));
    }

    let mono = if channels > 1 {
        remix_channels_i16(samples, channels, 1)
    } else {
        samples.to_vec()
    };

    let size_out = u32::try_from(mono.len().saturating_mul(2))
        .map_err(|_| AmeError::DecodeError("AUD uncompressed size exceeds 4 GiB limit".to_string()))?;

    let mut chunk_stream = Vec::with_capacity(mono.len() / 2 + (mono.len().div_ceil(1024)) * 8);
    let mut st = ImaState::new(0, 0);

    for chunk in mono.chunks(1024) {
        let encoded = st.encode_nibbles(chunk);
        let c_in = encoded.len() as u16;
        let c_out = (chunk.len() * 2) as u16;
        chunk_stream.extend_from_slice(&c_in.to_le_bytes());
        chunk_stream.extend_from_slice(&c_out.to_le_bytes());
        chunk_stream.extend_from_slice(&AUD_CHUNK_ID.to_le_bytes());
        chunk_stream.extend_from_slice(&encoded);
    }

    let size_in = u32::try_from(chunk_stream.len())
        .map_err(|_| AmeError::DecodeError("AUD stream size exceeds 4 GiB limit".to_string()))?;

    let mut out = Vec::with_capacity(12 + chunk_stream.len());
    out.extend_from_slice(&(sample_rate as u16).to_le_bytes());
    out.extend_from_slice(&size_in.to_le_bytes());
    out.extend_from_slice(&size_out.to_le_bytes());
    out.push(0x02); // flags: mono (0) | 16-bit (2)
    out.push(0x63); // compression: 99 (Westwood IMA-ADPCM)
    out.extend_from_slice(&chunk_stream);
    Ok(out)
}

fn estimate_bitrate_kbps(
    file_bytes: usize,
    total_samples: usize,
    channels: u16,
    sample_rate: u32,
) -> Option<u32> {
    if channels == 0 || sample_rate == 0 || total_samples == 0 {
        return None;
    }
    let frames = total_samples as f64 / channels as f64;
    let secs = frames / sample_rate as f64;
    if secs <= 0.0 {
        return None;
    }
    Some(((file_bytes as f64 * 8.0) / secs / 1000.0).round() as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aud_ima_encode_decode_roundtrip() {
        let mut pcm = Vec::with_capacity(2300);
        for i in 0..2300 {
            let v = ((i as f64 * 0.08).sin() * 18000.0) as i16;
            pcm.push(v);
        }

        let aud_bytes = encode_aud_ima(&pcm, 22050, 1).expect("encode aud");
        assert_eq!(aud_bytes[10], 0x02);
        assert_eq!(aud_bytes[11], 99);

        let decoded = decode_aud(&aud_bytes).expect("decode aud");
        assert_eq!(decoded.format, "AUD");
        assert_eq!(decoded.sample_rate, 22050);
        assert_eq!(decoded.channels, 1);
        assert_eq!(decoded.bits_per_sample, 16);
        assert_eq!(decoded.samples_i16.len(), pcm.len());
        assert_eq!(decoded.chunk_count, Some(3)); // 1024 + 1024 + 252
    }

    #[test]
    fn aud_ws_adpcm_all_opcodes_decode() {
        // Build a synthetic WS-ADPCM chunk exercising code 0 (2-bit), code 1 (4-bit),
        // code 2 (5-bit delta + literal copy), and code 3 (RLE repeat):
        // Initial cur_sample = 128 (0x80).
        // code=0, count=0 -> 1 byte 0b11_10_01_00 (indices 0,1,2,3 -> deltas -2,-1,0,+1)
        //    samples: 126, 125, 125, 126
        // code=1, count=0 -> 1 byte 0x0F (low=15 -> +8 -> 134, high=0 -> -9 -> 125)
        // code=2, count=0x20|10 (signed 5-bit delta +10 -> 135)
        // code=2, count=0x20|22 (22-32 = -10 -> 125)
        // code=2, count=0 (literal 1 byte: 200) -> 200
        // code=3, count=2 (repeat 3 times) -> 200, 200, 200
        let chunk_payload: Vec<u8> = vec![
            0x00, 0b11_10_01_00,
            0x40, 0x0F,
            0x80 | 0x20 | 10,
            0x80 | 0x20 | 22,
            0x80, 200,
            0xC2,
        ];
        let expected_u8: [u8; 12] = [126, 125, 125, 126, 134, 125, 135, 125, 200, 200, 200, 200];

        let mut aud = Vec::new();
        aud.extend_from_slice(&11025u16.to_le_bytes());
        aud.extend_from_slice(&((8 + chunk_payload.len()) as u32).to_le_bytes());
        aud.extend_from_slice(&(expected_u8.len() as u32).to_le_bytes());
        aud.push(0x00); // mono 8-bit
        aud.push(0x01); // WS-ADPCM
        aud.extend_from_slice(&(chunk_payload.len() as u16).to_le_bytes());
        aud.extend_from_slice(&(expected_u8.len() as u16).to_le_bytes());
        aud.extend_from_slice(&AUD_CHUNK_ID.to_le_bytes());
        aud.extend_from_slice(&chunk_payload);

        let decoded = decode_aud(&aud).expect("decode ws-adpcm");
        assert_eq!(decoded.codec, "WS-ADPCM 8-bit");
        assert_eq!(decoded.sample_rate, 11025);
        assert_eq!(decoded.channels, 1);
        let expected_i16: Vec<i16> = expected_u8
            .iter()
            .map(|&u| ((u as i32 - 128) << 8) as i16)
            .collect();
        assert_eq!(decoded.samples_i16, expected_i16);
    }
}
