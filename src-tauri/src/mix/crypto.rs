use blowfish::Blowfish;
use cipher::{generic_array::GenericArray, BlockDecrypt, BlockEncrypt, KeyInit};
use num_bigint::BigUint;
use sha1::{Digest, Sha1};

use crate::error::{AmeError, AmeResult};

/// Official Westwood Studios RSA public modulus N (319 bits, big-endian bytes).
const WESTWOOD_RSA_N_BE: [u8; 40] = [
    0x51, 0xBC, 0xDA, 0x08, 0x6D, 0x39, 0xFC, 0xE4,
    0x56, 0x51, 0x60, 0xD6, 0x51, 0x71, 0x3F, 0xA2,
    0xE8, 0xAA, 0x54, 0xFA, 0x66, 0x82, 0xB0, 0x4A,
    0xAB, 0xDD, 0x0E, 0x6A, 0xF8, 0xB0, 0xC1, 0xE6,
    0xD1, 0xFB, 0x4F, 0x3D, 0xAA, 0x43, 0x7F, 0x15,
];

/// Official Westwood Studios GPL RSA public exponent E = 65537.
const WESTWOOD_RSA_E: u32 = 65537;

/// Official Westwood Studios RSA private exponent D (big-endian bytes).
const WESTWOOD_RSA_D_BE: [u8; 40] = [
    0x0A, 0x56, 0x37, 0xBC, 0x99, 0x13, 0x9C, 0x47,
    0xC4, 0x22, 0xC6, 0x7C, 0x54, 0x10, 0x5E, 0x5B,
    0xDB, 0xD0, 0xAE, 0xAE, 0x4A, 0xB4, 0xD4, 0x33,
    0x43, 0x58, 0x27, 0x4E, 0x1B, 0xDF, 0x57, 0x06,
    0xA1, 0xFB, 0xF4, 0xE6, 0x82, 0x89, 0x30, 0x81,
];

const RSA_PLAIN_BLOCK_SIZE: usize = 39;
const RSA_CRYPT_BLOCK_SIZE: usize = 40;
pub const BLOWFISH_KEY_SIZE: usize = 56;
pub const RSA_KEY_SOURCE_SIZE: usize = 80;

/// Threshold where Westwood's 32-bit `length * 8` SHA-1 bit-length counter overflows (512 MiB).
const WESTWOOD_SHA1_OVERFLOW_THRESHOLD: u64 = 1u64 << 29;

/// Generate a cryptographically random 56-byte Blowfish key.
pub fn generate_random_blowfish_key() -> AmeResult<[u8; BLOWFISH_KEY_SIZE]> {
    let mut key = [0u8; BLOWFISH_KEY_SIZE];
    getrandom::getrandom(&mut key)
        .map_err(|e| AmeError::Io(format!("Failed to generate random Blowfish key: {e}")))?;
    Ok(key)
}

/// RSA-decrypt the 80-byte MIX `key_source` block into the 56-byte Blowfish key.
/// Uses 2-block Little-Endian RSA (`40B crypt -> 39B plain`, exponent `E = 65537`).
pub fn decrypt_blowfish_key(key_source: &[u8; RSA_KEY_SOURCE_SIZE]) -> [u8; BLOWFISH_KEY_SIZE] {
    let n = BigUint::from_bytes_be(&WESTWOOD_RSA_N_BE);
    let e = BigUint::from(WESTWOOD_RSA_E);
    let mut plain = [0u8; RSA_PLAIN_BLOCK_SIZE * 2];

    for block_idx in 0..2 {
        let src_start = block_idx * RSA_CRYPT_BLOCK_SIZE;
        let c = BigUint::from_bytes_le(&key_source[src_start..src_start + RSA_CRYPT_BLOCK_SIZE]);
        let m = c.modpow(&e, &n);
        let bytes = m.to_bytes_le();
        let copy_len = bytes.len().min(RSA_PLAIN_BLOCK_SIZE);
        let dst_start = block_idx * RSA_PLAIN_BLOCK_SIZE;
        plain[dst_start..dst_start + copy_len].copy_from_slice(&bytes[..copy_len]);
    }

    let mut key = [0u8; BLOWFISH_KEY_SIZE];
    key.copy_from_slice(&plain[..BLOWFISH_KEY_SIZE]);
    key
}

/// RSA-encrypt a 56-byte Blowfish key into an 80-byte MIX `key_source` block.
/// Zero-pads the key to 78B (`2 * 39B`) and encrypts each Little-Endian block with `(N, D)`.
pub fn encrypt_blowfish_key(key: &[u8; BLOWFISH_KEY_SIZE]) -> [u8; RSA_KEY_SOURCE_SIZE] {
    let n = BigUint::from_bytes_be(&WESTWOOD_RSA_N_BE);
    let d = BigUint::from_bytes_be(&WESTWOOD_RSA_D_BE);

    let mut plain = [0u8; RSA_PLAIN_BLOCK_SIZE * 2];
    plain[..BLOWFISH_KEY_SIZE].copy_from_slice(key);

    let mut out = [0u8; RSA_KEY_SOURCE_SIZE];
    for block_idx in 0..2 {
        let src_start = block_idx * RSA_PLAIN_BLOCK_SIZE;
        let m = BigUint::from_bytes_le(&plain[src_start..src_start + RSA_PLAIN_BLOCK_SIZE]);
        let c = m.modpow(&d, &n);
        let bytes = c.to_bytes_le();
        let copy_len = bytes.len().min(RSA_CRYPT_BLOCK_SIZE);
        let dst_start = block_idx * RSA_CRYPT_BLOCK_SIZE;
        out[dst_start..dst_start + copy_len].copy_from_slice(&bytes[..copy_len]);
    }

    out
}

/// Decrypt an 8-byte-aligned buffer in-place using Blowfish-ECB (Big-Endian, 56-byte key).
pub fn blowfish_decrypt_ecb_in_place(key: &[u8; BLOWFISH_KEY_SIZE], data: &mut [u8]) -> AmeResult<()> {
    if data.len() % 8 != 0 {
        return Err(AmeError::MixFormat(format!(
            "Blowfish ECB decrypt buffer length {} is not a multiple of 8",
            data.len()
        )));
    }
    let cipher = <Blowfish as KeyInit>::new_from_slice(key)
        .map_err(|e| AmeError::MixFormat(format!("Invalid Blowfish key: {e}")))?;
    for chunk in data.chunks_exact_mut(8) {
        let block = GenericArray::from_mut_slice(chunk);
        cipher.decrypt_block(block);
    }
    Ok(())
}

/// Encrypt an 8-byte-aligned buffer in-place using Blowfish-ECB (Big-Endian, 56-byte key).
pub fn blowfish_encrypt_ecb_in_place(key: &[u8; BLOWFISH_KEY_SIZE], data: &mut [u8]) -> AmeResult<()> {
    if data.len() % 8 != 0 {
        return Err(AmeError::MixFormat(format!(
            "Blowfish ECB encrypt buffer length {} is not a multiple of 8",
            data.len()
        )));
    }
    let cipher = <Blowfish as KeyInit>::new_from_slice(key)
        .map_err(|e| AmeError::MixFormat(format!("Invalid Blowfish key: {e}")))?;
    for chunk in data.chunks_exact_mut(8) {
        let block = GenericArray::from_mut_slice(chunk);
        cipher.encrypt_block(block);
    }
    Ok(())
}

/// Streaming Westwood MIX SHA-1 hasher.
///
/// Matches standard FIPS 180-1 SHA-1 (`sha1` crate) for payloads `< 512 MiB`,
/// and reproduces Westwood's exact 32-bit bit-length overflow quirk
/// (`partial[56..60] = 0`, `partial[60..64] = ((len as u32).wrapping_mul(8)).to_be_bytes()`)
/// for payloads `>= 512 MiB` (matching Westwood's 32-bit SHA-1 bit-length counter).
pub struct WestwoodSha1 {
    inner: WestwoodSha1Inner,
}

enum WestwoodSha1Inner {
    Fast(Sha1),
    Compat(CompatSha1State),
}

struct CompatSha1State {
    h: [u32; 5],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl CompatSha1State {
    fn new() -> Self {
        Self {
            h: [
                0x6745_2301,
                0xEFCD_AB89,
                0x98BA_DCFE,
                0x1032_5476,
                0xC3D2_E1F0,
            ],
            block: [0u8; 64],
            block_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);

        if self.block_len > 0 {
            let need = 64 - self.block_len;
            if data.len() < need {
                self.block[self.block_len..self.block_len + data.len()].copy_from_slice(data);
                self.block_len += data.len();
                return;
            }
            self.block[self.block_len..64].copy_from_slice(&data[..need]);
            let full = self.block;
            compress_sha1_block(&mut self.h, &full);
            self.block_len = 0;
            data = &data[need..];
        }

        while data.len() >= 64 {
            let mut full = [0u8; 64];
            full.copy_from_slice(&data[..64]);
            compress_sha1_block(&mut self.h, &full);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.block[..data.len()].copy_from_slice(data);
            self.block_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 20] {
        let len_bits_32 = (self.total_len as u32).wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;

        if self.block_len > 56 {
            self.block[self.block_len..64].fill(0);
            let full = self.block;
            compress_sha1_block(&mut self.h, &full);
            self.block.fill(0);
        } else {
            self.block[self.block_len..64].fill(0);
        }

        // Westwood SHAEngine::Result sets partial[56..60] = 0 and partial[60..64] = (len * 8) as u32 BE.
        self.block[56..60].copy_from_slice(&0u32.to_be_bytes());
        self.block[60..64].copy_from_slice(&len_bits_32.to_be_bytes());
        let full = self.block;
        compress_sha1_block(&mut self.h, &full);

        let mut out = [0u8; 20];
        for (i, &word) in self.h.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

fn compress_sha1_block(h: &mut [u32; 5], block: &[u8; 64]) {
    let mut w = [0u32; 80];
    for i in 0..16 {
        w[i] = u32::from_be_bytes([
            block[i * 4],
            block[i * 4 + 1],
            block[i * 4 + 2],
            block[i * 4 + 3],
        ]);
    }
    for i in 16..80 {
        w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
    }

    let [mut a, mut b, mut c, mut d, mut e] = *h;
    for (i, &wi) in w.iter().enumerate() {
        let (f, k) = match i {
            0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
            20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
            40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
            _ => (b ^ c ^ d, 0xCA62_C1D6u32),
        };
        let temp = a
            .rotate_left(5)
            .wrapping_add(f)
            .wrapping_add(e)
            .wrapping_add(k)
            .wrapping_add(wi);
        e = d;
        d = c;
        c = b.rotate_left(30);
        b = a;
        a = temp;
    }

    h[0] = h[0].wrapping_add(a);
    h[1] = h[1].wrapping_add(b);
    h[2] = h[2].wrapping_add(c);
    h[3] = h[3].wrapping_add(d);
    h[4] = h[4].wrapping_add(e);
}

impl WestwoodSha1 {
    /// Create a hasher without a known payload size (always uses exact Westwood 32-bit overflow semantics).
    pub fn new() -> Self {
        Self {
            inner: WestwoodSha1Inner::Compat(CompatSha1State::new()),
        }
    }

    /// Create a hasher with a known total payload size.
    /// Uses hardware-accelerated `sha1::Sha1` for `< 512 MiB` and exact Westwood overflow semantics for `>= 512 MiB`.
    pub fn with_expected_len(expected_len: u64) -> Self {
        if expected_len < WESTWOOD_SHA1_OVERFLOW_THRESHOLD {
            Self {
                inner: WestwoodSha1Inner::Fast(Sha1::new()),
            }
        } else {
            Self::new()
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        match &mut self.inner {
            WestwoodSha1Inner::Fast(hasher) => hasher.update(data),
            WestwoodSha1Inner::Compat(state) => state.update(data),
        }
    }

    pub fn finalize(self) -> [u8; 20] {
        match self.inner {
            WestwoodSha1Inner::Fast(hasher) => {
                let digest = hasher.finalize();
                let mut out = [0u8; 20];
                out.copy_from_slice(&digest);
                out
            }
            WestwoodSha1Inner::Compat(state) => state.finalize(),
        }
    }
}

impl Default for WestwoodSha1 {
    fn default() -> Self {
        Self::new()
    }
}

/// Format a 20-byte SHA-1 digest as lowercase 40-character hex.
pub fn digest_to_hex(digest: &[u8; 20]) -> String {
    let mut s = String::with_capacity(40);
    for &b in digest {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rsa_encrypt_decrypt_roundtrip() {
        let mut key = [0u8; BLOWFISH_KEY_SIZE];
        for (i, b) in key.iter_mut().enumerate() {
            *b = ((i * 7 + 13) & 0xFF) as u8;
        }
        let encrypted = encrypt_blowfish_key(&key);
        let decrypted = decrypt_blowfish_key(&encrypted);
        assert_eq!(decrypted, key);

        let random_key = generate_random_blowfish_key().expect("random key");
        let encrypted_rand = encrypt_blowfish_key(&random_key);
        let decrypted_rand = decrypt_blowfish_key(&encrypted_rand);
        assert_eq!(decrypted_rand, random_key);
    }

    #[test]
    fn blowfish_ecb_roundtrip() {
        let key = generate_random_blowfish_key().expect("random key");
        let original: Vec<u8> = (0..64u8).map(|i| i.wrapping_mul(3).wrapping_add(1)).collect();
        let mut buf = original.clone();
        blowfish_encrypt_ecb_in_place(&key, &mut buf).expect("encrypt");
        assert_ne!(buf, original);
        blowfish_decrypt_ecb_in_place(&key, &mut buf).expect("decrypt");
        assert_eq!(buf, original);
    }

    #[test]
    fn westwood_sha1_matches_standard_under_512mib() {
        // FIPS 180-1 standard test vectors
        let cases: &[(&[u8], &str)] = &[
            (b"", "da39a3ee5e6b4b0d3255bfef95601890afd80709"),
            (b"abc", "a9993e364706816aba3e25717850c26c9cd0d89d"),
            (
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
                "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
            ),
        ];
        for &(input, expected) in cases {
            let mut fast = WestwoodSha1::with_expected_len(input.len() as u64);
            fast.update(input);
            let d_fast = digest_to_hex(&fast.finalize());
            assert_eq!(d_fast, expected);

            let mut compat = WestwoodSha1::new();
            compat.update(input);
            let d_compat = digest_to_hex(&compat.finalize());
            assert_eq!(d_compat, expected);
        }

        // Chunked streaming test
        let payload: Vec<u8> = (0..5000).map(|i| (i % 251) as u8).collect();
        let mut fast = WestwoodSha1::with_expected_len(payload.len() as u64);
        let mut compat = WestwoodSha1::new();
        for chunk in payload.chunks(37) {
            fast.update(chunk);
            compat.update(chunk);
        }
        assert_eq!(fast.finalize(), compat.finalize());
    }

    #[test]
    fn westwood_sha1_overflow_behavior_at_512mib_boundary() {
        // Verify that CompatSha1State writes 0 in upper 32 bits and (total_len as u32) * 8 in lower 32 bits.
        let mut state_512m = CompatSha1State::new();
        state_512m.total_len = 1u64 << 29; // 512 MiB -> (len as u32).wrapping_mul(8) == 0
        let digest_512m = state_512m.finalize();

        let state_zero = CompatSha1State::new();
        let digest_zero = state_zero.finalize();

        // With no input blocks hashed and 32-bit bit-length wrapped to 0, both pad identically.
        assert_eq!(digest_512m, digest_zero);
    }
}
