pub mod camera;
pub mod context;
pub mod gltf_scene;
pub mod plane25d;

use crate::error::{VektorError, VektorResult};
use crate::export::analyzer::{frame_to_sec, sec_to_frame};
use crate::export::pipeline::{format_fps_rational, is_audio_only_media};
use crate::export::render3d::camera::{
    eval_speed_ramp_source_time, Layer25DParams, DEFAULT_FOV_DEG,
};
use crate::export::render3d::context::Gpu3DContext;
use crate::export::render3d::gltf_scene::{GltfRenderSession, LoadedGltfScene};
use crate::export::render3d::plane25d::{rasterize_polygon_mask_rgba, Plane25DSession};
use crate::export::subpixel::{clip_has_active_ken_burns, eval_clip_pose, eval_keyframes_f64, RenderedSubpixelClip};
use crate::export::types::{ExportClip, ExportRequest};
use crate::ffmpeg::{locator::silent_tokio_command, FfmpegBinaries, MediaInfo};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub fn render3d_cache_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local)
            .join("com.vektor.studio")
            .join("cache")
            .join("vektor_cache")
            .join("render3d");
    }
    std::env::temp_dir().join("vektor_cache").join("render3d")
}

/// Determines whether a clip should be pre-rendered through the native Rust `wgpu` 3D/2.5D engine.
pub fn clip_needs_3d_prepass(clip: &ExportClip, info: Option<&MediaInfo>) -> bool {
    if clip.kind == "model3d" {
        return info.is_some();
    }
    if !matches!(clip.kind.as_str(), "video" | "image") {
        return false;
    }
    let Some(mi) = info else {
        return false;
    };
    if is_audio_only_media(mi) || mi.width < 16 || mi.height < 16 {
        return false;
    }

    let has_3d = clip.transform.z.abs() > 1e-4
        || clip.transform.rot_x.abs() > 1e-4
        || clip.transform.rot_y.abs() > 1e-4
        || clip.transform.motion_blur.abs() > 1e-4
        || clip.keyframes.has_3d_animation();
    let has_poly_mask = clip.mask.shape == "polygon" && clip.mask.points.len() >= 3;
    let has_matte = clip.subject_matte_path.as_ref().map(|p| Path::new(p).is_file()).unwrap_or(false);
    let has_speed_ramp = clip.speed_ramp.len() >= 2;
    let has_audio_reactive = clip.audio_reactive.iter().any(|a| a.enabled);

    has_3d || has_poly_mask || has_matte || has_speed_ramp || has_audio_reactive
}

fn compute_3d_cache_hash(
    clip: &ExportClip,
    info: &MediaInfo,
    out_w: u32,
    out_h: u32,
    fps: f64,
    total_frames: i64,
) -> String {
    let mut h = Sha256::new();
    h.update(b"vektor-render3d-v0.6.0|");
    h.update(info.content_hash.as_bytes());
    h.update(format!("|{}|{}x{}|{:.4}|{total_frames}", clip.kind, out_w, out_h, fps).as_bytes());
    if let Ok(js) = serde_json::to_vec(clip) {
        h.update(&js);
    }
    let digest = h.finalize();
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// Loads VKPK peak bins for audio-reactive export evaluation (zero audio decode overhead).
fn load_vkpk_peaks(path: &Path) -> Option<(u32, Vec<u8>)> {
    let data = std::fs::read(path).ok()?;
    if data.len() < 12 || &data[0..4] != b"VKPK" {
        return None;
    }
    let bps = u32::from_le_bytes([data[4], data[5], data[6], data[7]]);
    let count = u32::from_le_bytes([data[8], data[9], data[10], data[11]]) as usize;
    let slice = data.get(12..12 + count.min(data.len() - 12))?;
    Some((bps, slice.to_vec()))
}

fn sample_peak_energy(peaks: &[u8], bps: u32, sec: f64, smoothing: f64) -> f64 {
    if peaks.is_empty() || bps == 0 {
        return 0.0;
    }
    let center = (sec * bps as f64).floor() as isize;
    let win = (1.0 + smoothing * 12.0).round().clamp(1.0, 16.0) as isize;
    let mut acc = 0.0;
    let mut wsum = 0.0;
    for k in 0..win {
        let idx = center - k;
        if idx < 0 || idx as usize >= peaks.len() {
            continue;
        }
        let w = smoothing.max(0.15).powi(k as i32);
        acc += (peaks[idx as usize] as f64 / 255.0) * w;
        wsum += w;
    }
    if wsum > 0.0 {
        (acc / wsum).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

struct AudioReactiveDelta {
    scale: f64,
    shake: f64,
    z: f64,
    rot_y: f64,
}

fn eval_audio_reactive_export(
    clip: &ExportClip,
    timeline_t: f64,
    req: &ExportRequest,
    peaks_map: &HashMap<String, (u32, Vec<u8>)>,
) -> AudioReactiveDelta {
    let mut out = AudioReactiveDelta {
        scale: 0.0,
        shake: 0.0,
        z: 0.0,
        rot_y: 0.0,
    };
    if !clip.audio_reactive.iter().any(|b| b.enabled) {
        return out;
    }
    for b in &clip.audio_reactive {
        if !b.enabled {
            continue;
        }
        // Find max peak level across matching audio clips at `timeline_t`
        let mut level = 0.0_f64;
        for other in &req.clips {
            if other.muted {
                continue;
            }
            if b.source_track_id != "master" && other.track_id != b.source_track_id {
                continue;
            }
            if timeline_t < other.start_sec || timeline_t > other.start_sec + other.duration_sec {
                continue;
            }
            let Some(ref mid) = other.media_id else { continue };
            let Some((bps, peaks)) = peaks_map.get(mid) else { continue };
            let src_t = other.source_in_sec + (timeline_t - other.start_sec) * other.speed.max(0.05);
            level = level.max(sample_peak_energy(peaks, *bps, src_t, b.smoothing));
        }
        let norm = if level > b.threshold {
            (level - b.threshold) / (1.0 - b.threshold).max(0.05)
        } else {
            0.0
        };
        let drive = norm * b.sensitivity;
        match b.target.as_str() {
            "scale" => out.scale += drive * 0.25,
            "shake" => out.shake += drive * 0.6,
            "z" => out.z += drive * 0.35,
            "rotY" => out.rot_y += drive * 28.0,
            _ => {}
        }
    }
    out
}

/// Pre-renders all active 2.5D/3D/model3d/polygon-masked/speed-ramped/matte clips via native headless `wgpu`
/// into SHA-256 cached lossless RGBA `.mkv` intermediates (`RenderedSubpixelClip`).
pub async fn prepare_3d_clips(
    bins: &FfmpegBinaries,
    req: &ExportRequest,
    registry: &HashMap<String, MediaInfo>,
) -> VektorResult<HashMap<String, RenderedSubpixelClip>> {
    let mut results = HashMap::new();
    let fps = req.fps.clamp(15.0, 120.0);
    let out_w = (req.width.max(320) / 2) * 2;
    let out_h = (req.height.max(180) / 2) * 2;

    let candidates: Vec<&ExportClip> = req
        .clips
        .iter()
        .filter(|c| {
            let info = c.media_id.as_ref().and_then(|id| registry.get(id));
            clip_needs_3d_prepass(c, info)
        })
        .collect();

    if candidates.is_empty() {
        return Ok(results);
    }

    // Preload any VKPK peaks if audio-reactive bindings exist
    let mut peaks_map: HashMap<String, (u32, Vec<u8>)> = HashMap::new();
    if candidates.iter().any(|c| c.audio_reactive.iter().any(|b| b.enabled)) {
        for (mid, mi) in registry {
            if let Some(ref pf) = mi.peaks_file {
                let cache_path = crate::media::cache::CacheManager::default_root()
                    .join("peaks")
                    .join(pf);
                if let Some(loaded) = load_vkpk_peaks(&cache_path) {
                    peaks_map.insert(mid.clone(), loaded);
                }
            }
        }
    }

    let cache_dir = render3d_cache_dir();
    tokio::fs::create_dir_all(&cache_dir).await?;

    for clip in candidates {
        let Some(ref mid) = clip.media_id else { continue };
        let Some(info) = registry.get(mid) else { continue };
        let total_frames = sec_to_frame(clip.duration_sec, fps).max(1);
        let hash = compute_3d_cache_hash(clip, info, out_w, out_h, fps, total_frames);
        let final_path = cache_dir.join(format!("{hash}.mkv"));

        if std::fs::metadata(&final_path)
            .map(|m| m.is_file() && m.len() > 256)
            .unwrap_or(false)
        {
            results.insert(
                clip.id.clone(),
                RenderedSubpixelClip {
                    path: final_path,
                    width: out_w,
                    height: out_h,
                    dst_x: 0,
                    dst_y: 0,
                    has_alpha: true,
                    total_frames,
                    fps,
                },
            );
            continue;
        }

        let tmp_path = cache_dir.join(format!("{hash}.{}.tmp.mkv", uuid::Uuid::new_v4()));
        let render_res = if clip.kind == "model3d" {
            render_gltf_clip_to_mkv(
                bins,
                clip,
                info,
                req,
                &peaks_map,
                out_w,
                out_h,
                fps,
                total_frames,
                &tmp_path,
            )
            .await
        } else {
            render_25d_clip_to_mkv(
                bins,
                clip,
                info,
                req,
                &peaks_map,
                out_w,
                out_h,
                fps,
                total_frames,
                &tmp_path,
            )
            .await
        };

        if let Err(e) = render_res {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(e);
        }

        if let Err(_) = tokio::fs::rename(&tmp_path, &final_path).await {
            let _ = tokio::fs::copy(&tmp_path, &final_path).await;
            let _ = tokio::fs::remove_file(&tmp_path).await;
        }

        results.insert(
            clip.id.clone(),
            RenderedSubpixelClip {
                path: final_path,
                width: out_w,
                height: out_h,
                dst_x: 0,
                dst_y: 0,
                has_alpha: true,
                total_frames,
                fps,
            },
        );
    }

    Ok(results)
}

#[allow(clippy::too_many_arguments)]
async fn render_gltf_clip_to_mkv(
    bins: &FfmpegBinaries,
    clip: &ExportClip,
    info: &MediaInfo,
    req: &ExportRequest,
    peaks_map: &HashMap<String, (u32, Vec<u8>)>,
    out_w: u32,
    out_h: u32,
    fps: f64,
    total_frames: i64,
    tmp_path: &Path,
) -> VektorResult<()> {
    let fps_rat = format_fps_rational(fps);
    let mut enc_child = silent_tokio_command(&bins.ffmpeg, false)
        .kill_on_drop(true)
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &format!("{out_w}x{out_h}"),
            "-r",
            &fps_rat,
            "-i",
            "pipe:0",
            "-an",
            "-frames:v",
            &total_frames.to_string(),
            "-c:v",
            "utvideo",
            "-pix_fmt",
            "rgba",
        ])
        .arg(tmp_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;

    let mut enc_stdin = enc_child
        .stdin
        .take()
        .ok_or_else(|| VektorError::ExportFailed("glTF encoder stdin unavailable".into()))?;

    let model_path = PathBuf::from(&info.path);
    let clip_clone = clip.clone();
    let cfg = clip.model3d.clone().unwrap_or_default();
    let req_clone = req.clone();
    let peaks_clone = peaks_map.clone();

    let (tx, mut rx) = tokio::sync::mpsc::channel::<VektorResult<Vec<u8>>>(4);

    let worker = tokio::task::spawn_blocking(move || {
        let ctx = match Gpu3DContext::global() {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.blocking_send(Err(e));
                return;
            }
        };
        let scene = match LoadedGltfScene::load_from_path(ctx, &model_path) {
            Ok(s) => s,
            Err(e) => {
                let _ = tx.blocking_send(Err(e));
                return;
            }
        };
        let session = GltfRenderSession::new(ctx, out_w, out_h);
        for fi in 0..total_frames {
            let local_t = frame_to_sec(fi, fps);
            let timeline_t = clip_clone.start_sec + local_t;
            let ar = eval_audio_reactive_export(&clip_clone, timeline_t, &req_clone, &peaks_clone);
            let pose = eval_clip_pose(&clip_clone, local_t);
            let z = eval_keyframes_f64(&clip_clone.keyframes.z, clip_clone.transform.z, local_t) + ar.z;
            let rot_x = eval_keyframes_f64(&clip_clone.keyframes.rot_x, clip_clone.transform.rot_x, local_t);
            let rot_y = eval_keyframes_f64(&clip_clone.keyframes.rot_y, clip_clone.transform.rot_y, local_t) + ar.rot_y;
            let rot_z = eval_keyframes_f64(&clip_clone.keyframes.rotation, clip_clone.transform.rotation, local_t);
            let op = eval_keyframes_f64(&clip_clone.keyframes.opacity, clip_clone.transform.opacity, local_t);
            let fov = if clip_clone.transform.perspective_fov > 1.0 {
                clip_clone.transform.perspective_fov as f32
            } else {
                DEFAULT_FOV_DEG
            };

            let mut frame = Vec::new();
            let res = session.render_frame(
                ctx,
                &scene,
                &cfg,
                pose.x as f32,
                pose.y as f32,
                z as f32,
                (pose.scale * (1.0 + ar.scale)) as f32,
                rot_x as f32,
                rot_y as f32,
                rot_z as f32,
                fov,
                op as f32,
                local_t as f32,
                &mut frame,
            );
            if tx.blocking_send(res.map(|_| frame)).is_err() {
                break;
            }
        }
    });

    while let Some(item) = rx.recv().await {
        let frame = item?;
        enc_stdin.write_all(&frame).await?;
    }
    drop(enc_stdin);
    let _ = worker.await;

    let status = enc_child.wait_with_output().await?;
    if !status.status.success() {
        return Err(VektorError::ExportFailed(format!(
            "glTF utvideo encode failed: {}",
            String::from_utf8_lossy(&status.stderr).trim()
        )));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn render_25d_clip_to_mkv(
    bins: &FfmpegBinaries,
    clip: &ExportClip,
    info: &MediaInfo,
    req: &ExportRequest,
    peaks_map: &HashMap<String, (u32, Vec<u8>)>,
    out_w: u32,
    out_h: u32,
    fps: f64,
    total_frames: i64,
    tmp_path: &Path,
) -> VektorResult<()> {
    // Clamp internal source texture size for 512 MB UMA safety while preserving crisp 1080p/4K detail
    let max_src = out_w.max(out_h).clamp(720, 3840);
    let (src_w, src_h) = if info.width.max(info.height) > max_src {
        let s = max_src as f64 / info.width.max(info.height) as f64;
        (
            (((info.width as f64 * s).round() as u32) / 2 * 2).max(16),
            (((info.height as f64 * s).round() as u32) / 2 * 2).max(16),
        )
    } else {
        (((info.width / 2) * 2).max(16), ((info.height / 2) * 2).max(16))
    };

    let fps_rat = format_fps_rational(fps);
    let mut enc_child = silent_tokio_command(&bins.ffmpeg, false)
        .kill_on_drop(true)
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &format!("{out_w}x{out_h}"),
            "-r",
            &fps_rat,
            "-i",
            "pipe:0",
            "-an",
            "-frames:v",
            &total_frames.to_string(),
            "-c:v",
            "utvideo",
            "-pix_fmt",
            "rgba",
        ])
        .arg(tmp_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;

    let mut enc_stdin = enc_child
        .stdin
        .take()
        .ok_or_else(|| VektorError::ExportFailed("2.5D encoder stdin unavailable".into()))?;

    let frame_bytes = (src_w as usize) * (src_h as usize) * 4;
    let has_poly_mask = clip.mask.shape == "polygon" && clip.mask.points.len() >= 3;
    let mask_dims = if has_poly_mask { Some((320u32, 180u32)) } else { None };
    let matte_path = clip
        .subject_matte_path
        .as_ref()
        .filter(|p| Path::new(p).is_file())
        .cloned();
    let matte_dims = matte_path.as_ref().map(|_| (src_w, src_h));

    // Pre-decode single image frame or open streaming video decoder
    let static_img: Option<Vec<u8>> = if clip.kind == "image" {
        let dec = silent_tokio_command(&bins.ffmpeg, false)
            .kill_on_drop(true)
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
            .arg(&info.path)
            .args([
                "-frames:v",
                "1",
                "-vf",
                &format!("scale={src_w}:{src_h}:flags=lanczos,format=rgba"),
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .output()
            .await?;
        if !dec.status.success() || dec.stdout.len() < frame_bytes {
            return Err(VektorError::ExportFailed("2.5D image decode failed".into()));
        }
        Some(dec.stdout[..frame_bytes].to_vec())
    } else {
        None
    };

    let mut vid_dec = if static_img.is_none() {
        let speed = clip.speed.clamp(0.1, 8.0);
        let has_ramp = clip.speed_ramp.len() >= 2;
        let max_src_t = if has_ramp {
            eval_speed_ramp_source_time(clip, frame_to_sec(total_frames, fps))
        } else {
            clip.source_in_sec + frame_to_sec(total_frames, fps) * speed
        };
        let dec_dur = (max_src_t - clip.source_in_sec + 0.5).max(0.25);
        // For speed ramps, decode at source CFR (`fps`) and select nearest frame per integrated timestamp!
        let vf = if has_ramp {
            format!("fps={fps_rat},scale={src_w}:{src_h}:flags=lanczos,format=rgba")
        } else {
            format!("setpts=(PTS-STARTPTS)/{speed:.6},fps={fps_rat},scale={src_w}:{src_h}:flags=lanczos,format=rgba")
        };
        let mut cmd = silent_tokio_command(&bins.ffmpeg, false);
        cmd.kill_on_drop(true)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-ss",
                &format!("{:.6}", clip.source_in_sec.max(0.0)),
                "-t",
                &format!("{dec_dur:.6}"),
                "-i",
            ])
            .arg(&info.path)
            .args(["-an", "-vf", &vf, "-f", "rawvideo", "pipe:1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        Some(cmd.spawn()?)
    } else {
        None
    };
    let mut vid_stdout = vid_dec.as_mut().and_then(|c| c.stdout.take());

    let mut matte_dec = if let Some(ref mp) = matte_path {
        let speed = clip.speed.clamp(0.1, 8.0);
        let vf = format!(
            "setpts=(PTS-STARTPTS)/{speed:.6},fps={fps_rat},scale={src_w}:{src_h}:flags=bilinear,format=rgba"
        );
        let mut cmd = silent_tokio_command(&bins.ffmpeg, false);
        cmd.kill_on_drop(true)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-ss",
                &format!("{:.6}", clip.source_in_sec.max(0.0)),
                "-i",
            ])
            .arg(mp)
            .args(["-an", "-vf", &vf, "-f", "rawvideo", "pipe:1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        Some(cmd.spawn()?)
    } else {
        None
    };
    let mut matte_stdout = matte_dec.as_mut().and_then(|c| c.stdout.take());

    let mut cur_src = vec![0u8; frame_bytes];
    let mut cur_matte = vec![255u8; frame_bytes];
    let mut decoded_src_idx: i64 = -1;
    let has_ramp = clip.speed_ramp.len() >= 2;

    if let Some(ref img) = static_img {
        cur_src.copy_from_slice(img);
    }

    let ctx = Gpu3DContext::global()?;
    let session = Plane25DSession::new(ctx, src_w, src_h, out_w, out_h, mask_dims, matte_dims);
    if static_img.is_some() {
        session.upload_src_rgba(ctx, &cur_src);
    }

    let canvas_aspect = out_w as f32 / out_h.max(1) as f32;
    let media_aspect = info.width as f32 / info.height.max(1) as f32;
    let crop = [
        clip.transform.crop_left as f32,
        clip.transform.crop_right as f32,
        clip.transform.crop_top as f32,
        clip.transform.crop_bottom as f32,
    ];
    let mut out_frame = Vec::new();

    for fi in 0..total_frames {
        let local_t = frame_to_sec(fi, fps);
        let timeline_t = clip.start_sec + local_t;

        if let Some(ref mut vo) = vid_stdout {
            let needed_idx = if has_ramp {
                let src_t = eval_speed_ramp_source_time(clip, local_t) - clip.source_in_sec;
                sec_to_frame(src_t.max(0.0), fps)
            } else {
                fi
            };
            while decoded_src_idx < needed_idx {
                if vo.read_exact(&mut cur_src).await.is_err() {
                    break;
                }
                decoded_src_idx += 1;
            }
            session.upload_src_rgba(ctx, &cur_src);
        }

        if let Some(ref mut mo) = matte_stdout {
            let _ = mo.read_exact(&mut cur_matte).await;
            session.upload_matte_rgba(ctx, &cur_matte);
        }

        if has_poly_mask {
            if let Some(mask_rgba) = rasterize_polygon_mask_rgba(&clip.mask, local_t, 320, 180) {
                session.upload_mask_rgba(ctx, &mask_rgba);
            }
        }

        let ar = eval_audio_reactive_export(clip, timeline_t, req, peaks_map);
        let pose = eval_clip_pose(clip, local_t);
        let z = eval_keyframes_f64(&clip.keyframes.z, clip.transform.z, local_t) + ar.z;
        let rot_x = eval_keyframes_f64(&clip.keyframes.rot_x, clip.transform.rot_x, local_t);
        let rot_y = eval_keyframes_f64(&clip.keyframes.rot_y, clip.transform.rot_y, local_t) + ar.rot_y;
        let rot_z = eval_keyframes_f64(&clip.keyframes.rotation, clip.transform.rotation, local_t);
        let op = eval_keyframes_f64(&clip.keyframes.opacity, clip.transform.opacity, local_t);
        let fov = if clip.transform.perspective_fov > 1.0 {
            clip.transform.perspective_fov as f32
        } else {
            DEFAULT_FOV_DEG
        };

        // Compute shutter-angle motion blur velocity matching WebGLCompositor.ts
        let mb = clip.transform.motion_blur.clamp(0.0, 1.0);
        let (blur_vx, blur_vy) = if mb > 0.01 {
            let prev_t = (local_t - 1.0 / 60.0).max(0.0);
            let prev_pose = eval_clip_pose(clip, prev_t);
            let prev_ry = eval_keyframes_f64(&clip.keyframes.rot_y, clip.transform.rot_y, prev_t);
            let prev_rx = eval_keyframes_f64(&clip.keyframes.rot_x, clip.transform.rot_x, prev_t);
            let vx = (pose.x - prev_pose.x) + (rot_y - prev_ry) * 0.004 + (pose.scale - prev_pose.scale) * 0.35;
            let vy = (pose.y - prev_pose.y) + (rot_x - prev_rx) * 0.004;
            (
                (vx * mb * 1.8).clamp(-0.08, 0.08) as f32,
                (vy * mb * 1.8).clamp(-0.08, 0.08) as f32,
            )
        } else {
            (0.0, 0.0)
        };

        // Add subtle shake if audio-reactive shake or transform shake is active
        let shake_amt = (clip.transform.shake + ar.shake).clamp(0.0, 1.0);
        let (sdx, sdy) = if shake_amt > 0.005 {
            (
                (local_t * 47.0).sin() * (local_t * 29.0).cos() * shake_amt * 0.044,
                (local_t * 53.0).cos() * (local_t * 31.0).sin() * shake_amt * 0.044,
            )
        } else {
            (0.0, 0.0)
        };

        let _ = clip_has_active_ken_burns(clip); // already applied inside eval_clip_pose!

        session.render_frame(
            ctx,
            Layer25DParams {
                tx: (pose.x + sdx) as f32,
                ty: (pose.y + sdy) as f32,
                tz: z as f32,
                scale: (pose.scale * (1.0 + ar.scale)) as f32,
                rot_x_deg: rot_x as f32,
                rot_y_deg: rot_y as f32,
                rot_z_deg: rot_z as f32,
                fov_deg: fov,
                canvas_aspect,
                media_aspect,
            },
            crop,
            [blur_vx, blur_vy],
            op as f32,
            clip.transform.backface_cull,
            has_poly_mask,
            clip.mask.invert,
            matte_path.is_some(),
            &mut out_frame,
        )?;

        enc_stdin.write_all(&out_frame).await?;
    }

    drop(enc_stdin);
    if let Some(mut vc) = vid_dec {
        let _ = vc.kill().await;
    }
    if let Some(mut mc) = matte_dec {
        let _ = mc.kill().await;
    }

    let status = enc_child.wait_with_output().await?;
    if !status.status.success() {
        return Err(VektorError::ExportFailed(format!(
            "2.5D utvideo encode failed: {}",
            String::from_utf8_lossy(&status.stderr).trim()
        )));
    }
    Ok(())
}
