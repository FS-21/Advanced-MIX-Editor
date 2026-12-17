//! Pure-Rust Bink Audio decoder (DCT and RDFT, mono and stereo) and Bink Audio DCT encoder.

use crate::error::{AmeError, AmeResult};
use crate::media::video::bink_tables::{
    dct_type2_forward, dct_type3_inverse, quant_table, rdft_inverse, BINK_AUD_RLE_LENGTHS,
    WMA_CRITICAL_FREQS,
};

/// Little-endian LSB-first bitstream reader for Bink Audio blocks.
struct LeBitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> LeBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    #[inline]
    fn bits_remaining(&self) -> usize {
        self.data.len().saturating_mul(8).saturating_sub(self.bit_pos)
    }

    #[inline]
    fn read_bits(&mut self, count: usize) -> u32 {
        if count == 0 || count > 32 || self.bits_remaining() == 0 {
            return 0;
        }
        let mut val: u32 = 0;
        for i in 0..count {
            let bp = self.bit_pos;
            let byte_idx = bp >> 3;
            if byte_idx >= self.data.len() {
                break;
            }
            let bit = ((self.data[byte_idx] >> (bp & 7)) & 1) as u32;
            val |= bit << i;
            self.bit_pos += 1;
        }
        val
    }

    #[inline]
    fn read_bit(&mut self) -> u32 {
        let byte_idx = self.bit_pos >> 3;
        if byte_idx >= self.data.len() {
            return 0;
        }
        let bit = ((self.data[byte_idx] >> (self.bit_pos & 7)) & 1) as u32;
        self.bit_pos += 1;
        bit
    }

    /// Read canonical 29-bit Bink Audio float (`5-bit power + 23-bit mantissa + 1-bit sign`).
    #[inline]
    fn read_bink_float(&mut self) -> f32 {
        let power = self.read_bits(5) as i32;
        let mantissa = self.read_bits(23);
        let sign = self.read_bit();
        let val = (mantissa as f32) * 2.0f32.powi(power - 23);
        if sign != 0 {
            -val
        } else {
            val
        }
    }

    #[inline]
    fn align_32(&mut self) {
        let rem = self.bit_pos & 31;
        if rem != 0 {
            self.bit_pos = self.bit_pos.saturating_add(32 - rem);
        }
    }
}

/// Little-endian LSB-first bitstream writer for Bink Audio blocks.
struct LeBitWriter {
    bytes: Vec<u8>,
    bit_pos: usize,
}

impl LeBitWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(cap),
            bit_pos: 0,
        }
    }

    #[inline]
    fn write_bits(&mut self, val: u32, count: usize) {
        for i in 0..count {
            let bit = ((val >> i) & 1) as u8;
            let byte_idx = self.bit_pos >> 3;
            let bit_off = self.bit_pos & 7;
            if byte_idx >= self.bytes.len() {
                self.bytes.push(0);
            }
            if bit != 0 {
                self.bytes[byte_idx] |= 1u8 << bit_off;
            }
            self.bit_pos += 1;
        }
    }

    #[inline]
    fn write_bink_float(&mut self, val: f32) {
        if !val.is_finite() || val == 0.0 {
            self.write_bits(0, 5);
            self.write_bits(0, 23);
            self.write_bits(0, 1);
            return;
        }
        let sign = if val < 0.0 { 1u32 } else { 0u32 };
        let abs = val.abs();
        let exp = abs.log2().floor() as i32;
        let power = (exp + 1).clamp(0, 31);
        let mantissa = (abs * 2.0f32.powi(23 - power))
            .round()
            .clamp(0.0, ((1u32 << 23) - 1) as f32) as u32;

        self.write_bits(power as u32, 5);
        self.write_bits(mantissa, 23);
        self.write_bits(sign, 1);
    }

    #[inline]
    fn align_32(&mut self) {
        let rem = self.bit_pos & 31;
        if rem != 0 {
            self.write_bits(0, 32 - rem);
        }
    }

    fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

/// Compute canonical Bink Audio `frame_len_bits` (`9` <22050Hz, `10` <44100Hz, `11` >=44100Hz).
#[inline]
pub fn bink_audio_frame_len_bits(sample_rate: u32) -> u32 {
    if sample_rate < 22_050 {
        9
    } else if sample_rate < 44_100 {
        10
    } else {
        11
    }
}

/// Compute canonical Bink Audio base frame length (`512` <22050Hz, `1024` <44100Hz, `2048` >=44100Hz).
#[inline]
pub fn bink_audio_frame_len(sample_rate: u32) -> usize {
    1usize << bink_audio_frame_len_bits(sample_rate)
}

/// Build the canonical critical frequency band boundary table for `eff_sr` and `frame_len`.
fn build_bink_bands(eff_sr: u32, frame_len: usize) -> Vec<usize> {
    let half_sr = eff_sr.max(1).div_ceil(2);
    let mut num_bands = 1usize;
    for &freq in &WMA_CRITICAL_FREQS {
        if freq < half_sr {
            num_bands += 1;
        } else {
            break;
        }
    }

    let mut bands = Vec::with_capacity(num_bands + 1);
    bands.push(2usize);
    for i in 1..num_bands {
        let freq = WMA_CRITICAL_FREQS[i - 1] as u64;
        let raw = ((freq * frame_len as u64) / half_sr as u64) as usize;
        let aligned = (raw & !1).clamp(*bands.last().unwrap(), frame_len);
        bands.push(aligned);
    }
    bands.push(frame_len);
    bands
}

/// Stateful Bink Audio decoder supporting both DCT and RDFT modes, mono & stereo (`BIKb`–`BIKk`).
pub struct BinkAudioDecoder {
    #[allow(dead_code)]
    pub sample_rate: u32,
    pub channels: u16,
    pub use_dct: bool,
    version_b: bool,
    internal_channels: usize,
    frame_len: usize,
    overlap_len: usize,
    bands: Vec<usize>,
    first: bool,
    previous: Vec<Vec<f32>>,
}

impl BinkAudioDecoder {
    pub fn new(
        sample_rate: u32,
        channels: u16,
        use_dct: bool,
        version_b: bool,
    ) -> AmeResult<Self> {
        if sample_rate == 0 {
            return Err(AmeError::DecodeError(
                "Bink Audio track has zero sample rate".to_string(),
            ));
        }
        let ch = channels.clamp(1, 2);
        let mut frame_len_bits = bink_audio_frame_len_bits(sample_rate);
        let (eff_sr, internal_channels) = if use_dct || version_b {
            (sample_rate, ch as usize)
        } else {
            if ch == 2 {
                frame_len_bits += 1;
            }
            (sample_rate.saturating_mul(ch as u32), 1usize)
        };
        let frame_len = 1usize << frame_len_bits;
        let overlap_len = frame_len / 16;
        let bands = build_bink_bands(eff_sr, frame_len);
        let previous = vec![vec![0.0f32; overlap_len]; internal_channels];

        Ok(Self {
            sample_rate,
            channels: ch,
            use_dct,
            version_b,
            internal_channels,
            frame_len,
            overlap_len,
            bands,
            first: true,
            previous,
        })
    }

    /// Reset overlap-add state (e.g. when seeking back to frame 0).
    #[allow(dead_code)]
    pub fn reset(&mut self) {
        self.first = true;
        for buf in &mut self.previous {
            buf.fill(0.0);
        }
    }

    /// Decode one Bink Audio packet (4-byte LE `out_size` in PCM bytes + coded spectral blocks)
    /// into interleaved `i16` PCM samples.
    pub fn decode_packet(&mut self, packet: &[u8]) -> AmeResult<Vec<i16>> {
        if packet.len() < 4 {
            return Ok(Vec::new());
        }
        let out_bytes = u32::from_le_bytes([packet[0], packet[1], packet[2], packet[3]]) as usize;
        let target_samples = out_bytes / 2;
        if target_samples == 0 || packet.len() == 4 {
            return Ok(Vec::new());
        }

        let mut br = LeBitReader::new(&packet[4..]);
        let mut out_pcm = Vec::with_capacity(target_samples);

        while out_pcm.len() < target_samples && br.bits_remaining() >= 32 {
            let block_samples = self.decode_block(&mut br);
            if block_samples.is_empty() {
                break;
            }
            let remaining = target_samples - out_pcm.len();
            out_pcm.extend_from_slice(&block_samples[..remaining.min(block_samples.len())]);
            br.align_32();
        }

        Ok(out_pcm)
    }

    fn decode_block(&mut self, br: &mut LeBitReader<'_>) -> Vec<i16> {
        let ch_count = self.internal_channels;
        let num_bands = self.bands.len().saturating_sub(1);
        let root = 2.0f32 / (self.frame_len as f32).sqrt();
        let step_len = self.frame_len - self.overlap_len;

        // Canonical Bink Audio DCT reads 2-bit block header padding ONCE before all channels
        if self.use_dct {
            let _ = br.read_bits(2);
        }

        let mut ch_out: Vec<Vec<f32>> = Vec::with_capacity(ch_count);

        for ch in 0..ch_count {
            let mut coeffs = vec![0.0f32; self.frame_len];
            coeffs[0] = br.read_bink_float();
            coeffs[1] = br.read_bink_float();

            let mut quants = vec![1.0f32; num_bands];
            for q in quants.iter_mut() {
                if self.version_b {
                    *q = br.read_bink_float();
                } else {
                    let idx = br.read_bits(8) as usize;
                    *q = quant_table(idx);
                }
            }

            let mut i = 2usize;
            let mut band_idx = 0usize;
            while i < self.frame_len && br.bits_remaining() > 0 {
                let run = if self.version_b {
                    16
                } else if br.read_bit() != 0 {
                    let r_idx = (br.read_bits(4) as usize).min(15);
                    BINK_AUD_RLE_LENGTHS[r_idx] * 8
                } else {
                    8
                };
                let end = (i + run).min(self.frame_len);
                let width = br.read_bits(4) as usize;

                if width == 0 {
                    i = end;
                    continue;
                }

                while i < end {
                    while band_idx + 1 < num_bands && self.bands[band_idx + 1] <= i {
                        band_idx += 1;
                    }
                    let mag = br.read_bits(width);
                    if mag != 0 {
                        let sign = br.read_bit();
                        let val = if sign != 0 {
                            -(mag as f32)
                        } else {
                            mag as f32
                        };
                        coeffs[i] = val * quants[band_idx];
                    }
                    i += 1;
                }
            }

            if self.use_dct {
                dct_type3_inverse(&mut coeffs);
            } else {
                rdft_inverse(&mut coeffs);
            }

            for s in coeffs.iter_mut() {
                *s *= root;
            }

            // Linear overlap-add windowing with previous block tail
            if !self.first {
                let ov = self.overlap_len;
                if !self.use_dct && !self.version_b && self.channels == 2 {
                    // RDFT stereo buffer is already interleaved [L0, R0, L1, R1, ...]
                    let pairs = (ov / 2).max(1);
                    let denom = pairs as f32;
                    for p in 0..pairs {
                        let w_prev = (pairs - p) as f32 / denom;
                        let w_cur = p as f32 / denom;
                        let j0 = p * 2;
                        let j1 = j0 + 1;
                        coeffs[j0] = self.previous[ch][j0] * w_prev + coeffs[j0] * w_cur;
                        if j1 < ov {
                            coeffs[j1] = self.previous[ch][j1] * w_prev + coeffs[j1] * w_cur;
                        }
                    }
                } else {
                    let denom = ov as f32;
                    for j in 0..ov {
                        let w_prev = (ov - j) as f32 / denom;
                        let w_cur = j as f32 / denom;
                        coeffs[j] = self.previous[ch][j] * w_prev + coeffs[j] * w_cur;
                    }
                }
            }

            self.previous[ch].copy_from_slice(&coeffs[step_len..self.frame_len]);
            ch_out.push(coeffs);
        }

        self.first = false;

        if ch_count == 1 {
            // Mono (DCT/RDFT) OR already-interleaved stereo RDFT
            ch_out[0][..step_len]
                .iter()
                .map(|&s| s.round().clamp(-32768.0, 32767.0) as i16)
                .collect()
        } else {
            let mut interleaved = Vec::with_capacity(step_len * ch_count);
            for s_idx in 0..step_len {
                for ch in 0..ch_count {
                    let v = ch_out[ch][s_idx].round().clamp(-32768.0, 32767.0) as i16;
                    interleaved.push(v);
                }
            }
            interleaved
        }
    }
}

/// Stateful Bink Audio DCT encoder (mono & stereo) producing bit-compatible Bink Audio DCT packets.
pub struct BinkAudioEncoder {
    #[allow(dead_code)]
    pub sample_rate: u32,
    pub channels: u16,
    quality: u8,
    frame_len: usize,
    overlap_len: usize,
    bands: Vec<usize>,
}

impl BinkAudioEncoder {
    pub fn new(sample_rate: u32, channels: u16, quality: u8) -> AmeResult<Self> {
        if sample_rate == 0 {
            return Err(AmeError::DecodeError(
                "Bink Audio encoder requires positive sample rate".to_string(),
            ));
        }
        let ch = channels.clamp(1, 2);
        let frame_len = bink_audio_frame_len(sample_rate);
        let overlap_len = frame_len / 16;
        let bands = build_bink_bands(sample_rate, frame_len);

        Ok(Self {
            sample_rate,
            channels: ch,
            quality: quality.clamp(1, 100),
            frame_len,
            overlap_len,
            bands,
        })
    }

    /// Number of new frames emitted per coded Bink Audio block (`frame_len - overlap_len`).
    pub fn step_frames(&self) -> usize {
        self.frame_len - self.overlap_len
    }

    /// Encode a complete clip of interleaved `i16` samples into one or more Bink Audio DCT packets
    /// partitioned across `video_frames` (returning one packet per video frame; frame 0 carries a
    /// small pre-buffer so audio stays locked to video, and empty packets are returned if no new
    /// block is needed on that video frame).
    pub fn encode_stream_for_video_frames(
        &mut self,
        pcm_interleaved: &[i16],
        video_frames: usize,
    ) -> Vec<Vec<u8>> {
        if video_frames == 0 {
            return Vec::new();
        }
        let ch = self.channels as usize;
        let total_frames = pcm_interleaved.len() / ch;
        if total_frames == 0 {
            return vec![Vec::new(); video_frames];
        }

        // Pre-encode all Bink Audio blocks sequentially with proper overlap lookahead
        let step = self.step_frames();
        let mut blocks: Vec<(usize, Vec<u8>)> = Vec::new();
        let mut frame_off = 0usize;

        while frame_off < total_frames {
            let valid_new = (total_frames - frame_off).min(step);
            let mut bw = LeBitWriter::with_capacity(512 * ch);
            self.encode_single_block(pcm_interleaved, total_frames, frame_off, &mut bw);
            bw.align_32();
            blocks.push((valid_new, bw.into_bytes()));
            frame_off += step;
        }

        // Distribute blocks evenly across video frames so every frame carries the blocks
        // whose audio starts within or before that frame's window.
        let mut packets = vec![Vec::new(); video_frames];
        if blocks.is_empty() {
            return packets;
        }

        let mut block_idx = 0usize;
        for vf in 0..video_frames {
            let target_audio_frame = if vf + 1 == video_frames {
                total_frames
            } else {
                ((vf + 1) * total_frames) / video_frames
            };

            let mut frame_block_bytes = Vec::new();
            let mut frame_out_frames = 0usize;

            while block_idx < blocks.len() {
                let block_start = block_idx * step;
                if vf + 1 < video_frames && block_start >= target_audio_frame {
                    break;
                }
                let (cnt, ref data) = blocks[block_idx];
                frame_out_frames += cnt;
                frame_block_bytes.extend_from_slice(data);
                block_idx += 1;
            }

            if !frame_block_bytes.is_empty() {
                let out_bytes = (frame_out_frames * ch * 2) as u32;
                let mut pkt = Vec::with_capacity(4 + frame_block_bytes.len());
                pkt.extend_from_slice(&out_bytes.to_le_bytes());
                pkt.extend_from_slice(&frame_block_bytes);
                packets[vf] = pkt;
            }
        }

        packets
    }

    /// Encode a standalone slice of interleaved `i16` samples into a single Bink Audio DCT packet
    /// (prepended with 4-byte LE `out_size`).
    #[allow(dead_code)]
    pub fn encode_packet(&mut self, pcm_interleaved: &[i16]) -> Vec<u8> {
        let ch = self.channels as usize;
        let total_frames = pcm_interleaved.len() / ch;
        if total_frames == 0 {
            return Vec::new();
        }
        let step = self.step_frames();
        let mut bw = LeBitWriter::with_capacity(pcm_interleaved.len() / 2 + 64);
        let mut frame_off = 0usize;
        while frame_off < total_frames {
            self.encode_single_block(pcm_interleaved, total_frames, frame_off, &mut bw);
            bw.align_32();
            frame_off += step;
        }
        let payload = bw.into_bytes();
        let out_bytes = (total_frames * ch * 2) as u32;
        let mut pkt = Vec::with_capacity(4 + payload.len());
        pkt.extend_from_slice(&out_bytes.to_le_bytes());
        pkt.extend_from_slice(&payload);
        pkt
    }

    fn encode_single_block(
        &self,
        pcm_interleaved: &[i16],
        total_frames: usize,
        frame_off: usize,
        bw: &mut LeBitWriter,
    ) {
        let ch_count = self.channels as usize;
        let num_bands = self.bands.len().saturating_sub(1);
        let inv_sqrt_n = 1.0f32 / (self.frame_len as f32).sqrt();

        // Map quality 1..=100 to target integer quantization resolution per band
        // q=100 -> ~600 (~10 bits), q=80 -> ~140 (~8 bits), q=50 -> ~36 (~6 bits), q=20 -> ~12 (~4 bits)
        let target_peak = 4.0f32 * 2.0f32.powf((self.quality as f32 / 100.0) * 7.2);

        // 2-bit DCT block header padding written ONCE before all channels
        bw.write_bits(0, 2);

        for ch in 0..ch_count {
            // Extract frame_len samples for this channel (zero-padded past end of clip)
            let mut spec = vec![0.0f32; self.frame_len];
            for n in 0..self.frame_len {
                let f = frame_off + n;
                if f < total_frames {
                    spec[n] = pcm_interleaved[f * ch_count + ch] as f32;
                }
            }

            dct_type2_forward(&mut spec);
            for c in spec.iter_mut() {
                *c *= inv_sqrt_n;
            }

            // Write raw DC and AC0 as 29-bit Bink floats
            bw.write_bink_float(spec[0]);
            bw.write_bink_float(spec[1]);

            // Choose per-band quantizer indices with a global masking floor so sub-audible
            // high-frequency spectral leakage quantizes to zero runs cleanly.
            let global_peak = spec[2..self.frame_len]
                .iter()
                .map(|v| v.abs())
                .fold(0.0f32, f32::max);
            let floor_step = (global_peak / (target_peak * 4.5)).max(1.0);

            let mut q_steps = vec![1.0f32; num_bands];
            for b in 0..num_bands {
                let lo = self.bands[b].max(2);
                let hi = self.bands[b + 1].min(self.frame_len);
                let mut max_abs = 0.0f32;
                for &v in &spec[lo..hi] {
                    let a = v.abs();
                    if a > max_abs {
                        max_abs = a;
                    }
                }
                let ideal_step = (max_abs / target_peak).max(floor_step);
                // Ensure max quantized integer fits in 15-bit magnitude (<= 32767)
                let min_step_15bit = (max_abs / 32766.0).max(1.0);
                let eff_step = ideal_step.max(min_step_15bit);
                let q_idx = if eff_step <= 1.0 {
                    0usize
                } else {
                    ((eff_step.log10() / 0.0664).ceil() as usize).min(95)
                };
                q_steps[b] = quant_table(q_idx);
                bw.write_bits(q_idx as u32, 8);
            }

            // Quantize spectral bins 2..frame_len
            let mut q_vals = vec![0i32; self.frame_len];
            let mut band_idx = 0usize;
            for i in 2..self.frame_len {
                while band_idx + 1 < num_bands && self.bands[band_idx + 1] <= i {
                    band_idx += 1;
                }
                let v = (spec[i] / q_steps[band_idx])
                    .round()
                    .clamp(-32767.0, 32767.0) as i32;
                q_vals[i] = v;
            }

            // Pack coefficients in 8-sample groups using RLE zero runs + minimal bit width
            let mut i = 2usize;
            while i < self.frame_len {
                // Count how many consecutive 8-sample groups are all zero
                let mut zero_groups = 0usize;
                while i + (zero_groups + 1) * 8 <= self.frame_len {
                    let base = i + zero_groups * 8;
                    if q_vals[base..base + 8].iter().all(|&v| v == 0) {
                        zero_groups += 1;
                    } else {
                        break;
                    }
                }

                if zero_groups >= 2 {
                    // Pick largest RLE table entry <= zero_groups
                    let mut best_r = 0usize;
                    for (idx, &len_g) in BINK_AUD_RLE_LENGTHS.iter().enumerate() {
                        if len_g <= zero_groups {
                            best_r = idx;
                        } else {
                            break;
                        }
                    }
                    let run_samples = (BINK_AUD_RLE_LENGTHS[best_r] * 8).min(self.frame_len - i);
                    bw.write_bits(1, 1); // is_rle = 1
                    bw.write_bits(best_r as u32, 4);
                    bw.write_bits(0, 4); // width = 0 (all zeros)
                    i += run_samples;
                    continue;
                }

                // Single 8-sample group (or shorter tail at end of frame_len)
                let end = (i + 8).min(self.frame_len);
                let max_mag = q_vals[i..end]
                    .iter()
                    .map(|&v| v.unsigned_abs())
                    .max()
                    .unwrap_or(0);
                let width: usize = if max_mag == 0 {
                    0
                } else {
                    (32 - max_mag.leading_zeros() as usize).min(15)
                };

                bw.write_bits(0, 1); // is_rle = 0 (run = 8)
                bw.write_bits(width as u32, 4);
                if width > 0 {
                    for &v in &q_vals[i..end] {
                        let mag = v.unsigned_abs().min((1u32 << width) - 1);
                        bw.write_bits(mag, width);
                        if mag != 0 {
                            bw.write_bits(if v < 0 { 1 } else { 0 }, 1);
                        }
                    }
                }
                i = end;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snr_db(orig: &[i16], dec: &[i16]) -> f64 {
        let n = orig.len().min(dec.len());
        let mut sig = 0.0f64;
        let mut err = 0.0f64;
        for i in 0..n {
            let s = orig[i] as f64;
            let d = s - dec[i] as f64;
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
    fn bink_audio_dct_mono_and_stereo_roundtrip_high_snr() {
        // Stereo 22050 Hz multi-tone clip (~0.5 seconds = 11025 frames)
        let sr = 22_050u32;
        let frames = 11_025usize;
        let mut stereo = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f64 / sr as f64;
            let l = (((t * 440.0 * std::f64::consts::TAU).sin() * 0.6
                + (t * 880.0 * std::f64::consts::TAU).sin() * 0.3)
                * 20_000.0) as i16;
            let r = (((t * 554.37 * std::f64::consts::TAU).sin() * 0.6
                + (t * 1108.73 * std::f64::consts::TAU).sin() * 0.3)
                * 18_000.0) as i16;
            stereo.push(l);
            stereo.push(r);
        }

        let mut enc = BinkAudioEncoder::new(sr, 2, 85).expect("create encoder");
        let pkt = enc.encode_packet(&stereo);
        assert!(pkt.len() < stereo.len(), "expected real compression");

        let mut dec = BinkAudioDecoder::new(sr, 2, true, false).expect("create decoder");
        let decoded = dec.decode_packet(&pkt).expect("decode packet");
        assert_eq!(decoded.len(), stereo.len());

        let snr = snr_db(&stereo, &decoded);
        assert!(snr > 25.0, "Bink Audio DCT stereo SNR too low: {snr:.2} dB");

        // Verify mono 11025 Hz (frame_len = 512) multi-frame stream distribution
        let mono_frames = 5_000usize;
        let mono: Vec<i16> = (0..mono_frames)
            .map(|i| ((i as f64 / 11025.0 * 330.0 * std::f64::consts::TAU).sin() * 18_000.0) as i16)
            .collect();
        let mut enc_m = BinkAudioEncoder::new(11_025, 1, 80).expect("mono enc");
        let packets = enc_m.encode_stream_for_video_frames(&mono, 10);
        assert_eq!(packets.len(), 10);

        let mut dec_m = BinkAudioDecoder::new(11_025, 1, true, false).expect("mono dec");
        let mut out_m = Vec::new();
        for p in &packets {
            if !p.is_empty() {
                out_m.extend(dec_m.decode_packet(p).expect("decode chunk"));
            }
        }
        assert_eq!(out_m.len(), mono.len());
        let mono_snr = snr_db(&mono, &out_m);
        assert!(mono_snr > 24.0, "Bink Audio DCT mono SNR too low: {mono_snr:.2} dB");

        // Verify RDFT mono & stereo unity-gain pure cosine synthesis (frame_len = 1024 / 2048)
        let mut rdft_dec = BinkAudioDecoder::new(22_050, 2, false, false).expect("rdft dec");
        assert_eq!(rdft_dec.frame_len, 2048);
        assert_eq!(rdft_dec.internal_channels, 1);
        let amp = 12_000.0f32;
        let coeff_val = amp * (2048.0f32.sqrt() / 2.0);
        let q_idx = 18usize; // quant_table(18) ~= 15.67
        let q_step = quant_table(q_idx);
        let q_mag = (coeff_val / q_step).round() as u32;
        let mut bw = LeBitWriter::with_capacity(256);
        bw.write_bink_float(0.0); // Re(0)
        bw.write_bink_float(0.0); // Re(N/2)
        let num_bands = rdft_dec.bands.len() - 1;
        for _ in 0..num_bands {
            bw.write_bits(q_idx as u32, 8);
        }
        // Group 0 (bins 2..10): put cosine in bin 4 (k=2 Re)
        let width = 32 - q_mag.leading_zeros() as usize;
        bw.write_bits(0, 1); // run = 8
        bw.write_bits(width as u32, 4);
        for bin in 2..10 {
            if bin == 4 {
                bw.write_bits(q_mag, width);
                bw.write_bits(0, 1); // positive
            } else {
                bw.write_bits(0, width);
            }
        }
        // Remaining 2038 bins all zero via RLE
        let mut rem: usize = 2048 - 10;
        while rem > 0 {
            bw.write_bits(1, 1);
            bw.write_bits(15, 4); // 64 * 8 = 512 bins
            bw.write_bits(0, 4); // width = 0
            rem = rem.saturating_sub(512);
        }
        bw.align_32();
        let payload = bw.into_bytes();
        let out_samples = rdft_dec.frame_len - rdft_dec.overlap_len;
        let mut rdft_pkt = Vec::with_capacity(4 + payload.len());
        rdft_pkt.extend_from_slice(&((out_samples * 2) as u32).to_le_bytes());
        rdft_pkt.extend_from_slice(&payload);
        let rdft_pcm = rdft_dec.decode_packet(&rdft_pkt).expect("decode rdft");
        assert_eq!(rdft_pcm.len(), out_samples);
        // Bin 4 (k=2 Re) -> peak around amp at n=0
        assert!(
            (rdft_pcm[0] as f32 - amp).abs() < 250.0,
            "RDFT unity gain check failed: got {}, expected ~{amp}",
            rdft_pcm[0]
        );
    }
}
