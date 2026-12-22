use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use vektor_lib::export::types::{
    ExportAudioFx, ExportCaption, ExportCaptionStyle, ExportChromaKey, ExportClip,
    ExportColorGrade, ExportGraphicConfig, ExportKeyframes, ExportMask, ExportRequest,
    ExportTextStyle, ExportTrack, ExportTransform, ExportTransition,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectClip {
    id: String,
    track_id: String,
    media_id: Option<String>,
    kind: String,
    start_sec: f64,
    duration_sec: f64,
    source_in_sec: f64,
    speed: f64,
    volume: f64,
    muted: bool,
    fade_in_sec: f64,
    fade_out_sec: f64,
    transform: ExportTransform,
    color: ExportColorGrade,
    #[serde(default)]
    keyframes: ExportKeyframes,
    #[serde(default)]
    chroma_key: ExportChromaKey,
    #[serde(default)]
    mask: ExportMask,
    #[serde(default)]
    audio_fx: ExportAudioFx,
    transition_in: Option<ExportTransition>,
    transition_out: Option<ExportTransition>,
    text: Option<ExportTextStyle>,
    #[serde(default)]
    graphic: Option<ExportGraphicConfig>,
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let proj_path = args
        .get(1)
        .cloned()
        .unwrap_or_else(|| "BenchmarkEdit.vektor".to_string());
    let out_path = args
        .get(2)
        .cloned()
        .unwrap_or_else(|| {
            std::env::temp_dir()
                .join("BenchmarkEdit_rendered.mp4")
                .to_string_lossy()
                .to_string()
        });
    let codec = args
        .get(3)
        .cloned()
        .unwrap_or_else(|| "h264_amf".to_string());
    let quality_qp: u32 = args
        .get(4)
        .and_then(|s| s.parse().ok())
        .unwrap_or(20);
    let mode = args
        .get(5)
        .cloned()
        .unwrap_or_else(|| "smart".to_string());
    let flag_safe_zones = args.iter().any(|a| a == "--safe-zones");
    let flag_audit = args.iter().any(|a| a == "--audit");

    let raw = std::fs::read_to_string(&proj_path)
        .unwrap_or_else(|e| panic!("Failed to read {proj_path}: {e}"));
    let proj: ProjectFile =
        serde_json::from_str(&raw).unwrap_or_else(|e| panic!("Invalid .vektor JSON: {e}"));

    let bins = FfmpegBinaries::discover(None).expect("Portable FFmpeg not found");
    println!(
        "=== Vektor Production Benchmark Harness ===\nProject : {} ({}x{} @ {} fps)\nFFmpeg  : {}\nEncoder : {}\nOutput  : {}",
        proj.name, proj.width, proj.height, proj.fps, bins.capabilities.ffmpeg_version, codec, out_path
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
                chroma_key: c.chroma_key,
                mask: c.mask,
                audio_fx: c.audio_fx,
                transition_in: c.transition_in,
                transition_out: c.transition_out,
                text: c.text,
                graphic: c.graphic,
            }
        })
        .collect();

    let (out_w, out_h, out_fps, out_qp) = if flag_audit {
        if proj.height > proj.width {
            (720, 1280, proj.fps.min(30.0), quality_qp.max(25))
        } else {
            (1280, 720, proj.fps.min(30.0), quality_qp.max(25))
        }
    } else {
        (proj.width, proj.height, proj.fps, quality_qp)
    };

    let req = ExportRequest {
        output_path: out_path.clone(),
        mode,
        width: out_w,
        height: out_h,
        fps: out_fps,
        codec,
        quality_qp: out_qp,
        audio_bitrate_kbps: if flag_audit { 128 } else { 192 },
        total_duration_sec: total_dur,
        range_start_sec: None,
        range_end_sec: None,
        tracks: proj.tracks,
        clips,
        captions: proj.captions,
        background_fill: proj.background_fill.unwrap_or_else(|| "black".to_string()),
        caption_style: proj.caption_style,
        draw_safe_zones: flag_safe_zones,
    };

    let analysis = analyze_lossless_eligibility(&req, &registry);
    println!(
        "Timeline: {:.2}s ({} frames) | Lossless: {} | SmartClean: {}%",
        total_dur,
        (total_dur * proj.fps).round() as u64,
        analysis.eligible,
        analysis.clean_percent
    );

    let ctrl = Arc::new(ExportController::default());
    let start = Instant::now();
    run_export_with_handle(None, &bins, req, &registry, ctrl)
        .await
        .expect("Export failed");
    let elapsed = start.elapsed().as_secs_f64();

    let total_frames = total_dur * proj.fps;
    let fps_achieved = total_frames / elapsed.max(0.001);
    let rt_mult = total_dur / elapsed.max(0.001);
    let size_mb = std::fs::metadata(&out_path)
        .map(|m| m.len() as f64 / (1024.0 * 1024.0))
        .unwrap_or(0.0);

    println!(
        "\n>>> RENDER COMPLETE: {:.2}s ({:.1} fps | {:.2}x realtime) | Output: {:.2} MB",
        elapsed, fps_achieved, rt_mult, size_mb
    );

    // Probe rendered output to verify video + audio integrity
    let probe = std::process::Command::new(&bins.ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,width,height,r_frame_rate,duration",
            "-of",
            "compact",
        ])
        .arg(PathBuf::from(&out_path))
        .output()
        .expect("ffprobe failed");
    println!("=== Output Probe ===\n{}", String::from_utf8_lossy(&probe.stdout));
}
