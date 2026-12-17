use crate::mix::MixGame;

pub const LMD_NAME: &str = "local mix database.dat";
pub const LMD_ID_TD: u32 = 0x54C2_D545;
pub const LMD_ID_TS: u32 = 0x366E_051F;

/// Returns `true` for the TS / RA2 / YR hash family (Westwood padded CRC-32),
/// and `false` for the TD / RA1 hash family (`rol1 + add`).
#[inline]
pub fn is_ts_family(game: MixGame) -> bool {
    matches!(game, MixGame::Ts | MixGame::Ra2 | MixGame::Yr)
}

/// Returns the canonical MIX entry ID of `local mix database.dat` for `game`.
#[inline]
pub fn lmd_id(game: MixGame) -> u32 {
    if is_ts_family(game) {
        LMD_ID_TS
    } else {
        LMD_ID_TD
    }
}

/// Computes the canonical MIX entry ID for `name` under `game`.
#[inline]
pub fn compute_id(game: MixGame, name: &str) -> u32 {
    if is_ts_family(game) {
        compute_id_ts(name)
    } else {
        compute_id_td(name)
    }
}

/// TD / RA1 filename hash (`rol1 + add` over ASCII-uppercased, 4-byte LE zero-padded chunks).
pub fn compute_id_td(name: &str) -> u32 {
    let bytes = name.as_bytes();
    let mut id: u32 = 0;
    let mut i = 0usize;
    while i < bytes.len() {
        let mut chunk = [0u8; 4];
        let remaining = (bytes.len() - i).min(4);
        for (dst, &src) in chunk[..remaining].iter_mut().zip(&bytes[i..i + remaining]) {
            *dst = src.to_ascii_uppercase();
        }
        id = id.rotate_left(1).wrapping_add(u32::from_le_bytes(chunk));
        i += 4;
    }
    id
}

/// TS / RA2 / YR filename hash (ASCII uppercase + Westwood `CRCEngine::Add_Padding()` + IEEE CRC-32).
pub fn compute_id_ts(name: &str) -> u32 {
    if name.is_empty() {
        return 0;
    }
    let src = name.as_bytes();
    let len = src.len();
    let r = len & 3;
    let mut buf = Vec::with_capacity(if r == 0 { len } else { (len & !3) + 4 });
    for &b in src {
        buf.push(b.to_ascii_uppercase());
    }
    if r != 0 {
        let a = len & !3;
        let first_tail = buf[a];
        buf.push(r as u8);
        for _ in 0..(3 - r) {
            buf.push(first_tail);
        }
    }
    crc32fast::hash(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_vectors_ts_and_td() {
        let vectors: &[(&str, u32, u32)] = &[
            ("", 0x0000_0000, 0x0000_0000),
            ("a", 0xEB97_8531, 0x0000_0041),
            ("ab", 0x421F_AA6E, 0x0000_4241),
            ("abc", 0x33AF_F496, 0x0043_4241),
            ("abcd", 0xDB17_20A5, 0x4443_4241),
            ("local mix database.dat", 0x366E_051F, 0x54C2_D545),
            ("conquer.mix", 0x55DE_03CC, 0xA236_1104),
            ("rules.ini", 0xF025_A96C, 0xB1C3_B238),
            ("tibsun.mix", 0x158F_D269, 0xE766_1A44),
            ("ra2.mix", 0x5A40_D295, 0x5CBC_CBF1),
        ];

        for &(name, expected_ts, expected_td) in vectors {
            assert_eq!(compute_id_ts(name), expected_ts, "TS hash mismatch for {name:?}");
            assert_eq!(compute_id_td(name), expected_td, "TD hash mismatch for {name:?}");
            assert_eq!(
                compute_id_ts(&name.to_ascii_uppercase()),
                expected_ts,
                "TS uppercase invariance failed for {name:?}"
            );
            assert_eq!(
                compute_id_td(&name.to_ascii_uppercase()),
                expected_td,
                "TD uppercase invariance failed for {name:?}"
            );
            assert_eq!(compute_id(MixGame::Ts, name), expected_ts);
            assert_eq!(compute_id(MixGame::Ra2, name), expected_ts);
            assert_eq!(compute_id(MixGame::Yr, name), expected_ts);
            assert_eq!(compute_id(MixGame::Td, name), expected_td);
            assert_eq!(compute_id(MixGame::Ra1, name), expected_td);
        }
    }

    #[test]
    fn lmd_constants_match_computed_hashes() {
        assert_eq!(lmd_id(MixGame::Td), LMD_ID_TD);
        assert_eq!(lmd_id(MixGame::Ra1), LMD_ID_TD);
        assert_eq!(lmd_id(MixGame::Ts), LMD_ID_TS);
        assert_eq!(lmd_id(MixGame::Ra2), LMD_ID_TS);
        assert_eq!(lmd_id(MixGame::Yr), LMD_ID_TS);
        assert_eq!(compute_id_td(LMD_NAME), LMD_ID_TD);
        assert_eq!(compute_id_ts(LMD_NAME), LMD_ID_TS);
    }
}
