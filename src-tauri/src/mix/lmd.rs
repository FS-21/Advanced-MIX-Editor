use std::collections::HashSet;

use crate::mix::hash::LMD_NAME;
use crate::mix::MixGame;

/// Standard 32-byte binary header signature for `local mix database.dat` files.
pub const LMD_HEADER_SIGNATURE: &[u8; 32] = b"XCC by Olaf van der Spek\x1a\x04\x17\x27\x10\x19\x80\x00";
const LMD_OUTER_HEADER_SIZE: usize = 44;
const LMD_INNER_HEADER_SIZE: usize = 8;
const LMD_TOTAL_HEADER_SIZE: usize = LMD_OUTER_HEADER_SIZE + LMD_INNER_HEADER_SIZE;
const LMD_ENTRY_TYPE: u32 = 0;

/// Parsed contents of a `local mix database.dat` entry.
#[derive(Debug, Clone)]
pub struct LmdData {
    pub game: MixGame,
    #[allow(dead_code)]
    pub raw_game_id: u32,
    pub names: Vec<String>,
}

/// Strictly bounds-checked parser for `local mix database.dat`.
/// Never panics or reads out of bounds on truncated or corrupt LMD payloads.
pub fn parse_lmd(data: &[u8]) -> Option<LmdData> {
    if data.len() < LMD_TOTAL_HEADER_SIZE {
        return None;
    }
    if &data[0..32] != LMD_HEADER_SIGNATURE {
        return None;
    }

    let declared_size = u32::from_le_bytes([data[32], data[33], data[34], data[35]]) as usize;
    let entry_type = u32::from_le_bytes([data[36], data[37], data[38], data[39]]);
    let version = u32::from_le_bytes([data[40], data[41], data[42], data[43]]);

    if entry_type != LMD_ENTRY_TYPE || version != 0 || declared_size < LMD_TOTAL_HEADER_SIZE {
        return None;
    }

    let raw_game_id = u32::from_le_bytes([data[44], data[45], data[46], data[47]]);
    let c_fnames = u32::from_le_bytes([data[48], data[49], data[50], data[51]]) as usize;

    let limit = declared_size.min(data.len());
    let mut names = Vec::with_capacity(c_fnames.min(65_536));
    let mut pos = LMD_TOTAL_HEADER_SIZE;

    for _ in 0..c_fnames {
        if pos >= limit {
            break;
        }
        let rel_nul = match data[pos..limit].iter().position(|&b| b == 0) {
            Some(idx) => idx,
            None => break,
        };
        if rel_nul > 0 {
            let name = String::from_utf8_lossy(&data[pos..pos + rel_nul]).into_owned();
            names.push(name);
        }
        pos += rel_nul + 1;
    }

    Some(LmdData {
        game: MixGame::from_lmd_game_id(raw_game_id),
        raw_game_id,
        names,
    })
}

/// Build a canonical `local mix database.dat` binary blob.
/// Normalizes filenames to ASCII lowercase and deduplicates case-insensitively.
pub fn build_lmd(game: MixGame, names: &[String]) -> Vec<u8> {
    let mut seen = HashSet::with_capacity(names.len());
    let mut normalized: Vec<String> = Vec::with_capacity(names.len());

    for name in names {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower == LMD_NAME {
            continue;
        }
        // Strip embedded NUL bytes to guarantee valid C-string framing.
        let clean: String = lower.chars().filter(|&c| c != '\0').collect();
        if clean.is_empty() {
            continue;
        }
        if seen.insert(clean.clone()) {
            normalized.push(clean);
        }
    }

    let strings_bytes: usize = normalized.iter().map(|s| s.len() + 1).sum();
    let total_size = LMD_TOTAL_HEADER_SIZE + strings_bytes;
    let mut out = Vec::with_capacity(total_size);

    // 44-byte LMD outer header
    out.extend_from_slice(LMD_HEADER_SIGNATURE);
    out.extend_from_slice(&(total_size as u32).to_le_bytes());
    out.extend_from_slice(&LMD_ENTRY_TYPE.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());

    // 8-byte LMD inner header
    out.extend_from_slice(&game.to_lmd_game_id().to_le_bytes());
    out.extend_from_slice(&(normalized.len() as u32).to_le_bytes());

    for name in &normalized {
        out.extend_from_slice(name.as_bytes());
        out.push(0);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lmd_roundtrip_and_dedup() {
        let names = vec![
            "Rules.INI".to_string(),
            "rules.ini".to_string(),
            "E1.SHP".to_string(),
            "local mix database.dat".to_string(),
            "".to_string(),
        ];
        let bytes = build_lmd(MixGame::Yr, &names);
        assert_eq!(bytes.len(), 52 + "rules.ini".len() + 1 + "e1.shp".len() + 1);

        let parsed = parse_lmd(&bytes).expect("valid LMD");
        assert_eq!(parsed.game, MixGame::Yr);
        assert_eq!(parsed.raw_game_id, 6);
        assert_eq!(parsed.names, vec!["rules.ini".to_string(), "e1.shp".to_string()]);
    }

    #[test]
    fn corrupt_lmd_never_panics() {
        assert!(parse_lmd(&[]).is_none());
        assert!(parse_lmd(&[0u8; 51]).is_none());

        // Huge c_fnames and missing NUL terminators
        let mut corrupt = Vec::new();
        corrupt.extend_from_slice(LMD_HEADER_SIGNATURE);
        corrupt.extend_from_slice(&999_999u32.to_le_bytes());
        corrupt.extend_from_slice(&0u32.to_le_bytes());
        corrupt.extend_from_slice(&0u32.to_le_bytes());
        corrupt.extend_from_slice(&2u32.to_le_bytes()); // TS
        corrupt.extend_from_slice(&u32::MAX.to_le_bytes()); // bogus count
        corrupt.extend_from_slice(b"good.shp\0unterminated_tail");

        let parsed = parse_lmd(&corrupt).expect("salvaged LMD");
        assert_eq!(parsed.game, MixGame::Ts);
        assert_eq!(parsed.names, vec!["good.shp".to_string()]);
    }
}
