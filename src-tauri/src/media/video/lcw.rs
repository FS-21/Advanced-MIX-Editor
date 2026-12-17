//! Pure-Rust Westwood LCW (Format80) decompressor and fast hash-table compressor.
//!
//! Supports both classic absolute-offset LCW and relative-offset (`0x00` prefix) LCW.

use std::cell::RefCell;

use crate::error::{AmeError, AmeResult};

const MAX_LCW_OUTPUT: usize = 64 * 1024 * 1024;
const HASH_BITS: usize = 14;
const HASH_SIZE: usize = 1 << HASH_BITS;
const MAX_CHAIN_PROBES: usize = 16;

/// Reusable hash-chain workspace for zero-allocation LCW compression across frames.
pub struct LcwScratch {
    head: Box<[u32; HASH_SIZE]>,
    prev: Vec<u32>,
}

impl LcwScratch {
    /// Creates a reusable LCW compression workspace with a 16,384-bucket hash head table.
    pub fn new() -> Self {
        let head: Box<[u32; HASH_SIZE]> = vec![u32::MAX; HASH_SIZE]
            .into_boxed_slice()
            .try_into()
            .expect("LCW hash head table size mismatch");
        Self {
            head,
            prev: Vec::new(),
        }
    }
}

impl Default for LcwScratch {
    fn default() -> Self {
        Self::new()
    }
}

/// Decompresses Westwood LCW (Format80) compressed bytes.
///
/// Automatically detects relative-offset mode when `buf[0] == 0x00` and enforces
/// strict bounds checking on every command so malformed input never panics.
pub fn decompress_lcw(buf: &[u8]) -> AmeResult<Vec<u8>> {
    if buf.is_empty() {
        return Ok(Vec::new());
    }

    let relative_mode = buf[0] == 0x00;
    let mut pos = if relative_mode { 1usize } else { 0usize };
    let mut out = Vec::with_capacity(buf.len().saturating_mul(2).min(4 * 1024 * 1024));

    while pos < buf.len() {
        let cmd = buf[pos];
        pos += 1;

        if cmd == 0x80 {
            // Command 1: End-of-stream terminator
            break;
        }

        if (cmd & 0x80) == 0 {
            // Command 2: Short relative copy (count = 3..=10, 12-bit relative offset)
            if pos >= buf.len() {
                return Err(AmeError::DecodeError(
                    "LCW truncated short relative copy command".to_string(),
                ));
            }
            let b1 = buf[pos] as usize;
            pos += 1;

            let count = ((cmd >> 4) as usize) + 3;
            let rel = (((cmd & 0x0F) as usize) << 8) | b1;
            if rel == 0 || rel > out.len() {
                return Err(AmeError::DecodeError(format!(
                    "LCW invalid short relative offset {} at output size {}",
                    rel,
                    out.len()
                )));
            }
            if out.len().saturating_add(count) > MAX_LCW_OUTPUT {
                return Err(AmeError::DecodeError(
                    "LCW decompressed output exceeded maximum safety limit".to_string(),
                ));
            }
            let mut src = out.len() - rel;
            out.reserve(count);
            for _ in 0..count {
                let b = out[src];
                out.push(b);
                src += 1;
            }
        } else if (cmd & 0xC0) == 0x80 {
            // Command 3: Literal run (count = 1..=63)
            let count = (cmd & 0x3F) as usize;
            if pos.saturating_add(count) > buf.len() {
                return Err(AmeError::DecodeError(format!(
                    "LCW truncated literal run (need {} bytes, {} available)",
                    count,
                    buf.len().saturating_sub(pos)
                )));
            }
            if out.len().saturating_add(count) > MAX_LCW_OUTPUT {
                return Err(AmeError::DecodeError(
                    "LCW decompressed output exceeded maximum safety limit".to_string(),
                ));
            }
            out.extend_from_slice(&buf[pos..pos + count]);
            pos += count;
        } else if cmd == 0xFE {
            // Command 4: RLE byte fill (u16 LE count + fill byte)
            if pos + 3 > buf.len() {
                return Err(AmeError::DecodeError(
                    "LCW truncated RLE fill command".to_string(),
                ));
            }
            let count = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
            let fill = buf[pos + 2];
            pos += 3;

            if out.len().saturating_add(count) > MAX_LCW_OUTPUT {
                return Err(AmeError::DecodeError(
                    "LCW RLE expansion exceeded maximum safety limit".to_string(),
                ));
            }
            out.resize(out.len() + count, fill);
        } else if cmd == 0xFF {
            // Command 5: Long copy (u16 LE count + u16 LE offset)
            if pos + 4 > buf.len() {
                return Err(AmeError::DecodeError(
                    "LCW truncated long copy command".to_string(),
                ));
            }
            let count = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
            let ofs = u16::from_le_bytes([buf[pos + 2], buf[pos + 3]]) as usize;
            pos += 4;

            let mut src = if relative_mode {
                if ofs == 0 || ofs > out.len() {
                    return Err(AmeError::DecodeError(format!(
                        "LCW invalid long relative offset {} at output size {}",
                        ofs,
                        out.len()
                    )));
                }
                out.len() - ofs
            } else {
                if ofs >= out.len() {
                    return Err(AmeError::DecodeError(format!(
                        "LCW invalid long absolute offset {} at output size {}",
                        ofs,
                        out.len()
                    )));
                }
                ofs
            };

            if out.len().saturating_add(count) > MAX_LCW_OUTPUT {
                return Err(AmeError::DecodeError(
                    "LCW long copy exceeded maximum safety limit".to_string(),
                ));
            }
            out.reserve(count);
            for _ in 0..count {
                if src >= out.len() {
                    return Err(AmeError::DecodeError(
                        "LCW long copy read past output buffer".to_string(),
                    ));
                }
                let b = out[src];
                out.push(b);
                src += 1;
            }
        } else {
            // Command 6 (0xC0..=0xFD): Medium copy (count = 3..=64, u16 LE offset)
            if pos + 2 > buf.len() {
                return Err(AmeError::DecodeError(
                    "LCW truncated medium copy command".to_string(),
                ));
            }
            let count = ((cmd & 0x3F) as usize) + 3;
            let ofs = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
            pos += 2;

            let mut src = if relative_mode {
                if ofs == 0 || ofs > out.len() {
                    return Err(AmeError::DecodeError(format!(
                        "LCW invalid medium relative offset {} at output size {}",
                        ofs,
                        out.len()
                    )));
                }
                out.len() - ofs
            } else {
                if ofs >= out.len() {
                    return Err(AmeError::DecodeError(format!(
                        "LCW invalid medium absolute offset {} at output size {}",
                        ofs,
                        out.len()
                    )));
                }
                ofs
            };

            if out.len().saturating_add(count) > MAX_LCW_OUTPUT {
                return Err(AmeError::DecodeError(
                    "LCW medium copy exceeded maximum safety limit".to_string(),
                ));
            }
            out.reserve(count);
            for _ in 0..count {
                if src >= out.len() {
                    return Err(AmeError::DecodeError(
                        "LCW medium copy read past output buffer".to_string(),
                    ));
                }
                let b = out[src];
                out.push(b);
                src += 1;
            }
        }
    }

    Ok(out)
}

#[inline(always)]
fn hash3(data: &[u8], i: usize) -> usize {
    let key = (data[i] as u32) | ((data[i + 1] as u32) << 8) | ((data[i + 2] as u32) << 16);
    (key.wrapping_mul(0x1E35_A7BD) >> (32 - HASH_BITS)) as usize
}

#[inline(always)]
fn rle_run_len(data: &[u8], pos: usize, rle_cap: usize, b0: u8) -> usize {
    let pat64 = (b0 as u64).wrapping_mul(0x0101_0101_0101_0101);
    let mut len = 0usize;
    while len + 8 <= rle_cap {
        let s = pos + len;
        let chunk = u64::from_le_bytes(data[s..s + 8].try_into().unwrap());
        let diff = chunk ^ pat64;
        if diff != 0 {
            return len + ((diff.trailing_zeros() >> 3) as usize);
        }
        len += 8;
    }
    if len == 0 {
        len = 1;
    }
    while len < rle_cap && data[pos + len] == b0 {
        len += 1;
    }
    len
}

#[inline(always)]
fn common_prefix_len(data: &[u8], a: usize, b: usize, limit: usize) -> usize {
    let mut len = 0usize;
    while len + 8 <= limit {
        let va = u64::from_le_bytes(data[a + len..a + len + 8].try_into().unwrap());
        let vb = u64::from_le_bytes(data[b + len..b + len + 8].try_into().unwrap());
        let diff = va ^ vb;
        if diff != 0 {
            return len + ((diff.trailing_zeros() >> 3) as usize);
        }
        len += 8;
    }
    while len < limit && data[a + len] == data[b + len] {
        len += 1;
    }
    len
}

#[inline]
fn flush_literals(out: &mut Vec<u8>, data: &[u8], lit_start: &mut usize, lit_end: usize) {
    let mut s = *lit_start;
    while s < lit_end {
        let chunk = (lit_end - s).min(63);
        out.push(0x80 | (chunk as u8));
        out.extend_from_slice(&data[s..s + chunk]);
        s += chunk;
    }
    *lit_start = lit_end;
}

/// Compresses raw bytes into `out` (clearing any prior contents) using Westwood LCW (Format80)
/// and a reusable [`LcwScratch`] hash workspace with zero per-call heap allocations once warmed.
///
/// When `new_format` is `true`, emits the `0x00` prefix byte so medium and long copies
/// use 16-bit relative back-distances (supporting buffers larger than 64 KiB cleanly).
pub fn compress_lcw_into(
    data: &[u8],
    new_format: bool,
    out: &mut Vec<u8>,
    scratch: &mut LcwScratch,
) {
    out.clear();
    let reserve_hint = data.len().min(65_536) + 16;
    if out.capacity() < reserve_hint {
        out.reserve(reserve_hint - out.capacity());
    }
    if new_format {
        out.push(0x00);
    }
    if data.is_empty() {
        out.push(0x80);
        return;
    }

    let n = data.len();
    scratch.head.fill(u32::MAX);
    if scratch.prev.len() < n {
        scratch.prev.resize(n, u32::MAX);
    }
    let head = &mut *scratch.head;
    let prev = &mut scratch.prev[..n];

    let mut pos = 0usize;
    let mut lit_start = 0usize;

    while pos < n {
        // Check for RLE fill (4+ identical consecutive bytes)
        let b0 = data[pos];
        let rle_cap = (n - pos).min(u16::MAX as usize);
        let rle_len = rle_run_len(data, pos, rle_cap, b0);
        if rle_len >= 4 {
            flush_literals(out, data, &mut lit_start, pos);
            out.push(0xFE);
            out.extend_from_slice(&(rle_len as u16).to_le_bytes());
            out.push(b0);

            // Index only start & tail of long RLE runs to stay O(N) on huge zero buffers
            if pos + 2 < n {
                let h = hash3(data, pos);
                prev[pos] = head[h];
                head[h] = pos as u32;
            }
            if rle_len > 3 {
                let tail = pos + rle_len - 3;
                if tail + 2 < n {
                    let h = hash3(data, tail);
                    prev[tail] = head[h];
                    head[h] = tail as u32;
                }
            }

            pos += rle_len;
            lit_start = pos;
            continue;
        }

        // Hash-chain LZ match search (3+ bytes)
        let mut best_len = 0usize;
        let mut best_pos = 0usize;

        if pos + 3 <= n {
            let h = hash3(data, pos);
            let mut cand = head[h];
            prev[pos] = cand;
            head[h] = pos as u32;

            let max_match = (n - pos).min(u16::MAX as usize);
            let mut probes = 0usize;
            while cand != u32::MAX && probes < MAX_CHAIN_PROBES {
                let cpos = cand as usize;
                let rel = pos - cpos;
                if rel == 0 || rel > 65535 {
                    break;
                }
                // Classic mode can only reach positions <= 65535 for medium/long copies,
                // or rel <= 4095 for short relative copies.
                let can_med_long = new_format || cpos <= 65535;
                let can_short = rel <= 4095;
                if !can_med_long && !can_short {
                    // When pos > 131070 in classic mode, every candidate within rel <= 65535 has
                    // cpos > 65535, and decreasing cpos down prev only grows rel past 4095.
                    if pos > 131_070 {
                        break;
                    }
                    cand = prev[cpos];
                    probes += 1;
                    continue;
                }

                let limit = if can_med_long {
                    max_match
                } else {
                    max_match.min(10)
                };
                if limit > best_len
                    && (best_len < 3 || data[cpos + best_len] == data[pos + best_len])
                {
                    let mlen = common_prefix_len(data, cpos, pos, limit);
                    if mlen >= 3 && mlen > best_len {
                        best_len = mlen;
                        best_pos = cpos;
                        if best_len >= 64 {
                            break;
                        }
                    }
                }
                cand = prev[cpos];
                probes += 1;
            }
        }

        // Decide whether the match beats literal emission
        let rel = pos.saturating_sub(best_pos);
        let use_short = best_len >= 3 && best_len <= 10 && rel >= 1 && rel <= 4095;
        let can_med_long = new_format || best_pos <= 65535;
        let use_medium = !use_short && best_len >= 4 && best_len <= 64 && can_med_long;
        let use_long = !use_short && !use_medium && best_len >= 6 && can_med_long;

        if use_short || use_medium || use_long {
            flush_literals(out, data, &mut lit_start, pos);

            if use_short {
                let cmd = (((best_len - 3) as u8) << 4) | (((rel >> 8) as u8) & 0x0F);
                out.push(cmd);
                out.push((rel & 0xFF) as u8);
            } else if use_medium {
                let cmd = 0xC0 | ((best_len - 3) as u8);
                let ofs = if new_format { rel as u16 } else { best_pos as u16 };
                out.push(cmd);
                out.extend_from_slice(&ofs.to_le_bytes());
            } else {
                let ofs = if new_format { rel as u16 } else { best_pos as u16 };
                out.push(0xFF);
                out.extend_from_slice(&(best_len as u16).to_le_bytes());
                out.extend_from_slice(&ofs.to_le_bytes());
            }

            // Insert skipped positions into hash table (bounded so large matches stay fast)
            let index_limit = (pos + best_len).min(n.saturating_sub(2));
            let mut k = pos + 1;
            let max_step_inserts = (pos + 32).min(index_limit);
            while k < max_step_inserts {
                let h = hash3(data, k);
                prev[k] = head[h];
                head[h] = k as u32;
                k += 1;
            }

            pos += best_len;
            lit_start = pos;
        } else {
            pos += 1;
            // Flush literals periodically so runs don't grow unbounded
            if pos - lit_start >= 63 {
                flush_literals(out, data, &mut lit_start, pos);
            }
        }
    }

    flush_literals(out, data, &mut lit_start, n);
    out.push(0x80);
}

/// Compresses raw bytes using Westwood LCW (Format80).
///
/// When `new_format` is `true`, emits the `0x00` prefix byte so medium and long copies
/// use 16-bit relative back-distances (supporting buffers larger than 64 KiB cleanly).
pub fn compress_lcw(data: &[u8], new_format: bool) -> Vec<u8> {
    thread_local! {
        static TLS_LCW_SCRATCH: RefCell<LcwScratch> = RefCell::new(LcwScratch::new());
    }
    let mut out = Vec::with_capacity(data.len().min(65_536) + 16);
    TLS_LCW_SCRATCH.with(|cell| {
        if let Ok(mut scratch) = cell.try_borrow_mut() {
            compress_lcw_into(data, new_format, &mut out, &mut scratch);
        } else {
            let mut scratch = LcwScratch::new();
            compress_lcw_into(data, new_format, &mut out, &mut scratch);
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pseudo_random_bytes(len: usize, mut seed: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            out.push((seed >> 33) as u8);
        }
        out
    }

    #[test]
    fn lcw_roundtrip_classic_and_new_format() {
        let mut mixed = Vec::new();
        // Repetitive RLE runs
        mixed.extend(std::iter::repeat(0x42u8).take(300));
        // Patterned LZ blocks
        let pat = b"WESTWOOD_VIDEO_BLOCK_DATA_0123456789_ABCDEF_";
        for _ in 0..40 {
            mixed.extend_from_slice(pat);
        }
        // Pseudo-random incompressible section
        mixed.extend_from_slice(&pseudo_random_bytes(4096, 0xCAFE_BABE));
        // More repeating segments past 64 KiB boundary (for new_format test)
        let mut large = mixed.clone();
        while large.len() < 75_000 {
            large.extend_from_slice(pat);
            large.extend(std::iter::repeat(0x00u8).take(128));
        }

        for &new_fmt in &[false, true] {
            let enc = compress_lcw(&mixed, new_fmt);
            assert!(enc.len() < mixed.len(), "LCW should compress mixed payload");
            let dec = decompress_lcw(&enc).expect("decompress mixed");
            assert_eq!(dec, mixed);

            let enc_large = compress_lcw(&large, new_fmt);
            let dec_large = decompress_lcw(&enc_large).expect("decompress >64KB");
            assert_eq!(dec_large, large);

            let rand = pseudo_random_bytes(2048, 0x1234_5678);
            let enc_rand = compress_lcw(&rand, new_fmt);
            let dec_rand = decompress_lcw(&enc_rand).expect("decompress random");
            assert_eq!(dec_rand, rand);

            let empty_enc = compress_lcw(&[], new_fmt);
            assert_eq!(decompress_lcw(&empty_enc).unwrap(), Vec::<u8>::new());
        }
    }

    #[test]
    fn lcw_rejects_malformed_inputs_without_panic() {
        // Out-of-bounds relative copy at start
        assert!(decompress_lcw(&[0x00, 0x10, 0x05, 0x80]).is_err());
        // Truncated literal
        assert!(decompress_lcw(&[0x8A, 0x01, 0x02]).is_err());
        // Truncated RLE
        assert!(decompress_lcw(&[0xFE, 0x10]).is_err());
        // Truncated long copy
        assert!(decompress_lcw(&[0xFF, 0x10, 0x00]).is_err());
        // Invalid absolute offset in classic medium copy
        assert!(decompress_lcw(&[0xC5, 0x99, 0x00, 0x80]).is_err());
    }

    #[test]
    fn lcw_scratch_reuse_and_past_128kb_classic_roundtrip() {
        let mut scratch = LcwScratch::new();
        let mut out = Vec::new();

        // Build >160 KiB payload mimicking 8-bit VPT low/high nibbles past pos > 131_070
        let mut vpt_like = Vec::with_capacity(170_000);
        let pat = [0x01u8, 0x02, 0x03, 0x0F, 0x00, 0x04, 0x05, 0x0F, 0x02, 0x03, 0x01];
        while vpt_like.len() < 165_000 {
            vpt_like.extend_from_slice(&pat);
            vpt_like.extend(std::iter::repeat(0x0Fu8).take(19));
        }
        vpt_like.extend_from_slice(&pseudo_random_bytes(5000, 0x55AA_33CC));

        for &new_fmt in &[false, true] {
            compress_lcw_into(&vpt_like, new_fmt, &mut out, &mut scratch);
            let fresh = {
                let mut fresh_scratch = LcwScratch::new();
                let mut fresh_out = Vec::new();
                compress_lcw_into(&vpt_like, new_fmt, &mut fresh_out, &mut fresh_scratch);
                fresh_out
            };
            assert_eq!(out, fresh, "reused LcwScratch must match fresh LcwScratch bit-for-bit");
            let dec = decompress_lcw(&out).expect("decompress >160KB buffer");
            assert_eq!(dec, vpt_like);
        }

        // Follow with a smaller payload on the same larger `prev` buffer to verify zero stale-chain leakage
        let small = pseudo_random_bytes(777, 0x7777_1111);
        compress_lcw_into(&small, false, &mut out, &mut scratch);
        let mut fresh_scratch = LcwScratch::new();
        let mut fresh_small = Vec::new();
        compress_lcw_into(&small, false, &mut fresh_small, &mut fresh_scratch);
        assert_eq!(out, fresh_small);
        assert_eq!(decompress_lcw(&out).unwrap(), small);
    }
}
