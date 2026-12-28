use crate::ffmpeg::MediaInfo;
use crate::media::cache::CacheManager;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio_util::io::ReaderStream;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

const STREAM_CHUNK_BYTES: usize = 256 * 1024; // 256 KB chunks keep RAM flat on 4K streams

#[derive(Clone)]
pub struct MediaServerState {
    pub token: String,
    pub media_registry: Arc<RwLock<HashMap<String, MediaInfo>>>,
    pub cache: Arc<CacheManager>,
    pub app_handle: Option<AppHandle>,
}

#[derive(Deserialize)]
struct OpenProjectPayload {
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveStatusResponse {
    ok: bool,
    pid: u32,
    media_count: usize,
}

#[derive(Deserialize)]
struct MediaQuery {
    token: Option<String>,
    variant: Option<String>,
}

#[derive(Deserialize)]
struct CacheQuery {
    token: Option<String>,
}

pub async fn start_media_server(
    media_registry: Arc<RwLock<HashMap<String, MediaInfo>>>,
    cache: Arc<CacheManager>,
    app_handle: Option<AppHandle>,
) -> Result<(u16, String), std::io::Error> {
    let token = uuid::Uuid::new_v4().to_string();
    let state = MediaServerState {
        token: token.clone(),
        media_registry,
        cache,
        app_handle,
    };

    let allowed_origins: Vec<HeaderValue> = [
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://localhost:1420",
        "http://127.0.0.1:1420",
    ]
    .iter()
    .filter_map(|o| HeaderValue::from_str(o).ok())
    .collect();

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed_origins))
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([
            header::CONTENT_LENGTH,
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
            header::CONTENT_TYPE,
        ]);

    let app = Router::new()
        .route("/media/{id}", get(serve_media))
        .route("/cache/{subdir}/{filename}", get(serve_cache))
        .route("/api/status", get(api_status))
        .route("/api/open-project", post(api_open_project))
        .route("/api/patch-timeline", post(api_patch_timeline))
        .layer(cors)
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok((port, token))
}

async fn api_status(
    Query(query): Query<CacheQuery>,
    State(state): State<MediaServerState>,
) -> Response {
    if query.token.as_deref() != Some(state.token.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid session token").into_response();
    }
    let media_count = state.media_registry.read().len();
    Json(LiveStatusResponse {
        ok: true,
        pid: std::process::id(),
        media_count,
    })
    .into_response()
}

async fn api_open_project(
    Query(query): Query<CacheQuery>,
    State(state): State<MediaServerState>,
    Json(payload): Json<OpenProjectPayload>,
) -> Response {
    if query.token.as_deref() != Some(state.token.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid session token").into_response();
    }
    let validated = match crate::security::validate_ipc_path(
        &payload.path,
        true,
        crate::security::PROJECT_READ_EXTENSIONS,
        "open-project",
    ) {
        Ok(p) => p,
        Err(_) => return (StatusCode::BAD_REQUEST, "Invalid project file path").into_response(),
    };
    if let Some(ref handle) = state.app_handle {
        let _ = handle.emit("app:open_project", validated.to_string_lossy().to_string());
        if let Some(win) = handle.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
    }
    (StatusCode::OK, "ok").into_response()
}

async fn api_patch_timeline(
    Query(query): Query<CacheQuery>,
    State(state): State<MediaServerState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    if query.token.as_deref() != Some(state.token.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid session token").into_response();
    }
    if let Some(ref handle) = state.app_handle {
        let _ = handle.emit("app:patch_timeline", payload);
        if let Some(win) = handle.get_webview_window("main") {
            let _ = win.unminimize();
        }
        (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "No live app window attached").into_response()
    }
}

async fn serve_media(
    AxumPath(id): AxumPath<String>,
    Query(query): Query<MediaQuery>,
    headers: HeaderMap,
    State(state): State<MediaServerState>,
) -> Response {
    if query.token.as_deref() != Some(state.token.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid session token").into_response();
    }

    let path_opt: Option<PathBuf> = {
        let reg = state.media_registry.read();
        reg.get(&id).map(|info| {
            let prefer_proxy = query.variant.as_deref() == Some("proxy");
            if prefer_proxy {
                if let Some(ref pp) = info.proxy_path {
                    let p = PathBuf::from(pp);
                    if p.is_file() {
                        return p;
                    }
                }
            }
            PathBuf::from(&info.path)
        })
    };

    let Some(file_path) = path_opt else {
        return (StatusCode::NOT_FOUND, "Media not found").into_response();
    };

    stream_file_with_range(&file_path, &headers, false).await
}

async fn serve_cache(
    AxumPath((subdir, filename)): AxumPath<(String, String)>,
    Query(query): Query<CacheQuery>,
    headers: HeaderMap,
    State(state): State<MediaServerState>,
) -> Response {
    if query.token.as_deref() != Some(state.token.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid session token").into_response();
    }

    let Some(file_path) = state.cache.resolve_subdir_file(&subdir, &filename) else {
        return (StatusCode::NOT_FOUND, "Cache asset not found").into_response();
    };

    stream_file_with_range(&file_path, &headers, true).await
}

async fn stream_file_with_range(
    path: &PathBuf,
    headers: &HeaderMap,
    cacheable: bool,
) -> Response {
    let mut file = match File::open(path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "File unreadable").into_response(),
    };
    let meta = match file.metadata().await {
        Ok(m) => m,
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "Metadata error").into_response(),
    };
    let total_len = meta.len();
    let mime = guess_mime(path);

    let cache_ctrl = if cacheable {
        "public, max-age=3600"
    } else {
        "no-store"
    };

    if let Some(range_header) = headers.get(header::RANGE).and_then(|h| h.to_str().ok()) {
        if let Some((start, end)) = parse_byte_range(range_header, total_len) {
            if file.seek(SeekFrom::Start(start)).await.is_err() {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Seek failed").into_response();
            }
            let chunk_len = end - start + 1;
            let limited = file.take(chunk_len);
            let stream = ReaderStream::with_capacity(limited, STREAM_CHUNK_BYTES);
            let body = Body::from_stream(stream);

            let mut resp = Response::new(body);
            *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
            let h = resp.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            h.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&chunk_len.to_string()).unwrap(),
            );
            h.insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&format!("bytes {start}-{end}/{total_len}")).unwrap(),
            );
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_ctrl));
            return resp;
        } else {
            let mut resp = (StatusCode::RANGE_NOT_SATISFIABLE, "Invalid Range").into_response();
            resp.headers_mut().insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&format!("bytes */{total_len}")).unwrap(),
            );
            return resp;
        }
    }

    let stream = ReaderStream::with_capacity(file, STREAM_CHUNK_BYTES);
    let body = Body::from_stream(stream);
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&total_len.to_string()).unwrap(),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_ctrl));
    resp
}

fn parse_byte_range(range_header: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = range_header.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if start_str.is_empty() {
        let suffix: u64 = end_str.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_str.parse().ok()?;
    if start >= total_len {
        return None;
    }

    let end = if end_str.is_empty() {
        total_len - 1
    } else {
        end_str.parse::<u64>().ok()?.min(total_len - 1)
    };

    if start <= end {
        Some((start, end))
    } else {
        None
    }
}

fn guess_mime(path: &PathBuf) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .as_deref()
    {
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        Some("m4a") | Some("aac") => "audio/mp4",
        Some("ogg") => "audio/ogg",
        Some("webp") => "image/webp",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("glb") => "model/gltf-binary",
        Some("gltf") => "model/gltf+json",
        Some("peaks") => "application/octet-stream",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_range_parsing_handles_standard_and_open_ranges() {
        assert_eq!(parse_byte_range("bytes=0-1023", 10_000), Some((0, 1023)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_byte_range("bytes=-200", 1000), Some((800, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1200", 1000), None);
    }
}
