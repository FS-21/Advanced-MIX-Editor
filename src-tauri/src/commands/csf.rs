//! Tauri v2 IPC commands for CSF string table creation, saving, import, export, and diffing.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::commands::io_helpers::{
    parse_conflict_policy_str, save_single_output, OutputSaveOptions, SwapLockBehavior,
};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::validate_filename;
use crate::media::csf::{
    compare_csf_import, diff_csf_documents, export_csf_to_bytes, filter_csf_document_indices,
    parse_csf_bytes, parse_csf_import_bytes, write_csf_bytes, CsfDiffResultDto, CsfDocumentInput,
    CsfFormat, CsfImportContentMode, CsfImportPreviewResult, CsfLabelDto, CSF_DEFAULT_VERSION,
    MAX_CSF_BYTES,
};
use crate::media::{read_target_bytes, MediaSaveResult, MediaTarget};
use crate::mix::Location;
use crate::state::{canonical_clean_path, strip_verbatim_prefix, AppState};

static CSF_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const CSF_SAVE_OPTS: OutputSaveOptions<'static> = OutputSaveOptions {
    bag_unsupported_msg: "CSF string tables cannot be saved inside .bag audio banks.",
    stage_prefix: "ame-csf",
    swap_lock: SwapLockBehavior::Error,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsfExportFileResponse {
    pub saved_path: String,
    pub exported_labels: usize,
    pub exported_strings: usize,
}

fn ensure_non_bag_destination(dest: &Location) -> AmeResult<()> {
    if matches!(dest, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "CSF string tables cannot be saved inside .bag audio banks.".to_string(),
        ));
    }
    Ok(())
}

/// Validates a CSF filename (rejecting path separators & invalid Windows names) and appends
/// `.csf` when the supplied name has no extension.
fn normalize_csf_filename(raw: &str) -> AmeResult<String> {
    let valid = validate_filename(raw)?;
    let has_ext = Path::new(&valid)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if has_ext {
        Ok(valid)
    } else {
        validate_filename(&format!("{}.csf", valid))
    }
}

fn read_disk_csf_source(raw_path: &str) -> AmeResult<(String, Vec<u8>)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(AmeError::InvalidPath("Source file path is empty.".to_string()));
    }
    let path = Path::new(trimmed);
    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(AmeError::InvalidPath(format!(
            "'{}' is not a readable file.",
            path.display()
        )));
    }
    if meta.len() > MAX_CSF_BYTES {
        return Err(AmeError::Io(format!(
            "File '{}' exceeds maximum allowed CSF/interchange size ({} MiB).",
            path.display(),
            MAX_CSF_BYTES / (1024 * 1024)
        )));
    }
    let bytes = fs::read(path)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(trimmed)
        .to_string();
    Ok((name, bytes))
}

fn read_source_bytes_either(
    source_path: Option<String>,
    source_target: Option<MediaTarget>,
    kind_label: &str,
) -> AmeResult<(String, Vec<u8>)> {
    if let Some(target) = source_target {
        let name = target.display_name();
        let bytes = read_target_bytes(&target, MAX_CSF_BYTES)?;
        return Ok((name, bytes));
    }
    if let Some(path) = source_path {
        if !path.trim().is_empty() {
            return read_disk_csf_source(&path);
        }
    }
    Err(AmeError::InvalidPath(format!(
        "No {} file path or archive target was provided.",
        kind_label
    )))
}

fn parse_csv_delimiter_opt(raw: Option<&str>) -> AmeResult<Option<char>> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if s.is_empty() {
        return Ok(None);
    }
    if s == "\t" || s.eq_ignore_ascii_case("tab") || s == "\\t" {
        return Ok(Some('\t'));
    }
    let ch = s.chars().next().unwrap();
    if s.chars().count() != 1 || matches!(ch, '"' | '\r' | '\n' | '\0') {
        return Err(AmeError::InvalidName(format!(
            "Invalid CSV delimiter '{}'.",
            s
        )));
    }
    Ok(Some(ch))
}

fn format_filter_spec(format: CsfFormat) -> (&'static str, &'static str) {
    match format {
        CsfFormat::Csf => ("CSF String Table (*.csf)", "csf"),
        CsfFormat::Txt => ("Structured Text (*.txt)", "txt"),
        CsfFormat::KeysTxt => ("Keys Text (*.txt)", "txt"),
        CsfFormat::Csv => ("CSV Table (*.csv)", "csv"),
        CsfFormat::Tsv => ("TSV Table (*.tsv)", "tsv"),
        CsfFormat::Json => ("JSON (*.json)", "json"),
        CsfFormat::Str => ("String Definitions (*.str)", "str"),
    }
}

fn suggested_export_name(default_name: &str, format: CsfFormat) -> String {
    let (_, ext) = format_filter_spec(format);
    let trimmed = default_name.trim();
    let leaf = Path::new(if trimmed.is_empty() {
        "stringtable"
    } else {
        trimmed
    })
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or("stringtable");
    let stem = match leaf.rfind('.') {
        Some(idx) if idx > 0 => &leaf[..idx],
        _ => leaf,
    };
    if format == CsfFormat::KeysTxt && !stem.to_ascii_lowercase().ends_with("_keys") {
        format!("{}_keys.{}", stem, ext)
    } else {
        format!("{}.{}", stem, ext)
    }
}

fn write_file_atomic(dest_path: &Path, bytes: &[u8]) -> AmeResult<PathBuf> {
    let parent = dest_path.parent().ok_or_else(|| {
        AmeError::InvalidPath(format!(
            "Export path '{}' has no parent directory.",
            dest_path.display()
        ))
    })?;
    if !parent.exists() {
        return Err(AmeError::NotFound(parent.to_string_lossy().to_string()));
    }
    if !parent.is_dir() {
        return Err(AmeError::InvalidPath(format!(
            "'{}' is not a directory.",
            parent.display()
        )));
    }
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AmeError::InvalidName("Export filename is missing.".to_string()))?;
    let valid_name = validate_filename(file_name)?;
    let clean_parent = canonical_clean_path(parent);
    let final_path = clean_parent.join(&valid_name);
    let seq = CSF_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = clean_parent.join(format!(
        "{}.ame-tmp.{}.{}",
        valid_name,
        std::process::id(),
        seq
    ));

    {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }

    if fs::rename(&tmp_path, &final_path).is_err() {
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        if let Err(e) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(e.into());
        }
    }

    Ok(canonical_clean_path(&final_path))
}

// ============================================================================
// CSF Tauri IPC Commands
// ============================================================================

#[tauri::command]
pub async fn save_csf_document(
    app: AppHandle,
    doc: CsfDocumentInput,
    dest_location: Location,
    file_name: String,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        ensure_non_bag_destination(&dest_location)?;
        let clean_name = normalize_csf_filename(&file_name)?;
        let encoded = write_csf_bytes(&doc)?;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref().or(Some("overwrite")));
        let state = app.state::<AppState>();
        save_single_output(
            &state,
            &encoded,
            dest_location,
            clean_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "csfSaved",
            CSF_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn create_csf_file(
    app: AppHandle,
    dest_location: Location,
    file_name: String,
    version: Option<u32>,
    language_id: Option<u32>,
    seed_import_path: Option<String>,
    conflict_policy: Option<String>,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        ensure_non_bag_destination(&dest_location)?;
        let clean_name = normalize_csf_filename(&file_name)?;

        let doc = match seed_import_path.as_deref().map(str::trim) {
            Some(seed) if !seed.is_empty() => {
                let (seed_name, raw) = read_disk_csf_source(seed)?;
                let (_fmt, parsed_ver, parsed_lang, labels, _warnings) =
                    parse_csf_import_bytes(&seed_name, &raw, None)?;
                CsfDocumentInput {
                    version: version.unwrap_or(parsed_ver),
                    language_id: language_id.unwrap_or(parsed_lang),
                    labels,
                }
            }
            _ => CsfDocumentInput {
                version: version.unwrap_or(CSF_DEFAULT_VERSION),
                language_id: language_id.unwrap_or(0),
                labels: Vec::new(),
            },
        };

        let encoded = write_csf_bytes(&doc)?;
        let policy = parse_conflict_policy_str(conflict_policy.as_deref());
        let state = app.state::<AppState>();
        save_single_output(
            &state,
            &encoded,
            dest_location,
            clean_name,
            policy,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "csfCreated",
            CSF_SAVE_OPTS,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn csf_preview_import(
    current_labels: Vec<CsfLabelDto>,
    source_path: Option<String>,
    source_target: Option<MediaTarget>,
    format_override: Option<CsfFormat>,
    content_mode: Option<CsfImportContentMode>,
) -> AmeResult<CsfImportPreviewResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let (source_name, raw) =
            read_source_bytes_either(source_path, source_target, "import")?;
        let (detected_format, _ver, _lang, imported, warnings) =
            parse_csf_import_bytes(&source_name, &raw, format_override)?;
        Ok(compare_csf_import(
            &current_labels,
            &imported,
            detected_format,
            source_name,
            warnings,
            content_mode.unwrap_or_default(),
        ))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn csf_export_file(
    doc: CsfDocumentInput,
    format: CsfFormat,
    dest_path: String,
    csv_delimiter: Option<String>,
    selected_indices: Option<Vec<usize>>,
) -> AmeResult<CsfExportFileResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = dest_path.trim();
        if trimmed.is_empty() {
            return Err(AmeError::InvalidPath(
                "Export destination path is empty.".to_string(),
            ));
        }
        let filtered = filter_csf_document_indices(&doc, selected_indices.as_deref());
        let delim = parse_csv_delimiter_opt(csv_delimiter.as_deref())?;
        let bytes = export_csf_to_bytes(&filtered, format, delim)?;
        let saved = write_file_atomic(Path::new(trimmed), &bytes)?;
        let exported_labels = filtered.labels.len();
        let exported_strings: usize = filtered.labels.iter().map(|l| l.strings.len()).sum();
        Ok(CsfExportFileResponse {
            saved_path: strip_verbatim_prefix(&saved).to_string_lossy().to_string(),
            exported_labels,
            exported_strings,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn csf_diff_against(
    current_labels: Vec<CsfLabelDto>,
    other_path: Option<String>,
    other_target: Option<MediaTarget>,
) -> AmeResult<CsfDiffResultDto> {
    tauri::async_runtime::spawn_blocking(move || {
        let (other_name, raw) = read_source_bytes_either(other_path, other_target, "diff")?;
        let other_doc = parse_csf_bytes(&raw)?;
        Ok(diff_csf_documents(&current_labels, &other_doc, other_name))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn csf_pick_import_file() -> AmeResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(|| {
        let picked = rfd::FileDialog::new()
            .set_title("Import String Table")
            .add_filter(
                "Supported String Tables (*.csf, *.txt, *.csv, *.tsv, *.json, *.str)",
                &["csf", "txt", "csv", "tsv", "json", "str"],
            )
            .add_filter("CSF String Table (*.csf)", &["csf"])
            .add_filter("Structured Text (*.txt)", &["txt"])
            .add_filter("CSV / TSV Tables (*.csv, *.tsv)", &["csv", "tsv"])
            .add_filter("JSON (*.json)", &["json"])
            .add_filter("String Definitions (*.str)", &["str"])
            .add_filter("All Files (*.*)", &["*"])
            .pick_file();
        Ok(picked.map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn csf_pick_export_file(
    default_name: String,
    format: CsfFormat,
) -> AmeResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let (label, ext) = format_filter_spec(format);
        let suggested = suggested_export_name(&default_name, format);
        let picked = rfd::FileDialog::new()
            .set_title("Export String Table")
            .set_file_name(&suggested)
            .add_filter(label, &[ext])
            .add_filter("All Files (*.*)", &["*"])
            .save_file();
        Ok(picked.map(|mut p| {
            let has_ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            if !has_ext {
                p.set_extension(ext);
            }
            strip_verbatim_prefix(&p).to_string_lossy().to_string()
        }))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_csf_filename_appends_ext_and_rejects_separators() {
        assert_eq!(normalize_csf_filename("ra2md").unwrap(), "ra2md.csf");
        assert_eq!(normalize_csf_filename("custom.CSF").unwrap(), "custom.CSF");
        assert!(normalize_csf_filename("../bad.csf").is_err());
        assert!(normalize_csf_filename("sub\\bad.csf").is_err());
        assert!(normalize_csf_filename("sub/bad.csf").is_err());
        assert!(normalize_csf_filename("   ").is_err());
    }

    #[test]
    fn parse_csv_delimiter_handles_tab_and_rejects_invalid() {
        assert_eq!(parse_csv_delimiter_opt(None).unwrap(), None);
        assert_eq!(parse_csv_delimiter_opt(Some("")).unwrap(), None);
        assert_eq!(parse_csv_delimiter_opt(Some(";")).unwrap(), Some(';'));
        assert_eq!(parse_csv_delimiter_opt(Some("\t")).unwrap(), Some('\t'));
        assert_eq!(parse_csv_delimiter_opt(Some("tab")).unwrap(), Some('\t'));
        assert!(parse_csv_delimiter_opt(Some("\"")).is_err());
        assert!(parse_csv_delimiter_opt(Some("\n")).is_err());
        assert!(parse_csv_delimiter_opt(Some(",,")).is_err());
    }
}
