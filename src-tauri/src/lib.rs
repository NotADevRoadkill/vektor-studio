pub mod error;
pub mod export;
pub mod ffmpeg;
pub mod media;
pub mod project;
pub mod system;

use crate::error::{VektorError, VektorResult};
use crate::export::{
    analyze_lossless_eligibility, run_export, ExportController, ExportRequest, LosslessEligibility,
};
use crate::ffmpeg::{probe_media, FfmpegBinaries, HardwareCapabilities, MediaInfo};
use crate::media::assets::{extract_filmstrip_sprite, extract_waveform_peaks};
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
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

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
        let path = PathBuf::from(&raw_path);
        if !path.is_file() {
            continue;
        }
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
    request: ExportRequest,
) -> VektorResult<()> {
    let bins = state
        .ffmpeg
        .as_ref()
        .as_ref()
        .ok_or_else(|| VektorError::FfmpegNotFound("FFmpeg binary missing".into()))?
        .clone();
    let reg_snapshot = state.media_registry.read().clone();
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
        for mut info in assets {
            let ext = PathBuf::from(&info.path)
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
    let text = tokio::fs::read_to_string(&path).await?;
    Ok(text)
}

#[tauri::command]
async fn save_project(path: String, json: String) -> VektorResult<()> {
    save_project_atomic(PathBuf::from(path).as_path(), &json).await
}

#[tauri::command]
async fn load_project(path: String) -> VektorResult<String> {
    load_project_file(PathBuf::from(path).as_path()).await
}

#[tauri::command]
async fn import_srt_file(path: String) -> VektorResult<Vec<SrtCue>> {
    let text = tokio::fs::read_to_string(&path).await?;
    Ok(parse_srt(&text))
}

#[tauri::command]
async fn export_srt_file(path: String, cues: Vec<SrtCue>) -> VektorResult<()> {
    let text = format_srt(&cues);
    tokio::fs::write(&path, text.as_bytes()).await?;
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
    if !url.starts_with("https://") {
        return Err(VektorError::ExportFailed("Only https:// URLs are allowed".into()));
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn();
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_explorer(path: String) -> VektorResult<()> {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer")
            .arg(format!("/select,{}", path))
            .spawn();
    }
    Ok(())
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
        .plugin(tauri_plugin_fs::init())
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vektor");
}
