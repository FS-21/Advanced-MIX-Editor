use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AmeError, AmeResult};
use crate::fs_ops::detect_disk_is_mix;
use crate::mix::reader::list_mix;
use crate::mix::sniff::sniff_file_type;
use crate::mix::{Location, NestedMixStep};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

pub const EVENT_SEARCH_BATCH: &str = "ame://search-batch";
pub const EVENT_SEARCH_DONE: &str = "ame://search-done";

const MAX_NESTED_MIX_DEPTH: usize = 8;
const BATCH_MAX_HITS: usize = 50;
const BATCH_FLUSH_INTERVAL_MS: u64 = 60;
const PROGRESS_TICK_INTERVAL_MS: u64 = 160;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SearchScope {
    Dir {
        path: String,
        #[serde(default = "default_true")]
        recursive: bool,
        #[serde(rename = "includeMixes", default = "default_true")]
        include_mixes: bool,
    },
    Mix {
        #[serde(rename = "rootPath")]
        root_path: String,
        #[serde(rename = "nestedChain", default)]
        nested_chain: Vec<NestedMixStep>,
        #[serde(rename = "includeNested", default = "default_true")]
        include_nested: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub name: String,
    pub is_dir: bool,
    pub is_mix: bool,
    pub size: u64,
    pub file_type: String,
    pub id: Option<u32>,
    pub id_hex: Option<String>,
    pub name_known: bool,
    pub modified_ms: Option<u64>,
    pub container_location: Location,
    pub container_label: String,
    pub full_path_label: String,
    pub disk_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchBatchEvent {
    search_id: String,
    hits: Vec<SearchHit>,
    scanned_containers: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchDoneEvent {
    search_id: String,
    total_hits: usize,
    scanned_containers: usize,
    elapsed_ms: u64,
    cancelled: bool,
}

enum PatternClause {
    GlobRegex(Regex),
    SubstringLower(String),
    HexId(u32),
}

/// Always case-insensitive matcher supporting `*`/`?` wildcards, `;` multi-patterns,
/// direct hex IDs (`55DE03CC` or `0x55DE03CC`), and optional case-insensitive RegEx.
pub struct SearchMatcher {
    regex_mode: Option<Regex>,
    clauses: Vec<PatternClause>,
}

impl SearchMatcher {
    pub fn compile(query: &str, use_regex: bool) -> AmeResult<Self> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Self {
                regex_mode: None,
                clauses: Vec::new(),
            });
        }

        if use_regex {
            let re = RegexBuilder::new(trimmed)
                .case_insensitive(true)
                .build()
                .map_err(|e| AmeError::InvalidName(format!("Invalid regex pattern: {}", e)))?;
            return Ok(Self {
                regex_mode: Some(re),
                clauses: Vec::new(),
            });
        }

        let mut clauses = Vec::new();
        for raw_part in trimmed.split(';') {
            let part = raw_part.trim();
            if part.is_empty() {
                continue;
            }

            // Check if token is a direct 8-hex-digit MIX ID (with or without 0x prefix).
            let hex_candidate = part
                .strip_prefix("0x")
                .or_else(|| part.strip_prefix("0X"))
                .unwrap_or(part);
            if hex_candidate.len() == 8 && hex_candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
                if let Ok(id_val) = u32::from_str_radix(hex_candidate, 16) {
                    clauses.push(PatternClause::HexId(id_val));
                }
            }

            if part.contains('*') || part.contains('?') {
                let re = glob_to_ci_regex(part)?;
                clauses.push(PatternClause::GlobRegex(re));
            } else {
                clauses.push(PatternClause::SubstringLower(part.to_lowercase()));
            }
        }

        Ok(Self {
            regex_mode: None,
            clauses,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.regex_mode.is_none() && self.clauses.is_empty()
    }

    pub fn matches(&self, name: &str, id: Option<u32>, id_hex: Option<&str>) -> bool {
        if let Some(ref re) = self.regex_mode {
            if re.is_match(name) {
                return true;
            }
            if let Some(hex) = id_hex {
                if re.is_match(hex) {
                    return true;
                }
            }
            return false;
        }

        if self.clauses.is_empty() {
            return false;
        }

        let name_lower = name.to_lowercase();
        let hex_lower = id_hex.map(|h| h.to_lowercase());

        for clause in &self.clauses {
            match clause {
                PatternClause::HexId(target_id) => {
                    if id == Some(*target_id) {
                        return true;
                    }
                }
                PatternClause::GlobRegex(re) => {
                    if re.is_match(name) {
                        return true;
                    }
                    if let Some(hex) = id_hex {
                        if re.is_match(hex) {
                            return true;
                        }
                    }
                }
                PatternClause::SubstringLower(sub) => {
                    if name_lower.contains(sub.as_str()) {
                        return true;
                    }
                    if let Some(ref hl) = hex_lower {
                        if hl.contains(sub.as_str()) {
                            return true;
                        }
                    }
                }
            }
        }

        false
    }
}

fn glob_to_ci_regex(glob: &str) -> AmeResult<Regex> {
    let mut pattern = String::with_capacity(glob.len() * 2 + 2);
    pattern.push('^');
    for ch in glob.chars() {
        match ch {
            '*' => pattern.push_str(".*"),
            '?' => pattern.push('.'),
            _ => {
                let mut buf = [0u8; 4];
                let s = ch.encode_utf8(&mut buf);
                pattern.push_str(&regex::escape(s));
            }
        }
    }
    pattern.push('$');

    RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .dot_matches_new_line(true)
        .build()
        .map_err(|e| AmeError::InvalidName(format!("Invalid wildcard pattern '{}': {}", glob, e)))
}

struct SearchRunner {
    app_handle: AppHandle,
    search_id: String,
    matcher: SearchMatcher,
    global_include_nested_mix: bool,
    cancel_flag: Arc<AtomicBool>,
    visited_dirs: HashSet<String>,
    visited_mixes: HashSet<(String, Vec<u32>)>,
    batch: Vec<SearchHit>,
    total_hits: usize,
    scanned_containers: usize,
    last_reported_containers: usize,
    last_flush: Instant,
}

impl SearchRunner {
    fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::Relaxed)
    }

    fn push_hit(&mut self, hit: SearchHit) {
        self.total_hits += 1;
        self.batch.push(hit);
        if self.batch.len() >= BATCH_MAX_HITS
            || self.last_flush.elapsed() >= Duration::from_millis(BATCH_FLUSH_INTERVAL_MS)
        {
            self.flush_batch(false);
        }
    }

    fn maybe_emit_progress(&mut self) {
        if !self.batch.is_empty()
            && self.last_flush.elapsed() >= Duration::from_millis(BATCH_FLUSH_INTERVAL_MS)
        {
            self.flush_batch(false);
        } else if self.scanned_containers != self.last_reported_containers
            && self.last_flush.elapsed() >= Duration::from_millis(PROGRESS_TICK_INTERVAL_MS)
        {
            self.flush_batch(true);
        }
    }

    fn flush_batch(&mut self, allow_empty: bool) {
        if self.batch.is_empty() && !allow_empty {
            return;
        }
        let hits = std::mem::take(&mut self.batch);
        self.last_reported_containers = self.scanned_containers;
        self.last_flush = Instant::now();
        let _ = self.app_handle.emit(
            EVENT_SEARCH_BATCH,
            SearchBatchEvent {
                search_id: self.search_id.clone(),
                hits,
                scanned_containers: self.scanned_containers,
            },
        );
    }

    fn scan_directory(&mut self, dir_path: &Path, recursive: bool, include_mixes: bool) {
        if self.is_cancelled() {
            return;
        }

        let clean_dir = canonical_clean_path(dir_path);
        let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
        if dir_key.is_empty() || !self.visited_dirs.insert(dir_key) {
            return;
        }

        let Ok(read_dir) = fs::read_dir(&clean_dir) else {
            return;
        };

        self.scanned_containers += 1;
        self.maybe_emit_progress();

        let container_str = clean_dir.to_string_lossy().to_string();
        let container_loc = Location::Dir {
            path: container_str.clone(),
        };

        let mut subdirs: Vec<PathBuf> = Vec::new();
        let mut child_mixes: Vec<PathBuf> = Vec::new();

        for (idx, entry_res) in read_dir.enumerate() {
            if idx % 64 == 0 && self.is_cancelled() {
                return;
            }
            let Ok(entry) = entry_res else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(".ame-write-test.") {
                continue;
            }

            let entry_path = entry.path();
            let meta = match fs::metadata(&entry_path).or_else(|_| entry.metadata()) {
                Ok(m) => m,
                Err(_) => continue,
            };

            let is_dir = meta.is_dir();
            let size = if is_dir { 0 } else { meta.len() };
            let is_mix = !is_dir && detect_disk_is_mix(&entry_path, size);

            if self.matcher.matches(&name, None, None) {
                let clean_entry = canonical_clean_path(&entry_path);
                let clean_entry_str = clean_entry.to_string_lossy().to_string();
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64);
                let file_type = if is_dir {
                    "DIR".to_string()
                } else if is_mix {
                    "MIX".to_string()
                } else {
                    sniff_file_type(&name, &[]).to_string()
                };

                self.push_hit(SearchHit {
                    name: name.clone(),
                    is_dir,
                    is_mix,
                    size,
                    file_type,
                    id: None,
                    id_hex: None,
                    name_known: true,
                    modified_ms,
                    container_location: container_loc.clone(),
                    container_label: container_str.clone(),
                    full_path_label: clean_entry_str.clone(),
                    disk_path: Some(clean_entry_str),
                });
            }

            if is_dir && recursive {
                subdirs.push(entry_path);
            } else if is_mix && include_mixes {
                child_mixes.push(entry_path);
            }
        }

        // Scan discovered MIX archives inside this directory
        for mix_path in child_mixes {
            if self.is_cancelled() {
                return;
            }
            self.scan_mix(&mix_path, &[], self.global_include_nested_mix);
        }

        // Recurse into subdirectories
        for subdir in subdirs {
            if self.is_cancelled() {
                return;
            }
            self.scan_directory(&subdir, recursive, include_mixes);
        }
    }

    fn scan_mix(
        &mut self,
        root_path: &Path,
        nested_chain: &[NestedMixStep],
        include_nested: bool,
    ) {
        if self.is_cancelled() || nested_chain.len() > MAX_NESTED_MIX_DEPTH {
            return;
        }

        let clean_root = canonical_clean_path(root_path);
        let root_key = normalize_root_key(&clean_root.to_string_lossy());
        let id_chain: Vec<u32> = nested_chain.iter().map(|s| s.id).collect();
        if root_key.is_empty() || !self.visited_mixes.insert((root_key, id_chain)) {
            return;
        }

        let Ok((meta, entries)) = list_mix(&clean_root, nested_chain, false) else {
            return;
        };

        self.scanned_containers += 1;
        self.maybe_emit_progress();

        let root_str = clean_root.to_string_lossy().to_string();
        let container_loc = Location::Mix {
            root_path: root_str.clone(),
            nested_chain: nested_chain.to_vec(),
        };

        let container_label = if !meta.chain_label.is_empty() {
            meta.chain_label.clone()
        } else {
            let base = clean_root
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| root_str.clone());
            if nested_chain.is_empty() {
                base
            } else {
                let mut parts = vec![base];
                for step in nested_chain {
                    parts.push(step.name.clone());
                }
                parts.join(" › ")
            }
        };

        let full_container_prefix = if nested_chain.is_empty() {
            root_str.clone()
        } else {
            let mut parts = vec![root_str.clone()];
            for step in nested_chain {
                parts.push(step.name.clone());
            }
            parts.join(" › ")
        };

        let mut nested_children: Vec<NestedMixStep> = Vec::new();

        for (idx, entry) in entries.into_iter().enumerate() {
            if idx % 64 == 0 && self.is_cancelled() {
                return;
            }

            if self
                .matcher
                .matches(&entry.name, entry.id, entry.id_hex.as_deref())
            {
                let full_path_label = format!("{} › {}", full_container_prefix, entry.name);
                self.push_hit(SearchHit {
                    name: entry.name.clone(),
                    is_dir: false,
                    is_mix: entry.is_mix,
                    size: entry.size,
                    file_type: entry.file_type.clone(),
                    id: entry.id,
                    id_hex: entry.id_hex.clone(),
                    name_known: entry.name_known,
                    modified_ms: entry.modified_ms,
                    container_location: container_loc.clone(),
                    container_label: container_label.clone(),
                    full_path_label,
                    disk_path: None,
                });
            }

            if include_nested && entry.is_mix && nested_chain.len() < MAX_NESTED_MIX_DEPTH {
                if let Some(entry_id) = entry.id {
                    nested_children.push(NestedMixStep {
                        id: entry_id,
                        name: entry.name,
                    });
                }
            }
        }

        for child in nested_children {
            if self.is_cancelled() {
                return;
            }
            let mut next_chain = nested_chain.to_vec();
            next_chain.push(child);
            self.scan_mix(&clean_root, &next_chain, include_nested);
        }
    }
}

/// Validates the query pattern and spawns a background non-blocking search thread.
pub fn spawn_search(
    app_handle: AppHandle,
    search_id: String,
    query: String,
    use_regex: bool,
    include_nested_mix: bool,
    scopes: Vec<SearchScope>,
    cancel_flag: Arc<AtomicBool>,
) -> AmeResult<()> {
    let matcher = SearchMatcher::compile(&query, use_regex)?;

    std::thread::spawn(move || {
        let started = Instant::now();

        if matcher.is_empty() || scopes.is_empty() {
            let _ = app_handle.emit(
                EVENT_SEARCH_DONE,
                SearchDoneEvent {
                    search_id: search_id.clone(),
                    total_hits: 0,
                    scanned_containers: 0,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    cancelled: cancel_flag.load(Ordering::Relaxed),
                },
            );
            let state = app_handle.state::<AppState>();
            state.finish_search(&search_id, &cancel_flag);
            return;
        }

        let mut runner = SearchRunner {
            app_handle: app_handle.clone(),
            search_id: search_id.clone(),
            matcher,
            global_include_nested_mix: include_nested_mix,
            cancel_flag: Arc::clone(&cancel_flag),
            visited_dirs: HashSet::new(),
            visited_mixes: HashSet::new(),
            batch: Vec::with_capacity(BATCH_MAX_HITS),
            total_hits: 0,
            scanned_containers: 0,
            last_reported_containers: 0,
            last_flush: Instant::now(),
        };

        for scope in scopes {
            if runner.is_cancelled() {
                break;
            }
            match scope {
                SearchScope::Dir {
                    path,
                    recursive,
                    include_mixes,
                } => {
                    runner.scan_directory(Path::new(&path), recursive, include_mixes);
                }
                SearchScope::Mix {
                    root_path,
                    nested_chain,
                    include_nested,
                } => {
                    runner.scan_mix(
                        Path::new(&root_path),
                        &nested_chain,
                        include_nested && include_nested_mix,
                    );
                }
            }
        }

        runner.flush_batch(false);

        let cancelled = runner.is_cancelled();
        let _ = app_handle.emit(
            EVENT_SEARCH_DONE,
            SearchDoneEvent {
                search_id: search_id.clone(),
                total_hits: runner.total_hits,
                scanned_containers: runner.scanned_containers,
                elapsed_ms: started.elapsed().as_millis() as u64,
                cancelled,
            },
        );

        let state = app_handle.state::<AppState>();
        state.finish_search(&search_id, &cancel_flag);
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_case_insensitive_wildcards_and_multi_patterns() {
        let m = SearchMatcher::compile("MTNK*.vxl; ??icon.shp; 55DE03CC", false).unwrap();
        assert!(m.matches("mtnk_tur.VXL", None, None));
        assert!(m.matches("MTNK.vxl", None, None));
        assert!(!m.matches("mtnk.vxl.bak", None, None));
        assert!(m.matches("GIicon.SHP", None, None));
        assert!(!m.matches("Gicon.shp", None, None));
        assert!(m.matches("conquer.mix", Some(0x55DE03CC), Some("0x55DE03CC")));
        assert!(!m.matches("rules.ini", Some(0xF025A96C), Some("0xF025A96C")));
    }

    #[test]
    fn test_case_insensitive_regex() {
        let m = SearchMatcher::compile(r"^(rules|art)(md)?\.ini$", true).unwrap();
        assert!(m.matches("RULESMD.INI", None, None));
        assert!(m.matches("art.ini", None, None));
        assert!(!m.matches("soundmd.ini", None, None));
    }
}
