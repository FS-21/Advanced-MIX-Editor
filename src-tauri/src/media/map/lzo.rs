//! Bounds-checked pure-Rust LZO1X-1, Format5, Format80 chunked stream, and tolerant Base64 codecs
//! used by isometric Command & Conquer map pack sections (`[PreviewPack]`, `[IsoMapPack5]`,
//! `[OverlayPack]`, `[OverlayDataPack]`).

use crate::error::{AmeError, AmeResult};
use crate::media::cps::decompress_lcw;

/// Uncompressed chunk size emitted when encoding Format5 streams.
pub const FORMAT5_CHUNK_SIZE: usize = 8192;

/// Maximum dictionary window processed per LZO1X-1 compression block.
const LZO_BLOCK_MAX: usize = 49152;
const LZO_DICT_BITS: usize = 14;
const LZO_DICT_SIZE: usize = 1 << LZO_DICT_BITS;
const LZO_MAX_OFFSET: usize = 0xBFFF;
const LZO_HASH_MUL: u32 = 0x1824_429D;

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Reads a single extended length sequence (`0x00` adds `255`, terminated by a non-zero byte).
#[inline]
fn read_ext_len(src: &[u8], ip: &mut usize, base: usize, max_out: usize) -> AmeResult<usize> {
    let mut acc = base;
    loop {
        let byte = *src
            .get(*ip)
            .ok_or_else(|| AmeError::DecodeError("Truncated LZO1X extended length".to_string()))?;
        *ip += 1;
        if byte == 0 {
            acc = acc
                .checked_add(255)
                .ok_or_else(|| AmeError::DecodeError("LZO1X extended length overflow".to_string()))?;
            if acc > max_out {
                return Err(AmeError::DecodeError(
                    "LZO1X extended length exceeds output cap".to_string(),
                ));
            }
        } else {
            acc = acc
                .checked_add(byte as usize)
                .ok_or_else(|| AmeError::DecodeError("LZO1X extended length overflow".to_string()))?;
            if acc > max_out {
                return Err(AmeError::DecodeError(
                    "LZO1X run length exceeds output cap".to_string(),
                ));
            }
            return Ok(acc);
        }
    }
}

/// Copies `len` literal bytes from `src[*ip..]` into `out`, enforcing bounds on both buffers.
#[inline]
fn copy_literals(
    src: &[u8],
    ip: &mut usize,
    out: &mut Vec<u8>,
    len: usize,
    max_out: usize,
) -> AmeResult<()> {
    let src_end = ip
        .checked_add(len)
        .ok_or_else(|| AmeError::DecodeError("LZO1X literal span overflow".to_string()))?;
    if src_end > src.len() {
        return Err(AmeError::DecodeError(
            "Truncated LZO1X literal run".to_string(),
        ));
    }
    let dst_end = out
        .len()
        .checked_add(len)
        .ok_or_else(|| AmeError::DecodeError("LZO1X output size overflow".to_string()))?;
    if dst_end > max_out {
        return Err(AmeError::DecodeError(
            "LZO1X literal run exceeds output cap".to_string(),
        ));
    }
    out.extend_from_slice(&src[*ip..src_end]);
    *ip = src_end;
    Ok(())
}

/// Copies `len` bytes from `out.len() - dist` byte-by-byte so overlapping matches repeat cleanly.
#[inline]
fn copy_match(out: &mut Vec<u8>, dist: usize, len: usize, max_out: usize) -> AmeResult<()> {
    if dist == 0 || dist > out.len() {
        return Err(AmeError::DecodeError(format!(
            "LZO1X lookbehind offset {dist} out of bounds at output pos {}",
            out.len()
        )));
    }
    let dst_end = out
        .len()
        .checked_add(len)
        .ok_or_else(|| AmeError::DecodeError("LZO1X output size overflow".to_string()))?;
    if dst_end > max_out {
        return Err(AmeError::DecodeError(
            "LZO1X match run exceeds output cap".to_string(),
        ));
    }
    for _ in 0..len {
        let byte = out[out.len() - dist];
        out.push(byte);
    }
    Ok(())
}

/// Reads a single next byte from `src` or returns a bounds error.
#[inline]
fn next_u8(src: &[u8], ip: &mut usize) -> AmeResult<u8> {
    let b = *src
        .get(*ip)
        .ok_or_else(|| AmeError::DecodeError("Unexpected end of LZO1X stream".to_string()))?;
    *ip += 1;
    Ok(b)
}

/// Reads a little-endian `u16` from `src` or returns a bounds error.
#[inline]
fn next_u16_le(src: &[u8], ip: &mut usize) -> AmeResult<u16> {
    let lo = next_u8(src, ip)? as u16;
    let hi = next_u8(src, ip)? as u16;
    Ok(lo | (hi << 8))
}

/// Safe, bounds-checked LZO1X-1 decompressor refusing to emit more than `max_out` bytes.
pub fn decompress_lzo1x(src: &[u8], max_out: usize) -> AmeResult<Vec<u8>> {
    if src.is_empty() {
        return Err(AmeError::DecodeError("Empty LZO1X stream".to_string()));
    }

    let mut out = Vec::with_capacity(max_out.min(65536));
    let mut ip = 0usize;

    enum State {
        Top,
        FirstLiteralRun,
        Match(u8),
    }

    let first = src[0];
    let mut state = if first > 17 {
        ip = 1;
        let t = (first - 17) as usize;
        copy_literals(src, &mut ip, &mut out, t, max_out)?;
        if t < 4 {
            let next_tag = next_u8(src, &mut ip)?;
            State::Match(next_tag)
        } else {
            State::FirstLiteralRun
        }
    } else {
        State::Top
    };

    loop {
        match state {
            State::Top => {
                let tag = next_u8(src, &mut ip)?;
                if tag >= 16 {
                    state = State::Match(tag);
                    continue;
                }
                let lit_base = if tag == 0 {
                    read_ext_len(src, &mut ip, 15, max_out)?
                } else {
                    tag as usize
                };
                let lit_len = lit_base
                    .checked_add(3)
                    .ok_or_else(|| AmeError::DecodeError("LZO1X literal count overflow".to_string()))?;
                copy_literals(src, &mut ip, &mut out, lit_len, max_out)?;
                state = State::FirstLiteralRun;
            }
            State::FirstLiteralRun => {
                let tag = next_u8(src, &mut ip)?;
                if tag >= 16 {
                    state = State::Match(tag);
                    continue;
                }
                let off_hi = next_u8(src, &mut ip)? as usize;
                let dist = 1 + 0x0800 + ((tag as usize) >> 2) + (off_hi << 2);
                copy_match(&mut out, dist, 3, max_out)?;

                let trailing = (tag & 3) as usize;
                if trailing == 0 {
                    state = State::Top;
                } else {
                    copy_literals(src, &mut ip, &mut out, trailing, max_out)?;
                    let next_tag = next_u8(src, &mut ip)?;
                    state = State::Match(next_tag);
                }
            }
            State::Match(mut tag) => loop {
                let trailing = if tag >= 64 {
                    let off_hi = next_u8(src, &mut ip)? as usize;
                    let dist = 1 + (((tag as usize) >> 2) & 7) + (off_hi << 3);
                    let len = ((tag as usize) >> 5) + 1;
                    copy_match(&mut out, dist, len, max_out)?;
                    (tag & 3) as usize
                } else if tag >= 32 {
                    let raw = (tag & 31) as usize;
                    let rem = if raw == 0 {
                        read_ext_len(src, &mut ip, 31, max_out)?
                    } else {
                        raw
                    };
                    let off_word = next_u16_le(src, &mut ip)?;
                    let dist = 1 + ((off_word as usize) >> 2);
                    let len = rem
                        .checked_add(2)
                        .ok_or_else(|| AmeError::DecodeError("LZO1X match length overflow".to_string()))?;
                    copy_match(&mut out, dist, len, max_out)?;
                    (off_word & 3) as usize
                } else if tag >= 16 {
                    let h_off = ((tag as usize) & 8) << 11;
                    let raw = (tag & 7) as usize;
                    let rem = if raw == 0 {
                        read_ext_len(src, &mut ip, 7, max_out)?
                    } else {
                        raw
                    };
                    let off_word = next_u16_le(src, &mut ip)?;
                    let l_off = (off_word as usize) >> 2;
                    if h_off == 0 && l_off == 0 {
                        return Ok(out);
                    }
                    let dist = 0x4000 + h_off + l_off;
                    let len = rem
                        .checked_add(2)
                        .ok_or_else(|| AmeError::DecodeError("LZO1X match length overflow".to_string()))?;
                    copy_match(&mut out, dist, len, max_out)?;
                    (off_word & 3) as usize
                } else {
                    let off_hi = next_u8(src, &mut ip)? as usize;
                    let dist = 1 + ((tag as usize) >> 2) + (off_hi << 2);
                    copy_match(&mut out, dist, 2, max_out)?;
                    (tag & 3) as usize
                };

                if trailing == 0 {
                    state = State::Top;
                    break;
                }
                copy_literals(src, &mut ip, &mut out, trailing, max_out)?;
                tag = next_u8(src, &mut ip)?;
            },
        }
    }
}

/// Appends an LZO1X extended length encoding for `n >= 1`.
#[inline]
fn push_ext_len(out: &mut Vec<u8>, mut n: usize) {
    while n > 255 {
        n -= 255;
        out.push(0);
    }
    out.push(n as u8);
}

/// Emits a literal run into `out`, packing short `1..=3` runs into the prior match tag when valid.
#[inline]
fn emit_literals(out: &mut Vec<u8>, lits: &[u8], last_was_match: bool) {
    let t = lits.len();
    if t == 0 {
        return;
    }
    if out.is_empty() && t <= 238 {
        out.push((17 + t) as u8);
    } else if t <= 3 && last_was_match && out.len() >= 2 {
        let patch_idx = out.len() - 2;
        out[patch_idx] |= t as u8;
    } else if t <= 18 {
        debug_assert!(t >= 4);
        out.push((t - 3) as u8);
    } else {
        out.push(0);
        push_ext_len(out, t - 18);
    }
    out.extend_from_slice(lits);
}

/// Reads four little-endian bytes starting at `src[pos]`.
#[inline]
fn read_u32_le(src: &[u8], pos: usize) -> u32 {
    u32::from_le_bytes([src[pos], src[pos + 1], src[pos + 2], src[pos + 3]])
}

/// Safe pure-Rust LZO1X-1 compressor compatible with standard LZO1X decompressors.
pub fn compress_lzo1x(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() + (src.len() / 16) + 67);
    if src.is_empty() {
        out.extend_from_slice(&[0x11, 0x00, 0x00]);
        return out;
    }

    let mut dict = vec![0u16; LZO_DICT_SIZE];
    let mut block_start = 0usize;
    let mut lit_start = 0usize;
    let mut last_was_match = false;

    while src.len() - block_start > 20 {
        let block_len = (src.len() - block_start).min(LZO_BLOCK_MAX);
        let block_end = block_start + block_len;
        let ip_end = block_end - 20;

        dict.fill(0);

        let ti = block_start - lit_start;
        let mut ip = block_start + if ti < 4 { 4 - ti } else { 0 };
        let mut step_literal = false;

        loop {
            if step_literal {
                ip += 1 + ((ip - lit_start) >> 5);
            }
            if ip >= ip_end {
                break;
            }

            let dv = read_u32_le(src, ip);
            let dindex = ((dv.wrapping_mul(LZO_HASH_MUL)) >> (32 - LZO_DICT_BITS)) as usize;
            let prev_rel = dict[dindex] as usize;
            dict[dindex] = (ip - block_start) as u16;
            let m_pos = block_start + prev_rel;

            if m_pos >= ip || ip - m_pos > LZO_MAX_OFFSET || read_u32_le(src, m_pos) != dv {
                step_literal = true;
                continue;
            }

            // Emit pending literals before encoding the match token.
            let pending = &src[lit_start..ip];
            if !pending.is_empty() {
                emit_literals(&mut out, pending, last_was_match);
            }

            let mut m_len = 4usize;
            while ip + m_len < block_end && src[m_pos + m_len] == src[ip + m_len] {
                m_len += 1;
            }

            let m_off = ip - m_pos;
            ip += m_len;
            lit_start = ip;

            if m_len <= 8 && m_off <= 0x0800 {
                let off = m_off - 1;
                out.push((((m_len - 1) << 5) | ((off & 7) << 2)) as u8);
                out.push((off >> 3) as u8);
            } else if m_off <= 0x4000 {
                let off = m_off - 1;
                if m_len <= 33 {
                    out.push((32 | (m_len - 2)) as u8);
                } else {
                    out.push(32);
                    push_ext_len(&mut out, m_len - 33);
                }
                out.push(((off & 0x3F) << 2) as u8);
                out.push((off >> 6) as u8);
            } else {
                let off = m_off - 0x4000;
                let h_bit = ((off >> 11) & 8) as u8;
                if m_len <= 9 {
                    out.push(16 | h_bit | ((m_len - 2) as u8));
                } else {
                    out.push(16 | h_bit);
                    push_ext_len(&mut out, m_len - 9);
                }
                out.push(((off & 0x3F) << 2) as u8);
                out.push(((off >> 6) & 0xFF) as u8);
            }

            last_was_match = true;
            step_literal = false;
        }

        block_start = block_end;
    }

    if lit_start < src.len() {
        emit_literals(&mut out, &src[lit_start..], last_was_match);
    }

    // Standard LZO1X end-of-stream marker.
    out.extend_from_slice(&[0x11, 0x00, 0x00]);
    out
}

/// Decodes a chunked Format5 (LZO1X-1) stream (`[u16 size_in_le, u16 size_out_le, payload]`)
/// into `dest`, returning the total number of bytes written. Stops cleanly on zero-length,
/// truncated, or corrupt trailing chunks.
pub fn decode_format5(src: &[u8], dest: &mut [u8]) -> usize {
    let mut r = 0usize;
    let mut w = 0usize;
    while w < dest.len() {
        if r.checked_add(4).map_or(true, |end| end > src.len()) {
            break;
        }
        let size_in = u16::from_le_bytes([src[r], src[r + 1]]) as usize;
        let size_out = u16::from_le_bytes([src[r + 2], src[r + 3]]) as usize;
        r += 4;
        if size_in == 0 || size_out == 0 {
            break;
        }
        if r.checked_add(size_in).map_or(true, |end| end > src.len()) {
            break;
        }
        if size_out > dest.len() - w {
            break;
        }
        let Ok(decoded) = decompress_lzo1x(&src[r..r + size_in], size_out) else {
            break;
        };
        let produced = decoded.len().min(size_out);
        dest[w..w + produced].copy_from_slice(&decoded[..produced]);
        r += size_in;
        w += produced;
    }
    w
}

/// Encodes `src` as a chunked Format5 (LZO1X-1) stream using `8192`-byte input blocks.
pub fn encode_format5(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() + (src.len() / FORMAT5_CHUNK_SIZE + 1) * 16);
    for chunk in src.chunks(FORMAT5_CHUNK_SIZE) {
        let compressed = compress_lzo1x(chunk);
        debug_assert!(compressed.len() <= u16::MAX as usize);
        let size_in = compressed.len() as u16;
        let size_out = chunk.len() as u16;
        out.extend_from_slice(&size_in.to_le_bytes());
        out.extend_from_slice(&size_out.to_le_bytes());
        out.extend_from_slice(&compressed);
    }
    out
}

/// Decodes a chunked Format80 (LCW) stream (`[u16 size_in_le, u16 size_out_le, payload]`)
/// into `dest`, returning the total number of bytes written.
pub fn decode_format80(src: &[u8], dest: &mut [u8]) -> usize {
    let mut r = 0usize;
    let mut w = 0usize;
    while w < dest.len() {
        if r.checked_add(4).map_or(true, |end| end > src.len()) {
            break;
        }
        let size_in = u16::from_le_bytes([src[r], src[r + 1]]) as usize;
        let size_out = u16::from_le_bytes([src[r + 2], src[r + 3]]) as usize;
        r += 4;
        if size_in == 0 || size_out == 0 {
            break;
        }
        if r.checked_add(size_in).map_or(true, |end| end > src.len()) {
            break;
        }
        if size_out > dest.len() - w {
            break;
        }
        let Ok(decoded) = decompress_lcw(&src[r..r + size_in], size_out) else {
            break;
        };
        let produced = decoded.len().min(size_out);
        dest[w..w + produced].copy_from_slice(&decoded[..produced]);
        r += size_in;
        w += size_out;
    }
    w
}

#[inline]
fn decode_b64_digit(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Tolerant Base64 decoder for map INI pack sections. Ignores ASCII whitespace and stops
/// cleanly on stray trailing characters or malformed padding while preserving the valid prefix.
pub fn decode_base64_tolerant(input: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((input.len() / 4) * 3);
    let mut quad = [0u8; 4];
    let mut qlen = 0usize;

    for &b in input.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            if qlen == 2 {
                out.push((quad[0] << 2) | (quad[1] >> 4));
            } else if qlen == 3 {
                out.push((quad[0] << 2) | (quad[1] >> 4));
                out.push((quad[1] << 4) | (quad[2] >> 2));
            }
            qlen = 0;
            break;
        }
        let Some(val) = decode_b64_digit(b) else {
            break;
        };
        quad[qlen] = val;
        qlen += 1;
        if qlen == 4 {
            out.push((quad[0] << 2) | (quad[1] >> 4));
            out.push((quad[1] << 4) | (quad[2] >> 2));
            out.push((quad[2] << 6) | quad[3]);
            qlen = 0;
        }
    }

    if qlen == 2 {
        out.push((quad[0] << 2) | (quad[1] >> 4));
    } else if qlen == 3 {
        out.push((quad[0] << 2) | (quad[1] >> 4));
        out.push((quad[1] << 4) | (quad[2] >> 2));
    }

    out
}

/// Standard padded Base64 encoder without embedded line breaks.
pub fn encode_base64(data: &[u8]) -> String {
    if data.is_empty() {
        return String::new();
    }
    let out_len = data.len().div_ceil(3) * 4;
    let mut out = Vec::with_capacity(out_len);
    let mut i = 0usize;
    while i + 3 <= data.len() {
        let a = data[i];
        let b = data[i + 1];
        let c = data[i + 2];
        out.push(B64_ALPHABET[(a >> 2) as usize]);
        out.push(B64_ALPHABET[(((a & 0x03) << 4) | (b >> 4)) as usize]);
        out.push(B64_ALPHABET[(((b & 0x0F) << 2) | (c >> 6)) as usize]);
        out.push(B64_ALPHABET[(c & 0x3F) as usize]);
        i += 3;
    }
    let rem = data.len() - i;
    if rem == 1 {
        let a = data[i];
        out.push(B64_ALPHABET[(a >> 2) as usize]);
        out.push(B64_ALPHABET[((a & 0x03) << 4) as usize]);
        out.push(b'=');
        out.push(b'=');
    } else if rem == 2 {
        let a = data[i];
        let b = data[i + 1];
        out.push(B64_ALPHABET[(a >> 2) as usize]);
        out.push(B64_ALPHABET[(((a & 0x03) << 4) | (b >> 4)) as usize]);
        out.push(B64_ALPHABET[((b & 0x0F) << 2) as usize]);
        out.push(b'=');
    }
    String::from_utf8(out).unwrap_or_default()
}

/// Encodes `data` as Base64 wrapped into lines of at most `line_len` characters (minimum `1`).
pub fn encode_base64_lines(data: &[u8], line_len: usize) -> Vec<String> {
    let encoded = encode_base64(data);
    if encoded.is_empty() {
        return Vec::new();
    }
    let width = line_len.max(1);
    encoded
        .as_bytes()
        .chunks(width)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or_default().to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pseudo_random_bytes(len: usize, mut seed: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            out.push((seed >> 16) as u8);
        }
        out
    }

    #[test]
    fn lzo1x_roundtrip_edge_lengths_and_patterns() {
        let sizes = [
            0, 1, 2, 3, 4, 5, 16, 17, 18, 19, 20, 21, 64, 238, 239, 240, 273, 274, 600, 4096,
            8192, 60000,
        ];
        for &n in &sizes {
            let zeros = vec![0u8; n];
            let cz = compress_lzo1x(&zeros);
            let dz = decompress_lzo1x(&cz, n).expect("zeros decode");
            assert_eq!(dz, zeros, "zeros mismatch at len={n}");

            let rnd = pseudo_random_bytes(n, (n as u32).wrapping_add(0x1234_5678));
            let cr = compress_lzo1x(&rnd);
            let dr = decompress_lzo1x(&cr, n).expect("random decode");
            assert_eq!(dr, rnd, "random mismatch at len={n}");
        }

        // Mixed payload exercising short, medium, and far matches (> 16 KiB distance).
        let mut mixed = Vec::new();
        let pattern = b"TERRAIN_TILE_RECORD_ALPHA_BETA_GAMMA_0123456789!";
        mixed.extend_from_slice(pattern);
        mixed.extend_from_slice(&pseudo_random_bytes(20_000, 99));
        mixed.extend_from_slice(pattern);
        mixed.extend(std::iter::repeat(0x5Au8).take(400));
        mixed.extend_from_slice(&pseudo_random_bytes(350, 77));
        mixed.extend_from_slice(pattern);
        let compressed = compress_lzo1x(&mixed);
        assert!(compressed.len() < mixed.len());
        let restored = decompress_lzo1x(&compressed, mixed.len()).expect("mixed decode");
        assert_eq!(restored, mixed);
    }

    #[test]
    fn lzo1x_rejects_malformed_and_truncated_streams() {
        assert!(decompress_lzo1x(&[], 64).is_err());
        // Truncated literal run.
        assert!(decompress_lzo1x(&[25, 1, 2], 64).is_err());
        // Output overrun.
        let payload = vec![7u8; 64];
        let comp = compress_lzo1x(&payload);
        assert!(decompress_lzo1x(&comp, 16).is_err());
        // Lookbehind before output start.
        assert!(decompress_lzo1x(&[0x40, 0x05, 0x11, 0x00, 0x00], 64).is_err());
        // Unbounded extended-length zeros.
        let mut bad_zeros = vec![0u8; 40];
        bad_zeros.push(1);
        assert!(decompress_lzo1x(&bad_zeros, 256).is_err());
    }

    #[test]
    fn format5_chunked_roundtrip_and_truncated_safety() {
        let mut raw = Vec::new();
        for i in 0..30_000usize {
            raw.push(((i / 17) ^ (i & 0x0F)) as u8);
        }
        let packed = encode_format5(&raw);
        let mut decoded = vec![0u8; raw.len()];
        let written = decode_format5(&packed, &mut decoded);
        assert_eq!(written, raw.len());
        assert_eq!(decoded, raw);

        // Truncating the final chunk header/body stops cleanly without panicking.
        let mut partial = vec![0u8; raw.len()];
        let partial_written = decode_format5(&packed[..packed.len() - 5], &mut partial);
        assert!(partial_written > 0 && partial_written < raw.len());
        assert_eq!(&partial[..partial_written], &raw[..partial_written]);

        // Zero-length chunk terminates decoding cleanly.
        let mut out_zero = vec![0xAAu8; 32];
        assert_eq!(decode_format5(&[0, 0, 0, 0], &mut out_zero), 0);
    }

    #[test]
    fn format80_chunked_decodes_lcw_stream() {
        // LCW literal run of 4 bytes followed by terminator 0x80.
        let lcw_chunk = [0x84u8, 0x11, 0x22, 0x33, 0x44, 0x80];
        let mut stream = Vec::new();
        stream.extend_from_slice(&(lcw_chunk.len() as u16).to_le_bytes());
        stream.extend_from_slice(&4u16.to_le_bytes());
        stream.extend_from_slice(&lcw_chunk);
        let mut dest = vec![0u8; 4];
        let written = decode_format80(&stream, &mut dest);
        assert_eq!(written, 4);
        assert_eq!(dest, vec![0x11, 0x22, 0x33, 0x44]);
    }

    #[test]
    fn base64_roundtrip_wrapping_and_tolerance() {
        let data = b"Hello, isometric terrain map preview pack!";
        let b64 = encode_base64(data);
        assert_eq!(decode_base64_tolerant(&b64), data);

        let lines = encode_base64_lines(&pseudo_random_bytes(200, 42), 70);
        assert!(lines.len() >= 4);
        assert!(lines.iter().all(|l| l.len() <= 70));
        let rejoined = lines.join("\r\n");
        assert_eq!(decode_base64_tolerant(&rejoined), pseudo_random_bytes(200, 42));

        // Stray trailing garbage and missing padding decode the valid prefix.
        let dirty = format!("  {b64}  $$garbage");
        assert_eq!(decode_base64_tolerant(&dirty), data);
        let unpadded = b64.trim_end_matches('=');
        assert_eq!(decode_base64_tolerant(unpadded), data);
    }
}
