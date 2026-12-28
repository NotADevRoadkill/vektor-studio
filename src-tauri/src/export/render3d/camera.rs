use crate::export::subpixel::apply_easing_with_bezier;
use crate::export::types::{ExportClip, ExportSpeedRampPoint};
use glam::{Mat4, Vec4};

pub const DEFAULT_FOV_DEG: f32 = 45.0;
pub const CAMERA_NEAR: f32 = 0.05;
pub const CAMERA_FAR: f32 = 100.0;

#[derive(Debug, Clone, Copy)]
pub struct Layer25DParams {
    pub tx: f32,
    pub ty: f32,
    pub tz: f32,
    pub scale: f32,
    pub rot_x_deg: f32,
    pub rot_y_deg: f32,
    pub rot_z_deg: f32,
    pub fov_deg: f32,
    pub canvas_aspect: f32,
    pub media_aspect: f32,
}

/// Exact Rust counterpart to `src/lib/math3d.ts::build25DLayerMvp`.
/// Uses wgpu right-handed perspective depth [0..1] whose projected (x/w, y/w)
/// matches WebGL2 NDC bit-for-bit.
pub fn build_25d_layer_mvp(p: Layer25DParams) -> Mat4 {
    let canvas_aspect = p.canvas_aspect.max(0.05);
    let media_aspect = p.media_aspect.max(0.05);
    let fov_deg = p.fov_deg.clamp(15.0, 120.0);
    let fov_rad = fov_deg.to_radians();
    let cam_dist = 1.0 / (fov_rad * 0.5).tan();

    let (fit_x, fit_y) = if media_aspect > canvas_aspect {
        (1.0, canvas_aspect / media_aspect)
    } else {
        (media_aspect / canvas_aspect, 1.0)
    };
    let sx = fit_x * canvas_aspect * p.scale;
    let sy = fit_y * p.scale;

    let rx = p.rot_x_deg.to_radians();
    let ry = p.rot_y_deg.to_radians();
    let rz = p.rot_z_deg.to_radians();

    let (sxr, cx) = rx.sin_cos();
    let (syr, cy) = ry.sin_cos();
    let (szr, cz) = rz.sin_cos();

    // YXZ Euler rotation R = Ry * Rx * Rz (matches src/lib/math3d.ts)
    let r00 = cy * cz + syr * sxr * szr;
    let r01 = -cy * szr + syr * sxr * cz;
    let r02 = syr * cx;

    let r10 = cx * szr;
    let r11 = cx * cz;
    let r12 = -sxr;

    let r20 = -syr * cz + cy * sxr * szr;
    let r21 = syr * szr + cy * sxr * cz;
    let r22 = cy * cx;

    let wx = p.tx * canvas_aspect;
    let wy = -p.ty;
    let wz = p.tz * cam_dist * 0.5;

    let mv = Mat4::from_cols(
        Vec4::new(r00 * sx, r10 * sx, r20 * sx, 0.0),
        Vec4::new(r01 * sy, r11 * sy, r21 * sy, 0.0),
        Vec4::new(r02, r12, r22, 0.0),
        Vec4::new(wx, wy, wz - cam_dist, 1.0),
    );

    let proj = Mat4::perspective_rh(fov_rad, canvas_aspect, CAMERA_NEAR, CAMERA_FAR);
    proj * mv
}

/// Evaluates instantaneous speed for a clip with an optional piecewise speed ramp.
pub fn eval_speed_ramp_speed(clip: &ExportClip, local_t: f64) -> f64 {
    if clip.speed_ramp.is_empty() {
        return clip.speed.max(0.05);
    }
    let mut pts: Vec<&ExportSpeedRampPoint> = clip.speed_ramp.iter().collect();
    pts.sort_by(|a, b| a.time_offset_sec.total_cmp(&b.time_offset_sec));
    if pts.len() == 1 || local_t <= pts[0].time_offset_sec {
        return pts[0].speed.max(0.05);
    }
    if local_t >= pts[pts.len() - 1].time_offset_sec {
        return pts[pts.len() - 1].speed.max(0.05);
    }
    for win in pts.windows(2) {
        let a = win[0];
        let b = win[1];
        if local_t >= a.time_offset_sec && local_t <= b.time_offset_sec {
            let span = (b.time_offset_sec - a.time_offset_sec).max(1e-5);
            let p = apply_easing_with_bezier((local_t - a.time_offset_sec) / span, &b.easing, None);
            return (a.speed + (b.speed - a.speed) * p).max(0.05);
        }
    }
    clip.speed.max(0.05)
}

/// Integrates speed ramp curve from [0, local_t] to compute exact source media timestamp.
pub fn eval_speed_ramp_source_time(clip: &ExportClip, local_t: f64) -> f64 {
    let t = local_t.max(0.0);
    if clip.speed_ramp.len() < 2 {
        return clip.source_in_sec + t * clip.speed.max(0.05);
    }
    let steps = ((t * 24.0).ceil() as usize).clamp(8, 240);
    let dt = t / steps as f64;
    let mut integral = 0.0;
    for i in 0..steps {
        let mid_t = (i as f64 + 0.5) * dt;
        integral += eval_speed_ramp_speed(clip, mid_t) * dt;
    }
    clip.source_in_sec + integral
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_pt(mvp: Mat4, x: f32, y: f32, z: f32) -> (f32, f32) {
        let v = mvp * Vec4::new(x, y, z, 1.0);
        (v.x / v.w, v.y / v.w)
    }

    #[test]
    fn matches_2d_shader_at_zero_depth_and_tilt() {
        let canvas_aspect = 16.0_f32 / 9.0;
        let media_aspect = 4.0_f32 / 3.0;
        let tx = 0.25_f32;
        let ty = -0.15_f32;
        let scale = 0.85_f32;
        let rot_deg = 32.0_f32;
        let rot_rad = rot_deg.to_radians();

        let mvp = build_25d_layer_mvp(Layer25DParams {
            tx,
            ty,
            tz: 0.0,
            scale,
            rot_x_deg: 0.0,
            rot_y_deg: 0.0,
            rot_z_deg: rot_deg,
            fov_deg: 45.0,
            canvas_aspect,
            media_aspect,
        });

        let fit_x = media_aspect / canvas_aspect;
        let fit_y = 1.0_f32;
        for (ax, ay) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
            let px = ax * fit_x * scale * canvas_aspect;
            let py = ay * fit_y * scale;
            let (s, c) = rot_rad.sin_cos();
            let ref_x = (px * c - py * s) / canvas_aspect + tx;
            let ref_y = (px * s + py * c) - ty;
            let (nx, ny) = project_pt(mvp, ax, ay, 0.0);
            assert!((nx - ref_x).abs() < 1e-4, "x mismatch: {nx} vs {ref_x}");
            assert!((ny - ref_y).abs() < 1e-4, "y mismatch: {ny} vs {ref_y}");
        }
    }

    #[test]
    fn perspective_foreshortening_matches_ts_test_vectors() {
        let mvp_far = build_25d_layer_mvp(Layer25DParams {
            tx: 0.0,
            ty: 0.0,
            tz: -1.0,
            scale: 1.0,
            rot_x_deg: 0.0,
            rot_y_deg: 0.0,
            rot_z_deg: 0.0,
            fov_deg: 45.0,
            canvas_aspect: 16.0 / 9.0,
            media_aspect: 16.0 / 9.0,
        });
        let (fx, fy) = project_pt(mvp_far, 1.0, 1.0, 0.0);
        assert!((fx - 2.0 / 3.0).abs() < 1e-4);
        assert!((fy - 2.0 / 3.0).abs() < 1e-4);
    }
}
