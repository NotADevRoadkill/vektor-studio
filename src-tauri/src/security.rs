use crate::error::{VektorError, VektorResult};
use crate::export::types::ExportRequest;
use crate::ffmpeg::MediaInfo;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

pub const MEDIA_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "wmv", "flv", "mp3", "wav",
    "flac", "aac", "m4a", "ogg", "opus", "wma", "aiff", "png", "jpg", "jpeg", "webp", "bmp", "gif",
    "glb", "gltf",
];

pub const VIDEO_OUTPUT_EXTENSIONS: &[&str] = &["mp4", "mov", "mkv", "webm"];
pub const IMAGE_OUTPUT_EXTENSIONS: &[&str] = &["png", "webp", "jpg", "jpeg"];
pub const PROJECT_READ_EXTENSIONS: &[&str] = &["vektor", "json"];
pub const PROJECT_WRITE_EXTENSIONS: &[&str] = &["vektor"];
pub const SRT_EXTENSIONS: &[&str] = &["srt"];
pub const LUT_EXTENSIONS: &[&str] = &["cube"];
pub const REVEAL_EXTENSIONS: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "wmv", "flv", "mp3", "wav",
    "flac", "aac", "m4a", "ogg", "opus", "wma", "aiff", "png", "jpg", "jpeg", "webp", "bmp", "gif",
    "glb", "gltf", "vektor", "json", "srt", "cube",
];

const BLOCKED_EXECUTABLE_EXTENSIONS: &[&str] = &[
    "exe", "dll", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi",
    "msp", "scr", "com", "pif", "lnk", "reg", "hta", "cpl", "sys", "drv",
];

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

const SENSITIVE_DIR_FRAGMENTS: &[&str] = &[
    "/windows/",
    "/program files/",
    "/program files (x86)/",
    "/programdata/",
    "/system volume information/",
    "/$recycle.bin/",
    "/.ssh/",
    "/.aws/",
    "/.gnupg/",
    "/.kube/",
    "/.azure/",
    "/.config/gcloud/",
    "/appdata/local/google/chrome/",
    "/appdata/local/microsoft/edge/",
    "/appdata/roaming/mozilla/firefox/",
    "/appdata/local/bravesoftware/",
    "/appdata/roaming/microsoft/credentials/",
    "/appdata/local/microsoft/credentials/",
    "/appdata/roaming/microsoft/protect/",
    "/appdata/roaming/microsoft/vault/",
    "/appdata/local/microsoft/vault/",
];

/// Normalizes a path into a canonical comparison key (resolves symlinks/existing ancestors,
/// strips Windows `\\?\` verbatim prefixes, uses forward slashes, lowercases on Windows).
pub fn canonical_path_key(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };

    let resolved = resolve_with_existing_ancestor(&abs);
    let raw = resolved.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|s| format!(r"\\{s}"))
        .unwrap_or_else(|| raw.trim_start_matches(r"\\?\").to_string());
    let unified = stripped.replace('\\', "/");
    if cfg!(windows) {
        unified.to_lowercase()
    } else {
        unified
    }
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_with_existing_ancestor(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let normalized = lexical_normalize(path);
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = normalized.as_path();
    while let Some(parent) = cursor.parent() {
        if let Some(name) = cursor.file_name() {
            tail.push(name.to_os_string());
        }
        if parent.exists() {
            if let Ok(mut base) = std::fs::canonicalize(parent) {
                for seg in tail.into_iter().rev() {
                    base.push(seg);
                }
                return base;
            }
            break;
        }
        cursor = parent;
    }
    normalized
}

fn path_extension_lower(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
}

fn is_sensitive_location(canon_key: &str) -> bool {
    let padded = format!(
        "/{}/",
        canon_key.trim_matches('/')
    );
    for frag in SENSITIVE_DIR_FRAGMENTS {
        if padded.contains(frag) {
            return true;
        }
    }
    // Check if the file itself is inside a sensitive root (e.g. C:/Windows/win.ini)
    if cfg!(windows) {
        if let Some(after_drive) = canon_key.split_once(":/").map(|(_, r)| r) {
            let check = format!("/{after_drive}");
            for frag in SENSITIVE_DIR_FRAGMENTS {
                if check.starts_with(frag) || check.contains(frag) {
                    return true;
                }
            }
        }
    }
    false
}

/// Validates a path supplied across the Tauri webview IPC boundary.
/// Enforces absolute local path, zero NUL/control chars or `..` traversal, non-system location,
/// non-executable extension, and strict command-specific extension allowlist.
pub fn validate_ipc_path(
    raw: &str,
    must_exist: bool,
    allowed_exts: &[&str],
    label: &str,
) -> VektorResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(VektorError::InvalidInput(format!("{label}: path is empty")));
    }
    if trimmed.len() > 4096 {
        return Err(VektorError::InvalidInput(format!(
            "{label}: path exceeds maximum length"
        )));
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(VektorError::InvalidInput(format!(
            "{label}: path contains invalid control characters"
        )));
    }
    // Reject UNC network shares and Windows device namespace paths (`\\server\share`, `\\.\...`)
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err(VektorError::InvalidInput(format!(
            "{label}: UNC and device paths are not permitted"
        )));
    }

    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(VektorError::InvalidInput(format!(
            "{label}: path must be absolute"
        )));
    }

    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(VektorError::InvalidInput(format!(
                "{label}: path traversal ('..') is not permitted"
            )));
        }
    }

    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
        let lower_stem = stem.to_ascii_lowercase();
        if RESERVED_WINDOWS_NAMES.contains(&lower_stem.as_str()) {
            return Err(VektorError::InvalidInput(format!(
                "{label}: reserved OS device name is not permitted"
            )));
        }
    }

    let ext = path_extension_lower(&path).unwrap_or_default();
    if BLOCKED_EXECUTABLE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(VektorError::InvalidInput(format!(
            "{label}: executable or script file '.{ext}' is not permitted"
        )));
    }
    if !allowed_exts.is_empty() && !allowed_exts.iter().any(|allowed| *allowed == ext) {
        return Err(VektorError::InvalidInput(format!(
            "{label}: unsupported file extension '.{ext}' (allowed: {})",
            allowed_exts.join(", ")
        )));
    }

    let resolved = resolve_with_existing_ancestor(&path);
    let key = canonical_path_key(&resolved);
    if is_sensitive_location(&key) {
        return Err(VektorError::InvalidInput(format!(
            "{label}: access to protected system or credential directory is denied"
        )));
    }

    if must_exist {
        if !resolved.is_file() {
            return Err(VektorError::InvalidInput(format!(
                "{label}: file not found: {}",
                path.display()
            )));
        }
    }

    let clean = resolved
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string();
    Ok(PathBuf::from(clean))
}

/// Checks whether `candidate` resides strictly inside `base_dir`.
pub fn is_path_inside_dir(candidate: &Path, base_dir: &Path) -> bool {
    let cand_key = canonical_path_key(candidate);
    let mut base_key = canonical_path_key(base_dir);
    if !base_key.ends_with('/') {
        base_key.push('/');
    }
    cand_key.starts_with(&base_key)
}

/// Refuses any export destination that matches any imported media asset, proxy file, or LUT
/// so rendering can NEVER overwrite or destroy a source file.
pub fn validate_export_output_not_source(
    output_path: &Path,
    req: &ExportRequest,
    registry: &HashMap<String, MediaInfo>,
) -> VektorResult<()> {
    let out_key = canonical_path_key(output_path);

    for info in registry.values() {
        if !info.path.is_empty() && canonical_path_key(Path::new(&info.path)) == out_key {
            return Err(VektorError::ExportFailed(format!(
                "Refusing to overwrite imported source media '{}'. Please choose a different export destination.",
                info.name
            )));
        }
        if let Some(ref pp) = info.proxy_path {
            if !pp.is_empty() && canonical_path_key(Path::new(pp)) == out_key {
                return Err(VektorError::ExportFailed(
                    "Refusing to overwrite an active proxy cache file. Please choose a different export destination."
                        .into(),
                ));
            }
        }
    }

    for clip in &req.clips {
        if let Some(ref lut) = clip.color.custom_lut_path {
            if !lut.is_empty() && canonical_path_key(Path::new(lut)) == out_key {
                return Err(VektorError::ExportFailed(
                    "Refusing to overwrite an imported LUT file. Please choose a different export destination."
                        .into(),
                ));
            }
        }
    }

    Ok(())
}

/// Promotes `temp_path` to `final_path` safely:
/// 1. Renames directly WITHOUT deleting `final_path` first (atomic `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` on Windows).
/// 2. Only on cross-device error (`EXDEV` / `ERROR_NOT_SAME_DEVICE`), stages a copy beside `final_path` and renames it.
/// 3. On ANY failure, preserves BOTH `final_path` AND `temp_path` so neither the old file nor the finished render is lost!
pub async fn replace_file_safely(temp_path: &Path, final_path: &Path) -> VektorResult<()> {
    match tokio::fs::rename(temp_path, final_path).await {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            let is_cross_device = matches!(rename_err.raw_os_error(), Some(17) | Some(18));
            if is_cross_device {
                let stem = final_path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("vektor_out");
                let ext = final_path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("tmp");
                let staged = final_path.with_file_name(format!(
                    "{stem}.vektor_promote_{}.{ext}",
                    uuid::Uuid::new_v4()
                ));
                if let Err(copy_err) = tokio::fs::copy(temp_path, &staged).await {
                    let _ = tokio::fs::remove_file(&staged).await;
                    return Err(VektorError::ExportFailed(format!(
                        "Failed to finalize '{}' ({copy_err}). Existing file was not deleted; completed render is preserved at '{}'.",
                        final_path.display(),
                        temp_path.display()
                    )));
                }
                if let Err(stage_rename_err) = tokio::fs::rename(&staged, final_path).await {
                    let _ = tokio::fs::remove_file(&staged).await;
                    return Err(VektorError::ExportFailed(format!(
                        "Failed to replace '{}' ({stage_rename_err}). Existing file was not deleted; completed render is preserved at '{}'.",
                        final_path.display(),
                        temp_path.display()
                    )));
                }
                let _ = tokio::fs::remove_file(temp_path).await;
                return Ok(());
            }

            Err(VektorError::ExportFailed(format!(
                "Failed to replace '{}' ({rename_err}). Existing file was not deleted; completed render is preserved at '{}'.",
                final_path.display(),
                temp_path.display()
            )))
        }
    }
}

/// Strictly validates an external `https://` URL before launching the OS browser handler.
pub fn validate_external_https_url(url: &str) -> VektorResult<String> {
    let trimmed = url.trim();
    if trimmed.len() > 2048 {
        return Err(VektorError::InvalidInput("URL exceeds maximum length".into()));
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return Err(VektorError::InvalidInput(
            "Only https:// URLs are allowed".into(),
        ));
    };
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '\\' | '<' | '>')
    }) {
        return Err(VektorError::InvalidInput(
            "URL contains disallowed characters".into(),
        ));
    }

    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return Err(VektorError::InvalidInput(
            "URL must specify a valid host without embedded credentials".into(),
        ));
    }
    let host = authority.split(':').next().unwrap_or("");
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
        || (!host.contains('.') && host != "localhost")
    {
        return Err(VektorError::InvalidInput("URL host is invalid".into()));
    }

    Ok(trimmed.to_string())
}

/// Opens a validated `https://` URL directly via Windows `ShellExecuteW` (NO `cmd.exe` / shell parsing!).
pub fn open_https_url_safely(url: &str) -> VektorResult<()> {
    let safe_url = validate_external_https_url(url)?;

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr;

        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut std::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }

        let to_wide = |s: &str| -> Vec<u16> {
            OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
        };
        let verb = to_wide("open");
        let target = to_wide(&safe_url);

        // SAFETY: `verb` and `target` are NUL-terminated UTF-16 buffers alive for the duration of the call.
        let rc = unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                ptr::null(),
                ptr::null(),
                1, // SW_SHOWNORMAL
            )
        };
        if rc <= 32 {
            return Err(VektorError::Internal(format!(
                "Failed to open browser URL (ShellExecuteW code {rc})"
            )));
        }
    }

    #[cfg(not(windows))]
    {
        let _ = safe_url;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::types::{ExportCaptionStyle, ExportClip, ExportColorGrade, ExportKeyframes, ExportMask, ExportAudioFx, ExportChromaKey, ExportTransform};

    #[test]
    fn refuses_export_path_matching_imported_media_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("vektor_sec_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let src_mp4 = dir.join("OriginalClip.mp4");
        std::fs::write(&src_mp4, b"source-bytes").unwrap();

        let mut reg = HashMap::new();
        reg.insert(
            "m1".to_string(),
            MediaInfo {
                id: "m1".into(),
                content_hash: "abc".into(),
                path: src_mp4.to_string_lossy().to_string(),
                name: "OriginalClip.mp4".into(),
                media_type: "video".into(),
                duration_sec: 5.0,
                width: 1920,
                height: 1080,
                fps: 30.0,
                video_codec: Some("h264".into()),
                pix_fmt: Some("yuv420p".into()),
                bit_depth: 8,
                bitrate_bps: 1000,
                file_size_bytes: 12,
                audio_codec: None,
                audio_channels: 0,
                sample_rate: 0,
                has_video: true,
                has_audio: false,
                needs_proxy: false,
                is_av1: false,
                is_4k: false,
                proxy_status: "none".into(),
                proxy_progress: 0.0,
                proxy_path: None,
                peaks_file: None,
                sprite_file: None,
                sprite_meta: None,
                model_animations: None,
                model_mesh_count: None,
            },
        );

        let req = ExportRequest {
            output_path: dir.join("originalclip.mp4").to_string_lossy().to_string(),
            mode: "smart".into(),
            width: 1920,
            height: 1080,
            fps: 30.0,
            codec: "h264_amf".into(),
            quality_qp: 20,
            audio_bitrate_kbps: 192,
            total_duration_sec: 5.0,
            range_start_sec: None,
            range_end_sec: None,
            tracks: vec![],
            clips: vec![ExportClip {
                id: "c1".into(),
                track_id: "v1".into(),
                media_id: Some("m1".into()),
                kind: "video".into(),
                start_sec: 0.0,
                duration_sec: 5.0,
                source_in_sec: 0.0,
                speed: 1.0,
                volume: 1.0,
                muted: false,
                fade_in_sec: 0.0,
                fade_out_sec: 0.0,
                transform: ExportTransform::default(),
                color: ExportColorGrade::default(),
                keyframes: ExportKeyframes::default(),
                ken_burns: None,
                chroma_key: ExportChromaKey::default(),
                mask: ExportMask::default(),
                audio_fx: ExportAudioFx::default(),
                transition_in: None,
                transition_out: None,
                text: None,
                graphic: None,
                effect: None,
                effects: vec![],
                model3d: None,
                speed_ramp: vec![],
                audio_reactive: vec![],
                subject_matte_path: None,
                compound_clips: vec![],
                compound_tracks: vec![],
            }],
            captions: vec![],
            background_fill: "black".into(),
            caption_style: ExportCaptionStyle::default(),
            draw_safe_zones: false,
            audio_mode: "passthrough".into(),
            loop_safe_fade_ms: 0,
        };

        let err = validate_export_output_not_source(Path::new(&req.output_path), &req, &reg);
        assert!(err.is_err(), "Expected export over source clip to be refused");

        let ok = validate_export_output_not_source(&dir.join("ExportedFinal.mp4"), &req, &reg);
        assert!(ok.is_ok(), "Distinct output file should be allowed");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn replace_file_safely_preserves_both_files_on_failure_and_replaces_atomically() {
        let dir = std::env::temp_dir().join(format!("vektor_ren_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        // 1. Atomic replacement over existing destination
        let final_ok = dir.join("out.mp4");
        let temp_ok = dir.join("out.vektor_tmp.mp4");
        std::fs::write(&final_ok, b"OLD_MASTER").unwrap();
        std::fs::write(&temp_ok, b"NEW_MASTER").unwrap();
        replace_file_safely(&temp_ok, &final_ok).await.unwrap();
        assert_eq!(std::fs::read(&final_ok).unwrap(), b"NEW_MASTER");
        assert!(!temp_ok.exists());

        // 2. Failure case (destination is a non-empty directory -> rename fails): BOTH preserved!
        let locked_dir = dir.join("blocked.mp4");
        std::fs::create_dir_all(&locked_dir).unwrap();
        std::fs::write(locked_dir.join("sentinel.txt"), b"KEEP_ME").unwrap();
        let temp_fail = dir.join("blocked.vektor_tmp.mp4");
        std::fs::write(&temp_fail, b"COMPLETED_RENDER").unwrap();
        let res = replace_file_safely(&temp_fail, &locked_dir).await;
        assert!(res.is_err());
        assert!(locked_dir.join("sentinel.txt").exists(), "Existing target must NOT be deleted");
        assert_eq!(
            std::fs::read(&temp_fail).unwrap(),
            b"COMPLETED_RENDER",
            "Completed temp render must be preserved on finalize failure"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn url_validator_allows_https_with_ampersand_and_blocks_injection() {
        assert!(validate_external_https_url("https://studio.youtube.com/channel/123?a=1&b=2").is_ok());
        assert!(validate_external_https_url("https://www.tiktok.com/tiktokstudio/upload").is_ok());
        assert!(validate_external_https_url("http://example.com").is_err());
        assert!(validate_external_https_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_https_url("https://example.com & calc.exe").is_err());
        assert!(validate_external_https_url("https://example.com/\"&calc").is_err());
        assert!(validate_external_https_url("https://user@evil.com/path").is_err());
    }

    #[test]
    fn ipc_path_validator_blocks_traversal_system_dirs_and_wrong_exts() {
        assert!(validate_ipc_path(r"C:\Windows\System32\drivers\etc\hosts", false, LUT_EXTENSIONS, "lut").is_err());
        assert!(validate_ipc_path(r"C:\Temp\..\Windows\foo.vektor", false, PROJECT_WRITE_EXTENSIONS, "proj").is_err());
        assert!(validate_ipc_path(r"C:\Temp\evil.exe", false, VIDEO_OUTPUT_EXTENSIONS, "out").is_err());
        assert!(validate_ipc_path(r"\\server\share\clip.mp4", false, MEDIA_EXTENSIONS, "media").is_err());
        assert!(validate_ipc_path(r"C:\Users\someone\.ssh\id_rsa.cube", false, LUT_EXTENSIONS, "lut").is_err());
        let ok_path = std::env::temp_dir().join("safe_project.vektor");
        assert!(validate_ipc_path(&ok_path.to_string_lossy(), false, PROJECT_WRITE_EXTENSIONS, "proj").is_ok());
    }
}
