//! Complete pure-Rust Bink 1 (`.bik`, revisions `BIKb`–`BIKi`/`BIKk`) video & audio
//! container parser, stateful frame decoder, and `BIKi` video+audio encoder with
//! quality and target-file-size rate control.

use std::io::{Cursor, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};

use crate::error::{AmeError, AmeResult};
use crate::media::audio::{resample_interleaved_i16, DecodedAudio};
use crate::media::video::bink_audio::{BinkAudioDecoder, BinkAudioEncoder};
use crate::media::video::bink_tables::{
    bink_fdct_u8_8x8, bink_idct_8x8, BINKB_INTER_QUANT, BINKB_INTRA_QUANT, BINK_INTER_QUANT,
    BINK_INTRA_QUANT, BINK_PATTERNS, BINK_RLELENS, BINK_SCAN,
};
use crate::media::video::{
    apply_pcm_volume_gain, video_worker_threads, BatchProgress, VideoAudioTrackInfo,
    VideoByteSource, VideoConvertOptions, VideoInfo, VideoRateControl,
};

// ============================================================================
// Canonical Bink 1 Nibble Huffman Tables (16 Trees x 16 Symbols)
// ============================================================================

/// Code bit lengths for the 16 canonical Bink 1 nibble Huffman trees.
const BINK_TREE_LENS: [[u8; 16]; 16] = [
    [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4],
    [1, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
    [2, 2, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
    [2, 3, 3, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
    [3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5],
    [3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5],
    [2, 4, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5],
    [1, 3, 3, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6],
    [1, 2, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6],
    [1, 3, 4, 4, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6],
    [2, 2, 3, 4, 4, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6],
    [1, 4, 4, 4, 4, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6],
    [2, 2, 2, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6],
    [1, 3, 3, 3, 6, 6, 6, 6, 7, 7, 7, 7, 7, 7, 7, 7],
    [1, 3, 3, 3, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7],
    [2, 2, 3, 3, 3, 6, 6, 6, 6, 6, 7, 7, 7, 7, 7, 7],
];

/// LSB-first code bit patterns for the 16 canonical Bink 1 nibble Huffman trees.
const BINK_TREE_BITS: [[u8; 16]; 16] = [
    [
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
        0x0F,
    ],
    [
        0x00, 0x01, 0x03, 0x05, 0x07, 0x09, 0x0B, 0x0D, 0x0F, 0x13, 0x15, 0x17, 0x19, 0x1B, 0x1D,
        0x1F,
    ],
    [
        0x00, 0x02, 0x01, 0x09, 0x05, 0x15, 0x0D, 0x1D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x17, 0x0F,
        0x1F,
    ],
    [
        0x00, 0x02, 0x06, 0x01, 0x09, 0x05, 0x0D, 0x1D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x17, 0x0F,
        0x1F,
    ],
    [
        0x00, 0x04, 0x02, 0x06, 0x01, 0x09, 0x05, 0x0D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x17, 0x0F,
        0x1F,
    ],
    [
        0x00, 0x04, 0x02, 0x0A, 0x06, 0x0E, 0x01, 0x09, 0x05, 0x0D, 0x03, 0x0B, 0x07, 0x17, 0x0F,
        0x1F,
    ],
    [
        0x00, 0x02, 0x0A, 0x06, 0x0E, 0x01, 0x09, 0x05, 0x0D, 0x03, 0x0B, 0x1B, 0x07, 0x17, 0x0F,
        0x1F,
    ],
    [
        0x00, 0x01, 0x05, 0x03, 0x13, 0x0B, 0x1B, 0x3B, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x01, 0x03, 0x13, 0x0B, 0x2B, 0x1B, 0x3B, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x01, 0x05, 0x0D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x02, 0x01, 0x05, 0x0D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x01, 0x09, 0x05, 0x0D, 0x03, 0x13, 0x0B, 0x1B, 0x07, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x02, 0x01, 0x03, 0x13, 0x0B, 0x1B, 0x3B, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x2F, 0x1F,
        0x3F,
    ],
    [
        0x00, 0x01, 0x05, 0x03, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x4F, 0x2F, 0x6F, 0x1F, 0x5F, 0x3F,
        0x7F,
    ],
    [
        0x00, 0x01, 0x05, 0x03, 0x07, 0x17, 0x37, 0x77, 0x0F, 0x4F, 0x2F, 0x6F, 0x1F, 0x5F, 0x3F,
        0x7F,
    ],
    [
        0x00, 0x02, 0x01, 0x05, 0x03, 0x07, 0x27, 0x17, 0x37, 0x0F, 0x2F, 0x6F, 0x1F, 0x5F, 0x3F,
        0x7F,
    ],
];

/// Fast O(1) 7-bit lookup tables `(code_index, bit_length)` for all 16 Bink nibble trees.
static VLC_LUTS: OnceLock<[[(u8, u8); 128]; 16]> = OnceLock::new();

fn vlc_luts() -> &'static [[(u8, u8); 128]; 16] {
    VLC_LUTS.get_or_init(|| {
        let mut luts = [[(0u8, 4u8); 128]; 16];
        for t in 0..16 {
            for sym_idx in 0..16 {
                let bits = BINK_TREE_BITS[t][sym_idx] as usize;
                let len = BINK_TREE_LENS[t][sym_idx];
                let step = 1usize << len;
                let mut idx = bits;
                while idx < 128 {
                    luts[t][idx] = (sym_idx as u8, len);
                    idx += step;
                }
            }
        }
        luts
    })
}

// ============================================================================
// Bink 1 Block Types & Bundle Indices
// ============================================================================

const SKIP_BLOCK: u8 = 0;
const SCALED_BLOCK: u8 = 1;
const MOTION_BLOCK: u8 = 2;
const RUN_BLOCK: u8 = 3;
const RESIDUE_BLOCK: u8 = 4;
const INTRA_BLOCK: u8 = 5;
const FILL_BLOCK: u8 = 6;
const INTER_BLOCK: u8 = 7;
const PATTERN_BLOCK: u8 = 8;
const RAW_BLOCK: u8 = 9;

const SRC_BLOCK_TYPES: usize = 0;
const SRC_SUB_BLOCK_TYPES: usize = 1;
const SRC_COLORS: usize = 2;
const SRC_PATTERN: usize = 3;
const SRC_X_OFF: usize = 4;
const SRC_Y_OFF: usize = 5;
const SRC_INTRA_DC: usize = 6;
const SRC_INTER_DC: usize = 7;
const SRC_RUN: usize = 8;
const NB_SRC: usize = 9;

// ============================================================================
// LSB-First Bitstream Reader & Writer (32-bit LE word aligned)
// ============================================================================

struct BinkBitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BinkBitReader<'a> {
    #[inline]
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    #[inline]
    fn bits_remaining(&self) -> usize {
        self.data.len().saturating_mul(8).saturating_sub(self.bit_pos)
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

    #[inline]
    fn read_bits(&mut self, count: usize) -> u32 {
        if count == 0 || count > 32 {
            return 0;
        }
        let mut val = 0u32;
        let mut shift = 0usize;
        let mut rem = count;
        while rem > 0 {
            let byte_idx = self.bit_pos >> 3;
            if byte_idx >= self.data.len() {
                break;
            }
            let bit_off = self.bit_pos & 7;
            let take = rem.min(8 - bit_off);
            let mask = (1u32 << take) - 1;
            let chunk = ((self.data[byte_idx] >> bit_off) as u32) & mask;
            val |= chunk << shift;
            self.bit_pos += take;
            shift += take;
            rem -= take;
        }
        val
    }

    #[inline]
    fn peek_7(&self) -> usize {
        let byte_idx = self.bit_pos >> 3;
        if byte_idx >= self.data.len() {
            return 0;
        }
        let bit_off = self.bit_pos & 7;
        let b0 = self.data[byte_idx] as u32;
        let b1 = if byte_idx + 1 < self.data.len() {
            self.data[byte_idx + 1] as u32
        } else {
            0
        };
        (((b0 | (b1 << 8)) >> bit_off) & 0x7F) as usize
    }

    #[inline]
    fn skip_bits(&mut self, n: usize) {
        self.bit_pos = self.bit_pos.saturating_add(n);
    }

    #[inline]
    fn align_32(&mut self) {
        let rem = self.bit_pos & 31;
        if rem != 0 {
            self.bit_pos = self.bit_pos.saturating_add(32 - rem);
        }
    }
}

struct BinkBitWriter {
    bytes: Vec<u8>,
    bit_buf: u64,
    bit_cnt: u32,
}

impl BinkBitWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(cap),
            bit_buf: 0,
            bit_cnt: 0,
        }
    }

    #[inline]
    fn clear(&mut self) {
        self.bytes.clear();
        self.bit_buf = 0;
        self.bit_cnt = 0;
    }

    #[inline]
    fn total_bits(&self) -> usize {
        self.bytes.len() * 8 + self.bit_cnt as usize
    }

    #[inline]
    fn write_bit(&mut self, bit: u32) {
        self.bit_buf |= ((bit & 1) as u64) << self.bit_cnt;
        self.bit_cnt += 1;
        if self.bit_cnt >= 32 {
            self.bytes
                .extend_from_slice(&(self.bit_buf as u32).to_le_bytes());
            self.bit_buf >>= 32;
            self.bit_cnt -= 32;
        }
    }

    #[inline]
    fn write_bits(&mut self, val: u32, count: usize) {
        if count == 0 {
            return;
        }
        debug_assert!(count <= 32);
        let mask = if count >= 32 {
            u32::MAX as u64
        } else {
            (1u64 << count) - 1
        };
        self.bit_buf |= ((val as u64) & mask) << self.bit_cnt;
        self.bit_cnt += count as u32;
        if self.bit_cnt >= 32 {
            self.bytes
                .extend_from_slice(&(self.bit_buf as u32).to_le_bytes());
            self.bit_buf >>= 32;
            self.bit_cnt -= 32;
        }
    }

    /// Append all bits written into `other` directly onto `self` in 32-bit word chunks.
    fn append_writer(&mut self, other: &BinkBitWriter) {
        let mut i = 0usize;
        while i + 4 <= other.bytes.len() {
            let w = u32::from_le_bytes([
                other.bytes[i],
                other.bytes[i + 1],
                other.bytes[i + 2],
                other.bytes[i + 3],
            ]);
            self.write_bits(w, 32);
            i += 4;
        }
        while i < other.bytes.len() {
            self.write_bits(other.bytes[i] as u32, 8);
            i += 1;
        }
        if other.bit_cnt > 0 {
            self.write_bits(other.bit_buf as u32, other.bit_cnt as usize);
        }
    }

    #[inline]
    fn flush_pending_bytes(&mut self) {
        while self.bit_cnt >= 8 {
            self.bytes.push(self.bit_buf as u8);
            self.bit_buf >>= 8;
            self.bit_cnt -= 8;
        }
        if self.bit_cnt > 0 {
            self.bytes.push(self.bit_buf as u8);
            self.bit_buf = 0;
            self.bit_cnt = 0;
        }
    }

    #[inline]
    fn align_32(&mut self) {
        let rem = self.total_bits() & 31;
        if rem != 0 {
            self.write_bits(0, 32 - rem);
        }
        self.flush_pending_bytes();
    }

    #[cfg(test)]
    fn into_bytes(mut self) -> Vec<u8> {
        self.flush_pending_bytes();
        self.bytes
    }
}

// ============================================================================
// Bink 1 Nibble Huffman Tree Construction, Read, Write & Encode
// ============================================================================

#[derive(Clone, Debug)]
struct BinkTree {
    vlc_num: u8,
    syms: [u8; 16],
}

impl Default for BinkTree {
    fn default() -> Self {
        Self {
            vlc_num: 0,
            syms: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        }
    }
}

impl BinkTree {
    fn identity() -> Self {
        Self::default()
    }

    #[inline]
    fn decode_sym(&self, br: &mut BinkBitReader<'_>) -> u8 {
        if self.vlc_num == 0 {
            return br.read_bits(4) as u8;
        }
        let lut = &vlc_luts()[(self.vlc_num & 15) as usize];
        let (code_idx, bit_len) = lut[br.peek_7()];
        br.skip_bits(bit_len as usize);
        self.syms[code_idx as usize]
    }

    /// Build reverse lookup table `sym -> (bits, len)` for fast encoding.
    fn encode_lut(&self) -> [(u8, u8); 16] {
        let t = (self.vlc_num & 15) as usize;
        let mut out = [(0u8, 4u8); 16];
        for code_idx in 0..16 {
            let sym = (self.syms[code_idx] & 15) as usize;
            out[sym] = (BINK_TREE_BITS[t][code_idx], BINK_TREE_LENS[t][code_idx]);
        }
        out
    }
}

fn merge_lists(br: &mut BinkBitReader<'_>, dst: &mut [u8], src: &[u8], size: usize) {
    let mut i1 = 0usize;
    let mut i2 = 0usize;
    let mut out = 0usize;
    let s1 = &src[0..size];
    let s2 = &src[size..size * 2];

    while i1 < size && i2 < size {
        if br.read_bit() == 0 {
            dst[out] = s1[i1];
            i1 += 1;
        } else {
            dst[out] = s2[i2];
            i2 += 1;
        }
        out += 1;
    }
    while i1 < size {
        dst[out] = s1[i1];
        i1 += 1;
        out += 1;
    }
    while i2 < size {
        dst[out] = s2[i2];
        i2 += 1;
        out += 1;
    }
}

fn read_tree(br: &mut BinkBitReader<'_>) -> BinkTree {
    let vlc_num = br.read_bits(4) as u8;
    if vlc_num == 0 {
        return BinkTree::identity();
    }

    let mut syms = [0u8; 16];
    if br.read_bit() != 0 {
        // Explicit short prefix list mode (1..=8 top symbols, remainder ascending)
        let len = br.read_bits(3) as usize;
        let mut in_use = [false; 16];
        let mut pos = 0usize;
        for _ in 0..=len {
            let s = br.read_bits(4) as u8;
            if pos < 16 {
                syms[pos] = s;
                pos += 1;
            }
            in_use[s as usize] = true;
        }
        for s in 0..16u8 {
            if !in_use[s as usize] && pos < 16 {
                syms[pos] = s;
                pos += 1;
            }
        }
    } else {
        // Canonical Bink 1 bottom-up merge-sort permutation with 2-bit pass count (`0..=3` -> 1..=4 passes)
        let passes = br.read_bits(2) as usize;
        let mut tmp1 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15u8];
        let mut tmp2 = [0u8; 16];
        for p in 0..=passes {
            let size = 1usize << p;
            let step = size << 1;
            for j in (0..16).step_by(step) {
                merge_lists(br, &mut tmp2[j..j + step], &tmp1[j..j + step], size);
            }
            tmp1 = tmp2;
        }
        syms = tmp1;
    }

    BinkTree { vlc_num, syms }
}

/// Check if `syms` can be represented by the short explicit list mode (`<= 8` prefix symbols
/// followed by all remaining unused symbols in strictly ascending order).
fn short_list_prefix_len(syms: &[u8; 16]) -> Option<usize> {
    for k in 1..=8 {
        let mut used = [false; 16];
        let mut dup = false;
        for &s in &syms[..k] {
            if used[s as usize] {
                dup = true;
                break;
            }
            used[s as usize] = true;
        }
        if dup {
            return None;
        }
        let mut pos = k;
        let mut ok = true;
        for s in 0..16u8 {
            if !used[s as usize] {
                if syms[pos] != s {
                    ok = false;
                    break;
                }
                pos += 1;
            }
        }
        if ok && pos == 16 {
            return Some(k);
        }
    }
    None
}

fn write_tree(bw: &mut BinkBitWriter, tree: &BinkTree) {
    bw.write_bits(tree.vlc_num as u32, 4);
    if tree.vlc_num == 0 {
        return;
    }

    if let Some(k) = short_list_prefix_len(&tree.syms) {
        bw.write_bit(1);
        bw.write_bits((k - 1) as u32, 3);
        for &s in &tree.syms[..k] {
            bw.write_bits(s as u32, 4);
        }
        return;
    }

    // Full merge-sort encoding: replay bottom-up merge sort by target rank (4 passes: passes=3)
    bw.write_bit(0);
    bw.write_bits(3, 2);
    let mut rank = [0u8; 16];
    for (idx, &sym) in tree.syms.iter().enumerate() {
        rank[(sym & 15) as usize] = idx as u8;
    }

    let mut cur = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15u8];
    let mut nxt = [0u8; 16];
    for size in [1usize, 2, 4, 8] {
        for base in (0..16).step_by(size * 2) {
            let mut i1 = 0usize;
            let mut i2 = 0usize;
            let mut out = base;
            while i1 < size && i2 < size {
                let a = cur[base + i1];
                let b = cur[base + size + i2];
                if rank[a as usize] < rank[b as usize] {
                    bw.write_bit(0);
                    nxt[out] = a;
                    i1 += 1;
                } else {
                    bw.write_bit(1);
                    nxt[out] = b;
                    i2 += 1;
                }
                out += 1;
            }
            while i1 < size {
                nxt[out] = cur[base + i1];
                i1 += 1;
                out += 1;
            }
            while i2 < size {
                nxt[out] = cur[base + size + i2];
                i2 += 1;
                out += 1;
            }
        }
        cur = nxt;
    }
}

/// Choose the minimum-bit Bink 1 nibble Huffman tree for a 16-symbol histogram.
fn choose_best_tree(counts: &[u32; 16]) -> BinkTree {
    let total: u32 = counts.iter().sum();
    if total == 0 {
        return BinkTree::identity();
    }

    // Sort symbols by descending frequency (ties broken by ascending symbol value so
    // unused zero-count tail stays naturally ascending for compact short-list headers!)
    let mut syms = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15u8];
    syms.sort_by(|&a, &b| counts[b as usize].cmp(&counts[a as usize]).then(a.cmp(&b)));

    let header_extra_bits: u64 = match short_list_prefix_len(&syms) {
        Some(k) => (1 + 3 + k * 4) as u64,
        None => 54,
    };

    let mut best_tree_idx = 0u8;
    let mut best_cost = (total as u64) * 4; // Tree 0: 4 bits header (baseline 0 extra) + 4 bits/sym

    for t in 1..16usize {
        let mut cost = header_extra_bits;
        for (pos, &sym) in syms.iter().enumerate() {
            cost += counts[sym as usize] as u64 * BINK_TREE_LENS[t][pos] as u64;
        }
        if cost < best_cost {
            best_cost = cost;
            best_tree_idx = t as u8;
        }
    }

    if best_tree_idx == 0 {
        BinkTree::identity()
    } else {
        BinkTree {
            vlc_num: best_tree_idx,
            syms,
        }
    }
}

// ============================================================================
// Container Header & Inspection (`inspect_bink`)
// ============================================================================

#[derive(Debug, Clone)]
struct BinkAudioHeader {
    track_id: u32,
    sample_rate: u16,
    channels: u16,
    use_dct: bool,
}

#[derive(Debug, Clone)]
struct BinkHeader {
    rev: u8,
    file_size: u64,
    frame_count: u32,
    width: u32,
    height: u32,
    fps_num: u32,
    fps_den: u32,
    has_alpha: bool,
    is_grayscale: bool,
    audio_tracks: Vec<BinkAudioHeader>,
    index_offset: usize,
}

fn read_u16_le(bytes: &[u8], off: usize) -> AmeResult<u16> {
    if off + 2 > bytes.len() {
        return Err(AmeError::DecodeError(
            "Truncated Bink 1 header while reading u16".to_string(),
        ));
    }
    Ok(u16::from_le_bytes([bytes[off], bytes[off + 1]]))
}

fn read_u32_le(bytes: &[u8], off: usize) -> AmeResult<u32> {
    if off + 4 > bytes.len() {
        return Err(AmeError::DecodeError(
            "Truncated Bink 1 header while reading u32".to_string(),
        ));
    }
    Ok(u32::from_le_bytes([
        bytes[off],
        bytes[off + 1],
        bytes[off + 2],
        bytes[off + 3],
    ]))
}

fn parse_bink_header(bytes: &[u8]) -> AmeResult<BinkHeader> {
    if bytes.len() < 44 {
        return Err(AmeError::DecodeError(
            "Bink file is shorter than the 44-byte container header".to_string(),
        ));
    }
    if &bytes[0..3] == b"KB2" {
        return Err(AmeError::UnsupportedFormat(
            "Bink 2 (.bk2) is not supported; only Bink 1 (BIKb–BIKi) is supported.".to_string(),
        ));
    }
    if &bytes[0..3] != b"BIK" {
        return Err(AmeError::DecodeError(
            "Missing 'BIK' signature in Bink 1 header".to_string(),
        ));
    }

    let rev = bytes[3];
    if !matches!(rev, b'b' | b'd' | b'f' | b'g' | b'h' | b'i' | b'k') {
        return Err(AmeError::UnsupportedFormat(format!(
            "Unsupported Bink revision 'BIK{}'",
            rev as char
        )));
    }

    let file_size = read_u32_le(bytes, 4)? as u64 + 8;
    let frame_count = read_u32_le(bytes, 8)?;
    let _largest_frame = read_u32_le(bytes, 12)?;
    let _frame_count2 = read_u32_le(bytes, 16)?;
    let width = read_u32_le(bytes, 20)?;
    let height = read_u32_le(bytes, 24)?;
    let fps_num = read_u32_le(bytes, 28)?;
    let fps_den = read_u32_le(bytes, 32)?.max(1);
    let video_flags = read_u32_le(bytes, 36)?;
    let num_audio_tracks = read_u32_le(bytes, 40)? as usize;

    if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
        return Err(AmeError::DecodeError(format!(
            "Invalid Bink video dimensions: {width}x{height}"
        )));
    }
    if num_audio_tracks > 256 {
        return Err(AmeError::DecodeError(format!(
            "Implausible Bink audio track count: {num_audio_tracks}"
        )));
    }

    let has_alpha = (video_flags & 0x0010_0000) != 0;
    let is_grayscale = (video_flags & 0x0002_0000) != 0;

    let mut pos = 44usize;
    if rev == b'b' {
        pos += 4;
    }

    let mut audio_tracks = Vec::with_capacity(num_audio_tracks);
    if num_audio_tracks > 0 {
        let needed = pos + num_audio_tracks * 12;
        if bytes.len() < needed {
            return Err(AmeError::DecodeError(
                "Truncated Bink audio track header table".to_string(),
            ));
        }
        // First table: max_in_size (u32 LE per track)
        pos += num_audio_tracks * 4;
        // Second table: (sample_rate: u16 LE, flags: u16 LE) per track
        let mut sr_flags = Vec::with_capacity(num_audio_tracks);
        for _ in 0..num_audio_tracks {
            let sr = read_u16_le(bytes, pos)?;
            let fl = read_u16_le(bytes, pos + 2)?;
            sr_flags.push((sr, fl));
            pos += 4;
        }
        // Third table: track_id (u32 LE per track)
        for (sr, fl) in sr_flags {
            let track_id = read_u32_le(bytes, pos)?;
            pos += 4;
            audio_tracks.push(BinkAudioHeader {
                track_id,
                sample_rate: sr,
                channels: if (fl & 0x2000) != 0 { 2 } else { 1 },
                use_dct: (fl & 0x1000) != 0,
            });
        }
    }

    Ok(BinkHeader {
        rev,
        file_size,
        frame_count,
        width,
        height,
        fps_num,
        fps_den,
        has_alpha,
        is_grayscale,
        audio_tracks,
        index_offset: pos,
    })
}

fn header_to_video_info(hdr: &BinkHeader, actual_size: u64) -> VideoInfo {
    let fps = if hdr.fps_num > 0 {
        hdr.fps_num as f64 / hdr.fps_den as f64
    } else {
        15.0
    };
    let duration_ms = if fps > 0.0 && hdr.frame_count > 0 {
        ((hdr.frame_count as f64 / fps) * 1000.0).round() as u64
    } else {
        0
    };

    let audio_tracks = hdr
        .audio_tracks
        .iter()
        .enumerate()
        .map(|(idx, trk)| VideoAudioTrackInfo {
            index: idx,
            track_id: Some(trk.track_id),
            sample_rate: trk.sample_rate as u32,
            channels: trk.channels,
            bits_per_sample: 16,
            codec: if trk.use_dct {
                "Bink Audio (DCT)".to_string()
            } else {
                "Bink Audio (RDFT)".to_string()
            },
        })
        .collect();

    VideoInfo {
        format: "BIK".to_string(),
        revision: format!("BIK{}", hdr.rev as char),
        codec: "Bink Video 1".to_string(),
        width: hdr.width,
        height: hdr.height,
        fps,
        frame_count: hdr.frame_count,
        duration_ms,
        file_size: actual_size.max(hdr.file_size),
        has_alpha: hdr.has_alpha,
        is_native_html5: false,
        audio_tracks,
    }
}

/// Inspect Bink 1 metadata from header bytes (safe on partial head reads >= 44B + audio tables).
pub fn inspect_bink(bytes: &[u8]) -> AmeResult<VideoInfo> {
    let hdr = parse_bink_header(bytes)?;
    Ok(header_to_video_info(&hdr, bytes.len() as u64))
}

// ============================================================================
// Bink 1 Bundle State & Row Decoders
// ============================================================================

#[inline]
fn floor_log2_u32(n: u32) -> usize {
    if n <= 1 {
        0
    } else {
        (31 - n.leading_zeros()) as usize
    }
}

struct Bundle {
    len: usize,
    tree: BinkTree,
    active: bool,
    cur_ptr: usize,
    data_u8: Vec<u8>,
    data_i16: Vec<i16>,
}

impl Bundle {
    fn new() -> Self {
        Self {
            len: 10,
            tree: BinkTree::identity(),
            active: true,
            cur_ptr: 0,
            data_u8: Vec::new(),
            data_i16: Vec::new(),
        }
    }

    #[inline]
    fn needs_refill_u8(&self) -> bool {
        self.active && self.cur_ptr >= self.data_u8.len()
    }

    #[inline]
    fn needs_refill_i16(&self) -> bool {
        self.active && self.cur_ptr >= self.data_i16.len()
    }

    #[inline]
    fn next_u8(&mut self) -> u8 {
        if self.cur_ptr < self.data_u8.len() {
            let v = self.data_u8[self.cur_ptr];
            self.cur_ptr += 1;
            v
        } else {
            0
        }
    }

    #[inline]
    fn next_i16(&mut self) -> i16 {
        if self.cur_ptr < self.data_i16.len() {
            let v = self.data_i16[self.cur_ptr];
            self.cur_ptr += 1;
            v
        } else {
            0
        }
    }
}

fn init_bundle_lengths(bundles: &mut [Bundle; NB_SRC], plane_w: usize, bw: usize) {
    let w_aligned = ((plane_w.max(8) + 7) & !7) as u32;
    let bw32 = bw.max(1) as u32;

    bundles[SRC_BLOCK_TYPES].len = floor_log2_u32((w_aligned >> 3) + 511) + 1;
    bundles[SRC_SUB_BLOCK_TYPES].len = floor_log2_u32((w_aligned >> 4) + 511) + 1;
    bundles[SRC_COLORS].len = floor_log2_u32(bw32.saturating_mul(64) + 511) + 1;
    bundles[SRC_INTRA_DC].len = floor_log2_u32(bw32 + 511) + 1;
    bundles[SRC_INTER_DC].len = floor_log2_u32(bw32 + 511) + 1;
    bundles[SRC_X_OFF].len = floor_log2_u32(bw32 + 511) + 1;
    bundles[SRC_Y_OFF].len = floor_log2_u32(bw32 + 511) + 1;
    bundles[SRC_PATTERN].len = floor_log2_u32((bw32 << 3) + 511) + 1;
    bundles[SRC_RUN].len = floor_log2_u32(bw32.saturating_mul(48) + 511) + 1;
}

fn read_block_types_chunk(br: &mut BinkBitReader<'_>, b: &mut Bundle) {
    if !b.needs_refill_u8() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_u8.clear();
    b.data_u8.reserve(count);
    b.cur_ptr = 0;

    if br.read_bit() != 0 {
        let v = br.read_bits(4) as u8;
        b.data_u8.resize(count, v);
    } else {
        let mut last = 0u8;
        while b.data_u8.len() < count {
            let v = b.tree.decode_sym(br);
            if v < 12 {
                b.data_u8.push(v);
                last = v;
            } else {
                let run = BINK_RLELENS[((v - 12) as usize).min(3)] as usize;
                let n = run.min(count - b.data_u8.len());
                for _ in 0..n {
                    b.data_u8.push(last);
                }
            }
        }
    }
}

fn read_colors_chunk(
    br: &mut BinkBitReader<'_>,
    b: &mut Bundle,
    col_high: &[BinkTree; 16],
    col_lastval: &mut u8,
) {
    if !b.needs_refill_u8() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_u8.clear();
    b.data_u8.reserve(count);
    b.cur_ptr = 0;

    if br.read_bit() != 0 {
        let hi = col_high[(*col_lastval & 15) as usize].decode_sym(br);
        *col_lastval = hi;
        let lo = b.tree.decode_sym(br);
        let v = (hi << 4) | lo;
        b.data_u8.resize(count, v);
    } else {
        for _ in 0..count {
            let hi = col_high[(*col_lastval & 15) as usize].decode_sym(br);
            *col_lastval = hi;
            let lo = b.tree.decode_sym(br);
            b.data_u8.push((hi << 4) | lo);
        }
    }
}

fn read_patterns_chunk(br: &mut BinkBitReader<'_>, b: &mut Bundle) {
    if !b.needs_refill_u8() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_u8.clear();
    b.data_u8.reserve(count);
    b.cur_ptr = 0;

    for _ in 0..count {
        let lo = b.tree.decode_sym(br);
        let hi = b.tree.decode_sym(br);
        b.data_u8.push(lo | (hi << 4));
    }
}

fn read_motion_chunk(br: &mut BinkBitReader<'_>, b: &mut Bundle) {
    if !b.needs_refill_u8() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_u8.clear();
    b.data_u8.reserve(count);
    b.cur_ptr = 0;

    if br.read_bit() != 0 {
        let mut v = br.read_bits(4) as i8;
        if v != 0 && br.read_bit() != 0 {
            v = -v;
        }
        b.data_u8.resize(count, v as u8);
    } else {
        for _ in 0..count {
            let mut v = b.tree.decode_sym(br) as i8;
            if v != 0 && br.read_bit() != 0 {
                v = -v;
            }
            b.data_u8.push(v as u8);
        }
    }
}

fn read_dcs_chunk(br: &mut BinkBitReader<'_>, b: &mut Bundle, start_bits: usize, has_sign: bool) {
    if !b.needs_refill_i16() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_i16.clear();
    b.data_i16.reserve(count);
    b.cur_ptr = 0;

    let first_bits = start_bits.saturating_sub(if has_sign { 1 } else { 0 });
    let mut v = br.read_bits(first_bits) as i32;
    if has_sign && v != 0 && br.read_bit() != 0 {
        v = -v;
    }
    b.data_i16.push(v as i16);

    let mut rem = count - 1;
    while rem > 0 {
        let grp = rem.min(8);
        let bsize = br.read_bits(4) as usize;
        if bsize != 0 {
            for _ in 0..grp {
                let mut delta = br.read_bits(bsize) as i32;
                if delta != 0 && br.read_bit() != 0 {
                    delta = -delta;
                }
                v = v.wrapping_add(delta);
                b.data_i16.push(v as i16);
            }
        } else {
            for _ in 0..grp {
                b.data_i16.push(v as i16);
            }
        }
        rem -= grp;
    }
}

fn read_runs_chunk(br: &mut BinkBitReader<'_>, b: &mut Bundle) {
    if !b.needs_refill_u8() {
        return;
    }
    let count = br.read_bits(b.len) as usize;
    if count == 0 {
        b.active = false;
        return;
    }
    b.data_u8.clear();
    b.data_u8.reserve(count);
    b.cur_ptr = 0;

    if br.read_bit() != 0 {
        let v = br.read_bits(4) as u8;
        b.data_u8.resize(count, v);
    } else {
        for _ in 0..count {
            b.data_u8.push(b.tree.decode_sym(br));
        }
    }
}

// ============================================================================
// Bink 1 DCT Coefficient Bitplane Decoder & Matching Encoder + Residue Decoder
// ============================================================================

#[inline]
fn read_signed_mag(br: &mut BinkBitReader<'_>, bits: usize) -> i32 {
    if bits == 0 {
        if br.read_bit() != 0 {
            -1
        } else {
            1
        }
    } else {
        let mag = (br.read_bits(bits) | (1u32 << bits)) as i32;
        if br.read_bit() != 0 {
            -mag
        } else {
            mag
        }
    }
}

#[inline]
fn write_signed_mag_fast(bw: &mut BinkBitWriter, val: i32, mag: u32, bits: usize) {
    let neg = if val < 0 { 1u32 } else { 0u32 };
    if bits == 0 {
        bw.write_bit(neg);
    } else {
        let low = mag & ((1u32 << bits) - 1);
        bw.write_bits(low | (neg << bits), bits + 1);
    }
}

#[inline]
fn dct_range_mask_64(start: usize, len: usize) -> u64 {
    let end = (start + len).min(64);
    if start >= end {
        return 0;
    }
    let width = end - start;
    let ones = if width >= 64 {
        u64::MAX
    } else {
        (1u64 << width) - 1
    };
    ones << start
}

/// Bit-exact O(1)-bitmask encoder corresponding to `read_dct_coeffs`.
/// `q_scan[1..64]` holds quantized AC coefficients in `BINK_SCAN` order, and `abs_q[1..64]` holds
/// their clamped unsigned magnitudes (`<= 32_767`).
fn encode_dct_coeffs_with_abs(
    bw: &mut BinkBitWriter,
    q_scan: &[i32; 64],
    abs_q: &[u16; 64],
    max_abs: u32,
    quant_idx: usize,
) {
    if max_abs == 0 {
        bw.write_bits(((quant_idx as u32) & 15) << 4, 8);
        return;
    }

    let bits_hdr = (32 - max_abs.leading_zeros()).clamp(1, 15);
    bw.write_bits(bits_hdr, 4);

    let mut coef_list = [0u8; 128];
    let mut mode_list = [0u8; 128];
    let mut list_start = 64usize;
    let mut list_end = 64usize;

    let init_items: [(u8, u8); 6] = [(4, 0), (24, 0), (44, 0), (1, 3), (2, 3), (3, 3)];
    for (ci, m) in init_items {
        coef_list[list_end] = ci;
        mode_list[list_end] = m;
        list_end += 1;
    }

    let mut unemitted: u64 = !1u64;

    for bits in (0..(bits_hdr as usize)).rev() {
        let mask16 = 1u16 << bits;
        let mut plane_sig: u64 = 0;
        let mut rem = unemitted;
        while rem != 0 {
            let k = rem.trailing_zeros() as usize;
            if (abs_q[k] & mask16) != 0 {
                plane_sig |= 1u64 << k;
            }
            rem &= rem - 1;
        }

        let mut list_pos = list_start;
        while list_pos < list_end {
            let mut ccoef = coef_list[list_pos] as usize;
            let mode = mode_list[list_pos];
            if ccoef == 0 && mode == 0 {
                list_pos += 1;
                continue;
            }

            let active = plane_sig & unemitted;
            let sig = match mode {
                0 => (active & dct_range_mask_64(ccoef, 20)) != 0,
                1 => (active & dct_range_mask_64(ccoef, 16)) != 0,
                2 => (active & dct_range_mask_64(ccoef, 4)) != 0,
                3 => (active & (1u64 << ccoef)) != 0,
                _ => false,
            };

            if !sig {
                bw.write_bit(0);
                list_pos += 1;
                continue;
            }

            bw.write_bit(1);
            match mode {
                0 => {
                    coef_list[list_pos] = (ccoef + 4) as u8;
                    mode_list[list_pos] = 1;
                    for _ in 0..4 {
                        let bit = 1u64 << ccoef;
                        if (plane_sig & unemitted & bit) != 0 {
                            bw.write_bit(0);
                            write_signed_mag_fast(
                                bw,
                                q_scan[ccoef].clamp(-32_767, 32_767),
                                abs_q[ccoef] as u32,
                                bits,
                            );
                            unemitted &= !bit;
                        } else {
                            bw.write_bit(1);
                            list_start -= 1;
                            coef_list[list_start] = ccoef as u8;
                            mode_list[list_start] = 3;
                        }
                        ccoef += 1;
                    }
                }
                2 => {
                    coef_list[list_pos] = 0;
                    mode_list[list_pos] = 0;
                    list_pos += 1;
                    for _ in 0..4 {
                        let bit = 1u64 << ccoef;
                        if (plane_sig & unemitted & bit) != 0 {
                            bw.write_bit(0);
                            write_signed_mag_fast(
                                bw,
                                q_scan[ccoef].clamp(-32_767, 32_767),
                                abs_q[ccoef] as u32,
                                bits,
                            );
                            unemitted &= !bit;
                        } else {
                            bw.write_bit(1);
                            list_start -= 1;
                            coef_list[list_start] = ccoef as u8;
                            mode_list[list_start] = 3;
                        }
                        ccoef += 1;
                    }
                }
                1 => {
                    mode_list[list_pos] = 2;
                    for _ in 0..3 {
                        ccoef += 4;
                        coef_list[list_end] = ccoef as u8;
                        mode_list[list_end] = 2;
                        list_end += 1;
                    }
                }
                3 => {
                    coef_list[list_pos] = 0;
                    mode_list[list_pos] = 0;
                    list_pos += 1;
                    write_signed_mag_fast(
                        bw,
                        q_scan[ccoef].clamp(-32_767, 32_767),
                        abs_q[ccoef] as u32,
                        bits,
                    );
                    unemitted &= !(1u64 << ccoef);
                }
                _ => {
                    list_pos += 1;
                }
            }
        }
    }

    bw.write_bits((quant_idx & 15) as u32, 4);
}

#[cfg(test)]
fn encode_dct_coeffs(bw: &mut BinkBitWriter, q_scan: &[i32; 64], quant_idx: usize) {
    let mut abs_q = [0u16; 64];
    let mut max_abs = 0u32;
    for si in 1..64 {
        let a = q_scan[si].unsigned_abs().min(32_767);
        abs_q[si] = a as u16;
        if a > max_abs {
            max_abs = a;
        }
    }
    encode_dct_coeffs_with_abs(bw, q_scan, &abs_q, max_abs, quant_idx);
}

fn read_dct_coeffs(
    br: &mut BinkBitReader<'_>,
    block: &mut [i32; 64],
    quant_tables: &[[u32; 64]; 16],
    fixed_q: Option<usize>,
) -> usize {
    let bits_hdr = br.read_bits(4) as usize;

    let mut coef_idx = [0usize; 64];
    let mut coef_count = 0usize;

    if bits_hdr > 0 {
        let mut coef_list = [0usize; 128];
        let mut mode_list = [0u8; 128];
        let mut list_start = 64usize;
        let mut list_end = 64usize;

        let init_items: [(usize, u8); 6] = [(4, 0), (24, 0), (44, 0), (1, 3), (2, 3), (3, 3)];
        for (ci, m) in init_items {
            coef_list[list_end] = ci;
            mode_list[list_end] = m;
            list_end += 1;
        }

        for bits in (0..bits_hdr).rev() {
            let mut list_pos = list_start;
            while list_pos < list_end {
                let mut ccoef = coef_list[list_pos];
                let mode = mode_list[list_pos];
                if (ccoef == 0 && mode == 0) || br.read_bit() == 0 {
                    list_pos += 1;
                    continue;
                }
                match mode {
                    0 => {
                        coef_list[list_pos] = ccoef + 4;
                        mode_list[list_pos] = 1;
                        for _ in 0..4 {
                            if br.read_bit() != 0 {
                                if list_start > 0 {
                                    list_start -= 1;
                                    coef_list[list_start] = ccoef;
                                    mode_list[list_start] = 3;
                                }
                            } else if ccoef < 64 {
                                let val = read_signed_mag(br, bits);
                                block[BINK_SCAN[ccoef]] = val;
                                if coef_count < 64 {
                                    coef_idx[coef_count] = ccoef;
                                    coef_count += 1;
                                }
                            }
                            ccoef += 1;
                        }
                    }
                    2 => {
                        coef_list[list_pos] = 0;
                        mode_list[list_pos] = 0;
                        list_pos += 1;
                        for _ in 0..4 {
                            if br.read_bit() != 0 {
                                if list_start > 0 {
                                    list_start -= 1;
                                    coef_list[list_start] = ccoef;
                                    mode_list[list_start] = 3;
                                }
                            } else if ccoef < 64 {
                                let val = read_signed_mag(br, bits);
                                block[BINK_SCAN[ccoef]] = val;
                                if coef_count < 64 {
                                    coef_idx[coef_count] = ccoef;
                                    coef_count += 1;
                                }
                            }
                            ccoef += 1;
                        }
                    }
                    1 => {
                        mode_list[list_pos] = 2;
                        for _ in 0..3 {
                            ccoef += 4;
                            if list_end < 128 {
                                coef_list[list_end] = ccoef;
                                mode_list[list_end] = 2;
                                list_end += 1;
                            }
                        }
                    }
                    3 => {
                        coef_list[list_pos] = 0;
                        mode_list[list_pos] = 0;
                        list_pos += 1;
                        if ccoef < 64 {
                            let val = read_signed_mag(br, bits);
                            block[BINK_SCAN[ccoef]] = val;
                            if coef_count < 64 {
                                coef_idx[coef_count] = ccoef;
                                coef_count += 1;
                            }
                        }
                    }
                    _ => {
                        list_pos += 1;
                    }
                }
            }
        }
    }

    // Canonical Bink 1 ALWAYS reads 4-bit quantizer index even when bits_hdr == 0
    let quant_idx = fixed_q.unwrap_or_else(|| br.read_bits(4) as usize).min(15);
    let qtbl = &quant_tables[quant_idx];

    // Canonical Bink 1 dequantization: scale DC by qtbl[0] and AC by scan-ordered qtbl[ci]
    block[0] = ((block[0] as i64 * qtbl[0] as i64) >> 11) as i32;
    for &ci in &coef_idx[..coef_count] {
        let pos = BINK_SCAN[ci];
        block[pos] = ((block[pos] as i64 * qtbl[ci] as i64) >> 11) as i32;
    }

    coef_count
}

fn read_residue(br: &mut BinkBitReader<'_>, block: &mut [i16; 64], mut masks_count: i32) {
    let mut coef_list = [0usize; 128];
    let mut mode_list = [0u8; 128];
    let mut list_start = 64usize;
    let mut list_end = 64usize;

    let init_items: [(usize, u8); 4] = [(4, 0), (24, 0), (44, 0), (0, 2)];
    for (ci, m) in init_items {
        coef_list[list_end] = ci;
        mode_list[list_end] = m;
        list_end += 1;
    }

    let mut nz_coeff = [0usize; 64];
    let mut nz_count = 0usize;
    let mut mask: i16 = 1i16 << (br.read_bits(3) as usize);

    while mask > 0 {
        // Refine already-significant coefficients (`masks_count` decrements only on bit == 1)
        for &pos in &nz_coeff[..nz_count] {
            if br.read_bit() != 0 {
                if block[pos] < 0 {
                    block[pos] = block[pos].saturating_sub(mask);
                } else {
                    block[pos] = block[pos].saturating_add(mask);
                }
                masks_count -= 1;
                if masks_count < 0 {
                    return;
                }
            }
        }

        // Traverse active coefficient groups/items
        let mut list_pos = list_start;
        while list_pos < list_end {
            let mut ccoef = coef_list[list_pos];
            let mode = mode_list[list_pos];
            if (ccoef == 0 && mode == 0) || br.read_bit() == 0 {
                list_pos += 1;
                continue;
            }
            match mode {
                0 => {
                    coef_list[list_pos] = ccoef + 4;
                    mode_list[list_pos] = 1;
                    for _ in 0..4 {
                        if br.read_bit() != 0 {
                            if list_start > 0 {
                                list_start -= 1;
                                coef_list[list_start] = ccoef;
                                mode_list[list_start] = 3;
                            }
                        } else if ccoef < 64 {
                            let v = if br.read_bit() != 0 { -mask } else { mask };
                            let pos = BINK_SCAN[ccoef];
                            block[pos] = v;
                            if nz_count < 64 {
                                nz_coeff[nz_count] = pos;
                                nz_count += 1;
                            }
                            masks_count -= 1;
                            if masks_count < 0 {
                                return;
                            }
                        }
                        ccoef += 1;
                    }
                }
                2 => {
                    coef_list[list_pos] = 0;
                    mode_list[list_pos] = 0;
                    list_pos += 1;
                    for _ in 0..4 {
                        if br.read_bit() != 0 {
                            if list_start > 0 {
                                list_start -= 1;
                                coef_list[list_start] = ccoef;
                                mode_list[list_start] = 3;
                            }
                        } else if ccoef < 64 {
                            let v = if br.read_bit() != 0 { -mask } else { mask };
                            let pos = BINK_SCAN[ccoef];
                            block[pos] = v;
                            if nz_count < 64 {
                                nz_coeff[nz_count] = pos;
                                nz_count += 1;
                            }
                            masks_count -= 1;
                            if masks_count < 0 {
                                return;
                            }
                        }
                        ccoef += 1;
                    }
                }
                1 => {
                    mode_list[list_pos] = 2;
                    for _ in 0..3 {
                        ccoef += 4;
                        if list_end < 128 {
                            coef_list[list_end] = ccoef;
                            mode_list[list_end] = 2;
                            list_end += 1;
                        }
                    }
                }
                3 => {
                    coef_list[list_pos] = 0;
                    mode_list[list_pos] = 0;
                    list_pos += 1;
                    if ccoef < 64 {
                        let v = if br.read_bit() != 0 { -mask } else { mask };
                        let pos = BINK_SCAN[ccoef];
                        block[pos] = v;
                        if nz_count < 64 {
                            nz_coeff[nz_count] = pos;
                            nz_count += 1;
                        }
                        masks_count -= 1;
                        if masks_count < 0 {
                            return;
                        }
                    }
                }
                _ => {
                    list_pos += 1;
                }
            }
        }

        mask >>= 1;
    }
}

// ============================================================================
// Plane & Block Decoding Helpers
// ============================================================================

#[inline]
fn copy_block_8x8(
    dst: &mut [u8],
    src: &[u8],
    stride: usize,
    plane_h: usize,
    dx: usize,
    dy: usize,
    sx: i32,
    sy: i32,
) {
    let max_x = stride.saturating_sub(1) as i32;
    let max_y = plane_h.saturating_sub(1) as i32;
    for r in 0..8 {
        let dst_y = dy + r;
        if dst_y >= plane_h {
            break;
        }
        let src_y = (sy + r as i32).clamp(0, max_y) as usize;
        for c in 0..8 {
            let dst_x = dx + c;
            if dst_x >= stride {
                break;
            }
            let src_x = (sx + c as i32).clamp(0, max_x) as usize;
            dst[dst_y * stride + dst_x] = src[src_y * stride + src_x];
        }
    }
}

#[inline]
fn write_block_8x8(dst: &mut [u8], stride: usize, plane_h: usize, dx: usize, dy: usize, blk: &[u8; 64]) {
    for r in 0..8 {
        let y = dy + r;
        if y >= plane_h {
            break;
        }
        let row_dst = y * stride + dx;
        let row_src = r * 8;
        let w = (stride - dx).min(8);
        dst[row_dst..row_dst + w].copy_from_slice(&blk[row_src..row_src + w]);
    }
}

#[inline]
fn write_scaled_16x16(dst: &mut [u8], stride: usize, plane_h: usize, dx: usize, dy: usize, blk: &[u8; 64]) {
    for r in 0..8 {
        let y0 = dy + r * 2;
        let y1 = y0 + 1;
        for c in 0..8 {
            let px = blk[r * 8 + c];
            let x0 = dx + c * 2;
            let x1 = x0 + 1;
            if y0 < plane_h {
                if x0 < stride {
                    dst[y0 * stride + x0] = px;
                }
                if x1 < stride {
                    dst[y0 * stride + x1] = px;
                }
            }
            if y1 < plane_h {
                if x0 < stride {
                    dst[y1 * stride + x0] = px;
                }
                if x1 < stride {
                    dst[y1 * stride + x1] = px;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn decode_single_8x8_block(
    blk_type: u8,
    br: &mut BinkBitReader<'_>,
    bundles: &mut [Bundle; NB_SRC],
    prev: &[u8],
    stride: usize,
    plane_h: usize,
    x: usize,
    y: usize,
    fixed_intra_q: Option<usize>,
    fixed_inter_q: Option<usize>,
) -> [u8; 64] {
    let mut out = [0u8; 64];
    match blk_type {
        SKIP_BLOCK => {
            let max_x = stride.saturating_sub(1);
            let max_y = plane_h.saturating_sub(1);
            for r in 0..8 {
                let sy = (y + r).min(max_y);
                for c in 0..8 {
                    let sx = (x + c).min(max_x);
                    out[r * 8 + c] = prev[sy * stride + sx];
                }
            }
        }
        MOTION_BLOCK => {
            let dx = bundles[SRC_X_OFF].next_u8() as i8 as i32;
            let dy = bundles[SRC_Y_OFF].next_u8() as i8 as i32;
            let max_x = stride.saturating_sub(1) as i32;
            let max_y = plane_h.saturating_sub(1) as i32;
            for r in 0..8 {
                let sy = (y as i32 + dy + r as i32).clamp(0, max_y) as usize;
                for c in 0..8 {
                    let sx = (x as i32 + dx + c as i32).clamp(0, max_x) as usize;
                    out[r * 8 + c] = prev[sy * stride + sx];
                }
            }
        }
        RUN_BLOCK => {
            let pat_idx = (br.read_bits(4) as usize) & 15;
            let scan = &BINK_PATTERNS[pat_idx];
            let mut i = 0usize;
            while i < 63 {
                let run = ((bundles[SRC_RUN].next_u8() as usize) + 1).min(64 - i);
                if br.read_bit() != 0 {
                    let c = bundles[SRC_COLORS].next_u8();
                    for _ in 0..run {
                        out[scan[i] as usize] = c;
                        i += 1;
                    }
                } else {
                    for _ in 0..run {
                        let c = bundles[SRC_COLORS].next_u8();
                        out[scan[i] as usize] = c;
                        i += 1;
                    }
                }
            }
            if i == 63 {
                out[scan[63] as usize] = bundles[SRC_COLORS].next_u8();
            }
        }
        RESIDUE_BLOCK => {
            let dx = bundles[SRC_X_OFF].next_u8() as i8 as i32;
            let dy = bundles[SRC_Y_OFF].next_u8() as i8 as i32;
            let max_x = stride.saturating_sub(1) as i32;
            let max_y = plane_h.saturating_sub(1) as i32;
            for r in 0..8 {
                let sy = (y as i32 + dy + r as i32).clamp(0, max_y) as usize;
                for c in 0..8 {
                    let sx = (x as i32 + dx + c as i32).clamp(0, max_x) as usize;
                    out[r * 8 + c] = prev[sy * stride + sx];
                }
            }
            let masks_count = br.read_bits(7) as i32;
            let mut res = [0i16; 64];
            read_residue(br, &mut res, masks_count);
            for i in 0..64 {
                out[i] = out[i].wrapping_add(res[i] as u8);
            }
        }
        INTRA_BLOCK => {
            let mut dct = [0i32; 64];
            dct[0] = bundles[SRC_INTRA_DC].next_i16() as i32;
            let qtables = if fixed_intra_q.is_some() {
                &BINKB_INTRA_QUANT
            } else {
                &BINK_INTRA_QUANT
            };
            read_dct_coeffs(br, &mut dct, qtables, fixed_intra_q);
            bink_idct_8x8(&mut dct);
            for i in 0..64 {
                out[i] = dct[i].clamp(0, 255) as u8;
            }
        }
        FILL_BLOCK => {
            let c = bundles[SRC_COLORS].next_u8();
            out.fill(c);
        }
        INTER_BLOCK => {
            let dx = bundles[SRC_X_OFF].next_u8() as i8 as i32;
            let dy = bundles[SRC_Y_OFF].next_u8() as i8 as i32;
            let max_x = stride.saturating_sub(1) as i32;
            let max_y = plane_h.saturating_sub(1) as i32;
            for r in 0..8 {
                let sy = (y as i32 + dy + r as i32).clamp(0, max_y) as usize;
                for c in 0..8 {
                    let sx = (x as i32 + dx + c as i32).clamp(0, max_x) as usize;
                    out[r * 8 + c] = prev[sy * stride + sx];
                }
            }
            let mut dct = [0i32; 64];
            dct[0] = bundles[SRC_INTER_DC].next_i16() as i32;
            let qtables = if fixed_inter_q.is_some() {
                &BINKB_INTER_QUANT
            } else {
                &BINK_INTER_QUANT
            };
            read_dct_coeffs(br, &mut dct, qtables, fixed_inter_q);
            bink_idct_8x8(&mut dct);
            for i in 0..64 {
                out[i] = out[i].wrapping_add(dct[i] as u8);
            }
        }
        PATTERN_BLOCK => {
            let c0 = bundles[SRC_COLORS].next_u8();
            let c1 = bundles[SRC_COLORS].next_u8();
            for r in 0..8 {
                let bits = bundles[SRC_PATTERN].next_u8();
                for c in 0..8 {
                    out[r * 8 + c] = if ((bits >> c) & 1) != 0 { c1 } else { c0 };
                }
            }
        }
        RAW_BLOCK => {
            for px in out.iter_mut() {
                *px = bundles[SRC_COLORS].next_u8();
            }
        }
        _ => {}
    }
    out
}

/// Decode one canonical Bink 1 (`BIKd`–`BIKk`) video plane.
fn decode_plane_standard(
    br: &mut BinkBitReader<'_>,
    dst: &mut [u8],
    prev: &[u8],
    plane_w: usize,
    plane_h: usize,
) {
    let bw = plane_w.div_ceil(8);
    let bh = plane_h.div_ceil(8);
    let stride = bw * 8;
    let buf_h = bh * 8;

    let mut bundles: [Bundle; NB_SRC] = std::array::from_fn(|_| Bundle::new());
    init_bundle_lengths(&mut bundles, plane_w, bw);

    let mut col_high: [BinkTree; 16] = std::array::from_fn(|_| BinkTree::identity());
    let mut col_lastval = 0u8;

    // Read header trees for all 9 bundles
    for (idx, b) in bundles.iter_mut().enumerate() {
        if idx == SRC_COLORS {
            for t in col_high.iter_mut() {
                *t = read_tree(br);
            }
            col_lastval = 0;
        }
        if idx != SRC_INTRA_DC && idx != SRC_INTER_DC {
            b.tree = read_tree(br);
        }
    }

    for by in 0..bh {
        // Row-level bundle refills in canonical Bink 1 order
        read_block_types_chunk(br, &mut bundles[SRC_BLOCK_TYPES]);
        read_block_types_chunk(br, &mut bundles[SRC_SUB_BLOCK_TYPES]);
        read_colors_chunk(br, &mut bundles[SRC_COLORS], &col_high, &mut col_lastval);
        read_patterns_chunk(br, &mut bundles[SRC_PATTERN]);
        read_motion_chunk(br, &mut bundles[SRC_X_OFF]);
        read_motion_chunk(br, &mut bundles[SRC_Y_OFF]);
        read_dcs_chunk(br, &mut bundles[SRC_INTRA_DC], 11, false);
        read_dcs_chunk(br, &mut bundles[SRC_INTER_DC], 11, true);
        read_runs_chunk(br, &mut bundles[SRC_RUN]);

        let y = by * 8;
        let mut bx = 0usize;
        while bx < bw {
            let x = bx * 8;
            let blk_type = bundles[SRC_BLOCK_TYPES].next_u8();
            if blk_type == SCALED_BLOCK {
                if (by & 1) != 0 || (bx & 1) != 0 {
                    bx += 2;
                    continue;
                }
                let sub_type = bundles[SRC_SUB_BLOCK_TYPES].next_u8();
                let sub_blk = decode_single_8x8_block(
                    sub_type,
                    br,
                    &mut bundles,
                    prev,
                    stride,
                    buf_h,
                    x,
                    y,
                    None,
                    None,
                );
                write_scaled_16x16(dst, stride, buf_h, x, y, &sub_blk);
                bx += 2;
            } else if blk_type == SKIP_BLOCK {
                copy_block_8x8(dst, prev, stride, buf_h, x, y, x as i32, y as i32);
                bx += 1;
            } else {
                let blk = decode_single_8x8_block(
                    blk_type,
                    br,
                    &mut bundles,
                    prev,
                    stride,
                    buf_h,
                    x,
                    y,
                    None,
                    None,
                );
                write_block_8x8(dst, stride, buf_h, x, y, &blk);
                bx += 1;
            }
        }
    }
    br.align_32();
}

/// Decode one legacy `BIKb` plane (raw fixed-width bundle reads + separate quantizer bundles).
fn decode_plane_b(
    br: &mut BinkBitReader<'_>,
    dst: &mut [u8],
    prev: &[u8],
    plane_w: usize,
    plane_h: usize,
) {
    let bw = plane_w.div_ceil(8);
    let bh = plane_h.div_ceil(8);
    let stride = bw * 8;
    let buf_h = bh * 8;

    let mut bundles: [Bundle; NB_SRC] = std::array::from_fn(|_| Bundle::new());
    init_bundle_lengths(&mut bundles, plane_w, bw);

    let mut intra_q_buf: Vec<u8> = Vec::new();
    let mut inter_q_buf: Vec<u8> = Vec::new();
    let mut intra_q_ptr = 0usize;
    let mut inter_q_ptr = 0usize;
    let q_len = floor_log2_u32((bw.max(1) as u32) + 511) + 1;
    let mut intra_q_active = true;
    let mut inter_q_active = true;

    for by in 0..bh {
        // Legacy BIKb reads fixed bit-width chunks without Huffman trees
        for (idx, b) in bundles.iter_mut().enumerate() {
            let needs = if idx == SRC_INTRA_DC || idx == SRC_INTER_DC {
                b.needs_refill_i16()
            } else {
                b.needs_refill_u8()
            };
            if !needs {
                continue;
            }
            let count = br.read_bits(b.len) as usize;
            if count == 0 {
                b.active = false;
                continue;
            }
            b.cur_ptr = 0;
            match idx {
                SRC_INTRA_DC => {
                    b.data_i16.clear();
                    for _ in 0..count {
                        b.data_i16.push(br.read_bits(11) as i16);
                    }
                }
                SRC_INTER_DC => {
                    b.data_i16.clear();
                    for _ in 0..count {
                        let mut v = br.read_bits(11) as i16;
                        if v != 0 && br.read_bit() != 0 {
                            v = -v;
                        }
                        b.data_i16.push(v);
                    }
                }
                SRC_COLORS | SRC_PATTERN => {
                    b.data_u8.clear();
                    for _ in 0..count {
                        b.data_u8.push(br.read_bits(8) as u8);
                    }
                }
                SRC_X_OFF | SRC_Y_OFF => {
                    b.data_u8.clear();
                    for _ in 0..count {
                        let mut v = br.read_bits(4) as i8;
                        if v != 0 && br.read_bit() != 0 {
                            v = -v;
                        }
                        b.data_u8.push(v as u8);
                    }
                }
                _ => {
                    b.data_u8.clear();
                    for _ in 0..count {
                        b.data_u8.push(br.read_bits(4) as u8);
                    }
                }
            }
        }
        if intra_q_active && intra_q_ptr >= intra_q_buf.len() {
            let cnt = br.read_bits(q_len) as usize;
            if cnt == 0 {
                intra_q_active = false;
            } else {
                intra_q_buf.clear();
                intra_q_ptr = 0;
                for _ in 0..cnt {
                    intra_q_buf.push(br.read_bits(4) as u8);
                }
            }
        }
        if inter_q_active && inter_q_ptr >= inter_q_buf.len() {
            let cnt = br.read_bits(q_len) as usize;
            if cnt == 0 {
                inter_q_active = false;
            } else {
                inter_q_buf.clear();
                inter_q_ptr = 0;
                for _ in 0..cnt {
                    inter_q_buf.push(br.read_bits(4) as u8);
                }
            }
        }

        let y = by * 8;
        let mut bx = 0usize;
        while bx < bw {
            let x = bx * 8;
            let blk_type = bundles[SRC_BLOCK_TYPES].next_u8();
            let next_iq = |buf: &[u8], ptr: &mut usize| -> Option<usize> {
                if *ptr < buf.len() {
                    let v = buf[*ptr] as usize;
                    *ptr += 1;
                    Some(v)
                } else {
                    Some(0)
                }
            };

            if blk_type == SCALED_BLOCK {
                if (by & 1) != 0 || (bx & 1) != 0 {
                    bx += 2;
                    continue;
                }
                let sub_type = bundles[SRC_SUB_BLOCK_TYPES].next_u8();
                let iq = if sub_type == INTRA_BLOCK {
                    next_iq(&intra_q_buf, &mut intra_q_ptr)
                } else {
                    None
                };
                let eq = if sub_type == INTER_BLOCK {
                    next_iq(&inter_q_buf, &mut inter_q_ptr)
                } else {
                    None
                };
                let sub_blk = decode_single_8x8_block(
                    sub_type,
                    br,
                    &mut bundles,
                    prev,
                    stride,
                    buf_h,
                    x,
                    y,
                    iq,
                    eq,
                );
                write_scaled_16x16(dst, stride, buf_h, x, y, &sub_blk);
                bx += 2;
            } else if blk_type == SKIP_BLOCK {
                copy_block_8x8(dst, prev, stride, buf_h, x, y, x as i32, y as i32);
                bx += 1;
            } else {
                let iq = if blk_type == INTRA_BLOCK {
                    next_iq(&intra_q_buf, &mut intra_q_ptr)
                } else {
                    None
                };
                let eq = if blk_type == INTER_BLOCK {
                    next_iq(&inter_q_buf, &mut inter_q_ptr)
                } else {
                    None
                };
                let blk = decode_single_8x8_block(
                    blk_type,
                    br,
                    &mut bundles,
                    prev,
                    stride,
                    buf_h,
                    x,
                    y,
                    iq,
                    eq,
                );
                write_block_8x8(dst, stride, buf_h, x, y, &blk);
                bx += 1;
            }
        }
    }
    br.align_32();
}

// ============================================================================
// YUV 4:2:0 <-> RGBA8888 Color Space Conversion (BT.601)
// ============================================================================

/// BT.601 full/JPEG range YUV -> RGB (used by `BIKk`).
#[inline]
fn yuv_to_rgb_full(y: u8, u: u8, v: u8) -> (u8, u8, u8) {
    let yi = y as i32;
    let ui = u as i32 - 128;
    let vi = v as i32 - 128;
    let r = (yi + ((359 * vi + 128) >> 8)).clamp(0, 255) as u8;
    let g = (yi - ((88 * ui + 183 * vi + 128) >> 8)).clamp(0, 255) as u8;
    let b = (yi + ((454 * ui + 128) >> 8)).clamp(0, 255) as u8;
    (r, g, b)
}

/// BT.601 studio/limited MPEG range YUV (`Y: 16..=235`, `UV: 16..=240`) -> RGB (used by `BIKb`–`BIKi`).
#[inline]
fn yuv_to_rgb_limited(y: u8, u: u8, v: u8) -> (u8, u8, u8) {
    let c = (y as i32 - 16).max(0);
    let d = u as i32 - 128;
    let e = v as i32 - 128;
    let r = ((298 * c + 409 * e + 128) >> 8).clamp(0, 255) as u8;
    let g = ((298 * c - 100 * d - 208 * e + 128) >> 8).clamp(0, 255) as u8;
    let b = ((298 * c + 516 * d + 128) >> 8).clamp(0, 255) as u8;
    (r, g, b)
}

/// BT.601 studio/limited MPEG range RGB -> Y (`16..=235`) for `BIKi` encoding.
#[inline]
fn rgb_to_y_limited(r: u8, g: u8, b: u8) -> u8 {
    (((66 * r as i32 + 129 * g as i32 + 25 * b as i32 + 128) >> 8) + 16).clamp(16, 235) as u8
}

/// BT.601 studio/limited MPEG range RGB -> (U, V) (`16..=240`) for `BIKi` encoding.
#[inline]
fn rgb_to_uv_limited(r: u8, g: u8, b: u8) -> (u8, u8) {
    let ri = r as i32;
    let gi = g as i32;
    let bi = b as i32;
    let u = (((-38 * ri - 74 * gi + 112 * bi + 128) >> 8) + 128).clamp(16, 240) as u8;
    let v = (((112 * ri - 94 * gi - 18 * bi + 128) >> 8) + 128).clamp(16, 240) as u8;
    (u, v)
}

fn convert_y_rows_limited(
    rgba: &[u8],
    width: usize,
    height: usize,
    y_stride: usize,
    y_chunk: &mut [u8],
    py_start: usize,
) {
    let full_rgba = rgba.len() >= width.saturating_mul(height).saturating_mul(4);
    if full_rgba {
        let row_bytes = width * 4;
        for (local_py, dst_row) in y_chunk.chunks_exact_mut(y_stride).enumerate() {
            let sy = (py_start + local_py).min(height - 1);
            let src_row = &rgba[sy * row_bytes..(sy + 1) * row_bytes];
            for (px, dst) in dst_row[..width].iter_mut().enumerate() {
                let off = px * 4;
                *dst = rgb_to_y_limited(src_row[off], src_row[off + 1], src_row[off + 2]);
            }
            if y_stride > width {
                let edge = dst_row[width - 1];
                dst_row[width..y_stride].fill(edge);
            }
        }
    } else {
        for (local_py, dst_row) in y_chunk.chunks_exact_mut(y_stride).enumerate() {
            let sy = (py_start + local_py).min(height - 1);
            for (px, dst) in dst_row.iter_mut().enumerate() {
                let sx = px.min(width - 1);
                let off = (sy * width + sx) * 4;
                let (r, g, b) = if off + 2 < rgba.len() {
                    (rgba[off], rgba[off + 1], rgba[off + 2])
                } else {
                    (0, 0, 0)
                };
                *dst = rgb_to_y_limited(r, g, b);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn convert_uv_rows_limited(
    rgba: &[u8],
    width: usize,
    height: usize,
    c_stride: usize,
    u_chunk: &mut [u8],
    v_chunk: &mut [u8],
    cy_start: usize,
) {
    let full_rgba = rgba.len() >= width.saturating_mul(height).saturating_mul(4);
    if full_rgba {
        let row_bytes = width * 4;
        let full_pairs = width / 2;
        for (local_cy, (u_row, v_row)) in u_chunk
            .chunks_exact_mut(c_stride)
            .zip(v_chunk.chunks_exact_mut(c_stride))
            .enumerate()
        {
            let cy = cy_start + local_cy;
            let sy0 = (cy * 2).min(height - 1);
            let sy1 = (cy * 2 + 1).min(height - 1);
            let row0 = &rgba[sy0 * row_bytes..(sy0 + 1) * row_bytes];
            let row1 = &rgba[sy1 * row_bytes..(sy1 + 1) * row_bytes];

            for cx in 0..full_pairs {
                let o0 = cx * 8;
                let r_sum = row0[o0] as u32
                    + row0[o0 + 4] as u32
                    + row1[o0] as u32
                    + row1[o0 + 4] as u32;
                let g_sum = row0[o0 + 1] as u32
                    + row0[o0 + 5] as u32
                    + row1[o0 + 1] as u32
                    + row1[o0 + 5] as u32;
                let b_sum = row0[o0 + 2] as u32
                    + row0[o0 + 6] as u32
                    + row1[o0 + 2] as u32
                    + row1[o0 + 6] as u32;
                let (uv, vv) = rgb_to_uv_limited(
                    ((r_sum + 2) >> 2) as u8,
                    ((g_sum + 2) >> 2) as u8,
                    ((b_sum + 2) >> 2) as u8,
                );
                u_row[cx] = uv;
                v_row[cx] = vv;
            }

            if c_stride > full_pairs {
                let o_last = (width - 1) * 4;
                let r_sum = (row0[o_last] as u32 + row1[o_last] as u32) * 2;
                let g_sum = (row0[o_last + 1] as u32 + row1[o_last + 1] as u32) * 2;
                let b_sum = (row0[o_last + 2] as u32 + row1[o_last + 2] as u32) * 2;
                let (uv, vv) = rgb_to_uv_limited(
                    ((r_sum + 2) >> 2) as u8,
                    ((g_sum + 2) >> 2) as u8,
                    ((b_sum + 2) >> 2) as u8,
                );
                u_row[full_pairs..c_stride].fill(uv);
                v_row[full_pairs..c_stride].fill(vv);
            }
        }
    } else {
        for (local_cy, (u_row, v_row)) in u_chunk
            .chunks_exact_mut(c_stride)
            .zip(v_chunk.chunks_exact_mut(c_stride))
            .enumerate()
        {
            let cy = cy_start + local_cy;
            let sy0 = (cy * 2).min(height - 1);
            let sy1 = (cy * 2 + 1).min(height - 1);
            for cx in 0..c_stride {
                let sx0 = (cx * 2).min(width - 1);
                let sx1 = (cx * 2 + 1).min(width - 1);
                let mut r_sum = 0u32;
                let mut g_sum = 0u32;
                let mut b_sum = 0u32;
                for &(sx, sy) in &[(sx0, sy0), (sx1, sy0), (sx0, sy1), (sx1, sy1)] {
                    let off = (sy * width + sx) * 4;
                    if off + 2 < rgba.len() {
                        r_sum += rgba[off] as u32;
                        g_sum += rgba[off + 1] as u32;
                        b_sum += rgba[off + 2] as u32;
                    }
                }
                let (uv, vv) = rgb_to_uv_limited(
                    ((r_sum + 2) >> 2) as u8,
                    ((g_sum + 2) >> 2) as u8,
                    ((b_sum + 2) >> 2) as u8,
                );
                u_row[cx] = uv;
                v_row[cx] = vv;
            }
        }
    }
}

/// Returns `(y_stride, y_size, c_stride, c_size)` for 8x8-block-padded Bink 1 YUV 4:2:0 planes.
#[inline]
pub fn bink_padded_plane_sizes(width: u32, height: u32) -> (usize, usize, usize, usize) {
    let w = width as usize;
    let h = height as usize;
    let y_stride = w.div_ceil(8) * 8;
    let y_buf_h = h.div_ceil(8) * 8;
    let cw = w.div_ceil(2);
    let ch = h.div_ceil(2);
    let c_stride = cw.div_ceil(8) * 8;
    let c_buf_h = ch.div_ceil(8) * 8;
    (y_stride, y_stride * y_buf_h, c_stride, c_stride * c_buf_h)
}

/// Fast aspect-preserving miniature JPEG data-URL generator (`~128x72`, Q68) sampled directly
/// from 8-aligned Bink 1 BT.601 limited-range `(y, u, v)` planes without an RGBA frame buffer.
pub fn encode_bink_yuv420_preview_jpeg_data_url(
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    width: u32,
    height: u32,
    max_w: u32,
    max_h: u32,
) -> Option<String> {
    if width == 0 || height == 0 || max_w < 8 || max_h < 8 {
        return None;
    }
    let (y_stride, y_size, c_stride, c_size) = bink_padded_plane_sizes(width, height);
    if y_plane.len() < y_size || u_plane.len() < c_size || v_plane.len() < c_size {
        return None;
    }
    let scale = (max_w as f64 / width as f64)
        .min(max_h as f64 / height as f64)
        .min(1.0);
    let tw = ((width as f64 * scale).round() as u32).clamp(2, max_w) as usize;
    let th = ((height as f64 * scale).round() as u32).clamp(2, max_h) as usize;
    let sw = width as usize;
    let sh = height as usize;
    let cw = sw.div_ceil(2);
    let ch = sh.div_ceil(2);

    let mut rgb = vec![0u8; tw * th * 3];
    let step_x = sw as f64 / tw as f64;
    let step_y = sh as f64 / th as f64;

    for dy in 0..th {
        let sy = (((dy as f64 + 0.5) * step_y) as usize).min(sh - 1);
        let cy = (sy >> 1).min(ch - 1);
        let y_row = sy * y_stride;
        let c_row = cy * c_stride;
        let dst_row = dy * tw * 3;
        for dx in 0..tw {
            let sx = (((dx as f64 + 0.5) * step_x) as usize).min(sw - 1);
            let cx = (sx >> 1).min(cw - 1);
            let (r, g, b) = yuv_to_rgb_limited(
                y_plane[y_row + sx],
                u_plane[c_row + cx],
                v_plane[c_row + cx],
            );
            let out_i = dst_row + dx * 3;
            rgb[out_i] = r;
            rgb[out_i + 1] = g;
            rgb[out_i + 2] = b;
        }
    }

    let mut jpeg_bytes = Vec::with_capacity(4096);
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_bytes, 68);
    enc.encode(&rgb, tw as u32, th as u32, image::ExtendedColorType::Rgb8)
        .ok()?;
    let b64 = crate::media::fnt::encode_base64(&jpeg_bytes);
    Some(format!("data:image/jpeg;base64,{}", b64))
}

fn rgba_to_yuv420_padded_into(
    rgba: &[u8],
    width: usize,
    height: usize,
    threads: usize,
    y_plane: &mut Vec<u8>,
    u_plane: &mut Vec<u8>,
    v_plane: &mut Vec<u8>,
) {
    let (y_stride, y_size, c_stride, c_size) = bink_padded_plane_sizes(width as u32, height as u32);
    let y_buf_h = height.div_ceil(8) * 8;
    let c_buf_h = height.div_ceil(2).div_ceil(8) * 8;

    y_plane.resize(y_size, 16);
    u_plane.resize(c_size, 128);
    v_plane.resize(c_size, 128);

    let workers = if threads > 1 && width.saturating_mul(height) >= 32 * 1024 {
        threads.min(y_buf_h).max(1)
    } else {
        1
    };

    if workers <= 1 {
        convert_y_rows_limited(rgba, width, height, y_stride, y_plane, 0);
        convert_uv_rows_limited(rgba, width, height, c_stride, u_plane, v_plane, 0);
    } else {
        let y_chunk_rows = y_buf_h.div_ceil(workers);
        let c_chunk_rows = c_buf_h.div_ceil(workers);
        let mut y_chunks = y_plane.chunks_mut(y_chunk_rows * y_stride);
        let mut u_chunks = u_plane.chunks_mut(c_chunk_rows * c_stride);
        let mut v_chunks = v_plane.chunks_mut(c_chunk_rows * c_stride);

        std::thread::scope(|s| {
            for t in 0..workers {
                let y_c = y_chunks.next();
                let u_c = u_chunks.next();
                let v_c = v_chunks.next();
                if y_c.is_none() && u_c.is_none() {
                    break;
                }
                let py_start = t * y_chunk_rows;
                let cy_start = t * c_chunk_rows;
                s.spawn(move || {
                    if let Some(yc) = y_c {
                        convert_y_rows_limited(rgba, width, height, y_stride, yc, py_start);
                    }
                    if let (Some(uc), Some(vc)) = (u_c, v_c) {
                        convert_uv_rows_limited(rgba, width, height, c_stride, uc, vc, cy_start);
                    }
                });
            }
        });
    }
}

fn rgba_to_yuv420_padded(
    rgba: &[u8],
    width: usize,
    height: usize,
    threads: usize,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut y_plane = Vec::new();
    let mut u_plane = Vec::new();
    let mut v_plane = Vec::new();
    rgba_to_yuv420_padded_into(
        rgba,
        width,
        height,
        threads,
        &mut y_plane,
        &mut u_plane,
        &mut v_plane,
    );
    (y_plane, u_plane, v_plane)
}

// ============================================================================
// Stateful Bink 1 Decoder (`BinkDecoder`)
// ============================================================================

struct PlanePair {
    cur: Vec<u8>,
    prev: Vec<u8>,
}

impl PlanePair {
    fn new(size: usize, fill: u8) -> Self {
        Self {
            cur: vec![fill; size],
            prev: vec![fill; size],
        }
    }

    fn swap_and_reset(&mut self) {
        std::mem::swap(&mut self.cur, &mut self.prev);
    }

    fn clear(&mut self, fill: u8) {
        self.cur.fill(fill);
        self.prev.fill(fill);
    }
}

/// Stateful pure-Rust Bink 1 (`BIKb`–`BIKi`/`BIKk`) video & audio decoder.
/// Stateful pure-Rust Bink 1 (`BIKb`–`BIKi`/`BIKk`) video & audio decoder backed by an
/// on-demand [`VideoByteSource`] (zero full-file RAM buffering).
pub struct BinkDecoder {
    source: VideoByteSource,
    hdr: BinkHeader,
    info: VideoInfo,
    /// `(byte_offset, is_keyframe)` for `0..=frame_count`
    frame_index: Vec<(u64, bool)>,
    y_planes: PlanePair,
    u_planes: PlanePair,
    v_planes: PlanePair,
    a_planes: Option<PlanePair>,
    current_frame: Option<usize>,
}

impl BinkDecoder {
    /// Open a Bink 1 stream from an on-demand [`VideoByteSource`], reading ONLY the header and
    /// frame offset index table into RAM.
    pub fn open_source(source: VideoByteSource) -> AmeResult<Self> {
        let total_len = source.len();
        let (hdr, frame_index) = source.with_reader(|r| {
            if total_len < 44 {
                return Err(AmeError::DecodeError(
                    "Bink file is shorter than the 44-byte container header".to_string(),
                ));
            }
            let fixed = r.read_range(0, 44)?;
            let rev = fixed[3];
            let num_audio_tracks =
                u32::from_le_bytes([fixed[40], fixed[41], fixed[42], fixed[43]]) as usize;
            if num_audio_tracks > 256 {
                return Err(AmeError::DecodeError(format!(
                    "Implausible Bink audio track count: {num_audio_tracks}"
                )));
            }
            let header_len = 44usize
                + if rev == b'b' { 4 } else { 0 }
                + num_audio_tracks.saturating_mul(12);
            let header_bytes = r.read_range(0, header_len)?;
            let hdr = parse_bink_header(&header_bytes)?;

            let entry_count = hdr.frame_count as usize + 1;
            let index_bytes_len = entry_count
                .checked_mul(4)
                .ok_or_else(|| AmeError::DecodeError("Bink frame index overflow".to_string()))?;
            let index_end = (hdr.index_offset as u64)
                .checked_add(index_bytes_len as u64)
                .ok_or_else(|| AmeError::DecodeError("Bink frame index overflow".to_string()))?;
            if index_end > total_len {
                return Err(AmeError::DecodeError(
                    "Truncated Bink frame offset index table".to_string(),
                ));
            }

            let mut raw_index = vec![0u8; index_bytes_len];
            r.read_exact_at(hdr.index_offset as u64, &mut raw_index)?;

            let mut frame_index = Vec::with_capacity(entry_count);
            for i in 0..entry_count {
                let raw = u32::from_le_bytes([
                    raw_index[i * 4],
                    raw_index[i * 4 + 1],
                    raw_index[i * 4 + 2],
                    raw_index[i * 4 + 3],
                ]);
                let is_key = (raw & 1) != 0;
                let off = ((raw & !1) as u64).min(total_len);
                frame_index.push((off, is_key));
            }
            Ok((hdr, frame_index))
        })?;

        let info = header_to_video_info(&hdr, total_len);

        let w = hdr.width as usize;
        let h = hdr.height as usize;
        let y_size = w.div_ceil(8) * 8 * h.div_ceil(8) * 8;
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        let c_size = cw.div_ceil(8) * 8 * ch.div_ceil(8) * 8;
        let y_black = if hdr.rev == b'k' { 0u8 } else { 16u8 };

        Ok(Self {
            source,
            info,
            frame_index,
            y_planes: PlanePair::new(y_size, y_black),
            u_planes: PlanePair::new(c_size, 128),
            v_planes: PlanePair::new(c_size, 128),
            a_planes: if hdr.has_alpha {
                Some(PlanePair::new(y_size, 255))
            } else {
                None
            },
            hdr,
            current_frame: None,
        })
    }

    #[allow(dead_code)]
    pub fn open(bytes: Vec<u8>) -> AmeResult<Self> {
        Self::open_source(VideoByteSource::Memory(bytes))
    }

    pub fn info(&self) -> &VideoInfo {
        &self.info
    }

    /// Decode frame `idx` sequentially on top of the current reference planes, reading ONLY that
    /// single frame's byte range on demand.
    fn decode_single_frame_inplace(&mut self, idx: usize) -> AmeResult<()> {
        if idx >= self.hdr.frame_count as usize {
            return Err(AmeError::DecodeError(format!(
                "Bink frame index {idx} out of bounds (frame_count = {})",
                self.hdr.frame_count
            )));
        }
        let start = self.frame_index[idx].0;
        let end = self.frame_index[idx + 1].0;
        if start > end || end > self.source.len() {
            return Err(AmeError::DecodeError(format!(
                "Invalid Bink frame byte range [{start}..{end}) for frame {idx}"
            )));
        }
        let frame_len = (end - start) as usize;
        if frame_len == 0 {
            return Ok(());
        }
        let frame_data = self.source.read_range(start, frame_len)?;
        let mut cursor = 0usize;

        // Skip interleaved audio packets at the start of the frame
        for _ in 0..self.hdr.audio_tracks.len() {
            if cursor + 4 > frame_data.len() {
                return Ok(());
            }
            let pkt_len = u32::from_le_bytes([
                frame_data[cursor],
                frame_data[cursor + 1],
                frame_data[cursor + 2],
                frame_data[cursor + 3],
            ]) as usize;
            cursor = cursor.saturating_add(4).saturating_add(pkt_len);
            if cursor > frame_data.len() {
                return Ok(());
            }
        }

        let video_payload = &frame_data[cursor..];
        if video_payload.is_empty() {
            return Ok(());
        }

        // Previous decoded frame becomes reference for delta blocks
        self.y_planes.swap_and_reset();
        self.u_planes.swap_and_reset();
        self.v_planes.swap_and_reset();
        if let Some(ref mut ap) = self.a_planes {
            ap.swap_and_reset();
        }

        let mut br = BinkBitReader::new(video_payload);
        let w = self.hdr.width as usize;
        let h = self.hdr.height as usize;
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        let has_size_prefix = matches!(self.hdr.rev, b'i' | b'k');
        let is_rev_b = self.hdr.rev == b'b';
        // Canonical Bink 1: BIKh/i/k store V before U; BIKb/d/f/g store U before V
        let swap_uv = matches!(self.hdr.rev, b'h' | b'i' | b'k');

        // Optional alpha plane first
        if let Some(ref mut ap) = self.a_planes {
            if has_size_prefix && br.bits_remaining() >= 32 {
                let _alpha_size = br.read_bits(32);
            }
            if is_rev_b {
                decode_plane_b(&mut br, &mut ap.cur, &ap.prev, w, h);
            } else {
                decode_plane_standard(&mut br, &mut ap.cur, &ap.prev, w, h);
            }
        }

        // BIKi/BIKk store a 32-bit LE Y-plane byte-size word (including the 4-byte prefix)
        if has_size_prefix && br.bits_remaining() >= 32 {
            let _y_plane_size = br.read_bits(32);
        }

        // Luma (Y) plane
        if is_rev_b {
            decode_plane_b(&mut br, &mut self.y_planes.cur, &self.y_planes.prev, w, h);
        } else {
            decode_plane_standard(&mut br, &mut self.y_planes.cur, &self.y_planes.prev, w, h);
        }

        // Chroma planes (V then U for BIKh/i/k; U then V for BIKb/d/f/g)
        if !self.hdr.is_grayscale {
            if swap_uv {
                if is_rev_b {
                    decode_plane_b(&mut br, &mut self.v_planes.cur, &self.v_planes.prev, cw, ch);
                    decode_plane_b(&mut br, &mut self.u_planes.cur, &self.u_planes.prev, cw, ch);
                } else {
                    decode_plane_standard(
                        &mut br,
                        &mut self.v_planes.cur,
                        &self.v_planes.prev,
                        cw,
                        ch,
                    );
                    decode_plane_standard(
                        &mut br,
                        &mut self.u_planes.cur,
                        &self.u_planes.prev,
                        cw,
                        ch,
                    );
                }
            } else if is_rev_b {
                decode_plane_b(&mut br, &mut self.u_planes.cur, &self.u_planes.prev, cw, ch);
                decode_plane_b(&mut br, &mut self.v_planes.cur, &self.v_planes.prev, cw, ch);
            } else {
                decode_plane_standard(&mut br, &mut self.u_planes.cur, &self.u_planes.prev, cw, ch);
                decode_plane_standard(&mut br, &mut self.v_planes.cur, &self.v_planes.prev, cw, ch);
            }
        } else {
            self.u_planes.cur.fill(128);
            self.v_planes.cur.fill(128);
        }

        Ok(())
    }

    /// Decode frame `frame_index` into tightly packed RGBA8888 (`width * height * 4` bytes).
    /// Supports O(1) sequential playback and nearest-preceding-keyframe random seeking.
    pub fn decode_frame_rgba(&mut self, frame_index: usize) -> AmeResult<Vec<u8>> {
        if frame_index >= self.hdr.frame_count as usize {
            return Err(AmeError::DecodeError(format!(
                "Bink frame index {frame_index} out of bounds (frame_count = {})",
                self.hdr.frame_count
            )));
        }

        let y_black = if self.hdr.rev == b'k' { 0u8 } else { 16u8 };

        if self.current_frame != Some(frame_index) {
            let start_idx = match self.current_frame {
                Some(cur) if frame_index == cur + 1 => {
                    // Sequential playback: NEVER clear reference planes even on keyframe flags
                    cur + 1
                }
                Some(cur) if frame_index > cur + 1 => {
                    // Forward jump: check if there is a closer keyframe between `cur + 1` and `frame_index`
                    let mut best_key = None;
                    for k in (cur + 1..=frame_index).rev() {
                        if self.frame_index[k].1 {
                            best_key = Some(k);
                            break;
                        }
                    }
                    if let Some(k) = best_key {
                        self.y_planes.clear(y_black);
                        self.u_planes.clear(128);
                        self.v_planes.clear(128);
                        if let Some(ref mut ap) = self.a_planes {
                            ap.clear(255);
                        }
                        k
                    } else {
                        cur + 1
                    }
                }
                _ => {
                    // Seeking backward or first decode: find nearest keyframe <= frame_index
                    let mut key = 0usize;
                    for k in (0..=frame_index).rev() {
                        if self.frame_index[k].1 {
                            key = k;
                            break;
                        }
                    }
                    self.y_planes.clear(y_black);
                    self.u_planes.clear(128);
                    self.v_planes.clear(128);
                    if let Some(ref mut ap) = self.a_planes {
                        ap.clear(255);
                    }
                    key
                }
            };

            for f in start_idx..=frame_index {
                self.decode_single_frame_inplace(f)?;
            }
            self.current_frame = Some(frame_index);
        }

        let w = self.hdr.width as usize;
        let h = self.hdr.height as usize;
        let y_stride = w.div_ceil(8) * 8;
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        let c_stride = cw.div_ceil(8) * 8;
        let use_full_range = self.hdr.rev == b'k';

        let mut rgba = vec![255u8; w * h * 4];
        for py in 0..h {
            let y_row = py * y_stride;
            let c_row = (py >> 1).min(ch - 1) * c_stride;
            let dst_row = py * w * 4;
            for px in 0..w {
                let yv = self.y_planes.cur[y_row + px];
                let cx = (px >> 1).min(cw - 1);
                let uv = self.u_planes.cur[c_row + cx];
                let vv = self.v_planes.cur[c_row + cx];
                let (r, g, b) = if use_full_range {
                    yuv_to_rgb_full(yv, uv, vv)
                } else {
                    yuv_to_rgb_limited(yv, uv, vv)
                };
                let off = dst_row + px * 4;
                rgba[off] = r;
                rgba[off + 1] = g;
                rgba[off + 2] = b;
                if let Some(ref ap) = self.a_planes {
                    rgba[off + 3] = ap.cur[y_row + px];
                }
            }
        }
        Ok(rgba)
    }

    /// Decode an entire Bink Audio track (`track_index`) into interleaved 16-bit PCM.
    pub fn extract_audio_track_pcm(&self, track_index: usize) -> AmeResult<Option<DecodedAudio>> {
        let Some(trk) = self.hdr.audio_tracks.get(track_index) else {
            return Ok(None);
        };
        if trk.sample_rate == 0 {
            return Ok(None);
        }

        let mut dec = BinkAudioDecoder::new(
            trk.sample_rate as u32,
            trk.channels,
            trk.use_dct,
            self.hdr.rev == b'b',
        )?;
        let mut pcm: Vec<i16> = Vec::new();
        let track_count = self.hdr.audio_tracks.len();
        let frame_count = self.hdr.frame_count as usize;
        let total_len = self.source.len();

        self.source.with_reader(|r| {
            let mut len_buf = [0u8; 4];
            let mut pkt_buf: Vec<u8> = Vec::new();
            for f in 0..frame_count {
                let frame_start = self.frame_index[f].0;
                let frame_end = self.frame_index[f + 1].0.min(total_len);
                if frame_start > frame_end {
                    continue;
                }
                let mut cursor = frame_start;
                for t in 0..track_count {
                    if cursor + 4 > frame_end {
                        break;
                    }
                    r.read_exact_at(cursor, &mut len_buf)?;
                    let pkt_len = u32::from_le_bytes(len_buf) as u64;
                    cursor += 4;
                    let pkt_end = cursor.saturating_add(pkt_len).min(frame_end);
                    if t == track_index && pkt_end > cursor {
                        let need = (pkt_end - cursor) as usize;
                        pkt_buf.resize(need, 0);
                        r.read_exact_at(cursor, &mut pkt_buf)?;
                        let samples = dec.decode_packet(&pkt_buf)?;
                        pcm.extend_from_slice(&samples);
                    }
                    cursor = pkt_end;
                }
            }
            Ok(())
        })?;

        if pcm.is_empty() {
            return Ok(None);
        }

        let sample_rate = trk.sample_rate as u32;
        let channels = trk.channels;
        let container_size = (pcm.len() * 2) as u64;

        Ok(Some(DecodedAudio {
            format: "BIK".to_string(),
            codec: if trk.use_dct {
                "Bink Audio (DCT)".to_string()
            } else {
                "Bink Audio (RDFT)".to_string()
            },
            sample_rate,
            channels,
            bits_per_sample: 16,
            samples_i16: pcm,
            container_size,
            bitrate_kbps: None,
            is_compressed: true,
            chunk_count: Some(self.hdr.frame_count as usize),
            block_align: None,
        }))
    }
}

// ============================================================================
// Pure-Rust Bink 1 (`BIKi`) Video + Audio Encoder
// ============================================================================

#[derive(Clone, Copy)]
struct PlaneEncodeParams {
    quant_idx: usize,
    skip_sad_thresh: u32,
    fill_range_thresh: u8,
    fill_only: bool,
}

fn encode_block_types_slice(bw: &mut BinkBitWriter, syms: &[u8], tree: &BinkTree) {
    if syms.is_empty() {
        return;
    }
    // Canonical Bink 1 flag=1 fills all `count` entries with ONE 4-bit block type
    let first = syms[0] & 15;
    if syms.iter().all(|&x| (x & 15) == first) {
        bw.write_bit(1);
        bw.write_bits(first as u32, 4);
        return;
    }

    let lut = tree.encode_lut();
    bw.write_bit(0);
    let mut idx = 0usize;
    let mut prev_sym = 0u8;
    while idx < syms.len() {
        let mut run = 0usize;
        if idx > 0 && syms[idx] == prev_sym {
            while idx + run < syms.len() && syms[idx + run] == prev_sym && run < 32 {
                run += 1;
            }
        }
        if run >= 4 {
            let r_idx = if run >= 32 {
                3
            } else if run >= 12 {
                2
            } else if run >= 8 {
                1
            } else {
                0
            };
            let (bits, len) = lut[12 + r_idx];
            bw.write_bits(bits as u32, len as usize);
            idx += BINK_RLELENS[r_idx] as usize;
        } else {
            let s = (syms[idx] & 15) as usize;
            let (bits, len) = lut[s];
            bw.write_bits(bits as u32, len as usize);
            prev_sym = syms[idx];
            idx += 1;
        }
    }
}

fn encode_colors_slice(
    bw: &mut BinkBitWriter,
    colors: &[u8],
    col_high: &[BinkTree; 16],
    lo_tree: &BinkTree,
    col_lastval: &mut u8,
) {
    if colors.is_empty() {
        return;
    }
    let hi_luts: [[(u8, u8); 16]; 16] = std::array::from_fn(|i| col_high[i].encode_lut());
    let lo_lut = lo_tree.encode_lut();

    // Canonical Bink 1 flag=1 fills all `count` entries with ONE Huffman-decoded color
    let first = colors[0];
    if colors.iter().all(|&c| c == first) {
        bw.write_bit(1);
        let hi = (first >> 4) as usize;
        let lo = (first & 15) as usize;
        let (hb, hl) = hi_luts[(*col_lastval & 15) as usize][hi];
        bw.write_bits(hb as u32, hl as usize);
        *col_lastval = hi as u8;
        let (lb, ll) = lo_lut[lo];
        bw.write_bits(lb as u32, ll as usize);
        return;
    }

    bw.write_bit(0);
    for &c in colors {
        let hi = (c >> 4) as usize;
        let lo = (c & 15) as usize;
        let (hb, hl) = hi_luts[(*col_lastval & 15) as usize][hi];
        bw.write_bits(hb as u32, hl as usize);
        *col_lastval = hi as u8;
        let (lb, ll) = lo_lut[lo];
        bw.write_bits(lb as u32, ll as usize);
    }
}

fn encode_dcs_slice(bw: &mut BinkBitWriter, dcs: &[i16], start_bits: usize, has_sign: bool) {
    if dcs.is_empty() {
        return;
    }
    let mut prev = dcs[0] as i32;
    if has_sign {
        let mag_bits = start_bits.saturating_sub(1);
        let mag = prev.unsigned_abs().min((1u32 << mag_bits) - 1);
        bw.write_bits(mag, mag_bits);
        if mag != 0 {
            bw.write_bit(if prev < 0 { 1 } else { 0 });
        }
    } else {
        let val = prev.clamp(0, (1i32 << start_bits) - 1) as u32;
        bw.write_bits(val, start_bits);
        prev = val as i32;
    }

    let mut idx = 1usize;
    while idx < dcs.len() {
        let grp = (dcs.len() - idx).min(8);
        let mut deltas = [0i32; 8];
        let mut max_abs = 0u32;
        let mut sim_prev = prev;
        for g in 0..grp {
            let target = dcs[idx + g] as i32;
            let d = (target - sim_prev).clamp(-32_767, 32_767);
            deltas[g] = d;
            sim_prev += d;
            let a = d.unsigned_abs();
            if a > max_abs {
                max_abs = a;
            }
        }

        let bsize = if max_abs == 0 {
            0usize
        } else {
            (32 - max_abs.leading_zeros() as usize).min(15)
        };
        bw.write_bits(bsize as u32, 4);
        if bsize > 0 {
            let max_mag = (1u32 << bsize) - 1;
            for &d in &deltas[..grp] {
                let mag = d.unsigned_abs().min(max_mag);
                bw.write_bits(mag, bsize);
                if mag != 0 {
                    bw.write_bit(if d < 0 { 1 } else { 0 });
                }
                prev += if d < 0 { -(mag as i32) } else { mag as i32 };
            }
        }
        idx += grp;
    }
}

struct PlaneRowChunk {
    block_types: Vec<u8>,
    colors: Vec<u8>,
    intra_dcs: Vec<i16>,
    row_counts: Vec<[usize; NB_SRC]>,
    row_inline_bits: Vec<BinkBitWriter>,
}

impl PlaneRowChunk {
    fn new() -> Self {
        Self {
            block_types: Vec::new(),
            colors: Vec::new(),
            intra_dcs: Vec::new(),
            row_counts: Vec::new(),
            row_inline_bits: Vec::new(),
        }
    }
}

#[inline]
fn build_inv_qstep_q32(qtbl: &[u32; 64]) -> [u64; 64] {
    let mut out = [0u64; 64];
    for i in 0..64 {
        let q = (qtbl[i] as u128).max(1);
        out[i] = (((2048u128 << 32) + (q >> 1)) / q) as u64;
    }
    out
}

#[inline(always)]
fn quant_coeff_q32(val: i32, inv_q32: u64) -> i32 {
    if val >= 0 {
        (((val as u64 * inv_q32) + (1u64 << 31)) >> 32) as i32
    } else {
        -(((((-val) as u64 * inv_q32) + (1u64 << 31)) >> 32) as i32)
    }
}

#[inline(always)]
fn block_sad_8x8_bounded(
    src: &[u8],
    prev: &[u8],
    row_off0: usize,
    stride: usize,
    thresh: u32,
) -> u32 {
    #[cfg(target_arch = "x86_64")]
    {
        use std::arch::x86_64::*;
        let _ = thresh;
        let mut acc = unsafe { _mm_setzero_si128() };
        for r in 0..8 {
            let ro = row_off0 + r * stride;
            let s8 = u64::from_ne_bytes(src[ro..ro + 8].try_into().unwrap()) as i64;
            let p8 = u64::from_ne_bytes(prev[ro..ro + 8].try_into().unwrap()) as i64;
            unsafe {
                let sv = _mm_cvtsi64_si128(s8);
                let pv = _mm_cvtsi64_si128(p8);
                acc = _mm_add_epi32(acc, _mm_sad_epu8(sv, pv));
            }
        }
        (unsafe { _mm_cvtsi128_si32(acc) }) as u32
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        let mut sad = 0u32;
        for r in 0..8 {
            let ro = row_off0 + r * stride;
            for c in 0..8 {
                sad += src[ro + c].abs_diff(prev[ro + c]) as u32;
            }
            if sad > thresh {
                return sad;
            }
        }
        sad
    }
}

#[allow(clippy::too_many_arguments)]
fn encode_plane_block_rows_into(
    out: &mut PlaneRowChunk,
    src: &[u8],
    prev_recon: &[u8],
    recon_chunk: &mut [u8],
    by_start: usize,
    by_end: usize,
    bw_blocks: usize,
    stride: usize,
    is_keyframe: bool,
    need_recon: bool,
    params: &PlaneEncodeParams,
    quant_idx: usize,
    qtbl: &[u32; 64],
    inv_q32: &[u64; 64],
) {
    let row_cnt = by_end - by_start;
    out.block_types.clear();
    out.block_types.reserve(bw_blocks * row_cnt);
    out.colors.clear();
    out.intra_dcs.clear();
    out.row_counts.clear();
    out.row_counts.reserve(row_cnt);
    if out.row_inline_bits.len() < row_cnt {
        out.row_inline_bits
            .resize_with(row_cnt, || BinkBitWriter::with_capacity(bw_blocks * 8));
    }

    for by in by_start..by_end {
        let y = by * 8;
        let local_y = (by - by_start) * 8;
        let mut rc = [0usize; NB_SRC];
        let row_bw = &mut out.row_inline_bits[by - by_start];
        row_bw.clear();

        for bx in 0..bw_blocks {
            let x = bx * 8;
            let row_off0 = y * stride + x;

            // Test SKIP_BLOCK first on inter frames before gathering pixels or computing range stats
            if !is_keyframe {
                let sad_prev = block_sad_8x8_bounded(
                    src,
                    prev_recon,
                    row_off0,
                    stride,
                    params.skip_sad_thresh,
                );
                if sad_prev <= params.skip_sad_thresh {
                    out.block_types.push(SKIP_BLOCK);
                    rc[SRC_BLOCK_TYPES] += 1;
                    if need_recon {
                        for r in 0..8 {
                            let src_off = row_off0 + r * stride;
                            let dst_off = (local_y + r) * stride + x;
                            recon_chunk[dst_off..dst_off + 8]
                                .copy_from_slice(&prev_recon[src_off..src_off + 8]);
                        }
                    }
                    continue;
                }
            }

            let mut pix_u8 = [0u8; 64];
            let mut min_v = 255u8;
            let mut max_v = 0u8;
            let mut sum_v = 0u32;

            for r in 0..8 {
                let row_off = row_off0 + r * stride;
                let row_slice = &src[row_off..row_off + 8];
                pix_u8[r * 8..r * 8 + 8].copy_from_slice(row_slice);
                for &v in row_slice {
                    if v < min_v {
                        min_v = v;
                    }
                    if v > max_v {
                        max_v = v;
                    }
                    sum_v += v as u32;
                }
            }

            if params.fill_only || max_v.saturating_sub(min_v) <= params.fill_range_thresh {
                let mean = ((sum_v + 32) >> 6).min(255) as u8;
                out.block_types.push(FILL_BLOCK);
                out.colors.push(mean);
                rc[SRC_BLOCK_TYPES] += 1;
                rc[SRC_COLORS] += 1;
                if need_recon {
                    for r in 0..8 {
                        let dst_off = (local_y + r) * stride + x;
                        recon_chunk[dst_off..dst_off + 8].fill(mean);
                    }
                }
                continue;
            }

            let fdct = bink_fdct_u8_8x8(&pix_u8);
            let dc = quant_coeff_q32(fdct[0], inv_q32[0]).clamp(0, 2047);

            let mut q_scan = [0i32; 64];
            let mut abs_q = [0u16; 64];
            let mut max_abs = 0u32;
            for scan_i in 1..64 {
                let pos = BINK_SCAN[scan_i];
                let qv = quant_coeff_q32(fdct[pos], inv_q32[scan_i]).clamp(-32_767, 32_767);
                q_scan[scan_i] = qv;
                let a = qv.unsigned_abs();
                abs_q[scan_i] = a as u16;
                if a > max_abs {
                    max_abs = a;
                }
            }

            if max_abs == 0 {
                let mean = ((sum_v + 32) >> 6).min(255) as u8;
                out.block_types.push(FILL_BLOCK);
                out.colors.push(mean);
                rc[SRC_BLOCK_TYPES] += 1;
                rc[SRC_COLORS] += 1;
                if need_recon {
                    for r in 0..8 {
                        let dst_off = (local_y + r) * stride + x;
                        recon_chunk[dst_off..dst_off + 8].fill(mean);
                    }
                }
                continue;
            }

            out.block_types.push(INTRA_BLOCK);
            out.intra_dcs.push(dc as i16);
            rc[SRC_BLOCK_TYPES] += 1;
            rc[SRC_INTRA_DC] += 1;

            encode_dct_coeffs_with_abs(row_bw, &q_scan, &abs_q, max_abs, quant_idx);

            if need_recon {
                let mut dec_dct = [0i32; 64];
                dec_dct[0] = ((dc as i64 * qtbl[0] as i64) >> 11) as i32;
                for scan_i in 1..64 {
                    let val = q_scan[scan_i];
                    if val != 0 {
                        let pos = BINK_SCAN[scan_i];
                        dec_dct[pos] = ((val as i64 * qtbl[scan_i] as i64) >> 11) as i32;
                    }
                }
                bink_idct_8x8(&mut dec_dct);
                for r in 0..8 {
                    let dst_off = (local_y + r) * stride + x;
                    for c in 0..8 {
                        recon_chunk[dst_off + c] = dec_dct[r * 8 + c].clamp(0, 255) as u8;
                    }
                }
            }
        }

        out.row_counts.push(rc);
    }
}

#[inline]
fn compute_bundle_lengths(plane_w: usize, bw_blocks: usize) -> [usize; NB_SRC] {
    let w_aligned = ((plane_w.max(8) + 7) & !7) as u32;
    let bw32 = bw_blocks.max(1) as u32;
    let mut lens = [10usize; NB_SRC];
    lens[SRC_BLOCK_TYPES] = floor_log2_u32((w_aligned >> 3) + 511) + 1;
    lens[SRC_SUB_BLOCK_TYPES] = floor_log2_u32((w_aligned >> 4) + 511) + 1;
    lens[SRC_COLORS] = floor_log2_u32(bw32.saturating_mul(64) + 511) + 1;
    lens[SRC_INTRA_DC] = floor_log2_u32(bw32 + 511) + 1;
    lens[SRC_INTER_DC] = floor_log2_u32(bw32 + 511) + 1;
    lens[SRC_X_OFF] = floor_log2_u32(bw32 + 511) + 1;
    lens[SRC_Y_OFF] = floor_log2_u32(bw32 + 511) + 1;
    lens[SRC_PATTERN] = floor_log2_u32((bw32 << 3) + 511) + 1;
    lens[SRC_RUN] = floor_log2_u32(bw32.saturating_mul(48) + 511) + 1;
    lens
}

#[allow(clippy::too_many_arguments)]
fn write_plane_bundles_with_rows<F>(
    bw: &mut BinkBitWriter,
    plane_w: usize,
    bw_blocks: usize,
    bh_blocks: usize,
    all_block_types: &[u8],
    all_colors: &[u8],
    all_intra_dcs: &[i16],
    row_counts: &[[usize; NB_SRC]],
    mut append_row_inline: F,
) where
    F: FnMut(&mut BinkBitWriter, usize),
{
    let bundle_lens = compute_bundle_lengths(plane_w, bw_blocks);

    let mut bt_hist = [0u32; 16];
    {
        let mut idx = 0usize;
        let mut prev_sym = 0u8;
        while idx < all_block_types.len() {
            let mut run = 0usize;
            if idx > 0 && all_block_types[idx] == prev_sym {
                while idx + run < all_block_types.len()
                    && all_block_types[idx + run] == prev_sym
                    && run < 32
                {
                    run += 1;
                }
            }
            if run >= 4 {
                let r_idx = if run >= 32 {
                    3
                } else if run >= 12 {
                    2
                } else if run >= 8 {
                    1
                } else {
                    0
                };
                bt_hist[12 + r_idx] += 1;
                idx += BINK_RLELENS[r_idx] as usize;
            } else {
                bt_hist[(all_block_types[idx] & 15) as usize] += 1;
                prev_sym = all_block_types[idx];
                idx += 1;
            }
        }
    }
    let bt_tree = choose_best_tree(&bt_hist);

    let mut col_hi_hist = [[0u32; 16]; 16];
    let mut col_lo_hist = [0u32; 16];
    let mut sim_last = 0u8;
    for &c in all_colors {
        let hi = (c >> 4) as usize;
        let lo = (c & 15) as usize;
        col_hi_hist[(sim_last & 15) as usize][hi] += 1;
        col_lo_hist[lo] += 1;
        sim_last = hi as u8;
    }
    let col_high_trees: [BinkTree; 16] =
        std::array::from_fn(|i| choose_best_tree(&col_hi_hist[i]));
    let col_lo_tree = choose_best_tree(&col_lo_hist);
    let identity_tree = BinkTree::identity();

    write_tree(bw, &bt_tree);
    write_tree(bw, &identity_tree);
    for t in &col_high_trees {
        write_tree(bw, t);
    }
    write_tree(bw, &col_lo_tree);
    write_tree(bw, &identity_tree);
    write_tree(bw, &identity_tree);
    write_tree(bw, &identity_tree);
    write_tree(bw, &identity_tree);

    let total_lens: [usize; NB_SRC] = [
        all_block_types.len(),
        0,
        all_colors.len(),
        0,
        0,
        0,
        all_intra_dcs.len(),
        0,
        0,
    ];
    let mut emitted = [0usize; NB_SRC];
    let mut consumed = [0usize; NB_SRC];
    let mut active = [true; NB_SRC];
    let mut col_lastval = 0u8;

    for by in 0..bh_blocks {
        for b_idx in 0..NB_SRC {
            if active[b_idx] && emitted[b_idx] == consumed[b_idx] {
                let rem = total_lens[b_idx] - emitted[b_idx];
                if rem == 0 {
                    bw.write_bits(0, bundle_lens[b_idx]);
                    active[b_idx] = false;
                } else {
                    let max_chunk = (1usize << bundle_lens[b_idx]) - 1;
                    // Canonical Bink 1 refills bundles strictly at block-row boundaries (`by`),
                    // so every emitted chunk count must equal an exact sum of complete rows.
                    let mut chunk = 0usize;
                    let mut r = by;
                    while r < bh_blocks {
                        let rc_r = row_counts[r][b_idx];
                        if chunk > 0 && chunk + rc_r > max_chunk {
                            break;
                        }
                        chunk += rc_r;
                        r += 1;
                        if chunk >= max_chunk {
                            break;
                        }
                    }
                    let chunk = chunk.clamp(1, rem.min(max_chunk));
                    bw.write_bits(chunk as u32, bundle_lens[b_idx]);
                    let start = emitted[b_idx];
                    let end = start + chunk;
                    match b_idx {
                        SRC_BLOCK_TYPES => {
                            encode_block_types_slice(bw, &all_block_types[start..end], &bt_tree);
                        }
                        SRC_COLORS => {
                            encode_colors_slice(
                                bw,
                                &all_colors[start..end],
                                &col_high_trees,
                                &col_lo_tree,
                                &mut col_lastval,
                            );
                        }
                        SRC_INTRA_DC => {
                            encode_dcs_slice(bw, &all_intra_dcs[start..end], 11, false);
                        }
                        _ => {}
                    }
                    emitted[b_idx] = end;
                }
            }
        }

        append_row_inline(bw, by);

        for b_idx in 0..NB_SRC {
            consumed[b_idx] += row_counts[by][b_idx];
        }
        debug_assert!(
            (0..NB_SRC).all(|b_idx| consumed[b_idx] <= emitted[b_idx]),
            "Bink bundle consumption exceeded emitted row-aligned chunk"
        );
    }

    bw.align_32();
}

struct BinkTaskSlot {
    chunk: PlaneRowChunk,
    recon_buf: Vec<u8>,
    plane_bw: BinkBitWriter,
}

#[derive(Default)]
struct BinkPoolInputPlanes {
    y_src: Vec<u8>,
    u_src: Vec<u8>,
    v_src: Vec<u8>,
    prev_y: Vec<u8>,
    prev_u: Vec<u8>,
    prev_v: Vec<u8>,
}

#[derive(Clone, Copy)]
enum BinkPoolCmd {
    Idle,
    EncodeFrame {
        w: usize,
        h: usize,
        is_keyframe: bool,
        need_recon: bool,
        luma_params: PlaneEncodeParams,
        chroma_params: PlaneEncodeParams,
        y_workers: usize,
        y_rows_per_chunk: usize,
        two_thread_mode: bool,
    },
    Shutdown,
}

struct BinkPoolShared {
    ctrl: Mutex<(u64, usize, BinkPoolCmd)>,
    cv_work: Condvar,
    cv_done: Condvar,
    inputs: RwLock<BinkPoolInputPlanes>,
    slots: Vec<Mutex<BinkTaskSlot>>,
}

/// Persistent job-scoped worker pool for Bink 1 plane & row encoding, eliminating per-frame OS
/// thread creation and reusing all scratch buffers across frames in 100% safe Rust.
struct BinkEncodePool {
    num_bg_workers: usize,
    y_workers: usize,
    y_rows_per_chunk: usize,
    two_thread_mode: bool,
    shared: Arc<BinkPoolShared>,
    handles: Vec<std::thread::JoinHandle<()>>,
}

impl BinkEncodePool {
    fn new(total_threads: usize, w: usize, h: usize) -> Option<Self> {
        if total_threads <= 1 || w.saturating_mul(h) < 8 * 1024 {
            return None;
        }
        let y_bw_blocks = w.div_ceil(8);
        let y_bh_blocks = h.div_ceil(8);
        let y_stride = y_bw_blocks * 8;
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        let c_bw_blocks = cw.div_ceil(8);
        let c_bh_blocks = ch.div_ceil(8);
        let c_stride = c_bw_blocks * 8;
        let c_size = c_stride * c_bh_blocks * 8;

        let two_thread_mode = total_threads == 2;
        let y_workers = if two_thread_mode || y_bh_blocks < 8 {
            1usize
        } else {
            (total_threads - 2).min(y_bh_blocks).max(1)
        };
        let y_rows_per_chunk = y_bh_blocks.div_ceil(y_workers);
        let num_bg_workers = if two_thread_mode { 1usize } else { y_workers + 1 };
        let total_slots = y_workers + 2;

        let mut slots = Vec::with_capacity(total_slots);
        for sid in 0..total_slots {
            if sid < y_workers {
                let by_s = sid * y_rows_per_chunk;
                let by_e = (by_s + y_rows_per_chunk).min(y_bh_blocks);
                let r_rows = by_e.saturating_sub(by_s) * 8;
                slots.push(Mutex::new(BinkTaskSlot {
                    chunk: PlaneRowChunk::new(),
                    recon_buf: vec![16u8; r_rows * y_stride],
                    plane_bw: BinkBitWriter::with_capacity(0),
                }));
            } else {
                slots.push(Mutex::new(BinkTaskSlot {
                    chunk: PlaneRowChunk::new(),
                    recon_buf: vec![128u8; c_size],
                    plane_bw: BinkBitWriter::with_capacity((cw * ch) / 6 + 64),
                }));
            }
        }

        let shared = Arc::new(BinkPoolShared {
            ctrl: Mutex::new((0u64, 0usize, BinkPoolCmd::Idle)),
            cv_work: Condvar::new(),
            cv_done: Condvar::new(),
            inputs: RwLock::new(BinkPoolInputPlanes::default()),
            slots,
        });

        let mut handles = Vec::with_capacity(num_bg_workers);
        for bg_id in 1..=num_bg_workers {
            let sh = Arc::clone(&shared);
            handles.push(std::thread::spawn(move || {
                let mut seen_gen = 0u64;
                loop {
                    let (cur_gen, cmd) = {
                        let mut g = sh.ctrl.lock().unwrap_or_else(|e| e.into_inner());
                        while g.0 == seen_gen {
                            if matches!(g.2, BinkPoolCmd::Shutdown) {
                                return;
                            }
                            g = sh.cv_work.wait(g).unwrap_or_else(|e| e.into_inner());
                        }
                        if matches!(g.2, BinkPoolCmd::Shutdown) {
                            return;
                        }
                        seen_gen = g.0;
                        (seen_gen, g.2)
                    };

                    if let BinkPoolCmd::EncodeFrame {
                        w,
                        h,
                        is_keyframe,
                        need_recon,
                        luma_params,
                        chroma_params,
                        y_workers,
                        y_rows_per_chunk,
                        two_thread_mode,
                    } = cmd
                    {
                        let inp = sh.inputs.read().unwrap_or_else(|e| e.into_inner());
                        Self::execute_worker_task(
                            &sh,
                            &inp,
                            bg_id,
                            w,
                            h,
                            is_keyframe,
                            need_recon,
                            &luma_params,
                            &chroma_params,
                            y_workers,
                            y_rows_per_chunk,
                            two_thread_mode,
                        );
                    }

                    let mut g = sh.ctrl.lock().unwrap_or_else(|e| e.into_inner());
                    if g.0 == cur_gen {
                        g.1 += 1;
                        if g.1 >= num_bg_workers {
                            sh.cv_done.notify_one();
                        }
                    }
                }
            }));
        }

        Some(Self {
            num_bg_workers,
            y_workers,
            y_rows_per_chunk,
            two_thread_mode,
            shared,
            handles,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_worker_task(
        sh: &BinkPoolShared,
        inp: &BinkPoolInputPlanes,
        worker_id: usize,
        w: usize,
        h: usize,
        is_keyframe: bool,
        need_recon: bool,
        luma_params: &PlaneEncodeParams,
        chroma_params: &PlaneEncodeParams,
        y_workers: usize,
        y_rows_per_chunk: usize,
        two_thread_mode: bool,
    ) {
        let y_bw_blocks = w.div_ceil(8);
        let y_bh_blocks = h.div_ceil(8);
        let y_stride = y_bw_blocks * 8;
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        let c_bw_blocks = cw.div_ceil(8);
        let c_bh_blocks = ch.div_ceil(8);
        let c_stride = c_bw_blocks * 8;

        if worker_id < y_workers {
            let by_s = worker_id * y_rows_per_chunk;
            let by_e = (by_s + y_rows_per_chunk).min(y_bh_blocks);
            if by_s < by_e {
                let qidx = luma_params.quant_idx.min(15);
                let qtbl = &BINK_INTRA_QUANT[qidx];
                let inv_q32 = build_inv_qstep_q32(qtbl);
                let mut slot = sh.slots[worker_id].lock().unwrap_or_else(|e| e.into_inner());
                let BinkTaskSlot {
                    ref mut chunk,
                    ref mut recon_buf,
                    ..
                } = *slot;
                encode_plane_block_rows_into(
                    chunk,
                    &inp.y_src,
                    &inp.prev_y,
                    recon_buf,
                    by_s,
                    by_e,
                    y_bw_blocks,
                    y_stride,
                    is_keyframe,
                    need_recon,
                    luma_params,
                    qidx,
                    qtbl,
                    &inv_q32,
                );
            }
            return;
        }

        let qidx = chroma_params.quant_idx.min(15);
        let qtbl = &BINK_INTRA_QUANT[qidx];
        let inv_q32 = build_inv_qstep_q32(qtbl);

        let run_chroma_slot = |slot_idx: usize, c_src: &[u8], c_prev: &[u8]| {
            let mut slot = sh.slots[slot_idx].lock().unwrap_or_else(|e| e.into_inner());
            let BinkTaskSlot {
                ref mut chunk,
                ref mut recon_buf,
                ref mut plane_bw,
            } = *slot;
            encode_plane_block_rows_into(
                chunk,
                c_src,
                c_prev,
                recon_buf,
                0,
                c_bh_blocks,
                c_bw_blocks,
                c_stride,
                is_keyframe,
                need_recon,
                chroma_params,
                qidx,
                qtbl,
                &inv_q32,
            );
            plane_bw.clear();
            let bits_ref = &chunk.row_inline_bits;
            write_plane_bundles_with_rows(
                plane_bw,
                cw,
                c_bw_blocks,
                c_bh_blocks,
                &chunk.block_types,
                &chunk.colors,
                &chunk.intra_dcs,
                &chunk.row_counts,
                |bw, by| bw.append_writer(&bits_ref[by]),
            );
        };

        if two_thread_mode {
            run_chroma_slot(y_workers, &inp.v_src, &inp.prev_v);
            run_chroma_slot(y_workers + 1, &inp.u_src, &inp.prev_u);
        } else if worker_id == y_workers {
            run_chroma_slot(y_workers, &inp.v_src, &inp.prev_v);
        } else if worker_id == y_workers + 1 {
            run_chroma_slot(y_workers + 1, &inp.u_src, &inp.prev_u);
        }
    }
}

impl Drop for BinkEncodePool {
    fn drop(&mut self) {
        {
            let mut g = self
                .shared
                .ctrl
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            g.0 += 1;
            g.2 = BinkPoolCmd::Shutdown;
            self.shared.cv_work.notify_all();
        }
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
    }
}

struct BinkFrameScratch {
    y_buf: Vec<u8>,
    u_buf: Vec<u8>,
    v_buf: Vec<u8>,
    recon_y: Vec<u8>,
    recon_u: Vec<u8>,
    recon_v: Vec<u8>,
    best_recon_y: Vec<u8>,
    best_recon_u: Vec<u8>,
    best_recon_v: Vec<u8>,
    single_chunk: PlaneRowChunk,
    all_bt: Vec<u8>,
    all_col: Vec<u8>,
    all_dc: Vec<i16>,
    all_rc: Vec<[usize; NB_SRC]>,
    y_bw: BinkBitWriter,
    v_bw: BinkBitWriter,
    u_bw: BinkBitWriter,
    video_out: Vec<u8>,
    best_video_out: Vec<u8>,
    frame_blob: Vec<u8>,
}

impl BinkFrameScratch {
    fn new(w: usize, h: usize, y_size: usize, c_size: usize) -> Self {
        let y_blocks = w.div_ceil(8) * h.div_ceil(8);
        let cw = w.div_ceil(2);
        let ch = h.div_ceil(2);
        Self {
            y_buf: Vec::new(),
            u_buf: Vec::new(),
            v_buf: Vec::new(),
            recon_y: vec![16u8; y_size],
            recon_u: vec![128u8; c_size],
            recon_v: vec![128u8; c_size],
            best_recon_y: Vec::new(),
            best_recon_u: Vec::new(),
            best_recon_v: Vec::new(),
            single_chunk: PlaneRowChunk::new(),
            all_bt: Vec::with_capacity(y_blocks),
            all_col: Vec::with_capacity(y_blocks),
            all_dc: Vec::with_capacity(y_blocks),
            all_rc: Vec::with_capacity(h.div_ceil(8)),
            y_bw: BinkBitWriter::with_capacity((w * h) / 6 + 128),
            v_bw: BinkBitWriter::with_capacity((cw * ch) / 6 + 64),
            u_bw: BinkBitWriter::with_capacity((cw * ch) / 6 + 64),
            video_out: Vec::with_capacity((w * h) / 4 + 256),
            best_video_out: Vec::new(),
            frame_blob: Vec::with_capacity((w * h) / 4 + 1024),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn encode_biki_video_payload_into(
    scratch: &mut BinkFrameScratch,
    pool: Option<&BinkEncodePool>,
    y_src: &mut Vec<u8>,
    u_src: &mut Vec<u8>,
    v_src: &mut Vec<u8>,
    prev_y: &mut Vec<u8>,
    prev_u: &mut Vec<u8>,
    prev_v: &mut Vec<u8>,
    width: usize,
    height: usize,
    is_keyframe: bool,
    need_recon: bool,
    params: &PlaneEncodeParams,
) {
    let cw = width.div_ceil(2);
    let ch = height.div_ceil(2);
    let y_bw_blocks = width.div_ceil(8);
    let y_bh_blocks = height.div_ceil(8);
    let y_stride = y_bw_blocks * 8;
    let c_bw_blocks = cw.div_ceil(8);
    let c_bh_blocks = ch.div_ceil(8);
    let c_stride = c_bw_blocks * 8;

    let chroma_params = *params;

    if let Some(p) = pool {
        let sh = &p.shared;
        {
            let mut inp = sh.inputs.write().unwrap_or_else(|e| e.into_inner());
            std::mem::swap(&mut inp.y_src, y_src);
            std::mem::swap(&mut inp.u_src, u_src);
            std::mem::swap(&mut inp.v_src, v_src);
            std::mem::swap(&mut inp.prev_y, prev_y);
            std::mem::swap(&mut inp.prev_u, prev_u);
            std::mem::swap(&mut inp.prev_v, prev_v);
        }

        let cur_gen = {
            let mut g = sh.ctrl.lock().unwrap_or_else(|e| e.into_inner());
            g.0 += 1;
            g.1 = 0;
            g.2 = BinkPoolCmd::EncodeFrame {
                w: width,
                h: height,
                is_keyframe,
                need_recon,
                luma_params: *params,
                chroma_params,
                y_workers: p.y_workers,
                y_rows_per_chunk: p.y_rows_per_chunk,
                two_thread_mode: p.two_thread_mode,
            };
            sh.cv_work.notify_all();
            g.0
        };

        {
            let inp = sh.inputs.read().unwrap_or_else(|e| e.into_inner());
            BinkEncodePool::execute_worker_task(
                sh,
                &inp,
                0,
                width,
                height,
                is_keyframe,
                need_recon,
                params,
                &chroma_params,
                p.y_workers,
                p.y_rows_per_chunk,
                p.two_thread_mode,
            );
        }

        {
            let mut g = sh.ctrl.lock().unwrap_or_else(|e| e.into_inner());
            while g.1 < p.num_bg_workers {
                g = sh.cv_done.wait(g).unwrap_or_else(|e| e.into_inner());
            }
            let _ = cur_gen;
        }

        {
            let mut inp = sh.inputs.write().unwrap_or_else(|e| e.into_inner());
            std::mem::swap(&mut inp.y_src, y_src);
            std::mem::swap(&mut inp.u_src, u_src);
            std::mem::swap(&mut inp.v_src, v_src);
            std::mem::swap(&mut inp.prev_y, prev_y);
            std::mem::swap(&mut inp.prev_u, prev_u);
            std::mem::swap(&mut inp.prev_v, prev_v);
        }

        scratch.all_bt.clear();
        scratch.all_col.clear();
        scratch.all_dc.clear();
        scratch.all_rc.clear();

        for sid in 0..p.y_workers {
            let by_s = sid * p.y_rows_per_chunk;
            let by_e = (by_s + p.y_rows_per_chunk).min(y_bh_blocks);
            if by_s >= by_e {
                break;
            }
            let slot = sh.slots[sid].lock().unwrap_or_else(|e| e.into_inner());
            scratch.all_bt.extend_from_slice(&slot.chunk.block_types);
            scratch.all_col.extend_from_slice(&slot.chunk.colors);
            scratch.all_dc.extend_from_slice(&slot.chunk.intra_dcs);
            scratch.all_rc.extend_from_slice(&slot.chunk.row_counts);
            if need_recon {
                let dst_off = by_s * 8 * y_stride;
                let dst_len = (by_e - by_s) * 8 * y_stride;
                scratch.recon_y[dst_off..dst_off + dst_len]
                    .copy_from_slice(&slot.recon_buf[..dst_len]);
            }
        }

        scratch.y_bw.clear();
        write_plane_bundles_with_rows(
            &mut scratch.y_bw,
            width,
            y_bw_blocks,
            y_bh_blocks,
            &scratch.all_bt,
            &scratch.all_col,
            &scratch.all_dc,
            &scratch.all_rc,
            |bw, by| {
                let sid = by / p.y_rows_per_chunk;
                let local_by = by - sid * p.y_rows_per_chunk;
                let slot = sh.slots[sid].lock().unwrap_or_else(|e| e.into_inner());
                bw.append_writer(&slot.chunk.row_inline_bits[local_by]);
            },
        );

        let mut v_slot = sh.slots[p.y_workers]
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut u_slot = sh.slots[p.y_workers + 1]
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if need_recon {
            std::mem::swap(&mut scratch.recon_v, &mut v_slot.recon_buf);
            std::mem::swap(&mut scratch.recon_u, &mut u_slot.recon_buf);
        }

        let y_bytes = &scratch.y_bw.bytes;
        let v_bytes = &v_slot.plane_bw.bytes;
        let u_bytes = &u_slot.plane_bw.bytes;
        scratch.video_out.clear();
        scratch
            .video_out
            .reserve(4 + y_bytes.len() + v_bytes.len() + u_bytes.len());
        scratch
            .video_out
            .extend_from_slice(&((4 + y_bytes.len()) as u32).to_le_bytes());
        scratch.video_out.extend_from_slice(y_bytes);
        scratch.video_out.extend_from_slice(v_bytes);
        scratch.video_out.extend_from_slice(u_bytes);
        return;
    }

    let qidx = params.quant_idx.min(15);
    let qtbl = &BINK_INTRA_QUANT[qidx];
    let inv_q32 = build_inv_qstep_q32(qtbl);

    encode_plane_block_rows_into(
        &mut scratch.single_chunk,
        y_src,
        prev_y,
        &mut scratch.recon_y,
        0,
        y_bh_blocks,
        y_bw_blocks,
        y_stride,
        is_keyframe,
        need_recon,
        params,
        qidx,
        qtbl,
        &inv_q32,
    );
    scratch.y_bw.clear();
    {
        let bits_ref = &scratch.single_chunk.row_inline_bits;
        write_plane_bundles_with_rows(
            &mut scratch.y_bw,
            width,
            y_bw_blocks,
            y_bh_blocks,
            &scratch.single_chunk.block_types,
            &scratch.single_chunk.colors,
            &scratch.single_chunk.intra_dcs,
            &scratch.single_chunk.row_counts,
            |bw, by| bw.append_writer(&bits_ref[by]),
        );
    }

    encode_plane_block_rows_into(
        &mut scratch.single_chunk,
        v_src,
        prev_v,
        &mut scratch.recon_v,
        0,
        c_bh_blocks,
        c_bw_blocks,
        c_stride,
        is_keyframe,
        need_recon,
        &chroma_params,
        qidx,
        qtbl,
        &inv_q32,
    );
    scratch.v_bw.clear();
    {
        let bits_ref = &scratch.single_chunk.row_inline_bits;
        write_plane_bundles_with_rows(
            &mut scratch.v_bw,
            cw,
            c_bw_blocks,
            c_bh_blocks,
            &scratch.single_chunk.block_types,
            &scratch.single_chunk.colors,
            &scratch.single_chunk.intra_dcs,
            &scratch.single_chunk.row_counts,
            |bw, by| bw.append_writer(&bits_ref[by]),
        );
    }

    encode_plane_block_rows_into(
        &mut scratch.single_chunk,
        u_src,
        prev_u,
        &mut scratch.recon_u,
        0,
        c_bh_blocks,
        c_bw_blocks,
        c_stride,
        is_keyframe,
        need_recon,
        &chroma_params,
        qidx,
        qtbl,
        &inv_q32,
    );
    scratch.u_bw.clear();
    {
        let bits_ref = &scratch.single_chunk.row_inline_bits;
        write_plane_bundles_with_rows(
            &mut scratch.u_bw,
            cw,
            c_bw_blocks,
            c_bh_blocks,
            &scratch.single_chunk.block_types,
            &scratch.single_chunk.colors,
            &scratch.single_chunk.intra_dcs,
            &scratch.single_chunk.row_counts,
            |bw, by| bw.append_writer(&bits_ref[by]),
        );
    }

    let y_bytes = &scratch.y_bw.bytes;
    let v_bytes = &scratch.v_bw.bytes;
    let u_bytes = &scratch.u_bw.bytes;
    scratch.video_out.clear();
    scratch
        .video_out
        .reserve(4 + y_bytes.len() + v_bytes.len() + u_bytes.len());
    scratch
        .video_out
        .extend_from_slice(&((4 + y_bytes.len()) as u32).to_le_bytes());
    scratch.video_out.extend_from_slice(y_bytes);
    scratch.video_out.extend_from_slice(v_bytes);
    scratch.video_out.extend_from_slice(u_bytes);
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn encode_biki_video_payload(
    y_src: &[u8],
    u_src: &[u8],
    v_src: &[u8],
    prev_y: &[u8],
    prev_u: &[u8],
    prev_v: &[u8],
    width: usize,
    height: usize,
    is_keyframe: bool,
    params: &PlaneEncodeParams,
    threads: usize,
) -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut ys = y_src.to_vec();
    let mut us = u_src.to_vec();
    let mut vs = v_src.to_vec();
    let mut py = prev_y.to_vec();
    let mut pu = prev_u.to_vec();
    let mut pv = prev_v.to_vec();
    let mut scratch = BinkFrameScratch::new(width, height, ys.len(), us.len());
    let pool = BinkEncodePool::new(threads, width, height);
    encode_biki_video_payload_into(
        &mut scratch,
        pool.as_ref(),
        &mut ys,
        &mut us,
        &mut vs,
        &mut py,
        &mut pu,
        &mut pv,
        width,
        height,
        is_keyframe,
        true,
        params,
    );
    (
        scratch.video_out,
        scratch.recon_y,
        scratch.recon_u,
        scratch.recon_v,
    )
}

fn quality_to_encode_params(quality: u8) -> PlaneEncodeParams {
    let q = quality.clamp(1, 100);
    let quant_idx = (((100 - q) as f32 / 99.0).powf(1.25) * 15.0)
        .round()
        .clamp(0.0, 15.0) as usize;
    let fill_range_thresh = if q >= 96 {
        0
    } else {
        (quant_idx as u8).saturating_mul(2).min(18)
    };
    let skip_sad_thresh = if q >= 98 {
        0
    } else {
        (quant_idx as u32) * 32 + 24
    };
    PlaneEncodeParams {
        quant_idx,
        skip_sad_thresh,
        fill_range_thresh,
        fill_only: false,
    }
}

fn quant_to_params(quant_idx: usize, fill_only: bool) -> PlaneEncodeParams {
    let qi = quant_idx.min(15);
    PlaneEncodeParams {
        quant_idx: qi,
        skip_sad_thresh: if fill_only {
            960
        } else {
            (qi as u32) * 48 + 32
        },
        fill_range_thresh: if fill_only {
            255
        } else {
            (qi as u8).saturating_mul(2).min(24)
        },
        fill_only,
    }
}

/// Compute mean absolute difference between two Y planes to detect scene cuts.
fn frame_sad_mean(a: &[u8], b: &[u8]) -> u32 {
    if a.is_empty() || a.len() != b.len() {
        return 255;
    }
    let step = (a.len() / 2048).max(1);
    let mut sum = 0u64;
    let mut cnt = 0u64;
    for i in (0..a.len()).step_by(step) {
        sum += a[i].abs_diff(b[i]) as u64;
        cnt += 1;
    }
    (sum / cnt.max(1)) as u32
}

const BINK_GOP_LEN: usize = 30;
const BINK_BATCH_RAM_BUDGET_BYTES: usize = 192 * 1024 * 1024;

/// Source frame input accepted by [`encode_bink1_frames_to_writer`], supporting either packed
/// RGBA8888 or pre-padded 8x8-aligned BT.601 limited-range YUV 4:2:0 planes.
pub enum BinkFrameInput {
    Rgba(Vec<u8>),
    Yuv420Padded {
        y: Vec<u8>,
        u: Vec<u8>,
        v: Vec<u8>,
    },
}

struct BinkGopOutput {
    frames: Vec<(Vec<u8>, bool)>,
    video_bytes_spent: u64,
    end_quant_idx: usize,
}

#[allow(clippy::too_many_arguments)]
fn encode_single_bink_frame_into(
    scratch: &mut BinkFrameScratch,
    pool: Option<&BinkEncodePool>,
    y_src: &mut Vec<u8>,
    u_src: &mut Vec<u8>,
    v_src: &mut Vec<u8>,
    prev_y: &mut Vec<u8>,
    prev_u: &mut Vec<u8>,
    prev_v: &mut Vec<u8>,
    w: usize,
    h: usize,
    local_idx: usize,
    gop_len: usize,
    rate_control: VideoRateControl,
    gop_video_budget: Option<u64>,
    video_bytes_spent: &mut u64,
    cur_quant_idx: &mut usize,
    audio_pkt: Option<&[u8]>,
) -> bool {
    let is_scene_cut = local_idx > 0 && frame_sad_mean(y_src, prev_y) > 48;
    let is_keyframe = local_idx == 0 || is_scene_cut;
    let need_recon = local_idx + 1 < gop_len;

    match gop_video_budget {
        None => {
            let quality = match rate_control {
                VideoRateControl::Quality { quality } => quality,
                _ => 82,
            };
            let params = quality_to_encode_params(quality);
            encode_biki_video_payload_into(
                scratch,
                pool,
                y_src,
                u_src,
                v_src,
                prev_y,
                prev_u,
                prev_v,
                w,
                h,
                is_keyframe,
                need_recon,
                &params,
            );
            *video_bytes_spent += scratch.video_out.len() as u64;
            if need_recon {
                std::mem::swap(prev_y, &mut scratch.recon_y);
                std::mem::swap(prev_u, &mut scratch.recon_u);
                std::mem::swap(prev_v, &mut scratch.recon_v);
            }
        }
        Some(total_budget) => {
            let rem_frames = (gop_len - local_idx) as u64;
            let rem_budget = total_budget.saturating_sub(*video_bytes_spent);
            let frame_target = rem_budget / rem_frames.max(1);
            let max_this_frame = if is_keyframe && rem_frames > 2 {
                ((frame_target * 9) / 5).min(rem_budget)
            } else {
                ((frame_target * 5) / 4).min(rem_budget)
            };

            let mut attempt_q = *cur_quant_idx;
            let mut fill_only = rem_budget < rem_frames * 256;
            encode_biki_video_payload_into(
                scratch,
                pool,
                y_src,
                u_src,
                v_src,
                prev_y,
                prev_u,
                prev_v,
                w,
                h,
                is_keyframe,
                need_recon,
                &quant_to_params(attempt_q, fill_only),
            );

            if scratch.video_out.len() as u64 > max_this_frame {
                let y_len = scratch.recon_y.len();
                let c_len = scratch.recon_u.len();
                if need_recon {
                    scratch.best_recon_y.resize(y_len, 16);
                    scratch.best_recon_u.resize(c_len, 128);
                    scratch.best_recon_v.resize(c_len, 128);
                    std::mem::swap(&mut scratch.best_recon_y, &mut scratch.recon_y);
                    std::mem::swap(&mut scratch.best_recon_u, &mut scratch.recon_u);
                    std::mem::swap(&mut scratch.best_recon_v, &mut scratch.recon_v);
                }
                std::mem::swap(&mut scratch.best_video_out, &mut scratch.video_out);

                let mut retries = 0usize;
                while scratch.best_video_out.len() as u64 > max_this_frame && retries < 5 {
                    retries += 1;
                    if attempt_q < 15 {
                        let ratio = (scratch.best_video_out.len() as f64
                            / max_this_frame.max(1) as f64)
                            .max(1.1);
                        let step = if ratio > 2.0 {
                            5
                        } else if ratio > 1.4 {
                            3
                        } else {
                            2
                        };
                        attempt_q = (attempt_q + step).min(15);
                    } else if !fill_only {
                        fill_only = true;
                    } else {
                        break;
                    }
                    encode_biki_video_payload_into(
                        scratch,
                        pool,
                        y_src,
                        u_src,
                        v_src,
                        prev_y,
                        prev_u,
                        prev_v,
                        w,
                        h,
                        is_keyframe,
                        need_recon,
                        &quant_to_params(attempt_q, fill_only),
                    );
                    if scratch.video_out.len() < scratch.best_video_out.len() {
                        std::mem::swap(&mut scratch.best_video_out, &mut scratch.video_out);
                        if need_recon {
                            std::mem::swap(&mut scratch.best_recon_y, &mut scratch.recon_y);
                            std::mem::swap(&mut scratch.best_recon_u, &mut scratch.recon_u);
                            std::mem::swap(&mut scratch.best_recon_v, &mut scratch.recon_v);
                        }
                    }
                }
                std::mem::swap(&mut scratch.video_out, &mut scratch.best_video_out);
                if need_recon {
                    std::mem::swap(&mut scratch.recon_y, &mut scratch.best_recon_y);
                }
                if need_recon {
                    std::mem::swap(&mut scratch.recon_u, &mut scratch.best_recon_u);
                    std::mem::swap(&mut scratch.recon_v, &mut scratch.best_recon_v);
                }
            }

            let vlen = scratch.video_out.len() as u64;
            if vlen > frame_target && *cur_quant_idx < 15 {
                *cur_quant_idx = (*cur_quant_idx + 1).min(15);
            } else if vlen * 3 < frame_target * 2 && *cur_quant_idx > 0 {
                *cur_quant_idx -= 1;
            }
            *video_bytes_spent += vlen;
            if need_recon {
                std::mem::swap(prev_y, &mut scratch.recon_y);
                std::mem::swap(prev_u, &mut scratch.recon_u);
                std::mem::swap(prev_v, &mut scratch.recon_v);
            }
        }
    }

    scratch.frame_blob.clear();
    scratch.frame_blob.reserve(
        scratch.video_out.len() + audio_pkt.map_or(0, |a| 4 + a.len()) + 3,
    );
    if let Some(apkt) = audio_pkt {
        scratch
            .frame_blob
            .extend_from_slice(&(apkt.len() as u32).to_le_bytes());
        scratch.frame_blob.extend_from_slice(apkt);
    }
    scratch.frame_blob.extend_from_slice(&scratch.video_out);
    while (scratch.frame_blob.len() & 3) != 0 {
        scratch.frame_blob.push(0);
    }
    is_keyframe
}

#[allow(clippy::too_many_arguments)]
fn encode_bink_gop(
    frames: Vec<BinkFrameInput>,
    audio_slice: Option<&[Vec<u8>]>,
    w: usize,
    h: usize,
    y_size: usize,
    c_size: usize,
    rate_control: VideoRateControl,
    gop_video_budget: Option<u64>,
    initial_quant_idx: usize,
    threads_for_gop: usize,
    cancel: &AtomicBool,
    progress: &BatchProgress,
) -> AmeResult<BinkGopOutput> {
    let gop_len = frames.len();
    let mut prev_y = vec![16u8; y_size];
    let mut prev_u = vec![128u8; c_size];
    let mut prev_v = vec![128u8; c_size];
    let mut cur_quant_idx = initial_quant_idx;
    let mut video_bytes_spent = 0u64;
    let mut out_frames = Vec::with_capacity(gop_len);
    let mut scratch = BinkFrameScratch::new(w, h, y_size, c_size);
    let pool = BinkEncodePool::new(threads_for_gop, w, h);

    for (local_idx, frame_input) in frames.into_iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }
        let (mut y_src, mut u_src, mut v_src) = match frame_input {
            BinkFrameInput::Rgba(rgba) => {
                let mut yb = std::mem::take(&mut scratch.y_buf);
                let mut ub = std::mem::take(&mut scratch.u_buf);
                let mut vb = std::mem::take(&mut scratch.v_buf);
                rgba_to_yuv420_padded_into(
                    &rgba,
                    w,
                    h,
                    threads_for_gop,
                    &mut yb,
                    &mut ub,
                    &mut vb,
                );
                crate::state::recycle_thread_stream_rgba_buf(rgba);
                (yb, ub, vb)
            }
            BinkFrameInput::Yuv420Padded { y, u, v } => (y, u, v),
        };
        let audio_pkt = audio_slice.map(|s| s[local_idx].as_slice());
        let is_key = encode_single_bink_frame_into(
            &mut scratch,
            pool.as_ref(),
            &mut y_src,
            &mut u_src,
            &mut v_src,
            &mut prev_y,
            &mut prev_u,
            &mut prev_v,
            w,
            h,
            local_idx,
            gop_len,
            rate_control,
            gop_video_budget,
            &mut video_bytes_spent,
            &mut cur_quant_idx,
            audio_pkt,
        );
        scratch.y_buf = y_src;
        scratch.u_buf = u_src;
        scratch.v_buf = v_src;
        out_frames.push((scratch.frame_blob.clone(), is_key));
        progress.advance(1);
    }

    Ok(BinkGopOutput {
        frames: out_frames,
        video_bytes_spent,
        end_quant_idx: cur_quant_idx,
    })
}

fn write_bink_zero_placeholder<W: Write + ?Sized>(writer: &mut W, mut len: u64) -> AmeResult<()> {
    let zeros = [0u8; 8192];
    while len > 0 {
        let take = (len as usize).min(zeros.len());
        writer.write_all(&zeros[..take])?;
        len -= take as u64;
    }
    Ok(())
}

/// Encode RGBA frames (+ optional PCM audio) into a complete, self-contained `BIKi` file in RAM.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn encode_bink1(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) -> AmeResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    encode_bink1_to_writer(
        width,
        height,
        fps,
        frame_count,
        get_frame,
        audio,
        options,
        cancel,
        on_progress,
        &mut cursor,
    )?;
    Ok(cursor.into_inner())
}

/// Streams RGBA frames directly into a seekable `BIKi` writer (`BufWriter<File>`).
#[allow(clippy::too_many_arguments)]
pub fn encode_bink1_to_writer<W: Write + Seek + ?Sized>(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    writer: &mut W,
) -> AmeResult<()> {
    let mut wrapped = |idx: usize| -> AmeResult<BinkFrameInput> {
        Ok(BinkFrameInput::Rgba(get_frame(idx)?))
    };
    encode_bink1_frames_to_writer(
        width,
        height,
        fps,
        frame_count,
        &mut wrapped,
        audio,
        options,
        cancel,
        on_progress,
        writer,
    )
}

/// Streams RGBA or pre-padded YUV 4:2:0 frames directly into a seekable `BIKi` writer with
/// persistent worker threads, reusable scratch buffers, and constant low RAM usage.
#[allow(clippy::too_many_arguments)]
pub fn encode_bink1_frames_to_writer<W: Write + Seek + ?Sized>(
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_frame: &mut dyn FnMut(usize) -> AmeResult<BinkFrameInput>,
    audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    writer: &mut W,
) -> AmeResult<()> {
    if width == 0 || height == 0 || frame_count == 0 {
        return Err(AmeError::DecodeError(
            "Bink 1 encoder requires non-zero dimensions and frame count".to_string(),
        ));
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AmeError::Cancelled);
    }

    let w = width as usize;
    let h = height as usize;
    let safe_fps = if fps.is_finite() && fps > 0.1 {
        fps
    } else {
        15.0
    };
    let fps_den: u32 = 1000;
    let fps_num: u32 = (safe_fps * fps_den as f64).round().max(1.0) as u32;

    let prepared_audio: Option<DecodedAudio> = if options.strip_audio {
        None
    } else {
        audio.and_then(|a| {
            if a.samples_i16.is_empty() || a.sample_rate == 0 {
                return None;
            }
            let mut cloned = a.clone();
            if cloned.channels > 2 {
                cloned.samples_i16 =
                    crate::media::audio::remix_channels_i16(&cloned.samples_i16, cloned.channels, 2);
                cloned.channels = 2;
            }
            if cloned.sample_rate > u16::MAX as u32 {
                cloned.samples_i16 = resample_interleaved_i16(
                    &cloned.samples_i16,
                    cloned.channels,
                    cloned.sample_rate,
                    44_100,
                );
                cloned.sample_rate = 44_100;
            }
            apply_pcm_volume_gain(&mut cloned.samples_i16, options.audio_volume_percent);
            Some(cloned)
        })
    };

    let has_audio = prepared_audio.is_some();
    let header_overhead = 44usize + if has_audio { 12 } else { 0 } + (frame_count + 1) * 4;

    let audio_quality = match options.rate_control {
        VideoRateControl::Quality { quality } => quality.clamp(15, 95),
        VideoRateControl::TargetSize { max_bytes } => {
            let avail = max_bytes.saturating_sub(header_overhead as u64);
            let bytes_per_sec =
                avail as f64 / ((frame_count as f64 / safe_fps).max(0.25));
            if bytes_per_sec < 24_000.0 {
                18
            } else if bytes_per_sec < 64_000.0 {
                35
            } else if bytes_per_sec < 140_000.0 {
                55
            } else {
                75
            }
        }
    };

    let (audio_packets, audio_meta): (Vec<Vec<u8>>, Option<(u16, u16, u32)>) =
        if let Some(ref aud) = prepared_audio {
            let mut aq = audio_quality;
            let mut pkts = {
                let mut enc = BinkAudioEncoder::new(aud.sample_rate, aud.channels, aq)?;
                enc.encode_stream_for_video_frames(&aud.samples_i16, frame_count)
            };
            if let VideoRateControl::TargetSize { max_bytes } = options.rate_control {
                let aud_cap = (max_bytes.saturating_sub(header_overhead as u64) * 4) / 10;
                let aud_total: u64 = pkts.iter().map(|p| (p.len() + 4) as u64).sum();
                if aud_total > aud_cap && aq > 5 {
                    aq = 5;
                    let mut enc = BinkAudioEncoder::new(aud.sample_rate, aud.channels, aq)?;
                    pkts = enc.encode_stream_for_video_frames(&aud.samples_i16, frame_count);
                }
            }
            let max_pkt = pkts.iter().map(|p| p.len() as u32).max().unwrap_or(0);
            let flags: u16 = 0x1000
                | if aud.channels >= 2 { 0x2000 } else { 0 }
                | 0x4000;
            (pkts, Some((aud.sample_rate as u16, flags, max_pkt)))
        } else {
            (Vec::new(), None)
        };

    let total_audio_aligned_bytes: u64 = if has_audio {
        audio_packets
            .iter()
            .map(|p| ((p.len() + 4 + 3) & !3) as u64)
            .sum()
    } else {
        0
    };

    let target_video_budget: Option<u64> = match options.rate_control {
        VideoRateControl::Quality { .. } => None,
        VideoRateControl::TargetSize { max_bytes } => {
            Some(max_bytes.saturating_sub(header_overhead as u64 + total_audio_aligned_bytes))
        }
    };

    let mut cur_quant_idx: usize = match options.rate_control {
        VideoRateControl::Quality { quality } => quality_to_encode_params(quality).quant_idx,
        VideoRateControl::TargetSize { .. } => {
            let budget = target_video_budget.unwrap_or(0) as f64;
            let per_frame_bits = (budget / frame_count.max(1) as f64) * 8.0;
            let bpp = per_frame_bits / (w * h).max(1) as f64;
            if bpp >= 2.0 {
                2
            } else if bpp >= 1.0 {
                5
            } else if bpp >= 0.45 {
                9
            } else if bpp >= 0.2 {
                12
            } else {
                15
            }
        }
    };

    let (_, y_size, _, c_size) = bink_padded_plane_sizes(width, height);
    let expected_rgba_len = w.saturating_mul(h).saturating_mul(4);

    let num_threads = video_worker_threads();
    let batch_ram_budget = crate::media::video::recommended_video_ram_budget(
        BINK_BATCH_RAM_BUDGET_BYTES,
        768 * 1024 * 1024,
        18,
    );
    let gop_rgba_bytes = expected_rgba_len.saturating_mul(BINK_GOP_LEN).max(1);
    let gop_yuv_bytes = y_size
        .saturating_add(c_size.saturating_mul(2))
        .saturating_mul(BINK_GOP_LEN)
        .max(1);

    let start_pos = writer.stream_position()?;
    write_bink_zero_placeholder(writer, header_overhead as u64)?;

    let mut frame_index_entries: Vec<(u32, bool)> = Vec::with_capacity(frame_count);
    let mut largest_frame_size: u32 = 0;
    let mut total_frame_bytes: u64 = 0;
    let mut remaining_video_budget = target_video_budget;
    let mut remaining_frames = frame_count;
    let total_u32 = frame_count as u32;
    let mut completed_frames: u32 = 0;
    let mut gop_start = 0usize;

    let mut stream_scratch = BinkFrameScratch::new(w, h, y_size, c_size);
    let mut stream_prev_y = vec![16u8; y_size];
    let mut stream_prev_u = vec![128u8; c_size];
    let mut stream_prev_v = vec![128u8; c_size];
    let mut stream_pool: Option<BinkEncodePool> = None;

    on_progress(0, total_u32, "encoding");

    while gop_start < frame_count {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        let remaining_gops = (frame_count - gop_start).div_ceil(BINK_GOP_LEN);
        let frame_pixels = w.saturating_mul(h);
        let max_gops_by_res = if gop_start == 0 || frame_pixels >= 1_500_000 {
            1usize
        } else if frame_pixels >= 500_000 {
            2usize
        } else {
            num_threads.min(4)
        };
        let want_gops = num_threads.min(remaining_gops).min(max_gops_by_res.max(1));
        let max_rgba_gops = batch_ram_budget / gop_rgba_bytes;
        let max_yuv_gops = batch_ram_budget / gop_yuv_bytes;

        let (use_rgba, gops_in_batch) = if want_gops <= 1 || remaining_gops <= 1 || num_threads <= 1 {
            (true, 1usize)
        } else if max_rgba_gops >= want_gops {
            (true, want_gops)
        } else if max_yuv_gops >= 2 {
            (false, max_yuv_gops.min(want_gops))
        } else {
            (true, 1usize)
        };

        if gops_in_batch <= 1 {
            if stream_pool.is_none() && num_threads > 1 {
                stream_pool = BinkEncodePool::new(num_threads, w, h);
            }
            let gop_end = (gop_start + BINK_GOP_LEN).min(frame_count);
            let gop_len = gop_end - gop_start;
            let gop_budget = remaining_video_budget
                .map(|rem_b| (rem_b.saturating_mul(gop_len as u64)) / (remaining_frames.max(1) as u64));

            stream_prev_y.fill(16);
            stream_prev_u.fill(128);
            stream_prev_v.fill(128);
            let mut gop_spent = 0u64;

            for local_idx in 0..gop_len {
                let f_idx = gop_start + local_idx;
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let (mut y_src, mut u_src, mut v_src) = match get_frame(f_idx)? {
                    BinkFrameInput::Rgba(rgba) => {
                        if rgba.len() < expected_rgba_len {
                            return Err(AmeError::DecodeError(format!(
                                "Source RGBA frame {f_idx} too small: got {} bytes, expected {}",
                                rgba.len(),
                                expected_rgba_len
                            )));
                        }
                        let mut yb = std::mem::take(&mut stream_scratch.y_buf);
                        let mut ub = std::mem::take(&mut stream_scratch.u_buf);
                        let mut vb = std::mem::take(&mut stream_scratch.v_buf);
                        rgba_to_yuv420_padded_into(
                            &rgba,
                            w,
                            h,
                            num_threads,
                            &mut yb,
                            &mut ub,
                            &mut vb,
                        );
                        crate::state::recycle_thread_stream_rgba_buf(rgba);
                        (yb, ub, vb)
                    }
                    BinkFrameInput::Yuv420Padded { y, u, v } => {
                        if y.len() < y_size || u.len() < c_size || v.len() < c_size {
                            return Err(AmeError::DecodeError(format!(
                                "Source YUV420 frame {f_idx} plane buffer too small"
                            )));
                        }
                        (y, u, v)
                    }
                };
                let audio_pkt = if has_audio {
                    Some(audio_packets[f_idx].as_slice())
                } else {
                    None
                };
                let is_key = encode_single_bink_frame_into(
                    &mut stream_scratch,
                    stream_pool.as_ref(),
                    &mut y_src,
                    &mut u_src,
                    &mut v_src,
                    &mut stream_prev_y,
                    &mut stream_prev_u,
                    &mut stream_prev_v,
                    w,
                    h,
                    local_idx,
                    gop_len,
                    options.rate_control,
                    gop_budget,
                    &mut gop_spent,
                    &mut cur_quant_idx,
                    audio_pkt,
                );
                stream_scratch.y_buf = y_src;
                stream_scratch.u_buf = u_src;
                stream_scratch.v_buf = v_src;

                let blob = &stream_scratch.frame_blob;
                let next_total = (header_overhead as u64)
                    .saturating_add(total_frame_bytes)
                    .saturating_add(blob.len() as u64);
                if next_total > u32::MAX as u64 {
                    return Err(AmeError::Io(
                        "Encoded Bink 1 output exceeded the 4 GiB 32-bit container offset limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                    ));
                }
                writer.write_all(blob)?;
                let sz_u32 = blob.len() as u32;
                largest_frame_size = largest_frame_size.max(sz_u32);
                total_frame_bytes += blob.len() as u64;
                frame_index_entries.push((sz_u32, is_key));
                completed_frames = completed_frames.saturating_add(1);
                on_progress(completed_frames.min(total_u32), total_u32, "encoding");
            }

            if let Some(ref mut rem_b) = remaining_video_budget {
                *rem_b = rem_b.saturating_sub(gop_spent);
            }
            remaining_frames = remaining_frames.saturating_sub(gop_len);
            gop_start = gop_end;
            continue;
        }

        // Release single-GOP pool before fanning out multi-GOP threads on smaller resolutions
        stream_pool = None;

        let mut batch_gops: Vec<(usize, Vec<BinkFrameInput>, Option<u64>)> =
            Vec::with_capacity(gops_in_batch);
        let mut cursor = gop_start;
        let mut batch_frames = 0usize;

        for _ in 0..gops_in_batch {
            if cursor >= frame_count {
                break;
            }
            let end = (cursor + BINK_GOP_LEN).min(frame_count);
            let gop_len = end - cursor;
            let mut frames_in = Vec::with_capacity(gop_len);
            for f_idx in cursor..end {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                match get_frame(f_idx)? {
                    BinkFrameInput::Rgba(rgba) => {
                        if rgba.len() < expected_rgba_len {
                            return Err(AmeError::DecodeError(format!(
                                "Source RGBA frame {f_idx} too small: got {} bytes, expected {}",
                                rgba.len(),
                                expected_rgba_len
                            )));
                        }
                        if use_rgba {
                            frames_in.push(BinkFrameInput::Rgba(rgba));
                        } else {
                            let (y, u, v) = rgba_to_yuv420_padded(&rgba, w, h, num_threads);
                            crate::state::recycle_thread_stream_rgba_buf(rgba);
                            frames_in.push(BinkFrameInput::Yuv420Padded { y, u, v });
                        }
                    }
                    BinkFrameInput::Yuv420Padded { y, u, v } => {
                        if y.len() < y_size || u.len() < c_size || v.len() < c_size {
                            return Err(AmeError::DecodeError(format!(
                                "Source YUV420 frame {f_idx} plane buffer too small"
                            )));
                        }
                        frames_in.push(BinkFrameInput::Yuv420Padded { y, u, v });
                    }
                }
            }
            let gop_budget = remaining_video_budget
                .map(|rem_b| (rem_b.saturating_mul(gop_len as u64)) / (remaining_frames.max(1) as u64));
            batch_gops.push((cursor, frames_in, gop_budget));
            batch_frames += gop_len;
            cursor = end;
        }

        let actual_gops = batch_gops.len();
        let threads_per_gop = (num_threads / actual_gops.max(1)).max(1);
        let init_q = cur_quant_idx;
        let rc_mode = options.rate_control;
        let audio_packets_ref = &audio_packets;
        let progress = BatchProgress::new(completed_frames, total_u32, actual_gops);

        let gop_results: Vec<AmeResult<BinkGopOutput>> = std::thread::scope(|s| {
            let progress_ref = &progress;
            let mut handles = Vec::with_capacity(actual_gops);
            for (g_start, frames_in, gop_budget) in batch_gops {
                let g_len = frames_in.len();
                let audio_slice = if has_audio {
                    Some(&audio_packets_ref[g_start..g_start + g_len])
                } else {
                    None
                };
                handles.push(s.spawn(move || {
                    let _guard = progress_ref.worker_guard();
                    encode_bink_gop(
                        frames_in,
                        audio_slice,
                        w,
                        h,
                        y_size,
                        c_size,
                        rc_mode,
                        gop_budget,
                        init_q,
                        threads_per_gop,
                        cancel,
                        progress_ref,
                    )
                }));
            }
            completed_frames = progress.drain_until_done(completed_frames, "encoding", on_progress);
            handles
                .into_iter()
                .map(|h| h.join().expect("Bink GOP worker panicked"))
                .collect()
        });

        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }

        let mut batch_spent = 0u64;
        let mut sum_end_q = 0usize;
        for res in gop_results {
            let out = res?;
            batch_spent += out.video_bytes_spent;
            sum_end_q += out.end_quant_idx;
            for (blob, is_key) in out.frames {
                let next_total = (header_overhead as u64)
                    .saturating_add(total_frame_bytes)
                    .saturating_add(blob.len() as u64);
                if next_total > u32::MAX as u64 {
                    return Err(AmeError::Io(
                        "Encoded Bink 1 output exceeded the 4 GiB 32-bit container offset limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
                    ));
                }
                writer.write_all(&blob)?;
                let sz_u32 = blob.len() as u32;
                largest_frame_size = largest_frame_size.max(sz_u32);
                total_frame_bytes += blob.len() as u64;
                frame_index_entries.push((sz_u32, is_key));
            }
        }

        if let Some(ref mut rem_b) = remaining_video_budget {
            *rem_b = rem_b.saturating_sub(batch_spent);
        }
        cur_quant_idx = (sum_end_q / actual_gops.max(1)).min(15);
        remaining_frames = remaining_frames.saturating_sub(batch_frames);
        gop_start = cursor;
    }

    on_progress(frame_count as u32, frame_count as u32, "writing");

    let data_start = header_overhead as u64;
    let total_file_size = data_start.saturating_add(total_frame_bytes);
    if total_file_size > u32::MAX as u64 {
        return Err(AmeError::Io(
            "Encoded Bink 1 output exceeded the 4 GiB 32-bit container offset limit. Reduce resolution, FPS, quality, or set a Target Size.".to_string(),
        ));
    }

    let mut header_buf = Vec::with_capacity(header_overhead);
    header_buf.extend_from_slice(b"BIKi");
    header_buf.extend_from_slice(&((total_file_size.saturating_sub(8)) as u32).to_le_bytes());
    header_buf.extend_from_slice(&(frame_count as u32).to_le_bytes());
    header_buf.extend_from_slice(&largest_frame_size.to_le_bytes());
    header_buf.extend_from_slice(&(frame_count as u32).to_le_bytes());
    header_buf.extend_from_slice(&width.to_le_bytes());
    header_buf.extend_from_slice(&height.to_le_bytes());
    header_buf.extend_from_slice(&fps_num.to_le_bytes());
    header_buf.extend_from_slice(&fps_den.to_le_bytes());
    header_buf.extend_from_slice(&0u32.to_le_bytes());
    header_buf.extend_from_slice(&(if has_audio { 1u32 } else { 0u32 }).to_le_bytes());

    if let Some((sr, flags, max_pkt)) = audio_meta {
        header_buf.extend_from_slice(&max_pkt.to_le_bytes());
        header_buf.extend_from_slice(&sr.to_le_bytes());
        header_buf.extend_from_slice(&flags.to_le_bytes());
        header_buf.extend_from_slice(&0u32.to_le_bytes());
    }

    let mut cur_off = data_start as u32;
    for (frame_len, is_key) in &frame_index_entries {
        let entry = cur_off | if *is_key { 1 } else { 0 };
        header_buf.extend_from_slice(&entry.to_le_bytes());
        cur_off = cur_off.saturating_add(*frame_len);
    }
    header_buf.extend_from_slice(&cur_off.to_le_bytes());

    debug_assert_eq!(header_buf.len(), header_overhead);
    writer.seek(SeekFrom::Start(start_pos))?;
    writer.write_all(&header_buf)?;
    writer.seek(SeekFrom::Start(start_pos + total_file_size))?;
    writer.flush()?;

    Ok(())
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn psnr_rgba(a: &[u8], b: &[u8]) -> f64 {
        let pixels = (a.len().min(b.len())) / 4;
        let mut mse = 0.0f64;
        for i in 0..pixels {
            for c in 0..3 {
                let d = a[i * 4 + c] as f64 - b[i * 4 + c] as f64;
                mse += d * d;
            }
        }
        mse /= (pixels * 3).max(1) as f64;
        if mse <= 1e-9 {
            99.0
        } else {
            10.0 * (255.0 * 255.0 / mse).log10()
        }
    }

    #[test]
    fn bink_tree_write_read_roundtrip_all_modes() {
        // Test identity (vlc 0), short explicit list, and full arbitrary merge-sort permutations
        let cases: Vec<BinkTree> = vec![
            BinkTree::identity(),
            BinkTree {
                vlc_num: 1,
                syms: [7, 0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15],
            },
            BinkTree {
                vlc_num: 10,
                syms: [15, 3, 9, 0, 1, 2, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14],
            },
            BinkTree {
                vlc_num: 14,
                syms: [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
            },
            BinkTree {
                vlc_num: 7,
                syms: [5, 12, 0, 9, 3, 15, 1, 8, 14, 2, 11, 6, 4, 13, 7, 10],
            },
        ];

        for orig in &cases {
            let mut bw = BinkBitWriter::with_capacity(64);
            write_tree(&mut bw, orig);
            // Also roundtrip all 16 symbols through this tree
            let lut = orig.encode_lut();
            for s in 0..16usize {
                let (bits, len) = lut[s];
                bw.write_bits(bits as u32, len as usize);
            }
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            let dec_tree = read_tree(&mut br);
            assert_eq!(dec_tree.vlc_num, orig.vlc_num);
            assert_eq!(dec_tree.syms, orig.syms);
            for s in 0..16u8 {
                assert_eq!(dec_tree.decode_sym(&mut br), s);
            }
        }

        // Verify read_tree with all 2-bit pass counts (passes = 0, 1, 2, 3)
        for passes in 0..=3usize {
            let mut bw = BinkBitWriter::with_capacity(32);
            bw.write_bits(5, 4); // vlc_num = 5
            bw.write_bit(0); // merge-sort mode
            bw.write_bits(passes as u32, 2);
            let mut expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15u8];
            let mut nxt = [0u8; 16];
            for p in 0..=passes {
                let size = 1usize << p;
                let step = size << 1;
                for base in (0..16).step_by(step) {
                    // Always pick right half first (bit=1) to reverse blocks cleanly
                    for k in 0..size {
                        bw.write_bit(1);
                        nxt[base + k] = expected[base + size + k];
                    }
                    for k in 0..size {
                        nxt[base + size + k] = expected[base + k];
                    }
                }
                expected = nxt;
            }
            bw.write_bits(0xD, 4); // alignment sentinel
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            let dec = read_tree(&mut br);
            assert_eq!(dec.vlc_num, 5);
            assert_eq!(dec.syms, expected, "merge-sort mismatch for passes={passes}");
            assert_eq!(
                br.read_bits(4),
                0xD,
                "bitstream misaligned after read_tree passes={passes}"
            );
        }
    }

    #[test]
    fn bink_dct_coeffs_bitplane_roundtrip_exact() {
        let mut state: u64 = 0x1234_5678_9ABC_DEF0;
        let mut next_u32 = || {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (state >> 32) as u32
        };

        // Use an identity quant table (2048 everywhere) so dequantization returns exact integers
        let unit_quant = [[2048u32; 64]; 16];

        for trial in 0..120 {
            let mut q_scan = [0i32; 64];
            let sparsity = match trial % 4 {
                0 => 0,  // all zeros
                1 => 2,  // very sparse
                2 => 10, // medium
                _ => 40, // dense
            };
            for _ in 0..sparsity {
                let idx = (next_u32() as usize % 63) + 1;
                let mag = (next_u32() % 512) as i32;
                let sign = if (next_u32() & 1) != 0 { -1 } else { 1 };
                q_scan[idx] = sign * mag;
            }
            let q_idx = (trial % 16) as usize;

            let mut bw = BinkBitWriter::with_capacity(128);
            encode_dct_coeffs(&mut bw, &q_scan, q_idx);
            let bytes = bw.into_bytes();

            let mut br = BinkBitReader::new(&bytes);
            let mut dec_block = [0i32; 64];
            read_dct_coeffs(&mut br, &mut dec_block, &unit_quant, None);

            for scan_i in 1..64 {
                let pos = BINK_SCAN[scan_i];
                assert_eq!(
                    dec_block[pos], q_scan[scan_i],
                    "DCT coeff mismatch at trial={trial} scan_i={scan_i}"
                );
            }
        }
    }

    #[test]
    fn bink1_full_encode_decode_seek_and_audio_roundtrip() {
        let width = 128u32;
        let height = 96u32;
        let fps = 15.0f64;
        let frame_count = 6usize;

        // Build 6 rich animated RGBA frames (smooth gradient + moving colored square)
        let mut src_frames: Vec<Vec<u8>> = Vec::with_capacity(frame_count);
        for f in 0..frame_count {
            let mut rgba = vec![255u8; (width * height * 4) as usize];
            for y in 0..height {
                for x in 0..width {
                    let off = ((y * width + x) * 4) as usize;
                    let mut r = ((x * 2) & 255) as u8;
                    let mut g = ((y * 2) & 255) as u8;
                    let mut b = ((x + y + (f as u32) * 16) & 255) as u8;
                    let bx = 16 + (f as u32) * 10;
                    if x >= bx && x < bx + 24 && y >= 24 && y < 48 {
                        r = 235;
                        g = 60;
                        b = 40;
                    }
                    rgba[off] = r;
                    rgba[off + 1] = g;
                    rgba[off + 2] = b;
                }
            }
            src_frames.push(rgba);
        }

        // Stereo 22050 Hz sine wave audio matching 0.4s clip
        let sr = 22_050u32;
        let aud_frames = ((frame_count as f64 / fps) * sr as f64).round() as usize;
        let mut pcm = Vec::with_capacity(aud_frames * 2);
        for i in 0..aud_frames {
            let t = i as f64 / sr as f64;
            let l = ((t * 440.0 * std::f64::consts::TAU).sin() * 18_000.0) as i16;
            let r = ((t * 660.0 * std::f64::consts::TAU).sin() * 16_000.0) as i16;
            pcm.push(l);
            pcm.push(r);
        }
        let src_audio = DecodedAudio {
            format: "WAV".to_string(),
            codec: "PCM".to_string(),
            sample_rate: sr,
            channels: 2,
            bits_per_sample: 16,
            samples_i16: pcm.clone(),
            container_size: (pcm.len() * 2) as u64,
            bitrate_kbps: None,
            is_compressed: false,
            chunk_count: None,
            block_align: Some(4),
        };

        let opts = VideoConvertOptions {
            rate_control: VideoRateControl::Quality { quality: 92 },
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let bik = encode_bink1(
            width,
            height,
            fps,
            frame_count,
            &mut |idx| Ok(src_frames[idx].clone()),
            Some(&src_audio),
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode BIKi");

        assert_eq!(&bik[0..4], b"BIKi");

        // Partial head inspection (only first 64 bytes!)
        let head_info = inspect_bink(&bik[..64]).expect("inspect partial header");
        assert_eq!(head_info.format, "BIK");
        assert_eq!(head_info.revision, "BIKi");
        assert_eq!(head_info.width, width);
        assert_eq!(head_info.height, height);
        assert_eq!(head_info.frame_count, frame_count as u32);
        assert_eq!(head_info.audio_tracks.len(), 1);
        assert_eq!(head_info.audio_tracks[0].sample_rate, sr);
        assert_eq!(head_info.audio_tracks[0].channels, 2);

        // Full decode + sequential & backward seek verification
        let mut dec = BinkDecoder::open(bik).expect("open BinkDecoder");
        for f in 0..frame_count {
            let dec_rgba = dec.decode_frame_rgba(f).expect("decode frame");
            assert_eq!(dec_rgba.len(), src_frames[f].len());
            let psnr = psnr_rgba(&src_frames[f], &dec_rgba);
            assert!(psnr > 28.0, "frame {f} PSNR too low: {psnr:.2} dB");
        }
        // Backward seek to frame 2
        let seek_rgba = dec.decode_frame_rgba(2).expect("seek frame 2");
        assert!(psnr_rgba(&src_frames[2], &seek_rgba) > 28.0);

        // Audio track decode & SNR check
        let dec_aud = dec
            .extract_audio_track_pcm(0)
            .expect("extract audio")
            .expect("audio track present");
        assert_eq!(dec_aud.sample_rate, sr);
        assert_eq!(dec_aud.channels, 2);
        assert_eq!(dec_aud.samples_i16.len(), pcm.len());
        let mut sig = 0.0f64;
        let mut err = 0.0f64;
        for (a, b) in pcm.iter().zip(dec_aud.samples_i16.iter()) {
            let s = *a as f64;
            let d = s - *b as f64;
            sig += s * s;
            err += d * d;
        }
        let snr = 10.0 * (sig / err.max(1e-9)).log10();
        assert!(snr > 24.0, "BIKi embedded audio SNR too low: {snr:.2} dB");
    }

    #[test]
    fn bink1_target_size_rate_control_respects_budget() {
        let width = 128u32;
        let height = 96u32;
        let frame_count = 8usize;
        let mut frames = Vec::with_capacity(frame_count);
        for f in 0..frame_count {
            let mut rgba = vec![255u8; (width * height * 4) as usize];
            for y in 0..height {
                for x in 0..width {
                    let off = ((y * width + x) * 4) as usize;
                    rgba[off] = ((x * 5 + y * 3 + (f as u32) * 19) & 255) as u8;
                    rgba[off + 1] = ((x * 7 + (f as u32) * 13) & 255) as u8;
                    rgba[off + 2] = ((y * 11 + (f as u32) * 29) & 255) as u8;
                }
            }
            frames.push(rgba);
        }

        let max_bytes = 24_000u64;
        let opts = VideoConvertOptions {
            rate_control: VideoRateControl::TargetSize { max_bytes },
            strip_audio: true,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let bik = encode_bink1(
            width,
            height,
            15.0,
            frame_count,
            &mut |idx| Ok(frames[idx].clone()),
            None,
            &opts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode TargetSize BIKi");

        assert!(
            (bik.len() as u64) <= max_bytes,
            "TargetSize exceeded: got {} bytes > budget {}",
            bik.len(),
            max_bytes
        );

        let mut dec = BinkDecoder::open(bik).expect("decode TargetSize BIKi");
        assert_eq!(dec.info().frame_count, frame_count as u32);
        let f0 = dec.decode_frame_rgba(0).expect("decode f0");
        assert_eq!(f0.len(), (width * height * 4) as usize);
    }

    #[test]
    fn bink1_canonical_scaled_fill_run_v_before_u_and_studio_black() {
        // Synthesize a canonical 32x32 BIKi 1-frame stream exercising:
        // - SCALED_BLOCK emitted on BOTH even (by=0) and odd (by=1) rows via fill-flag 1
        // - Single-value fill-flag 1 on COLORS (for solid studio-black rows & chroma planes)
        // - RUN_BLOCK with inline 4-bit pattern index, fill/raw runs, and 64th final pixel
        // - BIKi 32-bit Y-plane size prefix (4 + y_bytes.len()) and V-before-U chroma order
        // - BT.601 studio range: Y=16, U=128, V=128 -> exact RGB(0, 0, 0)
        let w = 32usize;
        let h = 32usize;
        let id_tree = BinkTree::identity();

        let write_identity_trees = |bw: &mut BinkBitWriter| {
            write_tree(bw, &id_tree); // BLOCK_TYPES
            write_tree(bw, &id_tree); // SUB_BLOCK_TYPES
            for _ in 0..16 {
                write_tree(bw, &id_tree); // col_high[0..16]
            }
            write_tree(bw, &id_tree); // COLORS lo
            write_tree(bw, &id_tree); // PATTERN
            write_tree(bw, &id_tree); // X_OFF
            write_tree(bw, &id_tree); // Y_OFF
            write_tree(bw, &id_tree); // RUN
        };

        // Build Y plane (4x4 blocks: bw=4, bh=4)
        let mut y_bundles: [Bundle; NB_SRC] = std::array::from_fn(|_| Bundle::new());
        init_bundle_lengths(&mut y_bundles, w, 4);
        let mut y_bw = BinkBitWriter::with_capacity(256);
        write_identity_trees(&mut y_bw);
        // Row 0: BLOCK_TYPES count=4 -> fill-flag 1 with SCALED_BLOCK (covers row 0 x2 AND row 1 x2)
        y_bw.write_bits(4, y_bundles[SRC_BLOCK_TYPES].len);
        y_bw.write_bit(1);
        y_bw.write_bits(SCALED_BLOCK as u32, 4);
        // SUB_BLOCK_TYPES count=2 -> [FILL_BLOCK, RUN_BLOCK]
        y_bw.write_bits(2, y_bundles[SRC_SUB_BLOCK_TYPES].len);
        y_bw.write_bit(0);
        y_bw.write_bits(FILL_BLOCK as u32, 4);
        y_bw.write_bits(RUN_BLOCK as u32, 4);
        // COLORS count=6 -> [180 (FILL_BLOCK), 200, 200, 200, 210 (4 fill runs = 63px), 220 (64th px)]
        y_bw.write_bits(6, y_bundles[SRC_COLORS].len);
        y_bw.write_bit(0);
        for &c in &[180u8, 200, 200, 200, 210, 220] {
            y_bw.write_bits((c >> 4) as u32, 4);
            y_bw.write_bits((c & 15) as u32, 4);
        }
        for &src in &[SRC_PATTERN, SRC_X_OFF, SRC_Y_OFF, SRC_INTRA_DC, SRC_INTER_DC] {
            y_bw.write_bits(0, y_bundles[src].len);
        }
        // RUN count=4 -> 16 + 16 + 16 + 15 = 63 pixels
        y_bw.write_bits(4, y_bundles[SRC_RUN].len);
        y_bw.write_bit(0);
        for &r in &[15u32, 15, 15, 14] {
            y_bw.write_bits(r, 4);
        }
        // Inline bits for row 0 RUN_BLOCK: 4-bit pattern 0, then 4 fill flags (1,1,1,1)
        y_bw.write_bits(0, 4);
        for _ in 0..4 {
            y_bw.write_bit(1);
        }
        // Row 1: BLOCK_TYPES still has 2 SCALED_BLOCK entries buffered; SUB_BLOCK_TYPES & COLORS & RUN exhausted -> send 0 for SUB_BLOCK_TYPES & RUN
        y_bw.write_bits(0, y_bundles[SRC_SUB_BLOCK_TYPES].len);
        // COLORS refill for rows 2..3 (8 FILL_BLOCK studio-black blocks): single-value fill flag 1 with Y=16!
        y_bw.write_bits(8, y_bundles[SRC_COLORS].len);
        y_bw.write_bit(1);
        y_bw.write_bits(1, 4); // hi = 1 -> 0x10 = 16
        y_bw.write_bits(0, 4); // lo = 0
        y_bw.write_bits(0, y_bundles[SRC_RUN].len);
        // Row 2: BLOCK_TYPES refill count=8 -> fill-flag 1 with FILL_BLOCK (rows 2 & 3)
        y_bw.write_bits(8, y_bundles[SRC_BLOCK_TYPES].len);
        y_bw.write_bit(1);
        y_bw.write_bits(FILL_BLOCK as u32, 4);
        y_bw.align_32();
        let y_bytes = y_bw.into_bytes();

        // Helper for 16x16 chroma plane (2x2 FILL_BLOCKs: top row = top_val, bottom row = 128)
        let build_chroma_plane = |top_val: u8| -> Vec<u8> {
            let mut cb: [Bundle; NB_SRC] = std::array::from_fn(|_| Bundle::new());
            init_bundle_lengths(&mut cb, 16, 2);
            let mut bw = BinkBitWriter::with_capacity(128);
            write_identity_trees(&mut bw);
            // BLOCK_TYPES count=4 -> fill-flag 1 with FILL_BLOCK
            bw.write_bits(4, cb[SRC_BLOCK_TYPES].len);
            bw.write_bit(1);
            bw.write_bits(FILL_BLOCK as u32, 4);
            bw.write_bits(0, cb[SRC_SUB_BLOCK_TYPES].len);
            // COLORS count=4 -> [top_val, top_val, 128, 128]
            bw.write_bits(4, cb[SRC_COLORS].len);
            bw.write_bit(0);
            for &c in &[top_val, top_val, 128u8, 128u8] {
                bw.write_bits((c >> 4) as u32, 4);
                bw.write_bits((c & 15) as u32, 4);
            }
            for &src in &[
                SRC_PATTERN,
                SRC_X_OFF,
                SRC_Y_OFF,
                SRC_INTRA_DC,
                SRC_INTER_DC,
                SRC_RUN,
            ] {
                bw.write_bits(0, cb[src].len);
            }
            bw.align_32();
            bw.into_bytes()
        };

        // BIKi order: V plane first (V=200 high red), U plane second (U=90 low blue)
        let v_bytes = build_chroma_plane(200);
        let u_bytes = build_chroma_plane(90);

        let mut frame = Vec::new();
        frame.extend_from_slice(&((4 + y_bytes.len()) as u32).to_le_bytes());
        frame.extend_from_slice(&y_bytes);
        frame.extend_from_slice(&v_bytes);
        frame.extend_from_slice(&u_bytes);

        // Assemble minimal 1-frame BIKi container
        let data_start = 44 + 8; // 44B header + 2*u32 frame index
        let total_size = data_start + frame.len();
        let mut bik = Vec::with_capacity(total_size);
        bik.extend_from_slice(b"BIKi");
        bik.extend_from_slice(&((total_size - 8) as u32).to_le_bytes());
        bik.extend_from_slice(&1u32.to_le_bytes());
        bik.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        bik.extend_from_slice(&1u32.to_le_bytes());
        bik.extend_from_slice(&(w as u32).to_le_bytes());
        bik.extend_from_slice(&(h as u32).to_le_bytes());
        bik.extend_from_slice(&15u32.to_le_bytes());
        bik.extend_from_slice(&1u32.to_le_bytes());
        bik.extend_from_slice(&0u32.to_le_bytes());
        bik.extend_from_slice(&0u32.to_le_bytes());
        bik.extend_from_slice(&((data_start as u32) | 1).to_le_bytes());
        bik.extend_from_slice(&(total_size as u32).to_le_bytes());
        bik.extend_from_slice(&frame);

        let mut dec = BinkDecoder::open(bik).expect("open synthetic canonical BIKi");
        let rgba = dec.decode_frame_rgba(0).expect("decode frame 0");
        assert_eq!(rgba.len(), w * h * 4);

        // Bottom half (y in 16..32): Y=16, U=128, V=128 -> exact RGB(0, 0, 0, 255)
        for y in 16..32 {
            for x in 0..32 {
                let off = (y * w + x) * 4;
                assert_eq!(
                    &rgba[off..off + 4],
                    &[0, 0, 0, 255],
                    "studio black mismatch at ({x},{y})"
                );
            }
        }

        // Top-left 16x16 (SCALED_BLOCK + FILL_BLOCK, Y=180, V=200, U=90): red-tinted (R >> B)
        let (exp_r, exp_g, exp_b) = yuv_to_rgb_limited(180, 90, 200);
        assert!(exp_r > exp_b + 100, "expected strong red tint for V=200, U=90");
        for y in 0..16 {
            for x in 0..16 {
                let off = (y * w + x) * 4;
                assert_eq!(
                    &rgba[off..off + 4],
                    &[exp_r, exp_g, exp_b, 255],
                    "SCALED_BLOCK FILL mismatch at ({x},{y})"
                );
            }
        }

        // Top-right 16x16 (SCALED_BLOCK + RUN_BLOCK): verify 64th pixel (Y=220) at canonical BINK_PATTERNS[0][63] 2x2 cell
        let (r64, g64, b64) = yuv_to_rgb_limited(220, 90, 200);
        let p63 = BINK_PATTERNS[0][63] as usize;
        let x63 = 16 + (p63 % 8) * 2;
        let y63 = (p63 / 8) * 2;
        for y in y63..y63 + 2 {
            for x in x63..x63 + 2 {
                let off = (y * w + x) * 4;
                assert_eq!(
                    &rgba[off..off + 4],
                    &[r64, g64, b64, 255],
                    "RUN_BLOCK 64th pixel mismatch at ({x},{y})"
                );
            }
        }
    }

    #[test]
    fn bink1_inter_frame_primitives_and_fileslice_streaming() {
        // Verify read_dct_coeffs ALWAYS consumes 4-bit quant_idx when bits_hdr == 0
        {
            let mut bw = BinkBitWriter::with_capacity(8);
            let zeros = [0i32; 64];
            encode_dct_coeffs(&mut bw, &zeros, 7);
            bw.write_bits(0xA, 4); // sentinel right after quant_idx
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            let mut blk = [0i32; 64];
            let cnt = read_dct_coeffs(&mut br, &mut blk, &BINK_INTRA_QUANT, None);
            assert_eq!(cnt, 0);
            assert_eq!(
                br.read_bits(4),
                0xA,
                "quant_idx must be consumed when bits_hdr == 0"
            );
        }

        // Verify INTER_DC 10-bit signed first DC + delta roundtrip
        {
            let dcs = [-512i16, -500, -500, -490, 0, 120, 120, 120, 120];
            let mut bw = BinkBitWriter::with_capacity(32);
            let mut b = Bundle::new();
            b.len = 10;
            bw.write_bits(dcs.len() as u32, b.len);
            encode_dcs_slice(&mut bw, &dcs, 11, true);
            bw.write_bits(0x5, 4); // sentinel
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            read_dcs_chunk(&mut br, &mut b, 11, true);
            assert_eq!(b.data_i16, dcs);
            assert_eq!(br.read_bits(4), 0x5, "INTER_DC bit alignment mismatch");
        }

        // Verify read_motion_chunk constant fill (flag=1) reads signed 4-bit offset
        {
            let mut bw = BinkBitWriter::with_capacity(16);
            let mut b = Bundle::new();
            b.len = 10;
            bw.write_bits(6, b.len);
            bw.write_bit(1); // constant fill
            bw.write_bits(5, 4); // magnitude 5
            bw.write_bit(1); // negative -> -5
            bw.write_bits(0xC, 4); // sentinel
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            read_motion_chunk(&mut br, &mut b);
            assert_eq!(b.data_u8.len(), 6);
            for &v in &b.data_u8 {
                assert_eq!(v as i8, -5);
            }
            assert_eq!(br.read_bits(4), 0xC, "motion constant fill bit alignment mismatch");
        }

        // Verify canonical read_residue (7-bit masks_count, 3-bit initial mask, refinement)
        {
            let mut bw = BinkBitWriter::with_capacity(16);
            // mask_shift = 2 -> initial mask = 4
            bw.write_bits(2, 3);
            // Pass mask=4: nz_count=0; list=[(4,0),(24,0),(44,0),(0,2)]
            bw.write_bit(0); // skip (4,0)
            bw.write_bit(0); // skip (24,0)
            bw.write_bit(0); // skip (44,0)
            bw.write_bit(1); // enter (0,2) -> coeffs 0,1,2,3
            bw.write_bit(0); // coeff 0 active NOW:
            bw.write_bit(0); // +4 -> block[BINK_SCAN[0]] = +4 (masks_count: 1 -> 0)
            bw.write_bit(1); // coeff 1 defer
            bw.write_bit(1); // coeff 2 defer
            bw.write_bit(1); // coeff 3 defer
            // Pass mask=2: refine nz_coeff[0] (pos=0) with bit=0 (MUST NOT decrement masks_count!),
            // then skip all list entries, then pass mask=1: refine bit=1 -> +5 (masks_count: 0 -> -1)
            bw.write_bit(0); // no refinement at mask=2; masks_count stays 0!
            // Active list now: [3@ls-3 (c3), 3@ls-2 (c2), 3@ls-1 (c1), (4,0), (24,0), (44,0), (0,0 skipped)]
            for _ in 0..6 {
                bw.write_bit(0);
            }
            // Pass mask=1: refine nz_coeff[0] (pos=0):
            bw.write_bit(1); // refine +1 -> block[0] = +5 (masks_count: 0 -> -1 => return!)
            bw.write_bits(0x9, 4); // sentinel right after early exit
            let bytes = bw.into_bytes();
            let mut br = BinkBitReader::new(&bytes);
            let mut res = [0i16; 64];
            read_residue(&mut br, &mut res, 1);
            assert_eq!(res[0], 5);
            assert!(res[1..].iter().all(|&v| v == 0));
            assert_eq!(br.read_bits(4), 0x9, "read_residue exit alignment mismatch");

            // 4b. Verify read_dct_coeffs scales DC by qtbl[0] and AC by scan-ordered qtbl[ci]
            let mut bw_q = BinkBitWriter::with_capacity(16);
            let mut q_scan = [0i32; 64];
            q_scan[2] = -3; // scan index 2 -> raster pos 8
            encode_dct_coeffs(&mut bw_q, &q_scan, 3); // q=3 => DC scale = 2.0 (0x020000)
            let bytes_q = bw_q.into_bytes();
            let mut br_q = BinkBitReader::new(&bytes_q);
            let mut blk_q = [0i32; 64];
            blk_q[0] = 512; // 512 * 2 = 1024 -> pixel 128 after IDCT >> 8
            let cnt_q = read_dct_coeffs(&mut br_q, &mut blk_q, &BINK_INTRA_QUANT, None);
            assert_eq!(cnt_q, 1);
            assert_eq!(blk_q[0], ((512i64 * BINK_INTRA_QUANT[3][0] as i64) >> 11) as i32);
            assert_eq!(
                blk_q[BINK_SCAN[2]],
                ((-3i64 * BINK_INTRA_QUANT[3][2] as i64) >> 11) as i32
            );
        }

        // Verify VideoByteSource::FileSlice with non-zero base_offset (simulating MIX entry)
        {
            let w = 64u32;
            let h = 48u32;
            let mut frames = Vec::new();
            for f in 0..3u8 {
                let mut rgba = vec![255u8; (w * h * 4) as usize];
                for px in rgba.chunks_exact_mut(4) {
                    px[0] = 40 + f * 50;
                    px[1] = 100;
                    px[2] = 180u8.saturating_sub(f * 40);
                }
                frames.push(rgba);
            }
            let opts = VideoConvertOptions {
                rate_control: VideoRateControl::Quality { quality: 88 },
                strip_audio: true,
                ..Default::default()
            };
            let cancel = AtomicBool::new(false);
            let bik = encode_bink1(
                w,
                h,
                15.0,
                frames.len(),
                &mut |i| Ok(frames[i].clone()),
                None,
                &opts,
                &cancel,
                &mut |_, _, _| {},
            )
            .expect("encode bik");

            let prefix_pad = 317usize;
            let mut container = vec![0x5Au8; prefix_pad];
            container.extend_from_slice(&bik);
            container.extend_from_slice(&[0xA5u8; 99]);

            let tmp_path = std::env::temp_dir().join(format!(
                "ame_bink_slice_test_{}_{}.bin",
                std::process::id(),
                bik.len()
            ));
            std::fs::write(&tmp_path, &container).expect("write temp container");

            let source = VideoByteSource::FileSlice {
                path: tmp_path.clone(),
                base_offset: prefix_pad as u64,
                len: bik.len() as u64,
            };
            let mut dec = BinkDecoder::open_source(source).expect("open FileSlice BinkDecoder");
            assert_eq!(dec.info().frame_count, 3);
            for f in 0..3 {
                let got = dec.decode_frame_rgba(f).expect("decode streamed frame");
                assert!(psnr_rgba(&frames[f], &got) > 28.0);
            }
            // Verify zero persistent file handle lock on Windows: deleting immediately succeeds
            std::fs::remove_file(&tmp_path).expect("delete temp container without OS lock");
        }
    }

    #[test]
    fn bink1_parallel_yuv_and_plane_encode_bit_identical() {
        // Non-multiple-of-8 dimensions >= 32 KiPx to exercise both SIMD interior, edge padding,
        // parallel rgba_to_yuv420_padded, and parallel Y/V/U + Y-row encoding.
        let w = 258usize;
        let h = 194usize;
        let mut rgba = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 4;
                rgba[off] = ((x * 7 + y * 3) & 255) as u8;
                rgba[off + 1] = ((x * 2 + y * 5) & 255) as u8;
                rgba[off + 2] = ((x ^ y) & 255) as u8;
            }
        }

        let (y1, u1, v1) = rgba_to_yuv420_padded(&rgba, w, h, 1);
        let (y8, u8, v8) = rgba_to_yuv420_padded(&rgba, w, h, 8);
        assert_eq!(y1, y8, "parallel Y plane mismatch");
        assert_eq!(u1, u8, "parallel U plane mismatch");
        assert_eq!(v1, v8, "parallel V plane mismatch");

        let prev_y = vec![16u8; y1.len()];
        let prev_u = vec![128u8; u1.len()];
        let prev_v = vec![128u8; v1.len()];
        let params = quality_to_encode_params(85);

        let (out1, ry1, ru1, rv1) = encode_biki_video_payload(
            &y1, &u1, &v1, &prev_y, &prev_u, &prev_v, w, h, true, &params, 1,
        );
        let (out2, ry2, ru2, rv2) = encode_biki_video_payload(
            &y1, &u1, &v1, &prev_y, &prev_u, &prev_v, w, h, true, &params, 2,
        );
        let (out6, ry6, ru6, rv6) = encode_biki_video_payload(
            &y1, &u1, &v1, &prev_y, &prev_u, &prev_v, w, h, true, &params, 6,
        );

        assert_eq!(out1, out2, "2-thread plane encode must be bit-identical");
        assert_eq!(ry1, ry2);
        assert_eq!(ru1, ru2);
        assert_eq!(rv1, rv2);

        assert_eq!(out1, out6, "6-thread plane+row encode must be bit-identical");
        assert_eq!(ry1, ry6);
        assert_eq!(ru1, ru6);
        assert_eq!(rv1, rv6);
    }

    #[test]
    fn bink1_multi_gop_parallel_quality_and_target_size_roundtrip() {
        let width = 128u32;
        let height = 96u32;
        let fps = 15.0f64;
        let frame_count = 65usize; // Spans 3 independent GOPs: [0..30), [30..60), [60..65)

        let mut src_frames: Vec<Vec<u8>> = Vec::with_capacity(frame_count);
        for f in 0..frame_count {
            let mut rgba = vec![255u8; (width * height * 4) as usize];
            // Introduce an intentional mid-GOP scene cut at frame 15 and frame 45
            let scene = if f < 15 {
                0u8
            } else if f < 45 {
                1u8
            } else {
                2u8
            };
            let box_x = ((f * 5) as u32) % (width - 24);
            for y in 0..height {
                for x in 0..width {
                    let off = ((y * width + x) * 4) as usize;
                    let (mut r, mut g, mut b) = match scene {
                        0 => (
                            ((x * 2) & 255) as u8,
                            ((y * 2) & 255) as u8,
                            ((40 + f * 2) & 255) as u8,
                        ),
                        1 => (
                            ((200u32.saturating_sub(y)) & 255) as u8,
                            ((30 + x) & 255) as u8,
                            ((180u32.saturating_sub(x / 2)) & 255) as u8,
                        ),
                        _ => (
                            ((40 + y) & 255) as u8,
                            ((210u32.saturating_sub(x)) & 255) as u8,
                            ((60 + (f as u32) * 2) & 255) as u8,
                        ),
                    };
                    if x >= box_x && x < box_x + 20 && y >= 28 && y < 52 {
                        r = 235;
                        g = 55;
                        b = 45;
                    }
                    rgba[off] = r;
                    rgba[off + 1] = g;
                    rgba[off + 2] = b;
                }
            }
            src_frames.push(rgba);
        }

        // Stereo 22050 Hz sine wave matching the 65-frame clip
        let sr = 22_050u32;
        let aud_frames = ((frame_count as f64 / fps) * sr as f64).round() as usize;
        let mut pcm = Vec::with_capacity(aud_frames * 2);
        for i in 0..aud_frames {
            let t = i as f64 / sr as f64;
            pcm.push(((t * 440.0 * std::f64::consts::TAU).sin() * 17_000.0) as i16);
            pcm.push(((t * 660.0 * std::f64::consts::TAU).sin() * 15_000.0) as i16);
        }
        let src_audio = DecodedAudio {
            format: "WAV".to_string(),
            codec: "PCM".to_string(),
            sample_rate: sr,
            channels: 2,
            bits_per_sample: 16,
            samples_i16: pcm.clone(),
            container_size: (pcm.len() * 2) as u64,
            bitrate_kbps: None,
            is_compressed: false,
            chunk_count: None,
            block_align: Some(4),
        };

        // Quality mode across 3 parallel GOPs
        let opts_q = VideoConvertOptions {
            rate_control: VideoRateControl::Quality { quality: 88 },
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let mut max_prog = 0u32;
        let mut saw_writing = false;
        let bik_q = encode_bink1(
            width,
            height,
            fps,
            frame_count,
            &mut |idx| Ok(src_frames[idx].clone()),
            Some(&src_audio),
            &opts_q,
            &cancel,
            &mut |cur, total, stage| {
                assert_eq!(total, frame_count as u32);
                assert!(cur >= max_prog, "progress regressed: {cur} < {max_prog}");
                max_prog = cur;
                if stage == "writing" {
                    saw_writing = true;
                }
            },
        )
        .expect("encode 65-frame Quality BIKi");
        assert_eq!(max_prog, frame_count as u32);
        assert!(saw_writing);

        let info_q = inspect_bink(&bik_q[..64]).expect("inspect 65-frame BIKi");
        assert_eq!(info_q.width, width);
        assert_eq!(info_q.height, height);
        assert_eq!(info_q.frame_count, frame_count as u32);
        assert_eq!(info_q.audio_tracks.len(), 1);

        let mut dec_q = BinkDecoder::open(bik_q).expect("open 65-frame BIKi");
        for &probe_f in &[0usize, 14, 15, 29, 30, 44, 45, 59, 60, 64, 31, 5] {
            let decoded = dec_q.decode_frame_rgba(probe_f).expect("decode multi-GOP frame");
            assert_eq!(decoded.len(), (width * height * 4) as usize);
            let psnr = psnr_rgba(&src_frames[probe_f], &decoded);
            assert!(psnr > 27.0, "multi-GOP Quality frame {probe_f} PSNR too low: {psnr:.2} dB");
        }
        let dec_aud = dec_q
            .extract_audio_track_pcm(0)
            .expect("extract multi-GOP audio")
            .expect("audio track present");
        assert_eq!(dec_aud.samples_i16.len(), pcm.len());

        // TargetSize mode across 3 parallel GOPs
        let max_bytes = 120_000u64;
        let opts_ts = VideoConvertOptions {
            rate_control: VideoRateControl::TargetSize { max_bytes },
            strip_audio: true,
            ..Default::default()
        };
        let bik_ts = encode_bink1(
            width,
            height,
            fps,
            frame_count,
            &mut |idx| Ok(src_frames[idx].clone()),
            None,
            &opts_ts,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("encode 65-frame TargetSize BIKi");

        assert!(
            (bik_ts.len() as u64) <= max_bytes,
            "multi-GOP TargetSize exceeded: {} > {}",
            bik_ts.len(),
            max_bytes
        );
        let mut dec_ts = BinkDecoder::open(bik_ts).expect("open multi-GOP TargetSize BIKi");
        assert_eq!(dec_ts.info().width, width);
        assert_eq!(dec_ts.info().height, height);
        assert_eq!(dec_ts.info().frame_count, frame_count as u32);
        for &probe_f in &[0usize, 29, 30, 59, 60, 64] {
            let decoded = dec_ts
                .decode_frame_rgba(probe_f)
                .expect("decode multi-GOP TargetSize frame");
            assert_eq!(decoded.len(), (width * height * 4) as usize);
        }
    }

    fn psnr_rgba_rows(a: &[u8], b: &[u8], width: usize, y_start: usize, y_end: usize) -> f64 {
        let row_bytes = width * 4;
        psnr_rgba(
            &a[y_start * row_bytes..y_end * row_bytes],
            &b[y_start * row_bytes..y_end * row_bytes],
        )
    }

    #[test]
    fn bink1_high_res_800x600_and_1080p_multi_row_bundle_refill_roundtrip() {
        // Part A: 800x600 across 65 frames (7,500 luma blocks + 1,900 chroma blocks per frame,
        // non-multiple-of-8 chroma height ch=300, crossing single-GOP [0..30) and multi-GOP [30..65)).
        let w800 = 800u32;
        let h600 = 600u32;
        let frame_count_800 = 65usize;
        let build_800_rgba = |f: usize| -> Vec<u8> {
            let w = w800 as usize;
            let h = h600 as usize;
            let mut rgba = vec![255u8; w * h * 4];
            let bar_x = (f * 13) % (w - 96);
            let bar_y = (f * 9) % (h - 96);
            for y in 0..h {
                // Mix solid-color horizontal strips (FILL_BLOCK) and textured gradients (INTRA_BLOCK)
                let solid_strip = (y / 24) % 5 == 2;
                for x in 0..w {
                    let off = (y * w + x) * 4;
                    if x >= bar_x && x < bar_x + 88 && y >= bar_y && y < bar_y + 88 {
                        rgba[off] = 230;
                        rgba[off + 1] = ((70 + (x - bar_x) * 2) & 255) as u8;
                        rgba[off + 2] = ((40 + (y - bar_y) * 2) & 255) as u8;
                    } else if solid_strip {
                        rgba[off] = 48;
                        rgba[off + 1] = 132;
                        rgba[off + 2] = 196;
                    } else {
                        rgba[off] = (((x * 3 + y * 2) / 4) & 255) as u8;
                        rgba[off + 1] = (((y * 5 + 40) / 4) & 255) as u8;
                        rgba[off + 2] = (((255 + x * 2).saturating_sub(y)) & 255) as u8;
                    }
                }
            }
            rgba
        };

        let opts_800 = VideoConvertOptions {
            rate_control: VideoRateControl::Quality { quality: 75 },
            strip_audio: true,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let mut bik_800 = Vec::new();
        encode_bink1_frames_to_writer(
            w800,
            h600,
            15.0,
            frame_count_800,
            &mut |idx| {
                let rgba = build_800_rgba(idx);
                let (y, u, v) = rgba_to_yuv420_padded(&rgba, w800 as usize, h600 as usize, 4);
                Ok(BinkFrameInput::Yuv420Padded { y, u, v })
            },
            None,
            &opts_800,
            &cancel,
            &mut |_, _, _| {},
            &mut std::io::Cursor::new(&mut bik_800),
        )
        .expect("encode 65-frame 800x600 BIKi");

        let mut dec_800 = BinkDecoder::open(bik_800).expect("open 800x600 BIKi");
        for &probe_f in &[0usize, 1, 17, 29, 30, 47, 60, 64] {
            let expected = build_800_rgba(probe_f);
            let decoded = dec_800
                .decode_frame_rgba(probe_f)
                .expect("decode 800x600 frame");
            let full_psnr = psnr_rgba(&expected, &decoded);
            let top_psnr = psnr_rgba_rows(&expected, &decoded, w800 as usize, 0, 80);
            let mid_psnr = psnr_rgba_rows(&expected, &decoded, w800 as usize, 200, 360);
            let bot_psnr = psnr_rgba_rows(&expected, &decoded, w800 as usize, 440, 600);
            assert!(
                full_psnr > 30.0 && top_psnr > 30.0 && mid_psnr > 30.0 && bot_psnr > 30.0,
                "800x600 frame {probe_f} band PSNR regression: full={full_psnr:.2} top={top_psnr:.2} mid={mid_psnr:.2} bot={bot_psnr:.2}"
            );
        }

        // Part B: 1920x1080 (32,400 luma blocks/frame = 33+ bundle refills, non-16-aligned h=1080,
        // non-8-aligned ch=540) at Low Quality (30/100) across keyframe + inter-frames.
        let w1080 = 1920u32;
        let h1080 = 1080u32;
        let build_1080_rgba = |f: usize| -> Vec<u8> {
            let w = w1080 as usize;
            let h = h1080 as usize;
            let mut rgba = vec![255u8; w * h * 4];
            let mx = (f * 32) % (w - 160);
            for y in 0..h {
                for x in 0..w {
                    let off = (y * w + x) * 4;
                    if x >= mx && x < mx + 128 && y >= 720 && y < 1040 {
                        rgba[off] = 220;
                        rgba[off + 1] = 180;
                        rgba[off + 2] = 50;
                    } else {
                        rgba[off] = (((x + y) / 8) & 255) as u8;
                        rgba[off + 1] = (((y * 3) / 16 + 30) & 255) as u8;
                        rgba[off + 2] = (((x * 3) / 16 + 60) & 255) as u8;
                    }
                }
            }
            rgba
        };

        let opts_1080 = VideoConvertOptions {
            rate_control: VideoRateControl::Quality { quality: 30 },
            strip_audio: true,
            ..Default::default()
        };
        let mut bik_1080 = Vec::new();
        encode_bink1_frames_to_writer(
            w1080,
            h1080,
            15.0,
            3,
            &mut |idx| {
                let rgba = build_1080_rgba(idx);
                let (y, u, v) = rgba_to_yuv420_padded(&rgba, w1080 as usize, h1080 as usize, 4);
                Ok(BinkFrameInput::Yuv420Padded { y, u, v })
            },
            None,
            &opts_1080,
            &cancel,
            &mut |_, _, _| {},
            &mut std::io::Cursor::new(&mut bik_1080),
        )
        .expect("encode 3-frame 1920x1080 BIKi");

        let mut dec_1080 = BinkDecoder::open(bik_1080).expect("open 1920x1080 BIKi");
        for probe_f in 0..3usize {
            let expected = build_1080_rgba(probe_f);
            let decoded = dec_1080
                .decode_frame_rgba(probe_f)
                .expect("decode 1920x1080 frame");
            let full_psnr = psnr_rgba(&expected, &decoded);
            let bot_psnr = psnr_rgba_rows(&expected, &decoded, w1080 as usize, 900, 1080);
            assert!(
                full_psnr > 29.0 && bot_psnr > 29.0,
                "1920x1080 frame {probe_f} PSNR regression: full={full_psnr:.2} bot={bot_psnr:.2}"
            );
        }
    }
}
