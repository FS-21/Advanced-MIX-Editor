//! Creative Voice File (`.voc`) decoder supporting block types 0, 1, 2, 3, 8, and 9.

use crate::error::{AmeError, AmeResult};
use crate::media::audio::DecodedAudio;

const VOC_MAGIC: &[u8; 20] = b"Creative Voice File\x1a";

/// Decode a Creative Voice File (`.voc`) into `DecodedAudio`.
pub fn decode_voc(bytes: &[u8]) -> AmeResult<DecodedAudio> {
    if bytes.len() < 26 || &bytes[0..20] != VOC_MAGIC {
        return Err(AmeError::DecodeError(
            "Invalid Creative Voice File (.voc) header".to_string(),
        ));
    }

    let data_offset = u16::from_le_bytes([bytes[20], bytes[21]]) as usize;
    if data_offset < 26 || data_offset > bytes.len() {
        return Err(AmeError::DecodeError(format!(
            "VOC data offset ({data_offset}) is out of bounds"
        )));
    }

    let mut pos = data_offset;
    let mut sample_rate: u32 = 0;
    let mut channels: u16 = 1;
    let mut bits_per_sample: u16 = 8;
    let mut ext_pending: Option<(u32, u16, u8)> = None;
    let mut samples_i16: Vec<i16> = Vec::new();

    while pos < bytes.len() {
        let block_type = bytes[pos];
        pos += 1;

        if block_type == 0 {
            // Terminator block
            break;
        }

        if pos + 3 > bytes.len() {
            break;
        }
        let block_len = (bytes[pos] as usize)
            | ((bytes[pos + 1] as usize) << 8)
            | ((bytes[pos + 2] as usize) << 16);
        pos += 3;

        let avail = bytes.len().saturating_sub(pos);
        let payload_len = block_len.min(avail);
        let payload = &bytes[pos..pos + payload_len];
        pos += payload_len;

        match block_type {
            1 => {
                // Sound data (8-bit unsigned PCM, or overridden by preceding block type 8)
                if payload.len() < 2 {
                    continue;
                }
                let sr_byte = payload[0];
                let codec = payload[1];
                let pcm = &payload[2..];

                if let Some((ext_sr, ext_ch, ext_codec)) = ext_pending.take() {
                    if ext_codec != 0 {
                        return Err(AmeError::UnsupportedFormat(format!(
                            "Unsupported VOC codec in extended block: {ext_codec}"
                        )));
                    }
                    sample_rate = ext_sr;
                    channels = ext_ch;
                    bits_per_sample = 8;
                } else {
                    if codec != 0 {
                        return Err(AmeError::UnsupportedFormat(format!(
                            "Unsupported VOC codec: {codec}"
                        )));
                    }
                    let denom = (256u32.saturating_sub(sr_byte as u32)).max(1);
                    if sample_rate == 0 {
                        sample_rate = 1_000_000 / denom;
                    }
                    channels = 1;
                    bits_per_sample = 8;
                }

                samples_i16.reserve(pcm.len());
                for &u in pcm {
                    samples_i16.push(((u as i32 - 128) << 8) as i16);
                }
            }
            2 => {
                // Sound data continuation using active sample width
                if bits_per_sample == 16 {
                    samples_i16.reserve(payload.len() / 2);
                    for c in payload.chunks_exact(2) {
                        samples_i16.push(i16::from_le_bytes([c[0], c[1]]));
                    }
                } else {
                    samples_i16.reserve(payload.len());
                    for &u in payload {
                        samples_i16.push(((u as i32 - 128) << 8) as i16);
                    }
                }
            }
            3 => {
                // Silence block
                if payload.len() < 3 {
                    continue;
                }
                let silence_frames = u16::from_le_bytes([payload[0], payload[1]]) as usize + 1;
                let sr_byte = payload[2];
                if sample_rate == 0 {
                    let denom = (256u32.saturating_sub(sr_byte as u32)).max(1);
                    sample_rate = 1_000_000 / denom;
                }
                let zero_count = silence_frames.saturating_mul(channels as usize);
                if samples_i16.len().saturating_add(zero_count) > 200_000_000 {
                    return Err(AmeError::DecodeError(
                        "VOC silence block exceeds maximum supported length".to_string(),
                    ));
                }
                samples_i16.resize(samples_i16.len() + zero_count, 0);
            }
            8 => {
                // Extended attributes applying to the immediately following Type 1 block
                if payload.len() < 4 {
                    continue;
                }
                let time_const = u16::from_le_bytes([payload[0], payload[1]]);
                let pack = payload[2];
                let mode = payload[3];
                let ch: u16 = if mode == 1 { 2 } else { 1 };
                let denom = (65536u64.saturating_sub(time_const as u64)).max(1);
                let sr = (256_000_000u64 / (ch as u64 * denom)).clamp(1000, 192_000) as u32;
                ext_pending = Some((sr, ch, pack));
            }
            9 => {
                // New format sound data (8-bit unsigned or 16-bit signed LE PCM, mono or stereo)
                if payload.len() < 12 {
                    continue;
                }
                let sr = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
                let bits = payload[4] as u16;
                let ch = payload[5] as u16;
                let fmt = u16::from_le_bytes([payload[6], payload[7]]);
                let pcm = &payload[12..];

                if sr == 0 || (ch != 1 && ch != 2) {
                    return Err(AmeError::DecodeError(format!(
                        "Invalid VOC block 9 parameters: {sr} Hz, {ch} ch"
                    )));
                }
                sample_rate = sr;
                channels = ch;

                match (bits, fmt) {
                    (8, 0) => {
                        bits_per_sample = 8;
                        samples_i16.reserve(pcm.len());
                        for &u in pcm {
                            samples_i16.push(((u as i32 - 128) << 8) as i16);
                        }
                    }
                    (16, 4) => {
                        bits_per_sample = 16;
                        samples_i16.reserve(pcm.len() / 2);
                        for c in pcm.chunks_exact(2) {
                            samples_i16.push(i16::from_le_bytes([c[0], c[1]]));
                        }
                    }
                    _ => {
                        return Err(AmeError::UnsupportedFormat(format!(
                            "Unsupported VOC block 9 format: {bits}-bit, format={fmt}"
                        )));
                    }
                }
            }
            _ => {
                // Ignore marker (4), ASCII comment (5), repeat start/end (6, 7)
            }
        }

        if samples_i16.len() > 200_000_000 {
            return Err(AmeError::DecodeError(
                "Decoded VOC stream exceeds maximum supported length".to_string(),
            ));
        }
    }

    if sample_rate == 0 {
        sample_rate = 11025;
    }

    let bitrate_kbps = Some((sample_rate * channels as u32 * bits_per_sample as u32) / 1000);
    Ok(DecodedAudio {
        format: "VOC".to_string(),
        codec: format!("PCM {bits_per_sample}-bit"),
        sample_rate,
        channels,
        bits_per_sample,
        samples_i16,
        container_size: bytes.len() as u64,
        bitrate_kbps,
        is_compressed: false,
        chunk_count: None,
        block_align: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_u24_le(out: &mut Vec<u8>, val: usize) {
        out.push((val & 0xFF) as u8);
        out.push(((val >> 8) & 0xFF) as u8);
        out.push(((val >> 16) & 0xFF) as u8);
    }

    #[test]
    fn voc_decode_type1_silence_continuation_and_type9() {
        let mut voc = Vec::new();
        voc.extend_from_slice(VOC_MAGIC);
        voc.extend_from_slice(&26u16.to_le_bytes()); // data offset
        voc.extend_from_slice(&0x0114u16.to_le_bytes()); // version 1.20
        voc.extend_from_slice(&0x111Fu16.to_le_bytes()); // validity check

        // Type 1: 8-bit unsigned PCM (sr_byte = 165 -> 1_000_000 / 91 = 10989 Hz), 2 samples [128, 255]
        voc.push(1);
        push_u24_le(&mut voc, 4);
        voc.push(165);
        voc.push(0); // PCM
        voc.extend_from_slice(&[128, 255]);

        // Type 2: continuation [0]
        voc.push(2);
        push_u24_le(&mut voc, 1);
        voc.push(0);

        // Type 3: silence of 2 frames (len_field = 1 -> 1 + 1 = 2)
        voc.push(3);
        push_u24_le(&mut voc, 3);
        voc.extend_from_slice(&1u16.to_le_bytes());
        voc.push(165);

        // Type 0: terminator
        voc.push(0);

        let dec = decode_voc(&voc).expect("decode voc type 1");
        assert_eq!(dec.format, "VOC");
        assert_eq!(dec.sample_rate, 10989);
        assert_eq!(dec.channels, 1);
        assert_eq!(dec.samples_i16, vec![0, 32512, -32768, 0, 0]);

        // Block Type 9: 16-bit stereo 22050 Hz
        let mut voc9 = Vec::new();
        voc9.extend_from_slice(VOC_MAGIC);
        voc9.extend_from_slice(&26u16.to_le_bytes());
        voc9.extend_from_slice(&0x0114u16.to_le_bytes());
        voc9.extend_from_slice(&0x111Fu16.to_le_bytes());
        voc9.push(9);
        push_u24_le(&mut voc9, 12 + 4);
        voc9.extend_from_slice(&22050u32.to_le_bytes());
        voc9.push(16); // bits
        voc9.push(2); // stereo
        voc9.extend_from_slice(&4u16.to_le_bytes()); // signed 16-bit PCM
        voc9.extend_from_slice(&[0u8; 4]); // reserved
        voc9.extend_from_slice(&1234i16.to_le_bytes());
        voc9.extend_from_slice(&(-5678i16).to_le_bytes());
        voc9.push(0);

        let dec9 = decode_voc(&voc9).expect("decode voc type 9");
        assert_eq!(dec9.sample_rate, 22050);
        assert_eq!(dec9.channels, 2);
        assert_eq!(dec9.bits_per_sample, 16);
        assert_eq!(dec9.samples_i16, vec![1234, -5678]);
    }
}
