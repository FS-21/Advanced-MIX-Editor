use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::config::{
    PipPlacement, SavedTabSession, SavedWindowSession, SessionState, WindowGeometry,
};
use crate::error::{AmeError, AmeResult};
use crate::media::hva::HvaDocument;
use crate::media::map::MapDocument;
use crate::media::shp::{ShpDocument, ShpFrame};
use crate::media::tmp::TmpDocument;
use crate::media::video::demux::VideoDemuxer;
use crate::media::video::VideoSessionDecoder;
use crate::media::vxl::{VxlAoMode, VxlAoQuality, VxlDiagnostic, VxlDocument, VxlSectionTransferItem};
use crate::media::MediaTarget;
use crate::mix::companion::DiscoveredCompanion;
use crate::mix::Location;

/// Live tracked normal bounds and maximize flag for an open `pip-*` window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipLiveGeometry {
    pub logical_w: u32,
    pub logical_h: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
    pub dirty: bool,
}

/// Queued per-category PiP geometry awaiting persistence to `Advanced-MIX-Editor.ini`.
#[derive(Debug, Clone)]
pub struct PendingPipGeometry {
    pub category: String,
    pub size: [u32; 2],
    pub placement: PipPlacement,
    pub seq: u64,
}

/// Event name emitted whenever a watched folder or MIX archive becomes stale.
pub const EVENT_LOCATION_STALE: &str = "ame://location-stale";

/// Event name emitted when AME moves/removes specific entries from a folder, MIX, or BAG
/// so every open tab and window can remove those rows in-place without reload flicker.
pub const EVENT_ITEMS_REMOVED: &str = "ame://items-removed";

/// Maximum concurrent decoded video sessions retained in RAM (oldest evicted on overflow).
const MAX_VIDEO_SESSIONS: usize = 4;
/// Maximum active `amemedia://` streaming tokens retained at once.
const MAX_MEDIA_STREAM_TOKENS: usize = 32;
/// Maximum concurrent SHP editing/viewing sessions retained in RAM (oldest evicted on overflow).
const MAX_SHP_SESSIONS: usize = 6;
/// Maximum aggregate pixel-storage bytes across cached SHP sessions before LRU eviction.
const MAX_SHP_TOTAL_BYTES: usize = 512 * 1024 * 1024;
/// Maximum concurrent VXL assembly sessions retained in RAM (oldest evicted on overflow).
const MAX_VXL_SESSIONS: usize = 6;
/// Maximum aggregate bytes across cached VXL assembly sessions before LRU eviction.
const MAX_VXL_TOTAL_BYTES: usize = 256 * 1024 * 1024;
/// Maximum concurrent TMP terrain sessions retained in RAM (oldest evicted on overflow).
const MAX_TMP_SESSIONS: usize = 8;
/// Maximum aggregate bytes across cached TMP terrain sessions before LRU eviction.
const MAX_TMP_TOTAL_BYTES: usize = 128 * 1024 * 1024;
/// Maximum undo/redo snapshots retained per TMP terrain session.
pub const MAX_TMP_UNDO_DEPTH: usize = 30;
/// Maximum concurrent isometric map sessions retained in RAM (oldest evicted on overflow).
const MAX_MAP_SESSIONS: usize = 4;
/// Maximum aggregate bytes across cached map sessions before LRU eviction.
const MAX_MAP_TOTAL_BYTES: usize = 128 * 1024 * 1024;
/// Maximum concurrent VXL frame capture buffers retained in RAM.
const MAX_VXL_CAPTURES: usize = 2;
/// Maximum aggregate bytes across active VXL frame capture buffers.
pub const MAX_VXL_CAPTURE_TOTAL_BYTES: usize = 256 * 1024 * 1024;
/// Maximum undo/redo snapshots retained per small SHP session (`<= 16 MiB`).
pub const MAX_SHP_UNDO_DEPTH: usize = 20;

const SHP_UNDO_TIER_SMALL: usize = 16 * 1024 * 1024;
const SHP_UNDO_TIER_MEDIUM: usize = 64 * 1024 * 1024;
const SHP_UNDO_TIER_LARGE: usize = 256 * 1024 * 1024;

/// Computes the memory-adaptive undo/redo snapshot cap from compact document pixel bytes.
pub fn shp_undo_depth_for_bytes(bytes: usize) -> usize {
    if bytes <= SHP_UNDO_TIER_SMALL {
        MAX_SHP_UNDO_DEPTH
    } else if bytes <= SHP_UNDO_TIER_MEDIUM {
        8
    } else if bytes <= SHP_UNDO_TIER_LARGE {
        3
    } else {
        1
    }
}

#[cfg(test)]
fn evict_video_sessions_lru<T>(
    map: &mut HashMap<String, (T, u64)>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    keep_key: Option<&str>,
) {
    while map.len() > max_sessions {
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, (_, seq))| *seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

fn evict_video_entries_lru(
    map: &mut HashMap<String, VideoSessionEntry>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    keep_key: Option<&str>,
) {
    while map.len() > max_sessions {
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

fn evict_shp_sessions_lru(
    map: &mut HashMap<String, ShpSessionEntry>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    max_total_bytes: usize,
    keep_key: Option<&str>,
) {
    loop {
        let total_bytes = map.values().fold(0usize, |acc, entry| {
            let bytes = match entry.session.lock() {
                Ok(g) => g.total_storage_bytes(),
                Err(e) => e.into_inner().total_storage_bytes(),
            };
            acc.saturating_add(bytes)
        });
        let over_count = map.len() > max_sessions;
        let over_budget = map.len() > 1 && total_bytes > max_total_bytes;
        if !over_count && !over_budget {
            break;
        }
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

pub struct VideoSessionEntry {
    pub decoder: Arc<Mutex<VideoSessionDecoder>>,
    pub last_used_seq: u64,
}

pub struct ShpSession {
    pub doc: ShpDocument,
    pub file_size: u64,
    pub file_name: String,
    pub source_location_key: Option<String>,
    pub game_hint: Option<String>,
    pub embedded_palette: Option<Vec<[u8; 3]>>,
    pub undo_stack: Vec<ShpDocument>,
    pub redo_stack: Vec<ShpDocument>,
}

impl ShpSession {
    pub fn adaptive_undo_depth(&self) -> usize {
        shp_undo_depth_for_bytes(self.doc.storage_bytes())
    }

    pub fn total_storage_bytes(&self) -> usize {
        let undo_bytes = self
            .undo_stack
            .iter()
            .fold(0usize, |acc, d| acc.saturating_add(d.storage_bytes()));
        let redo_bytes = self
            .redo_stack
            .iter()
            .fold(0usize, |acc, d| acc.saturating_add(d.storage_bytes()));
        self.doc
            .storage_bytes()
            .saturating_add(undo_bytes)
            .saturating_add(redo_bytes)
    }

    pub fn push_undo(&mut self) {
        let max_depth = self.adaptive_undo_depth();
        self.undo_stack.push(self.doc.clone());
        if self.undo_stack.len() > max_depth {
            let excess = self.undo_stack.len() - max_depth;
            self.undo_stack.drain(0..excess);
        }
        self.redo_stack.clear();
    }

    pub fn undo(&mut self) -> bool {
        if let Some(prev) = self.undo_stack.pop() {
            let max_depth = self.adaptive_undo_depth();
            self.redo_stack.push(self.doc.clone());
            if self.redo_stack.len() > max_depth {
                let excess = self.redo_stack.len() - max_depth;
                self.redo_stack.drain(0..excess);
            }
            self.doc = prev;
            true
        } else {
            false
        }
    }

    pub fn redo(&mut self) -> bool {
        if let Some(next) = self.redo_stack.pop() {
            let max_depth = self.adaptive_undo_depth();
            self.undo_stack.push(self.doc.clone());
            if self.undo_stack.len() > max_depth {
                let excess = self.undo_stack.len() - max_depth;
                self.undo_stack.drain(0..excess);
            }
            self.doc = next;
            true
        } else {
            false
        }
    }
}

pub struct ShpSessionEntry {
    pub session: Arc<Mutex<ShpSession>>,
    pub last_used_seq: u64,
}

#[derive(Debug, Clone)]
pub struct ShpClipboardPayload {
    pub width: u16,
    pub height: u16,
    pub source_palette_rgb8: [[u8; 3]; 256],
    pub source_name: String,
    pub frames: Vec<ShpFrame>,
    pub shadow_frames: Option<Vec<ShpFrame>>,
}

#[derive(Debug, Clone)]
pub struct VxlSectionClipboardPayload {
    pub source_name: String,
    pub source_normal_type: u8,
    pub items: Vec<VxlSectionTransferItem>,
}

pub struct VxlSessionPart {
    pub role: String,
    pub name: String,
    pub origin_label: String,
    pub target: MediaTarget,
    pub default_visible: bool,
    pub file_size: u64,
    pub doc: VxlDocument,
    pub hva: Option<HvaDocument>,
    pub hva_meta: Option<DiscoveredCompanion>,
    pub cached_mesh: Option<(VxlAoMode, VxlAoQuality, Vec<u8>)>,
}

impl VxlSessionPart {
    pub fn storage_bytes(&self) -> usize {
        let hva_bytes = self.hva.as_ref().map_or(0, HvaDocument::storage_bytes);
        let mesh_bytes = self.cached_mesh.as_ref().map_or(0, |(_, _, b)| b.len());
        self.doc
            .storage_bytes()
            .saturating_add(hva_bytes)
            .saturating_add(mesh_bytes)
    }
}

pub struct VxlSession {
    pub parts: Vec<VxlSessionPart>,
    pub load_diagnostics: Vec<VxlDiagnostic>,
}

impl VxlSession {
    pub fn total_storage_bytes(&self) -> usize {
        self.parts
            .iter()
            .fold(0usize, |acc, p| acc.saturating_add(p.storage_bytes()))
    }
}

pub struct VxlSessionEntry {
    pub session: Arc<Mutex<VxlSession>>,
    pub last_used_seq: u64,
}

/// Active TMP terrain viewing/editing session with bounded undo/redo history and revision-based dirty tracking.
pub struct TmpSession {
    pub doc: TmpDocument,
    pub file_name: String,
    pub file_size: u64,
    pub source_location_key: Option<String>,
    pub undo_stack: Vec<(TmpDocument, u64)>,
    pub redo_stack: Vec<(TmpDocument, u64)>,
    pub revision: u64,
    pub saved_revision: Option<u64>,
    next_revision: u64,
}

impl TmpSession {
    pub fn new(
        doc: TmpDocument,
        file_name: String,
        file_size: u64,
        source_location_key: Option<String>,
    ) -> Self {
        Self {
            doc,
            file_name,
            file_size,
            source_location_key,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            revision: 0,
            saved_revision: Some(0),
            next_revision: 0,
        }
    }

    pub fn is_dirty(&self) -> bool {
        self.saved_revision != Some(self.revision)
    }

    pub fn mark_saved_revision(
        &mut self,
        saved_rev: u64,
        saved_file_name: String,
        saved_file_size: u64,
    ) {
        self.saved_revision = Some(saved_rev);
        self.file_name = saved_file_name;
        self.file_size = saved_file_size;
    }

    pub fn total_storage_bytes(&self) -> usize {
        let mut total = self.doc.storage_bytes();
        for (snap, _) in &self.undo_stack {
            total = total.saturating_add(snap.storage_bytes());
        }
        for (snap, _) in &self.redo_stack {
            total = total.saturating_add(snap.storage_bytes());
        }
        total
    }

    pub fn push_undo_snapshot(&mut self, previous_doc: TmpDocument) {
        if let Some(saved_rev) = self.saved_revision {
            if self.redo_stack.iter().any(|(_, r)| *r == saved_rev) {
                self.saved_revision = None;
            }
        }
        self.redo_stack.clear();
        self.undo_stack.push((previous_doc, self.revision));
        if self.undo_stack.len() > MAX_TMP_UNDO_DEPTH {
            let excess = self.undo_stack.len() - MAX_TMP_UNDO_DEPTH;
            self.undo_stack.drain(0..excess);
        }
        self.next_revision = self.next_revision.saturating_add(1);
        self.revision = self.next_revision;
    }

    pub fn undo(&mut self) -> bool {
        if let Some((prev_doc, prev_rev)) = self.undo_stack.pop() {
            let cur_doc = std::mem::replace(&mut self.doc, prev_doc);
            let cur_rev = self.revision;
            self.revision = prev_rev;
            self.redo_stack.push((cur_doc, cur_rev));
            if self.redo_stack.len() > MAX_TMP_UNDO_DEPTH {
                let excess = self.redo_stack.len() - MAX_TMP_UNDO_DEPTH;
                self.redo_stack.drain(0..excess);
            }
            true
        } else {
            false
        }
    }

    pub fn redo(&mut self) -> bool {
        if let Some((next_doc, next_rev)) = self.redo_stack.pop() {
            let cur_doc = std::mem::replace(&mut self.doc, next_doc);
            let cur_rev = self.revision;
            self.revision = next_rev;
            self.undo_stack.push((cur_doc, cur_rev));
            if self.undo_stack.len() > MAX_TMP_UNDO_DEPTH {
                let excess = self.undo_stack.len() - MAX_TMP_UNDO_DEPTH;
                self.undo_stack.drain(0..excess);
            }
            true
        } else {
            false
        }
    }
}

pub struct TmpSessionEntry {
    pub session: Arc<Mutex<TmpSession>>,
    pub last_used_seq: u64,
}

/// Active isometric map inspector session holding the parsed document and lossless raw bytes.
pub struct MapSession {
    pub doc: Arc<MapDocument>,
    pub raw_bytes: Arc<Vec<u8>>,
    pub target: MediaTarget,
    pub location: Option<Location>,
    pub source_location_key: Option<String>,
}

impl MapSession {
    pub fn new(
        doc: MapDocument,
        raw_bytes: Vec<u8>,
        target: MediaTarget,
        location: Option<Location>,
        source_location_key: Option<String>,
    ) -> Self {
        Self {
            doc: Arc::new(doc),
            raw_bytes: Arc::new(raw_bytes),
            target,
            location,
            source_location_key,
        }
    }

    pub fn total_storage_bytes(&self) -> usize {
        self.doc
            .storage_bytes()
            .saturating_add(self.raw_bytes.len())
    }
}

pub struct MapSessionEntry {
    pub session: Arc<Mutex<MapSession>>,
    pub last_used_seq: u64,
}

pub struct VxlCaptureFrame {
    pub rgba: Vec<u8>,
    pub shadow_alpha: Option<Vec<u8>>,
}

impl VxlCaptureFrame {
    pub fn storage_bytes(&self) -> usize {
        self.rgba
            .len()
            .saturating_add(self.shadow_alpha.as_ref().map_or(0, Vec::len))
    }
}

pub struct VxlCaptureBuffer {
    pub width: u32,
    pub height: u32,
    pub expected_frames: u32,
    pub frames: Vec<Option<VxlCaptureFrame>>,
}

impl VxlCaptureBuffer {
    pub fn storage_bytes(&self) -> usize {
        self.frames.iter().fold(0usize, |acc, slot| {
            acc.saturating_add(slot.as_ref().map_or(0, VxlCaptureFrame::storage_bytes))
        })
    }

    pub fn stored_count(&self) -> u32 {
        self.frames.iter().filter(|f| f.is_some()).count() as u32
    }
}

pub struct VxlCaptureEntry {
    pub buffer: Arc<Mutex<VxlCaptureBuffer>>,
    pub last_used_seq: u64,
}

fn evict_vxl_sessions_lru(
    map: &mut HashMap<String, VxlSessionEntry>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    max_total_bytes: usize,
    keep_key: Option<&str>,
) {
    loop {
        let total_bytes = map.values().fold(0usize, |acc, entry| {
            let bytes = match entry.session.lock() {
                Ok(g) => g.total_storage_bytes(),
                Err(e) => e.into_inner().total_storage_bytes(),
            };
            acc.saturating_add(bytes)
        });
        let over_count = map.len() > max_sessions;
        let over_budget = map.len() > 1 && total_bytes > max_total_bytes;
        if !over_count && !over_budget {
            break;
        }
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

fn evict_tmp_sessions_lru(
    map: &mut HashMap<String, TmpSessionEntry>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    max_total_bytes: usize,
    keep_key: Option<&str>,
) {
    loop {
        let total_bytes = map.values().fold(0usize, |acc, entry| {
            let bytes = match entry.session.lock() {
                Ok(g) => g.total_storage_bytes(),
                Err(e) => e.into_inner().total_storage_bytes(),
            };
            acc.saturating_add(bytes)
        });
        let over_count = map.len() > max_sessions;
        let over_budget = map.len() > 1 && total_bytes > max_total_bytes;
        if !over_count && !over_budget {
            break;
        }
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

fn evict_map_sessions_lru(
    map: &mut HashMap<String, MapSessionEntry>,
    pinned: &HashSet<String>,
    max_sessions: usize,
    max_total_bytes: usize,
    keep_key: Option<&str>,
) {
    loop {
        let total_bytes = map.values().fold(0usize, |acc, entry| {
            let bytes = match entry.session.lock() {
                Ok(g) => g.total_storage_bytes(),
                Err(e) => e.into_inner().total_storage_bytes(),
            };
            acc.saturating_add(bytes)
        });
        let over_count = map.len() > max_sessions;
        let over_budget = map.len() > 1 && total_bytes > max_total_bytes;
        if !over_count && !over_budget {
            break;
        }
        if let Some(oldest_key) = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()) && Some(k.as_str()) != keep_key)
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

fn evict_vxl_captures_lru(
    map: &mut HashMap<String, VxlCaptureEntry>,
    max_captures: usize,
    max_total_bytes: usize,
) {
    loop {
        let total_bytes = map.values().fold(0usize, |acc, entry| {
            let bytes = match entry.buffer.lock() {
                Ok(g) => g.storage_bytes(),
                Err(e) => e.into_inner().storage_bytes(),
            };
            acc.saturating_add(bytes)
        });
        let over_count = map.len() > max_captures;
        let over_budget = map.len() > 1 && total_bytes > max_total_bytes;
        if !over_count && !over_budget {
            break;
        }
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
}

/// Suppresses OS file-watcher echoes caused by our own internal mutations for this window.
const INTERNAL_ECHO_SUPPRESS_MS: u64 = 700;
/// Debounces bursts of external OS watcher events for the same root key.
const WATCHER_DEBOUNCE_MS: u64 = 220;

#[derive(Debug, Clone, Default)]
pub struct WindowSummary {
    pub title: String,
    pub tab_count: usize,
    pub active_tab_title: String,
}

fn push_focus_mru(order: &mut Vec<String>, label: &str) {
    order.retain(|existing| existing != label);
    order.insert(0, label.to_string());
}

fn take_bootstrap_entry(
    payloads: &mut HashMap<String, serde_json::Value>,
    label: &str,
) -> Option<serde_json::Value> {
    payloads.remove(label)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocationStaleEvent {
    pub root_key: String,
    pub reason: String,
    pub source_pane_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemsRemovedEvent {
    pub root_key: String,
    pub container_kind: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nested_chain_ids: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bag_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idx_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_ids: Vec<u32>,
    pub generation: u64,
}

/// Strips the Windows verbatim `\\?\` prefix so UI paths stay clean and readable.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", rest));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        path.to_path_buf()
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.to_path_buf()
    }
}

/// Resolves a path cleanly (canonicalizing when it exists and stripping `\\?\`).
pub fn canonical_clean_path(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(canon) => strip_verbatim_prefix(&canon),
        Err(_) => strip_verbatim_prefix(path),
    }
}

/// Canonicalizes a path into a cross-tab root key matching frontend `locationRootKey`:
/// strip `\\?\`, replace `\` with `/`, trim trailing `/` (except `/` or `x:/`), lowercase.
pub fn normalize_root_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let cleaned = if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!("//{}", rest)
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    };

    let mut s = cleaned.replace('\\', "/");

    // Collapse redundant consecutive slashes (preserving leading // for UNC paths).
    let is_unc = s.starts_with("//");
    let body = if is_unc { &s[2..] } else { &s[..] };
    let mut collapsed = String::with_capacity(s.len());
    if is_unc {
        collapsed.push_str("//");
    }
    let mut prev_slash = false;
    for ch in body.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    s = collapsed;

    // Trim trailing slashes except root "/" or Windows drive root "C:/"
    while s.len() > 1 && s.ends_with('/') {
        let bytes = s.as_bytes();
        if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
            break;
        }
        s.pop();
    }

    // Ensure bare Windows drive "C:" becomes "c:/"
    let bytes = s.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        s.push('/');
    }

    s.to_lowercase()
}

pub fn location_root_path(loc: &Location) -> &str {
    match loc {
        Location::Dir { path } => path.as_str(),
        Location::Mix { root_path, .. } => root_path.as_str(),
        Location::Bag { parent, .. } => location_root_path(parent),
    }
}

pub fn location_root_key(loc: &Location) -> String {
    let raw = location_root_path(loc);
    let clean = canonical_clean_path(Path::new(raw));
    normalize_root_key(&clean.to_string_lossy())
}

#[derive(Debug, Clone)]
struct PaneWatchTarget {
    watched_dir: PathBuf,
    watched_dir_key: String,
    root_key: String,
    is_mix_file: bool,
}

#[derive(Default)]
struct WatchIndex {
    pane_targets: HashMap<String, PaneWatchTarget>,
    /// dir_key -> set of root_keys currently watched inside that dir (either the dir itself or specific MIX files)
    dir_to_roots: HashMap<String, Vec<(String, bool)>>,
}

impl WatchIndex {
    fn rebuild_dir_index(&mut self) {
        self.dir_to_roots.clear();
        let mut seen: HashMap<String, HashSet<(String, bool)>> = HashMap::new();
        for target in self.pane_targets.values() {
            seen.entry(target.watched_dir_key.clone())
                .or_default()
                .insert((target.root_key.clone(), target.is_mix_file));
        }
        for (dir_key, set) in seen {
            self.dir_to_roots.insert(dir_key, set.into_iter().collect());
        }
    }
}

struct WatcherInner {
    watcher: Option<RecommendedWatcher>,
    dir_refcounts: HashMap<PathBuf, usize>,
}

fn is_transient_ame_path(path: &Path) -> bool {
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        let lower = name.to_ascii_lowercase();
        if lower.contains(".ame-tmp")
            || lower.contains(".ame-bak")
            || lower.contains(".ame-write-test")
            || lower.contains(".ini.tmp.")
        {
            return true;
        }
    }
    false
}

/// Returns `true` when `label` identifies a native detached PiP host window (`pip-*`).
#[inline]
pub fn is_pip_window_label(label: &str) -> bool {
    label.starts_with("pip-")
}

/// Cached WAV PCM16 audio clip held in the internal clipboard alongside OS clipboard metadata.
#[derive(Debug, Clone)]
pub struct AudioClipboardEntry {
    pub wav_bytes: Vec<u8>,
    #[allow(dead_code)]
    pub sample_rate: u32,
    #[allow(dead_code)]
    pub channels: u16,
    #[allow(dead_code)]
    pub duration_sec: f64,
    pub temp_path: Option<PathBuf>,
    pub win_clip_seq: u32,
}

/// Live metadata record tracked for each native multi-monitor OS PiP window (`pip-*`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipWindowRecord {
    pub label: String,
    pub owner_label: String,
    pub dedupe_key: String,
    pub category: String,
    pub viewer_id: String,
    pub file_name: String,
    pub display_path: String,
    pub title: String,
    pub always_on_top: bool,
    pub dirty: bool,
    pub minimized: bool,
    pub created_seq: u64,
    #[serde(skip_serializing)]
    pub payload: serde_json::Value,
    #[serde(skip_serializing)]
    pub force_closing: bool,
}

/// Tracks which window labels currently hold eviction pins on each `(kind, session_id)`.
#[derive(Default)]
struct WindowPinTracker {
    by_window: HashMap<String, HashSet<(String, String)>>,
    holders: HashMap<(String, String), HashSet<String>>,
}

impl WindowPinTracker {
    /// Updates `window_label`'s pin on `(kind, session_id)` and returns whether any holder remains.
    fn set_pin(&mut self, window_label: &str, kind: &str, session_id: &str, pinned: bool) -> bool {
        let key = (kind.to_string(), session_id.to_string());
        if pinned {
            self.by_window
                .entry(window_label.to_string())
                .or_default()
                .insert(key.clone());
            self.holders
                .entry(key)
                .or_default()
                .insert(window_label.to_string());
            true
        } else {
            if let Some(owned) = self.by_window.get_mut(window_label) {
                owned.remove(&key);
                if owned.is_empty() {
                    self.by_window.remove(window_label);
                }
            }
            if let Some(win_set) = self.holders.get_mut(&key) {
                win_set.remove(window_label);
                if win_set.is_empty() {
                    self.holders.remove(&key);
                    return false;
                }
                return true;
            }
            false
        }
    }

    /// Releases every session pin owned by `window_label` and returns pairs with no remaining holders.
    fn release_window(&mut self, window_label: &str) -> Vec<(String, String)> {
        let Some(owned) = self.by_window.remove(window_label) else {
            return Vec::new();
        };
        let mut unpinned = Vec::new();
        for key in owned {
            if let Some(win_set) = self.holders.get_mut(&key) {
                win_set.remove(window_label);
                if win_set.is_empty() {
                    self.holders.remove(&key);
                    unpinned.push(key);
                }
            }
        }
        unpinned
    }

    /// Removes all window pin references for a closed or missing session.
    fn remove_session(&mut self, kind: &str, session_id: &str) {
        let key = (kind.to_string(), session_id.to_string());
        let Some(win_set) = self.holders.remove(&key) else {
            return;
        };
        for window_label in win_set {
            if let Some(owned) = self.by_window.get_mut(&window_label) {
                owned.remove(&key);
                if owned.is_empty() {
                    self.by_window.remove(&window_label);
                }
            }
        }
    }

    fn is_pinned(&self, kind: &str, session_id: &str) -> bool {
        self.holders
            .get(&(kind.to_string(), session_id.to_string()))
            .map(|set| !set.is_empty())
            .unwrap_or(false)
    }
}

/// Frame payload queued between the frontend video decoder and the Rust streaming encoder.
pub enum StreamedVideoFrame {
    Rgba(Vec<u8>),
    BinkYuv420 {
        y: Vec<u8>,
        u: Vec<u8>,
        v: Vec<u8>,
    },
}

impl StreamedVideoFrame {
    #[inline]
    pub fn byte_len(&self) -> usize {
        match self {
            StreamedVideoFrame::Rgba(rgba) => rgba.len(),
            StreamedVideoFrame::BinkYuv420 { y, u, v } => {
                y.len().saturating_add(u.len()).saturating_add(v.len())
            }
        }
    }
}

/// Maximum recycled per-frame RGBA buffers retained per active `VideoFrameQueue`.
const MAX_VIDEO_FREE_RGBA_BUFS: usize = 44;

thread_local! {
    static THREAD_STREAM_QUEUE: RefCell<Option<Weak<VideoFrameQueue>>> = const { RefCell::new(None) };
}

/// Binds or clears the active `VideoFrameQueue` on the current streaming consumer thread
/// so encoders can recycle consumed per-frame RGBA buffers without heap page-fault churn.
pub fn set_thread_stream_queue(queue: Option<Weak<VideoFrameQueue>>) {
    THREAD_STREAM_QUEUE.with(|slot| {
        *slot.borrow_mut() = queue;
    });
}

/// Returns a consumed RGBA frame buffer to the active thread's `VideoFrameQueue` pool if bound.
pub fn recycle_thread_stream_rgba_buf(buf: Vec<u8>) {
    if buf.capacity() == 0 {
        return;
    }
    THREAD_STREAM_QUEUE.with(|slot| {
        let upgraded = slot.borrow().as_ref().and_then(Weak::upgrade);
        if let Some(q) = upgraded {
            q.recycle_rgba_buf(buf);
        }
    });
}

struct VideoStreamQueueState {
    frames: VecDeque<(u32, StreamedVideoFrame)>,
    reorder_map: BTreeMap<u32, StreamedVideoFrame>,
    buffered_bytes: usize,
    next_push_index: u32,
    pending_ingest_jobs: usize,
    ingest_error: Option<String>,
    eof: bool,
    cancelled: bool,
    consumer_closed: bool,
}

/// Bounded in-memory frame queue with byte-budget backpressure and deadlock-free cancellation.
/// Streams HTML5 decoded frames directly into the Rust video encoder with zero temporary disk usage.
pub struct VideoFrameQueue {
    max_buffer_bytes: usize,
    frame_byte_len: usize,
    total_frames: u32,
    width: u32,
    height: u32,
    wants_bink_yuv420: bool,
    free_rgba_bufs: Mutex<Vec<Vec<u8>>>,
    state: Mutex<VideoStreamQueueState>,
    cvar: Condvar,
}

impl VideoFrameQueue {
    #[allow(dead_code)]
    pub fn new(width: u32, height: u32, total_frames: u32, max_buffer_bytes: usize) -> AmeResult<Self> {
        Self::new_with_mode(width, height, total_frames, max_buffer_bytes, false)
    }

    pub fn new_with_mode(
        width: u32,
        height: u32,
        total_frames: u32,
        max_buffer_bytes: usize,
        wants_bink_yuv420: bool,
    ) -> AmeResult<Self> {
        let frame_byte_len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|v| v.checked_mul(4))
            .ok_or_else(|| AmeError::InvalidName("Video frame dimensions overflow.".to_string()))?;
        if frame_byte_len == 0 || total_frames == 0 {
            return Err(AmeError::InvalidName(
                "Streaming video queue requires non-zero dimensions and frame count.".to_string(),
            ));
        }
        Ok(Self {
            max_buffer_bytes: max_buffer_bytes.max(frame_byte_len),
            frame_byte_len,
            total_frames,
            width,
            height,
            wants_bink_yuv420,
            free_rgba_bufs: Mutex::new(Vec::with_capacity(MAX_VIDEO_FREE_RGBA_BUFS)),
            state: Mutex::new(VideoStreamQueueState {
                frames: VecDeque::new(),
                reorder_map: BTreeMap::new(),
                buffered_bytes: 0,
                next_push_index: 0,
                pending_ingest_jobs: 0,
                ingest_error: None,
                eof: false,
                cancelled: false,
                consumer_closed: false,
            }),
            cvar: Condvar::new(),
        })
    }

    #[inline]
    pub fn wants_bink_yuv420(&self) -> bool {
        self.wants_bink_yuv420
    }

    /// Acquires a per-frame RGBA buffer of exact length `len` from the bounded recycle pool,
    /// avoiding repeated heap allocation and full-buffer memset churn when already sized.
    pub fn acquire_rgba_buf(&self, len: usize) -> Vec<u8> {
        let popped = self
            .free_rgba_bufs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop();
        if let Some(mut buf) = popped {
            if buf.len() != len {
                buf.resize(len, 0);
            }
            buf
        } else {
            vec![0u8; len]
        }
    }

    /// Returns an owned RGBA frame buffer to the bounded pool when under capacity.
    pub fn recycle_rgba_buf(&self, buf: Vec<u8>) {
        if buf.capacity() < self.frame_byte_len {
            return;
        }
        let mut pool = self
            .free_rgba_bufs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if pool.len() < MAX_VIDEO_FREE_RGBA_BUFS {
            pool.push(buf);
        }
    }

    #[inline]
    pub fn is_cancelled_or_closed(&self) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.cancelled || st.consumer_closed
    }

    /// Validates packet metadata synchronously on the loopback socket and reserves an async
    /// ingest slot so `finish_input()` and `pop_streamed_frame()` wait for trailing batches.
    pub fn begin_async_ingest(
        &self,
        start_frame_index: u32,
        frame_count: u32,
        width: u32,
        height: u32,
    ) -> AmeResult<()> {
        if width != self.width || height != self.height {
            return Err(AmeError::DecodeError(format!(
                "Streaming video frame dimensions mismatch (got {}x{}, expected {}x{}).",
                width, height, self.width, self.height
            )));
        }
        if frame_count == 0 || start_frame_index.saturating_add(frame_count) > self.total_frames {
            return Err(AmeError::DecodeError(format!(
                "Streaming frame batch {}..{} exceeds declared frame count {}.",
                start_frame_index,
                start_frame_index.saturating_add(frame_count),
                self.total_frames
            )));
        }
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.cancelled || st.consumer_closed {
            return Err(AmeError::Cancelled);
        }
        if let Some(ref msg) = st.ingest_error {
            return Err(AmeError::DecodeError(msg.clone()));
        }
        st.pending_ingest_jobs = st.pending_ingest_jobs.saturating_add(1);
        Ok(())
    }

    /// Marks completion of an async ingest batch and wakes any consumer waiting at EOF.
    pub fn end_async_ingest(&self, res: AmeResult<()>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pending_ingest_jobs = st.pending_ingest_jobs.saturating_sub(1);
        if let Err(err) = res {
            if !matches!(err, AmeError::Cancelled) && st.ingest_error.is_none() {
                st.ingest_error = Some(err.to_string());
            }
        }
        self.cvar.notify_all();
    }

    fn insert_ordered_or_stage(
        st: &mut VideoStreamQueueState,
        frame_idx: u32,
        frame: StreamedVideoFrame,
    ) -> AmeResult<()> {
        if frame_idx < st.next_push_index || st.reorder_map.contains_key(&frame_idx) {
            return Err(AmeError::DecodeError(format!(
                "Duplicate streaming video frame #{}.",
                frame_idx
            )));
        }
        let item_bytes = frame.byte_len();
        st.buffered_bytes = st.buffered_bytes.saturating_add(item_bytes);
        if frame_idx == st.next_push_index {
            st.frames.push_back((frame_idx, frame));
            st.next_push_index = st.next_push_index.saturating_add(1);
            loop {
                let next_idx = st.next_push_index;
                let Some(staged) = st.reorder_map.remove(&next_idx) else {
                    break;
                };
                st.frames.push_back((next_idx, staged));
                st.next_push_index = st.next_push_index.saturating_add(1);
            }
        } else {
            st.reorder_map.insert(frame_idx, frame);
        }
        Ok(())
    }

    fn push_single_frame(&self, frame_idx: u32, frame: StreamedVideoFrame) -> AmeResult<()> {
        let item_bytes = frame.byte_len();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.cancelled
            && !st.consumer_closed
            && !st.frames.is_empty()
            && st.buffered_bytes.saturating_add(item_bytes) > self.max_buffer_bytes
        {
            st = self.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        if st.cancelled || st.consumer_closed {
            return Err(AmeError::Cancelled);
        }
        Self::insert_ordered_or_stage(&mut st, frame_idx, frame)?;
        self.cvar.notify_all();
        Ok(())
    }

    /// Pushes pre-allocated owned RGBA frame buffers directly into the bounded queue with zero
    /// `.to_vec()` clones and minimal mutex/condvar transitions across the batch.
    pub fn push_owned_rgba_frames(
        &self,
        start_frame_index: u32,
        frames: Vec<Vec<u8>>,
    ) -> AmeResult<()> {
        if frames.is_empty() {
            return Ok(());
        }
        let frame_count = frames.len() as u32;
        if start_frame_index.saturating_add(frame_count) > self.total_frames {
            for buf in frames {
                self.recycle_rgba_buf(buf);
            }
            return Err(AmeError::DecodeError(format!(
                "Streaming frame batch {}..{} exceeds declared frame count {}.",
                start_frame_index,
                start_frame_index.saturating_add(frame_count),
                self.total_frames
            )));
        }
        for buf in &frames {
            if buf.len() != self.frame_byte_len {
                return Err(AmeError::DecodeError(format!(
                    "Streaming RGBA frame length mismatch (got {} bytes, expected {}).",
                    buf.len(),
                    self.frame_byte_len
                )));
            }
        }

        let item_bytes = self.frame_byte_len;
        let mut iter = frames.into_iter().enumerate().peekable();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while let Some(&(off, _)) = iter.peek() {
            if !st.cancelled
                && !st.consumer_closed
                && !st.frames.is_empty()
                && st.buffered_bytes.saturating_add(item_bytes) > self.max_buffer_bytes
            {
                self.cvar.notify_all();
                while !st.cancelled
                    && !st.consumer_closed
                    && !st.frames.is_empty()
                    && st.buffered_bytes.saturating_add(item_bytes) > self.max_buffer_bytes
                {
                    st = self.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
                }
            }
            if st.cancelled || st.consumer_closed {
                drop(st);
                for (_, buf) in iter {
                    self.recycle_rgba_buf(buf);
                }
                return Err(AmeError::Cancelled);
            }
            let frame_idx = start_frame_index + off as u32;
            let (_, buf) = iter.next().unwrap();
            if let Err(err) =
                Self::insert_ordered_or_stage(&mut st, frame_idx, StreamedVideoFrame::Rgba(buf))
            {
                drop(st);
                for (_, rem) in iter {
                    self.recycle_rgba_buf(rem);
                }
                return Err(err);
            }
        }
        self.cvar.notify_all();
        Ok(())
    }

    pub fn push_bink_yuv420_frame(
        &self,
        frame_idx: u32,
        width: u32,
        height: u32,
        y: Vec<u8>,
        u: Vec<u8>,
        v: Vec<u8>,
    ) -> AmeResult<()> {
        if width != self.width || height != self.height {
            return Err(AmeError::DecodeError(format!(
                "Streaming video frame dimensions mismatch (got {}x{}, expected {}x{}).",
                width, height, self.width, self.height
            )));
        }
        if frame_idx >= self.total_frames {
            return Err(AmeError::DecodeError(format!(
                "Streaming frame #{} exceeds declared frame count {}.",
                frame_idx, self.total_frames
            )));
        }
        self.push_single_frame(frame_idx, StreamedVideoFrame::BinkYuv420 { y, u, v })
    }

    pub fn push_batch(
        &self,
        start_frame_index: u32,
        frame_count: u32,
        width: u32,
        height: u32,
        rgba_payload: &[u8],
    ) -> AmeResult<()> {
        if width != self.width || height != self.height {
            return Err(AmeError::DecodeError(format!(
                "Streaming video frame dimensions mismatch (got {}x{}, expected {}x{}).",
                width, height, self.width, self.height
            )));
        }
        let expected_len = (frame_count as usize)
            .checked_mul(self.frame_byte_len)
            .ok_or_else(|| AmeError::DecodeError("Streaming batch payload size overflow.".to_string()))?;
        if rgba_payload.len() != expected_len {
            return Err(AmeError::DecodeError(format!(
                "Streaming batch payload length mismatch (got {} bytes, expected {}).",
                rgba_payload.len(),
                expected_len
            )));
        }
        if start_frame_index.saturating_add(frame_count) > self.total_frames {
            return Err(AmeError::DecodeError(format!(
                "Streaming frame batch {}..{} exceeds declared frame count {}.",
                start_frame_index,
                start_frame_index.saturating_add(frame_count),
                self.total_frames
            )));
        }

        for i in 0..(frame_count as usize) {
            let frame_idx = start_frame_index + i as u32;
            let slice_start = i * self.frame_byte_len;
            let frame_slice = &rgba_payload[slice_start..slice_start + self.frame_byte_len];
            let mut buf = self.acquire_rgba_buf(self.frame_byte_len);
            buf.copy_from_slice(frame_slice);
            self.push_single_frame(frame_idx, StreamedVideoFrame::Rgba(buf))?;
        }
        Ok(())
    }

    pub fn pop_streamed_frame(&self, expected_index: usize) -> AmeResult<StreamedVideoFrame> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.cancelled {
                return Err(AmeError::Cancelled);
            }
            if let Some((idx, frame)) = st.frames.pop_front() {
                st.buffered_bytes = st.buffered_bytes.saturating_sub(frame.byte_len());
                self.cvar.notify_all();
                if idx as usize != expected_index {
                    return Err(AmeError::DecodeError(format!(
                        "Streaming encoder expected frame #{} but received #{}.",
                        expected_index, idx
                    )));
                }
                return Ok(frame);
            }
            if let Some(ref msg) = st.ingest_error {
                return Err(AmeError::DecodeError(msg.clone()));
            }
            if st.eof && st.pending_ingest_jobs == 0 {
                return Err(AmeError::DecodeError(format!(
                    "Streaming video input ended early before frame #{}.",
                    expected_index
                )));
            }
            st = self.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }

    pub fn pop_frame(&self, expected_index: usize) -> AmeResult<Vec<u8>> {
        match self.pop_streamed_frame(expected_index)? {
            StreamedVideoFrame::Rgba(rgba) => Ok(rgba),
            StreamedVideoFrame::BinkYuv420 { .. } => Err(AmeError::DecodeError(
                "Expected RGBA frame in streaming queue, got BinkYuv420.".to_string(),
            )),
        }
    }

    pub fn finish_input(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.eof = true;
        self.cvar.notify_all();
    }

    pub fn cancel(&self) {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.cancelled = true;
            st.frames.clear();
            st.reorder_map.clear();
            st.buffered_bytes = 0;
            self.cvar.notify_all();
        }
        self.free_rgba_bufs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    pub fn close_consumer(&self) {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.consumer_closed = true;
            st.frames.clear();
            st.reorder_map.clear();
            st.buffered_bytes = 0;
            self.cvar.notify_all();
        }
        self.free_rgba_bufs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

pub struct AppState {
    app_handle: Option<AppHandle>,
    write_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    generations: Arc<Mutex<HashMap<String, u64>>>,
    internal_write_stamps: Arc<Mutex<HashMap<String, Instant>>>,
    watch_index: Arc<Mutex<WatchIndex>>,
    watcher_inner: Mutex<WatcherInner>,
    active_searches: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub video_sessions: Mutex<HashMap<String, VideoSessionEntry>>,
    pub video_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub video_stream_queues: Mutex<HashMap<String, Arc<VideoFrameQueue>>>,
    pub video_demux_sessions: Mutex<HashMap<String, Arc<Mutex<VideoDemuxer>>>>,
    pub map_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    map_job_seq: AtomicU64,
    pub active_video_staging_dirs: Mutex<HashSet<PathBuf>>,
    pub os_clipboard_write_gen: AtomicU64,
    pub self_update_running: AtomicBool,
    pub self_update_cancel: AtomicBool,
    pub os_clipboard_staging_dir: Mutex<Option<PathBuf>>,
    pub frontend_active_tasks_count: AtomicUsize,
    pub app_closing_confirmed: AtomicBool,
    pub media_stream_tokens: Mutex<HashMap<String, MediaTarget>>,
    media_stream_order: Mutex<VecDeque<String>>,
    video_seq: AtomicU64,
    pub shp_sessions: Mutex<HashMap<String, ShpSessionEntry>>,
    pub shp_seq: AtomicU64,
    pub shp_clipboard: Mutex<Option<ShpClipboardPayload>>,
    pub audio_clipboard: Mutex<Option<AudioClipboardEntry>>,
    pub vxl_section_clipboard: Mutex<Option<VxlSectionClipboardPayload>>,
    pub vxl_sessions: Mutex<HashMap<String, VxlSessionEntry>>,
    pub vxl_seq: AtomicU64,
    pub vxl_captures: Mutex<HashMap<String, VxlCaptureEntry>>,
    pub vxl_capture_seq: AtomicU64,
    pub tmp_sessions: Mutex<HashMap<String, TmpSessionEntry>>,
    pub tmp_seq: AtomicU64,
    pub map_sessions: Mutex<HashMap<String, MapSessionEntry>>,
    pub map_seq: AtomicU64,
    pinned_video_sessions: Mutex<HashSet<String>>,
    pinned_shp_sessions: Mutex<HashSet<String>>,
    pinned_vxl_sessions: Mutex<HashSet<String>>,
    pinned_tmp_sessions: Mutex<HashSet<String>>,
    pinned_map_sessions: Mutex<HashSet<String>>,
    window_session_pins: Mutex<WindowPinTracker>,
    pub pending_window_payloads: Mutex<HashMap<String, serde_json::Value>>,
    pub window_summaries: Mutex<HashMap<String, WindowSummary>>,
    pub window_focus_order: Mutex<Vec<String>>,
    pub shown_windows: Mutex<HashSet<String>>,
    pub live_window_sessions: Mutex<HashMap<String, SavedWindowSession>>,
    recently_closed_windows: Mutex<Vec<(String, SavedWindowSession, Instant)>>,
    transfer_closing_windows: Mutex<HashSet<String>>,
    pending_window_maximize: Mutex<HashSet<String>>,
    pub active_drop_hover_target: Mutex<Option<String>>,
    active_drop_hover_source: Mutex<Option<String>>,
    pub next_window_seq: AtomicU64,
    pub pip_windows: Mutex<HashMap<String, PipWindowRecord>>,
    pub pip_seq: AtomicU64,
    pub pip_bootstraps: Mutex<HashMap<String, serde_json::Value>>,
    pip_live_geometries: Mutex<HashMap<String, PipLiveGeometry>>,
    pip_pending_geometries: Mutex<HashMap<String, PendingPipGeometry>>,
    pip_fallback_geometries: Mutex<HashMap<String, ([u32; 2], PipPlacement)>>,
    pip_pending_maximize: Mutex<HashSet<String>>,
    pip_resize_seq: AtomicU64,
    pub window_geometry: Mutex<Option<WindowGeometry>>,
    pub window_shown: AtomicBool,
    pub pending_maximize: AtomicBool,
    pub config_revision: AtomicU64,
}

impl AppState {
    pub fn new(app_handle: AppHandle, initial_window: Option<WindowGeometry>) -> Self {
        let generations = Arc::new(Mutex::new(HashMap::<String, u64>::new()));
        let internal_write_stamps = Arc::new(Mutex::new(HashMap::<String, Instant>::new()));
        let watch_index = Arc::new(Mutex::new(WatchIndex::default()));

        let watcher = Self::spawn_watcher(
            app_handle.clone(),
            Arc::clone(&generations),
            Arc::clone(&internal_write_stamps),
            Arc::clone(&watch_index),
        );

        Self {
            app_handle: Some(app_handle),
            write_locks: Mutex::new(HashMap::new()),
            generations,
            internal_write_stamps,
            watch_index,
            watcher_inner: Mutex::new(WatcherInner {
                watcher,
                dir_refcounts: HashMap::new(),
            }),
            active_searches: Mutex::new(HashMap::new()),
            video_sessions: Mutex::new(HashMap::new()),
            video_jobs: Mutex::new(HashMap::new()),
            video_stream_queues: Mutex::new(HashMap::new()),
            video_demux_sessions: Mutex::new(HashMap::new()),
            map_jobs: Mutex::new(HashMap::new()),
            map_job_seq: AtomicU64::new(1),
            active_video_staging_dirs: Mutex::new(HashSet::new()),
            os_clipboard_write_gen: AtomicU64::new(0),
            self_update_running: AtomicBool::new(false),
            self_update_cancel: AtomicBool::new(false),
            os_clipboard_staging_dir: Mutex::new(None),
            frontend_active_tasks_count: AtomicUsize::new(0),
            app_closing_confirmed: AtomicBool::new(false),
            media_stream_tokens: Mutex::new(HashMap::new()),
            media_stream_order: Mutex::new(VecDeque::new()),
            video_seq: AtomicU64::new(1),
            shp_sessions: Mutex::new(HashMap::new()),
            shp_seq: AtomicU64::new(1),
            shp_clipboard: Mutex::new(None),
            audio_clipboard: Mutex::new(None),
            vxl_section_clipboard: Mutex::new(None),
            vxl_sessions: Mutex::new(HashMap::new()),
            vxl_seq: AtomicU64::new(1),
            vxl_captures: Mutex::new(HashMap::new()),
            vxl_capture_seq: AtomicU64::new(1),
            tmp_sessions: Mutex::new(HashMap::new()),
            tmp_seq: AtomicU64::new(1),
            map_sessions: Mutex::new(HashMap::new()),
            map_seq: AtomicU64::new(1),
            pinned_video_sessions: Mutex::new(HashSet::new()),
            pinned_shp_sessions: Mutex::new(HashSet::new()),
            pinned_vxl_sessions: Mutex::new(HashSet::new()),
            pinned_tmp_sessions: Mutex::new(HashSet::new()),
            pinned_map_sessions: Mutex::new(HashSet::new()),
            window_session_pins: Mutex::new(WindowPinTracker::default()),
            pending_window_payloads: Mutex::new(HashMap::new()),
            window_summaries: Mutex::new(HashMap::new()),
            window_focus_order: Mutex::new(vec!["main".to_string()]),
            shown_windows: Mutex::new(HashSet::new()),
            live_window_sessions: Mutex::new(HashMap::new()),
            recently_closed_windows: Mutex::new(Vec::new()),
            transfer_closing_windows: Mutex::new(HashSet::new()),
            pending_window_maximize: Mutex::new(HashSet::new()),
            active_drop_hover_target: Mutex::new(None),
            active_drop_hover_source: Mutex::new(None),
            next_window_seq: AtomicU64::new(2),
            pip_windows: Mutex::new(HashMap::new()),
            pip_seq: AtomicU64::new(1),
            pip_bootstraps: Mutex::new(HashMap::new()),
            pip_live_geometries: Mutex::new(HashMap::new()),
            pip_pending_geometries: Mutex::new(HashMap::new()),
            pip_fallback_geometries: Mutex::new(HashMap::new()),
            pip_pending_maximize: Mutex::new(HashSet::new()),
            pip_resize_seq: AtomicU64::new(1),
            window_geometry: Mutex::new(initial_window),
            window_shown: AtomicBool::new(false),
            pending_maximize: AtomicBool::new(false),
            config_revision: AtomicU64::new(1),
        }
    }

    fn spawn_watcher(
        app_handle: AppHandle,
        generations: Arc<Mutex<HashMap<String, u64>>>,
        internal_write_stamps: Arc<Mutex<HashMap<String, Instant>>>,
        watch_index: Arc<Mutex<WatchIndex>>,
    ) -> Option<RecommendedWatcher> {
        let last_emitted = Arc::new(Mutex::new(HashMap::<String, Instant>::new()));

        let result = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };

            // Ignore read-only access events so reading files never marks panes stale.
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }

            let now = Instant::now();
            let mut affected_roots: HashSet<String> = HashSet::new();

            let index_guard = match watch_index.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };

            for raw_path in &event.paths {
                if is_transient_ame_path(raw_path) {
                    continue;
                }

                let clean = strip_verbatim_prefix(raw_path);
                let path_key = normalize_root_key(&clean.to_string_lossy());
                let parent_key = clean
                    .parent()
                    .map(|p| normalize_root_key(&p.to_string_lossy()));

                // Check whether the changed path itself is a watched directory.
                if let Some(targets) = index_guard.dir_to_roots.get(&path_key) {
                    for (root_key, is_mix) in targets {
                        if !*is_mix {
                            affected_roots.insert(root_key.clone());
                        }
                    }
                }

                // Check whether the changed path resides inside a watched directory.
                if let Some(ref p_key) = parent_key {
                    if let Some(targets) = index_guard.dir_to_roots.get(p_key) {
                        for (root_key, is_mix) in targets {
                            if *is_mix {
                                // Only mark MIX stale if the event hit that exact MIX file
                                if *root_key == path_key {
                                    affected_roots.insert(root_key.clone());
                                }
                            } else {
                                // Directory watcher cares about any child create/modify/remove/rename
                                affected_roots.insert(root_key.clone());
                            }
                        }
                    }
                }
            }
            drop(index_guard);

            if affected_roots.is_empty() {
                return;
            }

            let suppress_window = Duration::from_millis(INTERNAL_ECHO_SUPPRESS_MS);
            let debounce_window = Duration::from_millis(WATCHER_DEBOUNCE_MS);

            for root_key in affected_roots {
                // Skip if this root was just mutated internally by our own app
                {
                    let stamps = match internal_write_stamps.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if let Some(ts) = stamps.get(&root_key) {
                        if now.duration_since(*ts) < suppress_window {
                            continue;
                        }
                    }
                }

                // Debounce rapid external OS event bursts
                {
                    let mut emitted = match last_emitted.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if let Some(prev) = emitted.get(&root_key) {
                        if now.duration_since(*prev) < debounce_window {
                            continue;
                        }
                    }
                    emitted.insert(root_key.clone(), now);
                }

                // Bump generation monotonically for this externally changed root
                {
                    let mut gens = match generations.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    let entry = gens.entry(root_key.clone()).or_insert(1);
                    *entry = entry.saturating_add(1);
                }

                let payload = LocationStaleEvent {
                    root_key,
                    reason: "externalChange".to_string(),
                    source_pane_id: None,
                };
                let _ = app_handle.emit(EVENT_LOCATION_STALE, payload);
            }
        });

        result.ok()
    }

    /// Acquires (or creates) the per-canonical-root mutex to serialize MIX writes across tabs.
    pub fn root_lock(&self, root_key: &str) -> Arc<Mutex<()>> {
        let mut locks = match self.write_locks.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        locks
            .entry(root_key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Returns the current monotonic generation for `root_key` (starting at 1).
    pub fn get_generation(&self, root_key: &str) -> u64 {
        let mut gens = match self.generations.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        *gens.entry(root_key.to_string()).or_insert(1)
    }

    /// Validates an optimistic generation token before executing a MIX mutation.
    pub fn check_expected_generation(
        &self,
        root_key: &str,
        expected: Option<u64>,
    ) -> AmeResult<()> {
        if let Some(exp) = expected {
            let current = self.get_generation(root_key);
            if current != exp {
                return Err(AmeError::StaleGeneration);
            }
        }
        Ok(())
    }

    /// Stamps a root key (and optionally its parent directory) to suppress OS watcher echo
    /// during our own atomic swap or disk mutation.
    pub fn stamp_internal_write(&self, root_key: &str) {
        let now = Instant::now();
        let mut stamps = match self.internal_write_stamps.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        stamps.insert(root_key.to_string(), now);
    }

    /// Suppresses OS directory watcher echo in the folder holding `Advanced-MIX-Editor.ini`
    /// whenever AME itself updates its config file (prevents false Reload banners in the exe folder).
    pub fn stamp_config_write(&self) {
        let (cfg_path, _) = crate::config::resolve_config_location();
        let clean = canonical_clean_path(&cfg_path);
        let file_key = normalize_root_key(&clean.to_string_lossy());
        if !file_key.is_empty() {
            self.stamp_internal_write(&file_key);
        }
        if let Some(parent) = clean.parent() {
            let parent_key = normalize_root_key(&parent.to_string_lossy());
            if !parent_key.is_empty() && parent_key != file_key {
                self.stamp_internal_write(&parent_key);
            }
        }
    }

    /// Stamps internal echo suppression and increments generation for `root_key` without emitting
    /// `"ame://location-stale"` (used when a surgical `"ame://items-removed"` event replaces it).
    pub fn bump_generation_silent(&self, root_key: &str) -> u64 {
        if root_key.is_empty() {
            return 1;
        }
        self.stamp_internal_write(root_key);
        let mut gens = match self.generations.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let entry = gens.entry(root_key.to_string()).or_insert(1);
        *entry = entry.saturating_add(1);
        *entry
    }

    /// Broadcasts surgical item-removal details to all open windows so source panes update in-place.
    pub fn emit_items_removed(&self, payload: ItemsRemovedEvent) {
        if payload.root_key.is_empty()
            || (payload.removed_names.is_empty() && payload.removed_ids.is_empty())
        {
            return;
        }
        if let Some(ref handle) = self.app_handle {
            let _ = handle.emit(EVENT_ITEMS_REMOVED, payload);
        }
    }

    /// Increments the generation for `root_key`, stamps internal echo suppression, and emits
    /// `"ame://location-stale"` so sibling tabs mark themselves stale without self-triggering.
    pub fn bump_and_notify(
        &self,
        root_key: &str,
        source_pane_id: Option<&str>,
        reason: &str,
    ) -> u64 {
        if root_key.is_empty() {
            return 1;
        }
        self.stamp_internal_write(root_key);
        let new_gen = {
            let mut gens = match self.generations.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let entry = gens.entry(root_key.to_string()).or_insert(1);
            *entry = entry.saturating_add(1);
            *entry
        };

        let payload = LocationStaleEvent {
            root_key: root_key.to_string(),
            reason: reason.to_string(),
            source_pane_id: source_pane_id.map(|s| s.to_string()),
        };
        if let Some(ref handle) = self.app_handle {
            let _ = handle.emit(EVENT_LOCATION_STALE, payload);
        }
        new_gen
    }

    /// Notifies both a file's root key (e.g. a MIX archive) and its parent directory key.
    pub fn bump_and_notify_path(
        &self,
        path: &Path,
        source_pane_id: Option<&str>,
        reason: &str,
    ) -> u64 {
        let clean = canonical_clean_path(path);
        let root_key = normalize_root_key(&clean.to_string_lossy());
        let new_gen = self.bump_and_notify(&root_key, source_pane_id, reason);

        if let Some(parent) = clean.parent() {
            let parent_key = normalize_root_key(&parent.to_string_lossy());
            if !parent_key.is_empty() && parent_key != root_key {
                self.bump_and_notify(&parent_key, source_pane_id, reason);
            }
        }
        new_gen
    }

    fn resolve_watch_target(location: &Location) -> (PathBuf, String, bool) {
        match location {
            Location::Dir { path } => {
                let clean = canonical_clean_path(Path::new(path));
                let rk = normalize_root_key(&clean.to_string_lossy());
                (clean, rk, false)
            }
            Location::Mix { root_path, .. } => {
                let clean = canonical_clean_path(Path::new(root_path));
                let rk = normalize_root_key(&clean.to_string_lossy());
                let dir = clean
                    .parent()
                    .map(|p| p.to_path_buf())
                    .unwrap_or_else(|| clean.clone());
                (dir, rk, true)
            }
            Location::Bag { parent, .. } => Self::resolve_watch_target(parent),
        }
    }

    /// Registers or updates the filesystem watch for a given pane.
    pub fn watch_location(&self, pane_id: &str, location: &Location) -> AmeResult<()> {
        let (watched_dir, root_key, is_mix_file) = Self::resolve_watch_target(location);

        let watched_dir_key = normalize_root_key(&watched_dir.to_string_lossy());
        let new_target = PaneWatchTarget {
            watched_dir: watched_dir.clone(),
            watched_dir_key,
            root_key,
            is_mix_file,
        };

        let old_dir = {
            let mut idx = match self.watch_index.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let prev = idx.pane_targets.insert(pane_id.to_string(), new_target);
            idx.rebuild_dir_index();
            prev.map(|p| p.watched_dir)
        };

        if old_dir.as_ref() == Some(&watched_dir) {
            return Ok(());
        }

        let mut inner = match self.watcher_inner.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };

        // Decrement old watched directory refcount
        if let Some(prev_dir) = old_dir {
            let should_unwatch = match inner.dir_refcounts.get_mut(&prev_dir) {
                Some(count) => {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        inner.dir_refcounts.remove(&prev_dir);
                        true
                    } else {
                        false
                    }
                }
                None => false,
            };
            if should_unwatch {
                if let Some(ref mut w) = inner.watcher {
                    let _ = w.unwatch(&prev_dir);
                }
            }
        }

        // Increment new watched directory refcount
        if watched_dir.is_dir() {
            let count = inner.dir_refcounts.entry(watched_dir.clone()).or_insert(0);
            *count += 1;
            if *count == 1 {
                if let Some(ref mut w) = inner.watcher {
                    let _ = w.watch(&watched_dir, RecursiveMode::NonRecursive);
                }
            }
        }

        Ok(())
    }

    /// Removes the filesystem watch associated with a pane.
    pub fn unwatch_location(&self, pane_id: &str) {
        let old_dir = {
            let mut idx = match self.watch_index.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let prev = idx.pane_targets.remove(pane_id);
            idx.rebuild_dir_index();
            prev.map(|p| p.watched_dir)
        };

        if let Some(prev_dir) = old_dir {
            let mut inner = match self.watcher_inner.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let should_unwatch = match inner.dir_refcounts.get_mut(&prev_dir) {
                Some(count) => {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        inner.dir_refcounts.remove(&prev_dir);
                        true
                    } else {
                        false
                    }
                }
                None => false,
            };
            if should_unwatch {
                if let Some(ref mut w) = inner.watcher {
                    let _ = w.unwatch(&prev_dir);
                }
            }
        }
    }

    /// Registers a new cancellable search task and cancels any previous search with the same ID.
    pub fn register_search(&self, search_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut map = match self.active_searches.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(prev) = map.insert(search_id.to_string(), Arc::clone(&flag)) {
            prev.store(true, Ordering::Relaxed);
        }
        flag
    }

    /// Requests instant cancellation for an active search ID.
    pub fn cancel_search(&self, search_id: &str) {
        let map = match self.active_searches.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(flag) = map.get(search_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }

    /// Cleans up a finished search entry if it is still the active instance for `search_id`.
    pub fn finish_search(&self, search_id: &str, flag: &Arc<AtomicBool>) {
        let mut map = match self.active_searches.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(existing) = map.get(search_id) {
            if Arc::ptr_eq(existing, flag) {
                map.remove(search_id);
            }
        }
    }

    /// Stores a decoded video session, evicting the least-recently-used entry when over capacity.
    pub fn insert_video_session(&self, decoder: VideoSessionDecoder) -> String {
        let seq = self.video_seq.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("vsess-{}", seq);
        let mut map = match self.video_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            session_id.clone(),
            VideoSessionEntry {
                decoder: Arc::new(Mutex::new(decoder)),
                last_used_seq: seq,
            },
        );
        let pinned = match self.pinned_video_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        evict_video_entries_lru(&mut map, &pinned, MAX_VIDEO_SESSIONS, Some(&session_id));
        session_id
    }

    /// Looks up a video session by ID and refreshes its LRU timestamp.
    pub fn get_video_session(&self, session_id: &str) -> Option<Arc<Mutex<VideoSessionDecoder>>> {
        let seq = self.video_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.video_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(session_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.decoder))
        } else {
            None
        }
    }

    /// Closes a video session and removes any matching `amemedia://` stream token.
    pub fn remove_video_session(&self, session_id: &str) {
        {
            let mut map = match self.video_sessions.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            map.remove(session_id);
            let mut pinned = match self.pinned_video_sessions.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            pinned.remove(session_id);
            self.clear_tracked_session_pins("video", session_id);
        }
        {
            let mut tokens = match self.media_stream_tokens.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            tokens.remove(session_id);
        }
        {
            let mut order = match self.media_stream_order.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            order.retain(|t| t != session_id);
        }
    }

    /// Registers a media streaming token for `amemedia://`, capping total active tokens at 32.
    pub fn register_media_stream_token(&self, target: MediaTarget) -> String {
        let seq = self.video_seq.fetch_add(1, Ordering::Relaxed);
        let token = format!("mst-{}-{}", std::process::id(), seq);
        let mut tokens = match self.media_stream_tokens.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let mut order = match self.media_stream_order.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        tokens.insert(token.clone(), target);
        order.push_back(token.clone());
        while tokens.len() > MAX_MEDIA_STREAM_TOKENS {
            if let Some(oldest) = order.pop_front() {
                tokens.remove(&oldest);
            } else {
                break;
            }
        }
        token
    }

    /// Resolves a `MediaTarget` for an active `amemedia://` stream token.
    pub fn get_media_stream_target(&self, token: &str) -> Option<MediaTarget> {
        let tokens = match self.media_stream_tokens.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        tokens.get(token).cloned()
    }

    /// Registers a new cancellable background video conversion job.
    pub fn register_video_job(&self) -> (String, Arc<AtomicBool>) {
        let seq = self.video_seq.fetch_add(1, Ordering::Relaxed);
        let job_id = format!("vjob-{}", seq);
        let flag = Arc::new(AtomicBool::new(false));
        let mut jobs = match self.video_jobs.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        jobs.insert(job_id.clone(), Arc::clone(&flag));
        (job_id, flag)
    }

    /// Registers an in-memory streaming RGBA frame queue for an active video job.
    pub fn register_video_stream_queue(&self, job_id: &str, queue: Arc<VideoFrameQueue>) {
        let mut map = self
            .video_stream_queues
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(job_id.to_string(), queue);
    }

    /// Looks up the active streaming frame queue for `job_id`.
    pub fn get_video_stream_queue(&self, job_id: &str) -> Option<Arc<VideoFrameQueue>> {
        let map = self
            .video_stream_queues
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(job_id).cloned()
    }

    /// Removes the streaming frame queue for `job_id` once encoding exits.
    pub fn remove_video_stream_queue(&self, job_id: &str) {
        let mut map = self
            .video_stream_queues
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(job_id);
    }

    /// Registers a sequential container demuxer session for WebCodecs video decoding.
    pub fn register_video_demux_session(&self, demuxer: VideoDemuxer) -> String {
        let seq = self.video_seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("vdemux-{}", seq);
        let mut map = self
            .video_demux_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map.len() >= 8 {
            if let Some(oldest) = map.keys().min().cloned() {
                map.remove(&oldest);
            }
        }
        map.insert(id.clone(), Arc::new(Mutex::new(demuxer)));
        id
    }

    /// Retrieves an open sequential container demuxer session by ID.
    pub fn get_video_demux_session(&self, demux_id: &str) -> Option<Arc<Mutex<VideoDemuxer>>> {
        let map = self
            .video_demux_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(demux_id).cloned()
    }

    /// Closes and drops a sequential container demuxer session.
    pub fn close_video_demux_session(&self, demux_id: &str) -> bool {
        let mut map = self
            .video_demux_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.remove(demux_id).is_some()
    }

    /// Signals cancellation for a background video conversion job and wakes any streaming frame queue.
    pub fn cancel_video_job(&self, job_id: &str) -> bool {
        let mut cancelled = false;
        {
            let jobs = match self.video_jobs.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            if let Some(flag) = jobs.get(job_id) {
                flag.store(true, Ordering::SeqCst);
                cancelled = true;
            }
        }
        let queue_opt = {
            let map = self
                .video_stream_queues
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            map.get(job_id).cloned()
        };
        if let Some(q) = queue_opt {
            q.cancel();
            cancelled = true;
        }
        cancelled
    }

    /// Removes a completed video job entry if it is still the active instance for `job_id`.
    pub fn finish_video_job(&self, job_id: &str, flag: &Arc<AtomicBool>) {
        let mut jobs = match self.video_jobs.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(existing) = jobs.get(job_id) {
            if Arc::ptr_eq(existing, flag) {
                jobs.remove(job_id);
            }
        }
    }

    /// Registers a new cancellable background map export or PreviewPack job.
    pub fn register_map_job(&self) -> (String, Arc<AtomicBool>) {
        let seq = self.map_job_seq.fetch_add(1, Ordering::Relaxed);
        let job_id = format!("mjob-{}", seq);
        let flag = Arc::new(AtomicBool::new(false));
        let mut jobs = match self.map_jobs.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        jobs.insert(job_id.clone(), Arc::clone(&flag));
        (job_id, flag)
    }

    /// Signals cancellation for a background map job.
    pub fn cancel_map_job(&self, job_id: &str) -> bool {
        let jobs = match self.map_jobs.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(flag) = jobs.get(job_id) {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    /// Removes a completed map job entry if it is still the active instance for `job_id`.
    pub fn finish_map_job(&self, job_id: &str, flag: &Arc<AtomicBool>) {
        let mut jobs = match self.map_jobs.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(existing) = jobs.get(job_id) {
            if Arc::ptr_eq(existing, flag) {
                jobs.remove(job_id);
            }
        }
    }

    /// Tracks an active temporary video staging directory (`ame-vid-stage-*`) for abort/exit cleanup.
    pub fn register_video_staging_dir(&self, path: &Path) {
        let clean = canonical_clean_path(path);
        let mut dirs = self
            .active_video_staging_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        dirs.insert(clean);
    }

    /// Unregisters a video staging directory once normal job cleanup has handled it.
    pub fn unregister_video_staging_dir(&self, path: &Path) {
        let clean = canonical_clean_path(path);
        let stripped = strip_verbatim_prefix(path);
        let mut dirs = self
            .active_video_staging_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        dirs.remove(&clean);
        dirs.remove(&stripped);
    }

    /// Removes all currently tracked temporary video staging directories from disk.
    pub fn cleanup_all_video_staging_dirs(&self) -> usize {
        let pending: Vec<PathBuf> = {
            let mut dirs = self
                .active_video_staging_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            dirs.drain().collect()
        };
        let mut removed = 0usize;
        for dir in pending {
            if dir.parent().is_some() && dir.exists() && std::fs::remove_dir_all(&dir).is_ok() {
                removed += 1;
            }
        }
        removed
    }

    /// Replaces the tracked OS file-clipboard staging directory and removes any superseded one.
    pub fn replace_os_clipboard_staging_dir(&self, next: Option<PathBuf>) {
        let prev = {
            let mut slot = self
                .os_clipboard_staging_dir
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *slot, next.clone())
        };
        if let Some(old_dir) = prev {
            if next.as_ref() != Some(&old_dir) && old_dir.parent().is_some() && old_dir.exists() {
                let _ = std::fs::remove_dir_all(&old_dir);
            }
        }
    }

    /// Removes the currently tracked OS file-clipboard staging directory from disk, if any.
    pub fn cleanup_os_clipboard_staging_dir(&self) -> bool {
        let prev = {
            let mut slot = self
                .os_clipboard_staging_dir
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            slot.take()
        };
        if let Some(old_dir) = prev {
            if old_dir.parent().is_some() && old_dir.exists() {
                return std::fs::remove_dir_all(&old_dir).is_ok();
            }
        }
        false
    }

    /// Returns the number of currently registered Rust background jobs (video + map).
    pub fn active_background_job_count(&self) -> usize {
        let video_count = self
            .video_jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        let map_count = self
            .map_jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        video_count.saturating_add(map_count)
    }

    /// Returns the effective count of active/queued tasks across backend jobs and frontend queue state.
    pub fn effective_active_tasks_count(&self) -> usize {
        self.active_background_job_count()
            .max(self.frontend_active_tasks_count.load(Ordering::SeqCst))
    }

    /// Signals cooperative cancellation on every active video and map background job.
    pub fn cancel_all_background_jobs(&self) -> usize {
        let mut signaled = 0usize;
        {
            let jobs = self.video_jobs.lock().unwrap_or_else(|e| e.into_inner());
            for flag in jobs.values() {
                flag.store(true, Ordering::SeqCst);
                signaled += 1;
            }
        }
        {
            let queues: Vec<Arc<VideoFrameQueue>> = {
                let map = self
                    .video_stream_queues
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                map.values().cloned().collect()
            };
            for q in queues {
                q.cancel();
            }
        }
        {
            let jobs = self.map_jobs.lock().unwrap_or_else(|e| e.into_inner());
            for flag in jobs.values() {
                flag.store(true, Ordering::SeqCst);
                signaled += 1;
            }
        }
        signaled
    }

    /// Stores an open SHP session, evicting the least-recently-used entry past capacity.
    pub fn insert_shp_session(&self, session: ShpSession) -> String {
        let seq = self.shp_seq.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("shpsess-{}", seq);
        let mut map = match self.shp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            session_id.clone(),
            ShpSessionEntry {
                session: Arc::new(Mutex::new(session)),
                last_used_seq: seq,
            },
        );
        let pinned = match self.pinned_shp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        evict_shp_sessions_lru(
            &mut map,
            &pinned,
            MAX_SHP_SESSIONS,
            MAX_SHP_TOTAL_BYTES,
            Some(&session_id),
        );
        session_id
    }

    /// Looks up an SHP session by ID and refreshes its LRU timestamp.
    pub fn get_shp_session(&self, session_id: &str) -> Option<Arc<Mutex<ShpSession>>> {
        let seq = self.shp_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.shp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(session_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.session))
        } else {
            None
        }
    }

    /// Closes and removes an SHP session.
    pub fn remove_shp_session(&self, session_id: &str) {
        let mut map = match self.shp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(session_id);
        let mut pinned = match self.pinned_shp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        pinned.remove(session_id);
        self.clear_tracked_session_pins("shp", session_id);
    }

    /// Stores an open VXL assembly session, evicting unpinned LRU entries past count or 256 MiB budget.
    pub fn insert_vxl_session(&self, session: VxlSession) -> String {
        let seq = self.vxl_seq.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("vxlsess-{}", seq);
        let mut map = match self.vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            session_id.clone(),
            VxlSessionEntry {
                session: Arc::new(Mutex::new(session)),
                last_used_seq: seq,
            },
        );
        let pinned = match self.pinned_vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        evict_vxl_sessions_lru(
            &mut map,
            &pinned,
            MAX_VXL_SESSIONS,
            MAX_VXL_TOTAL_BYTES,
            Some(&session_id),
        );
        session_id
    }

    /// Looks up a VXL assembly session by ID and refreshes its LRU timestamp.
    pub fn get_vxl_session(&self, session_id: &str) -> Option<Arc<Mutex<VxlSession>>> {
        let seq = self.vxl_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(session_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.session))
        } else {
            None
        }
    }

    /// Closes and removes a VXL assembly session.
    pub fn remove_vxl_session(&self, session_id: &str) {
        let mut map = match self.vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(session_id);
        let mut pinned = match self.pinned_vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        pinned.remove(session_id);
        self.clear_tracked_session_pins("vxl", session_id);
    }

    /// Evicts oldest unpinned VXL sessions if cached mesh additions pushed total bytes above 256 MiB.
    pub fn trim_vxl_sessions_budget(&self) {
        let mut map = match self.vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let pinned = match self.pinned_vxl_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let newest_unpinned = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()))
            .max_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone());
        evict_vxl_sessions_lru(
            &mut map,
            &pinned,
            MAX_VXL_SESSIONS,
            MAX_VXL_TOTAL_BYTES,
            newest_unpinned.as_deref(),
        );
    }

    /// Registers a new TMP terrain session and evicts oldest unpinned entries past count or byte caps.
    pub fn insert_tmp_session(&self, session: TmpSession) -> String {
        let seq = self.tmp_seq.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("tmp-{}", seq);
        let mut map = match self.tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            session_id.clone(),
            TmpSessionEntry {
                session: Arc::new(Mutex::new(session)),
                last_used_seq: seq,
            },
        );
        let pinned = match self.pinned_tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        evict_tmp_sessions_lru(
            &mut map,
            &pinned,
            MAX_TMP_SESSIONS,
            MAX_TMP_TOTAL_BYTES,
            Some(&session_id),
        );
        session_id
    }

    /// Looks up a TMP terrain session by ID and refreshes its LRU timestamp.
    pub fn get_tmp_session(&self, session_id: &str) -> Option<Arc<Mutex<TmpSession>>> {
        let seq = self.tmp_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(session_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.session))
        } else {
            None
        }
    }

    /// Closes and removes a TMP terrain session along with any pin flag.
    pub fn remove_tmp_session(&self, session_id: &str) {
        let mut map = match self.tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(session_id);
        let mut pinned = match self.pinned_tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        pinned.remove(session_id);
        self.clear_tracked_session_pins("tmp", session_id);
    }

    /// Evicts oldest unpinned TMP sessions if undo snapshots pushed total memory above budget.
    pub fn trim_tmp_sessions_budget(&self) {
        let mut map = match self.tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let pinned = match self.pinned_tmp_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let newest_unpinned = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()))
            .max_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone());
        evict_tmp_sessions_lru(
            &mut map,
            &pinned,
            MAX_TMP_SESSIONS,
            MAX_TMP_TOTAL_BYTES,
            newest_unpinned.as_deref(),
        );
    }

    /// Registers a new isometric map session and evicts oldest unpinned entries past count or byte caps.
    pub fn insert_map_session(&self, session: MapSession) -> String {
        let seq = self.map_seq.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("map-{}", seq);
        let mut map = match self.map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            session_id.clone(),
            MapSessionEntry {
                session: Arc::new(Mutex::new(session)),
                last_used_seq: seq,
            },
        );
        let pinned = match self.pinned_map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        evict_map_sessions_lru(
            &mut map,
            &pinned,
            MAX_MAP_SESSIONS,
            MAX_MAP_TOTAL_BYTES,
            Some(&session_id),
        );
        session_id
    }

    /// Looks up a map inspector session by ID and refreshes its LRU timestamp.
    pub fn get_map_session(&self, session_id: &str) -> Option<Arc<Mutex<MapSession>>> {
        let seq = self.map_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(session_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.session))
        } else {
            None
        }
    }

    /// Closes and removes a map inspector session along with any pin flag.
    pub fn remove_map_session(&self, session_id: &str) {
        let mut map = match self.map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(session_id);
        let mut pinned = match self.pinned_map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        pinned.remove(session_id);
        self.clear_tracked_session_pins("map", session_id);
    }

    /// Evicts oldest unpinned map sessions if a reload or injection pushed memory above budget.
    pub fn trim_map_sessions_budget(&self) {
        let mut map = match self.map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let pinned = match self.pinned_map_sessions.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let newest_unpinned = map
            .iter()
            .filter(|(k, _)| !pinned.contains(k.as_str()))
            .max_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(k, _)| k.clone());
        evict_map_sessions_lru(
            &mut map,
            &pinned,
            MAX_MAP_SESSIONS,
            MAX_MAP_TOTAL_BYTES,
            newest_unpinned.as_deref(),
        );
    }

    fn clear_tracked_session_pins(&self, norm_kind: &str, session_id: &str) {
        self.window_session_pins
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove_session(norm_kind, session_id);
    }

    fn update_session_pin(
        &self,
        window_label: &str,
        norm_kind: &str,
        session_id: &str,
        pinned: bool,
        exists: bool,
        pinned_set: &Mutex<HashSet<String>>,
    ) -> bool {
        let mut set = pinned_set.lock().unwrap_or_else(|e| e.into_inner());
        let mut tracker = self
            .window_session_pins
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !exists {
            tracker.remove_session(norm_kind, session_id);
            set.remove(session_id);
        } else if tracker.set_pin(window_label, norm_kind, session_id, pinned) {
            set.insert(session_id.to_string());
        } else {
            set.remove(session_id);
        }
        exists
    }

    /// Pins or unpins an active viewer session (`video`, `shp`, `vxl`, `tmp`, or `map`)
    /// on behalf of `window_label` so pins are released automatically if that window dies.
    pub fn pin_viewer_session_for_window(
        &self,
        window_label: &str,
        kind: &str,
        session_id: &str,
        pinned: bool,
    ) -> AmeResult<bool> {
        let owner = window_label.trim();
        let owner = if owner.is_empty() { "main" } else { owner };
        let norm_kind = kind.trim().to_ascii_lowercase();
        match norm_kind.as_str() {
            "video" => {
                let map = self
                    .video_sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                Ok(self.update_session_pin(
                    owner,
                    "video",
                    session_id,
                    pinned,
                    map.contains_key(session_id),
                    &self.pinned_video_sessions,
                ))
            }
            "shp" => {
                let map = self.shp_sessions.lock().unwrap_or_else(|e| e.into_inner());
                Ok(self.update_session_pin(
                    owner,
                    "shp",
                    session_id,
                    pinned,
                    map.contains_key(session_id),
                    &self.pinned_shp_sessions,
                ))
            }
            "vxl" => {
                let map = self.vxl_sessions.lock().unwrap_or_else(|e| e.into_inner());
                Ok(self.update_session_pin(
                    owner,
                    "vxl",
                    session_id,
                    pinned,
                    map.contains_key(session_id),
                    &self.pinned_vxl_sessions,
                ))
            }
            "tmp" => {
                let map = self.tmp_sessions.lock().unwrap_or_else(|e| e.into_inner());
                Ok(self.update_session_pin(
                    owner,
                    "tmp",
                    session_id,
                    pinned,
                    map.contains_key(session_id),
                    &self.pinned_tmp_sessions,
                ))
            }
            "map" => {
                let map = self.map_sessions.lock().unwrap_or_else(|e| e.into_inner());
                Ok(self.update_session_pin(
                    owner,
                    "map",
                    session_id,
                    pinned,
                    map.contains_key(session_id),
                    &self.pinned_map_sessions,
                ))
            }
            other => Err(AmeError::InvalidName(format!(
                "Unknown viewer session kind '{}'. Expected 'video', 'shp', 'vxl', 'tmp', or 'map'.",
                other
            ))),
        }
    }

    /// Releases every viewer session eviction pin owned by `window_label`, unpinning only
    /// sessions no longer held by any other live window. Returns the number of unpinned sessions.
    pub fn release_viewer_session_pins_for_window(&self, window_label: &str) -> usize {
        let candidates = self
            .window_session_pins
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .release_window(window_label);
        if candidates.is_empty() {
            return 0;
        }
        let mut released = 0usize;
        for (kind, session_id) in candidates {
            let pinned_set = match kind.as_str() {
                "video" => &self.pinned_video_sessions,
                "shp" => &self.pinned_shp_sessions,
                "vxl" => &self.pinned_vxl_sessions,
                "tmp" => &self.pinned_tmp_sessions,
                "map" => &self.pinned_map_sessions,
                _ => continue,
            };
            let mut set = pinned_set.lock().unwrap_or_else(|e| e.into_inner());
            let tracker = self
                .window_session_pins
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !tracker.is_pinned(&kind, &session_id) && set.remove(&session_id) {
                released += 1;
            }
        }
        released
    }

    /// Registers a new VXL frame capture buffer, evicting oldest entries past 2 buffers / 256 MiB.
    pub fn insert_vxl_capture(&self, buffer: VxlCaptureBuffer) -> String {
        let seq = self.vxl_capture_seq.fetch_add(1, Ordering::Relaxed);
        let capture_id = format!("vxlcap-{}", seq);
        let mut map = match self.vxl_captures.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.insert(
            capture_id.clone(),
            VxlCaptureEntry {
                buffer: Arc::new(Mutex::new(buffer)),
                last_used_seq: seq,
            },
        );
        evict_vxl_captures_lru(&mut map, MAX_VXL_CAPTURES, MAX_VXL_CAPTURE_TOTAL_BYTES);
        capture_id
    }

    /// Looks up a VXL capture buffer by ID and refreshes its LRU timestamp.
    pub fn get_vxl_capture(&self, capture_id: &str) -> Option<Arc<Mutex<VxlCaptureBuffer>>> {
        let seq = self.vxl_capture_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = match self.vxl_captures.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(entry) = map.get_mut(capture_id) {
            entry.last_used_seq = seq;
            Some(Arc::clone(&entry.buffer))
        } else {
            None
        }
    }

    /// Removes and returns a VXL capture buffer when finishing an export.
    pub fn take_vxl_capture(&self, capture_id: &str) -> Option<Arc<Mutex<VxlCaptureBuffer>>> {
        let mut map = match self.vxl_captures.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(capture_id).map(|e| e.buffer)
    }

    /// Cancels and drops a VXL capture buffer.
    pub fn remove_vxl_capture(&self, capture_id: &str) {
        let mut map = match self.vxl_captures.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.remove(capture_id);
    }

    /// Computes total stored frame bytes across all active VXL capture buffers except `exclude_id`.
    pub fn vxl_other_captures_bytes(&self, exclude_id: &str) -> usize {
        let map = match self.vxl_captures.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        map.iter()
            .filter(|(k, _)| k.as_str() != exclude_id)
            .fold(0usize, |acc, (_, entry)| {
                let bytes = match entry.buffer.lock() {
                    Ok(g) => g.storage_bytes(),
                    Err(e) => e.into_inner().storage_bytes(),
                };
                acc.saturating_add(bytes)
            })
    }

    /// Allocates the next unique secondary window label (`win-2`, `win-3`, ...).
    pub fn allocate_window_label(&self) -> String {
        let seq = self.next_window_seq.fetch_add(1, Ordering::Relaxed);
        format!("win-{}", seq)
    }

    /// Queues a one-shot bootstrap payload consumed once by a newly spawned window.
    pub fn queue_window_bootstrap(&self, label: &str, payload: serde_json::Value) {
        let mut map = self
            .pending_window_payloads
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(label.to_string(), payload);
    }

    /// Consumes and removes the pending bootstrap payload for `label`, if any.
    pub fn take_window_bootstrap(&self, label: &str) -> Option<serde_json::Value> {
        if is_pip_window_label(label) {
            let mut pip_map = self
                .pip_bootstraps
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(found) = take_bootstrap_entry(&mut pip_map, label) {
                return Some(found);
            }
        }
        let mut map = self
            .pending_window_payloads
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        take_bootstrap_entry(&mut map, label)
    }

    /// Allocates the next unique native PiP window label (`pip-1`, `pip-2`, ...) and sequence number.
    pub fn allocate_pip_window(&self) -> (String, u64) {
        let seq = self.pip_seq.fetch_add(1, Ordering::Relaxed);
        (format!("pip-{}", seq), seq)
    }

    /// Queues a one-shot bootstrap payload consumed once by a newly spawned `pip-*` window.
    pub fn queue_pip_bootstrap(&self, label: &str, payload: serde_json::Value) {
        let mut map = self
            .pip_bootstraps
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(label.to_string(), payload);
    }

    /// Inserts or replaces a tracked native PiP window record.
    pub fn insert_pip_window(&self, record: PipWindowRecord) {
        let mut map = self
            .pip_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(record.label.clone(), record);
    }

    /// Returns a cloned PiP window record for `label`, if present.
    pub fn get_pip_window(&self, label: &str) -> Option<PipWindowRecord> {
        self.pip_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .cloned()
    }

    /// Mutates a tracked PiP window record in place and returns the updated clone.
    pub fn update_pip_window<F>(&self, label: &str, mutate: F) -> Option<PipWindowRecord>
    where
        F: FnOnce(&mut PipWindowRecord),
    {
        let mut map = self
            .pip_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let rec = map.get_mut(label)?;
        mutate(rec);
        Some(rec.clone())
    }

    /// Removes destroyed `pip-*` entries not in `live_labels`, optionally updates minimized flags,
    /// and returns `(sorted_records, changed)`.
    pub fn sync_pip_windows(
        &self,
        live_minimized: &HashMap<String, bool>,
    ) -> (Vec<PipWindowRecord>, bool) {
        let mut pruned_labels = Vec::new();
        let (list, changed) = {
            let mut map = self
                .pip_windows
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let before = map.len();
            map.retain(|label, _| {
                let alive = live_minimized.contains_key(label);
                if !alive {
                    pruned_labels.push(label.clone());
                }
                alive
            });
            let mut changed = map.len() != before;
            for (label, rec) in map.iter_mut() {
                if let Some(&is_min) = live_minimized.get(label) {
                    if rec.minimized != is_min {
                        rec.minimized = is_min;
                        changed = true;
                    }
                }
            }
            let mut list: Vec<PipWindowRecord> = map.values().cloned().collect();
            list.sort_by_key(|r| r.created_seq);
            (list, changed)
        };
        for label in pruned_labels {
            if let Some(pending) = self.take_pending_pip_geometry(&label) {
                self.persist_pip_geometry(&pending.category, pending.size, pending.placement);
            }
            self.release_viewer_session_pins_for_window(&label);
        }
        (list, changed)
    }

    /// Seeds the tracked normal geometry baseline for a newly created `pip-*` window.
    pub fn init_pip_live_geometry(&self, label: &str, geom: PipLiveGeometry) {
        self.pip_live_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(label.to_string(), geom);
    }

    /// Reads and updates the tracked normal geometry baseline for a live `pip-*` window.
    pub fn update_pip_live_geometry<F>(&self, label: &str, mutate: F) -> Option<PipLiveGeometry>
    where
        F: FnOnce(PipLiveGeometry) -> Option<PipLiveGeometry>,
    {
        let mut map = self
            .pip_live_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = *map.get(label)?;
        let next = mutate(prev)?;
        map.insert(label.to_string(), next);
        Some(next)
    }

    /// Marks whether a hidden `pip-*` window should be maximized right when revealed.
    pub fn set_pending_pip_maximize(&self, label: &str, maximized: bool) {
        let mut set = self
            .pip_pending_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if maximized {
            set.insert(label.to_string());
        } else {
            set.remove(label);
        }
    }

    /// Consumes and returns any deferred maximize request for `label`.
    pub fn take_pending_pip_maximize(&self, label: &str) -> bool {
        self.pip_pending_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label)
    }

    /// Records the latest pending logical size and placement for a `pip-*` window.
    pub fn record_pending_pip_geometry(
        &self,
        label: &str,
        category: &str,
        size: [u32; 2],
        placement: PipPlacement,
    ) -> u64 {
        let seq = self.pip_resize_seq.fetch_add(1, Ordering::Relaxed);
        self.pip_pending_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                label.to_string(),
                PendingPipGeometry {
                    category: category.to_string(),
                    size,
                    placement,
                    seq,
                },
            );
        seq
    }

    /// Clones the currently queued geometry update for `label`, if any.
    pub fn peek_pending_pip_geometry(&self, label: &str) -> Option<PendingPipGeometry> {
        self.pip_pending_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .cloned()
    }

    /// Clears the queued geometry update for `label` only if its sequence still equals `expected_seq`.
    pub fn clear_pending_pip_geometry_if_seq(&self, label: &str, expected_seq: u64) {
        let mut map = self
            .pip_pending_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map.get(label).map(|e| e.seq == expected_seq).unwrap_or(false) {
            map.remove(label);
        }
    }

    /// Removes and returns any queued geometry update for `label` regardless of sequence.
    pub fn take_pending_pip_geometry(&self, label: &str) -> Option<PendingPipGeometry> {
        self.pip_pending_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label)
    }

    /// Persists PiP category geometry to disk, caching an in-session fallback only on write failure.
    pub fn persist_pip_geometry(&self, category: &str, size: [u32; 2], placement: PipPlacement) {
        let Some(canonical) = crate::config::normalize_pip_size_category(category) else {
            return;
        };
        let clamped_size = crate::config::clamp_pip_logical_size(size[0], size[1]);
        self.stamp_config_write();
        match crate::config::update_pip_window_geometry(canonical, Some(clamped_size), Some(placement)) {
            Ok(()) => {
                self.pip_fallback_geometries
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(canonical);
            }
            Err(_) => {
                self.pip_fallback_geometries
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(canonical.to_string(), (clamped_size, placement));
            }
        }
    }

    /// Returns any in-session fallback geometry recorded when writing the INI file failed.
    pub fn get_fallback_pip_geometry(&self, category: &str) -> Option<([u32; 2], PipPlacement)> {
        let canonical = crate::config::normalize_pip_size_category(category)?;
        self.pip_fallback_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(canonical)
            .copied()
    }

    /// Removes all tracked state for a destroyed or failed `pip-*` window.
    pub fn remove_pip_window(&self, label: &str) -> Option<PipWindowRecord> {
        self.pip_live_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_pending_geometries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_pending_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_bootstraps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.shown_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pending_window_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label)
    }

    /// Stores the latest tab summary reported by a live application window.
    pub fn set_window_summary(&self, label: &str, summary: WindowSummary) {
        let mut map = self
            .window_summaries
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(label.to_string(), summary);
    }

    /// Returns a cloned tab summary for `label`, if previously reported.
    pub fn get_window_summary(&self, label: &str) -> Option<WindowSummary> {
        let map = self
            .window_summaries
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(label).cloned()
    }

    /// Moves an explorer window `label` to the front of the MRU focus list (`pip-*` excluded).
    pub fn record_window_focus(&self, label: &str) {
        if is_pip_window_label(label) {
            return;
        }
        let mut order = self
            .window_focus_order
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        push_focus_mru(&mut order, label);
    }

    /// Returns a snapshot of window labels ordered most-recently-focused first.
    pub fn window_focus_order_snapshot(&self) -> Vec<String> {
        self.window_focus_order
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Marks `label` as revealed once; returns `true` only on the initial transition.
    pub fn mark_window_shown(&self, label: &str) -> bool {
        if label == "main" {
            self.window_shown.store(true, Ordering::SeqCst);
        }
        let mut set = self
            .shown_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        set.insert(label.to_string())
    }

    /// Returns whether `label` has completed its initial reveal.
    pub fn is_window_shown(&self, label: &str) -> bool {
        self.shown_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(label)
    }

    /// Updates the active cross-window tab drop hover target and returns the previous target.
    pub fn set_drop_hover(
        &self,
        source_label: &str,
        next_target: Option<String>,
    ) -> Option<String> {
        let mut target_guard = self
            .active_drop_hover_target
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut source_guard = self
            .active_drop_hover_source
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = target_guard.clone();
        *target_guard = next_target.clone();
        *source_guard = if next_target.is_some() {
            Some(source_label.to_string())
        } else {
            None
        };
        prev
    }

    /// Clears the active tab drop hover target unconditionally and returns it if one was set.
    pub fn clear_all_drop_hover(&self) -> Option<String> {
        let mut target_guard = self
            .active_drop_hover_target
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut source_guard = self
            .active_drop_hover_source
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *source_guard = None;
        target_guard.take()
    }

    /// Clears the active drop hover target if initiated by `source_label`, returning the cleared target.
    pub fn clear_drop_hover_if_source(&self, source_label: &str) -> Option<String> {
        let mut target_guard = self
            .active_drop_hover_target
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut source_guard = self
            .active_drop_hover_source
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if source_guard.as_deref() == Some(source_label) {
            *source_guard = None;
            target_guard.take()
        } else {
            None
        }
    }

    /// Removes all tracked multi-window state for a destroyed window and returns any stale hover target.
    pub fn remove_window_state(&self, label: &str) -> Option<String> {
        self.pending_window_payloads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_bootstraps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pip_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.release_viewer_session_pins_for_window(label);
        self.window_summaries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.shown_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.pending_window_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.window_focus_order
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|existing| existing != label);

        let mut target_guard = self
            .active_drop_hover_target
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut source_guard = self
            .active_drop_hover_source
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if target_guard.as_deref() == Some(label) {
            *target_guard = None;
            *source_guard = None;
            None
        } else if source_guard.as_deref() == Some(label) {
            *source_guard = None;
            target_guard.take()
        } else {
            None
        }
    }

    pub fn set_pending_window_maximize(&self, label: &str) {
        self.pending_window_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(label.to_string());
    }

    pub fn take_pending_window_maximize(&self, label: &str) -> bool {
        self.pending_window_maximize
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label)
    }

    pub fn mark_window_closing_for_transfer(&self, label: &str) {
        self.transfer_closing_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(label.to_string());
    }

    pub fn update_live_window_geometry(&self, label: &str, geom: WindowGeometry) {
        let mut sessions = self
            .live_window_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = sessions.entry(label.to_string()).or_default();
        entry.window = Some(geom);
    }

    pub fn get_live_window_geometry(&self, label: &str) -> Option<WindowGeometry> {
        self.live_window_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .and_then(|s| s.window.clone())
    }

    pub fn upsert_live_window_session(
        &self,
        label: &str,
        active_tab_index: usize,
        tabs: Vec<SavedTabSession>,
        geom: Option<WindowGeometry>,
    ) {
        let mut sessions = self
            .live_window_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev_geom = sessions.get(label).and_then(|s| s.window.clone());
        let clamped_active = if tabs.is_empty() {
            0
        } else {
            active_tab_index.min(tabs.len().saturating_sub(1))
        };
        sessions.insert(
            label.to_string(),
            SavedWindowSession {
                window: geom.or(prev_geom),
                active_tab_index: clamped_active,
                tabs,
            },
        );
        // Prune expired recently-closed entries during regular live saves.
        let now = Instant::now();
        let mut closed = self
            .recently_closed_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        closed.retain(|(_, _, ts)| now.saturating_duration_since(*ts) <= Duration::from_secs(12));
    }

    /// Moves a closed explorer window out of live tracking. Returns `true` when the window's
    /// pinned tab(s) were retained in the short shutdown grace buffer (so closing remaining windows
    /// right afterwards preserves pinned detached windows), or `false` when it was dropped
    /// immediately (transfer/merge close or a window with no pinned tabs).
    pub fn handle_explorer_window_closed(
        &self,
        label: &str,
        final_geom: Option<WindowGeometry>,
    ) -> bool {
        let was_transfer = self
            .transfer_closing_windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        let removed = self
            .live_window_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        let mut retained_for_grace = false;
        if !was_transfer {
            if let Some(mut sess) = removed {
                if final_geom.is_some() {
                    sess.window = final_geom;
                }
                let pinned_tabs: Vec<SavedTabSession> =
                    sess.tabs.into_iter().filter(|t| t.pinned).collect();
                if !pinned_tabs.is_empty() {
                    sess.active_tab_index = sess
                        .active_tab_index
                        .min(pinned_tabs.len().saturating_sub(1));
                    sess.tabs = pinned_tabs;
                    let now = Instant::now();
                    let mut closed = self
                        .recently_closed_windows
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    closed.retain(|(existing_lbl, _, ts)| {
                        existing_lbl != label
                            && now.saturating_duration_since(*ts) <= Duration::from_secs(12)
                    });
                    closed.push((label.to_string(), sess, now));
                    retained_for_grace = true;
                }
            }
        }
        retained_for_grace
    }

    /// Composes an authoritative multi-window `SessionState` from live explorer windows
    /// (plus recently closed windows within the shutdown grace period when exiting).
    pub fn compose_multi_window_session(
        &self,
        live_labels: &[String],
        include_recent_closed: bool,
    ) -> (Option<WindowGeometry>, SessionState) {
        let live_set: HashSet<&str> = live_labels.iter().map(String::as_str).collect();
        let mut collected: Vec<(String, SavedWindowSession)> = Vec::new();
        let mut seen_labels: HashSet<String> = HashSet::new();

        {
            let sessions = self
                .live_window_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (lbl, sess) in sessions.iter() {
                if live_set.contains(lbl.as_str()) && !sess.tabs.is_empty() {
                    collected.push((lbl.clone(), sess.clone()));
                    seen_labels.insert(lbl.clone());
                }
            }
        }

        if include_recent_closed {
            let now = Instant::now();
            let mut closed = self
                .recently_closed_windows
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            closed.retain(|(_, _, ts)| now.saturating_duration_since(*ts) <= Duration::from_secs(12));
            for (lbl, sess, _) in closed.iter() {
                if !seen_labels.contains(lbl) && !sess.tabs.is_empty() {
                    collected.push((lbl.clone(), sess.clone()));
                    seen_labels.insert(lbl.clone());
                }
            }
        }

        let sort_key = |lbl: &str| -> (u8, u64, String) {
            if lbl == "main" {
                (0, 0, lbl.to_string())
            } else if let Some(rest) = lbl.strip_prefix("win-") {
                if let Ok(num) = rest.parse::<u64>() {
                    (1, num, lbl.to_string())
                } else {
                    (2, u64::MAX, lbl.to_string())
                }
            } else {
                (2, u64::MAX, lbl.to_string())
            }
        };
        collected.sort_by(|(a, _), (b, _)| sort_key(a).cmp(&sort_key(b)));

        if collected.is_empty() {
            return (None, SessionState::default());
        }

        let mut iter = collected.into_iter();
        let (_, primary) = iter.next().expect("checked non-empty");
        let extra_windows: Vec<SavedWindowSession> = iter.map(|(_, s)| s).collect();
        let primary_geom = primary.window;
        let session = SessionState {
            active_tab_index: primary
                .active_tab_index
                .min(primary.tabs.len().saturating_sub(1)),
            tabs: primary.tabs,
            extra_windows,
        };
        (primary_geom, session)
    }
    #[cfg(test)]
    pub(crate) fn new_for_test() -> Self {
        Self {
            app_handle: None,
            write_locks: Mutex::new(HashMap::new()),
            generations: Arc::new(Mutex::new(HashMap::new())),
            internal_write_stamps: Arc::new(Mutex::new(HashMap::new())),
            watch_index: Arc::new(Mutex::new(WatchIndex::default())),
            watcher_inner: Mutex::new(WatcherInner {
                watcher: None,
                dir_refcounts: HashMap::new(),
            }),
            active_searches: Mutex::new(HashMap::new()),
            video_sessions: Mutex::new(HashMap::new()),
            video_jobs: Mutex::new(HashMap::new()),
            video_stream_queues: Mutex::new(HashMap::new()),
            video_demux_sessions: Mutex::new(HashMap::new()),
            map_jobs: Mutex::new(HashMap::new()),
            map_job_seq: AtomicU64::new(1),
            active_video_staging_dirs: Mutex::new(HashSet::new()),
            os_clipboard_write_gen: AtomicU64::new(0),
            self_update_running: AtomicBool::new(false),
            self_update_cancel: AtomicBool::new(false),
            os_clipboard_staging_dir: Mutex::new(None),
            frontend_active_tasks_count: AtomicUsize::new(0),
            app_closing_confirmed: AtomicBool::new(false),
            media_stream_tokens: Mutex::new(HashMap::new()),
            media_stream_order: Mutex::new(VecDeque::new()),
            video_seq: AtomicU64::new(1),
            shp_sessions: Mutex::new(HashMap::new()),
            shp_seq: AtomicU64::new(1),
            shp_clipboard: Mutex::new(None),
            audio_clipboard: Mutex::new(None),
            vxl_section_clipboard: Mutex::new(None),
            vxl_sessions: Mutex::new(HashMap::new()),
            vxl_seq: AtomicU64::new(1),
            vxl_captures: Mutex::new(HashMap::new()),
            vxl_capture_seq: AtomicU64::new(1),
            tmp_sessions: Mutex::new(HashMap::new()),
            tmp_seq: AtomicU64::new(1),
            map_sessions: Mutex::new(HashMap::new()),
            map_seq: AtomicU64::new(1),
            pinned_video_sessions: Mutex::new(HashSet::new()),
            pinned_shp_sessions: Mutex::new(HashSet::new()),
            pinned_vxl_sessions: Mutex::new(HashSet::new()),
            pinned_tmp_sessions: Mutex::new(HashSet::new()),
            pinned_map_sessions: Mutex::new(HashSet::new()),
            window_session_pins: Mutex::new(WindowPinTracker::default()),
            pending_window_payloads: Mutex::new(HashMap::new()),
            window_summaries: Mutex::new(HashMap::new()),
            window_focus_order: Mutex::new(vec!["main".to_string()]),
            shown_windows: Mutex::new(HashSet::new()),
            live_window_sessions: Mutex::new(HashMap::new()),
            recently_closed_windows: Mutex::new(Vec::new()),
            transfer_closing_windows: Mutex::new(HashSet::new()),
            pending_window_maximize: Mutex::new(HashSet::new()),
            active_drop_hover_target: Mutex::new(None),
            active_drop_hover_source: Mutex::new(None),
            next_window_seq: AtomicU64::new(2),
            pip_windows: Mutex::new(HashMap::new()),
            pip_seq: AtomicU64::new(1),
            pip_bootstraps: Mutex::new(HashMap::new()),
            pip_live_geometries: Mutex::new(HashMap::new()),
            pip_pending_geometries: Mutex::new(HashMap::new()),
            pip_fallback_geometries: Mutex::new(HashMap::new()),
            pip_pending_maximize: Mutex::new(HashSet::new()),
            pip_resize_seq: AtomicU64::new(1),
            window_geometry: Mutex::new(None),
            window_shown: AtomicBool::new(false),
            pending_maximize: AtomicBool::new(false),
            config_revision: AtomicU64::new(1),
        }
    }
}

impl Drop for AppState {
    fn drop(&mut self) {
        self.cleanup_all_video_staging_dirs();
        self.cleanup_os_clipboard_staging_dir();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_root_key_variants() {
        assert_eq!(normalize_root_key(r"\\?\C:\Games\RA2\ra2.mix"), "c:/games/ra2/ra2.mix");
        assert_eq!(normalize_root_key(r"C:\Games\RA2\"), "c:/games/ra2");
        assert_eq!(normalize_root_key(r"C:\"), "c:/");
        assert_eq!(normalize_root_key(r"C:"), "c:/");
        assert_eq!(normalize_root_key("/usr/local/mix/"), "/usr/local/mix");
        assert_eq!(normalize_root_key("/"), "/");
    }

    #[test]
    fn test_shp_adaptive_undo_depth_and_byte_budget_eviction() {
        const MIB: usize = 1024 * 1024;
        assert_eq!(shp_undo_depth_for_bytes(0), 20);
        assert_eq!(shp_undo_depth_for_bytes(16 * MIB), 20);
        assert_eq!(shp_undo_depth_for_bytes(16 * MIB + 1), 8);
        assert_eq!(shp_undo_depth_for_bytes(64 * MIB), 8);
        assert_eq!(shp_undo_depth_for_bytes(64 * MIB + 1), 3);
        assert_eq!(shp_undo_depth_for_bytes(256 * MIB), 3);
        assert_eq!(shp_undo_depth_for_bytes(256 * MIB + 1), 1);

        let make_entry = |seq: u64, byte_len: usize| {
            let mut f = ShpFrame::empty([0, 0, 0]);
            if byte_len > 0 {
                f.cw = byte_len as u16;
                f.ch = 1;
                f.indices = vec![1u8; byte_len];
            }
            let sess = ShpSession {
                doc: ShpDocument {
                    format: crate::media::shp::ShpFormat::Ts,
                    width: byte_len.max(1) as u16,
                    height: 1,
                    frames: vec![f],
                },
                file_size: byte_len as u64,
                file_name: format!("s{seq}.shp"),
                source_location_key: None,
                game_hint: None,
                embedded_palette: None,
                undo_stack: Vec::new(),
                redo_stack: Vec::new(),
            };
            ShpSessionEntry {
                session: Arc::new(Mutex::new(sess)),
                last_used_seq: seq,
            }
        };

        let no_pins = HashSet::new();
        let mut map = HashMap::new();
        map.insert("old".into(), make_entry(1, 300));
        map.insert("mid".into(), make_entry(2, 300));
        map.insert("new".into(), make_entry(3, 300));
        evict_shp_sessions_lru(&mut map, &no_pins, 6, 650, Some("new"));
        assert!(!map.contains_key("old"));
        assert!(map.contains_key("mid"));
        assert!(map.contains_key("new"));

        // Retain a single newest session even when it exceeds the byte budget.
        map.insert("huge".into(), make_entry(4, 1000));
        evict_shp_sessions_lru(&mut map, &no_pins, 6, 650, Some("huge"));
        assert_eq!(map.len(), 1);
        assert!(map.contains_key("huge"));

        // Pinned sessions survive eviction while older unpinned entries are evicted.
        let mut pinned = HashSet::new();
        pinned.insert("p1".to_string());
        pinned.insert("p2".to_string());
        let mut pmap = HashMap::new();
        pmap.insert("p1".into(), make_entry(1, 500));
        pmap.insert("p2".into(), make_entry(2, 500));
        pmap.insert("u_old".into(), make_entry(3, 100));
        pmap.insert("u_new".into(), make_entry(4, 100));
        evict_shp_sessions_lru(&mut pmap, &pinned, 2, 400, Some("u_new"));
        assert!(pmap.contains_key("p1"));
        assert!(pmap.contains_key("p2"));
        assert!(!pmap.contains_key("u_old"));
        assert!(pmap.contains_key("u_new"));
    }

    #[test]
    fn test_pinned_vxl_and_video_sessions_survive_eviction() {
        let mut vmap: HashMap<String, (u8, u64)> = HashMap::new();
        let mut vpins = HashSet::new();
        vpins.insert("v1".to_string());
        vpins.insert("v2".to_string());
        vmap.insert("v1".into(), (1, 1));
        vmap.insert("v2".into(), (2, 2));
        vmap.insert("v3".into(), (3, 3));
        vmap.insert("v4".into(), (4, 4));
        evict_video_sessions_lru(&mut vmap, &vpins, 2, Some("v4"));
        assert!(vmap.contains_key("v1"));
        assert!(vmap.contains_key("v2"));
        assert!(!vmap.contains_key("v3"));
        assert!(vmap.contains_key("v4"));

        let make_vxl = |seq: u64| VxlSessionEntry {
            session: Arc::new(Mutex::new(VxlSession {
                parts: Vec::new(),
                load_diagnostics: Vec::new(),
            })),
            last_used_seq: seq,
        };
        let mut xmap = HashMap::new();
        let mut xpins = HashSet::new();
        xpins.insert("x1".to_string());
        xmap.insert("x1".into(), make_vxl(1));
        xmap.insert("x2".into(), make_vxl(2));
        xmap.insert("x3".into(), make_vxl(3));
        evict_vxl_sessions_lru(&mut xmap, &xpins, 2, MAX_VXL_TOTAL_BYTES, Some("x3"));
        assert!(xmap.contains_key("x1"));
        assert!(!xmap.contains_key("x2"));
        assert!(xmap.contains_key("x3"));
    }

    #[test]
    fn test_vxl_capture_lru_eviction() {
        let make_cap = |seq: u64, bytes: usize| {
            let buf = VxlCaptureBuffer {
                width: 1,
                height: 1,
                expected_frames: 1,
                frames: vec![Some(VxlCaptureFrame {
                    rgba: vec![0u8; bytes],
                    shadow_alpha: None,
                })],
            };
            VxlCaptureEntry {
                buffer: Arc::new(Mutex::new(buf)),
                last_used_seq: seq,
            }
        };

        let mut map = HashMap::new();
        map.insert("c1".into(), make_cap(1, 200));
        map.insert("c2".into(), make_cap(2, 200));
        map.insert("c3".into(), make_cap(3, 200));
        evict_vxl_captures_lru(&mut map, 2, 1000);
        assert_eq!(map.len(), 2);
        assert!(!map.contains_key("c1"));

        evict_vxl_captures_lru(&mut map, 2, 300);
        assert_eq!(map.len(), 1);
        assert!(map.contains_key("c3"));
    }

    #[test]
    fn test_window_focus_order_and_bootstrap_take_once() {
        let mut order = vec!["main".to_string()];
        push_focus_mru(&mut order, "win-2");
        push_focus_mru(&mut order, "win-3");
        assert_eq!(order, vec!["win-3", "win-2", "main"]);

        push_focus_mru(&mut order, "win-2");
        assert_eq!(order, vec!["win-2", "win-3", "main"]);

        let mut payloads = HashMap::new();
        payloads.insert(
            "win-2".to_string(),
            serde_json::json!({ "kind": "blank", "tabs": [], "activateIndex": 0, "cliArgs": [] }),
        );
        let first = take_bootstrap_entry(&mut payloads, "win-2");
        assert!(first.is_some());
        assert_eq!(first.unwrap()["kind"], "blank");
        assert!(take_bootstrap_entry(&mut payloads, "win-2").is_none());
    }

    #[test]
    fn test_tmp_session_lru_pinning_and_undo_dirty_tracking() {
        use crate::media::tmp::{TmpTile, TmpVariant};

        let make_doc = |height: u8, payload_len: usize| TmpDocument {
            variant: TmpVariant::Ra2,
            blocks_x: 1,
            blocks_y: 1,
            block_width: 60,
            block_height: 30,
            tiles: vec![Some(TmpTile {
                x: 0,
                y: 0,
                extra_x: 0,
                extra_y: 0,
                extra_width: 0,
                extra_height: 0,
                flags: 0,
                height,
                land_type: 0,
                ramp_type: 0,
                radar_left: [0, 0, 0],
                radar_right: [0, 0, 0],
                padding: [0, 0, 0],
                pixels: vec![1u8; payload_len],
                z_data: None,
                extra_pixels: None,
                extra_z_data: None,
            })],
        };

        let mut sess = TmpSession::new(make_doc(0, 64), "clat01.tem".into(), 128, None);
        assert!(!sess.is_dirty());

        let prev = sess.doc.clone();
        sess.doc.tiles[0].as_mut().unwrap().height = 2;
        sess.push_undo_snapshot(prev);
        assert!(sess.is_dirty());

        // Undoing back to initial state clears dirty flag
        assert!(sess.undo());
        assert!(!sess.is_dirty());
        assert_eq!(sess.doc.tiles[0].as_ref().unwrap().height, 0);

        // Redoing restores dirty state; saving at that revision marks it clean
        assert!(sess.redo());
        assert!(sess.is_dirty());
        let saved_rev = sess.revision;
        sess.mark_saved_revision(saved_rev, "clat01.tem".into(), 128);
        assert!(!sess.is_dirty());

        // Undoing past the saved revision is dirty; branching discards saved_revision
        assert!(sess.undo());
        assert!(sess.is_dirty());
        let branch_prev = sess.doc.clone();
        sess.doc.tiles[0].as_mut().unwrap().height = 5;
        sess.push_undo_snapshot(branch_prev);
        assert!(sess.is_dirty());
        assert_eq!(sess.saved_revision, None);

        // Bounded undo stack honors MAX_TMP_UNDO_DEPTH (30)
        for step in 0..40u8 {
            let snap = sess.doc.clone();
            sess.doc.tiles[0].as_mut().unwrap().height = step;
            sess.push_undo_snapshot(snap);
        }
        assert_eq!(sess.undo_stack.len(), MAX_TMP_UNDO_DEPTH);

        // LRU eviction preserves pinned and self-protected newest sessions
        let make_entry = |seq: u64, payload_len: usize| TmpSessionEntry {
            session: Arc::new(Mutex::new(TmpSession::new(
                make_doc(0, payload_len),
                format!("t{seq}.tem"),
                payload_len as u64,
                None,
            ))),
            last_used_seq: seq,
        };
        let mut map = HashMap::new();
        let mut pinned = HashSet::new();
        pinned.insert("t1".to_string());
        map.insert("t1".into(), make_entry(1, 500));
        map.insert("t2".into(), make_entry(2, 500));
        map.insert("t3".into(), make_entry(3, 500));
        evict_tmp_sessions_lru(&mut map, &pinned, 2, 600, Some("t3"));
        assert!(map.contains_key("t1"));
        assert!(!map.contains_key("t2"));
        assert!(map.contains_key("t3"));
    }

    #[test]
    fn test_map_session_lru_eviction_and_pinning() {
        use crate::media::map::parse_map;

        let make_entry = |seq: u64, pad_len: usize| {
            let mut raw = b"[Basic]\r\nName=Arena\r\n".to_vec();
            raw.resize(raw.len() + pad_len, b' ');
            let doc = parse_map(&format!("m{seq}.map"), &raw);
            let target = MediaTarget::Disk {
                path: format!(r"C:\Maps\m{seq}.map"),
            };
            MapSessionEntry {
                session: Arc::new(Mutex::new(MapSession::new(doc, raw, target, None, None))),
                last_used_seq: seq,
            }
        };

        let mut map = HashMap::new();
        let mut pinned = HashSet::new();
        pinned.insert("m1".to_string());
        map.insert("m1".into(), make_entry(1, 400));
        map.insert("m2".into(), make_entry(2, 400));
        map.insert("m3".into(), make_entry(3, 400));
        evict_map_sessions_lru(&mut map, &pinned, 2, 500, Some("m3"));
        assert!(map.contains_key("m1"));
        assert!(!map.contains_key("m2"));
        assert!(map.contains_key("m3"));
    }

    #[test]
    fn test_window_pin_tracker_shared_ownership_and_release() {
        let mut tracker = WindowPinTracker::default();

        assert!(tracker.set_pin("pip-1", "shp", "shp-1", true));
        assert!(tracker.set_pin("pip-1", "map", "map-2", true));
        assert!(tracker.set_pin("main", "shp", "shp-1", true));
        assert!(tracker.set_pin("pip-2", "vxl", "vxlsess-9", true));

        // Destroying pip-1 releases map-2 immediately, while shp-1 remains pinned by main.
        let mut released = tracker.release_window("pip-1");
        released.sort();
        assert_eq!(released, vec![("map".to_string(), "map-2".to_string())]);
        assert!(tracker.is_pinned("shp", "shp-1"));
        assert!(!tracker.is_pinned("map", "map-2"));
        assert!(tracker.release_window("pip-1").is_empty());

        // Unpinning from main releases the final holder of shp-1.
        assert!(!tracker.set_pin("main", "shp", "shp-1", false));
        assert!(!tracker.is_pinned("shp", "shp-1"));

        // Closing a session directly removes all window references and prunes empty maps.
        tracker.remove_session("vxl", "vxlsess-9");
        assert!(!tracker.is_pinned("vxl", "vxlsess-9"));
        assert!(tracker.by_window.is_empty());
        assert!(tracker.holders.is_empty());
    }

    #[test]
    fn test_background_job_tracking_cancel_all_and_effective_count() {
        let state = AppState::new_for_test();
        assert_eq!(state.active_background_job_count(), 0);
        assert_eq!(state.effective_active_tasks_count(), 0);

        let (vjob_id, v_flag) = state.register_video_job();
        let (mjob_id, m_flag) = state.register_map_job();
        assert!(vjob_id.starts_with("vjob-"));
        assert!(mjob_id.starts_with("mjob-"));
        assert_eq!(state.active_background_job_count(), 2);
        assert_eq!(state.effective_active_tasks_count(), 2);

        // Frontend queued count larger than backend active count raises effective count.
        state.frontend_active_tasks_count.store(5, Ordering::SeqCst);
        assert_eq!(state.effective_active_tasks_count(), 5);
        state.frontend_active_tasks_count.store(1, Ordering::SeqCst);
        assert_eq!(state.effective_active_tasks_count(), 2);

        // Single map job cancellation flips only that job's flag.
        assert!(state.cancel_map_job(&mjob_id));
        assert!(!state.cancel_map_job("mjob-missing"));
        assert!(m_flag.load(Ordering::SeqCst));
        assert!(!v_flag.load(Ordering::SeqCst));

        // cancel_all_background_jobs signals every registered video + map job.
        let (mjob2_id, m2_flag) = state.register_map_job();
        assert_eq!(state.active_background_job_count(), 3);
        assert_eq!(state.cancel_all_background_jobs(), 3);
        assert!(v_flag.load(Ordering::SeqCst));
        assert!(m_flag.load(Ordering::SeqCst));
        assert!(m2_flag.load(Ordering::SeqCst));

        // Finishing jobs removes only matching flag instances.
        let wrong_flag = Arc::new(AtomicBool::new(false));
        state.finish_map_job(&mjob_id, &wrong_flag);
        assert_eq!(state.active_background_job_count(), 3);

        state.finish_video_job(&vjob_id, &v_flag);
        state.finish_map_job(&mjob_id, &m_flag);
        state.finish_map_job(&mjob2_id, &m2_flag);
        assert_eq!(state.active_background_job_count(), 0);
        assert_eq!(state.effective_active_tasks_count(), 1);
        state.frontend_active_tasks_count.store(0, Ordering::SeqCst);
        assert_eq!(state.effective_active_tasks_count(), 0);
    }

    #[test]
    fn test_active_video_staging_dirs_cleanup() {
        let state = AppState::new_for_test();
        let pid = std::process::id();
        let dir_a = std::env::temp_dir().join(format!("ame-vid-stage-test-{}-a", pid));
        let dir_b = std::env::temp_dir().join(format!("ame-vid-stage-test-{}-b", pid));
        std::fs::create_dir_all(&dir_a).expect("create staging dir a");
        std::fs::create_dir_all(&dir_b).expect("create staging dir b");
        std::fs::write(dir_a.join("frame_000000.rgba"), b"abcd").expect("write frame a");
        std::fs::write(dir_b.join("frame_000000.rgba"), b"efgh").expect("write frame b");

        state.register_video_staging_dir(&dir_a);
        state.register_video_staging_dir(&dir_b);
        state.unregister_video_staging_dir(&dir_b);

        let cleaned = state.cleanup_all_video_staging_dirs();
        assert_eq!(cleaned, 1);
        assert!(!dir_a.exists());
        assert!(dir_b.exists());
        assert!(state
            .active_video_staging_dirs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty());

        // Second cleanup is a safe no-op.
        assert_eq!(state.cleanup_all_video_staging_dirs(), 0);

        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn test_os_clipboard_staging_dir_replace_and_cleanup() {
        let base = std::env::temp_dir().join(format!("ame_clip_stage_test_{}", std::process::id()));
        let dir_a = base.join("batch_a");
        let dir_b = base.join("batch_b");
        std::fs::create_dir_all(&dir_a).expect("create clip dir a");
        std::fs::create_dir_all(&dir_b).expect("create clip dir b");
        std::fs::write(dir_a.join("a.shp"), b"123").expect("write a");
        std::fs::write(dir_b.join("b.shp"), b"456").expect("write b");

        let state = AppState::new_for_test();
        state.replace_os_clipboard_staging_dir(Some(dir_a.clone()));
        assert!(dir_a.exists());

        state.replace_os_clipboard_staging_dir(Some(dir_b.clone()));
        assert!(!dir_a.exists());
        assert!(dir_b.exists());

        assert!(state.cleanup_os_clipboard_staging_dir());
        assert!(!dir_b.exists());
        assert!(!state.cleanup_os_clipboard_staging_dir());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_video_frame_queue_rgba_pool_and_owned_batch_push() {
        let w = 4u32;
        let h = 2u32;
        let frame_len = (w * h * 4) as usize;
        let queue = Arc::new(VideoFrameQueue::new(w, h, 4, frame_len * 2).expect("create queue"));

        // Recycle cap is strictly bounded to MAX_VIDEO_FREE_RGBA_BUFS and rejects undersized buffers.
        queue.recycle_rgba_buf(Vec::with_capacity(frame_len - 1));
        for _ in 0..(MAX_VIDEO_FREE_RGBA_BUFS + 6) {
            let mut b = Vec::with_capacity(frame_len + 16);
            b.resize(frame_len, 0xAA);
            queue.recycle_rgba_buf(b);
        }
        assert_eq!(
            queue.free_rgba_bufs.lock().unwrap().len(),
            MAX_VIDEO_FREE_RGBA_BUFS
        );

        let mut b0 = queue.acquire_rgba_buf(frame_len);
        assert_eq!(b0.len(), frame_len);
        assert!(b0.capacity() >= frame_len + 16);
        b0.fill(0x10);
        let ptr0 = b0.as_ptr();

        let mut b1 = queue.acquire_rgba_buf(frame_len);
        b1.fill(0x20);
        let ptr1 = b1.as_ptr();

        queue
            .push_owned_rgba_frames(0, vec![b0, b1])
            .expect("push owned 0..2");

        // Popping returns the exact owned allocations without intermediate `.to_vec()` cloning.
        let popped0 = queue.pop_frame(0).expect("pop 0");
        let popped1 = queue.pop_frame(1).expect("pop 1");
        assert_eq!(popped0.as_ptr(), ptr0);
        assert_eq!(popped1.as_ptr(), ptr1);
        assert!(popped0.iter().all(|&x| x == 0x10));
        assert!(popped1.iter().all(|&x| x == 0x20));

        // Async ingest tracking defers early-EOF until trailing in-flight batches finish pushing.
        queue
            .begin_async_ingest(2, 2, w, h)
            .expect("begin async ingest");
        queue.finish_input();
        let q_bg = Arc::clone(&queue);
        let bg = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            let mut b2 = q_bg.acquire_rgba_buf(frame_len);
            b2.fill(0x30);
            let mut b3 = q_bg.acquire_rgba_buf(frame_len);
            b3.fill(0x40);
            let res = q_bg.push_owned_rgba_frames(2, vec![b2, b3]);
            q_bg.end_async_ingest(res);
        });
        assert!(queue.pop_frame(2).expect("pop 2").iter().all(|&x| x == 0x30));
        assert!(queue.pop_frame(3).expect("pop 3").iter().all(|&x| x == 0x40));
        bg.join().expect("bg joined");
    }

    #[test]
    fn test_multi_window_session_compose_grace_and_transfer_close() {
        let state = AppState::new_for_test();
        let tab_main = SavedTabSession {
            pinned: true,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Dir {
                path: r"C:\Games\RA2".to_string(),
            },
            right_location: None,
        };
        let tab_win2 = SavedTabSession {
            pinned: true,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Dir {
                path: r"C:\Games\TS".to_string(),
            },
            right_location: None,
        };
        let geom_main = WindowGeometry {
            x: 20,
            y: 40,
            width: 1180,
            height: 740,
            maximized: false,
        };
        let geom_win2 = WindowGeometry {
            x: 1210,
            y: 40,
            width: 700,
            height: 740,
            maximized: false,
        };

        state.upsert_live_window_session("main", 0, vec![tab_main.clone()], Some(geom_main.clone()));
        state.upsert_live_window_session("win-2", 0, vec![tab_win2.clone()], Some(geom_win2.clone()));

        let live = vec!["win-2".to_string(), "main".to_string()];
        let (p_geom, sess) = state.compose_multi_window_session(&live, false);
        assert_eq!(p_geom, Some(geom_main.clone()));
        assert_eq!(sess.tabs, vec![tab_main.clone()]);
        assert_eq!(sess.extra_windows.len(), 1);
        assert_eq!(sess.extra_windows[0].window, Some(geom_win2.clone()));
        assert_eq!(sess.extra_windows[0].tabs, vec![tab_win2.clone()]);

        let tab_unpinned = SavedTabSession {
            pinned: false,
            split_enabled: false,
            split_ratio: 0.5,
            active_pane_index: 0,
            left_location: Location::Dir {
                path: r"C:\Games\Temp".to_string(),
            },
            right_location: None,
        };

        // Closing a secondary window with NO pinned tabs must drop it immediately (never reopen it).
        state.upsert_live_window_session(
            "win-unpinned",
            0,
            vec![tab_unpinned.clone()],
            Some(geom_win2.clone()),
        );
        assert!(!state.handle_explorer_window_closed("win-unpinned", None));

        // Closing a secondary window WITH a pinned tab right before closing main retains only its
        // pinned tab(s) within the shutdown grace window.
        state.upsert_live_window_session(
            "win-2",
            0,
            vec![tab_win2.clone(), tab_unpinned],
            Some(geom_win2.clone()),
        );
        assert!(state.handle_explorer_window_closed("win-2", None));
        let (p_geom_exit, sess_exit) =
            state.compose_multi_window_session(&["main".to_string()], true);
        assert_eq!(p_geom_exit, Some(geom_main.clone()));
        assert_eq!(sess_exit.tabs, vec![tab_main.clone()]);
        assert_eq!(sess_exit.extra_windows.len(), 1);
        assert_eq!(sess_exit.extra_windows[0].tabs, vec![tab_win2.clone()]);

        // Transfer-closing a pinned window must NOT record it into recently_closed_windows (no duplicate restore).
        state.upsert_live_window_session("win-3", 0, vec![tab_win2.clone()], Some(geom_win2));
        state.mark_window_closing_for_transfer("win-3");
        assert!(!state.handle_explorer_window_closed("win-3", None));
        let (_, sess_after_merge) =
            state.compose_multi_window_session(&["main".to_string()], true);
        assert_eq!(sess_after_merge.extra_windows.len(), 1);
    }
}
