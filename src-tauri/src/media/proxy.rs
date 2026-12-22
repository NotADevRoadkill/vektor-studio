use crate::ffmpeg::{locator::silent_tokio_command, FfmpegBinaries, MediaInfo};
use crate::media::cache::CacheManager;
use parking_lot::RwLock;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyEvent {
    pub media_id: String,
    pub status: String, // "queued" | "generating" | "ready" | "error"
    pub progress: f32,
    pub proxy_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProxyJob {
    pub media_id: String,
    pub source_path: PathBuf,
    pub content_hash: String,
    pub duration_sec: f64,
    pub is_av1: bool,
    pub width: u32,
    pub fps: f64,
}

pub struct ProxyQueue {
    tx: mpsc::UnboundedSender<ProxyJob>,
    pub active_count: Arc<AtomicUsize>,
    pub paused: Arc<AtomicBool>,
}

impl ProxyQueue {
    /// Launches a strict single-concurrency background proxy worker tuned for Ryzen 3 5300U.
    pub fn start(
        app: AppHandle,
        ffmpeg: Arc<Option<FfmpegBinaries>>,
        cache: Arc<CacheManager>,
        registry: Arc<RwLock<HashMap<String, MediaInfo>>>,
    ) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<ProxyJob>();
        let active_count = Arc::new(AtomicUsize::new(0));
        let paused = Arc::new(AtomicBool::new(false));

        let active_clone = active_count.clone();
        let paused_clone = paused.clone();

        tauri::async_runtime::spawn(async move {
            while let Some(job) = rx.recv().await {
                // Respect Memory Pressure Guard pause
                while paused_clone.load(Ordering::Relaxed) {
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                }

                let Some(bins) = ffmpeg.as_ref() else {
                    emit_status(&app, &registry, &job.media_id, "error", 0.0, None, Some("FFmpeg not found".into()));
                    continue;
                };

                let out_path = cache.proxy_path(&job.content_hash);
                if CacheManager::ensure_valid_file(&out_path) {
                    emit_status(
                        &app,
                        &registry,
                        &job.media_id,
                        "ready",
                        1.0,
                        Some(out_path.to_string_lossy().to_string()),
                        None,
                    );
                    continue;
                }

                active_clone.fetch_add(1, Ordering::SeqCst);
                emit_status(&app, &registry, &job.media_id, "generating", 0.01, None, None);

                let tmp_path = out_path.with_extension("mp4.part");
                let res = run_proxy_ffmpeg(
                    bins,
                    &job,
                    &tmp_path,
                    &app,
                    &registry,
                )
                .await;

                let final_res = match res {
                    Ok(()) => tokio::fs::rename(&tmp_path, &out_path).await.map_err(|e| e.to_string()),
                    Err(e) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        // Fallback to software ultrafast H.264 if AMF failed on an unusual pixel format
                        run_proxy_software_fallback(bins, &job, &tmp_path, &app, &registry)
                            .await
                            .and_then(|_| {
                                std::fs::rename(&tmp_path, &out_path).map_err(|e2| e2.to_string())
                            })
                            .map_err(|e2| format!("HW: {e}; SW fallback: {e2}"))
                    }
                };

                active_clone.fetch_sub(1, Ordering::SeqCst);

                match final_res {
                    Ok(()) => {
                        let _ = cache.enforce_budget(&[out_path.clone()]);
                        emit_status(
                            &app,
                            &registry,
                            &job.media_id,
                            "ready",
                            1.0,
                            Some(out_path.to_string_lossy().to_string()),
                            None,
                        );
                    }
                    Err(err) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        emit_status(&app, &registry, &job.media_id, "error", 0.0, None, Some(err));
                    }
                }
            }
        });

        Self {
            tx,
            active_count,
            paused,
        }
    }

    pub fn enqueue(&self, job: ProxyJob) {
        let _ = self.tx.send(job);
    }
}

async fn run_proxy_ffmpeg(
    bins: &FfmpegBinaries,
    job: &ProxyJob,
    out_path: &PathBuf,
    app: &AppHandle,
    registry: &Arc<RwLock<HashMap<String, MediaInfo>>>,
) -> Result<(), String> {
    // Tier 3 Hardware Optimization (Ryzen 3 5300U + Vega 6 8 GB shared RAM):
    // Enforce lightweight 540p/720p @ <=30fps proxies for smooth WebView2 preview scrubbing,
    // reserving full 1080x1920@60fps for final AMD AMF hardware export!
    let target_w = if job.width > 1920 || job.fps >= 50.0 {
        960
    } else if job.width >= 1280 {
        1280
    } else {
        job.width.max(640)
    };
    let fps_filter = if job.fps > 31.0 { ",fps=30" } else { "" };
    let mut cmd = silent_tokio_command(&bins.ffmpeg, true);
    cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-nostdin"]);

    // VCN 2.0 on Ryzen 3 5300U supports D3D11VA for H.264/HEVC/VP9, NOT AV1
    if !job.is_av1 && bins.capabilities.d3d11va {
        cmd.args(["-hwaccel", "d3d11va"]);
    }

    cmd.args(["-threads", "4", "-i"]).arg(&job.source_path);
    cmd.args([
        "-vf",
        &format!("scale={target_w}:-2:flags=fast_bilinear{fps_filter},format=nv12"),
    ]);

    if bins.capabilities.h264_amf {
        cmd.args([
            "-c:v",
            "h264_amf",
            "-usage",
            "ultralowlatency",
            "-quality",
            "speed",
            "-rc",
            "cqp",
            "-qp_i",
            "22",
            "-qp_p",
            "24",
            "-g",
            "15",
        ]);
    } else {
        cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "24",
            "-g",
            "15",
            "-bf",
            "0",
        ]);
    }

    cmd.args([
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        "-progress",
        "pipe:1",
    ])
    .arg(out_path)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    execute_and_track_progress(cmd, job, app, registry).await
}

async fn run_proxy_software_fallback(
    bins: &FfmpegBinaries,
    job: &ProxyJob,
    out_path: &PathBuf,
    app: &AppHandle,
    registry: &Arc<RwLock<HashMap<String, MediaInfo>>>,
) -> Result<(), String> {
    let mut cmd = silent_tokio_command(&bins.ffmpeg, true);
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-threads",
        "4",
        "-i",
    ])
    .arg(&job.source_path)
    .args([
        "-vf",
        "scale=960:-2:flags=fast_bilinear,fps=30,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "25",
        "-g",
        "15",
        "-bf",
        "0",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        "-progress",
        "pipe:1",
    ])
    .arg(out_path)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    execute_and_track_progress(cmd, job, app, registry).await
}

async fn execute_and_track_progress(
    mut cmd: tokio::process::Command,
    job: &ProxyJob,
    app: &AppHandle,
    registry: &Arc<RwLock<HashMap<String, MediaInfo>>>,
) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn FFmpeg: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(err_stream) = stderr {
            let mut reader = BufReader::new(err_stream);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                if buf.len() < 2048 {
                    buf.push_str(&line);
                }
                line.clear();
            }
        }
        buf
    });

    if let Some(out) = stdout {
        let mut reader = BufReader::new(out).lines();
        let total_us = (job.duration_sec.max(0.1) * 1_000_000.0) as f64;
        let mut last_pct = 0.0f32;
        while let Ok(Some(line)) = reader.next_line().await {
            if let Some(val) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = val.trim().parse::<f64>() {
                    let pct = ((us / total_us) as f32).clamp(0.01, 0.99);
                    if (pct - last_pct).abs() >= 0.03 {
                        last_pct = pct;
                        emit_status(app, registry, &job.media_id, "generating", pct, None, None);
                    }
                }
            }
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    let err_msg = stderr_handle.await.unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        Err(format!("FFmpeg proxy exit {status}: {}", err_msg.trim()))
    }
}

fn emit_status(
    app: &AppHandle,
    registry: &Arc<RwLock<HashMap<String, MediaInfo>>>,
    media_id: &str,
    status: &str,
    progress: f32,
    proxy_path: Option<String>,
    error: Option<String>,
) {
    {
        let mut reg = registry.write();
        if let Some(info) = reg.get_mut(media_id) {
            info.proxy_status = status.to_string();
            info.proxy_progress = progress;
            if proxy_path.is_some() {
                info.proxy_path = proxy_path.clone();
            }
        }
    }
    let _ = app.emit(
        "proxy:status",
        ProxyEvent {
            media_id: media_id.to_string(),
            status: status.to_string(),
            progress,
            proxy_path,
            error,
        },
    );
}
