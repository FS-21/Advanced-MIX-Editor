use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use crate::error::{AmeError, AmeResult};
use crate::mix::crypto::{
    blowfish_decrypt_ecb_in_place, decrypt_blowfish_key, digest_to_hex, WestwoodSha1,
    RSA_KEY_SOURCE_SIZE,
};
use crate::mix::gmd_data::{detect_game_from_ids, lookup_name};
use crate::mix::hash::{compute_id, is_ts_family, lmd_id, LMD_ID_TD, LMD_ID_TS, LMD_NAME};
use crate::mix::lmd::parse_lmd;
use crate::mix::sniff::{looks_like_mix_header, sniff_file_type_with_size};
use crate::mix::{ChecksumReport, ListEntry, MixGame, MixIndexEntry, MixMeta, NestedMixStep};

pub(crate) const MIX_FLAG_CHECKSUM: u32 = 0x0001_0000;
pub(crate) const MIX_FLAG_ENCRYPTED: u32 = 0x0002_0000;
const STREAM_BUF_SIZE: usize = 512 * 1024;
const MAX_LMD_SIZE: u64 = 16 * 1024 * 1024;

/// Internal parsed representation of a MIX archive (root or nested slice).
#[derive(Debug, Clone)]
pub(crate) struct ParsedMix {
    pub window_offset: u64,
    pub window_size: u64,
    pub data_start: u64,
    pub data_size: u64,
    pub is_extended: bool,
    pub is_encrypted: bool,
    pub has_checksum: bool,
    pub unknown_flag_bits: u32,
    pub checksum_bytes: Option<[u8; 20]>,
    pub game: MixGame,
    pub has_lmd: bool,
    pub lmd_names: HashMap<u32, String>,
    pub lmd_raw_names: Vec<String>,
    pub entries: Vec<MixIndexEntry>,
    pub invalid_oob_count: usize,
    pub warnings: Vec<String>,
}

impl ParsedMix {
    pub fn find_entry(&self, entry_id: u32) -> Option<&MixIndexEntry> {
        self.entries.iter().find(|e| e.id == entry_id)
    }

    pub fn entry_abs_offset(&self, entry: &MixIndexEntry) -> u64 {
        self.window_offset + self.data_start + entry.offset as u64
    }

    pub fn resolve_name(&self, entry_id: u32, extra_names: Option<&HashMap<u32, String>>) -> (String, bool) {
        if self.has_lmd && entry_id == lmd_id(self.game) {
            return (LMD_NAME.to_string(), true);
        }
        if let Some(name) = self.lmd_names.get(&entry_id) {
            return (name.clone(), true);
        }
        if let Some(extra) = extra_names {
            if let Some(name) = extra.get(&entry_id) {
                return (name.clone(), true);
            }
        }
        if let Some(name) = lookup_name(self.game, entry_id) {
            return (name.to_string(), true);
        }
        (format!("0x{entry_id:08X}"), false)
    }
}

/// Parse a MIX archive within `[window_offset .. window_offset + window_size)` of an open `File`.
/// Never loads the archive body into RAM; reads only header, index, optional 20-byte trailer, and LMD.
pub(crate) fn parse_mix_window(
    file: &mut File,
    window_offset: u64,
    window_size: u64,
) -> AmeResult<ParsedMix> {
    if window_size < 6 {
        return Err(AmeError::MixFormat(format!(
            "Archive is too small ({window_size} bytes; minimum MIX header is 6 bytes)"
        )));
    }

    file.seek(SeekFrom::Start(window_offset))?;
    let mut head4 = [0u8; 4];
    file.read_exact(&mut head4)?;

    let first_u16 = u16::from_le_bytes([head4[0], head4[1]]);
    let mut warnings: Vec<String> = Vec::new();

    let (
        is_extended,
        is_encrypted,
        has_checksum,
        unknown_flag_bits,
        c_files,
        data_size,
        data_start,
        raw_index_bytes,
    ) = if first_u16 != 0 || window_size == 6 {
        // Format A: Tiberian Dawn Plain Header (6 bytes + 12 * c_files)
        let mut rest2 = [0u8; 2];
        file.read_exact(&mut rest2)?;
        let c_files = first_u16 as usize;
        let data_size = u32::from_le_bytes([head4[2], head4[3], rest2[0], rest2[1]]) as u64;
        let index_len = c_files * 12;
        let data_start = 6u64 + index_len as u64;
        if data_start > window_size {
            return Err(AmeError::MixFormat(format!(
                "TD MIX header index ({data_start} bytes) exceeds archive size ({window_size} bytes)"
            )));
        }
        let mut index_buf = vec![0u8; index_len];
        if index_len > 0 {
            file.read_exact(&mut index_buf)?;
        }
        (false, false, false, 0u32, c_files, data_size, data_start, index_buf)
    } else {
        // Format B: Extended Header (RA1 / TS / RA2 / YR)
        if window_size < 10 {
            return Err(AmeError::MixFormat(format!(
                "Extended MIX header truncated ({window_size} bytes; need at least 10)"
            )));
        }
        let flags = u32::from_le_bytes(head4);
        let unknown_flag_bits = flags & !(MIX_FLAG_CHECKSUM | MIX_FLAG_ENCRYPTED);
        if unknown_flag_bits != 0 {
            warnings.push(format!(
                "Extended header contains non-standard flag bits: 0x{unknown_flag_bits:08X}"
            ));
        }
        let has_checksum = (flags & MIX_FLAG_CHECKSUM) != 0;
        let is_encrypted = (flags & MIX_FLAG_ENCRYPTED) != 0;

        if !is_encrypted {
            let mut fh = [0u8; 6];
            file.read_exact(&mut fh)?;
            let c_files = u16::from_le_bytes([fh[0], fh[1]]) as usize;
            let data_size = u32::from_le_bytes([fh[2], fh[3], fh[4], fh[5]]) as u64;
            let index_len = c_files * 12;
            let data_start = 10u64 + index_len as u64;
            if data_start > window_size {
                return Err(AmeError::MixFormat(format!(
                    "Extended MIX header index ({data_start} bytes) exceeds archive size ({window_size} bytes)"
                )));
            }
            let mut index_buf = vec![0u8; index_len];
            if index_len > 0 {
                file.read_exact(&mut index_buf)?;
            }
            (
                true,
                false,
                has_checksum,
                unknown_flag_bits,
                c_files,
                data_size,
                data_start,
                index_buf,
            )
        } else {
            // Encrypted Extended Header: 4B flags + 80B RSA key_source + Blowfish-ECB encrypted header+index
            if window_size < (4 + RSA_KEY_SOURCE_SIZE + 8) as u64 {
                return Err(AmeError::MixFormat(format!(
                    "Encrypted MIX header truncated ({window_size} bytes; need at least 92)"
                )));
            }
            let mut key_source = [0u8; RSA_KEY_SOURCE_SIZE];
            file.read_exact(&mut key_source)?;
            let bf_key = decrypt_blowfish_key(&key_source);

            let mut first_block = [0u8; 8];
            file.read_exact(&mut first_block)?;
            blowfish_decrypt_ecb_in_place(&bf_key, &mut first_block)?;

            let c_files = u16::from_le_bytes([first_block[0], first_block[1]]) as usize;
            let data_size = u32::from_le_bytes([
                first_block[2],
                first_block[3],
                first_block[4],
                first_block[5],
            ]) as u64;

            let index_len = c_files * 12;
            let encrypted_total = (6 + index_len + 7) & !7;
            let data_start = 4u64 + RSA_KEY_SOURCE_SIZE as u64 + encrypted_total as u64;
            if data_start > window_size {
                return Err(AmeError::MixFormat(format!(
                    "Encrypted MIX header ({data_start} bytes, {c_files} entries) exceeds archive size ({window_size} bytes)"
                )));
            }

            let mut index_buf = Vec::with_capacity(index_len);
            if index_len > 0 {
                let rest_len = encrypted_total - 8;
                let mut rest_buf = vec![0u8; rest_len];
                if rest_len > 0 {
                    file.read_exact(&mut rest_buf)?;
                    blowfish_decrypt_ecb_in_place(&bf_key, &mut rest_buf)?;
                }
                // Bytes 6..8 of the first decrypted block are the first 2 bytes of the entry table.
                let from_first = 2.min(index_len);
                index_buf.extend_from_slice(&first_block[6..6 + from_first]);
                let from_rest = index_len - from_first;
                if from_rest > 0 {
                    index_buf.extend_from_slice(&rest_buf[..from_rest]);
                }
            }

            (
                true,
                true,
                has_checksum,
                unknown_flag_bits,
                c_files,
                data_size,
                data_start,
                index_buf,
            )
        }
    };

    // Note: Trailing bytes past data_start + data_size (+ 20) are permitted by Westwood MIX loaders.
    let available_body = window_size.saturating_sub(data_start);
    if data_size > available_body {
        warnings.push(format!(
            "Archive body is truncated (header declares {data_size} bytes, only {available_body} bytes available). Salvaging readable entries."
        ));
    }

    // Parse SubBlock entries with u64 bounds checking and automatic salvage for corrupt OOB entries.
    let mut entries = Vec::with_capacity(c_files);
    let mut skipped_oob: usize = 0;
    let mut past_declared: usize = 0;
    let mut all_aligned_16 = true;

    for chunk in raw_index_bytes.chunks_exact(12) {
        let id = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let offset = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        let size = u32::from_le_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);

        let rel_end = (offset as u64).checked_add(size as u64);
        let abs_end = rel_end.and_then(|e| data_start.checked_add(e));

        match (rel_end, abs_end) {
            (Some(re), Some(ae)) if ae <= window_size => {
                if re > data_size {
                    past_declared += 1;
                }
                if (offset & 0xF) != 0 {
                    all_aligned_16 = false;
                }
                entries.push(MixIndexEntry { id, offset, size });
            }
            _ => {
                skipped_oob += 1;
            }
        }
    }

    if skipped_oob > 0 {
        warnings.push(format!(
            "Skipped {skipped_oob} out-of-bounds entry(ies) during salvage."
        ));
    }
    if past_declared > 0 {
        warnings.push(format!(
            "{past_declared} entry(ies) extend past declared header data_size but fit within file bounds."
        ));
    }

    // Read optional 20-byte SHA-1 trailer at data_start + data_size
    let checksum_bytes = if has_checksum {
        match data_start.checked_add(data_size).and_then(|end| end.checked_add(20)) {
            Some(trailer_end) if trailer_end <= window_size => {
                let mut digest = [0u8; 20];
                file.seek(SeekFrom::Start(window_offset + data_start + data_size))?;
                file.read_exact(&mut digest)?;
                Some(digest)
            }
            _ => {
                warnings.push(
                    "SHA-1 checksum flag is set, but the 20-byte digest trailer is missing or truncated."
                        .to_string(),
                );
                None
            }
        }
    } else {
        None
    };

    // Game auto-detection via independent GMD voting across TD, RA1, TS, YR
    let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
    let mut game = detect_game_from_ids(
        &ids,
        is_extended,
        is_encrypted,
        !entries.is_empty() && all_aligned_16,
    );

    // ALWAYS attempt to read `local mix database.dat` (even on encrypted MIXes — bodies are plaintext!).
    let mut has_lmd = false;
    let mut lmd_names: HashMap<u32, String> = HashMap::new();
    let mut lmd_raw_names: Vec<String> = Vec::new();

    let candidate_lmd_ids = if is_ts_family(game) {
        [LMD_ID_TS, LMD_ID_TD]
    } else {
        [LMD_ID_TD, LMD_ID_TS]
    };

    for &cand_id in &candidate_lmd_ids {
        if let Some(lmd_entry) = entries.iter().find(|e| e.id == cand_id) {
            if (lmd_entry.size as u64) <= MAX_LMD_SIZE && lmd_entry.size >= 52 {
                let abs_pos = window_offset + data_start + lmd_entry.offset as u64;
                if file.seek(SeekFrom::Start(abs_pos)).is_ok() {
                    let mut buf = vec![0u8; lmd_entry.size as usize];
                    if file.read_exact(&mut buf).is_ok() {
                        if let Some(parsed_lmd) = parse_lmd(&buf) {
                            has_lmd = true;
                            let matched_ts = cand_id == LMD_ID_TS;
                            if matched_ts {
                                if is_ts_family(parsed_lmd.game) {
                                    game = parsed_lmd.game;
                                } else if !is_ts_family(game) {
                                    game = MixGame::Ts;
                                }
                            } else if !is_ts_family(parsed_lmd.game)
                                && parsed_lmd.game != MixGame::Unknown
                            {
                                game = parsed_lmd.game;
                            } else if is_ts_family(game) {
                                game = if is_extended {
                                    MixGame::Ra1
                                } else {
                                    MixGame::Td
                                };
                            }

                            for name in &parsed_lmd.names {
                                let id = compute_id(game, name);
                                lmd_names.entry(id).or_insert_with(|| name.clone());
                            }
                            lmd_raw_names = parsed_lmd.names;
                            break;
                        }
                    }
                }
            }
        }
    }

    Ok(ParsedMix {
        window_offset,
        window_size,
        data_start,
        data_size,
        is_extended,
        is_encrypted,
        has_checksum,
        unknown_flag_bits,
        checksum_bytes,
        game,
        has_lmd,
        lmd_names,
        lmd_raw_names,
        entries,
        invalid_oob_count: skipped_oob,
        warnings,
    })
}

/// Traverse an arbitrary-depth `nested_chain` starting at the root MIX file, returning
/// the parsed `ParsedMix` at every level `[0..=nested_chain.len()]`.
pub(crate) fn resolve_nested_chain(
    file: &mut File,
    root_size: u64,
    nested_chain: &[NestedMixStep],
) -> AmeResult<Vec<ParsedMix>> {
    let mut chain = Vec::with_capacity(nested_chain.len() + 1);
    let root = parse_mix_window(file, 0, root_size)?;
    chain.push(root);

    for step in nested_chain {
        let parent = chain.last().expect("chain non-empty");
        let child_entry = parent.find_entry(step.id).ok_or_else(|| {
            AmeError::NotFound(format!(
                "Nested MIX entry '{}' (0x{:08X}) not found in parent archive",
                step.name, step.id
            ))
        })?;
        let child_offset = parent.entry_abs_offset(child_entry);
        let child_size = child_entry.size as u64;
        if child_offset + child_size > parent.window_offset + parent.window_size {
            return Err(AmeError::MixFormat(format!(
                "Nested MIX '{}' extends outside parent archive bounds",
                step.name
            )));
        }
        let child = parse_mix_window(file, child_offset, child_size)?;
        chain.push(child);
    }

    Ok(chain)
}

/// Compute the Westwood SHA-1 digest of a `ParsedMix`'s body (`[data_start .. data_start + data_size)`).
fn compute_body_checksum(file: &mut File, parsed: &ParsedMix) -> AmeResult<ChecksumReport> {
    if !parsed.has_checksum {
        return Ok(ChecksumReport {
            has_checksum: false,
            valid: None,
            expected_hex: None,
            actual_hex: None,
        });
    }

    let expected_hex = parsed.checksum_bytes.as_ref().map(digest_to_hex);
    let available = parsed.window_size.saturating_sub(parsed.data_start);
    if parsed.data_size > available {
        return Ok(ChecksumReport {
            has_checksum: true,
            valid: Some(false),
            expected_hex,
            actual_hex: None,
        });
    }

    file.seek(SeekFrom::Start(parsed.window_offset + parsed.data_start))?;
    let mut hasher = WestwoodSha1::with_expected_len(parsed.data_size);
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    let mut remaining = parsed.data_size;

    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        file.read_exact(&mut buf[..to_read])?;
        hasher.update(&buf[..to_read]);
        remaining -= to_read as u64;
    }

    let actual = hasher.finalize();
    let actual_hex = digest_to_hex(&actual);
    let valid = parsed.checksum_bytes.map(|exp| exp == actual).or(Some(false));

    Ok(ChecksumReport {
        has_checksum: true,
        valid,
        expected_hex,
        actual_hex: Some(actual_hex),
    })
}

/// Auto-register `<stem>.map` and `<stem>.pkt` for `.mmx` / `.yro` map packs.
fn map_pack_extra_names(root_path: &Path, game: MixGame) -> Option<HashMap<u32, String>> {
    let ext = root_path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("mmx") && !ext.eq_ignore_ascii_case("yro") {
        return None;
    }
    let stem = root_path.file_stem()?.to_str()?;
    let mut map = HashMap::with_capacity(2);
    for suffix in ["map", "pkt"] {
        let name = format!("{stem}.{suffix}").to_ascii_lowercase();
        let id = compute_id(game, &name);
        map.insert(id, name);
    }
    Some(map)
}

/// List all entries and metadata of a MIX archive (root or arbitrary-depth nested).
/// Streams only headers and small entry prefixes for sniffing; closes the file handle before returning.
pub fn list_mix(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    verify_checksum: bool,
) -> AmeResult<(MixMeta, Vec<ListEntry>)> {
    let mut file = File::open(root_path)?;
    let root_size = file.metadata()?.len();
    let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
    let target = chain.last().expect("chain non-empty");

    let checksum_valid = if verify_checksum && target.has_checksum {
        compute_body_checksum(&mut file, target)?.valid
    } else {
        None
    };

    let mut extra_names = if nested_chain.is_empty() {
        map_pack_extra_names(root_path, target.game).unwrap_or_default()
    } else {
        HashMap::new()
    };

    // Lightweight O(N log N) anomaly check + orphan LMD rescue when LMD index is missing/broken.
    let anomaly = crate::mix::repair::quick_anomaly_check(&mut file, target);
    for (id, name) in anomaly.recovered_names {
        extra_names.entry(id).or_insert(name);
    }
    let extra_names_opt = (!extra_names.is_empty()).then_some(&extra_names);

    // Sort entry indices by body offset for fast sequential-I/O sniffing (including encrypted MIXes!).
    let mut order: Vec<usize> = (0..target.entries.len()).collect();
    order.sort_unstable_by_key(|&i| target.entries[i].offset);

    let mut sniffed_types: Vec<&'static str> = vec!["BIN"; target.entries.len()];
    let mut is_classic_mix: Vec<bool> = vec![false; target.entries.len()];
    let mut resolved_names: Vec<(String, bool)> = Vec::with_capacity(target.entries.len());
    for entry in &target.entries {
        resolved_names.push(target.resolve_name(entry.id, extra_names_opt));
    }

    let mut head_buf = [0u8; 768];
    for idx in order {
        let entry = &target.entries[idx];
        let (ref name, _) = resolved_names[idx];
        let probe_len = if entry.size == 768 {
            768
        } else {
            (entry.size as usize).min(256)
        };
        let head_slice = if probe_len > 0 {
            let abs_pos = target.entry_abs_offset(entry);
            if file.seek(SeekFrom::Start(abs_pos)).is_ok()
                && file.read_exact(&mut head_buf[..probe_len]).is_ok()
            {
                &head_buf[..probe_len]
            } else {
                &[]
            }
        } else {
            &[]
        };

        let ftype = sniff_file_type_with_size(name, head_slice, Some(entry.size as u64));
        sniffed_types[idx] = ftype;
        // Mark as navigable nested MIX only if classic MIX (not Renegade MIX1) and header is plausibly valid
        let is_mix = ftype == "MIX" && !head_slice.starts_with(b"MIX1") && entry.size >= 6;
        is_classic_mix[idx] = is_mix;
    }

    let mut list_entries = Vec::with_capacity(target.entries.len());
    for (idx, entry) in target.entries.iter().enumerate() {
        let (name, name_known) = std::mem::take(&mut resolved_names[idx]);
        let ftype_str = sniffed_types[idx];
        let is_bag = ftype_str == "BAG" || ftype_str == "IDX";
        list_entries.push(ListEntry {
            name,
            is_dir: false,
            is_mix: is_classic_mix[idx],
            is_bag,
            size: entry.size as u64,
            file_type: ftype_str.to_string(),
            id: Some(entry.id),
            id_hex: Some(format!("{:08X}", entry.id)),
            offset: Some(entry.offset as u64),
            name_known,
            modified_ms: None,
            bag_entry_info: None,
        });
    }

    list_entries.sort_by(|a, b| {
        b.is_mix
            .cmp(&a.is_mix)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    let root_filename = root_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| root_path.to_string_lossy().into_owned());

    let display_name = nested_chain
        .last()
        .map(|step| step.name.clone())
        .unwrap_or_else(|| root_filename.clone());

    let chain_label = if nested_chain.is_empty() {
        root_filename
    } else {
        let mut parts = Vec::with_capacity(nested_chain.len() + 1);
        parts.push(root_filename);
        for step in nested_chain {
            parts.push(step.name.clone());
        }
        parts.join(" > ")
    };

    let meta = MixMeta {
        root_path: root_path.to_string_lossy().into_owned(),
        display_name,
        chain_label,
        game: target.game,
        is_extended: target.is_extended,
        is_encrypted: target.is_encrypted,
        has_checksum: target.has_checksum,
        checksum_valid,
        has_lmd: target.has_lmd,
        entry_count: target.entries.len(),
        data_size: target.data_size,
        file_size: target.window_size,
        warnings: target.warnings.clone(),
        has_structural_anomalies: anomaly.has_structural_anomalies,
        anomaly_summary: anomaly.anomaly_summary,
        recovered_lmd_names_count: anomaly.recovered_lmd_names_count,
    };

    Ok((meta, list_entries))
}

/// Stream-verify the SHA-1 checksum trailer of a MIX archive (root or nested).
pub fn verify_mix_checksum(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
) -> AmeResult<ChecksumReport> {
    let mut file = File::open(root_path)?;
    let root_size = file.metadata()?.len();
    let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
    let target = chain.last().expect("chain non-empty");
    compute_body_checksum(&mut file, target)
}

/// Stream-extract a single entry from a MIX archive (root or nested) directly into `writer`
/// using 512 KB chunks without buffering the whole entry in RAM.
pub fn extract_mix_entry_to_writer(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    entry_id: u32,
    writer: &mut dyn Write,
) -> AmeResult<u64> {
    let (abs_offset, size) = read_mix_entry_slice_info(root_path, nested_chain, entry_id)?;
    let mut file = File::open(root_path)?;
    file.seek(SeekFrom::Start(abs_offset))?;

    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    let mut remaining = size;
    let mut written: u64 = 0;

    while remaining > 0 {
        let chunk_len = (remaining as usize).min(buf.len());
        file.read_exact(&mut buf[..chunk_len])?;
        writer.write_all(&buf[..chunk_len])?;
        remaining -= chunk_len as u64;
        written += chunk_len as u64;
    }

    Ok(written)
}

/// Resolve the exact `(absolute_offset_in_root, size)` byte window of an entry inside a MIX
/// (at any nesting depth).
pub fn read_mix_entry_slice_info(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    entry_id: u32,
) -> AmeResult<(u64, u64)> {
    let mut file = File::open(root_path)?;
    let root_size = file.metadata()?.len();
    let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
    let target = chain.last().expect("chain non-empty");

    let entry = target.find_entry(entry_id).ok_or_else(|| {
        AmeError::NotFound(format!("Entry 0x{entry_id:08X} not found in MIX archive"))
    })?;

    Ok((target.entry_abs_offset(entry), entry.size as u64))
}

/// Quickly determine whether a file on disk is a C&C MIX archive (`.mix` / `.mmx` / `.yro`,
/// or a valid structural MIX header).
pub fn is_likely_mix_file(path: &Path) -> bool {
    let meta = match std::fs::metadata(path) {
        Ok(m) if m.is_file() => m,
        _ => return false,
    };
    let file_size = meta.len();
    if file_size < 6 {
        return false;
    }

    let has_mix_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            ext.eq_ignore_ascii_case("mix")
                || ext.eq_ignore_ascii_case("mmx")
                || ext.eq_ignore_ascii_case("yro")
        })
        .unwrap_or(false);

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return false,
    };

    if has_mix_ext {
        // Reject Renegade MIX1 (different archive format) so we don't misopen it as classic MIX.
        let mut magic = [0u8; 4];
        if file.read_exact(&mut magic).is_ok() && &magic == b"MIX1" {
            return false;
        }
        return parse_mix_window(&mut file, 0, file_size).is_ok();
    }

    // Without a MIX extension, require both conservative header check AND clean parse with no warnings.
    let probe_len = (file_size as usize).min(256);
    let mut head = vec![0u8; probe_len];
    if file.read_exact(&mut head).is_err() {
        return false;
    }
    if !looks_like_mix_header(&head) {
        return false;
    }
    match parse_mix_window(&mut file, 0, file_size) {
        Ok(parsed) => parsed.warnings.is_empty(),
        Err(_) => false,
    }
}
