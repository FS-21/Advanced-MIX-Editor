//! Contextual VXL / HVA / VPL companion discovery across MIX archives (including nested
//! sub-archives up to depth 3 and hash-only MIXes lacking an embedded filename database),
//! parent MIXes, loose directory files, sibling `.mix`/`.mmx`/`.yro` archives, Split View
//! partner locations, active game profiles, and extra configured profiles.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::media::MediaTarget;
use crate::mix::hash::{compute_id_td, compute_id_ts, is_ts_family};
use crate::mix::reader::{parse_mix_window, resolve_nested_chain, ParsedMix};
use crate::mix::{Location, MixGame, NestedMixStep};

const MAX_NESTED_MIX_DEPTH: usize = 3;
const MAX_NESTED_MIX_PER_CONTAINER: usize = 128;
const MAX_MIX_FILES_PER_DIR: usize = 512;
const MAX_CACHE_ENTRIES: usize = 512;
const MAX_AVAILABLE_VPLS: usize = 256;
const MAX_AVAILABLE_HVAS: usize = 512;

/// Semantic role of a `.vxl` asset inside a multi-part unit assembly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VxlPartRole {
    Body,
    Turret,
    Barrel,
    Damaged,
    Other,
}

impl VxlPartRole {
    /// Returns the canonical camelCase role label used in IPC responses.
    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            VxlPartRole::Body => "body",
            VxlPartRole::Turret => "turret",
            VxlPartRole::Barrel => "barrel",
            VxlPartRole::Damaged => "damaged",
            VxlPartRole::Other => "other",
        }
    }
}

/// A discovered companion file (`.vxl`, `.hva`, or `.vpl`) together with its origin label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredCompanion {
    pub name: String,
    pub origin_label: String,
    pub target: MediaTarget,
}

/// A single `.vxl` part inside an assembly result, with its paired `.hva` if found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredVxlPart {
    pub role: VxlPartRole,
    pub name: String,
    pub origin_label: String,
    pub target: MediaTarget,
    /// `true` for the opened primary target and (when opening a body) its turrets, barrels, and
    /// rotors; `false` for damaged (`<base>w.vxl`) variants and for reference parts when opening a
    /// non-body sub-part directly.
    pub default_visible: bool,
    pub hva: Option<DiscoveredCompanion>,
}

/// Complete contextual discovery outcome for a `.vxl` target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VxlAssemblyDiscovery {
    pub primary_name: String,
    pub primary_role: VxlPartRole,
    pub base_stem: String,
    /// Populated when opening a sub-part (e.g. `apoctur.vxl` / `apocbarl.vxl` / `apocw.vxl`)
    /// and a matching `<base>.vxl` parent body exists in context.
    pub parent_body: Option<DiscoveredCompanion>,
    pub parts: Vec<DiscoveredVxlPart>,
    /// Auto-selected `voxels.vpl` from the highest-priority scope, if present.
    pub default_vpl: Option<DiscoveredCompanion>,
    pub available_vpls: Vec<DiscoveredCompanion>,
    pub available_hvas: Vec<DiscoveredCompanion>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompanionExt {
    Vxl,
    Hva,
    Vpl,
    ArtIni,
    Subtitle,
}

impl CompanionExt {
    fn from_name(name: &str) -> Option<Self> {
        let dot = name.rfind('.')?;
        let ext = &name[dot + 1..];
        if ext.eq_ignore_ascii_case("vxl") {
            Some(CompanionExt::Vxl)
        } else if ext.eq_ignore_ascii_case("hva") {
            Some(CompanionExt::Hva)
        } else if ext.eq_ignore_ascii_case("vpl") {
            Some(CompanionExt::Vpl)
        } else if ext.eq_ignore_ascii_case("ini")
            && (name.eq_ignore_ascii_case("art.ini")
                || name.eq_ignore_ascii_case("artfs.ini")
                || name.eq_ignore_ascii_case("artmd.ini"))
        {
            Some(CompanionExt::ArtIni)
        } else if name.eq_ignore_ascii_case("subtitlemd.txt")
            || name.eq_ignore_ascii_case("subtitle.txt")
        {
            Some(CompanionExt::Subtitle)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone)]
struct CachedNamedEntry {
    entry_id: u32,
    name: String,
    name_lower: String,
    ext: CompanionExt,
}

#[derive(Debug, Clone)]
struct CachedMixWindow {
    nested_chain: Vec<NestedMixStep>,
    sub_path_label: String,
    game: MixGame,
    /// Sorted ascending by `entry_id` (non-empty entries only) for O(log N) hash-only lookup.
    all_ids: Vec<u32>,
    /// Named `.vxl`, `.hva`, and `.vpl` entries sorted case-insensitively by filename.
    named_companions: Vec<CachedNamedEntry>,
}

impl CachedMixWindow {
    fn from_parsed(chain: &[NestedMixStep], parsed: &ParsedMix) -> Self {
        let mut all_ids = Vec::with_capacity(parsed.entries.len());
        let mut named_companions = Vec::new();

        for entry in &parsed.entries {
            if entry.size == 0 {
                continue;
            }
            all_ids.push(entry.id);
            let (name, name_known) = parsed.resolve_name(entry.id, None);
            if name_known {
                if let Some(ext) = CompanionExt::from_name(&name) {
                    let name_lower = name.to_ascii_lowercase();
                    named_companions.push(CachedNamedEntry {
                        entry_id: entry.id,
                        name,
                        name_lower,
                        ext,
                    });
                }
            }
        }

        all_ids.sort_unstable();
        all_ids.dedup();
        named_companions.sort_by(|a, b| a.name_lower.cmp(&b.name_lower));

        Self {
            nested_chain: chain.to_vec(),
            sub_path_label: format_sub_path_label(chain),
            game: parsed.game,
            all_ids,
            named_companions,
        }
    }

    /// Finds an exact companion by lowercase filename, checking named entries first and then
    /// probing the archive's sorted `entry_id` index so hash-only MIX files (without an embedded
    /// filename database) are supported transparently.
    fn lookup(&self, candidate_lower: &str, expected_ext: CompanionExt) -> Option<(u32, String)> {
        if let Some(named) = self
            .named_companions
            .iter()
            .find(|e| e.ext == expected_ext && e.name_lower == candidate_lower)
        {
            return Some((named.entry_id, named.name.clone()));
        }

        let ts_id = compute_id_ts(candidate_lower);
        let probe_ids: [Option<u32>; 2] = if is_ts_family(self.game) {
            [Some(ts_id), None]
        } else {
            // VXL/HVA/VPL belong to the TS/RA2/YR hash family, so encrypted or plain-header
            // custom mod archives with zero GMD hits still need a TS hash probe before TD fallback.
            let td_id = compute_id_td(candidate_lower);
            [Some(ts_id), (td_id != ts_id).then_some(td_id)]
        };

        for id in probe_ids.into_iter().flatten() {
            if self.all_ids.binary_search(&id).is_ok() {
                // Avoid returning a known companion entry that resolved to a different filename/ext.
                if self.named_companions.iter().any(|e| {
                    e.entry_id == id && (e.ext != expected_ext || e.name_lower != candidate_lower)
                }) {
                    continue;
                }
                return Some((id, candidate_lower.to_string()));
            }
        }

        None
    }
}

type MixCacheKey = (String, u64, u128);

static MIX_COMPANION_CACHE: OnceLock<Mutex<HashMap<MixCacheKey, Vec<CachedMixWindow>>>> =
    OnceLock::new();

fn mix_companion_cache() -> &'static Mutex<HashMap<MixCacheKey, Vec<CachedMixWindow>>> {
    MIX_COMPANION_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Clears the in-memory per-MIX companion index cache so subsequent lookups re-read from disk.
#[allow(dead_code)]
pub fn clear_companion_discovery_cache() {
    if let Ok(mut guard) = mix_companion_cache().lock() {
        guard.clear();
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

fn canonical_path_key(path: &Path) -> String {
    let canon = clean_canonical_path(path);
    normalize_path_key(&canon.to_string_lossy())
}

fn file_mtime_nanos(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn unwrap_bag_location(location: &Location) -> &Location {
    let mut cur = location;
    while let Location::Bag { parent, .. } = cur {
        cur = parent;
    }
    cur
}

fn mix_window_dedup_key(root_path: &str, nested_chain: &[NestedMixStep]) -> String {
    let mut key = canonical_path_key(Path::new(root_path));
    for step in nested_chain {
        key.push('|');
        key.push_str(&format!("{:08X}", step.id));
    }
    key
}

fn target_dedup_key(target: &MediaTarget) -> String {
    match target {
        MediaTarget::Disk { path } => format!("disk:{}", canonical_path_key(Path::new(path))),
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => format!(
            "mix:{}|{entry_id:08X}",
            mix_window_dedup_key(root_path, nested_chain)
        ),
        MediaTarget::BagEntry {
            parent,
            bag_name,
            idx_name,
            entry_name,
        } => {
            let parent_key = match unwrap_bag_location(parent) {
                Location::Dir { path } => canonical_path_key(Path::new(path)),
                Location::Mix {
                    root_path,
                    nested_chain,
                } => mix_window_dedup_key(root_path, nested_chain),
                Location::Bag { .. } => String::new(),
            };
            format!(
                "bag:{parent_key}|{}|{}|{}",
                bag_name.to_ascii_lowercase(),
                idx_name.to_ascii_lowercase(),
                entry_name.to_ascii_lowercase()
            )
        }
        MediaTarget::BuiltinPalette { id } => format!("builtin:{}", id.to_ascii_lowercase()),
    }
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

/// Assigns a discovery priority tier so expansion/patch overlays and core game archives
/// take precedence over arbitrary `.mix` files in a directory.
fn mix_archive_priority(name: &str) -> u8 {
    let stem = name
        .rfind('.')
        .map(|d| &name[..d])
        .unwrap_or(name)
        .to_ascii_lowercase();

    if stem.starts_with("expand") || stem.starts_with("ecache") || stem.starts_with("elocal") {
        return 0;
    }

    const CORE_EXACT: &[&str] = &[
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
        "langmd",
        "language",
        "multimd",
        "multi",
        "sidec01md",
        "sidec02md",
        "sidec03md",
        "sidec01",
        "sidec02",
        "redalert",
        "general",
        "main",
    ];
    if CORE_EXACT.contains(&stem.as_str()) {
        return 1;
    }

    2
}

fn compare_mix_names(a: &str, b: &str) -> std::cmp::Ordering {
    mix_archive_priority(a)
        .cmp(&mix_archive_priority(b))
        .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
}

fn format_sub_path_label(chain: &[NestedMixStep]) -> String {
    let mut out = String::new();
    for (i, step) in chain.iter().enumerate() {
        if i > 0 {
            out.push_str(" > ");
        }
        out.push_str(&step.name);
    }
    out
}

fn leaf_stem_lower(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let stem = match leaf.rfind('.') {
        Some(dot) if dot > 0 => &leaf[..dot],
        _ => leaf,
    };
    stem.to_ascii_lowercase()
}

/// Classifies a `.vxl` filename (or bare stem) into `(base_stem_lower, VxlPartRole)`.
///
/// Strips **at most one** recognized sub-part suffix so multi-part discovery never recurses
/// (e.g. `apocturtur.vxl` yields `("apoctur", VxlPartRole::Turret)` rather than looping).
///
/// Recognized suffixes (longest-first, case-insensitive):
/// - Barrel: `barl_a..d`, `barl1..9`, `barl`
/// - Turret: `tur_a..d`, `tur1..9`, `tur`
/// - Rotor (`Other`): `rot`
/// - Damaged (`Damaged`): `w` (requires a base stem of at least 2 characters)
pub fn classify_vxl_stem(name: &str) -> (String, VxlPartRole) {
    let stem = leaf_stem_lower(name);
    if stem.is_empty() {
        return (stem, VxlPartRole::Body);
    }

    const BARREL_SUFFIXES: &[&str] = &[
        "barl_a", "barl_b", "barl_c", "barl_d", "barl1", "barl2", "barl3", "barl4", "barl5",
        "barl6", "barl7", "barl8", "barl9", "barl",
    ];
    for suffix in BARREL_SUFFIXES {
        if let Some(base) = stem.strip_suffix(suffix) {
            if !base.is_empty() {
                return (base.to_string(), VxlPartRole::Barrel);
            }
        }
    }

    const TURRET_SUFFIXES: &[&str] = &[
        "tur_a", "tur_b", "tur_c", "tur_d", "tur1", "tur2", "tur3", "tur4", "tur5", "tur6", "tur7",
        "tur8", "tur9", "tur",
    ];
    for suffix in TURRET_SUFFIXES {
        if let Some(base) = stem.strip_suffix(suffix) {
            if !base.is_empty() {
                return (base.to_string(), VxlPartRole::Turret);
            }
        }
    }

    if let Some(base) = stem.strip_suffix("rot") {
        if !base.is_empty() {
            return (base.to_string(), VxlPartRole::Other);
        }
    }

    if let Some(base) = stem.strip_suffix('w') {
        if base.len() >= 2 {
            return (base.to_string(), VxlPartRole::Damaged);
        }
    }

    (stem, VxlPartRole::Body)
}

/// Ordered candidate sub-part suffixes for a given `base_stem`.
fn subpart_candidates(base_stem: &str) -> Vec<(String, VxlPartRole, bool)> {
    const SPECS: &[(&str, VxlPartRole, bool)] = &[
        ("tur", VxlPartRole::Turret, true),
        ("tur1", VxlPartRole::Turret, true),
        ("tur2", VxlPartRole::Turret, true),
        ("tur3", VxlPartRole::Turret, true),
        ("tur4", VxlPartRole::Turret, true),
        ("tur5", VxlPartRole::Turret, true),
        ("tur6", VxlPartRole::Turret, true),
        ("tur7", VxlPartRole::Turret, true),
        ("tur8", VxlPartRole::Turret, true),
        ("tur9", VxlPartRole::Turret, true),
        ("tur_a", VxlPartRole::Turret, true),
        ("tur_b", VxlPartRole::Turret, true),
        ("tur_c", VxlPartRole::Turret, true),
        ("tur_d", VxlPartRole::Turret, true),
        ("barl", VxlPartRole::Barrel, true),
        ("barl1", VxlPartRole::Barrel, true),
        ("barl2", VxlPartRole::Barrel, true),
        ("barl3", VxlPartRole::Barrel, true),
        ("barl4", VxlPartRole::Barrel, true),
        ("barl5", VxlPartRole::Barrel, true),
        ("barl6", VxlPartRole::Barrel, true),
        ("barl7", VxlPartRole::Barrel, true),
        ("barl8", VxlPartRole::Barrel, true),
        ("barl9", VxlPartRole::Barrel, true),
        ("barl_a", VxlPartRole::Barrel, true),
        ("barl_b", VxlPartRole::Barrel, true),
        ("barl_c", VxlPartRole::Barrel, true),
        ("barl_d", VxlPartRole::Barrel, true),
        ("rot", VxlPartRole::Other, true),
        ("w", VxlPartRole::Damaged, false),
    ];

    SPECS
        .iter()
        .map(|&(suffix, role, default_vis)| (format!("{base_stem}{suffix}.vxl"), role, default_vis))
        .collect()
}

fn collect_mix_windows_recursive(
    file: &mut File,
    file_len: u64,
    chain: &mut Vec<NestedMixStep>,
    parsed: &ParsedMix,
    depth: usize,
    out: &mut Vec<CachedMixWindow>,
) {
    out.push(CachedMixWindow::from_parsed(chain, parsed));

    if depth >= MAX_NESTED_MIX_DEPTH {
        return;
    }

    let mut nested_candidates: Vec<(String, u32, u64, u64)> = Vec::new();
    for entry in &parsed.entries {
        if entry.size < 6 {
            continue;
        }
        let (name, _) = parsed.resolve_name(entry.id, None);
        if looks_like_mix_name(&name) {
            nested_candidates.push((
                name,
                entry.id,
                parsed.entry_abs_offset(entry),
                entry.size as u64,
            ));
        }
    }

    nested_candidates.sort_by(|a, b| compare_mix_names(&a.0, &b.0));

    for (sub_name, sub_id, sub_off, sub_size) in nested_candidates
        .into_iter()
        .take(MAX_NESTED_MIX_PER_CONTAINER)
    {
        if sub_off
            .checked_add(sub_size)
            .is_none_or(|end| end > file_len)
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
        collect_mix_windows_recursive(file, file_len, chain, &sub_parsed, depth + 1, out);
        chain.pop();
    }
}

/// Returns recursive MIX window indices for `mix_path` (up to depth `MAX_NESTED_MIX_DEPTH`),
/// cached by `(canonical_lower_path, file_size, mtime_nanos)`. OS `File` handles are strictly
/// scoped and closed immediately before touching the cache lock or returning.
fn get_or_scan_root_mix_cached(mix_path: &Path) -> Vec<CachedMixWindow> {
    let Ok(meta) = std::fs::metadata(mix_path) else {
        return Vec::new();
    };
    if !meta.is_file() {
        return Vec::new();
    }
    let file_size = meta.len();
    let mtime_ns = file_mtime_nanos(&meta);
    let canon_key = canonical_path_key(mix_path);
    let cache_key: MixCacheKey = (canon_key.clone(), file_size, mtime_ns);

    if let Ok(guard) = mix_companion_cache().lock() {
        if let Some(hit) = guard.get(&cache_key) {
            return hit.clone();
        }
    }

    let scanned = {
        let mut collected = Vec::new();
        if let Ok(mut file) = File::open(mix_path) {
            if let Ok(root_parsed) = parse_mix_window(&mut file, 0, file_size) {
                let mut chain = Vec::with_capacity(MAX_NESTED_MIX_DEPTH);
                collect_mix_windows_recursive(
                    &mut file,
                    file_size,
                    &mut chain,
                    &root_parsed,
                    0,
                    &mut collected,
                );
            }
        }
        collected
    };

    if let Ok(mut guard) = mix_companion_cache().lock() {
        guard.retain(|k, _| k.0 != canon_key);
        if guard.len() >= MAX_CACHE_ENTRIES {
            if let Some(victim) = guard.keys().next().cloned() {
                guard.remove(&victim);
            }
        }
        guard.insert(cache_key, scanned.clone());
    }

    scanned
}

struct DirScope {
    origin_label: String,
    /// Map from lowercase filename -> `(original_name, full_path_string)`.
    files: HashMap<String, (String, String)>,
    /// Named `.hva` and `.vpl` entries sorted case-insensitively.
    ordered_hvas: Vec<(String, String)>,
    ordered_vpls: Vec<(String, String)>,
}

struct MixScope {
    root_path: String,
    origin_label: String,
    window: CachedMixWindow,
}

enum SearchScope {
    Dir(DirScope),
    Mix(MixScope),
}

struct ScopeCollector {
    scopes: Vec<SearchScope>,
    seen_dirs: HashSet<String>,
    seen_windows: HashSet<String>,
}

impl ScopeCollector {
    fn new() -> Self {
        Self {
            scopes: Vec::new(),
            seen_dirs: HashSet::new(),
            seen_windows: HashSet::new(),
        }
    }

    fn push_mix_window(&mut self, root_path: &str, origin_label: String, window: CachedMixWindow) {
        let key = mix_window_dedup_key(root_path, &window.nested_chain);
        if !self.seen_windows.insert(key) {
            return;
        }
        self.scopes.push(SearchScope::Mix(MixScope {
            root_path: strip_windows_verbatim(root_path),
            origin_label,
            window,
        }));
    }

    fn add_mix_location(
        &mut self,
        root_path: &str,
        nested_chain: &[NestedMixStep],
        base_label: &str,
        parent_prefix: &str,
        include_parents: bool,
    ) {
        if nested_chain.is_empty() {
            let cached = get_or_scan_root_mix_cached(Path::new(root_path));
            for win in cached {
                let label = if win.sub_path_label.is_empty() {
                    base_label.to_string()
                } else {
                    format!("{base_label} > {}", win.sub_path_label)
                };
                self.push_mix_window(root_path, label, win);
            }
            return;
        }

        // Nested location: open briefly, collect current window + nested depth 3 + ancestors.
        let (rel_windows, parent_windows) = {
            let Ok(mut file) = File::open(root_path) else {
                return;
            };
            let Ok(meta) = file.metadata() else {
                return;
            };
            let file_len = meta.len();
            let Ok(chain_parsed) = resolve_nested_chain(&mut file, file_len, nested_chain) else {
                return;
            };

            let mut rel = Vec::new();
            if let Some(current_mix) = chain_parsed.last() {
                let mut rel_chain = Vec::with_capacity(MAX_NESTED_MIX_DEPTH);
                collect_mix_windows_recursive(
                    &mut file,
                    file_len,
                    &mut rel_chain,
                    current_mix,
                    0,
                    &mut rel,
                );
            }

            let mut parents = Vec::new();
            if include_parents && chain_parsed.len() > 1 {
                for depth in (0..chain_parsed.len() - 1).rev() {
                    let parent_chain = &nested_chain[..depth];
                    parents.push((
                        depth,
                        CachedMixWindow::from_parsed(parent_chain, &chain_parsed[depth]),
                    ));
                }
            }

            (rel, parents)
        };

        for mut win in rel_windows {
            let sub_label = win.sub_path_label.clone();
            let mut full_chain = Vec::with_capacity(nested_chain.len() + win.nested_chain.len());
            full_chain.extend_from_slice(nested_chain);
            full_chain.extend(win.nested_chain);
            win.sub_path_label = format_sub_path_label(&full_chain);
            win.nested_chain = full_chain;

            let label = if sub_label.is_empty() {
                base_label.to_string()
            } else {
                format!("{base_label} > {sub_label}")
            };
            self.push_mix_window(root_path, label, win);
        }

        if include_parents && !parent_windows.is_empty() {
            let root_name = Path::new(root_path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| root_path.to_string());
            for (depth, win) in parent_windows {
                let container = if depth == 0 {
                    root_name.as_str()
                } else {
                    nested_chain[depth - 1].name.as_str()
                };
                let label = format!("{parent_prefix} ({container})");
                self.push_mix_window(root_path, label, win);
            }
        }
    }

    fn add_directory(&mut self, dir: &Path, dir_label: &str, mix_label_prefix: Option<&str>) {
        if !dir.is_dir() {
            return;
        }
        let dir_key = canonical_path_key(dir);
        if !self.seen_dirs.insert(dir_key) {
            return;
        }

        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };

        let mut files: HashMap<String, (String, String)> = HashMap::new();
        let mut ordered_hvas: Vec<(String, String)> = Vec::new();
        let mut ordered_vpls: Vec<(String, String)> = Vec::new();
        let mut mix_files: Vec<(String, PathBuf)> = Vec::new();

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
                mix_files.push((name.to_string(), path));
                continue;
            }
            if meta.len() == 0 {
                continue;
            }
            if let Some(ext) = CompanionExt::from_name(name) {
                let path_str = strip_windows_verbatim(&path.to_string_lossy());
                let lower = name.to_ascii_lowercase();
                files.insert(lower, (name.to_string(), path_str.clone()));
                match ext {
                    CompanionExt::Hva => ordered_hvas.push((name.to_string(), path_str)),
                    CompanionExt::Vpl => ordered_vpls.push((name.to_string(), path_str)),
                    CompanionExt::Vxl | CompanionExt::ArtIni | CompanionExt::Subtitle => {}
                }
            }
        }

        ordered_hvas.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));
        ordered_vpls.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

        if !files.is_empty() {
            self.scopes.push(SearchScope::Dir(DirScope {
                origin_label: dir_label.to_string(),
                files,
                ordered_hvas,
                ordered_vpls,
            }));
        }

        mix_files.sort_by(|a, b| compare_mix_names(&a.0, &b.0));

        for (mix_name, mix_path) in mix_files.into_iter().take(MAX_MIX_FILES_PER_DIR) {
            let cached = get_or_scan_root_mix_cached(&mix_path);
            if cached.is_empty() {
                continue;
            }
            let mix_path_str = strip_windows_verbatim(&mix_path.to_string_lossy());
            let base_label = match mix_label_prefix {
                Some(prefix) => format!("{prefix} · {mix_name}"),
                None => mix_name,
            };
            for win in cached {
                let label = if win.sub_path_label.is_empty() {
                    base_label.clone()
                } else {
                    format!("{base_label} > {}", win.sub_path_label)
                };
                self.push_mix_window(&mix_path_str, label, win);
            }
        }
    }

    fn build_standard(
        target: &MediaTarget,
        location: &Location,
        partner: Option<&Location>,
        profile_dir: Option<&Path>,
        extra_profiles: &[(String, PathBuf)],
    ) -> Self {
        let mut collector = Self::new();

        // If the target itself lives in a MIX/dir distinct from `location`, check its immediate
        // container first so siblings next to the opened file take precedence.
        let primary_loc = unwrap_bag_location(location);
        match target {
            MediaTarget::MixEntry {
                root_path,
                nested_chain,
                ..
            } => {
                let same_as_loc = matches!(
                    primary_loc,
                    Location::Mix {
                        root_path: lr,
                        nested_chain: lc
                    } if mix_window_dedup_key(root_path, nested_chain)
                        == mix_window_dedup_key(lr, lc)
                );
                if !same_as_loc {
                    collector.add_mix_location(
                        root_path,
                        nested_chain,
                        "current MIX",
                        "parent MIX",
                        true,
                    );
                }
            }
            MediaTarget::Disk { path } => {
                if let Some(parent) = Path::new(path).parent() {
                    let same_as_loc = matches!(
                        primary_loc,
                        Location::Dir { path: lp }
                            if canonical_path_key(parent) == canonical_path_key(Path::new(lp))
                    );
                    if !same_as_loc {
                        collector.add_directory(parent, "current folder", None);
                    }
                }
            }
            MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => {}
        }

        // Active location: current MIX with nested depth 3, parent MIXes, loose dir, and sibling MIXes.
        match primary_loc {
            Location::Mix {
                root_path,
                nested_chain,
            } => {
                collector.add_mix_location(
                    root_path,
                    nested_chain,
                    "current MIX",
                    "parent MIX",
                    true,
                );
                if let Some(parent_dir) = Path::new(root_path).parent() {
                    collector.add_directory(parent_dir, "current folder", None);
                }
            }
            Location::Dir { path } => {
                collector.add_directory(Path::new(path), "current folder", None);
            }
            Location::Bag { .. } => {}
        }

        // Partner Split View pane.
        if let Some(partner_loc) = partner.map(unwrap_bag_location) {
            match partner_loc {
                Location::Mix {
                    root_path,
                    nested_chain,
                } => {
                    collector.add_mix_location(
                        root_path,
                        nested_chain,
                        "partner MIX",
                        "partner parent MIX",
                        true,
                    );
                    if let Some(parent_dir) = Path::new(root_path).parent() {
                        collector.add_directory(parent_dir, "partner folder", Some("partner"));
                    }
                }
                Location::Dir { path } => {
                    collector.add_directory(Path::new(path), "partner folder", Some("partner"));
                }
                Location::Bag { .. } => {}
            }
        }

        // Active game profile directory.
        if let Some(pdir) = profile_dir {
            collector.add_directory(pdir, "profile folder", Some("profile"));
        }

        // Extra configured game profiles.
        for (profile_name, pdir) in extra_profiles {
            let trimmed = profile_name.trim();
            let prefix = if trimmed.is_empty() {
                "profile"
            } else {
                trimmed
            };
            let dir_label = format!("{prefix} folder");
            collector.add_directory(pdir, &dir_label, Some(prefix));
        }

        collector
    }

    fn find_exact(&self, candidate_lower: &str, ext: CompanionExt) -> Option<DiscoveredCompanion> {
        for scope in &self.scopes {
            match scope {
                SearchScope::Dir(d) => {
                    if let Some((orig_name, full_path)) = d.files.get(candidate_lower) {
                        return Some(DiscoveredCompanion {
                            name: orig_name.clone(),
                            origin_label: d.origin_label.clone(),
                            target: MediaTarget::Disk {
                                path: full_path.clone(),
                            },
                        });
                    }
                }
                SearchScope::Mix(m) => {
                    if let Some((entry_id, resolved_name)) = m.window.lookup(candidate_lower, ext) {
                        return Some(DiscoveredCompanion {
                            name: resolved_name.clone(),
                            origin_label: m.origin_label.clone(),
                            target: MediaTarget::MixEntry {
                                root_path: m.root_path.clone(),
                                nested_chain: m.window.nested_chain.clone(),
                                entry_id,
                                entry_name: resolved_name,
                            },
                        });
                    }
                }
            }
        }
        None
    }

    fn collect_exact_across_scopes(
        &self,
        candidates_lower: &[&str],
        ext: CompanionExt,
        cap: usize,
    ) -> Vec<DiscoveredCompanion> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();

        for scope in &self.scopes {
            if out.len() >= cap {
                break;
            }
            for &candidate_lower in candidates_lower {
                if out.len() >= cap {
                    break;
                }
                let found = match scope {
                    SearchScope::Dir(d) => {
                        d.files
                            .get(candidate_lower)
                            .map(|(orig_name, full_path)| DiscoveredCompanion {
                                name: orig_name.clone(),
                                origin_label: d.origin_label.clone(),
                                target: MediaTarget::Disk {
                                    path: full_path.clone(),
                                },
                            })
                    }
                    SearchScope::Mix(m) => {
                        m.window
                            .lookup(candidate_lower, ext)
                            .map(|(entry_id, resolved_name)| DiscoveredCompanion {
                                name: resolved_name.clone(),
                                origin_label: m.origin_label.clone(),
                                target: MediaTarget::MixEntry {
                                    root_path: m.root_path.clone(),
                                    nested_chain: m.window.nested_chain.clone(),
                                    entry_id,
                                    entry_name: resolved_name,
                                },
                            })
                    }
                };
                if let Some(comp) = found {
                    if seen.insert(target_dedup_key(&comp.target)) {
                        out.push(comp);
                    }
                }
            }
        }
        out
    }

    fn collect_available(&self, ext: CompanionExt, cap: usize) -> Vec<DiscoveredCompanion> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();

        for scope in &self.scopes {
            if out.len() >= cap {
                break;
            }
            match scope {
                SearchScope::Dir(d) => {
                    let list = match ext {
                        CompanionExt::Hva => &d.ordered_hvas,
                        CompanionExt::Vpl => &d.ordered_vpls,
                        CompanionExt::Vxl | CompanionExt::ArtIni | CompanionExt::Subtitle => continue,
                    };
                    for (name, full_path) in list {
                        if out.len() >= cap {
                            break;
                        }
                        let target = MediaTarget::Disk {
                            path: full_path.clone(),
                        };
                        if seen.insert(target_dedup_key(&target)) {
                            out.push(DiscoveredCompanion {
                                name: name.clone(),
                                origin_label: d.origin_label.clone(),
                                target,
                            });
                        }
                    }
                }
                SearchScope::Mix(m) => {
                    for entry in &m.window.named_companions {
                        if entry.ext != ext {
                            continue;
                        }
                        if out.len() >= cap {
                            break;
                        }
                        let target = MediaTarget::MixEntry {
                            root_path: m.root_path.clone(),
                            nested_chain: m.window.nested_chain.clone(),
                            entry_id: entry.entry_id,
                            entry_name: entry.name.clone(),
                        };
                        if seen.insert(target_dedup_key(&target)) {
                            out.push(DiscoveredCompanion {
                                name: entry.name.clone(),
                                origin_label: m.origin_label.clone(),
                                target,
                            });
                        }
                    }
                }
            }
        }

        out
    }
}

fn ensure_companion_listed(list: &mut Vec<DiscoveredCompanion>, item: &DiscoveredCompanion) {
    let key = target_dedup_key(&item.target);
    if !list.iter().any(|e| target_dedup_key(&e.target) == key) {
        list.insert(0, item.clone());
    }
}

fn primary_origin_label(target: &MediaTarget, location: &Location) -> String {
    match (target, unwrap_bag_location(location)) {
        (MediaTarget::MixEntry { .. }, Location::Mix { .. }) => "current MIX".to_string(),
        (MediaTarget::MixEntry { root_path, .. }, _) => Path::new(root_path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "current MIX".to_string()),
        (MediaTarget::Disk { .. }, _) => "current folder".to_string(),
        (MediaTarget::BagEntry { bag_name, .. }, _) => bag_name.clone(),
        (MediaTarget::BuiltinPalette { .. }, _) => "built-in palette".to_string(),
    }
}

fn find_paired_hva(collector: &ScopeCollector, vxl_name: &str) -> Option<DiscoveredCompanion> {
    let stem = leaf_stem_lower(vxl_name);
    if stem.is_empty() {
        return None;
    }
    let hva_name = format!("{stem}.hva");
    collector.find_exact(&hva_name, CompanionExt::Hva)
}

/// Result of locating `TurretOffset` for a voxel/HVA unit in `art.ini`, `artfs.ini`, or `artmd.ini`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurretOffsetLookup {
    pub offset_leptons: i32,
    pub source_name: String,
    pub origin_label: String,
    pub section_name: String,
    pub raw_value: String,
}

const MAX_ART_INI_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ART_INI_CANDIDATES: usize = 24;

/// Parses `TurretOffset` (in leptons) for `base_stem` from raw `art*.ini` bytes.
///
/// Prefers an exact case-insensitive `[<base_stem>]` section match (including Ares/Phobos
/// `[SECTION]:[PARENT]` inheritance syntax) and falls back to any section declaring
/// `Image=<base_stem>` alongside `TurretOffset=...`. Supports both single-integer vanilla values
/// (`TurretOffset=40`) and comma-separated Phobos triples (`TurretOffset=40,0,0`).
pub fn parse_turret_offset_from_ini_bytes(
    bytes: &[u8],
    base_stem: &str,
) -> Option<(i32, String, String)> {
    let stem = base_stem.trim();
    if stem.is_empty() {
        return None;
    }

    let text = String::from_utf8_lossy(bytes);
    let mut cur_section: Option<String> = None;
    let mut cur_is_direct = false;
    let mut cur_image_matches = false;
    let mut cur_offset: Option<(i32, String)> = None;

    let mut direct_match: Option<(i32, String, String)> = None;
    let mut image_match: Option<(i32, String, String)> = None;

    let flush_section = |sec_name: &Option<String>,
                         is_direct: bool,
                         img_match: bool,
                         offset: &Option<(i32, String)>,
                         out_direct: &mut Option<(i32, String, String)>,
                         out_image: &mut Option<(i32, String, String)>| {
        if let (Some(name), Some((val, raw))) = (sec_name, offset) {
            if is_direct {
                *out_direct = Some((*val, name.clone(), raw.clone()));
            } else if img_match {
                *out_image = Some((*val, name.clone(), raw.clone()));
            }
        }
    };

    for raw_line in text.lines() {
        let no_comment = match raw_line.find(';') {
            Some(pos) => &raw_line[..pos],
            None => raw_line,
        };
        let line = no_comment.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix('[') {
            flush_section(
                &cur_section,
                cur_is_direct,
                cur_image_matches,
                &cur_offset,
                &mut direct_match,
                &mut image_match,
            );
            if let Some(close) = rest.find(']') {
                let sec_name = rest[..close].trim();
                if !sec_name.is_empty() {
                    cur_is_direct = sec_name.eq_ignore_ascii_case(stem);
                    cur_section = Some(sec_name.to_string());
                } else {
                    cur_is_direct = false;
                    cur_section = None;
                }
            } else {
                cur_is_direct = false;
                cur_section = None;
            }
            cur_image_matches = false;
            cur_offset = None;
            continue;
        }

        if cur_section.is_none() {
            continue;
        }
        let Some((k_raw, v_raw)) = line.split_once('=') else {
            continue;
        };
        let key = k_raw.trim();
        let val = v_raw.trim();
        if key.eq_ignore_ascii_case("TurretOffset") {
            let first = val.split(',').next().unwrap_or("").trim();
            if let Ok(parsed) = first.parse::<i32>() {
                cur_offset = Some((parsed, val.to_string()));
            }
        } else if key.eq_ignore_ascii_case("Image") && val.eq_ignore_ascii_case(stem) {
            cur_image_matches = true;
        }
    }

    flush_section(
        &cur_section,
        cur_is_direct,
        cur_image_matches,
        &cur_offset,
        &mut direct_match,
        &mut image_match,
    );

    direct_match.or(image_match)
}

/// Searches loose files and MIX archives across the active context for `artmd.ini`, `artfs.ini`,
/// or `art.ini` entries defining `TurretOffset` for the unit matching `target`.
pub fn discover_turret_offset(
    target: &MediaTarget,
    location: &Location,
    partner: Option<&Location>,
    profile_dir: Option<&Path>,
    extra_profiles: &[(String, PathBuf)],
    is_ts_hint: bool,
) -> Option<TurretOffsetLookup> {
    let primary_name = target.display_name();
    let (base_stem, _) = classify_vxl_stem(&primary_name);
    if base_stem.is_empty() {
        return None;
    }

    let collector =
        ScopeCollector::build_standard(target, location, partner, profile_dir, extra_profiles);
    let ini_order: [&str; 3] = if is_ts_hint {
        ["artfs.ini", "art.ini", "artmd.ini"]
    } else {
        ["artmd.ini", "art.ini", "artfs.ini"]
    };
    let candidates = collector.collect_exact_across_scopes(
        &ini_order,
        CompanionExt::ArtIni,
        MAX_ART_INI_CANDIDATES,
    );

    for comp in candidates {
        let Ok(bytes) = crate::media::read_target_bytes(&comp.target, MAX_ART_INI_READ_BYTES) else {
            continue;
        };
        if let Some((offset_leptons, section_name, raw_value)) =
            parse_turret_offset_from_ini_bytes(&bytes, &base_stem)
        {
            return Some(TurretOffsetLookup {
                offset_leptons,
                source_name: comp.name,
                origin_label: comp.origin_label,
                section_name,
                raw_value,
            });
        }
    }

    None
}

/// Discovers the full contextual assembly for opening a `.vxl` target:
///
/// - When `target` is a **body** (`apoc.vxl`), automatically attaches sibling parts
///   (`tur`, `tur1..9`, `tur_a..d`, `barl`, `barl1..9`, `barl_a..d`, `rot`, and opt-in
///   `w` damaged variant with `default_visible = false`) plus each part's homonymous `.hva`.
/// - When `target` is a **sub-part** (`apoctur.vxl`, `apocbarl.vxl`, `orcarot.vxl`, `apocw.vxl`):
///   - Looks up `<base>.vxl` as `parent_body` (never recurses `tur`+`tur`!).
///   - If `include_parent_body == false`, returns only the selected sub-part isolated.
///   - If `include_parent_body == true` and `parent_body` was found, assembles the entire unit
///     around `base_stem`, keeping only the opened sub-part `default_visible = true` and leaving
///     all other reference parts unchecked (`default_visible = false`) by default.
/// - Discovers `default_vpl` (`voxels.vpl`), `available_vpls`, and `available_hvas` across all
///   prioritized scopes (including hash-only MIX entries).
pub fn discover_vxl_assembly(
    target: &MediaTarget,
    location: &Location,
    partner: Option<&Location>,
    profile_dir: Option<&Path>,
    extra_profiles: &[(String, PathBuf)],
    include_parent_body: bool,
) -> VxlAssemblyDiscovery {
    let primary_name = target.display_name();
    let primary_stem = leaf_stem_lower(&primary_name);
    let (base_stem, primary_role) = classify_vxl_stem(&primary_name);
    let collector =
        ScopeCollector::build_standard(target, location, partner, profile_dir, extra_profiles);

    let default_vpl = collector.find_exact("voxels.vpl", CompanionExt::Vpl);
    let mut available_vpls = collector.collect_available(CompanionExt::Vpl, MAX_AVAILABLE_VPLS);
    if let Some(ref vpl) = default_vpl {
        ensure_companion_listed(&mut available_vpls, vpl);
    }

    let mut available_hvas = collector.collect_available(CompanionExt::Hva, MAX_AVAILABLE_HVAS);

    let primary_label = primary_origin_label(target, location);
    let primary_key = target_dedup_key(target);
    let primary_hva = find_paired_hva(&collector, &primary_name);

    let parent_body = if primary_role != VxlPartRole::Body && !base_stem.is_empty() {
        let body_candidate = format!("{base_stem}.vxl");
        collector
            .find_exact(&body_candidate, CompanionExt::Vxl)
            .filter(|found| target_dedup_key(&found.target) != primary_key)
    } else {
        None
    };

    let mut parts: Vec<DiscoveredVxlPart> = Vec::new();
    let mut seen_part_stems: HashSet<String> = HashSet::new();

    if primary_role == VxlPartRole::Body {
        seen_part_stems.insert(primary_stem.clone());
        parts.push(DiscoveredVxlPart {
            role: VxlPartRole::Body,
            name: primary_name.clone(),
            origin_label: primary_label,
            target: target.clone(),
            default_visible: true,
            hva: primary_hva,
        });

        for (cand_name, role, default_vis) in subpart_candidates(&base_stem) {
            let cand_stem = leaf_stem_lower(&cand_name);
            if !seen_part_stems.insert(cand_stem) {
                continue;
            }
            if let Some(found) = collector.find_exact(&cand_name, CompanionExt::Vxl) {
                let hva = find_paired_hva(&collector, &found.name);
                parts.push(DiscoveredVxlPart {
                    role,
                    name: found.name,
                    origin_label: found.origin_label,
                    target: found.target,
                    default_visible: default_vis,
                    hva,
                });
            }
        }
    } else if include_parent_body {
        if let Some(ref body) = parent_body {
            seen_part_stems.insert(leaf_stem_lower(&body.name));
            let body_hva = find_paired_hva(&collector, &body.name);
            parts.push(DiscoveredVxlPart {
                role: VxlPartRole::Body,
                name: body.name.clone(),
                origin_label: body.origin_label.clone(),
                target: body.target.clone(),
                default_visible: false,
                hva: body_hva,
            });

            let mut primary_inserted = false;
            for (cand_name, role, _default_vis) in subpart_candidates(&base_stem) {
                let cand_stem = leaf_stem_lower(&cand_name);
                if !seen_part_stems.insert(cand_stem.clone()) {
                    continue;
                }
                if cand_stem == primary_stem {
                    primary_inserted = true;
                    parts.push(DiscoveredVxlPart {
                        role: primary_role,
                        name: primary_name.clone(),
                        origin_label: primary_label.clone(),
                        target: target.clone(),
                        default_visible: true,
                        hva: primary_hva.clone(),
                    });
                } else if let Some(found) = collector.find_exact(&cand_name, CompanionExt::Vxl) {
                    let hva = find_paired_hva(&collector, &found.name);
                    parts.push(DiscoveredVxlPart {
                        role,
                        name: found.name,
                        origin_label: found.origin_label,
                        target: found.target,
                        default_visible: false,
                        hva,
                    });
                }
            }

            if !primary_inserted {
                parts.push(DiscoveredVxlPart {
                    role: primary_role,
                    name: primary_name.clone(),
                    origin_label: primary_label,
                    target: target.clone(),
                    default_visible: true,
                    hva: primary_hva,
                });
            }
        } else {
            parts.push(DiscoveredVxlPart {
                role: primary_role,
                name: primary_name.clone(),
                origin_label: primary_label,
                target: target.clone(),
                default_visible: true,
                hva: primary_hva,
            });
        }
    } else {
        // Standalone sub-part preview (never searches for `<subpart>tur.vxl`).
        parts.push(DiscoveredVxlPart {
            role: primary_role,
            name: primary_name.clone(),
            origin_label: primary_label,
            target: target.clone(),
            default_visible: true,
            hva: primary_hva,
        });
    }

    // Guarantee every paired HVA (including hash-only MIX matches) appears in `available_hvas`.
    for part in &parts {
        if let Some(ref hva) = part.hva {
            ensure_companion_listed(&mut available_hvas, hva);
        }
    }

    VxlAssemblyDiscovery {
        primary_name,
        primary_role,
        base_stem,
        parent_body,
        parts,
        default_vpl,
        available_vpls,
        available_hvas,
    }
}

/// Reverse-pairs a standalone `.hva` file with its matching `<same_stem>.vxl` across the active
/// location, nested/parent/sibling MIX archives (depth 3, including hash-only archives), partner
/// Split View pane, active game profile, and extra configured profiles.
pub fn find_vxl_for_hva(
    hva_target: &MediaTarget,
    location: &Location,
    partner: Option<&Location>,
    profile_dir: Option<&Path>,
    extra_profiles: &[(String, PathBuf)],
) -> Option<DiscoveredCompanion> {
    let hva_name = hva_target.display_name();
    let stem = leaf_stem_lower(&hva_name);
    if stem.is_empty() {
        return None;
    }
    let collector =
        ScopeCollector::build_standard(hva_target, location, partner, profile_dir, extra_profiles);
    let candidate = format!("{stem}.vxl");
    collector.find_exact(&candidate, CompanionExt::Vxl)
}

/// Discovers candidate Westwood movie subtitle files (`subtitlemd.txt`, `subtitle.txt`)
/// associated with a video target in strict priority order:
/// - Loose files in the video's folder (or root MIX's folder),
/// - The video's own MIX archive (current nested container, ancestors, and sub-MIXes),
/// - Sibling `.mix` / `.mmx` / `.yro` archives in that folder (including hash-only archives).
pub fn discover_video_subtitle_files(target: &MediaTarget) -> Vec<DiscoveredCompanion> {
    const CANDIDATE_NAMES: &[&str] = &["subtitlemd.txt", "subtitle.txt"];

    let mut collector = ScopeCollector::new();

    match target {
        MediaTarget::Disk { path } => {
            if let Some(parent_dir) = Path::new(path).parent() {
                collector.add_directory(parent_dir, "current folder", None);
            }
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            ..
        } => {
            // Loose subtitle files in the folder where the root MIX lives take top priority.
            let parent_dir = Path::new(root_path).parent();
            if let Some(dir) = parent_dir {
                if dir.is_dir() {
                    if let Ok(rd) = std::fs::read_dir(dir) {
                        let mut loose_files: HashMap<String, (String, String)> = HashMap::new();
                        for entry in rd.flatten() {
                            let p = entry.path();
                            let Ok(meta) = entry.metadata() else {
                                continue;
                            };
                            if !meta.is_file() || meta.len() == 0 {
                                continue;
                            }
                            let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                                continue;
                            };
                            if CompanionExt::from_name(name) == Some(CompanionExt::Subtitle) {
                                let path_str = strip_windows_verbatim(&p.to_string_lossy());
                                loose_files.insert(
                                    name.to_ascii_lowercase(),
                                    (name.to_string(), path_str),
                                );
                            }
                        }
                        if !loose_files.is_empty() {
                            collector.scopes.push(SearchScope::Dir(DirScope {
                                origin_label: "current folder".to_string(),
                                files: loose_files,
                                ordered_hvas: Vec::new(),
                                ordered_vpls: Vec::new(),
                            }));
                        }
                    }
                }
            }

            // Next check the video's own MIX archive (current nested window, sub-MIXes, and parent MIXes).
            let own_mix_label = Path::new(root_path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "current MIX".to_string());
            collector.add_mix_location(
                root_path,
                nested_chain,
                &own_mix_label,
                "parent MIX",
                true,
            );

            // Finally scan sibling .mix / .mmx / .yro archives in the same folder (dedup skips own MIX).
            if let Some(dir) = parent_dir {
                collector.add_directory(dir, "current folder", None);
            }
        }
        MediaTarget::BagEntry { .. } | MediaTarget::BuiltinPalette { .. } => return Vec::new(),
    }

    let mut results: Vec<DiscoveredCompanion> = Vec::new();
    let mut seen_targets: HashSet<String> = HashSet::new();

    for scope in &collector.scopes {
        match scope {
            SearchScope::Dir(d) => {
                for &cand in CANDIDATE_NAMES {
                    if let Some((orig_name, full_path)) = d.files.get(cand) {
                        let item = DiscoveredCompanion {
                            name: orig_name.clone(),
                            origin_label: d.origin_label.clone(),
                            target: MediaTarget::Disk {
                                path: full_path.clone(),
                            },
                        };
                        if seen_targets.insert(target_dedup_key(&item.target)) {
                            results.push(item);
                        }
                    }
                }
            }
            SearchScope::Mix(m) => {
                for &cand in CANDIDATE_NAMES {
                    if let Some((entry_id, entry_name)) =
                        m.window.lookup(cand, CompanionExt::Subtitle)
                    {
                        let item = DiscoveredCompanion {
                            name: entry_name.clone(),
                            origin_label: m.origin_label.clone(),
                            target: MediaTarget::MixEntry {
                                root_path: m.root_path.clone(),
                                nested_chain: m.window.nested_chain.clone(),
                                entry_id,
                                entry_name,
                            },
                        };
                        if seen_targets.insert(target_dedup_key(&item.target)) {
                            results.push(item);
                        }
                    }
                }
            }
        }
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::lmd::build_lmd;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "ame_companion_test_{}_{}_{}",
                std::process::id(),
                tag,
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp test dir");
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

    /// Writes a minimal valid unencrypted Extended TS MIX archive (with optional embedded LMD).
    fn build_ts_mix_bytes(entries: &[(&str, &[u8])], include_lmd: bool) -> Vec<u8> {
        let mut items: Vec<(u32, Vec<u8>)> = entries
            .iter()
            .map(|(name, data)| (compute_id_ts(name), data.to_vec()))
            .collect();

        if include_lmd {
            let names: Vec<String> = entries.iter().map(|(n, _)| (*n).to_string()).collect();
            let lmd_bytes = build_lmd(MixGame::Ra2, &names);
            items.push((crate::mix::hash::LMD_ID_TS, lmd_bytes));
        }

        // Westwood MIX index must be sorted ascending by signed i32 entry ID.
        items.sort_by_key(|(id, _)| *id as i32);

        let mut body = Vec::new();
        let mut index = Vec::with_capacity(items.len() * 12);
        for (id, data) in &items {
            let offset = body.len() as u32;
            let size = data.len() as u32;
            index.extend_from_slice(&id.to_le_bytes());
            index.extend_from_slice(&offset.to_le_bytes());
            index.extend_from_slice(&size.to_le_bytes());
            body.extend_from_slice(data);
        }

        let mut out = Vec::with_capacity(10 + index.len() + body.len());
        out.extend_from_slice(&0u32.to_le_bytes()); // extended marker + flags = 0
        out.extend_from_slice(&(items.len() as u16).to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&index);
        out.extend_from_slice(&body);
        out
    }

    fn write_bytes(path: &Path, bytes: &[u8]) {
        let mut f = File::create(path).expect("create test file");
        f.write_all(bytes).expect("write test file");
    }

    #[test]
    fn classify_vxl_stem_covers_all_suffixes_and_never_recurses() {
        // Bodies & edge cases
        assert_eq!(
            classify_vxl_stem("apoc.vxl"),
            ("apoc".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("APOC.VXL"),
            ("apoc".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("dir/sub/mtnk.vxl"),
            ("mtnk".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("tur.vxl"),
            ("tur".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("barl.vxl"),
            ("barl".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("rot.vxl"),
            ("rot".into(), VxlPartRole::Body)
        );
        assert_eq!(classify_vxl_stem("w.vxl"), ("w".into(), VxlPartRole::Body));
        assert_eq!(
            classify_vxl_stem("aw.vxl"),
            ("aw".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("tur1.vxl"),
            ("tur1".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("barl_a.vxl"),
            ("barl_a".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("apoctur0.vxl"),
            ("apoctur0".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("apoctur_e.vxl"),
            ("apoctur_e".into(), VxlPartRole::Body)
        );
        assert_eq!(
            classify_vxl_stem("0x12345678.vxl"),
            ("0x12345678".into(), VxlPartRole::Body)
        );
        assert_eq!(classify_vxl_stem(""), ("".into(), VxlPartRole::Body));

        // Turrets
        assert_eq!(
            classify_vxl_stem("apoctur.vxl"),
            ("apoc".into(), VxlPartRole::Turret)
        );
        for n in 1..=9 {
            assert_eq!(
                classify_vxl_stem(&format!("apoctur{n}.vxl")),
                ("apoc".into(), VxlPartRole::Turret)
            );
        }
        for ch in ['a', 'b', 'c', 'd'] {
            assert_eq!(
                classify_vxl_stem(&format!("APOCTUR_{ch}.VXL")),
                ("apoc".into(), VxlPartRole::Turret)
            );
        }

        // Barrels
        assert_eq!(
            classify_vxl_stem("apocbarl.vxl"),
            ("apoc".into(), VxlPartRole::Barrel)
        );
        for n in 1..=9 {
            assert_eq!(
                classify_vxl_stem(&format!("apocbarl{n}.vxl")),
                ("apoc".into(), VxlPartRole::Barrel)
            );
        }
        for ch in ['a', 'b', 'c', 'd'] {
            assert_eq!(
                classify_vxl_stem(&format!("apocbarl_{ch}.vxl")),
                ("apoc".into(), VxlPartRole::Barrel)
            );
        }

        // Rotor & damaged
        assert_eq!(
            classify_vxl_stem("orcarot.vxl"),
            ("orca".into(), VxlPartRole::Other)
        );
        assert_eq!(
            classify_vxl_stem("apocw.vxl"),
            ("apoc".into(), VxlPartRole::Damaged)
        );
        assert_eq!(
            classify_vxl_stem("v3w.vxl"),
            ("v3".into(), VxlPartRole::Damaged)
        );

        // Non-recursive: strips at most one suffix
        assert_eq!(
            classify_vxl_stem("apocturtur.vxl"),
            ("apoctur".into(), VxlPartRole::Turret)
        );
        assert_eq!(
            classify_vxl_stem("apocbarlbarl.vxl"),
            ("apocbarl".into(), VxlPartRole::Barrel)
        );
        assert_eq!(
            classify_vxl_stem("apocturw.vxl"),
            ("apoctur".into(), VxlPartRole::Damaged)
        );
    }

    #[test]
    fn mix_archive_priority_orders_overlays_before_core_before_other() {
        let mut names = vec![
            "custom.mix",
            "ra2md.mix",
            "expandmd01.mix",
            "tibsun.mix",
            "ecache01.mix",
        ];
        names.sort_by(|a, b| compare_mix_names(a, b));
        assert_eq!(
            names,
            vec![
                "ecache01.mix",
                "expandmd01.mix",
                "ra2md.mix",
                "tibsun.mix",
                "custom.mix"
            ]
        );
    }

    #[test]
    fn discover_loose_dir_assembly_reverse_open_and_hva_pairing() {
        let tmp = TempDirGuard::new("loose");
        let dir = tmp.path();

        for name in [
            "tank.vxl",
            "tank.hva",
            "tanktur.vxl",
            "tanktur.hva",
            "tanktur2.vxl",
            "tanktur_a.vxl",
            "tankbarl.vxl",
            "tankbarl.hva",
            "tankbarl_b.vxl",
            "tankrot.vxl",
            "tankw.vxl",
            "tankw.hva",
            "tankturtur.vxl", // decoy to verify sub-part open NEVER recurses
            "voxels.vpl",
            "alt.vpl",
            "orphan.hva",
        ] {
            write_bytes(&dir.join(name), b"Voxel Animation\0dummy");
        }

        let loc = Location::Dir {
            path: dir.to_string_lossy().into_owned(),
        };
        let tank_target = MediaTarget::Disk {
            path: dir.join("tank.vxl").to_string_lossy().into_owned(),
        };

        let disc = discover_vxl_assembly(&tank_target, &loc, None, None, &[], false);
        assert_eq!(disc.primary_role, VxlPartRole::Body);
        assert_eq!(disc.base_stem, "tank");
        assert!(disc.parent_body.is_none());

        let part_names: Vec<&str> = disc.parts.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(
            part_names,
            vec![
                "tank.vxl",
                "tanktur.vxl",
                "tanktur2.vxl",
                "tanktur_a.vxl",
                "tankbarl.vxl",
                "tankbarl_b.vxl",
                "tankrot.vxl",
                "tankw.vxl",
            ]
        );
        // Only damaged variant defaults to hidden.
        for p in &disc.parts {
            assert_eq!(p.default_visible, p.role != VxlPartRole::Damaged);
        }
        assert_eq!(
            disc.parts[0].hva.as_ref().map(|h| h.name.as_str()),
            Some("tank.hva")
        );
        assert_eq!(
            disc.parts[1].hva.as_ref().map(|h| h.name.as_str()),
            Some("tanktur.hva")
        );
        assert!(disc.parts[2].hva.is_none());
        assert_eq!(
            disc.default_vpl.as_ref().map(|v| v.name.as_str()),
            Some("voxels.vpl")
        );
        assert_eq!(disc.available_vpls.len(), 2);

        // Reverse open: isolated sub-part with parent_body hint and zero recursion.
        let tur_target = MediaTarget::Disk {
            path: dir.join("tanktur.vxl").to_string_lossy().into_owned(),
        };
        let iso = discover_vxl_assembly(&tur_target, &loc, None, None, &[], false);
        assert_eq!(iso.primary_role, VxlPartRole::Turret);
        assert_eq!(
            iso.parent_body.as_ref().map(|b| b.name.as_str()),
            Some("tank.vxl")
        );
        assert_eq!(iso.parts.len(), 1);
        assert_eq!(iso.parts[0].name, "tanktur.vxl");
        assert_eq!(
            iso.parts[0].hva.as_ref().map(|h| h.name.as_str()),
            Some("tanktur.hva")
        );

        // Reverse open with include_parent_body = true assembles the entire unit,
        // keeping only the opened sub-part visible and reference parts unchecked by default.
        let full = discover_vxl_assembly(&tur_target, &loc, None, None, &[], true);
        assert_eq!(full.parts.len(), 8);
        assert_eq!(full.parts[0].name, "tank.vxl");
        assert_eq!(full.parts[0].role, VxlPartRole::Body);
        for p in &full.parts {
            assert_eq!(p.default_visible, p.name == "tanktur.vxl");
        }

        // Opening damaged variant with include_parent_body = true keeps damaged part visible.
        let dmg_target = MediaTarget::Disk {
            path: dir.join("tankw.vxl").to_string_lossy().into_owned(),
        };
        let dmg_full = discover_vxl_assembly(&dmg_target, &loc, None, None, &[], true);
        let dmg_part = dmg_full
            .parts
            .iter()
            .find(|p| p.name == "tankw.vxl")
            .unwrap();
        assert!(dmg_part.default_visible);

        // Reverse HVA -> VXL lookup.
        let tur_hva = MediaTarget::Disk {
            path: dir.join("tanktur.hva").to_string_lossy().into_owned(),
        };
        assert_eq!(
            find_vxl_for_hva(&tur_hva, &loc, None, None, &[]).map(|c| c.name),
            Some("tanktur.vxl".to_string())
        );
        let orphan_hva = MediaTarget::Disk {
            path: dir.join("orphan.hva").to_string_lossy().into_owned(),
        };
        assert!(find_vxl_for_hva(&orphan_hva, &loc, None, None, &[]).is_none());
    }

    #[test]
    fn discover_across_nested_sibling_hash_only_partner_and_profile_mixes() {
        clear_companion_discovery_cache();
        let main_tmp = TempDirGuard::new("mix_main");
        let partner_tmp = TempDirGuard::new("mix_partner");
        let profile_tmp = TempDirGuard::new("mix_profile");
        let extra_tmp = TempDirGuard::new("mix_extra");

        // Nested sub.mix containing custom unit body + HVA (with LMD for mech.vxl only).
        let sub_mix = build_ts_mix_bytes(
            &[
                ("zxmech.vxl", b"Voxel Animation\0body"),
                ("zxmech.hva", b"hva_body_data"),
            ],
            false, // hash-only!
        );
        // Sibling nested local.mix containing hash-only voxels.vpl (NO LMD).
        let local_mix = build_ts_mix_bytes(&[("voxels.vpl", b"vpl_lookup_payload")], false);
        // Root container.mix has LMD naming the two nested MIX archives.
        let container_mix =
            build_ts_mix_bytes(&[("sub.mix", &sub_mix), ("local.mix", &local_mix)], true);
        let container_path = main_tmp.path().join("container.mix");
        write_bytes(&container_path, &container_mix);

        // High-priority overlay sibling expand01.mix (hash-only!) providing turret + HVA.
        let expand_mix = build_ts_mix_bytes(
            &[
                ("zxmechtur.vxl", b"Voxel Animation\0tur_overlay"),
                ("zxmechtur.hva", b"hva_tur_overlay"),
            ],
            false,
        );
        write_bytes(&main_tmp.path().join("expand01.mix"), &expand_mix);

        // Lower-priority custom.mix containing an older turret that MUST be shadowed by expand01.mix.
        let older_mix = build_ts_mix_bytes(&[("zxmechtur.vxl", b"Voxel Animation\0tur_old")], true);
        write_bytes(&main_tmp.path().join("custom.mix"), &older_mix);

        // Partner pane loose barrel + HVA.
        write_bytes(&partner_tmp.path().join("zxmechbarl.vxl"), b"barl");
        write_bytes(&partner_tmp.path().join("zxmechbarl.hva"), b"barl_hva");

        // Profile loose damaged variant.
        write_bytes(&profile_tmp.path().join("zxmechw.vxl"), b"wreck");

        // Extra profile loose rotor.
        write_bytes(&extra_tmp.path().join("zxmechrot.vxl"), b"rotor");

        let sub_step = NestedMixStep {
            id: compute_id_ts("sub.mix"),
            name: "sub.mix".to_string(),
        };
        let root_str = container_path.to_string_lossy().into_owned();
        let loc = Location::Mix {
            root_path: root_str.clone(),
            nested_chain: vec![sub_step.clone()],
        };
        let partner_loc = Location::Dir {
            path: partner_tmp.path().to_string_lossy().into_owned(),
        };
        let target = MediaTarget::MixEntry {
            root_path: root_str.clone(),
            nested_chain: vec![sub_step.clone()],
            entry_id: compute_id_ts("zxmech.vxl"),
            entry_name: "zxmech.vxl".to_string(),
        };
        let extras = vec![("ModPack".to_string(), extra_tmp.path().to_path_buf())];

        let disc = discover_vxl_assembly(
            &target,
            &loc,
            Some(&partner_loc),
            Some(profile_tmp.path()),
            &extras,
            false,
        );

        let names: Vec<&str> = disc.parts.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "zxmech.vxl",
                "zxmechtur.vxl",
                "zxmechbarl.vxl",
                "zxmechrot.vxl",
                "zxmechw.vxl",
            ]
        );

        // Turret must come from expand01.mix (overlay beats custom.mix).
        assert_eq!(disc.parts[1].origin_label, "expand01.mix");
        assert_eq!(
            disc.parts[1].hva.as_ref().map(|h| h.origin_label.as_str()),
            Some("expand01.mix")
        );
        // Body HVA matched inside hash-only nested sub.mix.
        assert_eq!(
            disc.parts[0].hva.as_ref().map(|h| h.name.as_str()),
            Some("zxmech.hva")
        );
        // Barrel from partner, rotor from extra profile, wreck from profile.
        assert_eq!(disc.parts[2].origin_label, "partner folder");
        assert_eq!(disc.parts[3].origin_label, "ModPack folder");
        assert_eq!(disc.parts[4].origin_label, "profile folder");
        assert!(!disc.parts[4].default_visible);

        // voxels.vpl discovered from sibling nested local.mix via hash probe!
        let vpl = disc
            .default_vpl
            .expect("expected voxels.vpl from local.mix");
        assert_eq!(vpl.name, "voxels.vpl");
        assert!(vpl.origin_label.contains("local.mix"));
        assert!(disc.available_vpls.iter().any(|v| v.name == "voxels.vpl"));

        // Reverse HVA -> VXL lookup inside hash-only nested MIX.
        let hva_target = MediaTarget::MixEntry {
            root_path: root_str,
            nested_chain: vec![sub_step],
            entry_id: compute_id_ts("zxmech.hva"),
            entry_name: "zxmech.hva".to_string(),
        };
        let found_vxl = find_vxl_for_hva(&hva_target, &loc, None, None, &[])
            .expect("expected reverse VXL match");
        assert_eq!(found_vxl.name, "zxmech.vxl");

        // Cache invalidation: rewriting custom.mix with a new size reveals zxmechtur2.vxl.
        let updated_mix = build_ts_mix_bytes(
            &[
                ("zxmechtur.vxl", b"Voxel Animation\0tur_old"),
                (
                    "zxmechtur2.vxl",
                    b"Voxel Animation\0tur_second_longer_payload",
                ),
            ],
            true,
        );
        write_bytes(&main_tmp.path().join("custom.mix"), &updated_mix);
        let disc2 = discover_vxl_assembly(&target, &loc, None, None, &[], false);
        assert!(disc2.parts.iter().any(|p| p.name == "zxmechtur2.vxl"));
    }

    #[test]
    fn discover_turret_offset_from_loose_and_mix_art_ini() {
        clear_companion_discovery_cache();
        let tmp = TempDirGuard::new("art_turret_offset");

        let art_mix = build_ts_mix_bytes(
            &[(
                "artmd.ini",
                b"[HTNK]\r\nVoxel=yes\r\nTurretOffset=-36 ; rear turret\r\n[FV]\r\nTurretOffset=40,0,0\r\n[CUSTOM]:[HTNK]\r\nImage=SREF\r\nTurretOffset=24\r\n",
            )],
            true,
        );
        write_bytes(&tmp.path().join("localmd.mix"), &art_mix);
        write_bytes(&tmp.path().join("htnktur.vxl"), b"Voxel Animation\0");
        write_bytes(&tmp.path().join("sref.hva"), b"hva_bytes");

        let loc = Location::Dir {
            path: tmp.path().to_string_lossy().into_owned(),
        };
        let htnk_tur = MediaTarget::Disk {
            path: tmp.path().join("htnktur.vxl").to_string_lossy().into_owned(),
        };
        let found = discover_turret_offset(&htnk_tur, &loc, None, None, &[], false)
            .expect("expected TurretOffset from localmd.mix/artmd.ini");
        assert_eq!(found.offset_leptons, -36);
        assert_eq!(found.section_name, "HTNK");
        assert_eq!(found.source_name, "artmd.ini");

        // Fallback match via Image=SREF from HVA target
        let sref_hva = MediaTarget::Disk {
            path: tmp.path().join("sref.hva").to_string_lossy().into_owned(),
        };
        let found_img = discover_turret_offset(&sref_hva, &loc, None, None, &[], false)
            .expect("expected Image= fallback match");
        assert_eq!(found_img.offset_leptons, 24);
        assert_eq!(found_img.section_name, "CUSTOM");

        // Loose artmd.ini in the same folder overrides localmd.mix
        write_bytes(&tmp.path().join("artmd.ini"), b"[HTNK]\nTurretOffset=64\n");
        let overridden = discover_turret_offset(&htnk_tur, &loc, None, None, &[], false)
            .expect("expected loose artmd.ini override");
        assert_eq!(overridden.offset_leptons, 64);
    }
}
