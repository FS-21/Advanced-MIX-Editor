//! Zero-lock, read-only virtual filesystem (`MapVfs`) spanning loose directories and MIX
//! archives (including nested sub-archives up to depth 3 and hash-only MIX files lacking an
//! embedded filename database). OS `File` handles are strictly scoped to indexing and on-demand
//! reads so archive files are never held locked between calls.

use std::cmp::{Ordering, Reverse};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::mix::hash::{compute_id_td, compute_id_ts, is_ts_family};
use crate::mix::reader::{parse_mix_window, resolve_nested_chain, ParsedMix};
use crate::mix::NestedMixStep;

/// Default maximum single-file read size enforced by [`MapVfs`] (64 MiB).
pub const DEFAULT_VFS_MAX_BYTES: u64 = 64 * 1024 * 1024;

const MAX_NESTED_DEPTH: usize = 3;
const MAX_NESTED_MIX_PER_CONTAINER: usize = 128;
const MAX_MIX_FILES_PER_DIR: usize = 512;

/// Configuration describing search roots and engine/theater priority hints for [`MapVfs::build`].
#[derive(Debug, Clone)]
pub struct VfsBuildConfig<'a> {
    /// Ordered directories to scan (for example, map folder followed by game/mod directory).
    /// Loose files across all directories take precedence over archives in caller order.
    pub extra_dirs: Vec<PathBuf>,
    /// Optional container MIX archive and nested sub-archive chain enclosing the opened map.
    pub container_mix: Option<(PathBuf, Vec<NestedMixStep>)>,
    /// Engine hint (`"ts"`, `"fs"`, `"ra2"`, `"yr"`, `"auto"`, or `"unknown"`).
    pub engine: &'a str,
    /// Optional theater hint (`"temperate"`, `"snow"`, `"urban"`, `"newurban"`, `"desert"`, `"lunar"`).
    pub theater: Option<&'a str>,
}

/// Diagnostic summary of a constructed [`MapVfs`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VfsSummary {
    pub roots: Vec<String>,
    pub loaded_archives: Vec<String>,
    pub indexed_entries: usize,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EngineHint {
    YrOrAuto,
    Ra2Base,
    TsOrFs,
}

impl EngineHint {
    fn from_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ra2" => EngineHint::Ra2Base,
            "ts" | "fs" | "tibsun" | "firestorm" => EngineHint::TsOrFs,
            _ => EngineHint::YrOrAuto,
        }
    }

    fn prefers_md(self) -> bool {
        matches!(self, EngineHint::YrOrAuto)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TheaterKind {
    Temperate,
    Snow,
    Urban,
    NewUrban,
    Desert,
    Lunar,
}

impl TheaterKind {
    fn from_hint(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "temperate" | "temperat" | "tem" => Some(TheaterKind::Temperate),
            "snow" | "sno" => Some(TheaterKind::Snow),
            "urban" | "urb" => Some(TheaterKind::Urban),
            "newurban" | "urbann" | "ubn" => Some(TheaterKind::NewUrban),
            "desert" | "des" => Some(TheaterKind::Desert),
            "lunar" | "lun" => Some(TheaterKind::Lunar),
            _ => None,
        }
    }

    fn from_archive_stem(stem_lower: &str) -> Option<(Self, bool)> {
        let (base, is_md) = match stem_lower.strip_suffix("md") {
            Some(stripped) if !stripped.is_empty() => (stripped, true),
            _ => (stem_lower, false),
        };
        let kind = match base {
            "isotemp" | "isotem" | "temperat" | "tem" => TheaterKind::Temperate,
            "isosnow" | "isosno" | "snow" | "sno" => TheaterKind::Snow,
            "isourb" | "urban" | "urb" => TheaterKind::Urban,
            "isoubn" | "urbann" | "ubn" => TheaterKind::NewUrban,
            "isodes" | "desert" | "des" => TheaterKind::Desert,
            "isolun" | "lunar" | "lun" => TheaterKind::Lunar,
            _ => return None,
        };
        Some((kind, is_md))
    }
}

#[derive(Debug, Clone)]
enum VfsSourceKind {
    LooseFile(PathBuf),
    MixSlice {
        archive_idx: u32,
        abs_offset: u64,
        size: u32,
    },
}

#[derive(Debug, Clone)]
struct VfsRecord {
    rank: u32,
    origin_idx: u32,
    known_name_fnv: Option<u64>,
    source: VfsSourceKind,
}

/// Zero-lock read-only virtual filesystem across loose directories and MIX archives.
#[derive(Debug, Clone)]
pub struct MapVfs {
    roots: Vec<String>,
    loaded_archives: Vec<String>,
    warnings: Vec<String>,
    indexed_entries: usize,
    archive_paths: Vec<PathBuf>,
    origin_labels: Vec<String>,
    by_name: HashMap<String, VfsRecord>,
    by_ts_id: HashMap<u32, VfsRecord>,
    by_td_id: HashMap<u32, VfsRecord>,
}

impl MapVfs {
    /// Builds a read-only virtual filesystem index without holding any open OS file handles.
    pub fn build(config: VfsBuildConfig<'_>) -> Self {
        let engine = EngineHint::from_str(config.engine);
        let theater = config.theater.and_then(TheaterKind::from_hint);
        let mut builder = VfsBuilder::new(engine, theater);

        let mut dir_archives: Vec<(usize, String, PathBuf)> = Vec::new();
        let mut seen_dirs: HashSet<String> = HashSet::new();

        // Index loose files from all configured directories in priority order first.
        for (dir_rank, raw_dir) in config.extra_dirs.iter().enumerate() {
            if !raw_dir.is_dir() {
                continue;
            }
            let clean_dir = clean_canonical_path(raw_dir);
            let dir_key = normalize_path_key(&clean_dir.to_string_lossy());
            if !seen_dirs.insert(dir_key) {
                continue;
            }
            builder.roots.push(clean_dir.to_string_lossy().into_owned());
            builder.scan_dir_loose_and_collect_archives(dir_rank, &clean_dir, &mut dir_archives);
        }

        // Index optional container MIX archive (and ancestors if nested) ahead of sibling archives.
        if let Some((ref mix_path, ref chain)) = config.container_mix {
            builder.index_container_mix(mix_path, chain);
        }

        // Sort collected directory archives by directory rank, then strict engine/theater priority.
        dir_archives.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| compare_archive_names(&a.1, &b.1, engine, theater))
        });

        let mut per_dir_counts: HashMap<usize, usize> = HashMap::new();
        for (dir_rank, mix_name, mix_path) in dir_archives {
            let count = per_dir_counts.entry(dir_rank).or_insert(0);
            if *count >= MAX_MIX_FILES_PER_DIR {
                continue;
            }
            *count += 1;
            builder.index_root_mix(&mix_path, &mix_name);
        }

        builder.finish()
    }

    /// Returns an empty [`MapVfs`] containing no roots or indexed entries.
    #[allow(dead_code)]
    pub fn empty() -> Self {
        Self {
            roots: Vec::new(),
            loaded_archives: Vec::new(),
            warnings: Vec::new(),
            indexed_entries: 0,
            archive_paths: Vec::new(),
            origin_labels: Vec::new(),
            by_name: HashMap::new(),
            by_ts_id: HashMap::new(),
            by_td_id: HashMap::new(),
        }
    }

    /// Returns `true` if `name` resolves to any loose file or MIX entry in this VFS.
    pub fn has_file(&self, name: &str) -> bool {
        self.resolve_record(name).is_some()
    }

    /// Returns the winning origin label for `name`, if present.
    #[allow(dead_code)]
    pub fn find_origin(&self, name: &str) -> Option<String> {
        let rec = self.resolve_record(name)?;
        self.origin_labels.get(rec.origin_idx as usize).cloned()
    }

    /// Reads `name` on demand (capped at [`DEFAULT_VFS_MAX_BYTES`]).
    pub fn read_file(&self, name: &str) -> Option<Vec<u8>> {
        self.read_file_capped(name, DEFAULT_VFS_MAX_BYTES)
            .map(|(bytes, _)| bytes)
    }

    /// Reads `name` on demand alongside its origin label (capped at [`DEFAULT_VFS_MAX_BYTES`]).
    pub fn read_file_with_origin(&self, name: &str) -> Option<(Vec<u8>, String)> {
        self.read_file_capped(name, DEFAULT_VFS_MAX_BYTES)
    }

    /// Reads `name` on demand with an explicit `max_bytes` limit (`0` uses [`DEFAULT_VFS_MAX_BYTES`]).
    #[allow(dead_code)]
    pub fn read_file_capped(&self, name: &str, max_bytes: u64) -> Option<(Vec<u8>, String)> {
        let limit = if max_bytes == 0 {
            DEFAULT_VFS_MAX_BYTES
        } else {
            max_bytes
        };
        let rec = self.resolve_record(name)?;
        let origin = self
            .origin_labels
            .get(rec.origin_idx as usize)
            .cloned()
            .unwrap_or_default();

        match &rec.source {
            VfsSourceKind::LooseFile(path) => {
                let meta = std::fs::metadata(path).ok()?;
                if !meta.is_file() || meta.len() > limit {
                    return None;
                }
                let file = File::open(path).ok()?;
                let mut buf = Vec::with_capacity(meta.len() as usize);
                file.take(limit.saturating_add(1))
                    .read_to_end(&mut buf)
                    .ok()?;
                if (buf.len() as u64) > limit {
                    return None;
                }
                Some((buf, origin))
            }
            VfsSourceKind::MixSlice {
                archive_idx,
                abs_offset,
                size,
            } => {
                let sz = *size as u64;
                if sz > limit {
                    return None;
                }
                let archive_path = self.archive_paths.get(*archive_idx as usize)?;
                if sz == 0 {
                    return Some((Vec::new(), origin));
                }
                let mut file = File::open(archive_path).ok()?;
                file.seek(SeekFrom::Start(*abs_offset)).ok()?;
                let mut buf = vec![0u8; *size as usize];
                file.read_exact(&mut buf).ok()?;
                Some((buf, origin))
            }
        }
    }

    /// Returns summary metadata describing indexed roots, loaded archives, entry count, and warnings.
    pub fn summary(&self) -> VfsSummary {
        VfsSummary {
            roots: self.roots.clone(),
            loaded_archives: self.loaded_archives.clone(),
            indexed_entries: self.indexed_entries,
            warnings: self.warnings.clone(),
        }
    }

    fn resolve_record(&self, raw_name: &str) -> Option<&VfsRecord> {
        let trimmed = raw_name.trim();
        if trimmed.is_empty() {
            return None;
        }
        let lower = trimmed.to_ascii_lowercase();
        let name_fnv = fnv1a_64(lower.as_bytes());
        let ts_id = compute_id_ts(&lower);
        let td_id = compute_id_td(&lower);

        let mut best: Option<&VfsRecord> = None;

        if let Some(rec) = self.by_name.get(&lower) {
            best = Some(rec);
        }

        if let Some(rec) = self.by_ts_id.get(&ts_id) {
            if rec.known_name_fnv.map_or(true, |h| h == name_fnv)
                && best.map_or(true, |cur| rec.rank < cur.rank)
            {
                best = Some(rec);
            }
        }

        if let Some(rec) = self.by_td_id.get(&td_id) {
            if rec.known_name_fnv.map_or(true, |h| h == name_fnv)
                && best.map_or(true, |cur| rec.rank < cur.rank)
            {
                best = Some(rec);
            }
        }

        best
    }
}

struct VfsBuilder {
    engine: EngineHint,
    theater: Option<TheaterKind>,
    roots: Vec<String>,
    loaded_archives: Vec<String>,
    warnings: Vec<String>,
    indexed_entries: usize,
    archive_paths: Vec<PathBuf>,
    archive_index_map: HashMap<String, u32>,
    origin_labels: Vec<String>,
    seen_windows: HashSet<String>,
    next_rank: u32,
    by_name: HashMap<String, VfsRecord>,
    by_ts_id: HashMap<u32, VfsRecord>,
    by_td_id: HashMap<u32, VfsRecord>,
}

impl VfsBuilder {
    fn new(engine: EngineHint, theater: Option<TheaterKind>) -> Self {
        Self {
            engine,
            theater,
            roots: Vec::new(),
            loaded_archives: Vec::new(),
            warnings: Vec::new(),
            indexed_entries: 0,
            archive_paths: Vec::new(),
            archive_index_map: HashMap::new(),
            origin_labels: Vec::new(),
            seen_windows: HashSet::new(),
            next_rank: 0,
            by_name: HashMap::new(),
            by_ts_id: HashMap::new(),
            by_td_id: HashMap::new(),
        }
    }

    fn alloc_rank(&mut self) -> u32 {
        let r = self.next_rank;
        self.next_rank = self.next_rank.saturating_add(1);
        r
    }

    fn alloc_origin(&mut self, label: String) -> u32 {
        let idx = self.origin_labels.len() as u32;
        self.origin_labels.push(label);
        idx
    }

    fn intern_archive_path(&mut self, clean_path: &Path) -> u32 {
        let key = normalize_path_key(&clean_path.to_string_lossy());
        if let Some(&idx) = self.archive_index_map.get(&key) {
            return idx;
        }
        let idx = self.archive_paths.len() as u32;
        self.archive_paths.push(clean_path.to_path_buf());
        self.archive_index_map.insert(key, idx);
        idx
    }

    fn scan_dir_loose_and_collect_archives(
        &mut self,
        dir_rank: usize,
        clean_dir: &Path,
        out_archives: &mut Vec<(usize, String, PathBuf)>,
    ) {
        let rd = match std::fs::read_dir(clean_dir) {
            Ok(rd) => rd,
            Err(err) => {
                self.warnings.push(format!(
                    "Cannot read directory '{}': {err}",
                    clean_dir.display()
                ));
                return;
            }
        };

        let dir_label = clean_dir
            .file_name()
            .map(|s| format!("loose ({})", s.to_string_lossy()))
            .unwrap_or_else(|| format!("loose ({})", clean_dir.display()));

        let mut loose_files: Vec<(String, PathBuf)> = Vec::new();
        for entry in rd.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if looks_like_mix_name(name) {
                out_archives.push((dir_rank, name.to_string(), path));
            } else {
                loose_files.push((name.to_string(), path));
            }
        }

        if loose_files.is_empty() {
            return;
        }

        loose_files.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));
        let rank = self.alloc_rank();
        let origin_idx = self.alloc_origin(dir_label);

        for (name, path) in loose_files {
            let lower = name.to_ascii_lowercase();
            let fnv = fnv1a_64(lower.as_bytes());
            let clean_file = PathBuf::from(strip_windows_verbatim(&path.to_string_lossy()));
            let rec = VfsRecord {
                rank,
                origin_idx,
                known_name_fnv: Some(fnv),
                source: VfsSourceKind::LooseFile(clean_file),
            };
            if !self.by_name.contains_key(&lower) {
                self.by_name.insert(lower.clone(), rec.clone());
            }
            self.by_ts_id
                .entry(compute_id_ts(&lower))
                .or_insert_with(|| rec.clone());
            self.by_td_id.entry(compute_id_td(&lower)).or_insert(rec);
            self.indexed_entries += 1;
        }
    }

    fn index_container_mix(&mut self, mix_path: &Path, nested_chain: &[NestedMixStep]) {
        let clean_root = clean_canonical_path(mix_path);
        let root_name = clean_root
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| clean_root.to_string_lossy().into_owned());

        if nested_chain.is_empty() {
            self.index_root_mix(&clean_root, &root_name);
            return;
        }

        let Ok(meta) = std::fs::metadata(&clean_root) else {
            self.warnings.push(format!(
                "Container MIX not found: '{}'",
                clean_root.display()
            ));
            return;
        };
        if !meta.is_file() {
            return;
        }
        let file_len = meta.len();
        let archive_idx = self.intern_archive_path(&clean_root);

        let Ok(mut file) = File::open(&clean_root) else {
            self.warnings.push(format!(
                "Cannot open container MIX '{}'",
                clean_root.display()
            ));
            return;
        };

        let chain_parsed = match resolve_nested_chain(&mut file, file_len, nested_chain) {
            Ok(cp) => cp,
            Err(err) => {
                self.warnings.push(format!(
                    "Cannot parse nested container MIX '{}': {err}",
                    root_name
                ));
                return;
            }
        };

        if let Some(current_mix) = chain_parsed.last() {
            let mut full_chain = nested_chain.to_vec();
            self.index_mix_window_recursive(
                &mut file,
                file_len,
                &clean_root,
                &root_name,
                archive_idx,
                &mut full_chain,
                current_mix,
                0,
            );
        }

        // Index ancestor windows from immediate parent up to root without double-scanning.
        if chain_parsed.len() > 1 {
            for depth in (0..chain_parsed.len() - 1).rev() {
                let ancestor_chain = &nested_chain[..depth];
                self.index_single_mix_window(
                    file_len,
                    &clean_root,
                    &root_name,
                    archive_idx,
                    ancestor_chain,
                    &chain_parsed[depth],
                );
            }
        }
    }

    fn index_root_mix(&mut self, mix_path: &Path, mix_name: &str) {
        let clean_root = clean_canonical_path(mix_path);
        let Ok(meta) = std::fs::metadata(&clean_root) else {
            return;
        };
        if !meta.is_file() {
            return;
        }
        let file_len = meta.len();
        let mut file = match File::open(&clean_root) {
            Ok(f) => f,
            Err(err) => {
                self.warnings
                    .push(format!("Cannot open archive '{mix_name}': {err}"));
                return;
            }
        };
        let root_parsed = match parse_mix_window(&mut file, 0, file_len) {
            Ok(parsed) => parsed,
            Err(err) => {
                self.warnings
                    .push(format!("Skipping unreadable archive '{mix_name}': {err}"));
                return;
            }
        };

        let archive_idx = self.intern_archive_path(&clean_root);
        let mut chain = Vec::with_capacity(MAX_NESTED_DEPTH);
        self.index_mix_window_recursive(
            &mut file,
            file_len,
            &clean_root,
            mix_name,
            archive_idx,
            &mut chain,
            &root_parsed,
            0,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn index_mix_window_recursive(
        &mut self,
        file: &mut File,
        file_len: u64,
        clean_root: &Path,
        root_name: &str,
        archive_idx: u32,
        chain: &mut Vec<NestedMixStep>,
        parsed: &ParsedMix,
        depth: usize,
    ) {
        self.index_single_mix_window(file_len, clean_root, root_name, archive_idx, chain, parsed);

        if depth >= MAX_NESTED_DEPTH {
            return;
        }

        let mut nested: Vec<(String, u32, u64, u64)> = Vec::new();
        for entry in &parsed.entries {
            if entry.size < 6 {
                continue;
            }
            let (name, name_known) = parsed.resolve_name(entry.id, None);
            if name_known && looks_like_mix_name(&name) {
                nested.push((
                    name,
                    entry.id,
                    parsed.entry_abs_offset(entry),
                    entry.size as u64,
                ));
            }
        }

        let engine = self.engine;
        let theater = self.theater;
        nested.sort_by(|a, b| compare_archive_names(&a.0, &b.0, engine, theater));

        for (sub_name, sub_id, sub_off, sub_size) in
            nested.into_iter().take(MAX_NESTED_MIX_PER_CONTAINER)
        {
            if sub_off
                .checked_add(sub_size)
                .map_or(true, |end| end > file_len)
            {
                continue;
            }
            let Ok(sub_parsed) = parse_mix_window(file, sub_off, sub_size) else {
                continue;
            };
            chain.push(NestedMixStep {
                id: sub_id,
                name: sub_name,
            });
            self.index_mix_window_recursive(
                file,
                file_len,
                clean_root,
                root_name,
                archive_idx,
                chain,
                &sub_parsed,
                depth + 1,
            );
            chain.pop();
        }
    }

    fn index_single_mix_window(
        &mut self,
        file_len: u64,
        clean_root: &Path,
        root_name: &str,
        archive_idx: u32,
        chain: &[NestedMixStep],
        parsed: &ParsedMix,
    ) {
        let win_key = mix_window_dedup_key(clean_root, chain);
        if !self.seen_windows.insert(win_key) {
            return;
        }

        let label = format_archive_label(root_name, chain);
        self.loaded_archives.push(label.clone());
        let rank = self.alloc_rank();
        let origin_idx = self.alloc_origin(label);
        let ts_family = is_ts_family(parsed.game);

        for entry in &parsed.entries {
            let abs_offset = parsed.entry_abs_offset(entry);
            if abs_offset
                .checked_add(entry.size as u64)
                .map_or(true, |end| end > file_len)
            {
                continue;
            }

            let (resolved_name, name_known) = parsed.resolve_name(entry.id, None);
            let source = VfsSourceKind::MixSlice {
                archive_idx,
                abs_offset,
                size: entry.size,
            };

            if name_known {
                let lower = resolved_name.to_ascii_lowercase();
                let fnv = fnv1a_64(lower.as_bytes());
                let rec = VfsRecord {
                    rank,
                    origin_idx,
                    known_name_fnv: Some(fnv),
                    source,
                };
                if !self.by_name.contains_key(&lower) {
                    self.by_name.insert(lower.clone(), rec.clone());
                }
                if ts_family {
                    self.by_ts_id.entry(entry.id).or_insert(rec);
                } else {
                    self.by_td_id.entry(entry.id).or_insert_with(|| rec.clone());
                    self.by_ts_id.entry(compute_id_ts(&lower)).or_insert(rec);
                }
            } else {
                let rec = VfsRecord {
                    rank,
                    origin_idx,
                    known_name_fnv: None,
                    source,
                };
                if ts_family {
                    self.by_ts_id.entry(entry.id).or_insert(rec);
                } else {
                    // Encrypted or plain-header custom TS/RA2/YR mod archives with zero GMD hits
                    // can classify outside TS family; index under both tables so TS hash lookup works.
                    self.by_td_id.entry(entry.id).or_insert_with(|| rec.clone());
                    self.by_ts_id.entry(entry.id).or_insert(rec);
                }
            }
            self.indexed_entries += 1;
        }
    }

    fn finish(self) -> MapVfs {
        MapVfs {
            roots: self.roots,
            loaded_archives: self.loaded_archives,
            warnings: self.warnings,
            indexed_entries: self.indexed_entries,
            archive_paths: self.archive_paths,
            origin_labels: self.origin_labels,
            by_name: self.by_name,
            by_ts_id: self.by_ts_id,
            by_td_id: self.by_td_id,
        }
    }
}

fn strip_windows_verbatim(path_str: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if let Some(unc) = path_str.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(rest) = path_str.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    path_str.to_string()
}

fn clean_canonical_path(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(canon) => PathBuf::from(strip_windows_verbatim(&canon.to_string_lossy())),
        Err(_) => PathBuf::from(strip_windows_verbatim(&path.to_string_lossy())),
    }
}

fn normalize_path_key(path: &str) -> String {
    let cleaned = strip_windows_verbatim(path);
    let mut normalized = cleaned.replace('\\', "/");
    while normalized.len() > 1 && normalized.ends_with('/') && !normalized.ends_with(":/") {
        normalized.pop();
    }
    #[cfg(target_os = "windows")]
    {
        normalized.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        normalized
    }
}

fn mix_window_dedup_key(clean_root: &Path, chain: &[NestedMixStep]) -> String {
    let mut key = normalize_path_key(&clean_root.to_string_lossy());
    for step in chain {
        key.push('|');
        key.push_str(&format!("{:08X}", step.id));
    }
    key
}

fn format_archive_label(root_name: &str, chain: &[NestedMixStep]) -> String {
    if chain.is_empty() {
        return root_name.to_string();
    }
    let mut out = String::from(root_name);
    for step in chain {
        out.push_str(" > ");
        out.push_str(&step.name);
    }
    out
}

fn looks_like_mix_name(name: &str) -> bool {
    let Some(dot) = name.rfind('.') else {
        return false;
    };
    let ext = &name[dot + 1..];
    ext.eq_ignore_ascii_case("mix")
        || ext.eq_ignore_ascii_case("mmx")
        || ext.eq_ignore_ascii_case("yro")
}

#[inline]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn parse_trailing_number(rest: &str) -> (u8, Reverse<u32>) {
    if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = rest.parse::<u32>() {
            return (0, Reverse(n));
        }
    }
    (1, Reverse(0))
}

fn md_sub_rank(is_md: bool, engine: EngineHint) -> u8 {
    if engine.prefers_md() {
        if is_md {
            0
        } else {
            1
        }
    } else if is_md {
        1
    } else {
        0
    }
}

fn core_archive_rank(stem_lower: &str, engine: EngineHint) -> Option<u16> {
    const CORE_YR: &[&str] = &[
        "ra2md",
        "ra2",
        "tibsun",
        "localmd",
        "local",
        "cachemd",
        "cache",
        "conqmd",
        "conquer",
        "genermd",
        "generic",
        "isogenmd",
        "isogen",
        "langmd",
        "language",
        "sidec01md",
        "sidec02md",
        "sidec03md",
        "sidec01",
        "sidec02",
        "sidec03",
        "multimd",
        "multi",
        "main",
        "general",
    ];
    const CORE_RA2: &[&str] = &[
        "ra2",
        "ra2md",
        "local",
        "localmd",
        "cache",
        "cachemd",
        "conquer",
        "conqmd",
        "generic",
        "genermd",
        "isogen",
        "isogenmd",
        "language",
        "langmd",
        "sidec01",
        "sidec02",
        "sidec03",
        "sidec01md",
        "sidec02md",
        "sidec03md",
        "multi",
        "multimd",
        "tibsun",
        "main",
        "general",
    ];
    const CORE_TS: &[&str] = &[
        "tibsun",
        "local",
        "cache",
        "conquer",
        "generic",
        "isogen",
        "language",
        "sidec01",
        "sidec02",
        "sidec03",
        "multi",
        "main",
        "general",
        "ra2",
        "ra2md",
        "localmd",
        "cachemd",
        "conqmd",
        "genermd",
        "isogenmd",
        "langmd",
        "sidec01md",
        "sidec02md",
        "sidec03md",
        "multimd",
    ];

    let list = match engine {
        EngineHint::YrOrAuto => CORE_YR,
        EngineHint::Ra2Base => CORE_RA2,
        EngineHint::TsOrFs => CORE_TS,
    };
    list.iter()
        .position(|&entry| entry == stem_lower)
        .map(|pos| pos as u16)
}

type ArchiveSortKey = (u8, u8, u8, Reverse<u32>, u16, String);

fn archive_sort_key(
    name: &str,
    engine: EngineHint,
    theater: Option<TheaterKind>,
) -> ArchiveSortKey {
    let lower = name.to_ascii_lowercase();
    let stem = lower.rfind('.').map(|d| &lower[..d]).unwrap_or(&lower);

    // Expansion overlays: expandmd99..01 and expand99..01 (descending numeric priority).
    if let Some(rest) = stem.strip_prefix("expandmd") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (0, md_sub_rank(true, engine), is_non_num, rev_num, 0, lower);
    }
    if let Some(rest) = stem.strip_prefix("expand") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (0, md_sub_rank(false, engine), is_non_num, rev_num, 0, lower);
    }

    // Extra cache and localization patch overlays: ecache* / elocal* (descending numeric priority).
    if let Some(rest) = stem.strip_prefix("ecachemd") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (
            1,
            md_sub_rank(true, engine) * 2,
            is_non_num,
            rev_num,
            0,
            lower,
        );
    }
    if let Some(rest) = stem.strip_prefix("ecache") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (
            1,
            md_sub_rank(false, engine) * 2,
            is_non_num,
            rev_num,
            0,
            lower,
        );
    }
    if let Some(rest) = stem.strip_prefix("elocalmd") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (
            1,
            md_sub_rank(true, engine) * 2 + 1,
            is_non_num,
            rev_num,
            0,
            lower,
        );
    }
    if let Some(rest) = stem.strip_prefix("elocal") {
        let (is_non_num, rev_num) = parse_trailing_number(rest);
        return (
            1,
            md_sub_rank(false, engine) * 2 + 1,
            is_non_num,
            rev_num,
            0,
            lower,
        );
    }

    // Theater archives: active theater ahead of core archives, unrelated theaters after core.
    if let Some((th_kind, is_md)) = TheaterKind::from_archive_stem(stem) {
        let tier = match theater {
            Some(active) if active == th_kind => 2,
            _ => 4,
        };
        let is_iso_rank = if stem.starts_with("iso") { 0 } else { 1 };
        return (
            tier,
            md_sub_rank(is_md, engine),
            is_iso_rank,
            Reverse(0),
            0,
            lower,
        );
    }

    // Core engine archives in canonical order (between active and unrelated theaters).
    if let Some(rank) = core_archive_rank(stem, engine) {
        return (3, 0, 0, Reverse(0), rank, lower);
    }

    // Remaining sibling .mix / .mmx / .yro archives.
    (5, 0, 0, Reverse(0), 0, lower)
}

fn compare_archive_names(
    a: &str,
    b: &str,
    engine: EngineHint,
    theater: Option<TheaterKind>,
) -> Ordering {
    archive_sort_key(a, engine, theater).cmp(&archive_sort_key(b, engine, theater))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::lmd::build_lmd;
    use crate::mix::MixGame;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static VFS_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let seq = VFS_TEST_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ame_vfs_test_{}_{}_{}",
                std::process::id(),
                tag,
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_bytes(path: &Path, bytes: &[u8]) {
        let mut f = File::create(path).expect("create file");
        f.write_all(bytes).expect("write file");
    }

    fn build_ts_mix_bytes(entries: &[(&str, &[u8])], include_lmd: bool) -> Vec<u8> {
        let mut items: Vec<(u32, Vec<u8>)> = entries
            .iter()
            .map(|(name, data)| (compute_id_ts(name), data.to_vec()))
            .collect();

        if include_lmd {
            let names: Vec<String> = entries.iter().map(|(n, _)| (*n).to_string()).collect();
            items.push((crate::mix::hash::LMD_ID_TS, build_lmd(MixGame::Yr, &names)));
        }

        items.sort_by_key(|(id, _)| *id as i32);

        let mut body = Vec::new();
        let mut index = Vec::with_capacity(items.len() * 12);
        for (id, data) in &items {
            index.extend_from_slice(&id.to_le_bytes());
            index.extend_from_slice(&(body.len() as u32).to_le_bytes());
            index.extend_from_slice(&(data.len() as u32).to_le_bytes());
            body.extend_from_slice(data);
        }

        let mut out = Vec::with_capacity(10 + index.len() + body.len());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(items.len() as u16).to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&index);
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn loose_overrides_mix_and_map_dir_overrides_game_dir() {
        let map_dir = TempDirGuard::new("loose_map");
        let game_dir = TempDirGuard::new("loose_game");

        write_bytes(&map_dir.path().join("shared.ini"), b"from_map_loose");
        write_bytes(&game_dir.path().join("shared.ini"), b"from_game_loose");
        write_bytes(&game_dir.path().join("game_only.ini"), b"from_game_only");

        let ra2md = build_ts_mix_bytes(
            &[
                ("shared.ini", b"from_mix"),
                ("game_only.ini", b"from_mix_game"),
                ("mix_only.tmp", b"tile_payload"),
            ],
            true,
        );
        write_bytes(&game_dir.path().join("ra2md.mix"), &ra2md);

        let vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![map_dir.path().to_path_buf(), game_dir.path().to_path_buf()],
            container_mix: None,
            engine: "yr",
            theater: Some("temperate"),
        });

        assert_eq!(
            vfs.read_file("SHARED.INI").as_deref(),
            Some(&b"from_map_loose"[..])
        );
        assert_eq!(
            vfs.read_file("game_only.ini").as_deref(),
            Some(&b"from_game_only"[..])
        );
        let (tile, origin) = vfs.read_file_with_origin("mix_only.tmp").expect("mix_only");
        assert_eq!(tile, b"tile_payload");
        assert_eq!(origin, "ra2md.mix");
    }

    #[test]
    fn expand_descending_and_hash_only_overlay_beat_lower_named_archives() {
        let game_dir = TempDirGuard::new("expand_order");

        write_bytes(
            &game_dir.path().join("ra2md.mix"),
            &build_ts_mix_bytes(
                &[
                    ("rulesmd.ini", b"base_ra2md"),
                    ("custom_asset.tmp", b"base_tile"),
                    ("only_base.pal", b"base_pal"),
                ],
                true,
            ),
        );
        write_bytes(
            &game_dir.path().join("expandmd01.mix"),
            &build_ts_mix_bytes(
                &[
                    ("rulesmd.ini", b"exp01"),
                    ("custom_asset.tmp", b"exp01_tile"),
                ],
                true,
            ),
        );
        // Hash-only overlay lacking LMD must still override LMD-named expandmd01.mix.
        write_bytes(
            &game_dir.path().join("expandmd02.mix"),
            &build_ts_mix_bytes(&[("custom_asset.tmp", b"exp02_hash_only")], false),
        );
        write_bytes(
            &game_dir.path().join("expandmd10.mix"),
            &build_ts_mix_bytes(&[("rulesmd.ini", b"exp10")], true),
        );
        write_bytes(
            &game_dir.path().join("ecachemd01.mix"),
            &build_ts_mix_bytes(&[("only_base.pal", b"ecache01_pal")], true),
        );
        write_bytes(
            &game_dir.path().join("ecachemd02.mix"),
            &build_ts_mix_bytes(&[("only_base.pal", b"ecache02_pal")], true),
        );

        let vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![game_dir.path().to_path_buf()],
            container_mix: None,
            engine: "yr",
            theater: None,
        });

        let summary = vfs.summary();
        assert_eq!(
            summary.loaded_archives,
            vec![
                "expandmd10.mix",
                "expandmd02.mix",
                "expandmd01.mix",
                "ecachemd02.mix",
                "ecachemd01.mix",
                "ra2md.mix",
            ]
        );
        assert_eq!(vfs.read_file("rulesmd.ini").as_deref(), Some(&b"exp10"[..]));
        let (bytes, origin) = vfs
            .read_file_with_origin("custom_asset.tmp")
            .expect("hash-only override");
        assert_eq!(bytes, b"exp02_hash_only");
        assert_eq!(origin, "expandmd02.mix");
        assert_eq!(
            vfs.read_file("only_base.pal").as_deref(),
            Some(&b"ecache02_pal"[..])
        );
    }

    #[test]
    fn nested_sub_mix_depth_lookup_and_container_priority() {
        let dir = TempDirGuard::new("nested");

        let d4 = build_ts_mix_bytes(&[("too_deep.tmp", b"d4")], true);
        let d3 = build_ts_mix_bytes(&[("depth3.tmp", b"d3"), ("d4.mix", &d4)], true);
        let d2 = build_ts_mix_bytes(&[("depth2.tmp", b"d2"), ("d3.mix", &d3)], true);
        let d1 = build_ts_mix_bytes(&[("depth1.tmp", b"d1"), ("d2.mix", &d2)], true);
        let root_mix = build_ts_mix_bytes(&[("d1.mix", &d1)], true);
        write_bytes(&dir.path().join("ra2md.mix"), &root_mix);

        let container_path = dir.path().join("pack.mix");
        write_bytes(
            &container_path,
            &build_ts_mix_bytes(&[("priority.ini", b"from_container")], true),
        );
        write_bytes(
            &dir.path().join("expandmd99.mix"),
            &build_ts_mix_bytes(&[("priority.ini", b"from_expand99")], true),
        );

        let vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![dir.path().to_path_buf()],
            container_mix: Some((container_path, Vec::new())),
            engine: "yr",
            theater: None,
        });

        let (b2, o2) = vfs.read_file_with_origin("depth2.tmp").expect("depth 2");
        assert_eq!(b2, b"d2");
        assert_eq!(o2, "ra2md.mix > d1.mix > d2.mix");

        let (b3, o3) = vfs.read_file_with_origin("depth3.tmp").expect("depth 3");
        assert_eq!(b3, b"d3");
        assert_eq!(o3, "ra2md.mix > d1.mix > d2.mix > d3.mix");

        assert!(!vfs.has_file("too_deep.tmp"));
        assert_eq!(
            vfs.read_file("priority.ini").as_deref(),
            Some(&b"from_container"[..])
        );
        assert_eq!(
            vfs.summary()
                .loaded_archives
                .iter()
                .filter(|a| a.as_str() == "pack.mix")
                .count(),
            1
        );
    }

    #[test]
    fn active_theater_prioritized_above_other_theaters() {
        let dir = TempDirGuard::new("theater");
        write_bytes(
            &dir.path().join("isotemp.mix"),
            &build_ts_mix_bytes(
                &[
                    ("shared_tile.tmp", b"temp"),
                    ("core_vs_other.ini", b"from_temp"),
                    ("other_vs_sibling.ini", b"from_temp"),
                ],
                true,
            ),
        );
        write_bytes(
            &dir.path().join("isosnow.mix"),
            &build_ts_mix_bytes(&[("shared_tile.tmp", b"snow")], true),
        );
        write_bytes(
            &dir.path().join("ra2.mix"),
            &build_ts_mix_bytes(&[("core_vs_other.ini", b"from_core")], true),
        );
        write_bytes(
            &dir.path().join("zzz_custom.mix"),
            &build_ts_mix_bytes(&[("other_vs_sibling.ini", b"from_sibling")], true),
        );

        let snow_vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![dir.path().to_path_buf()],
            container_mix: None,
            engine: "ra2",
            theater: Some("SNOW"),
        });
        assert_eq!(
            snow_vfs.summary().loaded_archives,
            vec!["isosnow.mix", "ra2.mix", "isotemp.mix", "zzz_custom.mix"]
        );
        assert_eq!(
            snow_vfs.read_file("shared_tile.tmp").as_deref(),
            Some(&b"snow"[..])
        );
        assert_eq!(
            snow_vfs.read_file("core_vs_other.ini").as_deref(),
            Some(&b"from_core"[..])
        );
        assert_eq!(
            snow_vfs.read_file("other_vs_sibling.ini").as_deref(),
            Some(&b"from_temp"[..])
        );

        let temp_vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![dir.path().to_path_buf()],
            container_mix: None,
            engine: "ra2",
            theater: Some("TEMPERATE"),
        });
        assert_eq!(
            temp_vfs.summary().loaded_archives,
            vec!["isotemp.mix", "ra2.mix", "isosnow.mix", "zzz_custom.mix"]
        );
        assert_eq!(
            temp_vfs.read_file("shared_tile.tmp").as_deref(),
            Some(&b"temp"[..])
        );
        assert_eq!(
            temp_vfs.read_file("core_vs_other.ini").as_deref(),
            Some(&b"from_temp"[..])
        );

        let none_vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![dir.path().to_path_buf()],
            container_mix: None,
            engine: "ra2",
            theater: None,
        });
        assert_eq!(
            none_vfs.summary().loaded_archives,
            vec!["ra2.mix", "isosnow.mix", "isotemp.mix", "zzz_custom.mix"]
        );
    }

    #[test]
    fn missing_files_size_cap_corrupt_archive_and_zero_handles() {
        let dir = TempDirGuard::new("handles");
        let mix_path = dir.path().join("ra2.mix");
        write_bytes(
            &mix_path,
            &build_ts_mix_bytes(&[("payload.bin", b"0123456789")], true),
        );
        write_bytes(&dir.path().join("broken.mix"), b"bad");

        let vfs = MapVfs::build(VfsBuildConfig {
            extra_dirs: vec![dir.path().to_path_buf()],
            container_mix: None,
            engine: "ra2",
            theater: None,
        });

        assert!(!vfs.has_file("does_not_exist.tmp"));
        assert!(vfs.read_file("does_not_exist.tmp").is_none());
        assert!(vfs.read_file("").is_none());
        assert!(vfs.read_file_capped("payload.bin", 4).is_none());
        assert_eq!(
            vfs.read_file("payload.bin").as_deref(),
            Some(&b"0123456789"[..])
        );
        assert!(vfs
            .summary()
            .warnings
            .iter()
            .any(|w| w.contains("broken.mix")));

        // Removing the archive immediately succeeds because MapVfs holds no open File handles.
        std::fs::remove_file(&mix_path).expect("remove archive with no open handle");
        assert!(vfs.read_file("payload.bin").is_none());
    }
}
