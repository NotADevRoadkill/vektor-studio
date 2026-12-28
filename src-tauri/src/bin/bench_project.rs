use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use vektor_lib::export::types::{
    ExportAudioFx, ExportAudioReactiveBinding, ExportCaption, ExportCaptionStyle, ExportChromaKey,
    ExportClip, ExportClipEffect, ExportColorGrade, ExportEffectConfig, ExportGraphicConfig,
    ExportKenBurns, ExportKeyframes, ExportMask, ExportModel3DConfig, ExportRequest,
    ExportSpeedRampPoint, ExportTextStyle, ExportTrack, ExportTransform, ExportTransition,
};
use vektor_lib::export::{analyze_lossless_eligibility, run_export_with_handle, ExportController};
use vektor_lib::ffmpeg::{FfmpegBinaries, MediaInfo};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFile {
    name: String,
    width: u32,
    height: u32,
    fps: f64,
    media: Vec<MediaInfo>,
    tracks: Vec<ExportTrack>,
    clips: Vec<ProjectClip>,
    #[serde(default)]
    captions: Vec<ExportCaption>,
    #[serde(default)]
    background_fill: Option<String>,
    #[serde(default)]
    caption_style: ExportCaptionStyle,
}

fn default_one() -> f64 {
    1.0
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectClip {
    id: String,
    track_id: String,
    #[serde(default)]
    media_id: Option<String>,
    kind: String,
    start_sec: f64,
    duration_sec: f64,
    #[serde(default)]
    source_in_sec: f64,
    #[serde(default = "default_one")]
    speed: f64,
    #[serde(default = "default_one")]
    volume: f64,
    #[serde(default)]
    muted: bool,
    #[serde(default)]
    fade_in_sec: f64,
    #[serde(default)]
    fade_out_sec: f64,
    #[serde(default)]
    transform: ExportTransform,
    #[serde(default)]
    color: ExportColorGrade,
    #[serde(default)]
    keyframes: ExportKeyframes,
    #[serde(default)]
    ken_burns: Option<ExportKenBurns>,
    #[serde(default)]
    chroma_key: ExportChromaKey,
    #[serde(default)]
    mask: ExportMask,
    #[serde(default)]
    audio_fx: ExportAudioFx,
    #[serde(default)]
    transition_in: Option<ExportTransition>,
    #[serde(default)]
    transition_out: Option<ExportTransition>,
    #[serde(default)]
    text: Option<ExportTextStyle>,
    #[serde(default)]
    graphic: Option<ExportGraphicConfig>,
    #[serde(default)]
    effect: Option<ExportEffectConfig>,
    #[serde(default)]
    effects: Vec<ExportClipEffect>,
    #[serde(default)]
    model3d: Option<ExportModel3DConfig>,
    #[serde(default)]
    speed_ramp: Vec<ExportSpeedRampPoint>,
    #[serde(default)]
    audio_reactive: Vec<ExportAudioReactiveBinding>,
    #[serde(default)]
    subject_matte_path: Option<String>,
    #[serde(default)]
    compound_clips: Vec<ExportClip>,
    #[serde(default)]
    compound_tracks: Vec<ExportTrack>,
}

fn compute_audit_dimensions(src_w: u32, src_h: u32) -> (u32, u32) {
    let w = src_w.max(16);
    let h = src_h.max(16);
    if w == h {
        return (720, 720);
    }
    let ar = w as f64 / h as f64;
    if w > h {
        if (ar - 16.0 / 9.0).abs() < 0.05 {
            (1280, 720)
        } else {
            let aw = ((((720.0 * ar).round() as u32).clamp(360, 1280)) / 2) * 2;
            (aw, 720)
        }
    } else if (1.0 / ar - 16.0 / 9.0).abs() < 0.05 {
        (720, 1280)
    } else {
        let ah = ((((720.0 / ar).round() as u32).clamp(360, 1280)) / 2) * 2;
        (720, ah)
    }
}

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            return args.get(i + 1).cloned();
        }
        if let Some(rest) = args[i].strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut positional: Vec<String> = Vec::new();
    let mut i = 1;
    while i < args.len() {
        let a = &args[i];
        if matches!(
            a.as_str(),
            "--audio-mode" | "--loop-safe-fade-ms" | "--audio-bitrate"
        ) {
            i += 2;
            continue;
        }
        if a.starts_with("--") {
            i += 1;
            continue;
        }
        positional.push(a.clone());
        i += 1;
    }

    let proj_path = positional
        .first()
        .cloned()
        .unwrap_or_else(|| "BenchmarkEdit.vektor".to_string());
    let out_path = positional.get(1).cloned().unwrap_or_else(|| {
        std::env::temp_dir()
            .join("BenchmarkEdit_rendered.mp4")
            .to_string_lossy()
            .to_string()
    });
    let codec = positional
        .get(2)
        .cloned()
        .unwrap_or_else(|| "h264_amf".to_string());
    let quality_qp: u32 = positional
        .get(3)
        .and_then(|s| s.parse().ok())
        .unwrap_or(20);
    let mode = positional
        .get(4)
        .cloned()
        .unwrap_or_else(|| "smart".to_string());

    let flag_safe_zones = args.iter().any(|a| a == "--safe-zones");
    let flag_audit = args.iter().any(|a| a == "--audit");
    let audio_mode = parse_flag_value(&args, "--audio-mode")
        .unwrap_or_else(|| "passthrough".to_string());
    let loop_safe_fade_ms: u32 = parse_flag_value(&args, "--loop-safe-fade-ms")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let audio_bitrate_override: Option<u32> = parse_flag_value(&args, "--audio-bitrate")
        .and_then(|s| s.parse().ok());

    let raw = match std::fs::read_to_string(&proj_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error: Failed to read {proj_path}: {e}");
            std::process::exit(1);
        }
    };
    let proj: ProjectFile = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Error: Invalid .vektor JSON in {proj_path}: {e}");
            std::process::exit(1);
        }
    };

    let Some(bins) = FfmpegBinaries::discover(None) else {
        eprintln!("Error: Portable FFmpeg not found");
        std::process::exit(1);
    };
    println!(
        "=== Vektor Production Benchmark Harness ===\nProject : {} ({}x{} @ {} fps)\nFFmpeg  : {}\nEncoder : {}\nAudio   : {} (loopFade={}ms)\nOutput  : {}",
        proj.name, proj.width, proj.height, proj.fps, bins.capabilities.ffmpeg_version, codec, audio_mode, loop_safe_fade_ms, out_path
    );

    let mut registry: HashMap<String, MediaInfo> = HashMap::new();
    for m in proj.media {
        registry.insert(m.id.clone(), m);
    }

    let mut total_dur = 0.0_f64;
    let clips: Vec<ExportClip> = proj
        .clips
        .into_iter()
        .map(|c| {
            total_dur = total_dur.max(c.start_sec + c.duration_sec);
            ExportClip {
                id: c.id,
                track_id: c.track_id,
                media_id: c.media_id,
                kind: c.kind,
                start_sec: c.start_sec,
                duration_sec: c.duration_sec,
                source_in_sec: c.source_in_sec,
                speed: c.speed,
                volume: c.volume,
                muted: c.muted,
                fade_in_sec: c.fade_in_sec,
                fade_out_sec: c.fade_out_sec,
                transform: c.transform,
                color: c.color,
                keyframes: c.keyframes,
                ken_burns: c.ken_burns,
                chroma_key: c.chroma_key,
                mask: c.mask,
                audio_fx: c.audio_fx,
                transition_in: c.transition_in,
                transition_out: c.transition_out,
                text: c.text,
                graphic: c.graphic,
                effect: c.effect,
                effects: c.effects,
                model3d: c.model3d,
                speed_ramp: c.speed_ramp,
                audio_reactive: c.audio_reactive,
                subject_matte_path: c.subject_matte_path,
                compound_clips: c.compound_clips,
                compound_tracks: c.compound_tracks,
            }
        })
        .collect();

    let (out_w, out_h, out_fps, out_qp) = if flag_audit {
        let (aw, ah) = compute_audit_dimensions(proj.width, proj.height);
        (aw, ah, proj.fps.min(30.0), quality_qp.max(25))
    } else {
        (proj.width, proj.height, proj.fps, quality_qp)
    };

    let audio_bitrate_kbps = audio_bitrate_override.unwrap_or(if flag_audit { 128 } else { 256 });

    let req = ExportRequest {
        output_path: out_path.clone(),
        mode,
        width: out_w,
        height: out_h,
        fps: out_fps,
        codec,
        quality_qp: out_qp,
        audio_bitrate_kbps,
        total_duration_sec: total_dur,
        range_start_sec: None,
        range_end_sec: None,
        tracks: proj.tracks,
        clips,
        captions: proj.captions,
        background_fill: proj.background_fill.unwrap_or_else(|| "black".to_string()),
        caption_style: proj.caption_style,
        draw_safe_zones: flag_safe_zones,
        audio_mode,
        loop_safe_fade_ms,
    };

    let analysis = analyze_lossless_eligibility(&req, &registry);
    let expected_frames = (total_dur * out_fps).round() as u64;
    println!(
        "Timeline: {:.3}s ({} frames) | Lossless: {} | SmartClean: {}%",
        total_dur, expected_frames, analysis.eligible, analysis.clean_percent
    );

    let ctrl = Arc::new(ExportController::default());
    let start = Instant::now();
    if let Err(e) = run_export_with_handle(None, &bins, req, &registry, ctrl).await {
        eprintln!("Error: Export failed: {e}");
        std::process::exit(1);
    }
    let elapsed = start.elapsed().as_secs_f64();

    let fps_achieved = expected_frames as f64 / elapsed.max(0.001);
    let rt_mult = total_dur / elapsed.max(0.001);
    let size_mb = std::fs::metadata(&out_path)
        .map(|m| m.len() as f64 / (1024.0 * 1024.0))
        .unwrap_or(0.0);

    println!(
        "\n>>> RENDER COMPLETE: {:.2}s ({:.1} fps | {:.2}x realtime) | Output: {:.2} MB",
        elapsed, fps_achieved, rt_mult, size_mb
    );

    // Probe rendered output to verify video + audio integrity
    if let Ok(probe) = std::process::Command::new(&bins.ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,profile,level,width,height,pix_fmt,color_range,color_space,color_primaries,color_transfer,r_frame_rate,nb_frames,duration",
            "-of",
            "compact",
        ])
        .arg(PathBuf::from(&out_path))
        .output()
    {
        println!(
            "=== Output Probe ===\n{}",
            String::from_utf8_lossy(&probe.stdout)
        );
    }
}
