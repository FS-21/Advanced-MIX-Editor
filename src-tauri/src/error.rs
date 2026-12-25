use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error, Serialize)]
#[serde(tag = "code", content = "details", rename_all = "camelCase")]
pub enum AmeError {
    #[error("{0}")]
    Io(String),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Invalid name: {0}")]
    InvalidName(String),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Already exists: {0}")]
    AlreadyExists(String),
    #[error("Hash collision for '{name}' (ID {id_hex}) with existing entry '{existing}'")]
    #[serde(rename_all = "camelCase")]
    HashCollision {
        name: String,
        id_hex: String,
        existing: String,
    },
    #[error("MIX format error: {0}")]
    MixFormat(String),
    #[error("MIX limit exceeded: {0}")]
    MixLimitExceeded(String),
    #[error("Insufficient disk space: need {needed_bytes} bytes, available {available_bytes} bytes")]
    #[serde(rename_all = "camelCase")]
    InsufficientSpace {
        needed_bytes: u64,
        available_bytes: u64,
    },
    #[error("Archive was modified externally or in another tab. Reload before applying changes.")]
    StaleGeneration,
    #[allow(dead_code)]
    #[error("Cut is only allowed between disk folders (neither source nor destination may be a MIX archive).")]
    CutNotAllowedForMix,
    #[allow(dead_code)]
    #[error("Cannot replace locked or read-only file: {message}")]
    #[serde(rename_all = "camelCase")]
    SwapLocked {
        message: String,
        pending_temp_path: String,
        target_path: String,
    },
    #[allow(dead_code)]
    #[error("Operation cancelled")]
    Cancelled,
    #[allow(dead_code)]
    #[error("Image has {unique_colors} unique colors (maximum allowed is {max_colors})")]
    #[serde(rename_all = "camelCase")]
    TooManyColors {
        unique_colors: usize,
        max_colors: usize,
    },
    #[allow(dead_code)]
    #[error("Unsupported format: {0}")]
    UnsupportedFormat(String),
    #[allow(dead_code)]
    #[error("Decode error: {0}")]
    DecodeError(String),
}

pub type AmeResult<T> = Result<T, AmeError>;

impl From<std::io::Error> for AmeError {
    fn from(e: std::io::Error) -> Self {
        AmeError::Io(e.to_string())
    }
}
