use crate::error::{VektorError, VektorResult};
use crate::ffmpeg::locator::silent_tokio_command;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub id: String,
    pub content_hash: String,
    pub path: String,
    pub name: String,
    pub media_type: String, // "video" | "audio" | "image"
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub video_codec: Option<String>,
    pub pix_fmt: Option<String>,
    pub bit_depth: u8,
    pub bitrate_bps: u64,
    pub file_size_bytes: u64,
    pub audio_codec: Option<String>,
    pub audio_channels: u32,
    pub sample_rate: u32,
    pub has_video: bool,
    pub has_audio: bool,
    pub needs_proxy: bool,
    pub is_av1: bool,
    pub is_4k: bool,
    pub proxy_status: String, // "none" | "queued" | "generating" | "ready" | "error"
    pub proxy_progress: f32,
    pub proxy_path: Option<String>,
    pub peaks_file: Option<String>,
    pub sprite_file: Option<String>,
    pub sprite_meta: Option<SpriteMeta>,
    #[serde(default)]
    pub model_animations: Option<Vec<String>>,
    #[serde(default)]
    pub model_mesh_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpriteMeta {
    pub cols: u32,
    pub rows: u32,
    pub count: u32,
    pub frame_width: u32,
    pub frame_height: u32,
    pub interval_sec: f64,
}

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    streams: Option<Vec<FfprobeStream>>,
    format: Option<FfprobeFormat>,
}

#[derive(Debug, Deserialize)]
struct FfprobeDisposition {
    attached_pic: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    pix_fmt: Option<String>,
    bits_per_raw_sample: Option<String>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    duration: Option<String>,
    bit_rate: Option<String>,
    channels: Option<u32>,
    sample_rate: Option<String>,
    disposition: Option<FfprobeDisposition>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
    bit_rate: Option<String>,
    size: Option<String>,
}

pub fn parse_frame_rate(raw: Option<&str>) -> f64 {
    let Some(s) = raw else { return 30.0 };
    if let Some((num, den)) = s.split_once('/') {
        let n: f64 = num.parse().unwrap_or(0.0);
        let d: f64 = den.parse().unwrap_or(1.0);
        if d > 0.0 && n > 0.0 {
            let val = n / d;
            if val.is_finite() && val > 0.5 && val <= 240.0 {
                return (val * 1000.0).round() / 1000.0;
            }
        }
    } else if let Ok(v) = s.parse::<f64>() {
        if v.is_finite() && v > 0.5 && v <= 240.0 {
            return v;
        }
    }
    30.0
}

pub fn compute_content_hash(path: &Path, file_size: u64, modified_secs: u64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    hasher.update(file_size.to_le_bytes());
    hasher.update(modified_secs.to_le_bytes());
    let digest = hasher.finalize();
    format!("{:x}", digest)[..16].to_string()
}

pub fn parse_ffprobe_json(
    json_str: &str,
    path: &Path,
    file_size_bytes: u64,
    content_hash: String,
    id: String,
) -> VektorResult<MediaInfo> {
    let parsed: FfprobeOutput = serde_json::from_str(json_str)
        .map_err(|e| VektorError::ProbeFailed(format!("Invalid ffprobe JSON: {e}")))?;

    let streams = parsed.streams.unwrap_or_default();
    let format = parsed.format;

    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let is_image_ext = matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "tif" | "tiff"
    );
    let is_audio_ext = matches!(
        ext.as_str(),
        "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" | "wma" | "aiff"
    );

    // Ignore embedded album cover art (`attached_pic == 1`) and audio containers with MJPEG thumbnails
    let video_stream = if is_audio_ext {
        None
    } else {
        streams.iter().find(|s| {
            s.codec_type.as_deref() == Some("video")
                && s.disposition.as_ref().and_then(|d| d.attached_pic) != Some(1)
        })
    };
    let audio_stream = streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("audio"));

    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Untitled".to_string());

    let width = video_stream.and_then(|v| v.width).unwrap_or(0);
    let height = video_stream.and_then(|v| v.height).unwrap_or(0);
    let video_codec = video_stream.and_then(|v| v.codec_name.clone());
    let pix_fmt = video_stream.and_then(|v| v.pix_fmt.clone());

    let bit_depth = video_stream
        .and_then(|v| v.bits_per_raw_sample.as_deref())
        .and_then(|b| b.parse::<u8>().ok())
        .unwrap_or_else(|| {
            if pix_fmt
                .as_deref()
                .map(|p| p.contains("10le") || p.contains("p010") || p.contains("12le"))
                .unwrap_or(false)
            {
                10
            } else {
                8
            }
        });

    let fps = video_stream
        .map(|v| {
            let avg = parse_frame_rate(v.avg_frame_rate.as_deref());
            if avg > 0.5 {
                avg
            } else {
                parse_frame_rate(v.r_frame_rate.as_deref())
            }
        })
        .unwrap_or(30.0);

    let duration_sec = format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(|d| d.parse::<f64>().ok())
        .or_else(|| {
            video_stream
                .and_then(|v| v.duration.as_deref())
                .and_then(|d| d.parse::<f64>().ok())
        })
        .or_else(|| {
            audio_stream
                .and_then(|a| a.duration.as_deref())
                .and_then(|d| d.parse::<f64>().ok())
        })
        .unwrap_or(if is_image_ext { 5.0 } else { 0.0 });

    let bitrate_bps = format
        .as_ref()
        .and_then(|f| f.bit_rate.as_deref())
        .and_then(|b| b.parse::<u64>().ok())
        .or_else(|| {
            video_stream
                .and_then(|v| v.bit_rate.as_deref())
                .and_then(|b| b.parse::<u64>().ok())
        })
        .unwrap_or(0);

    let size_from_format = format
        .as_ref()
        .and_then(|f| f.size.as_deref())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(file_size_bytes);

    let audio_codec = audio_stream.and_then(|a| a.codec_name.clone());
    let audio_channels = audio_stream.and_then(|a| a.channels).unwrap_or(0);
    let sample_rate = audio_stream
        .and_then(|a| a.sample_rate.as_deref())
        .and_then(|r| r.parse::<u32>().ok())
        .unwrap_or(0);

    let has_video = video_stream.is_some();
    let has_audio = audio_stream.is_some();

    let media_type = if is_image_ext {
        "image".to_string()
    } else if has_video {
        "video".to_string()
    } else {
        "audio".to_string()
    };

    let is_av1 = video_codec
        .as_deref()
        .map(|c| c.eq_ignore_ascii_case("av1"))
        .unwrap_or(false);
    let is_4k = width >= 3840 || height >= 2160;

    // Smart proxy trigger tuned for Ryzen 3 5300U (VCN 2.0 + 8 GB RAM):
    // Trigger on >1080p, AV1 (no HW decode on VCN 2.0), 10-bit HEVC, >16 Mbps bitrate, or non-H264 high-res.
    let needs_proxy = media_type == "video"
        && (width > 1920
            || height > 1080
            || is_av1
            || bit_depth > 8
            || bitrate_bps > 16_000_000
            || (video_codec.as_deref() == Some("hevc") && width >= 1920));

    Ok(MediaInfo {
        id,
        content_hash,
        path: path.to_string_lossy().to_string(),
        name,
        media_type,
        duration_sec: if duration_sec > 0.0 { duration_sec } else { 5.0 },
        width,
        height,
        fps,
        video_codec,
        pix_fmt,
        bit_depth,
        bitrate_bps,
        file_size_bytes: size_from_format,
        audio_codec,
        audio_channels,
        sample_rate,
        has_video,
        has_audio,
        needs_proxy,
        is_av1,
        is_4k,
        proxy_status: "none".to_string(),
        proxy_progress: 0.0,
        proxy_path: None,
        peaks_file: None,
        sprite_file: None,
        sprite_meta: None,
        model_animations: None,
        model_mesh_count: None,
    })
}

pub async fn probe_media(ffprobe: &Path, media_path: &Path) -> VektorResult<MediaInfo> {
    let meta = tokio::fs::metadata(media_path).await?;
    let file_size = meta.len();
    let modified_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // Native glTF/GLB 3D model probing (bypass FFprobe!)
    let ext_lower = media_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(ext_lower.as_str(), "glb" | "gltf") {
        let p_clone = media_path.to_path_buf();
        let (anims, mesh_count, dur) = tokio::task::spawn_blocking(move || {
            crate::export::render3d::gltf_scene::probe_gltf_metadata(&p_clone)
        })
        .await
        .map_err(|e| VektorError::Internal(e.to_string()))??;

        let mut hasher = Sha256::new();
        hasher.update(media_path.to_string_lossy().as_bytes());
        hasher.update(file_size.to_le_bytes());
        hasher.update(modified_secs.to_le_bytes());
        let content_hash = format!("{:x}", hasher.finalize())[..16].to_string();
        let name = media_path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "Model.glb".to_string());

        return Ok(MediaInfo {
            id: format!("m_{}", &content_hash[..12]),
            content_hash,
            path: media_path.to_string_lossy().to_string(),
            name,
            media_type: "model3d".to_string(),
            duration_sec: dur,
            width: 1920,
            height: 1080,
            fps: 30.0,
            video_codec: Some("gltf".to_string()),
            pix_fmt: Some("rgba".to_string()),
            bit_depth: 8,
            bitrate_bps: 0,
            file_size_bytes: file_size,
            audio_codec: None,
            audio_channels: 0,
            sample_rate: 0,
            has_video: true,
            has_audio: false,
            needs_proxy: false,
            is_av1: false,
            is_4k: false,
            proxy_status: "none".to_string(),
            proxy_progress: 0.0,
            proxy_path: None,
            peaks_file: None,
            sprite_file: None,
            sprite_meta: None,
            model_animations: Some(anims),
            model_mesh_count: Some(mesh_count),
        });
    }

    let output = silent_tokio_command(ffprobe, false)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(media_path)
        .output()
        .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(VektorError::ProbeFailed(format!(
            "ffprobe exited with {}: {}",
            output.status, stderr
        )));
    }

    let json_str = String::from_utf8_lossy(&output.stdout);
    let content_hash = compute_content_hash(media_path, file_size, modified_secs);
    let id = uuid::Uuid::new_v4().to_string();
    parse_ffprobe_json(&json_str, media_path, file_size, content_hash, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_4k_hevc_and_flags_proxy() {
        let sample = r#"{
            "streams": [
                {
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "width": 3840,
                    "height": 2160,
                    "pix_fmt": "yuv420p10le",
                    "avg_frame_rate": "60000/1001",
                    "duration": "12.5"
                },
                {
                    "codec_type": "audio",
                    "codec_name": "aac",
                    "channels": 2,
                    "sample_rate": "48000"
                }
            ],
            "format": {
                "duration": "12.5",
                "bit_rate": "45000000",
                "size": "70312500"
            }
        }"#;

        let info = parse_ffprobe_json(
            sample,
            Path::new("C:/clips/drone_4k.mp4"),
            70_312_500,
            "abcdef0123456789".into(),
            "id-1".into(),
        )
        .unwrap();

        assert!(info.is_4k);
        assert!(info.needs_proxy);
        assert_eq!(info.bit_depth, 10);
        assert!((info.fps - 59.94).abs() < 0.01);
        assert_eq!(info.audio_channels, 2);
        assert_eq!(info.sample_rate, 48000);
    }

    #[test]
    fn flags_av1_1080p_for_proxy_on_vcn2() {
        let sample = r#"{
            "streams": [{
                "codec_type": "video",
                "codec_name": "av1",
                "width": 1920,
                "height": 1080,
                "pix_fmt": "yuv420p",
                "avg_frame_rate": "30/1"
            }],
            "format": { "duration": "8.0", "bit_rate": "5000000" }
        }"#;

        let info = parse_ffprobe_json(
            sample,
            Path::new("clip_av1.webm"),
            5_000_000,
            "1111222233334444".into(),
            "id-2".into(),
        )
        .unwrap();

        assert!(info.is_av1);
        assert!(info.needs_proxy);
        assert!(!info.is_4k);
    }

    #[test]
    fn treats_flac_with_mjpeg_cover_art_as_audio_only() {
        let sample = r#"{
            "streams": [
                {
                    "codec_type": "audio",
                    "codec_name": "flac",
                    "channels": 2,
                    "sample_rate": "44100"
                },
                {
                    "codec_type": "video",
                    "codec_name": "mjpeg",
                    "width": 1400,
                    "height": 1400,
                    "disposition": { "attached_pic": 1 }
                }
            ],
            "format": { "duration": "183.9", "bit_rate": "1092468" }
        }"#;

        let info = parse_ffprobe_json(
            sample,
            Path::new("C:/Music/01. Natsumi - Easy Game.flac"),
            25_000_000,
            "cc7034f89b961464".into(),
            "id-flac".into(),
        )
        .unwrap();

        assert_eq!(info.media_type, "audio");
        assert!(!info.has_video);
        assert!(info.has_audio);
        assert!(!info.needs_proxy);
    }
}
