use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::mix::crypto::RSA_KEY_SOURCE_SIZE;
use crate::mix::gmd_data::lookup_name;
use crate::mix::hash::{compute_id, compute_id_td, compute_id_ts, is_ts_family, lmd_id, LMD_ID_TD, LMD_ID_TS};
use crate::mix::lmd::{parse_lmd, LMD_HEADER_SIGNATURE};
use crate::mix::reader::{resolve_nested_chain, ParsedMix};
use crate::mix::writer::{
    atomic_swap_with_guard, make_sibling_temp_path, write_mix_streaming, EntryPayload,
    LevelWriteSpec, PlannedEntry, TempFileGuard,
};
use crate::mix::{MixGame, MixIndexEntry, NestedMixStep};

const SCAN_CHUNK_SIZE: usize = 64 * 1024;
const MAX_LMD_SCAN_SIZE: u64 = 16 * 1024 * 1024;
const MAX_ORPHAN_LMD_CANDIDATES: usize = 64;
const MAX_PASSIVE_GAP_SCAN_BODY: u64 = 32 * 1024 * 1024;
const MIN_LMD_SIZE: u64 = 52;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanLmdCandidate {
    pub offset_from_body: u64,
    pub size: u32,
    pub names_count: usize,
    pub matched_ids_count: usize,
    pub is_indexed_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictEntryRef {
    pub index: usize,
    pub id: u32,
    pub id_hex: String,
    pub name: Option<String>,
    pub offset: u64,
    pub size: u64,
    pub in_lmd: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub offset: u64,
    pub size: u64,
    pub entries: Vec<ConflictEntryRef>,
    pub recommended_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerConflict {
    pub container: ConflictEntryRef,
    pub contained: Vec<ConflictEntryRef>,
    pub recommend_drop_container: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapConflict {
    pub entry: ConflictEntryRef,
    pub overlaps_with: Vec<usize>,
    pub recommend_drop: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixDiagnostics {
    pub header_healthy: bool,
    pub header_issues: Vec<String>,
    pub lmd_status: String, // "healthy" | "recoverable" | "missing"
    pub orphan_lmds: Vec<OrphanLmdCandidate>,
    pub invalid_entries_count: usize,
    pub zero_size_entries_count: usize,
    pub duplicate_groups: Vec<DuplicateGroup>,
    pub container_conflicts: Vec<ContainerConflict>,
    pub overlap_conflicts: Vec<OverlapConflict>,
    pub total_entries: usize,
    pub healthy_entries: usize,
    pub original_size: u64,
    pub estimated_repaired_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairOptions {
    pub selected_lmd_offset: Option<u64>,
    pub drop_indices: Vec<usize>,
    pub preserve_encryption: bool,
    pub include_checksum: bool,
    pub include_lmd: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairResult {
    pub output_path: String,
    pub kept_entries: usize,
    pub removed_entries: usize,
    pub recovered_names: usize,
    pub original_size: u64,
    pub repaired_size: u64,
}

/// Internal scanned LMD block carrying both public summary metadata and parsed filenames.
#[derive(Debug, Clone)]
struct ScannedLmd {
    candidate: OrphanLmdCandidate,
    game: MixGame,
    names: Vec<String>,
    matched_by_ts: usize,
    matched_by_td: usize,
}

/// Lightweight anomaly summary returned to `reader::list_mix`.
#[derive(Debug, Clone)]
pub(crate) struct QuickAnomalyReport {
    pub has_structural_anomalies: bool,
    pub anomaly_summary: Option<String>,
    pub recovered_lmd_names_count: usize,
    pub recovered_names: HashMap<u32, String>,
}

/// Collect header-level structural issues without scanning archive body bytes.
fn inspect_header_issues(parsed: &ParsedMix) -> Vec<String> {
    let mut issues = Vec::new();

    if parsed.unknown_flag_bits != 0 {
        issues.push(format!(
            "Extended header contains non-standard flag bits (0x{:08X})",
            parsed.unknown_flag_bits
        ));
    }

    let available_body = parsed.window_size.saturating_sub(parsed.data_start);
    if parsed.data_size > available_body {
        issues.push(format!(
            "Declared data_size ({} bytes) exceeds available archive body ({} bytes)",
            parsed.data_size, available_body
        ));
    }

    let max_entry_end = parsed
        .entries
        .iter()
        .map(|e| (e.offset as u64).saturating_add(e.size as u64))
        .max()
        .unwrap_or(0);
    if max_entry_end > parsed.data_size {
        issues.push(format!(
            "Entries extend to {} bytes, exceeding declared header data_size ({} bytes)",
            max_entry_end, parsed.data_size
        ));
    }

    if parsed.has_checksum && parsed.checksum_bytes.is_none() {
        issues.push(
            "SHA-1 checksum flag is set, but the 20-byte digest trailer is missing or truncated"
                .to_string(),
        );
    }

    let is_signed_sorted = parsed
        .entries
        .windows(2)
        .all(|w| (w[0].id as i32) <= (w[1].id as i32));
    if !is_signed_sorted {
        issues.push(
            "Entry table is not sorted in signed 32-bit ascending order (breaks game binary search)"
                .to_string(),
        );
    }

    let mut seen_ids: HashSet<u32> = HashSet::with_capacity(parsed.entries.len());
    let mut duplicate_id_count: usize = 0;
    for entry in &parsed.entries {
        if !seen_ids.insert(entry.id) {
            duplicate_id_count += 1;
        }
    }
    if duplicate_id_count > 0 {
        issues.push(format!(
            "Entry table contains {duplicate_id_count} duplicate file ID(s)"
        ));
    }

    issues
}

/// Fast O(N log N) sweep-line interval analysis producing duplicate groups, container conflicts,
/// and partial overlap conflicts across all non-empty entries (`size > 0`).
struct IntervalAnalysis {
    duplicate_groups: Vec<DuplicateGroup>,
    container_conflicts: Vec<ContainerConflict>,
    overlap_conflicts: Vec<OverlapConflict>,
}

fn analyze_intervals(
    parsed: &ParsedMix,
    lmd_name_map: &HashMap<u32, String>,
) -> IntervalAnalysis {
    let make_ref = |index: usize| -> ConflictEntryRef {
        let e = &parsed.entries[index];
        let lmd_hit = lmd_name_map.get(&e.id);
        let in_lmd = lmd_hit.is_some();
        let name = lmd_hit
            .cloned()
            .or_else(|| lookup_name(parsed.game, e.id).map(|s| s.to_string()));
        ConflictEntryRef {
            index,
            id: e.id,
            id_hex: format!("{:08X}", e.id),
            name,
            offset: e.offset as u64,
            size: e.size as u64,
            in_lmd,
        }
    };

    // Group exact (offset, size) duplicates for non-empty entries in O(N log N).
    let mut by_span: BTreeMap<(u64, u64), Vec<usize>> = BTreeMap::new();
    for (idx, entry) in parsed.entries.iter().enumerate() {
        if entry.size == 0 {
            continue;
        }
        by_span
            .entry((entry.offset as u64, entry.size as u64))
            .or_default()
            .push(idx);
    }

    let mut duplicate_groups: Vec<DuplicateGroup> = Vec::new();
    let mut reps: Vec<(u64, u64, usize)> = Vec::with_capacity(by_span.len());

    for ((offset, size), indices) in by_span {
        if indices.len() > 1 {
            let refs: Vec<ConflictEntryRef> = indices.iter().map(|&i| make_ref(i)).collect();
            let recommended_index = refs
                .iter()
                .max_by_key(|r| {
                    let lmd_rank = u8::from(r.in_lmd);
                    let named_rank = u8::from(r.name.is_some());
                    // Prefer LMD-backed, then GMD-known, then earliest header index.
                    (lmd_rank, named_rank, usize::MAX - r.index)
                })
                .map(|r| r.index)
                .unwrap_or(indices[0]);
            reps.push((offset, offset.saturating_add(size), recommended_index));
            duplicate_groups.push(DuplicateGroup {
                offset,
                size,
                entries: refs,
                recommended_index,
            });
        } else {
            let idx = indices[0];
            reps.push((offset, offset.saturating_add(size), idx));
        }
    }

    // Sort unique intervals by (start ASC, end DESC) for O(N log N) sweep-line.
    reps.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));

    #[derive(Clone, Copy)]
    struct ActiveSpan {
        end: u64,
        idx: usize,
    }

    let mut active: Vec<ActiveSpan> = Vec::new();
    let mut contained_by: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    let mut overlaps_map: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();

    for (cur_start, cur_end, cur_idx) in reps {
        active.retain(|a| a.end > cur_start);

        for act in &active {
            // Guaranteed: act.start <= cur_start < act.end, and (act.start, act.end) != (cur_start, cur_end).
            if cur_end <= act.end {
                // act strictly encloses cur
                contained_by.entry(act.idx).or_default().push(cur_idx);
            } else {
                // Strictly crossing partial overlap: act.start < cur_start < act.end < cur_end
                overlaps_map.entry(act.idx).or_default().insert(cur_idx);
                overlaps_map.entry(cur_idx).or_default().insert(act.idx);
            }
        }

        active.push(ActiveSpan {
            end: cur_end,
            idx: cur_idx,
        });
    }

    // Build ContainerConflict list with smart drop recommendations.
    let mut container_conflicts: Vec<ContainerConflict> = Vec::with_capacity(contained_by.len());
    for (container_idx, child_indices) in contained_by {
        let container_ref = make_ref(container_idx);
        let contained_refs: Vec<ConflictEntryRef> =
            child_indices.iter().map(|&i| make_ref(i)).collect();
        let any_child_in_lmd = contained_refs.iter().any(|c| c.in_lmd);
        let recommend_drop_container =
            !container_ref.in_lmd || any_child_in_lmd || contained_refs.len() >= 2;
        container_conflicts.push(ContainerConflict {
            container: container_ref,
            contained: contained_refs,
            recommend_drop_container,
        });
    }

    // Build OverlapConflict list with smart drop recommendations.
    let overlap_refs: HashMap<usize, ConflictEntryRef> = overlaps_map
        .keys()
        .map(|&idx| (idx, make_ref(idx)))
        .collect();

    let mut overlap_conflicts: Vec<OverlapConflict> = Vec::with_capacity(overlaps_map.len());
    for (entry_idx, peer_set) in &overlaps_map {
        let entry_ref = overlap_refs[entry_idx].clone();
        let my_deg = peer_set.len();

        let peer_in_lmd = peer_set
            .iter()
            .any(|p| overlap_refs.get(p).map(|r| r.in_lmd).unwrap_or(false));
        let peer_named = peer_set
            .iter()
            .any(|p| overlap_refs.get(p).and_then(|r| r.name.as_ref()).is_some());
        let max_peer_deg = peer_set
            .iter()
            .map(|p| overlaps_map.get(p).map(|s| s.len()).unwrap_or(0))
            .max()
            .unwrap_or(0);

        let recommend_drop = if !entry_ref.in_lmd && peer_in_lmd {
            true
        } else if entry_ref.in_lmd && !peer_in_lmd {
            false
        } else if entry_ref.name.is_none() && peer_named {
            true
        } else if entry_ref.name.is_some() && !peer_named {
            false
        } else if my_deg > max_peer_deg {
            true
        } else if my_deg < max_peer_deg {
            false
        } else {
            // Equal priority tie-breaker: recommend dropping later header index so at least one survives.
            peer_set.iter().any(|&p| p < *entry_idx)
        };

        overlap_conflicts.push(OverlapConflict {
            entry: entry_ref,
            overlaps_with: peer_set.iter().copied().collect(),
            recommend_drop,
        });
    }

    IntervalAnalysis {
        duplicate_groups,
        container_conflicts,
        overlap_conflicts,
    }
}

/// Check if an archive body contains any unreferenced byte gap >= `MIN_LMD_SIZE` (O(N log N)).
fn has_unindexed_body_gap(parsed: &ParsedMix) -> bool {
    let available_body = parsed.window_size.saturating_sub(parsed.data_start);
    let body_usable = if parsed.has_checksum && parsed.checksum_bytes.is_some() {
        available_body.saturating_sub(20)
    } else {
        available_body
    };
    if body_usable < MIN_LMD_SIZE {
        return false;
    }

    let mut spans: Vec<(u64, u64)> = parsed
        .entries
        .iter()
        .filter(|e| e.size > 0)
        .map(|e| (e.offset as u64, (e.offset as u64).saturating_add(e.size as u64)))
        .collect();
    if spans.is_empty() {
        return body_usable >= MIN_LMD_SIZE;
    }

    spans.sort_unstable_by_key(|&(start, _)| start);
    let mut covered_end: u64 = 0;
    for (start, end) in spans {
        if start.saturating_sub(covered_end) >= MIN_LMD_SIZE {
            return true;
        }
        if end > covered_end {
            covered_end = end;
        }
    }
    body_usable.saturating_sub(covered_end) >= MIN_LMD_SIZE
}

/// Stream-scan the plaintext MIX body in 64 KB sliding windows for valid LMD signature blocks.
/// Evaluates filename hashes against both TS/RA2/YR and TD/RA1 hash families.
fn scan_orphan_lmds(file: &mut File, parsed: &ParsedMix) -> AmeResult<Vec<ScannedLmd>> {
    let body_start_abs = parsed.window_offset + parsed.data_start;
    let body_avail = parsed.window_size.saturating_sub(parsed.data_start);
    if body_avail < MIN_LMD_SIZE {
        return Ok(Vec::new());
    }

    let entry_id_set: HashSet<u32> = parsed.entries.iter().map(|e| e.id).collect();
    let indexed_lmd_id = lmd_id(parsed.game);
    let sig = LMD_HEADER_SIGNATURE;
    let sig_len = sig.len(); // 32 bytes

    let mut buf = vec![0u8; SCAN_CHUNK_SIZE + sig_len];
    let mut carry: usize = 0;
    let mut stream_pos: u64 = 0;
    let mut results: Vec<ScannedLmd> = Vec::new();
    let mut seen_offsets: HashSet<u64> = HashSet::new();

    file.seek(SeekFrom::Start(body_start_abs))?;

    while stream_pos < body_avail && results.len() < MAX_ORPHAN_LMD_CANDIDATES {
        let to_read = ((body_avail - stream_pos) as usize).min(SCAN_CHUNK_SIZE);
        file.read_exact(&mut buf[carry..carry + to_read])?;
        let window_len = carry + to_read;
        let window_body_start = stream_pos - carry as u64;
        stream_pos += to_read as u64;

        let mut search_from: usize = 0;
        while search_from + sig_len <= window_len && results.len() < MAX_ORPHAN_LMD_CANDIDATES {
            let rel = match buf[search_from..=window_len - sig_len]
                .iter()
                .position(|&b| b == sig[0])
            {
                Some(pos) => search_from + pos,
                None => break,
            };

            if &buf[rel..rel + sig_len] == sig {
                let cand_ofs = window_body_start + rel as u64;
                if seen_offsets.insert(cand_ofs) {
                    if let Some(scanned) = try_read_lmd_at(
                        file,
                        body_start_abs,
                        body_avail,
                        cand_ofs,
                        parsed,
                        &entry_id_set,
                        indexed_lmd_id,
                    )? {
                        results.push(scanned);
                    }
                    // Restore sequential scan position after inspecting candidate.
                    file.seek(SeekFrom::Start(body_start_abs + stream_pos))?;
                }
                search_from = rel + sig_len;
            } else {
                search_from = rel + 1;
            }
        }

        // Preserve trailing (sig_len - 1) bytes across chunk boundary so split signatures are never missed.
        let keep = (sig_len - 1).min(window_len);
        buf.copy_within(window_len - keep..window_len, 0);
        carry = keep;
    }

    // Sort best candidates first: highest matched IDs, then indexed default, then earliest offset.
    results.sort_by(|a, b| {
        b.candidate
            .matched_ids_count
            .cmp(&a.candidate.matched_ids_count)
            .then_with(|| b.candidate.is_indexed_default.cmp(&a.candidate.is_indexed_default))
            .then_with(|| a.candidate.offset_from_body.cmp(&b.candidate.offset_from_body))
    });

    Ok(results)
}

fn try_read_lmd_at(
    file: &mut File,
    body_start_abs: u64,
    body_avail: u64,
    cand_ofs: u64,
    parsed: &ParsedMix,
    entry_id_set: &HashSet<u32>,
    indexed_lmd_id: u32,
) -> AmeResult<Option<ScannedLmd>> {
    if cand_ofs + MIN_LMD_SIZE > body_avail {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(body_start_abs + cand_ofs))?;
    let mut hdr = [0u8; 52];
    file.read_exact(&mut hdr)?;

    if &hdr[0..32] != LMD_HEADER_SIGNATURE {
        return Ok(None);
    }
    let declared_size = u32::from_le_bytes([hdr[32], hdr[33], hdr[34], hdr[35]]) as u64;
    let entry_type = u32::from_le_bytes([hdr[36], hdr[37], hdr[38], hdr[39]]);
    let version = u32::from_le_bytes([hdr[40], hdr[41], hdr[42], hdr[43]]);

    if entry_type != 0 || version != 0 || declared_size < MIN_LMD_SIZE || declared_size > MAX_LMD_SCAN_SIZE {
        return Ok(None);
    }

    let readable_len = declared_size.min(body_avail - cand_ofs) as usize;
    let mut full_buf = vec![0u8; readable_len];
    full_buf[..52].copy_from_slice(&hdr);
    if readable_len > 52 {
        file.read_exact(&mut full_buf[52..])?;
    }

    let Some(lmd_data) = parse_lmd(&full_buf) else {
        return Ok(None);
    };

    let mut matched_ts_ids: HashSet<u32> = HashSet::new();
    let mut matched_td_ids: HashSet<u32> = HashSet::new();
    for name in &lmd_data.names {
        let ts_id = compute_id_ts(name);
        if entry_id_set.contains(&ts_id) {
            matched_ts_ids.insert(ts_id);
        }
        let td_id = compute_id_td(name);
        if entry_id_set.contains(&td_id) {
            matched_td_ids.insert(td_id);
        }
    }

    let matched_ids_count = matched_ts_ids.len().max(matched_td_ids.len());
    let is_indexed_default = parsed.has_lmd
        && parsed
            .entries
            .iter()
            .any(|e| e.id == indexed_lmd_id && e.offset as u64 == cand_ofs);

    Ok(Some(ScannedLmd {
        candidate: OrphanLmdCandidate {
            offset_from_body: cand_ofs,
            size: readable_len as u32,
            names_count: lmd_data.names.len(),
            matched_ids_count,
            is_indexed_default,
        },
        game: lmd_data.game,
        names: lmd_data.names,
        matched_by_ts: matched_ts_ids.len(),
        matched_by_td: matched_td_ids.len(),
    }))
}

/// Build an entry-ID -> filename map from existing LMD plus recovered orphan LMD blocks.
fn build_recovered_name_map(
    parsed: &ParsedMix,
    scanned_lmds: &[ScannedLmd],
    selected_offset: Option<u64>,
) -> (HashMap<u32, String>, Vec<String>, MixGame) {
    let mut map: HashMap<u32, String> = HashMap::new();
    let mut all_raw_names: Vec<String> = Vec::new();
    let mut best_game = parsed.game;
    let entry_ids: HashSet<u32> = parsed.entries.iter().map(|e| e.id).collect();

    let chosen: Vec<&ScannedLmd> = match selected_offset {
        Some(ofs) => scanned_lmds
            .iter()
            .filter(|s| s.candidate.offset_from_body == ofs)
            .collect(),
        None => scanned_lmds.iter().collect(),
    };

    // Determine best hash family & game from chosen LMDs when the header's detected game had low signal.
    if let Some(top) = chosen.first() {
        if top.matched_by_ts > top.matched_by_td {
            if is_ts_family(top.game) {
                best_game = top.game;
            } else if !is_ts_family(best_game) {
                best_game = MixGame::Ts;
            }
        } else if top.matched_by_td > top.matched_by_ts {
            if !is_ts_family(top.game) && top.game != MixGame::Unknown {
                best_game = top.game;
            } else if is_ts_family(best_game) {
                best_game = if parsed.is_extended {
                    MixGame::Ra1
                } else {
                    MixGame::Td
                };
            }
        }
    }

    // Seed with indexed LMD names first unless user explicitly selected a different orphan LMD.
    if selected_offset.is_none() {
        for (&id, name) in &parsed.lmd_names {
            map.entry(id).or_insert_with(|| name.clone());
        }
        all_raw_names.extend(parsed.lmd_raw_names.iter().cloned());
    }

    for lmd in chosen {
        for name in &lmd.names {
            let preferred_id = compute_id(best_game, name);
            if entry_ids.contains(&preferred_id) {
                map.entry(preferred_id).or_insert_with(|| name.clone());
            } else {
                // Also try the alternate hash family in case of mixed/misdetected headers.
                let alt_id = if is_ts_family(best_game) {
                    compute_id_td(name)
                } else {
                    compute_id_ts(name)
                };
                if entry_ids.contains(&alt_id) {
                    map.entry(alt_id).or_insert_with(|| name.clone());
                }
            }
            all_raw_names.push(name.clone());
        }
    }

    (map, all_raw_names, best_game)
}

/// Passive O(N log N) anomaly check called by `reader::list_mix`.
/// Avoids scanning the archive body on healthy MIXes; rescues orphan LMD names in memory
/// when the LMD index entry is missing/corrupt and anomalies or unindexed gaps exist.
pub(crate) fn quick_anomaly_check(file: &mut File, parsed: &ParsedMix) -> QuickAnomalyReport {
    let header_issues = inspect_header_issues(parsed);
    let mut recovered_names: HashMap<u32, String> = HashMap::new();
    let mut recovered_lmd_names_count: usize = 0;

    let initial_intervals = analyze_intervals(parsed, &parsed.lmd_names);
    let structural_anomalies = !header_issues.is_empty()
        || parsed.invalid_oob_count > 0
        || !initial_intervals.duplicate_groups.is_empty()
        || !initial_intervals.container_conflicts.is_empty()
        || !initial_intervals.overlap_conflicts.is_empty();

    let available_body = parsed.window_size.saturating_sub(parsed.data_start);
    let should_scan_lmd = !parsed.has_lmd
        && (structural_anomalies
            || (available_body <= MAX_PASSIVE_GAP_SCAN_BODY && has_unindexed_body_gap(parsed)));

    let mut has_orphan_lmd = false;
    if should_scan_lmd {
        if let Ok(scanned) = scan_orphan_lmds(file, parsed) {
            if !scanned.is_empty() {
                has_orphan_lmd = true;
                let (map, _, _) = build_recovered_name_map(parsed, &scanned, None);
                recovered_lmd_names_count = map.len();
                recovered_names = map;
            }
        }
    }

    let has_structural_anomalies = structural_anomalies || has_orphan_lmd;
    if !has_structural_anomalies {
        return QuickAnomalyReport {
            has_structural_anomalies: false,
            anomaly_summary: None,
            recovered_lmd_names_count: 0,
            recovered_names,
        };
    }

    let mut parts: Vec<String> = Vec::new();
    if !header_issues.is_empty() {
        parts.push(format!("{} header issue(s)", header_issues.len()));
    }
    if parsed.invalid_oob_count > 0 {
        parts.push(format!("{} invalid OOB entry(ies)", parsed.invalid_oob_count));
    }
    if !initial_intervals.duplicate_groups.is_empty() {
        parts.push(format!(
            "{} duplicate span group(s)",
            initial_intervals.duplicate_groups.len()
        ));
    }
    if !initial_intervals.container_conflicts.is_empty() {
        parts.push(format!(
            "{} container conflict(s)",
            initial_intervals.container_conflicts.len()
        ));
    }
    if !initial_intervals.overlap_conflicts.is_empty() {
        parts.push(format!(
            "{} overlapping entry(ies)",
            initial_intervals.overlap_conflicts.len()
        ));
    }
    if recovered_lmd_names_count > 0 {
        parts.push(format!(
            "{recovered_lmd_names_count} name(s) recovered from orphan LMD"
        ));
    } else if has_orphan_lmd {
        parts.push("orphan LMD detected in body".to_string());
    }

    QuickAnomalyReport {
        has_structural_anomalies: true,
        anomaly_summary: Some(parts.join(", ")),
        recovered_lmd_names_count,
        recovered_names,
    }
}

/// Compute estimated repaired file size from the recommended kept entries.
fn estimate_repaired_size(
    parsed: &ParsedMix,
    entries: &[MixIndexEntry],
    recommended_drops: &HashSet<usize>,
    lmd_name_map: &HashMap<u32, String>,
    include_lmd: bool,
) -> u64 {
    let align_16 = is_ts_family(parsed.game);
    let mut body: u64 = 0;
    let mut kept_count: usize = 0;
    let mut seen_ids: HashSet<u32> = HashSet::new();
    let target_lmd_id = lmd_id(parsed.game);

    for (idx, entry) in entries.iter().enumerate() {
        if recommended_drops.contains(&idx) {
            continue;
        }
        if entry.id == target_lmd_id && (parsed.has_lmd || include_lmd) {
            continue;
        }
        if !seen_ids.insert(entry.id) {
            continue;
        }
        if align_16 {
            body = (body + 15) & !15;
        }
        body = body.saturating_add(entry.size as u64);
        kept_count += 1;
    }

    if include_lmd {
        let mut lmd_len: u64 = MIN_LMD_SIZE;
        for &id in &seen_ids {
            if let Some(name) = lmd_name_map.get(&id) {
                lmd_len += name.len() as u64 + 1;
            } else if let Some(gmd_name) = lookup_name(parsed.game, id) {
                lmd_len += gmd_name.len() as u64 + 1;
            }
        }
        if align_16 {
            body = (body + 15) & !15;
        }
        body = body.saturating_add(lmd_len);
        kept_count += 1;
    }

    let index_len = kept_count * 12;
    let is_extended = parsed.is_extended || parsed.is_encrypted || parsed.has_checksum;
    let header_size: u64 = if !is_extended {
        6 + index_len as u64
    } else if !parsed.is_encrypted {
        10 + index_len as u64
    } else {
        4 + RSA_KEY_SOURCE_SIZE as u64 + ((6 + index_len + 7) & !7) as u64
    };
    let trailer: u64 = if parsed.has_checksum { 20 } else { 0 };

    header_size.saturating_add(body).saturating_add(trailer)
}

/// Perform full structural health diagnostics on a MIX archive (root or arbitrary-depth nested),
/// including O(N log N) sweep-line interval conflict detection and streaming 64 KB orphan LMD scan.
pub fn analyze_mix_health(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
) -> AmeResult<MixDiagnostics> {
    let mut file = File::open(root_path)?;
    let root_size = file.metadata()?.len();
    let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
    let target = chain.last().expect("chain non-empty");

    let header_issues = inspect_header_issues(target);
    let header_healthy = header_issues.is_empty();

    let scanned_lmds = scan_orphan_lmds(&mut file, target)?;
    let (lmd_name_map, _, _) = build_recovered_name_map(target, &scanned_lmds, None);

    let has_better_unindexed_lmd = scanned_lmds
        .iter()
        .any(|s| !s.candidate.is_indexed_default && s.candidate.matched_ids_count > target.lmd_names.len());

    let lmd_status = if target.has_lmd && !has_better_unindexed_lmd {
        "healthy".to_string()
    } else if !scanned_lmds.is_empty() {
        "recoverable".to_string()
    } else {
        "missing".to_string()
    };

    let intervals = analyze_intervals(target, &lmd_name_map);

    let mut recommended_drops: HashSet<usize> = HashSet::new();
    for group in &intervals.duplicate_groups {
        for e in &group.entries {
            if e.index != group.recommended_index {
                recommended_drops.insert(e.index);
            }
        }
    }
    for conflict in &intervals.container_conflicts {
        if conflict.recommend_drop_container {
            recommended_drops.insert(conflict.container.index);
        }
    }
    for conflict in &intervals.overlap_conflicts {
        if conflict.recommend_drop {
            recommended_drops.insert(conflict.entry.index);
        }
    }

    let invalid_entries_count = target.invalid_oob_count;
    let zero_size_entries_count = target.entries.iter().filter(|e| e.size == 0).count();
    let total_entries = target.entries.len() + invalid_entries_count;
    let healthy_entries = target.entries.len().saturating_sub(recommended_drops.len());
    let include_lmd_est = target.has_lmd || !scanned_lmds.is_empty();

    let estimated_repaired_size = estimate_repaired_size(
        target,
        &target.entries,
        &recommended_drops,
        &lmd_name_map,
        include_lmd_est,
    );

    let orphan_lmds: Vec<OrphanLmdCandidate> = scanned_lmds
        .into_iter()
        .map(|s| s.candidate)
        .collect();

    Ok(MixDiagnostics {
        header_healthy,
        header_issues,
        lmd_status,
        orphan_lmds,
        invalid_entries_count,
        zero_size_entries_count,
        duplicate_groups: intervals.duplicate_groups,
        container_conflicts: intervals.container_conflicts,
        overlap_conflicts: intervals.overlap_conflicts,
        total_entries,
        healthy_entries,
        original_size: target.window_size,
        estimated_repaired_size,
    })
}

fn paths_refer_to_same_file(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| -> String {
        let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let s = canon.to_string_lossy().replace('\\', "/");
        let s = s.strip_prefix("//?/").unwrap_or(&s).to_string();
        #[cfg(windows)]
        {
            s.to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            s
        }
    };
    norm(a) == norm(b)
}

/// Stream-write a clean, repaired, strictly signed-`i32`-sorted MIX archive copy to `dest_path`
/// without ever overwriting the original source archive.
pub fn repair_mix_to_copy(
    root_path: &Path,
    nested_chain: &[NestedMixStep],
    dest_path: &Path,
    opts: &RepairOptions,
) -> AmeResult<RepairResult> {
    if paths_refer_to_same_file(root_path, dest_path) {
        return Err(AmeError::InvalidPath(
            "Repaired copy destination must be a different file than the source archive".into(),
        ));
    }
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(AmeError::InvalidPath(format!(
                "Destination directory does not exist: {}",
                parent.display()
            )));
        }
    }

    let (target, scanned_lmds) = {
        let mut file = File::open(root_path)?;
        let root_size = file.metadata()?.len();
        let chain = resolve_nested_chain(&mut file, root_size, nested_chain)?;
        let target = chain.into_iter().last().expect("chain non-empty");
        let scanned = scan_orphan_lmds(&mut file, &target)?;
        (target, scanned)
    };

    let (recovered_map, extra_lmd_names, resolved_game) =
        build_recovered_name_map(&target, &scanned_lmds, opts.selected_lmd_offset);

    let drop_set: HashSet<usize> = opts.drop_indices.iter().copied().collect();
    let old_lmd_id = lmd_id(target.game);
    let new_lmd_id = lmd_id(resolved_game);

    let mut kept_by_id: HashMap<u32, PlannedEntry> = HashMap::with_capacity(target.entries.len());
    let mut recovered_names_count: usize = 0;

    for (idx, entry) in target.entries.iter().enumerate() {
        if drop_set.contains(&idx) {
            continue;
        }
        // Exclude old/broken LMD entries; a clean LMD will be generated if opts.include_lmd is true.
        if entry.id == old_lmd_id
            || entry.id == new_lmd_id
            || (entry.id == LMD_ID_TS && is_ts_family(resolved_game))
            || (entry.id == LMD_ID_TD && !is_ts_family(resolved_game))
        {
            continue;
        }

        let name_from_lmd = recovered_map.get(&entry.id).cloned();
        let name = name_from_lmd
            .clone()
            .or_else(|| lookup_name(resolved_game, entry.id).map(|s| s.to_string()));

        let candidate = PlannedEntry {
            id: entry.id,
            name,
            payload: EntryPayload::FileSlice {
                path: root_path.to_path_buf(),
                offset: target.entry_abs_offset(entry),
                size: entry.size as u64,
            },
        };

        // Deduplicate duplicate file IDs safely, preferring non-empty entries.
        match kept_by_id.get(&entry.id) {
            Some(existing) if existing.payload.size() > 0 && candidate.payload.size() == 0 => {}
            Some(_) => {
                kept_by_id.insert(entry.id, candidate);
            }
            None => {
                if name_from_lmd.is_some() {
                    recovered_names_count += 1;
                }
                kept_by_id.insert(entry.id, candidate);
            }
        }
    }

    let kept_entries = kept_by_id.len();
    let total_original = target.entries.len() + target.invalid_oob_count;
    let removed_entries = total_original.saturating_sub(kept_entries);
    let planned: Vec<PlannedEntry> = kept_by_id.into_values().collect();

    let is_extended =
        resolved_game != MixGame::Td || opts.preserve_encryption || opts.include_checksum;
    let spec = LevelWriteSpec {
        game: resolved_game,
        is_extended,
        encrypted: opts.preserve_encryption,
        checksum: opts.include_checksum,
        include_lmd: opts.include_lmd,
        align_16: is_ts_family(resolved_game),
    };

    let temp_guard = TempFileGuard::new(make_sibling_temp_path(dest_path, "ame-tmp"));
    let repaired_size = write_mix_streaming(temp_guard.path(), &spec, planned, &extra_lmd_names)?;

    if !dest_path.exists() {
        std::fs::rename(temp_guard.path(), dest_path)?;
        let _ = temp_guard.disarm();
    } else {
        let swap_res = atomic_swap_with_guard(temp_guard, dest_path, kept_entries, 0, Vec::new())?;
        if swap_res.status == "swapLocked" {
            return Err(AmeError::SwapLocked {
                message: swap_res
                    .lock_message
                    .unwrap_or_else(|| "Destination file is locked or read-only".to_string()),
                pending_temp_path: swap_res.pending_temp_path.unwrap_or_default(),
                target_path: dest_path.to_string_lossy().into_owned(),
            });
        }
    }

    Ok(RepairResult {
        output_path: dest_path.to_string_lossy().into_owned(),
        kept_entries,
        removed_entries,
        recovered_names: recovered_names_count,
        original_size: target.window_size,
        repaired_size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::mix::lmd::build_lmd;
    use crate::mix::reader::{extract_mix_entry_to_writer, list_mix, verify_mix_checksum};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ame_repair_test_{label}_{}_{seq}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("create test temp dir");
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Craft an intentionally corrupted/obfuscated TS MIX containing:
    /// - Bogus upper flag bits (`0x0040_0000`)
    /// - Intentionally wrong declared header `data_size` (`16` bytes instead of actual body size)
    /// - Unsorted index table (breaks game binary search)
    /// - 2 real custom-named entries (`alpha_custom.ini`, `beta_custom.shp`)
    /// - 1 orphan LMD sitting in the body with NO index entry pointing to it
    /// - 1 out-of-bounds invalid entry
    /// - 1 fake container entry enclosing both real entries
    /// - 1 duplicate span entry aliasing `alpha_custom.ini`
    /// - 1 partial overlapping decoy entry spanning across `alpha_custom.ini` into `beta_custom.shp`
    fn craft_obfuscated_mix(path: &Path) {
        let alpha_name = "alpha_custom.ini".to_string();
        let beta_name = "beta_custom.shp".to_string();
        let alpha_bytes = b"[Alpha]\r\nKey=Value_1234567890\r\n";
        let beta_bytes = b"BETA_SHP_PAYLOAD_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let orphan_lmd = build_lmd(MixGame::Ts, &[alpha_name.clone(), beta_name.clone()]);

        // Body layout: [alpha @ 0][beta @ 64][orphan_lmd @ 128]
        let mut body = vec![0u8; 128 + orphan_lmd.len()];
        body[0..alpha_bytes.len()].copy_from_slice(alpha_bytes);
        body[64..64 + beta_bytes.len()].copy_from_slice(beta_bytes);
        body[128..128 + orphan_lmd.len()].copy_from_slice(&orphan_lmd);

        let alpha_id = compute_id(MixGame::Ts, &alpha_name);
        let beta_id = compute_id(MixGame::Ts, &beta_name);
        let dummy_dup_id: u32 = 0x1111_2222;
        let dummy_container_id: u32 = 0x7FFF_3333;
        let dummy_overlap_id: u32 = 0x3333_4444;
        let dummy_oob_id: u32 = 0x4444_5555;

        // Deliberately unsorted entry list (0x7FFF_3333 precedes 0x1111_2222 in signed i32 order)
        let entries: &[(u32, u32, u32)] = &[
            (dummy_container_id, 0, (64 + beta_bytes.len()) as u32),
            (alpha_id, 0, alpha_bytes.len() as u32),
            (dummy_dup_id, 0, alpha_bytes.len() as u32),
            (beta_id, 64, beta_bytes.len() as u32),
            (dummy_overlap_id, 10, 70),
            (dummy_oob_id, 99_999, 500),
        ];

        let mut raw = Vec::new();
        // Bogus upper flag bit 0x0040_0000
        let bogus_flags: u32 = 0x0040_0000;
        raw.extend_from_slice(&bogus_flags.to_le_bytes());
        raw.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        // Bogus declared data_size = 16
        raw.extend_from_slice(&16u32.to_le_bytes());
        for &(id, ofs, sz) in entries {
            raw.extend_from_slice(&id.to_le_bytes());
            raw.extend_from_slice(&ofs.to_le_bytes());
            raw.extend_from_slice(&sz.to_le_bytes());
        }
        raw.extend_from_slice(&body);

        std::fs::write(path, &raw).expect("write obfuscated mix");
    }

    #[test]
    fn diagnose_and_repair_obfuscated_mix_to_clean_copy() {
        let dir = TestDir::new("obfuscated");
        let broken_path = dir.path().join("obfuscated.mix");
        let clean_path = dir.path().join("obfuscated_repaired.mix");
        craft_obfuscated_mix(&broken_path);

        // Passive list_mix must open the archive, flag anomalies, and rescue orphan LMD names.
        let (meta, entries) = list_mix(&broken_path, &[], false).expect("list obfuscated mix");
        assert!(meta.has_structural_anomalies);
        assert!(meta.anomaly_summary.is_some());
        assert_eq!(meta.recovered_lmd_names_count, 2);
        assert!(entries.iter().any(|e| e.name == "alpha_custom.ini" && e.name_known));
        assert!(entries.iter().any(|e| e.name == "beta_custom.shp" && e.name_known));

        // Full diagnostics must detect every planted anomaly and recommend exact safe drops.
        let diag = analyze_mix_health(&broken_path, &[]).expect("analyze_mix_health");
        assert!(!diag.header_healthy);
        assert!(diag.header_issues.iter().any(|s| s.contains("flag bits")));
        assert!(diag.header_issues.iter().any(|s| s.contains("data_size")));
        assert_eq!(diag.lmd_status, "recoverable");
        assert_eq!(diag.orphan_lmds.len(), 1);
        assert_eq!(diag.orphan_lmds[0].names_count, 2);
        assert_eq!(diag.orphan_lmds[0].matched_ids_count, 2);
        assert_eq!(diag.invalid_entries_count, 1);
        assert_eq!(diag.duplicate_groups.len(), 1);
        assert_eq!(diag.container_conflicts.len(), 1);
        assert!(diag.container_conflicts[0].recommend_drop_container);
        assert!(!diag.overlap_conflicts.is_empty());

        // Collect all recommended drop indices just like the Repair Dialog pre-selection
        let mut drops: BTreeSet<usize> = BTreeSet::new();
        for g in &diag.duplicate_groups {
            for e in &g.entries {
                if e.index != g.recommended_index {
                    drops.insert(e.index);
                }
            }
        }
        for c in &diag.container_conflicts {
            if c.recommend_drop_container {
                drops.insert(c.container.index);
            }
        }
        for o in &diag.overlap_conflicts {
            if o.recommend_drop {
                drops.insert(o.entry.index);
            }
        }

        // Reject overwriting source archive
        let same_err = repair_mix_to_copy(
            &broken_path,
            &[],
            &broken_path,
            &RepairOptions {
                selected_lmd_offset: Some(diag.orphan_lmds[0].offset_from_body),
                drop_indices: drops.iter().copied().collect(),
                preserve_encryption: false,
                include_checksum: true,
                include_lmd: true,
            },
        );
        assert!(same_err.is_err());

        // Repair into a clean encrypted and checksummed copy.
        let rep = repair_mix_to_copy(
            &broken_path,
            &[],
            &clean_path,
            &RepairOptions {
                selected_lmd_offset: Some(diag.orphan_lmds[0].offset_from_body),
                drop_indices: drops.iter().copied().collect(),
                preserve_encryption: true,
                include_checksum: true,
                include_lmd: true,
            },
        )
        .expect("repair_mix_to_copy");

        assert_eq!(rep.kept_entries, 2);
        assert_eq!(rep.recovered_names, 2);
        assert!(rep.removed_entries >= 4);

        // Re-analyze repaired copy: healthy header, valid SHA-1, encrypted, clean LMD, exact payloads.
        let clean_diag = analyze_mix_health(&clean_path, &[]).expect("re-analyze repaired");
        assert!(clean_diag.header_healthy, "issues: {:?}", clean_diag.header_issues);
        assert_eq!(clean_diag.lmd_status, "healthy");
        assert_eq!(clean_diag.invalid_entries_count, 0);
        assert!(clean_diag.duplicate_groups.is_empty());
        assert!(clean_diag.container_conflicts.is_empty());
        assert!(clean_diag.overlap_conflicts.is_empty());

        let (clean_meta, clean_entries) = list_mix(&clean_path, &[], true).expect("list repaired");
        assert!(!clean_meta.has_structural_anomalies);
        assert!(clean_meta.anomaly_summary.is_none());
        assert!(clean_meta.is_encrypted);
        assert_eq!(clean_meta.checksum_valid, Some(true));
        assert!(clean_meta.has_lmd);
        assert!(clean_entries.iter().any(|e| e.name == "alpha_custom.ini"));
        assert!(clean_entries.iter().any(|e| e.name == "beta_custom.shp"));

        let chk = verify_mix_checksum(&clean_path, &[]).expect("verify repaired checksum");
        assert_eq!(chk.valid, Some(true));

        let mut extracted_alpha = Vec::new();
        extract_mix_entry_to_writer(
            &clean_path,
            &[],
            compute_id(MixGame::Ts, "alpha_custom.ini"),
            &mut extracted_alpha,
        )
        .expect("extract alpha");
        assert_eq!(extracted_alpha, b"[Alpha]\r\nKey=Value_1234567890\r\n");

        let mut extracted_beta = Vec::new();
        extract_mix_entry_to_writer(
            &clean_path,
            &[],
            compute_id(MixGame::Ts, "beta_custom.shp"),
            &mut extracted_beta,
        )
        .expect("extract beta");
        assert_eq!(extracted_beta, b"BETA_SHP_PAYLOAD_ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    }

    #[test]
    fn repair_unencrypted_produces_strict_signed_i32_sorted_index() {
        let dir = TestDir::new("signed_sort");
        let broken_path = dir.path().join("unsorted.mix");
        let clean_path = dir.path().join("sorted_clean.mix");
        craft_obfuscated_mix(&broken_path);

        let diag = analyze_mix_health(&broken_path, &[]).expect("analyze");
        let mut drops: BTreeSet<usize> = BTreeSet::new();
        for g in &diag.duplicate_groups {
            for e in &g.entries {
                if e.index != g.recommended_index {
                    drops.insert(e.index);
                }
            }
        }
        for c in &diag.container_conflicts {
            if c.recommend_drop_container {
                drops.insert(c.container.index);
            }
        }
        for o in &diag.overlap_conflicts {
            if o.recommend_drop {
                drops.insert(o.entry.index);
            }
        }

        repair_mix_to_copy(
            &broken_path,
            &[],
            &clean_path,
            &RepairOptions {
                selected_lmd_offset: None,
                drop_indices: drops.into_iter().collect(),
                preserve_encryption: false,
                include_checksum: false,
                include_lmd: true,
            },
        )
        .expect("repair unencrypted");

        let raw = std::fs::read(&clean_path).expect("read clean mix");
        let flags = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        assert_eq!(flags, 0);
        let c_files = u16::from_le_bytes([raw[4], raw[5]]) as usize;
        assert_eq!(c_files, 3); // alpha_custom.ini + beta_custom.shp + local mix database.dat
        let mut signed_ids = Vec::with_capacity(c_files);
        for i in 0..c_files {
            let base = 10 + i * 12;
            signed_ids.push(i32::from_le_bytes([
                raw[base],
                raw[base + 1],
                raw[base + 2],
                raw[base + 3],
            ]));
        }
        assert!(
            signed_ids.windows(2).all(|w| w[0] < w[1]),
            "repaired MIX must be strictly sorted by signed i32: {signed_ids:?}"
        );
    }
}
