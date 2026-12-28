pub mod error;
pub mod export;
pub mod ffmpeg;
pub mod media;
pub mod project;
pub mod security;
pub mod system;

use crate::error::{VektorError, VektorResult};
use crate::export::{
    analyze_lossless_eligibility, run_export, ExportController, ExportRequest, LosslessEligibility,
};
use crate::ffmpeg::{probe_media, FfmpegBinaries, HardwareCapabilities, MediaInfo};
use crate::media::assets::{
    compute_vkpk_audio_sync, extract_filmstrip_sprite, extract_waveform_peaks, read_vkpk_file,
};
use crate::media::cache::{CacheManager, CacheStats};
use crate::media::proxy::{ProxyJob, ProxyQueue};
use crate::media::server::start_media_server;
use crate::media::sfx::{
    custom_bgm_dir, custom_sfx_dir, ensure_and_list_bgm, ensure_and_list_sfx, BgmAsset, SfxAsset,
};
use crate::project::store::{format_srt, load_project_file, parse_srt, save_project_atomic, SrtCue};
use crate::system::fonts::{discover_system_fonts, SystemFontInfo};
use crate::system::telemetry::spawn_telemetry_loop;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapInfo {
    pub media_server_port: u16,
    pub media_server_token: String,
    pub capabilities: Option<HardwareCapabilities>,
    pub cache_stats: CacheStats,
    pub initial_project_path: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaAssetsReadyEvent {
    media_id: String,
    peaks_file: Option<String>,
    sprite_file: Option<String>,
    sprite_meta: Option<crate::ffmpeg::probe::SpriteMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackingCapabilities {
    pub available: bool,
    pub python_path: Option<String>,
    pub script_path: Option<String>,
    pub has_hand_model: bool,
    pub has_face_model: bool,
    pub setup_hint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMotionRequest {
    pub media_path: String,
    pub start_sec: f64,
    pub duration_sec: f64,
    pub mode: String, // "hand" | "face" | "box"
    #[serde(default)]
    pub landmark: Option<String>,
    #[serde(default)]
    pub hand_side: Option<String>,
    #[serde(default)]
    pub init_box: Option<[f64; 4]>,
    #[serde(default)]
    pub roi_crop: Option<[f64; 4]>,
    #[serde(default)]
    pub sample_fps: Option<f64>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default)]
    pub smoothing: Option<String>,
    #[serde(default)]
    pub rdp_epsilon: Option<f64>,
    #[serde(default)]
    pub track_scale: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMotionSample {
    pub t: f64,
    pub x: f64,
    pub y: f64,
    #[serde(default = "default_track_scale")]
    pub scale: f64,
    #[serde(default)]
    pub confidence: f64,
}

fn default_track_scale() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LostTrackSpan {
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMotionResponse {
    pub ok: bool,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub landmark: String,
    #[serde(default)]
    pub frames_processed: u32,
    #[serde(default)]
    pub coverage_pct: f64,
    #[serde(default)]
    pub elapsed_ms: u64,
    #[serde(default)]
    pub peak_rss_mb: Option<f64>,
    #[serde(default)]
    pub lost_track_spans: Vec<LostTrackSpan>,
    #[serde(default)]
    pub samples: Vec<TrackMotionSample>,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackingProgressEvent {
    progress: f32,
}

fn discover_tracking_tools(extra_resource_dir: Option<PathBuf>) -> TrackingCapabilities {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(res_dir) = extra_resource_dir {
        roots.push(res_dir.join("tools"));
        roots.push(res_dir);
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.join("tools"));
        if let Some(parent) = cwd.parent() {
            roots.push(parent.join("tools"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(dir) = cur {
                roots.push(dir.join("tools"));
                cur = dir.parent();
            } else {
                break;
            }
        }
    }

    let py_rel = if cfg!(windows) {
        PathBuf::from(".venv-track").join("Scripts").join("python.exe")
    } else {
        PathBuf::from(".venv-track").join("bin").join("python")
    };

    let mut found_py: Option<PathBuf> = None;
    let mut found_script: Option<PathBuf> = None;
    let mut has_hand_model = false;
    let mut has_face_model = false;

    for dir in &roots {
        if found_py.is_none() {
            let candidate = dir.join(&py_rel);
            if candidate.is_file() {
                found_py = Some(candidate);
            }
        }
        if found_script.is_none() {
            let candidate = dir.join("track_motion.py");
            if candidate.is_file() {
                found_script = Some(candidate);
            }
        }
        if !has_hand_model && dir.join("models").join("hand_landmarker.task").is_file() {
            has_hand_model = true;
        }
        if !has_face_model && dir.join("models").join("blaze_face_short_range.tflite").is_file() {
            has_face_model = true;
        }
    }

    let available = found_py.is_some() && found_script.is_some();
    let setup_hint = if available {
        None
    } else {
        Some("Run scripts/setup-tracking-tools.ps1 to enable offline motion tracking.".to_string())
    };

    TrackingCapabilities {
        available,
        python_path: found_py.map(|p| p.to_string_lossy().to_string()),
        script_path: found_script.map(|p| p.to_string_lossy().to_string()),
        has_hand_model,
        has_face_model,
        setup_hint,
    }
}

pub struct AppState {
    pub ffmpeg: Arc<Option<FfmpegBinaries>>,
    pub cache: Arc<CacheManager>,
    pub media_registry: Arc<RwLock<HashMap<String, MediaInfo>>>,
    pub proxy_queue: ProxyQueue,
    pub export_controller: Arc<ExportController>,
    pub media_server_port: u16,
    pub media_server_token: String,
    pub initial_project_path: Option<String>,
}

#[tauri::command]
async fn get_bootstrap_info(state: State<'_, AppState>) -> VektorResult<BootstrapInfo> {
    Ok(BootstrapInfo {
        media_server_port: state.media_server_port,
        media_server_token: state.media_server_token.clone(),
        capabilities: state.ffmpeg.as_ref().as_ref().map(|b| b.capabilities.clone()),
        cache_stats: state.cache.stats(),
        initial_project_path: state.initial_project_path.clone(),
    })
}

#[tauri::command]
async fn import_media_files(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    auto_proxy: bool,
) -> VektorResult<Vec<MediaInfo>> {
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("Run scripts/setup-ffmpeg.ps1 first".into()))?
        .clone();

    let mut imported = Vec::new();

    for raw_path in paths {
        let path = match security::validate_ipc_path(
            &raw_path,
            true,
            security::MEDIA_EXTENSIONS,
            "import_media",
        ) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let mut info = probe_media(&bins.ffprobe, &path).await?;

        // Reuse cached proxy if already generated
        let cached_proxy = state.cache.proxy_path(&info.content_hash);
        if CacheManager::ensure_valid_file(&cached_proxy) {
            info.proxy_status = "ready".to_string();
            info.proxy_progress = 1.0;
            info.proxy_path = Some(cached_proxy.to_string_lossy().to_string());
        } else if auto_proxy && info.needs_proxy {
            info.proxy_status = "queued".to_string();
        }

        // Reuse cached peaks if available
        let cached_peaks = state.cache.peaks_path(&info.content_hash);
        if CacheManager::ensure_valid_file(&cached_peaks) {
            info.peaks_file = cached_peaks
                .file_name()
                .map(|s| s.to_string_lossy().to_string());
        }

        state
            .media_registry
            .write()
            .insert(info.id.clone(), info.clone());

        if auto_proxy && info.needs_proxy && info.proxy_status == "queued" {
            state.proxy_queue.enqueue(ProxyJob {
                media_id: info.id.clone(),
                source_path: path.clone(),
                content_hash: info.content_hash.clone(),
                duration_sec: info.duration_sec,
                is_av1: info.is_av1,
                width: info.width,
                fps: info.fps,
            });
        }

        // Background waveform + filmstrip extraction (low priority, non-blocking)
        let app_bg = app.clone();
        let bins_bg = bins.clone();
        let cache_bg = state.cache.clone();
        let reg_bg = state.media_registry.clone();
        let info_bg = info.clone();

        tokio::spawn(async move {
            let src = PathBuf::from(&info_bg.path);
            let peaks_file = if info_bg.has_audio {
                extract_waveform_peaks(&bins_bg, &src, &info_bg.content_hash, &cache_bg)
                    .await
                    .ok()
            } else {
                None
            };

            let (sprite_file, sprite_meta) = if info_bg.media_type == "video" {
                match extract_filmstrip_sprite(
                    &bins_bg,
                    &src,
                    &info_bg.content_hash,
                    info_bg.duration_sec,
                    &cache_bg,
                )
                .await
                {
                    Ok((f, m)) => (Some(f), Some(m)),
                    Err(_) => (None, None),
                }
            } else {
                (None, None)
            };

            {
                let mut reg = reg_bg.write();
                if let Some(entry) = reg.get_mut(&info_bg.id) {
                    if peaks_file.is_some() {
                        entry.peaks_file = peaks_file.clone();
                    }
                    if sprite_file.is_some() {
                        entry.sprite_file = sprite_file.clone();
                        entry.sprite_meta = sprite_meta.clone();
                    }
                }
            }

            let _ = app_bg.emit(
                "media:assets_ready",
                MediaAssetsReadyEvent {
                    media_id: info_bg.id,
                    peaks_file,
                    sprite_file,
                    sprite_meta,
                },
            );
        });

        imported.push(info);
    }

    Ok(imported)
}

#[tauri::command]
async fn request_proxy(state: State<'_, AppState>, media_id: String) -> VektorResult<()> {
    let job = {
        let mut reg = state.media_registry.write();
        let info = reg
            .get_mut(&media_id)
            .ok_or_else(|| VektorError::MediaNotFound(media_id.clone()))?;
        if info.proxy_status == "ready" || info.proxy_status == "generating" {
            return Ok(());
        }
        info.proxy_status = "queued".to_string();
        ProxyJob {
            media_id: info.id.clone(),
            source_path: PathBuf::from(&info.path),
            content_hash: info.content_hash.clone(),
            duration_sec: info.duration_sec,
            is_av1: info.is_av1,
            width: info.width,
            fps: info.fps,
        }
    };
    state.proxy_queue.enqueue(job);
    Ok(())
}

#[tauri::command]
async fn analyze_lossless(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> VektorResult<LosslessEligibility> {
    let reg = state.media_registry.read();
    Ok(analyze_lossless_eligibility(&request, &reg))
}

#[tauri::command]
async fn start_export(
    app: AppHandle,
    state: State<'_, AppState>,
    mut request: ExportRequest,
) -> VektorResult<()> {
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg binary missing".into()))?
        .clone();
    let validated_out = security::validate_ipc_path(
        &request.output_path,
        false,
        security::VIDEO_OUTPUT_EXTENSIONS,
        "export",
    )?;
    request.output_path = validated_out.to_string_lossy().to_string();

    let reg_snapshot = state.media_registry.read().clone();
    security::validate_export_output_not_source(&validated_out, &request, &reg_snapshot)?;

    let controller = state.export_controller.clone();

    tokio::spawn(async move {
        let _ = run_export(app, &bins, request, &reg_snapshot, controller).await;
    });
    Ok(())
}

#[tauri::command]
async fn cancel_export(state: State<'_, AppState>) -> VektorResult<()> {
    state.export_controller.cancel();
    Ok(())
}

#[tauri::command]
async fn register_project_media(
    app: AppHandle,
    state: State<'_, AppState>,
    assets: Vec<MediaInfo>,
) -> VektorResult<usize> {
    let mut to_enqueue: Vec<ProxyJob> = Vec::new();
    let mut ready_events: Vec<crate::media::proxy::ProxyEvent> = Vec::new();
    let mut count = 0usize;

    {
        let mut reg = state.media_registry.write();
        let cache_root = state.cache.root.clone();
        for mut info in assets {
            let Ok(validated_media) = security::validate_ipc_path(
                &info.path,
                false,
                security::MEDIA_EXTENSIONS,
                "register_media",
            ) else {
                continue;
            };
            info.path = validated_media.to_string_lossy().to_string();
            // Never trust arbitrary proxy paths from the web layer; only permit paths inside Vektor's cache dir.
            if let Some(ref pp) = info.proxy_path {
                if !security::is_path_inside_dir(std::path::Path::new(pp), &cache_root) {
                    info.proxy_path = None;
                    info.proxy_status = "none".to_string();
                    info.proxy_progress = 0.0;
                }
            }
            let ext = validated_media
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if matches!(
                ext.as_str(),
                "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" | "wma"
            ) {
                info.media_type = "audio".to_string();
                info.has_video = false;
                info.needs_proxy = false;
            } else if info.media_type == "video" {
                // Auto-attach existing cached proxy or enqueue lightweight 540p30/720p30 proxy for Vega 6
                let cached_proxy = state.cache.proxy_path(&info.content_hash);
                if CacheManager::ensure_valid_file(&cached_proxy) {
                    let pp = cached_proxy.to_string_lossy().to_string();
                    info.proxy_status = "ready".to_string();
                    info.proxy_progress = 1.0;
                    info.proxy_path = Some(pp.clone());
                    ready_events.push(crate::media::proxy::ProxyEvent {
                        media_id: info.id.clone(),
                        status: "ready".to_string(),
                        progress: 1.0,
                        proxy_path: Some(pp),
                        error: None,
                    });
                } else if (info.needs_proxy || info.width > 1920 || info.fps >= 50.0)
                    && PathBuf::from(&info.path).is_file()
                {
                    info.needs_proxy = true;
                    info.proxy_status = "queued".to_string();
                    to_enqueue.push(ProxyJob {
                        media_id: info.id.clone(),
                        source_path: PathBuf::from(&info.path),
                        content_hash: info.content_hash.clone(),
                        duration_sec: info.duration_sec,
                        is_av1: info.is_av1,
                        width: info.width,
                        fps: info.fps,
                    });
                }
            }
            reg.insert(info.id.clone(), info);
            count += 1;
        }
    }

    for ev in ready_events {
        let _ = app.emit("proxy:status", ev);
    }
    for job in to_enqueue {
        state.proxy_queue.enqueue(job);
    }
    Ok(count)
}

#[tauri::command]
async fn save_autosave(app: AppHandle, json: String) -> VektorResult<()> {
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let path = dir.join("autosave.vektor");
    save_project_atomic(&path, &json).await
}

#[tauri::command]
async fn load_autosave(app: AppHandle) -> VektorResult<Option<String>> {
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let path = dir.join("autosave.vektor");
    if !path.is_file() {
        return Ok(None);
    }
    let text = load_project_file(&path).await?;
    Ok(Some(text))
}

#[tauri::command]
async fn clear_autosave(app: AppHandle) -> VektorResult<()> {
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let path = dir.join("autosave.vektor");
    let _ = tokio::fs::remove_file(&path).await;
    Ok(())
}

#[tauri::command]
async fn read_text_file(path: String) -> VektorResult<String> {
    // Restricted strictly to `.cube` 3D LUT files (<= 16 MB) so the web layer cannot read arbitrary files.
    let validated = security::validate_ipc_path(&path, true, security::LUT_EXTENSIONS, "read_lut")?;
    let meta = tokio::fs::metadata(&validated).await?;
    if meta.len() > 16 * 1024 * 1024 {
        return Err(VektorError::InvalidInput(
            "LUT file exceeds 16 MB safety limit".into(),
        ));
    }
    let text = tokio::fs::read_to_string(&validated).await?;
    Ok(text)
}

#[tauri::command]
async fn save_project(
    state: State<'_, AppState>,
    path: String,
    json: String,
) -> VektorResult<()> {
    let validated =
        security::validate_ipc_path(&path, false, security::PROJECT_WRITE_EXTENSIONS, "save_project")?;
    // Never allow saving a project file on top of any imported media asset
    let out_key = security::canonical_path_key(&validated);
    {
        let reg = state.media_registry.read();
        for info in reg.values() {
            if !info.path.is_empty()
                && security::canonical_path_key(std::path::Path::new(&info.path)) == out_key
            {
                return Err(VektorError::InvalidInput(
                    "Refusing to overwrite imported media with a project file".into(),
                ));
            }
        }
    }
    save_project_atomic(validated.as_path(), &json).await
}

#[tauri::command]
async fn load_project(path: String) -> VektorResult<String> {
    let validated =
        security::validate_ipc_path(&path, true, security::PROJECT_READ_EXTENSIONS, "load_project")?;
    let meta = tokio::fs::metadata(&validated).await?;
    if meta.len() > 64 * 1024 * 1024 {
        return Err(VektorError::InvalidInput(
            "Project file exceeds 64 MB safety limit".into(),
        ));
    }
    let text = load_project_file(validated.as_path()).await?;
    // Ensure .json files are actual Vektor project documents (not arbitrary config/secret JSON files)
    let is_json = validated
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    if is_json {
        let parsed: serde_json::Value = serde_json::from_str(&text)?;
        let has_schema = parsed.get("clips").is_some() && parsed.get("tracks").is_some();
        if !has_schema {
            return Err(VektorError::InvalidInput(
                "Selected JSON file is not a valid Vektor project".into(),
            ));
        }
    }
    Ok(text)
}

#[tauri::command]
async fn import_srt_file(path: String) -> VektorResult<Vec<SrtCue>> {
    let validated =
        security::validate_ipc_path(&path, true, security::SRT_EXTENSIONS, "import_srt")?;
    let meta = tokio::fs::metadata(&validated).await?;
    if meta.len() > 8 * 1024 * 1024 {
        return Err(VektorError::InvalidInput(
            "SRT file exceeds 8 MB safety limit".into(),
        ));
    }
    let text = tokio::fs::read_to_string(&validated).await?;
    Ok(parse_srt(&text))
}

#[tauri::command]
async fn export_srt_file(path: String, cues: Vec<SrtCue>) -> VektorResult<()> {
    let validated =
        security::validate_ipc_path(&path, false, security::SRT_EXTENSIONS, "export_srt")?;
    let text = format_srt(&cues);
    if let Some(parent) = validated.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await?;
        }
    }
    let stem = validated
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("captions");
    let tmp = validated.with_file_name(format!("{stem}.srt.tmp_{}", uuid::Uuid::new_v4()));
    if let Err(e) = tokio::fs::write(&tmp, text.as_bytes()).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    security::replace_file_safely(&tmp, &validated).await?;
    Ok(())
}

#[tauri::command]
async fn get_cache_stats(state: State<'_, AppState>) -> VektorResult<CacheStats> {
    Ok(state.cache.stats())
}

#[tauri::command]
async fn clear_cache(state: State<'_, AppState>) -> VektorResult<u64> {
    let freed = state.cache.clear_all()?;
    let mut reg = state.media_registry.write();
    for info in reg.values_mut() {
        info.proxy_status = "none".to_string();
        info.proxy_progress = 0.0;
        info.proxy_path = None;
    }
    Ok(freed)
}

#[tauri::command]
async fn list_system_fonts() -> VektorResult<Vec<SystemFontInfo>> {
    Ok(discover_system_fonts())
}

#[tauri::command]
async fn list_sfx(state: State<'_, AppState>) -> VektorResult<Vec<SfxAsset>> {
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg binary missing".into()))?
        .clone();
    ensure_and_list_sfx(&bins).await
}

#[tauri::command]
async fn open_sfx_folder() -> VektorResult<String> {
    let dir = custom_sfx_dir();
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer").arg(&dir).spawn();
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn list_bgm(state: State<'_, AppState>) -> VektorResult<Vec<BgmAsset>> {
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg binary missing".into()))?
        .clone();
    ensure_and_list_bgm(&bins).await
}

#[tauri::command]
async fn open_bgm_folder() -> VektorResult<String> {
    let dir = custom_bgm_dir();
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer").arg(&dir).spawn();
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn open_external_url(url: String) -> VektorResult<()> {
    security::open_https_url_safely(&url)
}

#[tauri::command]
async fn reveal_in_explorer(path: String) -> VektorResult<()> {
    let validated =
        security::validate_ipc_path(&path, true, security::REVEAL_EXTENSIONS, "reveal_in_explorer")?;
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer")
            .arg(format!("/select,{}", validated.to_string_lossy()))
            .spawn();
    }
    Ok(())
}

#[tauri::command]
fn check_tracking_available(app: AppHandle) -> TrackingCapabilities {
    discover_tracking_tools(app.path().resource_dir().ok())
}

#[tauri::command]
async fn track_clip_motion(
    app: AppHandle,
    state: State<'_, AppState>,
    args: TrackMotionRequest,
) -> VektorResult<TrackMotionResponse> {
    let caps = discover_tracking_tools(app.path().resource_dir().ok());
    let (Some(python_path), Some(script_path)) = (caps.python_path, caps.script_path) else {
        return Err(VektorError::Internal(
            caps.setup_hint.unwrap_or_else(|| {
                "Motion tracking environment missing. Run scripts/setup-tracking-tools.ps1.".into()
            }),
        ));
    };

    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("Run scripts/setup-ffmpeg.ps1 first".into()))?
        .clone();

    let validated_media = security::validate_ipc_path(
        &args.media_path,
        true,
        security::MEDIA_EXTENSIONS,
        "track_motion",
    )?;
    let target_key = security::canonical_path_key(&validated_media);
    let is_registered = {
        let reg = state.media_registry.read();
        reg.values()
            .any(|info| security::canonical_path_key(std::path::Path::new(&info.path)) == target_key)
    };
    if !is_registered {
        return Err(VektorError::MediaNotFound(
            "Motion tracking requires an imported project media file".into(),
        ));
    }

    let mut cmd = crate::ffmpeg::locator::silent_tokio_command(&PathBuf::from(&python_path), true);
    cmd.arg(&script_path)
        .arg("--ffmpeg")
        .arg(&bins.ffmpeg)
        .arg("--media")
        .arg(&validated_media)
        .arg("--start-sec")
        .arg(format!("{:.4}", args.start_sec.max(0.0)))
        .arg("--duration-sec")
        .arg(format!("{:.4}", args.duration_sec.max(0.05)))
        .arg("--mode")
        .arg(&args.mode)
        .arg("--sample-fps")
        .arg(format!("{:.2}", args.sample_fps.unwrap_or(15.0).clamp(5.0, 30.0)))
        .arg("--max-height")
        .arg(format!("{}", args.max_height.unwrap_or(480).clamp(144, 720)))
        .arg("--smoothing")
        .arg(args.smoothing.as_deref().unwrap_or("medium"))
        .arg("--rdp-epsilon")
        .arg(format!("{:.5}", args.rdp_epsilon.unwrap_or(0.004).clamp(0.0, 0.05)))
        .arg("--progress-stderr");

    if let Some(ref lm) = args.landmark {
        cmd.arg("--landmark").arg(lm);
    }
    if let Some(ref side) = args.hand_side {
        cmd.arg("--hand-side").arg(side);
    }
    if let Some([x, y, w, h]) = args.init_box {
        cmd.arg("--init-box")
            .arg(format!("{x:.5},{y:.5},{w:.5},{h:.5}"));
    }
    if let Some([x, y, w, h]) = args.roi_crop {
        cmd.arg("--roi-crop")
            .arg(format!("{x:.5},{y:.5},{w:.5},{h:.5}"));
    }
    if args.track_scale.unwrap_or(false) {
        cmd.arg("--track-scale");
    }

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| VektorError::Internal(format!("Failed to launch motion tracker: {e}")))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app_prog = app.clone();

    let stderr_task = tokio::spawn(async move {
        let mut err_buf = String::new();
        if let Some(err_stream) = stderr {
            let mut lines = BufReader::new(err_stream).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(rest) = line.strip_prefix("PROGRESS:") {
                    if let Ok(pct) = rest.trim().parse::<f32>() {
                        let _ = app_prog.emit(
                            "tracking:progress",
                            TrackingProgressEvent {
                                progress: pct.clamp(0.0, 1.0),
                            },
                        );
                    }
                } else if err_buf.len() < 4096 {
                    err_buf.push_str(&line);
                    err_buf.push('\n');
                }
            }
        }
        err_buf
    });

    let stdout_task = tokio::spawn(async move {
        let mut out_buf = String::new();
        if let Some(mut out_stream) = stdout {
            let _ = tokio::io::AsyncReadExt::read_to_string(&mut out_stream, &mut out_buf).await;
        }
        out_buf
    });

    let status = child
        .wait()
        .await
        .map_err(|e| VektorError::Internal(format!("Motion tracker wait error: {e}")))?;
    let out_str = stdout_task.await.unwrap_or_default();
    let err_str = stderr_task.await.unwrap_or_default();

    let json_line = out_str
        .lines()
        .rev()
        .find(|l| l.trim().starts_with('{'))
        .unwrap_or(out_str.trim());

    let parsed: TrackMotionResponse = serde_json::from_str(json_line).map_err(|e| {
        VektorError::Internal(format!(
            "Motion tracker invalid output (exit {status}): {e}. {}",
            err_str.trim()
        ))
    })?;

    if !parsed.ok {
        return Err(VektorError::Internal(
            parsed
                .error
                .unwrap_or_else(|| format!("Motion tracking failed: {}", err_str.trim())),
        ));
    }

    Ok(parsed)
}

fn extract_cli_project_arg() -> Option<String> {
    for arg in std::env::args().skip(1) {
        let trimmed = arg.trim().trim_matches('"');
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        let p = PathBuf::from(trimmed);
        let is_vektor = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("vektor"))
            .unwrap_or(false);
        if is_vektor && p.is_file() {
            return Some(
                p.canonicalize()
                    .unwrap_or(p)
                    .to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .to_string(),
            );
        }
    }
    None
}

fn runtime_info_path() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local)
            .join("com.vektor.studio")
            .join("runtime.json");
    }
    std::env::temp_dir().join("vektor_runtime.json")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSyncResult {
    pub offset_sec: f64,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceSpan {
    pub start_sec: f64,
    pub end_sec: f64,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSubjectResult {
    pub ok: bool,
    pub matte_path: String,
    pub cache_filename: String,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparateStemsResult {
    pub ok: bool,
    pub mode: String,
    pub vocals_path: String,
    pub other_path: String,
}

fn decode_base64_bytes(b64: &str) -> VektorResult<Vec<u8>> {
    let mut out = Vec::with_capacity(b64.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for byte in b64.bytes() {
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return Err(VektorError::InvalidInput("Invalid base64 image payload".into())),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

#[tauri::command]
async fn save_still_image(path: String, data_url: String) -> VektorResult<()> {
    let validated = security::validate_ipc_path(
        &path,
        false,
        security::IMAGE_OUTPUT_EXTENSIONS,
        "save_still_image",
    )?;
    let b64 = data_url
        .split_once(',')
        .map(|(_, rest)| rest)
        .unwrap_or(&data_url);
    let bytes = decode_base64_bytes(b64)?;
    if bytes.len() < 32 {
        return Err(VektorError::InvalidInput("Empty still frame payload".into()));
    }
    if let Some(parent) = validated.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(&validated, &bytes).await?;
    Ok(())
}

#[tauri::command]
async fn sync_clips_by_audio(
    state: State<'_, AppState>,
    reference_media_id: String,
    target_media_id: String,
) -> VektorResult<AudioSyncResult> {
    let (ref_info, tgt_info) = {
        let reg = state.media_registry.read();
        (
            reg.get(&reference_media_id).cloned(),
            reg.get(&target_media_id).cloned(),
        )
    };
    let ref_info = ref_info.ok_or_else(|| VektorError::InvalidInput("Reference media not found".into()))?;
    let tgt_info = tgt_info.ok_or_else(|| VektorError::InvalidInput("Target media not found".into()))?;

    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg not found".into()))?
        .clone();

    let ref_peaks_path = state.cache.peaks_path(&ref_info.content_hash);
    if !CacheManager::ensure_valid_file(&ref_peaks_path) {
        extract_waveform_peaks(&bins, PathBuf::from(&ref_info.path).as_path(), &ref_info.content_hash, &state.cache).await?;
    }
    let tgt_peaks_path = state.cache.peaks_path(&tgt_info.content_hash);
    if !CacheManager::ensure_valid_file(&tgt_peaks_path) {
        extract_waveform_peaks(&bins, PathBuf::from(&tgt_info.path).as_path(), &tgt_info.content_hash, &state.cache).await?;
    }

    let (offset_sec, confidence) = tokio::task::spawn_blocking(move || {
        let Some((bps_r, rp)) = read_vkpk_file(&ref_peaks_path) else {
            return (0.0, 0.0);
        };
        let Some((_, tp)) = read_vkpk_file(&tgt_peaks_path) else {
            return (0.0, 0.0);
        };
        compute_vkpk_audio_sync(&rp, &tp, bps_r, 60.0)
    })
    .await
    .map_err(|e| VektorError::Internal(e.to_string()))?;

    Ok(AudioSyncResult {
        offset_sec,
        confidence,
    })
}

#[tauri::command]
async fn detect_audio_silences(
    state: State<'_, AppState>,
    media_path: String,
    noise_db: Option<f64>,
    min_duration_sec: Option<f64>,
) -> VektorResult<Vec<SilenceSpan>> {
    let validated = security::validate_ipc_path(
        &media_path,
        true,
        security::MEDIA_EXTENSIONS,
        "detect_audio_silences",
    )?;
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg not found".into()))?;

    let db = noise_db.unwrap_or(-32.0).clamp(-60.0, -10.0);
    let min_d = min_duration_sec.unwrap_or(0.45).clamp(0.15, 10.0);
    let out = crate::ffmpeg::locator::silent_tokio_command(&bins.ffmpeg, false)
        .args(["-hide_banner", "-nostdin", "-i"])
        .arg(&validated)
        .args([
            "-vn",
            "-af",
            &format!("silencedetect=noise={db:.1}dB:d={min_d:.3}"),
            "-f",
            "null",
            "-",
        ])
        .output()
        .await?;

    let stderr = String::from_utf8_lossy(&out.stderr);
    let mut spans = Vec::new();
    let mut cur_start: Option<f64> = None;
    for line in stderr.lines() {
        if let Some(pos) = line.find("silence_start:") {
            if let Ok(v) = line[pos + 14..].split_whitespace().next().unwrap_or("").parse::<f64>() {
                cur_start = Some(v);
            }
        } else if let Some(pos) = line.find("silence_end:") {
            let rest = &line[pos + 12..];
            if let Ok(end_v) = rest.split_whitespace().next().unwrap_or("").parse::<f64>() {
                if let Some(st) = cur_start.take() {
                    if end_v > st {
                        spans.push(SilenceSpan {
                            start_sec: st,
                            end_sec: end_v,
                            duration_sec: end_v - st,
                        });
                    }
                }
            }
        }
    }
    Ok(spans)
}

fn presets_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("com.vektor.studio").join("presets");
    }
    std::env::temp_dir().join("vektor_presets")
}

#[tauri::command]
async fn list_motion_presets() -> VektorResult<Vec<serde_json::Value>> {
    let dir = presets_dir();
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) == Some("json") {
                if let Ok(raw) = std::fs::read_to_string(&p) {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                        out.push(v);
                    }
                }
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn save_motion_preset(preset: serde_json::Value) -> VektorResult<()> {
    let id = preset
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| VektorError::InvalidInput("Preset missing id".into()))?;
    let safe_id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    if safe_id.is_empty() {
        return Err(VektorError::InvalidInput("Invalid preset id".into()));
    }
    let dir = presets_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let dest = dir.join(format!("{safe_id}.json"));
    tokio::fs::write(&dest, serde_json::to_string_pretty(&preset)?).await?;
    Ok(())
}

#[tauri::command]
async fn delete_motion_preset(id: String) -> VektorResult<()> {
    let safe_id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    let dest = presets_dir().join(format!("{safe_id}.json"));
    if dest.is_file() {
        let _ = tokio::fs::remove_file(&dest).await;
    }
    Ok(())
}

#[tauri::command]
async fn segment_clip_subject(
    app: AppHandle,
    state: State<'_, AppState>,
    media_path: String,
    start_sec: f64,
    duration_sec: f64,
    threshold: Option<f64>,
) -> VektorResult<SegmentSubjectResult> {
    let validated = security::validate_ipc_path(
        &media_path,
        true,
        security::MEDIA_EXTENSIONS,
        "segment_clip_subject",
    )?;
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg not found".into()))?;
    let caps = discover_tracking_tools(app.path().resource_dir().ok());
    let py = caps.python_path.ok_or_else(|| {
        VektorError::InvalidInput(
            "AI Subject Cutout requires tools/.venv-track (run scripts/setup-tracking-tools.ps1)".into(),
        )
    })?;
    let script = caps
        .script_path
        .map(|s| PathBuf::from(s).with_file_name("segment_subject.py"))
        .filter(|p| p.is_file())
        .ok_or_else(|| VektorError::InvalidInput("tools/segment_subject.py not found".into()))?;

    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(validated.to_string_lossy().as_bytes());
    h.update(format!("|{start_sec:.3}|{duration_sec:.3}|{:.3}", threshold.unwrap_or(0.45)).as_bytes());
    let hash = format!("{:x}", h.finalize())[..16].to_string();
    let filename = format!("matte_{hash}.mp4");
    let out_path = state.cache.root.join("mattes").join(&filename);
    if let Some(p) = out_path.parent() {
        tokio::fs::create_dir_all(p).await?;
    }

    if CacheManager::ensure_valid_file(&out_path) {
        return Ok(SegmentSubjectResult {
            ok: true,
            matte_path: out_path.to_string_lossy().to_string(),
            cache_filename: filename,
            mode: "cached".to_string(),
        });
    }

    let out = crate::ffmpeg::locator::silent_tokio_command(&PathBuf::from(py), true)
        .arg(&script)
        .args(["--input"])
        .arg(&validated)
        .args(["--output"])
        .arg(&out_path)
        .args(["--ffmpeg"])
        .arg(&bins.ffmpeg)
        .args([
            "--start",
            &format!("{:.4}", start_sec.max(0.0)),
            "--duration",
            &format!("{:.4}", duration_sec.clamp(0.1, 120.0)),
            "--threshold",
            &format!("{:.3}", threshold.unwrap_or(0.45)),
        ])
        .output()
        .await?;

    let stdout = String::from_utf8_lossy(&out.stdout);
    let last_json = stdout
        .lines()
        .rev()
        .find(|l| l.trim().starts_with('{'))
        .and_then(|l| serde_json::from_str::<serde_json::Value>(l).ok());

    if !out.status.success() || !out_path.is_file() {
        let err = last_json
            .as_ref()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()))
            .unwrap_or("Subject segmentation failed");
        return Err(VektorError::ExportFailed(err.to_string()));
    }

    let mode = last_json
        .as_ref()
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()))
        .unwrap_or("mediapipe")
        .to_string();

    Ok(SegmentSubjectResult {
        ok: true,
        matte_path: out_path.to_string_lossy().to_string(),
        cache_filename: filename,
        mode,
    })
}

#[tauri::command]
async fn separate_audio_stems(
    app: AppHandle,
    state: State<'_, AppState>,
    media_path: String,
) -> VektorResult<SeparateStemsResult> {
    let validated = security::validate_ipc_path(
        &media_path,
        true,
        security::MEDIA_EXTENSIONS,
        "separate_audio_stems",
    )?;
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg not found".into()))?;
    let stem_dir = state.cache.root.join("stems");
    tokio::fs::create_dir_all(&stem_dir).await?;

    let caps = discover_tracking_tools(app.path().resource_dir().ok());
    let script = caps
        .script_path
        .map(|s| PathBuf::from(s).with_file_name("separate_stems.py"))
        .filter(|p| p.is_file());

    if let (Some(py), Some(sc)) = (caps.python_path, script) {
        let out = crate::ffmpeg::locator::silent_tokio_command(&PathBuf::from(py), true)
            .arg(&sc)
            .args(["--input"])
            .arg(&validated)
            .args(["--out-dir"])
            .arg(&stem_dir)
            .args(["--ffmpeg"])
            .arg(&bins.ffmpeg)
            .output()
            .await?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        if let Some(val) = stdout
            .lines()
            .rev()
            .find(|l| l.trim().starts_with('{'))
            .and_then(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        {
            if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                return Ok(SeparateStemsResult {
                    ok: true,
                    mode: val
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("ffmpeg-midside")
                        .to_string(),
                    vocals_path: val
                        .get("vocalsPath")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    other_path: val
                        .get("otherPath")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                });
            }
        }
    }

    // Zero-Python direct FFmpeg mid-side vocal/accompaniment separation fallback!
    let stem = validated
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("audio");
    let vocals_path = stem_dir.join(format!("{stem}_vocals.wav"));
    let other_path = stem_dir.join(format!("{stem}_accompaniment.wav"));

    let st1 = crate::ffmpeg::locator::silent_tokio_command(&bins.ffmpeg, true)
        .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
        .arg(&validated)
        .args([
            "-vn",
            "-af",
            "pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1,highpass=f=140,lowpass=f=4800,equalizer=f=300:t=q:w=1.2:g=-2.5,equalizer=f=2800:t=q:w=1.3:g=3.5",
            "-c:a",
            "pcm_s16le",
        ])
        .arg(&vocals_path)
        .status()
        .await?;
    let st2 = crate::ffmpeg::locator::silent_tokio_command(&bins.ffmpeg, true)
        .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
        .arg(&validated)
        .args([
            "-vn",
            "-af",
            "pan=stereo|c0=c0-0.65*c1|c1=c1-0.65*c0,equalizer=f=2200:t=q:w=1.4:g=-5.0",
            "-c:a",
            "pcm_s16le",
        ])
        .arg(&other_path)
        .status()
        .await?;

    if !st1.success() || !st2.success() {
        return Err(VektorError::ExportFailed("FFmpeg stem separation failed".into()));
    }

    Ok(SeparateStemsResult {
        ok: true,
        mode: "ffmpeg-midside".to_string(),
        vocals_path: vocals_path.to_string_lossy().to_string(),
        other_path: other_path.to_string_lossy().to_string(),
    })
}

/// If Vektor is already running and the user double-clicked a `.vektor` file,
/// forward the file path to the live instance over localhost and return `true`.
fn try_forward_to_running_instance(project_path: &str) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let Ok(raw) = std::fs::read_to_string(runtime_info_path()) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(port) = val.get("port").and_then(|v| v.as_u64()) else {
        return false;
    };
    let Some(token) = val.get("token").and_then(|v| v.as_str()) else {
        return false;
    };

    let addr = SocketAddr::from(([127, 0, 0, 1], port as u16));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));

    let body = serde_json::json!({ "path": project_path }).to_string();
    let req = format!(
        "POST /api/open-project?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = [0u8; 64];
    if let Ok(n) = stream.read(&mut resp) {
        let head = String::from_utf8_lossy(&resp[..n]);
        return head.contains("200 OK");
    }
    false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Write any unexpected release panic to %TEMP%\vektor_crash.log for easy diagnosis
    std::panic::set_hook(Box::new(|info| {
        let log_path = std::env::temp_dir().join("vektor_crash.log");
        let _ = std::fs::write(&log_path, format!("{info}\n"));
    }));

    let initial_project_path = extract_cli_project_arg();
    if let Some(ref p) = initial_project_path {
        if try_forward_to_running_instance(p) {
            return;
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let resource_dir = app.path().resource_dir().ok();
            let ffmpeg = Arc::new(FfmpegBinaries::discover(resource_dir));

            // Always store LRU cache in user-writable app cache dir (%LOCALAPPDATA%\com.vektor.studio\cache)
            // so installed builds under Program Files never fail with permission denied.
            let cache_root = app
                .path()
                .app_cache_dir()
                .map(|d| d.join("vektor_cache"))
                .unwrap_or_else(|_| std::env::temp_dir().join("vektor_cache"));
            let cache = Arc::new(
                CacheManager::new(cache_root, 2048).expect("Failed to initialize Vektor cache"),
            );
            let media_registry = Arc::new(RwLock::new(HashMap::new()));

            let (port, token) = tauri::async_runtime::block_on(start_media_server(
                media_registry.clone(),
                cache.clone(),
                Some(app.handle().clone()),
            ))
            .expect("Failed to bind local media range server");

            // Publish live localhost endpoint for single-instance `.vektor` opens & Vektor MCP integration
            let rt_path = runtime_info_path();
            if let Some(parent) = rt_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let rt_json = serde_json::json!({
                "pid": std::process::id(),
                "port": port,
                "token": token,
                "version": env!("CARGO_PKG_VERSION"),
                "exePath": std::env::current_exe().ok().map(|p| p.to_string_lossy().to_string()),
            });
            let _ = std::fs::write(&rt_path, rt_json.to_string());

            let proxy_queue = ProxyQueue::start(
                app.handle().clone(),
                ffmpeg.clone(),
                cache.clone(),
                media_registry.clone(),
            );

            spawn_telemetry_loop(
                app.handle().clone(),
                cache.clone(),
                proxy_queue.active_count.clone(),
                proxy_queue.paused.clone(),
            );

            app.manage(AppState {
                ffmpeg,
                cache,
                media_registry,
                proxy_queue,
                export_controller: Arc::new(ExportController::default()),
                media_server_port: port,
                media_server_token: token,
                initial_project_path: initial_project_path.clone(),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_info,
            import_media_files,
            request_proxy,
            analyze_lossless,
            start_export,
            cancel_export,
            register_project_media,
            save_autosave,
            load_autosave,
            clear_autosave,
            read_text_file,
            save_project,
            load_project,
            import_srt_file,
            export_srt_file,
            get_cache_stats,
            clear_cache,
            list_system_fonts,
            list_sfx,
            open_sfx_folder,
            list_bgm,
            open_bgm_folder,
            open_external_url,
            reveal_in_explorer,
            check_tracking_available,
            track_clip_motion,
            save_still_image,
            sync_clips_by_audio,
            detect_audio_silences,
            list_motion_presets,
            save_motion_preset,
            delete_motion_preset,
            segment_clip_subject,
            separate_audio_stems,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vektor");
}
