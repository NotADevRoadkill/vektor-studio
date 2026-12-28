use crate::error::VektorResult;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SrtCue {
    pub id: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub text: String,
}

/// Atomically saves a `.vektor` project JSON file via write-then-direct-rename.
/// Uses a unique temp filename per save so concurrent saves/autosaves never collide,
/// and never deletes the existing destination before rename succeeds.
pub async fn save_project_atomic(path: &Path, json_content: &str) -> VektorResult<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await?;
        }
    }
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("project");
    let tmp = path.with_file_name(format!("{stem}.vektor.tmp_{}", uuid::Uuid::new_v4()));
    if let Err(e) = tokio::fs::write(&tmp, json_content.as_bytes()).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    crate::security::replace_file_safely(&tmp, path).await?;
    Ok(())
}

pub async fn load_project_file(path: &Path) -> VektorResult<String> {
    let text = tokio::fs::read_to_string(path).await?;
    Ok(text)
}

pub fn parse_srt(content: &str) -> Vec<SrtCue> {
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let mut cues = Vec::new();
    for (idx, block) in normalized.split("\n\n").enumerate() {
        let lines: Vec<&str> = block
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        if lines.len() < 2 {
            continue;
        }
        let ts_idx = lines.iter().position(|l| l.contains("-->"));
        let Some(ti) = ts_idx else { continue };
        let Some((start_s, end_s)) = lines[ti].split_once("-->") else {
            continue;
        };
        let Some(start_sec) = parse_srt_timestamp(start_s.trim()) else {
            continue;
        };
        let Some(end_sec) = parse_srt_timestamp(end_s.trim()) else {
            continue;
        };
        let text = lines[ti + 1..].join("\n");
        if text.is_empty() {
            continue;
        }
        cues.push(SrtCue {
            id: format!("srt-{idx}"),
            start_sec,
            end_sec: end_sec.max(start_sec + 0.1),
            text,
        });
    }
    cues
}

pub fn format_srt(cues: &[SrtCue]) -> String {
    let mut out = String::new();
    for (i, cue) in cues.iter().enumerate() {
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            format_srt_timestamp(cue.start_sec),
            format_srt_timestamp(cue.end_sec),
            cue.text.trim()
        ));
    }
    out
}

fn parse_srt_timestamp(s: &str) -> Option<f64> {
    // Format: HH:MM:SS,mmm or HH:MM:SS.mmm
    let clean = s.split_whitespace().next()?;
    let (hms, ms_str) = clean
        .split_once(',')
        .or_else(|| clean.split_once('.'))?;
    let parts: Vec<&str> = hms.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let sec: f64 = parts[2].parse().ok()?;
    let ms: f64 = ms_str.parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + sec + ms / 1000.0)
}

fn format_srt_timestamp(seconds: f64) -> String {
    let total_ms = (seconds.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_sec = total_ms / 1000;
    let s = total_sec % 60;
    let m = (total_sec / 60) % 60;
    let h = total_sec / 3600;
    format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srt_roundtrip_preserves_cues_and_timestamps() {
        let input = "1\n00:00:01,250 --> 00:00:04,500\nHello 4K world!\nLine two\n\n2\n00:01:02,000 --> 00:01:05,750\nSecond caption\n";
        let cues = parse_srt(input);
        assert_eq!(cues.len(), 2);
        assert!((cues[0].start_sec - 1.25).abs() < 1e-4);
        assert!((cues[0].end_sec - 4.5).abs() < 1e-4);
        assert_eq!(cues[0].text, "Hello 4K world!\nLine two");

        let serialized = format_srt(&cues);
        let reparsed = parse_srt(&serialized);
        assert_eq!(reparsed.len(), 2);
        assert!((reparsed[1].start_sec - 62.0).abs() < 1e-4);
        assert!((reparsed[1].end_sec - 65.75).abs() < 1e-4);
    }
}
