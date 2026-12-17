//! Tauri v2 IPC commands for C&C `.fnt` font inspection, glyph editing, undo/redo,
//! coverage analysis (CSF / text / language presets), visual diffing, native file picking,
//! binary saving, and RGBA PNG export.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_single_output, OutputSaveOptions, SwapLockBehavior,
};
use crate::error::{AmeError, AmeResult};
use crate::media::csf::parse_csf_bytes;
use crate::media::fnt::{
    compare_fnt_documents, convert_fnt_document, coverage_preset_codes, decode_base64_bounded,
    encode_base64, extract_unique_codes_from_text, parse_fnt, serialize_fnt, FntAutoGuidesDto,
    FntConvertStats, FntCoverageReport, FntDiagnosticDto, FntDiffResponse, FntDocument, FntEditOp,
    FntFormat, FntGlyphBatchResponse, FntGlyphDto, FntUnicodeBlockDto,
};
use crate::media::{read_target_bytes, MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::ConflictPolicy;
use crate::state::AppState;

const MAX_FNT_READ_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FNT_SESSIONS: usize = 16;
const MAX_FNT_UNDO_DEPTH: usize = 40;
const MAX_FNT_PNG_DIM: u32 = 16_384;
const MAX_FNT_PNG_RGBA_BYTES: usize = 128 * 1024 * 1024;
const MAX_INLINE_UPDATED_GLYPHS: usize = 256;

const FNT_EXPORT_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Font PNG exports cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-fnt-png",
    swap_lock: SwapLockBehavior::ReturnResult,
};

const FNT_FILE_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "Font files cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-fnt-save",
    swap_lock: SwapLockBehavior::ReturnResult,
};

static FNT_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);
static FNT_SESSION_STORE: OnceLock<Mutex<FntSessionStore>> = OnceLock::new();

struct FntUndoEntry {
    doc: FntDocument,
    revision: u64,
    affected_codes: Option<Vec<u32>>,
}

struct FntEditSession {
    doc: FntDocument,
    original_doc: Arc<FntDocument>,
    undo_stack: VecDeque<FntUndoEntry>,
    redo_stack: Vec<FntUndoEntry>,
    revision: u64,
    saved_revision: u64,
    next_rev_seq: u64,
}

impl FntEditSession {
    fn new(doc: FntDocument) -> Self {
        let original_doc = Arc::new(doc.clone());
        Self {
            doc,
            original_doc,
            undo_stack: VecDeque::new(),
            redo_stack: Vec::new(),
            revision: 0,
            saved_revision: 0,
            next_rev_seq: 1,
        }
    }

    fn is_dirty(&self) -> bool {
        self.revision != self.saved_revision
    }

    fn summary(&self, session_id: &str) -> FntSessionSummary {
        FntSessionSummary {
            session_id: session_id.to_string(),
            format_id: self.doc.format.format_id().to_string(),
            format_label: self.doc.format.format_label().to_string(),
            bpp: self.doc.format.bpp(),
            is_unicode: self.doc.format.is_unicode(),
            file_size: self.doc.file_size,
            font_width: self.doc.font_width,
            font_height: self.doc.font_height,
            font_data_height: self.doc.font_data_height,
            stride: self.doc.stride,
            ideograph_width: self.doc.ideograph_width,
            symbol_count: self.doc.symbol_count,
            defined_glyph_count: self.doc.defined_glyph_count,
            unique_glyph_count: self.doc.unique_glyph_count,
            shared_glyph_count: self.doc.shared_glyph_count,
            diagnostics: self.doc.diagnostics.clone(),
            blocks: self.doc.unicode_blocks.clone(),
            auto_guides: self.doc.compute_auto_guides(),
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            dirty: self.is_dirty(),
        }
    }

    fn apply_op(
        &mut self,
        session_id: &str,
        op: &FntEditOp,
        compare_doc: Option<&FntDocument>,
    ) -> AmeResult<FntEditResult> {
        let prev_snapshot = self.doc.clone();
        let prev_rev = self.revision;
        let orig = Arc::clone(&self.original_doc);

        let mut working = self.doc.clone();
        let affected = working.apply_edit_op(op, &orig, compare_doc)?;
        let full_refresh = affected.len() > MAX_INLINE_UPDATED_GLYPHS;

        if !affected.is_empty() {
            if self.undo_stack.len() >= MAX_FNT_UNDO_DEPTH {
                self.undo_stack.pop_front();
            }
            self.undo_stack.push_back(FntUndoEntry {
                doc: prev_snapshot,
                revision: prev_rev,
                affected_codes: if full_refresh {
                    None
                } else {
                    Some(affected.clone())
                },
            });
            self.redo_stack.clear();
            self.revision = self.next_rev_seq;
            self.next_rev_seq = self.next_rev_seq.wrapping_add(1).max(1);
            self.doc = working;
        }

        let mut updated_glyphs = Vec::new();
        if !full_refresh {
            for &cp in &affected {
                if let Some(dto) = self.doc.glyph_dto(cp) {
                    updated_glyphs.push(dto);
                }
            }
        }
        let summary = self.summary(session_id);
        Ok(FntEditResult {
            summary,
            affected_codes: if full_refresh { Vec::new() } else { affected },
            updated_glyphs,
            full_refresh,
        })
    }

    fn undo_redo(&mut self, session_id: &str, direction: &str) -> AmeResult<FntEditResult> {
        let dir = direction.trim().to_ascii_lowercase();
        let prev_defined = self.doc.defined_glyph_count;
        let prev_font_w = self.doc.font_width;
        let prev_font_h = self.doc.font_height;
        let prev_block_count = self.doc.unicode_blocks.len();

        let swapped_codes: Option<Option<Vec<u32>>> = match dir.as_str() {
            "undo" => {
                if let Some(prev) = self.undo_stack.pop_back() {
                    let codes = prev.affected_codes.clone();
                    let cur = FntUndoEntry {
                        doc: std::mem::replace(&mut self.doc, prev.doc),
                        revision: self.revision,
                        affected_codes: prev.affected_codes,
                    };
                    self.revision = prev.revision;
                    self.redo_stack.push(cur);
                    Some(codes)
                } else {
                    None
                }
            }
            "redo" => {
                if let Some(next) = self.redo_stack.pop() {
                    let codes = next.affected_codes.clone();
                    let cur = FntUndoEntry {
                        doc: std::mem::replace(&mut self.doc, next.doc),
                        revision: self.revision,
                        affected_codes: next.affected_codes,
                    };
                    self.revision = next.revision;
                    self.undo_stack.push_back(cur);
                    Some(codes)
                } else {
                    None
                }
            }
            other => {
                return Err(AmeError::DecodeError(format!(
                    "Invalid undo/redo direction '{other}' (expected 'undo' or 'redo')."
                )));
            }
        };

        let summary = self.summary(session_id);
        let Some(maybe_codes) = swapped_codes else {
            return Ok(FntEditResult {
                summary,
                affected_codes: Vec::new(),
                updated_glyphs: Vec::new(),
                full_refresh: false,
            });
        };

        let structural_change = self.doc.defined_glyph_count != prev_defined
            || self.doc.font_width != prev_font_w
            || self.doc.font_height != prev_font_h
            || self.doc.unicode_blocks.len() != prev_block_count;

        if !structural_change {
            if let Some(codes) = maybe_codes {
                if codes.len() <= MAX_INLINE_UPDATED_GLYPHS {
                    let mut updated_glyphs = Vec::with_capacity(codes.len());
                    for &cp in &codes {
                        if let Some(dto) = self.doc.glyph_dto(cp) {
                            updated_glyphs.push(dto);
                        }
                    }
                    return Ok(FntEditResult {
                        summary,
                        affected_codes: codes,
                        updated_glyphs,
                        full_refresh: false,
                    });
                }
            }
        }

        Ok(FntEditResult {
            summary,
            affected_codes: Vec::new(),
            updated_glyphs: Vec::new(),
            full_refresh: true,
        })
    }
}

#[derive(Default)]
struct FntSessionStore {
    sessions: HashMap<String, FntEditSession>,
    order: VecDeque<String>,
}

impl FntSessionStore {
    fn insert(&mut self, doc: FntDocument) -> (String, FntSessionSummary) {
        while self.sessions.len() >= MAX_FNT_SESSIONS {
            if let Some(oldest) = self.order.pop_front() {
                self.sessions.remove(&oldest);
            } else {
                break;
            }
        }
        let seq = FNT_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let id = format!("fnt_{seq}");
        let session = FntEditSession::new(doc);
        let summary = session.summary(&id);
        self.sessions.insert(id.clone(), session);
        self.order.push_back(id.clone());
        (id, summary)
    }

    fn touch(&mut self, session_id: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == session_id) {
            self.order.remove(pos);
            self.order.push_back(session_id.to_string());
        }
    }

    fn clone_doc(&mut self, session_id: &str) -> AmeResult<FntDocument> {
        let doc = self
            .sessions
            .get(session_id)
            .map(|s| s.doc.clone())
            .ok_or_else(|| {
                AmeError::NotFound(format!("Font session '{session_id}' not found or expired."))
            })?;
        self.touch(session_id);
        Ok(doc)
    }

    fn remove(&mut self, session_id: &str) -> bool {
        if let Some(pos) = self.order.iter().position(|k| k == session_id) {
            self.order.remove(pos);
        }
        self.sessions.remove(session_id).is_some()
    }
}

fn session_store() -> &'static Mutex<FntSessionStore> {
    FNT_SESSION_STORE.get_or_init(|| Mutex::new(FntSessionStore::default()))
}

fn clone_fnt_session_doc(session_id: &str) -> AmeResult<FntDocument> {
    let mut guard = session_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.clone_doc(session_id)
}

/// Summary metadata returned when opening or mutating a `.fnt` session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FntSessionSummary {
    pub session_id: String,
    pub format_id: String,
    pub format_label: String,
    pub bpp: u8,
    pub is_unicode: bool,
    pub file_size: u64,
    pub font_width: u32,
    pub font_height: u32,
    pub font_data_height: u32,
    pub stride: u32,
    pub ideograph_width: u32,
    pub symbol_count: usize,
    pub defined_glyph_count: usize,
    pub unique_glyph_count: usize,
    pub shared_glyph_count: usize,
    pub diagnostics: Vec<FntDiagnosticDto>,
    pub blocks: Vec<FntUnicodeBlockDto>,
    pub auto_guides: FntAutoGuidesDto,
    pub can_undo: bool,
    pub can_redo: bool,
    pub dirty: bool,
}

/// Response returned after mutating or undoing/redoing a font editing session.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FntEditResult {
    pub summary: FntSessionSummary,
    pub affected_codes: Vec<u32>,
    pub updated_glyphs: Vec<FntGlyphDto>,
    pub full_refresh: bool,
}

/// Source specification for missing/placeholder character coverage checks.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FntCoverageSource {
    Text { text: String },
    Preset { preset_id: String },
    Csf { target: MediaTarget },
}

/// Response returned when saving a `.fnt` editing session to disk or into a MIX archive.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FntSaveResult {
    pub save_result: MediaSaveResult,
    pub file_size: u64,
    pub summary: FntSessionSummary,
}

fn encode_rgba8_png(width: u32, height: u32, rgba: &[u8]) -> AmeResult<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| AmeError::DecodeError(format!("PNG header encode failed: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| AmeError::DecodeError(format!("PNG pixel encode failed: {e}")))?;
    }
    Ok(out)
}

#[tauri::command]
pub async fn open_fnt_session(target: MediaTarget) -> AmeResult<FntSessionSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(target, MediaTarget::BuiltinPalette { .. }) {
            return Err(AmeError::UnsupportedFormat(
                "Built-in palette targets cannot be opened as font files.".to_string(),
            ));
        }
        let raw = read_target_bytes(&target, MAX_FNT_READ_BYTES)?;
        let doc = parse_fnt(&raw)?;
        let (_session_id, summary) = {
            let mut guard = session_store()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.insert(doc)
        };
        Ok(summary)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn close_fnt_session(session_id: String) -> AmeResult<bool> {
    let mut guard = session_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    Ok(guard.remove(&session_id))
}

#[tauri::command]
pub async fn get_fnt_glyphs(
    session_id: String,
    start: Option<u32>,
    end: Option<u32>,
    codes: Option<Vec<u32>>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> AmeResult<FntGlyphBatchResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let doc = clone_fnt_session_doc(&session_id)?;
        Ok(doc.query_glyphs(&session_id, start, end, codes.as_deref(), offset, limit))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn compare_fnt_sessions(
    left_session_id: String,
    right_session_id: String,
) -> AmeResult<FntDiffResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let left = clone_fnt_session_doc(&left_session_id)?;
        let right = clone_fnt_session_doc(&right_session_id)?;
        Ok(compare_fnt_documents(
            &left_session_id,
            &left,
            &right_session_id,
            &right,
        ))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn fnt_edit_op(session_id: String, op: FntEditOp) -> AmeResult<FntEditResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let compare_doc = match &op {
            FntEditOp::ApplyDiffFromSession {
                source_session_id, ..
            } => Some(clone_fnt_session_doc(source_session_id)?),
            _ => None,
        };

        let mut guard = session_store()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.touch(&session_id);
        let session = guard.sessions.get_mut(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("Font session '{session_id}' not found or expired."))
        })?;

        session.apply_op(&session_id, &op, compare_doc.as_ref())
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn fnt_undo_redo(session_id: String, direction: String) -> AmeResult<FntEditResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = session_store()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.touch(&session_id);
        let session = guard.sessions.get_mut(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("Font session '{session_id}' not found or expired."))
        })?;

        session.undo_redo(&session_id, &direction)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn fnt_check_coverage(
    session_id: String,
    source: FntCoverageSource,
    compare_session_id: Option<String>,
) -> AmeResult<FntCoverageReport> {
    tauri::async_runtime::spawn_blocking(move || {
        let doc = clone_fnt_session_doc(&session_id)?;
        let compare_doc = match compare_session_id {
            Some(ref cid) if !cid.trim().is_empty() => Some(clone_fnt_session_doc(cid)?),
            _ => None,
        };

        let codes: Vec<u32> = match source {
            FntCoverageSource::Text { text } => extract_unique_codes_from_text(&text),
            FntCoverageSource::Preset { preset_id } => coverage_preset_codes(&preset_id)?,
            FntCoverageSource::Csf { target } => {
                let raw = read_target_bytes(&target, MAX_FNT_READ_BYTES)?;
                let csf = parse_csf_bytes(&raw)?;
                let mut set = BTreeSet::new();
                for lbl in &csf.labels {
                    for s in &lbl.strings {
                        for ch in s.value.chars() {
                            let cp = ch as u32;
                            if cp > 0x20 && cp != 0x7F && cp <= 0xFFFF {
                                set.insert(cp);
                            }
                        }
                    }
                }
                set.into_iter().collect()
            }
        };

        Ok(doc.check_coverage(&codes, compare_doc.as_ref()))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fnt_save_session(
    app: AppHandle,
    session_id: String,
    dest: MediaSaveDest,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
    mark_clean: Option<bool>,
) -> AmeResult<FntSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let doc_snapshot = clone_fnt_session_doc(&session_id)?;
        let fnt_bytes = serialize_fnt(&doc_snapshot)?;
        let file_size = fnt_bytes.len() as u64;

        let policy = if conflict_policy.is_some() {
            parse_conflict_policy_str(conflict_policy.as_deref())
        } else if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let state = app.state::<AppState>();
        let save_result = save_single_output(
            &state,
            &fnt_bytes,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "fntSaved",
            FNT_FILE_SAVE_OPTS,
        )?;

        let is_swap_locked = save_result
            .transfer_result
            .as_ref()
            .is_some_and(|r| r.status == "swapLocked");

        let summary = {
            let mut guard = session_store()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let session = guard.sessions.get_mut(&session_id).ok_or_else(|| {
                AmeError::NotFound(format!("Font session '{session_id}' not found or expired."))
            })?;
            if !is_swap_locked && mark_clean.unwrap_or(true) {
                session.doc.file_size = file_size;
                session.saved_revision = session.revision;
                session.original_doc = Arc::new(session.doc.clone());
            }
            session.summary(&session_id)
        };

        Ok(FntSaveResult {
            save_result,
            file_size,
            summary,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn pick_fnt_file(kind: Option<String>) -> AmeResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let is_csf = kind
            .as_deref()
            .is_some_and(|k| k.eq_ignore_ascii_case("csf"));
        let picked = if is_csf {
            rfd::FileDialog::new()
                .set_title("Open CSF String Table")
                .add_filter("CSF string tables (*.csf)", &["csf"])
                .pick_file()
        } else {
            rfd::FileDialog::new()
                .set_title("Open Font File")
                .add_filter("Font files (*.fnt)", &["fnt"])
                .pick_file()
        };
        Ok(picked.map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_fnt_png(
    app: AppHandle,
    width: u32,
    height: u32,
    rgba_b64: String,
    dest: MediaSaveDest,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        if width == 0 || height == 0 || width > MAX_FNT_PNG_DIM || height > MAX_FNT_PNG_DIM {
            return Err(AmeError::DecodeError(format!(
                "Export dimensions {}x{} are out of range (1..={MAX_FNT_PNG_DIM}).",
                width, height
            )));
        }
        let expected_bytes = (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| AmeError::DecodeError("Export image dimensions overflow.".to_string()))?;
        if expected_bytes > MAX_FNT_PNG_RGBA_BYTES {
            return Err(AmeError::DecodeError(format!(
                "Export image exceeds maximum 128 MiB RGBA buffer limit ({}x{}).",
                width, height
            )));
        }

        let rgba = decode_base64_bounded(&rgba_b64, expected_bytes)?;
        if rgba.len() != expected_bytes {
            return Err(AmeError::DecodeError(format!(
                "Decoded RGBA length ({} bytes) does not match {}x{}x4 ({expected_bytes} bytes).",
                rgba.len(),
                width,
                height
            )));
        }

        let png_bytes = encode_rgba8_png(width, height, &rgba)?;
        let policy = if conflict_policy.is_some() {
            parse_conflict_policy_str(conflict_policy.as_deref())
        } else if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let state = app.state::<AppState>();
        save_single_output(
            &state,
            &png_bytes,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "fntPngExported",
            FNT_EXPORT_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

/// Response returned when converting and saving a `.fnt` session into another font format.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FntConvertSaveResult {
    pub save_result: MediaSaveResult,
    pub file_size: u64,
    pub target_format_id: String,
    pub stats: FntConvertStats,
}

/// System-installed TrueType or OpenType font face entry exposed for rasterization import.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontInfo {
    pub display_name: String,
    pub family: String,
    pub path: String,
    pub is_collection: bool,
}

/// Validated TrueType/OpenType binary payload returned to the frontend `FontFace` rasterizer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontFaceBytesResult {
    pub file_name: String,
    pub bytes_b64: String,
    pub is_collection: bool,
}

const MAX_FONT_FACE_BYTES: u64 = 32 * 1024 * 1024;

fn is_valid_font_face_magic(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 12 {
        return None;
    }
    let tag = &bytes[0..4];
    if tag == [0x00, 0x01, 0x00, 0x00] || tag == b"OTTO" || tag == b"true" {
        Some(false)
    } else if tag == b"ttcf" {
        Some(true)
    } else {
        None
    }
}

fn clean_registry_font_family(raw_name: &str) -> String {
    let mut s = raw_name.trim().to_string();
    for suffix in [" (TrueType)", " (OpenType)", " (All res)", " (VGA res)"] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped.trim().to_string();
        }
    }
    if let Some((head, _)) = s.split_once('&') {
        s = head.trim().to_string();
    }
    s
}

#[cfg(windows)]
fn enumerate_windows_system_fonts() -> Vec<SystemFontInfo> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let win_dir = std::env::var_os("WINDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let sys_fonts_dir = win_dir.join("Fonts");
    let user_fonts_dir = std::env::var_os("LOCALAPPDATA")
        .map(|v| PathBuf::from(v).join("Microsoft").join("Windows").join("Fonts"));

    let mut seen_paths: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<SystemFontInfo> = Vec::new();

    let roots: [(winreg::HKEY, Option<PathBuf>); 2] = [
        (HKEY_LOCAL_MACHINE, Some(sys_fonts_dir.clone())),
        (HKEY_CURRENT_USER, user_fonts_dir.clone()),
    ];

    for (hive, base_dir) in roots {
        let Ok(key) = RegKey::predef(hive)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts")
        else {
            continue;
        };
        for item in key.enum_values().flatten() {
            let (raw_name, reg_val) = item;
            let raw_path = reg_val.to_string();
            let trimmed_path = raw_path.trim().trim_matches('"');
            if trimmed_path.is_empty() {
                continue;
            }
            let lower = trimmed_path.to_ascii_lowercase();
            let is_collection = lower.ends_with(".ttc");
            if !lower.ends_with(".ttf") && !lower.ends_with(".otf") && !is_collection {
                continue;
            }
            let candidate = PathBuf::from(trimmed_path);
            let resolved = if candidate.is_absolute() {
                candidate
            } else if let Some(ref base) = base_dir {
                let p = base.join(&candidate);
                if p.is_file() {
                    p
                } else {
                    sys_fonts_dir.join(&candidate)
                }
            } else {
                sys_fonts_dir.join(&candidate)
            };
            if !resolved.is_file() {
                continue;
            }
            let path_str = resolved.to_string_lossy().into_owned();
            let norm_key = path_str.to_ascii_lowercase();
            if seen_paths.contains_key(&norm_key) {
                continue;
            }
            let display_name = raw_name
                .trim()
                .trim_end_matches(" (TrueType)")
                .trim_end_matches(" (OpenType)")
                .trim()
                .to_string();
            let family = clean_registry_font_family(&raw_name);
            seen_paths.insert(norm_key, out.len());
            out.push(SystemFontInfo {
                display_name,
                family,
                path: path_str,
                is_collection,
            });
        }
    }

    out.sort_by(|a, b| {
        a.display_name
            .to_ascii_lowercase()
            .cmp(&b.display_name.to_ascii_lowercase())
    });
    out
}

#[cfg(not(windows))]
fn enumerate_windows_system_fonts() -> Vec<SystemFontInfo> {
    Vec::new()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fnt_convert_session(
    app: AppHandle,
    session_id: String,
    target_format: String,
    encoding: Option<String>,
    fg_index: Option<u8>,
    remap_depth: Option<bool>,
    dest: MediaSaveDest,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<FntConvertSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let src_doc = clone_fnt_session_doc(&session_id)?;
        let dst_fmt = FntFormat::from_id(&target_format)?;
        let enc = encoding.as_deref().unwrap_or("win1252");
        let fg = fg_index.unwrap_or(15);
        let scale = remap_depth.unwrap_or(false);

        let (converted_doc, stats) = convert_fnt_document(&src_doc, dst_fmt, enc, fg, scale)?;
        let fnt_bytes = serialize_fnt(&converted_doc)?;
        let file_size = fnt_bytes.len() as u64;

        let policy = if conflict_policy.is_some() {
            parse_conflict_policy_str(conflict_policy.as_deref())
        } else if dest.overwrite {
            ConflictPolicy::Overwrite
        } else {
            ConflictPolicy::KeepBoth
        };

        let state = app.state::<AppState>();
        let save_result = save_single_output(
            &state,
            &fnt_bytes,
            dest.location,
            dest.file_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "fntConverted",
            FNT_FILE_SAVE_OPTS,
        )?;

        Ok(FntConvertSaveResult {
            save_result,
            file_size,
            target_format_id: dst_fmt.format_id().to_string(),
            stats,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn list_system_fonts() -> AmeResult<Vec<SystemFontInfo>> {
    tauri::async_runtime::spawn_blocking(move || Ok(enumerate_windows_system_fonts()))
        .await
        .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn pick_font_face_file() -> AmeResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = rfd::FileDialog::new()
            .set_title("Open TrueType / OpenType Font")
            .add_filter("Font files (*.ttf, *.otf)", &["ttf", "otf"])
            .pick_file();
        Ok(picked.map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn read_font_face_bytes(path: String) -> AmeResult<FontFaceBytesResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let pb = PathBuf::from(path.trim());
        let meta = fs::metadata(&pb).map_err(|e| {
            AmeError::NotFound(format!("Cannot open font file '{}': {e}", pb.display()))
        })?;
        if meta.len() > MAX_FONT_FACE_BYTES {
            return Err(AmeError::DecodeError(format!(
                "Font file exceeds the 32 MiB size limit ({} bytes).",
                meta.len()
            )));
        }
        let raw = fs::read(&pb)
            .map_err(|e| AmeError::Io(format!("Failed reading font file '{}': {e}", pb.display())))?;
        let Some(is_collection) = is_valid_font_face_magic(&raw) else {
            return Err(AmeError::UnsupportedFormat(
                "Selected file is not a valid TrueType (.ttf) or OpenType (.otf) font.".to_string(),
            ));
        };
        let file_name = pb
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "font.ttf".to_string());
        Ok(FontFaceBytesResult {
            file_name,
            bytes_b64: encode_base64(&raw),
            is_collection,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::fnt::{FntBatchAction, FntBitmapBlock, FntFormat};

    #[test]
    fn encode_rgba8_png_produces_valid_png_signature() {
        let rgba = [255u8, 170, 0, 255, 0, 255, 170, 255];
        let png = encode_rgba8_png(2, 1, &rgba).expect("encode png");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
    }

    #[test]
    fn fnt_edit_op_and_coverage_deserialize_camel_case_contract() {
        let payloads = [
            r#"{"kind":"setGlyphPixels","code":65,"width":2,"height":2,"yOffset":1,"pixelsB64":"AQAAAA==","autoUnlink":false}"#,
            r#"{"kind":"setGlyphMetrics","code":65,"width":8,"height":17,"yOffset":0,"autoUnlink":true}"#,
            r#"{"kind":"shiftGlyph","code":65,"dx":-1,"dy":1,"expand":true,"autoUnlink":false}"#,
            r#"{"kind":"autoFitWidth","codes":[65,66],"padding":2,"autoUnlink":false}"#,
            r#"{"kind":"cloneGlyph","targetCode":193,"sourceCode":65,"autoUnlink":true}"#,
            r#"{"kind":"unlinkShared","code":65}"#,
            r#"{"kind":"restoreGlyphOriginal","code":65}"#,
            r#"{"kind":"addGlyphs","codes":[193,209],"prefillBase":true,"defaultWidth":8,"overwriteExisting":false}"#,
            r#"{"kind":"deleteGlyphs","codes":[193]}"#,
            r#"{"kind":"batchOp","codes":[],"action":"equalizeDigits","autoUnlink":true}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"setFixedWidth","width":10,"center":true,"autoUnlink":true}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"centerHorizontal","autoUnlink":false}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"shift","dx":1,"dy":0,"expand":true,"autoUnlink":true}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"autoFitWidth","padding":1,"autoUnlink":true}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"replaceColor","fromIndex":1,"toIndex":15,"autoUnlink":false}"#,
            r#"{"kind":"batchOp","codes":[65],"action":"clearPixels","autoUnlink":true}"#,
            r#"{"kind":"applyDiffFromSession","sourceSessionId":"fnt_2","codes":[65,66],"allowDelete":false}"#,
            r#"{"kind":"importRasterizedGlyphs","glyphs":[{"code":65,"width":2,"height":2,"yOffset":1,"pixelsB64":"AQAAAA=="}],"overwriteExisting":true}"#,
        ];

        for raw in payloads {
            let parsed: FntEditOp =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("failed on {raw}: {e}"));
            match parsed {
                FntEditOp::SetGlyphPixels {
                    y_offset,
                    pixels_b64,
                    auto_unlink,
                    ..
                } => {
                    assert_eq!(y_offset, 1);
                    assert_eq!(pixels_b64, "AQAAAA==");
                    assert!(!auto_unlink);
                }
                FntEditOp::BatchOp {
                    batch:
                        FntBatchAction::ReplaceColor {
                            from_index,
                            to_index,
                        },
                    auto_unlink,
                    ..
                } => {
                    assert_eq!(from_index, 1);
                    assert_eq!(to_index, 15);
                    assert!(!auto_unlink);
                }
                FntEditOp::ApplyDiffFromSession {
                    source_session_id,
                    allow_delete,
                    ..
                } => {
                    assert_eq!(source_session_id, "fnt_2");
                    assert!(!allow_delete);
                }
                _ => {}
            }
        }

        let cov_preset: FntCoverageSource =
            serde_json::from_str(r#"{"kind":"preset","presetId":"es"}"#)
                .expect("deserialize preset coverage source");
        assert!(matches!(cov_preset, FntCoverageSource::Preset { preset_id } if preset_id == "es"));

        let cov_text: FntCoverageSource =
            serde_json::from_str(r#"{"kind":"text","text":"Hola"}"#)
                .expect("deserialize text coverage source");
        assert!(matches!(cov_text, FntCoverageSource::Text { text } if text == "Hola"));
    }

    #[test]
    fn fnt_edit_session_stroke_width_undo_redo_roundtrip() {
        let mut index_table = vec![0u16; 0x0043];
        index_table[0x0041] = 1;
        index_table[0x0042] = 2;
        let orig_pixels = vec![
            0, 1, 0, 0, //
            1, 0, 1, 0, //
            1, 1, 1, 0, //
            1, 0, 1, 0, //
        ];
        let mut doc = FntDocument {
            format: FntFormat::BitFontUnicode,
            file_size: 256,
            font_width: 8,
            font_height: 4,
            font_data_height: 4,
            stride: 1,
            ideograph_width: 8,
            symbol_count: index_table.len(),
            defined_glyph_count: 2,
            unique_glyph_count: 2,
            shared_glyph_count: 0,
            index_table,
            blocks: vec![
                Arc::new(FntBitmapBlock {
                    width: 4,
                    height: 4,
                    y_offset: 0,
                    pixels: orig_pixels.clone(),
                }),
                Arc::new(FntBitmapBlock {
                    width: 8,
                    height: 4,
                    y_offset: 0,
                    pixels: vec![1u8; 32],
                }),
            ],
            block_usage_counts: vec![1, 1],
            diagnostics: Vec::new(),
            unicode_blocks: Vec::new(),
        };
        doc.recompute_stats();

        let mut session = FntEditSession::new(doc);
        assert!(!session.summary("fnt_test").can_undo);
        assert!(!session.summary("fnt_test").dirty);

        // Apply a painted pixel stroke deserialized from frontend camelCase JSON.
        let stroke_op: FntEditOp = serde_json::from_str(
            r#"{"kind":"setGlyphPixels","code":65,"width":4,"height":4,"yOffset":0,"pixelsB64":"AQEBAAEBAQEBAAEBAQEBAQ==","autoUnlink":true}"#,
        )
        .expect("deserialize stroke op");
        let stroke_res = session
            .apply_op("fnt_test", &stroke_op, None)
            .expect("apply stroke");
        assert!(stroke_res.summary.can_undo);
        assert!(!stroke_res.summary.can_redo);
        assert!(stroke_res.summary.dirty);
        assert!(!stroke_res.full_refresh);
        assert_eq!(stroke_res.affected_codes, vec![65]);
        assert_eq!(session.doc.glyph_view(65).expect("glyph A").pixels[0], 1);

        // Resize glyph width from 4 to 6 via frontend camelCase JSON.
        let width_op: FntEditOp = serde_json::from_str(
            r#"{"kind":"setGlyphMetrics","code":65,"width":6,"height":4,"yOffset":0,"autoUnlink":true}"#,
        )
        .expect("deserialize metrics op");
        let width_res = session
            .apply_op("fnt_test", &width_op, None)
            .expect("apply width change");
        assert_eq!(session.doc.glyph_view(65).expect("glyph A").width, 6);
        assert!(!width_res.full_refresh);

        // Undo width change -> surgical refresh restores width 4.
        let undo1 = session.undo_redo("fnt_test", "undo").expect("undo width");
        assert!(!undo1.full_refresh);
        assert_eq!(undo1.affected_codes, vec![65]);
        assert_eq!(session.doc.glyph_view(65).expect("glyph A").width, 4);
        assert!(undo1.summary.can_undo);
        assert!(undo1.summary.can_redo);
        assert!(undo1.summary.dirty);

        // Undo pixel stroke -> restores original pixels and clears dirty flag.
        let undo2 = session.undo_redo("fnt_test", "undo").expect("undo stroke");
        assert!(!undo2.full_refresh);
        assert_eq!(undo2.affected_codes, vec![65]);
        assert_eq!(
            session.doc.glyph_view(65).expect("glyph A").pixels,
            orig_pixels.as_slice()
        );
        assert!(!undo2.summary.can_undo);
        assert!(undo2.summary.can_redo);
        assert!(!undo2.summary.dirty);

        // Redo pixel stroke -> re-applies painted pixels cleanly.
        let redo1 = session.undo_redo("fnt_test", "redo").expect("redo stroke");
        assert!(!redo1.full_refresh);
        assert_eq!(session.doc.glyph_view(65).expect("glyph A").pixels[0], 1);
        assert!(redo1.summary.can_undo);
        assert!(redo1.summary.can_redo);
        assert!(redo1.summary.dirty);
    }
}
