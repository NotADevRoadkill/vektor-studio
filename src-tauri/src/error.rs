use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum VektorError {
    #[error("FFmpeg binary not found: {0}")]
    FfmpegNotFound(String),
    #[error("Media probe failed: {0}")]
    ProbeFailed(String),
    #[error("Media not found: {0}")]
    MediaNotFound(String),
    #[error("Export failed: {0}")]
    ExportFailed(String),
    #[error("Export cancelled by user")]
    ExportCancelled,
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Internal error: {0}")]
    Internal(String),
}

impl Serialize for VektorError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type VektorResult<T> = Result<T, VektorError>;
