//! Canonical IMA-ADPCM codec (single-stream and block-interleaved mono/stereo WAV & BAG).

/// Canonical 89-entry IMA-ADPCM step size table (`7..=32767`).
pub const IMA_STEP_TABLE: [i32; 89] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

/// Canonical 8-entry IMA-ADPCM step-index adjustment table (indexed by `nibble & 7`).
pub const IMA_INDEX_TABLE: [i32; 8] = [-1, -1, -1, -1, 2, 4, 6, 8];

/// Predictor state for IMA-ADPCM decoding and encoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImaState {
    pub sample: i32,
    pub index: i32,
}

impl ImaState {
    /// Construct a clamped predictor state (`sample` in `-32768..=32767`, `index` in `0..=88`).
    #[inline]
    pub fn new(sample: i32, index: i32) -> Self {
        Self {
            sample: sample.clamp(-32768, 32767),
            index: index.clamp(0, 88),
        }
    }

    /// Decode a single 4-bit IMA-ADPCM nibble into a 16-bit signed PCM sample.
    #[inline]
    pub fn decode_nibble(&mut self, nibble: u8) -> i16 {
        let code = nibble & 0x0F;
        let step = IMA_STEP_TABLE[self.index as usize];
        let mut delta = step >> 3;
        if (code & 1) != 0 {
            delta += step >> 2;
        }
        if (code & 2) != 0 {
            delta += step >> 1;
        }
        if (code & 4) != 0 {
            delta += step;
        }

        if (code & 8) != 0 {
            self.sample -= delta;
        } else {
            self.sample += delta;
        }
        self.sample = self.sample.clamp(-32768, 32767);
        self.index = (self.index + IMA_INDEX_TABLE[(code & 7) as usize]).clamp(0, 88);
        self.sample as i16
    }

    /// Encode a single 16-bit signed PCM sample into a 4-bit IMA-ADPCM nibble (`0..=15`).
    #[inline]
    pub fn encode_sample(&mut self, target: i16) -> u8 {
        let step = IMA_STEP_TABLE[self.index as usize];
        let mut diff = target as i32 - self.sample;
        let mut code: u8 = 0;
        if diff < 0 {
            code = 8;
            diff = -diff;
        }

        let mut delta = step >> 3;
        if diff >= step {
            code |= 4;
            diff -= step;
            delta += step;
        }
        let step_half = step >> 1;
        if diff >= step_half {
            code |= 2;
            diff -= step_half;
            delta += step_half;
        }
        let step_quarter = step >> 2;
        if diff >= step_quarter {
            code |= 1;
            delta += step_quarter;
        }

        if (code & 8) != 0 {
            self.sample -= delta;
        } else {
            self.sample += delta;
        }
        self.sample = self.sample.clamp(-32768, 32767);
        self.index = (self.index + IMA_INDEX_TABLE[(code & 7) as usize]).clamp(0, 88);
        code
    }

    /// Decode up to `sample_count` samples from packed little-endian nibbles (low nibble first).
    pub fn decode_nibbles(&mut self, data: &[u8], sample_count: usize) -> Vec<i16> {
        let max_avail = data.len().saturating_mul(2);
        let target = sample_count.min(max_avail);
        let mut out = Vec::with_capacity(target);
        for &byte in data {
            if out.len() >= target {
                break;
            }
            out.push(self.decode_nibble(byte & 0x0F));
            if out.len() >= target {
                break;
            }
            out.push(self.decode_nibble((byte >> 4) & 0x0F));
        }
        out
    }

    /// Encode a slice of 16-bit PCM samples into packed nibbles (low nibble first).
    pub fn encode_nibbles(&mut self, samples: &[i16]) -> Vec<u8> {
        let mut out = Vec::with_capacity(samples.len().div_ceil(2));
        let mut i = 0usize;
        while i < samples.len() {
            let lo = self.encode_sample(samples[i]);
            let hi = if i + 1 < samples.len() {
                self.encode_sample(samples[i + 1])
            } else {
                0
            };
            out.push(lo | (hi << 4));
            i += 2;
        }
        out
    }
}

/// Compute the number of sample frames encoded per IMA-ADPCM block for `channels` and `block_align`.
pub fn samples_per_ima_block(channels: u16, block_align: usize) -> usize {
    let ch = if channels >= 2 { 2usize } else { 1usize };
    let header = 4 * ch;
    if block_align < header {
        return 0;
    }
    if ch == 1 {
        1 + (block_align - 4) * 2
    } else {
        let groups = (block_align - 8) / 8;
        1 + groups * 8
    }
}

/// Decode block-interleaved WAV / BAG IMA-ADPCM data into interleaved `i16` samples.
///
/// - Mono (`channels == 1`): 4-byte header (`i16 sample`, `u8 index`, `u8 reserved`) followed by
///   packed low-then-high nibbles.
/// - Stereo (`channels == 2`): 4-byte Left header + 4-byte Right header, followed by alternating
///   4-byte (8-sample) Left and 4-byte (8-sample) Right groups interleaved as `[L, R, L, R, ...]`.
pub fn decode_ima_adpcm_blocks(data: &[u8], channels: u16, block_align: usize) -> Vec<i16> {
    if data.is_empty() || channels == 0 {
        return Vec::new();
    }

    let ch = if channels >= 2 { 2usize } else { 1usize };
    let eff_align = if block_align == 0 {
        512 * ch
    } else {
        block_align
    };

    if ch == 1 {
        if eff_align < 4 {
            return Vec::new();
        }
        let est_blocks = data.len().div_ceil(eff_align);
        let est_samples = est_blocks.saturating_mul(samples_per_ima_block(1, eff_align));
        let mut out = Vec::with_capacity(est_samples);

        for block in data.chunks(eff_align) {
            if block.len() < 4 {
                break;
            }
            let init_sample = i16::from_le_bytes([block[0], block[1]]) as i32;
            let init_index = block[2] as i32;
            let mut st = ImaState::new(init_sample, init_index);
            out.push(st.sample as i16);

            for &byte in &block[4..] {
                out.push(st.decode_nibble(byte & 0x0F));
                out.push(st.decode_nibble((byte >> 4) & 0x0F));
            }
        }
        out
    } else {
        if eff_align < 8 {
            return Vec::new();
        }
        let est_blocks = data.len().div_ceil(eff_align);
        let est_samples = est_blocks
            .saturating_mul(samples_per_ima_block(2, eff_align))
            .saturating_mul(2);
        let mut out = Vec::with_capacity(est_samples);

        for block in data.chunks(eff_align) {
            if block.len() < 8 {
                break;
            }
            let l_sample = i16::from_le_bytes([block[0], block[1]]) as i32;
            let l_index = block[2] as i32;
            let r_sample = i16::from_le_bytes([block[4], block[5]]) as i32;
            let r_index = block[6] as i32;

            let mut st_l = ImaState::new(l_sample, l_index);
            let mut st_r = ImaState::new(r_sample, r_index);
            out.push(st_l.sample as i16);
            out.push(st_r.sample as i16);

            let mut pos = 8usize;
            while pos + 8 <= block.len() {
                let mut l_buf = [0i16; 8];
                let mut r_buf = [0i16; 8];
                for i in 0..4 {
                    let lb = block[pos + i];
                    l_buf[i * 2] = st_l.decode_nibble(lb & 0x0F);
                    l_buf[i * 2 + 1] = st_l.decode_nibble((lb >> 4) & 0x0F);
                }
                for i in 0..4 {
                    let rb = block[pos + 4 + i];
                    r_buf[i * 2] = st_r.decode_nibble(rb & 0x0F);
                    r_buf[i * 2 + 1] = st_r.decode_nibble((rb >> 4) & 0x0F);
                }
                for k in 0..8 {
                    out.push(l_buf[k]);
                    out.push(r_buf[k]);
                }
                pos += 8;
            }
        }
        out
    }
}

/// Encode interleaved `i16` PCM samples into block-interleaved WAV / BAG IMA-ADPCM blocks.
///
/// - Defaults `block_align` to `512` (mono, `1017` samples/block) or `1024` (stereo, `1017` frames/block).
/// - Carries predictor `index` cleanly across blocks and zero-pads any trailing partial 8-sample group
///   so output is strictly byte/group aligned.
pub fn encode_ima_adpcm_blocks(samples: &[i16], channels: u16, block_align: usize) -> Vec<u8> {
    if samples.is_empty() || channels == 0 {
        return Vec::new();
    }

    let ch = if channels >= 2 { 2usize } else { 1usize };
    let eff_align = if block_align == 0 {
        512 * ch
    } else if ch == 1 {
        let aligned = block_align.max(8);
        4 + ((aligned - 4) & !3)
    } else {
        let aligned = block_align.max(16);
        8 + ((aligned - 8) & !7)
    };

    if ch == 1 {
        let frames_per_block = samples_per_ima_block(1, eff_align).max(1);
        let mut out = Vec::with_capacity(samples.len().div_ceil(frames_per_block) * eff_align);
        let mut carry_index: i32 = 0;

        for chunk in samples.chunks(frames_per_block) {
            let s0 = chunk[0];
            let mut st = ImaState::new(s0 as i32, carry_index);
            out.extend_from_slice(&s0.to_le_bytes());
            out.push(st.index as u8);
            out.push(0u8);

            let rest = &chunk[1..];
            let groups = rest.len().div_ceil(8);
            for g in 0..groups {
                let base = g * 8;
                for pair in 0..4 {
                    let i0 = base + pair * 2;
                    let i1 = i0 + 1;
                    let v0 = if i0 < rest.len() { rest[i0] } else { 0 };
                    let v1 = if i1 < rest.len() { rest[i1] } else { 0 };
                    let lo = st.encode_sample(v0);
                    let hi = st.encode_sample(v1);
                    out.push(lo | (hi << 4));
                }
            }
            carry_index = st.index.clamp(0, 88);
        }
        out
    } else {
        let total_frames = samples.len() / 2;
        if total_frames == 0 {
            return Vec::new();
        }
        let frames_per_block = samples_per_ima_block(2, eff_align).max(1);
        let mut out = Vec::with_capacity(total_frames.div_ceil(frames_per_block) * eff_align);
        let mut carry_index_l: i32 = 0;
        let mut carry_index_r: i32 = 0;

        let mut frame_off = 0usize;
        while frame_off < total_frames {
            let block_frames = (total_frames - frame_off).min(frames_per_block);
            let l0 = samples[frame_off * 2];
            let r0 = samples[frame_off * 2 + 1];

            let mut st_l = ImaState::new(l0 as i32, carry_index_l);
            let mut st_r = ImaState::new(r0 as i32, carry_index_r);

            out.extend_from_slice(&l0.to_le_bytes());
            out.push(st_l.index as u8);
            out.push(0u8);
            out.extend_from_slice(&r0.to_le_bytes());
            out.push(st_r.index as u8);
            out.push(0u8);

            let rem_frames = block_frames - 1;
            let groups = rem_frames.div_ceil(8);
            for g in 0..groups {
                let base_frame = frame_off + 1 + g * 8;
                let end_frame = frame_off + block_frames;

                // 4 bytes Left (8 samples)
                for pair in 0..4 {
                    let f0 = base_frame + pair * 2;
                    let f1 = f0 + 1;
                    let v0 = if f0 < end_frame { samples[f0 * 2] } else { 0 };
                    let v1 = if f1 < end_frame { samples[f1 * 2] } else { 0 };
                    let lo = st_l.encode_sample(v0);
                    let hi = st_l.encode_sample(v1);
                    out.push(lo | (hi << 4));
                }

                // 4 bytes Right (8 samples)
                for pair in 0..4 {
                    let f0 = base_frame + pair * 2;
                    let f1 = f0 + 1;
                    let v0 = if f0 < end_frame {
                        samples[f0 * 2 + 1]
                    } else {
                        0
                    };
                    let v1 = if f1 < end_frame {
                        samples[f1 * 2 + 1]
                    } else {
                        0
                    };
                    let lo = st_r.encode_sample(v0);
                    let hi = st_r.encode_sample(v1);
                    out.push(lo | (hi << 4));
                }
            }

            carry_index_l = st_l.index.clamp(0, 88);
            carry_index_r = st_r.index.clamp(0, 88);
            frame_off += block_frames;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(frames: usize, channels: usize, freq_l: f64, freq_r: f64, rate: f64) -> Vec<i16> {
        let mut out = Vec::with_capacity(frames * channels);
        for i in 0..frames {
            let t = i as f64 / rate;
            let l = ((t * freq_l * std::f64::consts::TAU).sin() * 20000.0) as i16;
            out.push(l);
            if channels == 2 {
                let r = ((t * freq_r * std::f64::consts::TAU).sin() * 18000.0) as i16;
                out.push(r);
            }
        }
        out
    }

    fn snr_db(orig: &[i16], decoded: &[i16]) -> f64 {
        let n = orig.len().min(decoded.len());
        let mut sig = 0.0f64;
        let mut err = 0.0f64;
        for i in 0..n {
            let s = orig[i] as f64;
            let d = s - decoded[i] as f64;
            sig += s * s;
            err += d * d;
        }
        if err <= 1e-12 {
            100.0
        } else {
            10.0 * (sig / err).log10()
        }
    }

    #[test]
    fn ima_mono_and_stereo_block_roundtrip() {
        assert_eq!(samples_per_ima_block(1, 512), 1017);
        assert_eq!(samples_per_ima_block(2, 1024), 1017);

        // Mono multi-block including partial final block (2500 samples)
        let mono = sine_wave(2500, 1, 440.0, 0.0, 22050.0);
        let enc_mono = encode_ima_adpcm_blocks(&mono, 1, 512);
        let dec_mono = decode_ima_adpcm_blocks(&enc_mono, 1, 512);
        assert!(dec_mono.len() >= mono.len());
        let mono_snr = snr_db(&mono, &dec_mono[..mono.len()]);
        assert!(mono_snr > 25.0, "mono IMA SNR too low: {mono_snr:.2} dB");

        // Stereo multi-block with independent L/R frequencies (verifies zero stereo interleave corruption!)
        let stereo = sine_wave(2500, 2, 440.0, 880.0, 22050.0);
        let enc_stereo = encode_ima_adpcm_blocks(&stereo, 2, 1024);
        assert_eq!(enc_stereo.len() % 8, 0);
        let dec_stereo = decode_ima_adpcm_blocks(&enc_stereo, 2, 1024);
        assert!(dec_stereo.len() >= stereo.len());

        // Check Left and Right channels independently
        let orig_l: Vec<i16> = stereo.iter().step_by(2).copied().collect();
        let dec_l: Vec<i16> = dec_stereo[..stereo.len()].iter().step_by(2).copied().collect();
        let orig_r: Vec<i16> = stereo.iter().skip(1).step_by(2).copied().collect();
        let dec_r: Vec<i16> = dec_stereo[..stereo.len()].iter().skip(1).step_by(2).copied().collect();

        let snr_l = snr_db(&orig_l, &dec_l);
        let snr_r = snr_db(&orig_r, &dec_r);
        assert!(snr_l > 25.0, "stereo Left IMA SNR too low: {snr_l:.2} dB");
        assert!(snr_r > 20.0, "stereo Right IMA SNR too low: {snr_r:.2} dB");
    }

    #[test]
    fn ima_decode_handles_truncated_blocks_without_panic() {
        assert!(decode_ima_adpcm_blocks(&[1, 2], 1, 512).is_empty());
        assert!(decode_ima_adpcm_blocks(&[1, 2, 3, 4, 5], 2, 1024).is_empty());
        let partial_stereo = vec![0u8; 12]; // 8B header + 4 stray bytes (< 8B group)
        let out = decode_ima_adpcm_blocks(&partial_stereo, 2, 1024);
        assert_eq!(out.len(), 2); // emits initial [L0, R0] safely
    }
}
