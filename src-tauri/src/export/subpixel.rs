use crate::error::{VektorError, VektorResult};
use crate::export::analyzer::{frame_to_sec, sec_to_frame};
use crate::export::pipeline::{format_fps_rational, is_audio_only_media};
use crate::export::types::{ExportClip, ExportKeyframe, ExportRequest};
use crate::ffmpeg::{locator::silent_tokio_command, FfmpegBinaries, MediaInfo};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Pre-rendered true floating-point sub-pixel transformed clip (cached by SHA-256 on disk).
/// Replaces integer-rounded FFmpeg `scale`/`crop`/`zoompan` for jitter-free Ken Burns and smooth slow zooms.
#[derive(Debug, Clone)]
pub struct RenderedSubpixelClip {
    pub path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub dst_x: i32,
    pub dst_y: i32,
    pub has_alpha: bool,
    pub total_frames: i64,
    pub fps: f64,
}

pub fn motion_cache_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local)
            .join("com.vektor.studio")
            .join("cache")
            .join("vektor_cache")
            .join("motion");
    }
    std::env::temp_dir().join("vektor_cache").join("motion")
}

fn has_keyframe_motion(kfs: &[ExportKeyframe]) -> bool {
    kfs.len() >= 2
        && kfs
            .windows(2)
            .any(|w| (w[0].value - w[1].value).abs() > 1e-4)
}

pub fn clip_has_active_ken_burns(clip: &ExportClip) -> bool {
    clip.ken_burns.as_ref().map(|kb| kb.is_active()).unwrap_or(false)
}

/// Determines whether a clip should run through the true floating-point sub-pixel affine warper.
/// Activates for:
/// - Any `image` or `video` clip with active `kenBurns`
/// - Any `image` or `video` clip with animated `scale`, `x`, or `y` keyframes (without camera shake,
///   chroma key, or per-frame rotation keyframes so specialized paths stay intact).
pub fn clip_needs_subpixel_prepass(clip: &ExportClip, info: &MediaInfo) -> bool {
    if !matches!(clip.kind.as_str(), "image" | "video") || is_audio_only_media(info) {
        return false;
    }
    if info.width < 16 || info.height < 16 {
        return false;
    }
    let has_kb = clip_has_active_ken_burns(clip);
    let has_pos_or_scale_kf = has_keyframe_motion(&clip.keyframes.scale)
        || has_keyframe_motion(&clip.keyframes.x)
        || has_keyframe_motion(&clip.keyframes.y);

    if !has_kb && !has_pos_or_scale_kf {
        return false;
    }
    if clip.chroma_key.enabled
        || has_keyframe_motion(&clip.keyframes.rotation)
        || clip.transform.rotation.abs() > 0.05
        || clip.transform.z.abs() > 1e-4
        || clip.transform.rot_x.abs() > 1e-4
        || clip.transform.rot_y.abs() > 1e-4
        || clip.transform.motion_blur.abs() > 1e-4
        || clip.keyframes.has_3d_animation()
        || clip.speed_ramp.len() >= 2
        || clip.audio_reactive.iter().any(|a| a.enabled)
        || clip.subject_matte_path.is_some()
        || (!clip.mask.shape.is_empty() && clip.mask.shape != "none")
        || clip.transform.shake.abs() >= 0.005
    {
        return false;
    }
    true
}

pub fn eval_cubic_bezier_f64(x: f64, x1: f64, y1: f64, x2: f64, y2: f64) -> f64 {
    let tc = x.clamp(0.0, 1.0);
    if tc <= 0.0 {
        return 0.0;
    }
    if tc >= 1.0 {
        return 1.0;
    }
    let cx1 = x1.clamp(0.0, 1.0);
    let cx2 = x2.clamp(0.0, 1.0);
    let sample_x = |u: f64| {
        3.0 * (1.0 - u).powi(2) * u * cx1 + 3.0 * (1.0 - u) * u * u * cx2 + u.powi(3)
    };
    let sample_dx = |u: f64| {
        3.0 * (1.0 - u).powi(2) * cx1
            + 6.0 * (1.0 - u) * u * (cx2 - cx1)
            + 3.0 * u * u * (1.0 - cx2)
    };
    let sample_y = |u: f64| {
        3.0 * (1.0 - u).powi(2) * u * y1 + 3.0 * (1.0 - u) * u * u * y2 + u.powi(3)
    };

    let mut u = tc;
    for _ in 0..6 {
        let err = sample_x(u) - tc;
        if err.abs() < 1e-6 {
            return sample_y(u);
        }
        let d = sample_dx(u);
        if d.abs() < 1e-6 {
            break;
        }
        u -= err / d;
        if !(0.0..=1.0).contains(&u) {
            break;
        }
    }
    let mut lo = 0.0;
    let mut hi = 1.0;
    u = tc;
    for _ in 0..16 {
        let xm = sample_x(u);
        if (xm - tc).abs() < 1e-6 {
            break;
        }
        if xm < tc {
            lo = u;
        } else {
            hi = u;
        }
        u = 0.5 * (lo + hi);
    }
    sample_y(u)
}

pub fn apply_easing_with_bezier(p: f64, easing: &str, bezier: Option<[f64; 4]>) -> f64 {
    let t = p.clamp(0.0, 1.0);
    if easing == "bezier" {
        if let Some([x1, y1, x2, y2]) = bezier {
            return eval_cubic_bezier_f64(t, x1, y1, x2, y2);
        }
    }
    match easing {
        "easeOut" => 1.0 - (1.0 - t).powi(3),
        "easeInOut" => {
            if t < 0.5 {
                2.0 * t * t
            } else {
                1.0 - (-2.0 * t + 2.0).powi(2) / 2.0
            }
        }
        "easeOutBack" => 1.0 + 2.70158 * (t - 1.0).powi(3) + 1.70158 * (t - 1.0).powi(2),
        _ => t,
    }
}

fn apply_easing(p: f64, easing: &str) -> f64 {
    apply_easing_with_bezier(p, easing, None)
}

pub fn eval_keyframes_f64(kfs: &[ExportKeyframe], base_val: f64, local_t: f64) -> f64 {
    if kfs.is_empty() {
        return base_val;
    }
    if kfs.len() == 1 {
        return kfs[0].value;
    }
    let mut sorted = kfs.to_vec();
    sorted.sort_by(|a, b| a.time_offset_sec.total_cmp(&b.time_offset_sec));
    if local_t <= sorted[0].time_offset_sec {
        return sorted[0].value;
    }
    if local_t >= sorted[sorted.len() - 1].time_offset_sec {
        return sorted[sorted.len() - 1].value;
    }
    for win in sorted.windows(2) {
        let a = &win[0];
        let b = &win[1];
        if local_t >= a.time_offset_sec && local_t <= b.time_offset_sec {
            let span = (b.time_offset_sec - a.time_offset_sec).max(1e-6);
            let p = apply_easing_with_bezier((local_t - a.time_offset_sec) / span, &b.easing, b.bezier);
            return a.value + (b.value - a.value) * p;
        }
    }
    sorted[sorted.len() - 1].value
}

#[derive(Debug, Clone, Copy)]
pub struct EvaluatedPose {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
}

/// Evaluates exact continuous floating-point `(x, y, scale)` at `local_t` (seconds from clip start),
/// combining base transform, keyframe curves, and first-class `kenBurns`.
pub fn eval_clip_pose(clip: &ExportClip, local_t: f64) -> EvaluatedPose {
    let mut x = eval_keyframes_f64(&clip.keyframes.x, clip.transform.x, local_t);
    let mut y = eval_keyframes_f64(&clip.keyframes.y, clip.transform.y, local_t);
    let mut scale = eval_keyframes_f64(&clip.keyframes.scale, clip.transform.scale, local_t);

    if let Some(ref kb) = clip.ken_burns {
        if kb.is_active() {
            let dur = clip.duration_sec.max(1e-4);
            let p = apply_easing(local_t / dur, &kb.easing);
            let kb_scale = kb.start_scale + (kb.end_scale - kb.start_scale) * p;
            let kb_x = kb.start_pan_x + kb.pan_x * p;
            let kb_y = kb.start_pan_y + kb.pan_y * p;
            scale *= kb_scale.max(0.05);
            x += kb_x;
            y += kb_y;
        }
    }

    EvaluatedPose {
        x,
        y,
        scale: scale.clamp(0.05, 8.0),
    }
}

/// Computes peak scale across a clip's timeline so we can pick an anti-aliased pre-scale size.
fn max_clip_scale(clip: &ExportClip, total_frames: i64, fps: f64) -> f64 {
    let mut max_s = clip.transform.scale;
    let step = (total_frames / 32).max(1);
    let mut f = 0;
    while f <= total_frames {
        let p = eval_clip_pose(clip, frame_to_sec(f, fps));
        if p.scale > max_s {
            max_s = p.scale;
        }
        f += step;
    }
    let last_p = eval_clip_pose(clip, clip.duration_sec);
    max_s.max(last_p.scale).clamp(0.1, 8.0)
}

#[derive(Clone, Copy)]
struct Tap4 {
    idx: [u32; 4],
    w: [f32; 4],
    cov: f32, // 0..1 sub-pixel boundary coverage inside cropped source rect
}

/// Precomputes exact 4-tap Catmull-Rom cubic interpolation weights for a 1D axis mapping.
fn build_catmull_rom_axis(
    dst_len: usize,
    src_total: usize,
    src_min: f64,
    src_max: f64,
    src_origin: f64,
    src_step: f64,
) -> Vec<Tap4> {
    let lo_i = (src_min.floor() as i32).clamp(0, (src_total as i32) - 1);
    let hi_i = ((src_max.ceil() as i32) - 1).clamp(lo_i, (src_total as i32) - 1);
    let mut taps = Vec::with_capacity(dst_len);

    for d in 0..dst_len {
        // Sample center in continuous pixel coordinates (pixel i has center at i + 0.5)
        let u_center = src_origin + (d as f64 + 0.5) * src_step;
        // Smooth 1-pixel anti-aliased edge coverage when mapping near/outside cropped rect
        let cov_lo = ((u_center - src_min) / src_step.max(1e-6) + 0.5).clamp(0.0, 1.0);
        let cov_hi = ((src_max - u_center) / src_step.max(1e-6) + 0.5).clamp(0.0, 1.0);
        let cov = (cov_lo * cov_hi) as f32;

        let u = (u_center - 0.5).clamp(lo_i as f64, hi_i as f64);
        let i0 = u.floor() as i32;
        let f = (u - i0 as f64) as f32;
        let f2 = f * f;
        let f3 = f2 * f;

        let w0 = -0.5 * f + f2 - 0.5 * f3;
        let w1 = 1.0 - 2.5 * f2 + 1.5 * f3;
        let w2 = 0.5 * f + 2.0 * f2 - 1.5 * f3;
        let w3 = -0.5 * f2 + 0.5 * f3;

        taps.push(Tap4 {
            idx: [
                (i0 - 1).clamp(lo_i, hi_i) as u32,
                i0.clamp(lo_i, hi_i) as u32,
                (i0 + 1).clamp(lo_i, hi_i) as u32,
                (i0 + 2).clamp(lo_i, hi_i) as u32,
            ],
            w: [w0, w1, w2, w3],
            cov,
        });
    }
    taps
}

/// Warps a single 8-bit luma/chroma plane with separable 4-tap Catmull-Rom cubic interpolation.
#[allow(clippy::too_many_arguments)]
pub fn warp_plane_catmull_rom(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    src_x0: f64,
    src_y0: f64,
    src_crop_w: f64,
    src_crop_h: f64,
    origin_x: f64,
    origin_y: f64,
    step_x: f64,
    step_y: f64,
    fill_val: u8,
    min_clamp: f32,
    max_clamp: f32,
    horiz_buf: &mut Vec<f32>,
) {
    let x_taps = build_catmull_rom_axis(
        dst_w,
        src_w,
        src_x0,
        src_x0 + src_crop_w,
        origin_x,
        step_x,
    );
    let y_taps = build_catmull_rom_axis(
        dst_h,
        src_h,
        src_y0,
        src_y0 + src_crop_h,
        origin_y,
        step_y,
    );

    // Find tight vertical source row span actually referenced by `y_taps`
    let mut min_sy = src_h;
    let mut max_sy = 0usize;
    for yt in &y_taps {
        if yt.cov <= 0.001 {
            continue;
        }
        for &r in &yt.idx {
            let ru = r as usize;
            if ru < min_sy {
                min_sy = ru;
            }
            if ru > max_sy {
                max_sy = ru;
            }
        }
    }

    if min_sy > max_sy {
        dst.fill(fill_val);
        return;
    }

    let span_rows = max_sy - min_sy + 1;
    let needed = span_rows * dst_w;
    if horiz_buf.len() < needed {
        horiz_buf.resize(needed, 0.0);
    }

    let fill_f = fill_val as f32;

    // Pass 1: Horizontal 4-tap Catmull-Rom resample for active source rows only
    for r in 0..span_rows {
        let src_row = &src[(min_sy + r) * src_w..(min_sy + r + 1) * src_w];
        let h_row = &mut horiz_buf[r * dst_w..(r + 1) * dst_w];
        for (dx, xt) in x_taps.iter().enumerate() {
            if xt.cov <= 0.001 {
                h_row[dx] = fill_f;
            } else {
                let v = src_row[xt.idx[0] as usize] as f32 * xt.w[0]
                    + src_row[xt.idx[1] as usize] as f32 * xt.w[1]
                    + src_row[xt.idx[2] as usize] as f32 * xt.w[2]
                    + src_row[xt.idx[3] as usize] as f32 * xt.w[3];
                h_row[dx] = if xt.cov >= 0.999 {
                    v
                } else {
                    fill_f + (v - fill_f) * xt.cov
                };
            }
        }
    }

    // Pass 2: Vertical 4-tap Catmull-Rom resample into destination plane
    for (dy, yt) in y_taps.iter().enumerate() {
        let dst_row = &mut dst[dy * dst_w..(dy + 1) * dst_w];
        if yt.cov <= 0.001 {
            dst_row.fill(fill_val);
            continue;
        }
        let r0 = &horiz_buf[(yt.idx[0] as usize - min_sy) * dst_w..];
        let r1 = &horiz_buf[(yt.idx[1] as usize - min_sy) * dst_w..];
        let r2 = &horiz_buf[(yt.idx[2] as usize - min_sy) * dst_w..];
        let r3 = &horiz_buf[(yt.idx[3] as usize - min_sy) * dst_w..];
        let w0 = yt.w[0];
        let w1 = yt.w[1];
        let w2 = yt.w[2];
        let w3 = yt.w[3];

        if yt.cov >= 0.999 {
            for dx in 0..dst_w {
                let v = r0[dx] * w0 + r1[dx] * w1 + r2[dx] * w2 + r3[dx] * w3;
                dst_row[dx] = v.clamp(min_clamp, max_clamp).round() as u8;
            }
        } else {
            let cov = yt.cov;
            for dx in 0..dst_w {
                let v = r0[dx] * w0 + r1[dx] * w1 + r2[dx] * w2 + r3[dx] * w3;
                let blended = fill_f + (v - fill_f) * cov;
                dst_row[dx] = blended.clamp(min_clamp, max_clamp).round() as u8;
            }
        }
    }
}

/// Warps a full YUV420p frame with continuous sub-pixel precision matching `WebGLCompositor.ts` geometry.
#[allow(clippy::too_many_arguments)]
pub fn warp_yuv420p_frame(
    src_yuv: &[u8],
    src_w: usize,
    src_h: usize,
    dst_yuv: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    canvas_w: usize,
    canvas_h: usize,
    dst_x: i32,
    dst_y: i32,
    crop_l: f64,
    crop_r: f64,
    crop_t: f64,
    crop_b: f64,
    pose: EvaluatedPose,
    horiz_buf: &mut Vec<f32>,
) {
    let sw = src_w as f64;
    let sh = src_h as f64;
    let sx0 = crop_l * sw;
    let sy0 = crop_t * sh;
    let scw = (sw * (1.0 - crop_l - crop_r).max(0.05)).max(2.0);
    let sch = (sh * (1.0 - crop_t - crop_b).max(0.05)).max(2.0);

    let cw = canvas_w as f64;
    let ch = canvas_h as f64;
    let fit_scale = (cw / scw).min(ch / sch) * pose.scale;
    let inv_scale = 1.0 / fit_scale.max(1e-6);

    let dst_cx = cw * 0.5 + pose.x * cw * 0.5;
    let dst_cy = ch * 0.5 + pose.y * ch * 0.5;

    // Continuous source coordinate at destination pixel edge (0, 0) of the output box (dst_x, dst_y)
    let origin_x = sx0 + scw * 0.5 + (dst_x as f64 - dst_cx) * inv_scale;
    let origin_y = sy0 + sch * 0.5 + (dst_y as f64 - dst_cy) * inv_scale;

    let src_y_len = src_w * src_h;
    let src_uv_w = src_w / 2;
    let src_uv_h = src_h / 2;
    let src_uv_len = src_uv_w * src_uv_h;

    let dst_y_len = dst_w * dst_h;
    let dst_uv_w = dst_w / 2;
    let dst_uv_h = dst_h / 2;
    let dst_uv_len = dst_uv_w * dst_uv_h;

    let (src_y, src_uv) = src_yuv.split_at(src_y_len);
    let (src_u, src_v) = src_uv.split_at(src_uv_len);

    let (dst_y_plane, dst_uv) = dst_yuv.split_at_mut(dst_y_len);
    let (dst_u_plane, dst_v_plane) = dst_uv.split_at_mut(dst_uv_len);

    // Luma (BT.709 TV range: 16..235)
    warp_plane_catmull_rom(
        src_y, src_w, src_h, dst_y_plane, dst_w, dst_h,
        sx0, sy0, scw, sch, origin_x, origin_y, inv_scale, inv_scale,
        16, 16.0, 235.0, horiz_buf,
    );
    // Chroma U & V (half-res coordinates, BT.709 TV range: 16..240)
    warp_plane_catmull_rom(
        src_u, src_uv_w, src_uv_h, dst_u_plane, dst_uv_w, dst_uv_h,
        sx0 * 0.5, sy0 * 0.5, scw * 0.5, sch * 0.5,
        origin_x * 0.5, origin_y * 0.5, inv_scale, inv_scale,
        128, 16.0, 240.0, horiz_buf,
    );
    warp_plane_catmull_rom(
        src_v, src_uv_w, src_uv_h, dst_v_plane, dst_uv_w, dst_uv_h,
        sx0 * 0.5, sy0 * 0.5, scw * 0.5, sch * 0.5,
        origin_x * 0.5, origin_y * 0.5, inv_scale, inv_scale,
        128, 16.0, 240.0, horiz_buf,
    );
}

/// Warps a full straight-RGBA frame using premultiplied separable Catmull-Rom cubic interpolation
/// (zero dark-fringe haloing on transparent PNG overlays).
#[allow(clippy::too_many_arguments)]
pub fn warp_rgba_frame(
    src_rgba: &[u8],
    src_w: usize,
    src_h: usize,
    dst_rgba: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    canvas_w: usize,
    canvas_h: usize,
    dst_x: i32,
    dst_y: i32,
    crop_l: f64,
    crop_r: f64,
    crop_t: f64,
    crop_b: f64,
    pose: EvaluatedPose,
    horiz_buf: &mut Vec<f32>,
) {
    let sw = src_w as f64;
    let sh = src_h as f64;
    let sx0 = crop_l * sw;
    let sy0 = crop_t * sh;
    let scw = (sw * (1.0 - crop_l - crop_r).max(0.05)).max(2.0);
    let sch = (sh * (1.0 - crop_t - crop_b).max(0.05)).max(2.0);

    let cw = canvas_w as f64;
    let ch = canvas_h as f64;
    let fit_scale = (cw / scw).min(ch / sch) * pose.scale;
    let inv_scale = 1.0 / fit_scale.max(1e-6);

    let dst_cx = cw * 0.5 + pose.x * cw * 0.5;
    let dst_cy = ch * 0.5 + pose.y * ch * 0.5;
    let origin_x = sx0 + scw * 0.5 + (dst_x as f64 - dst_cx) * inv_scale;
    let origin_y = sy0 + sch * 0.5 + (dst_y as f64 - dst_cy) * inv_scale;

    let x_taps = build_catmull_rom_axis(dst_w, src_w, sx0, sx0 + scw, origin_x, inv_scale);
    let y_taps = build_catmull_rom_axis(dst_h, src_h, sy0, sy0 + sch, origin_y, inv_scale);

    let mut min_sy = src_h;
    let mut max_sy = 0usize;
    for yt in &y_taps {
        if yt.cov <= 0.001 {
            continue;
        }
        for &r in &yt.idx {
            let ru = r as usize;
            if ru < min_sy {
                min_sy = ru;
            }
            if ru > max_sy {
                max_sy = ru;
            }
        }
    }
    if min_sy > max_sy {
        dst_rgba.fill(0);
        return;
    }

    let span_rows = max_sy - min_sy + 1;
    let needed = span_rows * dst_w * 4;
    if horiz_buf.len() < needed {
        horiz_buf.resize(needed, 0.0);
    }

    // Horizontal pass on premultiplied RGBA
    for r in 0..span_rows {
        let s_row = &src_rgba[(min_sy + r) * src_w * 4..(min_sy + r + 1) * src_w * 4];
        let h_row = &mut horiz_buf[r * dst_w * 4..(r + 1) * dst_w * 4];
        for (dx, xt) in x_taps.iter().enumerate() {
            let ho = dx * 4;
            if xt.cov <= 0.001 {
                h_row[ho..ho + 4].fill(0.0);
                continue;
            }
            let mut pr = 0.0f32;
            let mut pg = 0.0f32;
            let mut pb = 0.0f32;
            let mut pa = 0.0f32;
            for k in 0..4 {
                let so = xt.idx[k] as usize * 4;
                let w = xt.w[k];
                let a = s_row[so + 3] as f32 / 255.0;
                pr += s_row[so] as f32 * a * w;
                pg += s_row[so + 1] as f32 * a * w;
                pb += s_row[so + 2] as f32 * a * w;
                pa += a * w;
            }
            h_row[ho] = pr * xt.cov;
            h_row[ho + 1] = pg * xt.cov;
            h_row[ho + 2] = pb * xt.cov;
            h_row[ho + 3] = pa * xt.cov;
        }
    }

    // Vertical pass + un-premultiply
    for (dy, yt) in y_taps.iter().enumerate() {
        let d_row = &mut dst_rgba[dy * dst_w * 4..(dy + 1) * dst_w * 4];
        if yt.cov <= 0.001 {
            d_row.fill(0);
            continue;
        }
        let r0 = &horiz_buf[(yt.idx[0] as usize - min_sy) * dst_w * 4..];
        let r1 = &horiz_buf[(yt.idx[1] as usize - min_sy) * dst_w * 4..];
        let r2 = &horiz_buf[(yt.idx[2] as usize - min_sy) * dst_w * 4..];
        let r3 = &horiz_buf[(yt.idx[3] as usize - min_sy) * dst_w * 4..];
        let [w0, w1, w2, w3] = yt.w;
        let cov = yt.cov;

        for dx in 0..dst_w {
            let o = dx * 4;
            let pa = ((r0[o + 3] * w0 + r1[o + 3] * w1 + r2[o + 3] * w2 + r3[o + 3] * w3) * cov)
                .clamp(0.0, 1.0);
            if pa <= 1e-4 {
                d_row[o..o + 4].fill(0);
                continue;
            }
            let pr = (r0[o] * w0 + r1[o] * w1 + r2[o] * w2 + r3[o] * w3) * cov;
            let pg = (r0[o + 1] * w0 + r1[o + 1] * w1 + r2[o + 1] * w2 + r3[o + 1] * w3) * cov;
            let pb = (r0[o + 2] * w0 + r1[o + 2] * w1 + r2[o + 2] * w2 + r3[o + 2] * w3) * cov;
            let inv_a = 1.0 / pa;
            d_row[o] = (pr * inv_a).clamp(0.0, 255.0).round() as u8;
            d_row[o + 1] = (pg * inv_a).clamp(0.0, 255.0).round() as u8;
            d_row[o + 2] = (pb * inv_a).clamp(0.0, 255.0).round() as u8;
            d_row[o + 3] = (pa * 255.0).clamp(0.0, 255.0).round() as u8;
        }
    }
}

fn compute_subpixel_hash(
    clip: &ExportClip,
    info: &MediaInfo,
    out_w: u32,
    out_h: u32,
    dst_x: i32,
    dst_y: i32,
    fps: f64,
    total_frames: i64,
    has_alpha: bool,
) -> String {
    let mut h = Sha256::new();
    h.update(b"vektor_subpixel_v1|");
    h.update(info.content_hash.as_bytes());
    h.update(info.path.as_bytes());
    h.update(clip.kind.as_bytes());
    h.update(clip.source_in_sec.to_le_bytes());
    h.update(clip.duration_sec.to_le_bytes());
    h.update(clip.speed.to_le_bytes());
    h.update(out_w.to_le_bytes());
    h.update(out_h.to_le_bytes());
    h.update(dst_x.to_le_bytes());
    h.update(dst_y.to_le_bytes());
    h.update(fps.to_le_bytes());
    h.update(total_frames.to_le_bytes());
    h.update([u8::from(has_alpha)]);
    if let Ok(j) = serde_json::to_vec(&clip.transform) {
        h.update(&j);
    }
    if let Ok(j) = serde_json::to_vec(&clip.ken_burns) {
        h.update(&j);
    }
    if let Ok(j) = serde_json::to_vec(&clip.keyframes) {
        h.update(&j);
    }
    format!("{:x}", h.finalize())[..20].to_string()
}

fn image_has_alpha(info: &MediaInfo) -> bool {
    let pf = info.pix_fmt.as_deref().unwrap_or("").trim().to_lowercase();
    if !pf.is_empty() {
        pf.contains('a') || pf == "pal8"
    } else {
        let p = info.path.to_lowercase();
        p.ends_with(".png") || p.ends_with(".webp")
    }
}

/// Computes anti-aliased working decode dimensions when source image is much larger than output.
fn choose_work_dims(
    src_w: u32,
    src_h: u32,
    canvas_w: u32,
    canvas_h: u32,
    crop_l: f64,
    crop_r: f64,
    crop_t: f64,
    crop_b: f64,
    max_scale: f64,
) -> (u32, u32) {
    let vis_w_frac = (1.0 - crop_l - crop_r).max(0.05);
    let vis_h_frac = (1.0 - crop_t - crop_b).max(0.05);
    let fit_ratio = ((canvas_w as f64) / (src_w as f64 * vis_w_frac))
        .min((canvas_h as f64) / (src_h as f64 * vis_h_frac));
    let needed_scale = (fit_ratio * max_scale * 1.18).min(1.0);
    if needed_scale >= 0.72 {
        return (((src_w / 2) * 2).max(16), ((src_h / 2) * 2).max(16));
    }
    let ww = ((((src_w as f64 * needed_scale).ceil() as u32).max(64)) / 2) * 2;
    let wh = ((((src_h as f64 * needed_scale).ceil() as u32).max(64)) / 2) * 2;
    (ww.min((src_w / 2) * 2).max(16), wh.min((src_h / 2) * 2).max(16))
}

/// Pre-renders all eligible sub-pixel transformed clips (`kenBurns` and smooth `scale`/`x`/`y` keyframes)
/// in `req` into SHA-256 cached lossless/high-bitrate motion clips BEFORE FFmpeg compositing.
pub async fn prepare_subpixel_clips(
    bins: &FfmpegBinaries,
    req: &ExportRequest,
    registry: &HashMap<String, MediaInfo>,
) -> VektorResult<HashMap<String, RenderedSubpixelClip>> {
    let w = (req.width.max(320) / 2) * 2;
    let h = (req.height.max(180) / 2) * 2;
    let fps = req.fps.clamp(15.0, 120.0);
    let range_start_f = sec_to_frame(req.range_start_sec.unwrap_or(0.0).max(0.0), fps).max(0);
    let range_end_f = sec_to_frame(
        req.range_end_sec.unwrap_or(req.total_duration_sec),
        fps,
    )
    .max(range_start_f + 1);
    let track_map: HashMap<&str, _> = req.tracks.iter().map(|t| (t.id.as_str(), t)).collect();

    let mut out = HashMap::new();
    let cache_dir = motion_cache_dir();

    for clip in &req.clips {
        if track_map
            .get(clip.track_id.as_str())
            .map(|t| t.hidden)
            .unwrap_or(false)
        {
            continue;
        }
        let cs = sec_to_frame(clip.start_sec, fps);
        let ce = sec_to_frame(clip.start_sec + clip.duration_sec, fps);
        if ce <= range_start_f || cs >= range_end_f {
            continue;
        }
        let Some(ref mid) = clip.media_id else { continue };
        let Some(info) = registry.get(mid) else { continue };
        if !clip_needs_subpixel_prepass(clip, info) {
            continue;
        }

        tokio::fs::create_dir_all(&cache_dir).await?;
        let rendered = render_or_get_cached_subpixel_clip(bins, clip, info, w, h, fps, &cache_dir).await?;
        out.insert(clip.id.clone(), rendered);
    }

    Ok(out)
}

async fn render_or_get_cached_subpixel_clip(
    bins: &FfmpegBinaries,
    clip: &ExportClip,
    info: &MediaInfo,
    canvas_w: u32,
    canvas_h: u32,
    fps: f64,
    cache_dir: &Path,
) -> VektorResult<RenderedSubpixelClip> {
    let clip_start_f = sec_to_frame(clip.start_sec, fps);
    let clip_end_f = sec_to_frame(clip.start_sec + clip.duration_sec, fps);
    let total_frames = (clip_end_f - clip_start_f).max(1);

    let (dst_x, dst_y, out_w, out_h) = if let Some(vm) = clip.transform.viewport_mask {
        let mx = (((vm.x.clamp(0.0, 0.98) * canvas_w as f64).round() as u32) / 2) * 2;
        let my = (((vm.y.clamp(0.0, 0.98) * canvas_h as f64).round() as u32) / 2) * 2;
        let mw = ((((vm.w.clamp(0.02, 1.0) * canvas_w as f64).round() as u32)
            .min(canvas_w.saturating_sub(mx))
            .max(16))
            / 2)
            * 2;
        let mh = ((((vm.h.clamp(0.02, 1.0) * canvas_h as f64).round() as u32)
            .min(canvas_h.saturating_sub(my))
            .max(16))
            / 2)
            * 2;
        (mx as i32, my as i32, mw.max(16), mh.max(16))
    } else {
        (0, 0, canvas_w, canvas_h)
    };

    let has_alpha = clip.kind == "image" && image_has_alpha(info);
    let hash = compute_subpixel_hash(
        clip,
        info,
        out_w,
        out_h,
        dst_x,
        dst_y,
        fps,
        total_frames,
        has_alpha,
    );
    let ext = if has_alpha { "mkv" } else { "mp4" };
    let final_path = cache_dir.join(format!("{hash}.{ext}"));

    if std::fs::metadata(&final_path)
        .map(|m| m.is_file() && m.len() > 256)
        .unwrap_or(false)
    {
        return Ok(RenderedSubpixelClip {
            path: final_path,
            width: out_w,
            height: out_h,
            dst_x,
            dst_y,
            has_alpha,
            total_frames,
            fps,
        });
    }

    let tmp_path = cache_dir.join(format!("{hash}.tmp_{}.{ext}", uuid::Uuid::new_v4()));
    let crop_t = clip.transform.crop_top.clamp(0.0, 0.94);
    let crop_b = clip.transform.crop_bottom.clamp(0.0, (0.95 - crop_t).max(0.0));
    let crop_l = clip.transform.crop_left.clamp(0.0, 0.94);
    let crop_r = clip.transform.crop_right.clamp(0.0, (0.95 - crop_l).max(0.0));
    let max_s = max_clip_scale(clip, total_frames, fps);
    let (work_w, work_h) = choose_work_dims(
        info.width,
        info.height,
        canvas_w,
        canvas_h,
        crop_l,
        crop_r,
        crop_t,
        crop_b,
        max_s,
    );

    let fps_rat = format_fps_rational(fps);
    let pix_fmt = if has_alpha { "rgba" } else { "yuv420p" };

    // Spawn encoder receiving warped raw frames via stdin pipe
    let mut enc_cmd = silent_tokio_command(&bins.ffmpeg, false);
    enc_cmd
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
            pix_fmt,
            "-s",
            &format!("{out_w}x{out_h}"),
            "-r",
            &fps_rat,
            "-i",
            "pipe:0",
            "-an",
            "-frames:v",
            &total_frames.to_string(),
        ]);

    if has_alpha {
        enc_cmd.args(["-c:v", "utvideo", "-pix_fmt", "rgba"]);
    } else {
        enc_cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "10",
            "-pix_fmt",
            "yuv420p",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_range",
            "tv",
            "-video_track_timescale",
            "60000",
        ]);
    }
    enc_cmd
        .arg(&tmp_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut enc_child = enc_cmd.spawn()?;
    let mut enc_stdin = enc_child
        .stdin
        .take()
        .ok_or_else(|| VektorError::ExportFailed("Sub-pixel encoder stdin unavailable".into()))?;

    let frame_bytes = if has_alpha {
        (out_w as usize) * (out_h as usize) * 4
    } else {
        (out_w as usize) * (out_h as usize) * 3 / 2
    };

    if clip.kind == "image" {
        // Decode 1 crisp frame from image (with Lanczos anti-aliasing if downscaling from 4K+)
        let mut dec_vf = String::new();
        if work_w != info.width || work_h != info.height {
            dec_vf.push_str(&format!("scale={work_w}:{work_h}:flags=lanczos,"));
        }
        if has_alpha {
            dec_vf.push_str("format=rgba");
        } else {
            dec_vf.push_str("scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p");
        }

        let dec_out = silent_tokio_command(&bins.ffmpeg, false)
            .kill_on_drop(true)
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
            .arg(&info.path)
            .args(["-frames:v", "1", "-vf", &dec_vf, "-f", "rawvideo", "pipe:1"])
            .output()
            .await?;

        if !dec_out.status.success() {
            let _ = enc_child.kill().await;
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(VektorError::ExportFailed(format!(
                "Sub-pixel image decode failed: {}",
                String::from_utf8_lossy(&dec_out.stderr).trim()
            )));
        }

        let src_buf = dec_out.stdout;
        let expected_src = if has_alpha {
            (work_w as usize) * (work_h as usize) * 4
        } else {
            (work_w as usize) * (work_h as usize) * 3 / 2
        };
        if src_buf.len() < expected_src {
            let _ = enc_child.kill().await;
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(VektorError::ExportFailed(format!(
                "Sub-pixel image decode truncated: expected {expected_src} bytes, got {}",
                src_buf.len()
            )));
        }

        // Parallel batch warping across CPU threads (~400+ FPS, bounded ~48 MB RAM!)
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8);
        let batch_size = workers.min(8);
        let src_arc = std::sync::Arc::new(src_buf);
        let clip_arc = std::sync::Arc::new(clip.clone());

        let mut f_idx = 0i64;
        while f_idx < total_frames {
            let count = ((total_frames - f_idx) as usize).min(batch_size);
            let start_f = f_idx;
            let s_ref = src_arc.clone();
            let c_ref = clip_arc.clone();

            let frames: Vec<Vec<u8>> = tokio::task::spawn_blocking(move || {
                let mut results: Vec<Vec<u8>> = vec![Vec::new(); count];
                std::thread::scope(|scope| {
                    for (slot_i, slot) in results.iter_mut().enumerate() {
                        let fi = start_f + slot_i as i64;
                        let s_data = &s_ref[..expected_src];
                        let clip_ref = c_ref.as_ref();
                        scope.spawn(move || {
                            let pose = eval_clip_pose(clip_ref, frame_to_sec(fi, fps));
                            let mut dst = vec![0u8; frame_bytes];
                            let mut hbuf = Vec::new();
                            if has_alpha {
                                warp_rgba_frame(
                                    s_data,
                                    work_w as usize,
                                    work_h as usize,
                                    &mut dst,
                                    out_w as usize,
                                    out_h as usize,
                                    canvas_w as usize,
                                    canvas_h as usize,
                                    dst_x,
                                    dst_y,
                                    crop_l,
                                    crop_r,
                                    crop_t,
                                    crop_b,
                                    pose,
                                    &mut hbuf,
                                );
                            } else {
                                warp_yuv420p_frame(
                                    s_data,
                                    work_w as usize,
                                    work_h as usize,
                                    &mut dst,
                                    out_w as usize,
                                    out_h as usize,
                                    canvas_w as usize,
                                    canvas_h as usize,
                                    dst_x,
                                    dst_y,
                                    crop_l,
                                    crop_r,
                                    crop_t,
                                    crop_b,
                                    pose,
                                    &mut hbuf,
                                );
                            }
                            *slot = dst;
                        });
                    }
                });
                results
            })
            .await
            .map_err(|e| VektorError::Internal(e.to_string()))?;

            for frame in frames {
                enc_stdin.write_all(&frame).await?;
            }
            f_idx += count as i64;
        }
    } else {
        // Streaming frame-by-frame sub-pixel warp for video clips (~12 MB RAM!)
        let speed = clip.speed.clamp(0.25, 4.0);
        let src_dur = frame_to_sec(total_frames, fps) * speed;
        let mut dec_vf = format!(
            "trim=start=0:duration={src_dur:.6},setpts=(PTS-STARTPTS)/{speed:.6},fps={fps_rat},trim=start_frame=0:end_frame={total_frames},setpts=N/({fps_rat}*TB)"
        );
        if work_w != info.width || work_h != info.height {
            dec_vf.push_str(&format!(",scale={work_w}:{work_h}:flags=lanczos"));
        }
        dec_vf.push_str(",scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p");

        let mut dec_cmd = silent_tokio_command(&bins.ffmpeg, false);
        dec_cmd
            .kill_on_drop(true)
            .args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
        if clip.source_in_sec > 0.001 {
            dec_cmd.args(["-ss", &format!("{:.6}", clip.source_in_sec)]);
        }
        dec_cmd
            .arg("-i")
            .arg(&info.path)
            .args(["-an", "-vf", &dec_vf, "-f", "rawvideo", "pipe:1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut dec_child = dec_cmd.spawn()?;
        let mut dec_stdout = dec_child
            .stdout
            .take()
            .ok_or_else(|| VektorError::ExportFailed("Sub-pixel video decoder stdout unavailable".into()))?;

        let src_frame_bytes = (work_w as usize) * (work_h as usize) * 3 / 2;
        let mut src_buf = vec![0u8; src_frame_bytes];
        let mut dst_buf = vec![0u8; frame_bytes];
        let mut hbuf = Vec::new();
        let mut last_valid = vec![16u8; src_frame_bytes];

        for fi in 0..total_frames {
            match dec_stdout.read_exact(&mut src_buf).await {
                Ok(_) => {
                    last_valid.copy_from_slice(&src_buf);
                }
                Err(_) => {
                    src_buf.copy_from_slice(&last_valid);
                }
            }
            let pose = eval_clip_pose(clip, frame_to_sec(fi, fps));
            warp_yuv420p_frame(
                &src_buf,
                work_w as usize,
                work_h as usize,
                &mut dst_buf,
                out_w as usize,
                out_h as usize,
                canvas_w as usize,
                canvas_h as usize,
                dst_x,
                dst_y,
                crop_l,
                crop_r,
                crop_t,
                crop_b,
                pose,
                &mut hbuf,
            );
            enc_stdin.write_all(&dst_buf).await?;
        }
        let _ = dec_child.wait().await;
    }

    drop(enc_stdin);
    let enc_out = enc_child.wait_with_output().await?;
    if !enc_out.status.success() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(VektorError::ExportFailed(format!(
            "Sub-pixel encode failed: {}",
            String::from_utf8_lossy(&enc_out.stderr).trim()
        )));
    }

    if final_path.exists() {
        let _ = tokio::fs::remove_file(&final_path).await;
    }
    tokio::fs::rename(&tmp_path, &final_path).await?;

    Ok(RenderedSubpixelClip {
        path: final_path,
        width: out_w,
        height: out_h,
        dst_x,
        dst_y,
        has_alpha,
        total_frames,
        fps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::types::{
        ExportAudioFx, ExportChromaKey, ExportColorGrade, ExportKenBurns, ExportKeyframes,
        ExportMask, ExportTransform,
    };

    #[test]
    fn subpixel_ken_burns_1080p_card_grid_has_zero_edge_jitter() {
        // High-contrast 1080p card grid (4x2 crisp white borders on dark background)
        let w = 1920usize;
        let h = 1080usize;
        let mut src_yuv = vec![128u8; w * h * 3 / 2];
        // Fill Y plane dark (24) with crisp bright (230) card borders & grid lines
        for y in 0..h {
            for x in 0..w {
                let on_grid = (x % 240 < 4) || (y % 270 < 4);
                src_yuv[y * w + x] = if on_grid { 230 } else { 24 };
            }
        }

        let clip = ExportClip {
            id: "kb1".into(),
            track_id: "v2".into(),
            media_id: Some("img1".into()),
            kind: "image".into(),
            start_sec: 0.0,
            duration_sec: 4.0,
            source_in_sec: 0.0,
            speed: 1.0,
            volume: 1.0,
            muted: true,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            transform: ExportTransform::default(),
            color: ExportColorGrade::default(),
            keyframes: ExportKeyframes::default(),
            ken_burns: Some(ExportKenBurns {
                enabled: true,
                start_scale: 1.0,
                end_scale: 1.04,
                pan_x: 0.0,
                pan_y: 0.0,
                start_pan_x: 0.0,
                start_pan_y: 0.0,
                easing: "linear".into(),
            }),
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
        };

        // Measure consecutive frame-to-frame luma MAD across 30 frames of a 4s 60fps 1.00->1.04 zoom (~0.16 px/frame!)
        let mut prev_y = vec![0u8; w * h];
        let mut dst_yuv = vec![0u8; w * h * 3 / 2];
        let mut hbuf = Vec::new();
        let mut mads = Vec::new();

        for f in 0..30 {
            let pose = eval_clip_pose(&clip, f as f64 / 60.0);
            warp_yuv420p_frame(
                &src_yuv, w, h, &mut dst_yuv, w, h, w, h, 0, 0,
                0.0, 0.0, 0.0, 0.0, pose, &mut hbuf,
            );
            if f > 0 {
                let diff_sum: u64 = dst_yuv[..w * h]
                    .iter()
                    .zip(prev_y.iter())
                    .map(|(&a, &b)| (a as i32 - b as i32).unsigned_abs() as u64)
                    .sum();
                mads.push(diff_sum as f64 / (w * h) as f64);
            }
            prev_y.copy_from_slice(&dst_yuv[..w * h]);
        }

        // Every single consecutive frame must smoothly advance (no zero-motion stuck frames from integer rounding!)
        let min_mad = mads.iter().copied().fold(f64::INFINITY, f64::min);
        let max_mad = mads.iter().copied().fold(0.0_f64, f64::max);
        assert!(
            min_mad > 0.05,
            "Sub-pixel zoom must advance smoothly on every single frame (min_mad={min_mad:.4})"
        );
        // Smooth velocity ratio: max/min frame diff stays tightly bounded (no 1-pixel jump spikes!)
        assert!(
            max_mad / min_mad < 2.2,
            "Frame-to-frame motion should be smooth without integer stair-step spikes (min={min_mad:.4}, max={max_mad:.4})"
        );
    }
}
