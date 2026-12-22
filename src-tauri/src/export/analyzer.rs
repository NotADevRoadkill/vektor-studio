use crate::export::pipeline::is_audio_only_media;
use crate::export::types::{ExportClip, ExportColorGrade, ExportRequest, ExportTransform};
use crate::ffmpeg::MediaInfo;
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LosslessEligibility {
    pub eligible: bool,
    pub smart_render_eligible: bool,
    pub clean_percent: f32,
    pub estimated_speedup: f32,
    pub reasons: Vec<String>,
    pub clip_count: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SmartSegment {
    pub start_sec: f64,
    pub end_sec: f64,
    pub is_clean: bool,
    pub clean_clip_id: Option<String>,
    pub clean_source_in_sec: f64,
}

pub fn is_default_transform(t: &ExportTransform) -> bool {
    t.x.abs() < 1e-4
        && t.y.abs() < 1e-4
        && (t.scale - 1.0).abs() < 1e-4
        && t.rotation.abs() < 1e-4
        && (t.opacity - 1.0).abs() < 1e-4
        && (t.blend_mode.is_empty() || t.blend_mode == "normal")
        && t.shake.abs() < 1e-4
        && t.viewport_mask.is_none()
        && t.crop_top.abs() < 1e-4
        && t.crop_bottom.abs() < 1e-4
        && t.crop_left.abs() < 1e-4
        && t.crop_right.abs() < 1e-4
}

pub fn is_default_color(c: &ExportColorGrade) -> bool {
    c.exposure.abs() < 1e-4
        && c.contrast.abs() < 1e-4
        && c.saturation.abs() < 1e-4
        && c.vibrance.abs() < 1e-4
        && c.temperature.abs() < 1e-4
        && c.tint.abs() < 1e-4
        && c.highlights.abs() < 1e-4
        && c.shadows.abs() < 1e-4
        && c.vignette.abs() < 1e-4
        && c.lift.iter().all(|v| v.abs() < 1e-4)
        && c.gamma.iter().all(|v| v.abs() < 1e-4)
        && c.gain.iter().all(|v| v.abs() < 1e-4)
        && (c.lut_id.is_empty() || c.lut_id == "none")
        && c.custom_lut_path.is_none()
}

pub fn is_clip_untouched(clip: &ExportClip) -> bool {
    is_default_transform(&clip.transform)
        && is_default_color(&clip.color)
        && !clip.keyframes.has_any_animation()
        && !clip.chroma_key.enabled
        && (clip.mask.shape.is_empty() || clip.mask.shape == "none")
        && !clip.audio_fx.is_active()
        && (clip.speed - 1.0).abs() < 1e-3
        && clip.transition_in.is_none()
        && clip.transition_out.is_none()
        && clip.fade_in_sec <= 0.01
        && clip.fade_out_sec <= 0.01
        && (clip.volume - 1.0).abs() <= 0.02
        && !clip.muted
}

/// Partitions the export range into contiguous Clean (bit-exact stream-copy) vs Dirty (GPU render) intervals.
/// This enables Premiere/LosslessCut-style Smart Rendering (up to 20x faster with 0% quality loss on clean spans).
pub fn plan_smart_segments(
    req: &ExportRequest,
    registry: &HashMap<String, MediaInfo>,
) -> Vec<SmartSegment> {
    let range_start = req.range_start_sec.unwrap_or(0.0).max(0.0);
    let range_end = req
        .range_end_sec
        .unwrap_or(req.total_duration_sec)
        .max(range_start);
    if range_end - range_start < 0.05 {
        return Vec::new();
    }

    let track_map: HashMap<&str, _> = req.tracks.iter().map(|t| (t.id.as_str(), t)).collect();
    let target_w = (req.width.max(320) / 2) * 2;
    let target_h = (req.height.max(180) / 2) * 2;
    let want_hevc = req.codec == "hevc_amf";

    // Collect all event boundary timestamps inside [range_start, range_end]
    let mut pts = vec![range_start, range_end];
    for c in &req.clips {
        if track_map.get(c.track_id.as_str()).map(|t| t.hidden).unwrap_or(false) {
            continue;
        }
        let s = c.start_sec.clamp(range_start, range_end);
        let e = (c.start_sec + c.duration_sec).clamp(range_start, range_end);
        if e > s + 0.005 {
            pts.push(s);
            pts.push(e);
        }
    }
    for cap in &req.captions {
        let s = cap.start_sec.clamp(range_start, range_end);
        let e = cap.end_sec.clamp(range_start, range_end);
        if e > s + 0.005 {
            pts.push(s);
            pts.push(e);
        }
    }

    pts.sort_by(|a, b| a.total_cmp(b));
    let mut uniq: Vec<f64> = Vec::with_capacity(pts.len());
    for p in pts {
        if uniq.last().map(|&last| (p - last).abs() > 0.01).unwrap_or(true) {
            uniq.push(p);
        }
    }

    let mut raw_segments = Vec::new();
    for win in uniq.windows(2) {
        let a = win[0];
        let b = win[1];
        if b - a < 0.02 {
            continue;
        }
        let mid = (a + b) * 0.5;

        let active_clips: Vec<&ExportClip> = req
            .clips
            .iter()
            .filter(|c| !track_map.get(c.track_id.as_str()).map(|t| t.hidden).unwrap_or(false))
            .filter(|c| mid >= c.start_sec && mid <= c.start_sec + c.duration_sec)
            .collect();

        let has_caption = req.captions.iter().any(|cap| mid >= cap.start_sec && mid <= cap.end_sec);

        let mut is_clean = false;
        let mut clean_clip_id = None;
        let mut clean_source_in_sec = 0.0;

        // Clean interval: exactly 1 untouched video clip, no captions/overlays/audio tracks,
        // matching target resolution, fps, and target codec family, and >= 1.5s long (worth stream-copying).
        if !req.draw_safe_zones && !has_caption && active_clips.len() == 1 && (b - a) >= 1.5 {
            let clip = active_clips[0];
            let track = track_map.get(clip.track_id.as_str());
            let track_clean = track
                .map(|t| !t.muted && !t.auto_silence_drop && (t.volume - 1.0).abs() <= 0.02 && t.pan.abs() <= 0.02)
                .unwrap_or(true);
            if clip.kind == "video" && is_clip_untouched(clip) && track_clean {
                if let Some(info) = clip.media_id.as_ref().and_then(|id| registry.get(id)) {
                    let codec_matches = match info.video_codec.as_deref() {
                        Some("h264") => !want_hevc,
                        Some("hevc") => want_hevc,
                        _ => false,
                    };
                    let dims_match = info.width == target_w && info.height == target_h;
                    let fps_match = (info.fps - req.fps).abs() < 0.25;
                    if codec_matches && dims_match && fps_match {
                        is_clean = true;
                        clean_clip_id = Some(clip.id.clone());
                        clean_source_in_sec = clip.source_in_sec + (a - clip.start_sec);
                    }
                }
            }
        }

        raw_segments.push(SmartSegment {
            start_sec: a,
            end_sec: b,
            is_clean,
            clean_clip_id,
            clean_source_in_sec,
        });
    }

    // Merge adjacent dirty segments so we only spawn one FFmpeg encode per contiguous dirty span
    let mut merged: Vec<SmartSegment> = Vec::new();
    for seg in raw_segments {
        if let Some(last) = merged.last_mut() {
            if !last.is_clean && !seg.is_clean {
                last.end_sec = seg.end_sec;
                continue;
            }
        }
        merged.push(seg);
    }

    merged
}

/// LosslessCut + Smart Render hybrid eligibility checker.
pub fn analyze_lossless_eligibility(
    req: &ExportRequest,
    registry: &HashMap<String, MediaInfo>,
) -> LosslessEligibility {
    let mut reasons = Vec::new();

    if !req.captions.is_empty() {
        reasons.push("Active SRT captions require re-encoding to burn in".into());
    }
    if req.draw_safe_zones {
        reasons.push("Safe-zone QA overlay burn-in requires rendering".into());
    }

    let track_map: HashMap<&str, _> = req.tracks.iter().map(|t| (t.id.as_str(), t)).collect();

    let mut video_clips = Vec::new();
    let mut has_extra_audio = false;
    let mut has_text = false;
    let mut has_image = false;

    for clip in &req.clips {
        let track = track_map.get(clip.track_id.as_str());
        if track.map(|t| t.hidden).unwrap_or(false) {
            continue;
        }
        match clip.kind.as_str() {
            "video" => {
                let audio_art = clip
                    .media_id
                    .as_ref()
                    .and_then(|id| registry.get(id))
                    .map(is_audio_only_media)
                    .unwrap_or(false);
                if audio_art {
                    if !track.map(|t| t.muted).unwrap_or(false) && !clip.muted {
                        has_extra_audio = true;
                    }
                } else {
                    video_clips.push(clip);
                }
            }
            "audio" => {
                if !track.map(|t| t.muted).unwrap_or(false) && !clip.muted {
                    has_extra_audio = true;
                }
            }
            "text" => has_text = true,
            "image" | "graphic" => has_image = true,
            "adjustment" => has_text = true,
            _ => {}
        }
    }

    if video_clips.is_empty() {
        reasons.push("No video clips on timeline".into());
        return LosslessEligibility {
            eligible: false,
            smart_render_eligible: false,
            clean_percent: 0.0,
            estimated_speedup: 1.0,
            reasons,
            clip_count: 0,
        };
    }

    if has_text {
        reasons.push("Text overlays require rendering on title intervals".into());
    }
    if has_image {
        reasons.push("Still image clips require rendering".into());
    }
    if has_extra_audio {
        reasons.push("Separate audio track mixing requires rendering".into());
    }

    video_clips.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
    for pair in video_clips.windows(2) {
        if pair[0].start_sec + pair[0].duration_sec > pair[1].start_sec + 0.02 {
            reasons.push("Overlapping multi-track video clips require compositing".into());
            break;
        }
    }

    let mut ref_sig: Option<(String, u32, u32)> = None;
    for clip in &video_clips {
        if !is_default_transform(&clip.transform) {
            reasons.push("Transform, crop, or opacity adjustments applied".into());
            break;
        }
        if !is_default_color(&clip.color) {
            reasons.push("Color grading or LUT applied".into());
            break;
        }
        if clip.keyframes.has_any_animation() {
            reasons.push("Keyframe animation requires rendering".into());
            break;
        }
        if clip.chroma_key.enabled || (clip.mask.shape != "none" && !clip.mask.shape.is_empty()) {
            reasons.push("Chroma key or mask requires rendering".into());
            break;
        }
        if clip.audio_fx.is_active() {
            reasons.push("Audio EQ/denoise filters require rendering".into());
            break;
        }
        if (clip.speed - 1.0).abs() > 1e-3 {
            reasons.push("Speed ramp/retiming requires rendering".into());
            break;
        }
        if clip.transition_in.is_some() || clip.transition_out.is_some() {
            reasons.push("Video transitions require rendering".into());
            break;
        }
        if clip.fade_in_sec > 0.01 || clip.fade_out_sec > 0.01 || (clip.volume - 1.0).abs() > 0.02 {
            reasons.push("Audio fades or gain adjustments require rendering".into());
            break;
        }

        if let Some(ref mid) = clip.media_id {
            if let Some(info) = registry.get(mid) {
                let sig = (
                    info.video_codec.clone().unwrap_or_default(),
                    info.width,
                    info.height,
                );
                if let Some(ref expected) = ref_sig {
                    if expected != &sig {
                        reasons.push("Clips have mixed codecs or resolutions".into());
                        break;
                    }
                } else {
                    ref_sig = Some(sig);
                }
            }
        }
    }

    // Evaluate Smart Render partial stream-copy coverage
    let segments = plan_smart_segments(req, registry);
    let total_dur: f64 = segments.iter().map(|s| s.end_sec - s.start_sec).sum();
    let clean_dur: f64 = segments
        .iter()
        .filter(|s| s.is_clean)
        .map(|s| s.end_sec - s.start_sec)
        .sum();
    let clean_ratio = if total_dur > 0.05 {
        (clean_dur / total_dur) as f32
    } else {
        0.0
    };
    let clean_percent = (clean_ratio * 100.0).round();
    let smart_render_eligible = clean_ratio >= 0.15;

    // Estimated speedup relative to full CPU-rgba re-encode:
    // Clean spans run ~30x faster; dirty spans run ~2.5x faster with GPU fast-path
    let dirty_ratio = (1.0 - clean_ratio).max(0.0);
    let est_time_ratio = (clean_ratio / 30.0) + (dirty_ratio / 2.5);
    let estimated_speedup = ((1.0 / est_time_ratio.max(0.03)) * 10.0).round() / 10.0;

    LosslessEligibility {
        eligible: reasons.is_empty(),
        smart_render_eligible,
        clean_percent,
        estimated_speedup,
        reasons,
        clip_count: video_clips.len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::types::{ExportTextStyle, ExportTrack};

    fn dummy_media(id: &str, codec: &str, w: u32, h: u32) -> MediaInfo {
        MediaInfo {
            id: id.into(),
            content_hash: "abcd".into(),
            path: format!("C:/clips/{id}.mp4"),
            name: format!("{id}.mp4"),
            media_type: "video".into(),
            duration_sec: 60.0,
            width: w,
            height: h,
            fps: 30.0,
            video_codec: Some(codec.into()),
            pix_fmt: Some("yuv420p".into()),
            bit_depth: 8,
            bitrate_bps: 20_000_000,
            file_size_bytes: 150_000_000,
            audio_codec: Some("aac".into()),
            audio_channels: 2,
            sample_rate: 48000,
            has_video: true,
            has_audio: true,
            needs_proxy: true,
            is_av1: false,
            is_4k: w >= 3840,
            proxy_status: "ready".into(),
            proxy_progress: 1.0,
            proxy_path: None,
            peaks_file: None,
            sprite_file: None,
            sprite_meta: None,
        }
    }

    fn base_clip(id: &str, media_id: &str, start: f64, dur: f64) -> ExportClip {
        ExportClip {
            id: id.into(),
            track_id: "v1".into(),
            media_id: Some(media_id.into()),
            kind: "video".into(),
            start_sec: start,
            duration_sec: dur,
            source_in_sec: 0.0,
            speed: 1.0,
            volume: 1.0,
            muted: false,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            transform: ExportTransform::default(),
            color: ExportColorGrade::default(),
            keyframes: Default::default(),
            chroma_key: Default::default(),
            mask: Default::default(),
            audio_fx: Default::default(),
            transition_in: None,
            transition_out: None,
            text: None,
            graphic: None,
        }
    }

    fn base_req(clips: Vec<ExportClip>, total_dur: f64) -> ExportRequest {
        ExportRequest {
            output_path: "C:/out.mp4".into(),
            mode: "smart".into(),
            width: 3840,
            height: 2160,
            fps: 30.0,
            codec: "h264_amf".into(),
            quality_qp: 20,
            audio_bitrate_kbps: 192,
            total_duration_sec: total_dur,
            range_start_sec: None,
            range_end_sec: None,
            tracks: vec![
                ExportTrack {
                    id: "v1".into(),
                    kind: "video".into(),
                    order: 0,
                    muted: false,
                    solo: false,
                    hidden: false,
                    volume: 1.0,
                    pan: 0.0,
                    auto_silence_drop: false,
                },
                ExportTrack {
                    id: "t1".into(),
                    kind: "text".into(),
                    order: 2,
                    muted: false,
                    solo: false,
                    hidden: false,
                    volume: 1.0,
                    pan: 0.0,
                    auto_silence_drop: false,
                },
            ],
            clips,
            captions: vec![],
            background_fill: "black".into(),
            caption_style: Default::default(),
            draw_safe_zones: false,
        }
    }

    #[test]
    fn pure_4k_cuts_are_lossless_eligible() {
        let mut reg = HashMap::new();
        reg.insert("m1".into(), dummy_media("m1", "h264", 3840, 2160));
        let req = base_req(
            vec![
                base_clip("c1", "m1", 0.0, 4.0),
                base_clip("c2", "m1", 4.0, 4.0),
            ],
            8.0,
        );
        let res = analyze_lossless_eligibility(&req, &reg);
        assert!(res.eligible);
        assert_eq!(res.clip_count, 2);
    }

    #[test]
    fn color_grade_disqualifies_lossless() {
        let mut reg = HashMap::new();
        reg.insert("m1".into(), dummy_media("m1", "h264", 3840, 2160));
        let mut c1 = base_clip("c1", "m1", 0.0, 4.0);
        c1.color.exposure = 0.5;
        let req = base_req(vec![c1], 4.0);
        let res = analyze_lossless_eligibility(&req, &reg);
        assert!(!res.eligible);
        assert!(res.reasons.iter().any(|r| r.contains("Color")));
    }

    #[test]
    fn smart_render_splits_60s_4k_clip_with_3s_title_into_95pct_clean_stream_copy() {
        let mut reg = HashMap::new();
        reg.insert("m1".into(), dummy_media("m1", "h264", 3840, 2160));
        let v1 = base_clip("c1", "m1", 0.0, 60.0);
        let title = ExportClip {
            id: "txt1".into(),
            track_id: "t1".into(),
            media_id: None,
            kind: "text".into(),
            start_sec: 10.0,
            duration_sec: 3.0,
            source_in_sec: 0.0,
            speed: 1.0,
            volume: 1.0,
            muted: true,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            transform: ExportTransform::default(),
            color: ExportColorGrade::default(),
            keyframes: Default::default(),
            chroma_key: Default::default(),
            mask: Default::default(),
            audio_fx: Default::default(),
            transition_in: None,
            transition_out: None,
            text: Some(ExportTextStyle {
                content: "Intro".into(),
                font_family: "Impact".into(),
                font_size: 64.0,
                color: "#FFFFFF".into(),
                bg_color: "#000000".into(),
                bg_opacity: 0.0,
                stroke_color: "#000000".into(),
                stroke_width: 2.0,
                x: 0.5,
                y: 0.5,
                bold: true,
                italic: false,
                align: "center".into(),
                animation_in: "slide-up".into(),
                animation_out: "fade".into(),
                animation_duration_sec: 0.5,
            }),
            graphic: None,
        };
        let req = base_req(vec![v1, title], 60.0);
        let segs = plan_smart_segments(&req, &reg);
        assert_eq!(segs.len(), 3);
        assert!(segs[0].is_clean); // 0..10s stream copy
        assert!(!segs[1].is_clean); // 10..13s GPU render title
        assert!(segs[2].is_clean); // 13..60s stream copy

        let analysis = analyze_lossless_eligibility(&req, &reg);
        assert!(analysis.smart_render_eligible);
        assert!(analysis.clean_percent >= 94.0);
        assert!(analysis.estimated_speedup >= 15.0);
    }
}
