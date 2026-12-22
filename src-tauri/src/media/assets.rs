use crate::error::VektorResult;
use crate::ffmpeg::{locator::silent_tokio_command, probe::SpriteMeta, FfmpegBinaries};
use crate::media::cache::CacheManager;
use std::path::Path;
use std::process::Stdio;
use tokio::io::AsyncReadExt;

pub const PEAKS_PER_SEC: u32 = 100;
const RAW_SAMPLE_RATE: u32 = 2000; // 20 samples per 10ms peak bin

/// Extracts compact waveform peaks directly from FFmpeg stdout (zero temp WAV files).
/// Binary layout: "VKPK" (4B) | bins_per_sec (u32 LE) | count (u32 LE) | u8 peaks [0..255].
pub async fn extract_waveform_peaks(
    bins: &FfmpegBinaries,
    source_path: &Path,
    content_hash: &str,
    cache: &CacheManager,
) -> VektorResult<String> {
    let out_path = cache.peaks_path(content_hash);
    let filename = out_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();

    if CacheManager::ensure_valid_file(&out_path) {
        return Ok(filename);
    }

    let mut child = silent_tokio_command(&bins.ffmpeg, true)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-threads",
            "2",
            "-i",
        ])
        .arg(source_path)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            &RAW_SAMPLE_RATE.to_string(),
            "-f",
            "f32le",
            "pipe:1",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;

    let samples_per_bin = (RAW_SAMPLE_RATE / PEAKS_PER_SEC) as usize;
    let mut peaks: Vec<u8> = Vec::with_capacity(4096);

    if let Some(mut stdout) = child.stdout.take() {
        let mut raw_buf = [0u8; 8192];
        let mut leftover = Vec::<u8>::with_capacity(4);
        let mut bin_max: f32 = 0.0;
        let mut bin_count: usize = 0;

        loop {
            let n = stdout.read(&mut raw_buf).await?;
            if n == 0 {
                break;
            }
            let mut slice = &raw_buf[..n];
            if !leftover.is_empty() {
                let need = 4 - leftover.len();
                if slice.len() >= need {
                    leftover.extend_from_slice(&slice[..need]);
                    let sample = f32::from_le_bytes([
                        leftover[0],
                        leftover[1],
                        leftover[2],
                        leftover[3],
                    ])
                    .abs();
                    if sample.is_finite() {
                        bin_max = bin_max.max(sample);
                    }
                    bin_count += 1;
                    if bin_count >= samples_per_bin {
                        peaks.push((bin_max.clamp(0.0, 1.0) * 255.0).round() as u8);
                        bin_max = 0.0;
                        bin_count = 0;
                    }
                    leftover.clear();
                    slice = &slice[need..];
                } else {
                    leftover.extend_from_slice(slice);
                    continue;
                }
            }

            let chunks = slice.chunks_exact(4);
            let rem = chunks.remainder();
            for c in chunks {
                let sample = f32::from_le_bytes([c[0], c[1], c[2], c[3]]).abs();
                if sample.is_finite() {
                    bin_max = bin_max.max(sample);
                }
                bin_count += 1;
                if bin_count >= samples_per_bin {
                    peaks.push((bin_max.clamp(0.0, 1.0) * 255.0).round() as u8);
                    bin_max = 0.0;
                    bin_count = 0;
                }
            }
            if !rem.is_empty() {
                leftover.extend_from_slice(rem);
            }
        }
        if bin_count > 0 {
            peaks.push((bin_max.clamp(0.0, 1.0) * 255.0).round() as u8);
        }
    }

    let _ = child.wait().await;

    let mut payload = Vec::with_capacity(12 + peaks.len());
    payload.extend_from_slice(b"VKPK");
    payload.extend_from_slice(&PEAKS_PER_SEC.to_le_bytes());
    payload.extend_from_slice(&(peaks.len() as u32).to_le_bytes());
    payload.extend_from_slice(&peaks);

    tokio::fs::write(&out_path, &payload).await?;
    Ok(filename)
}

/// Generates a compact tiled filmstrip sprite sheet (<= 40 frames, 120x68 each) for timeline clips.
pub async fn extract_filmstrip_sprite(
    bins: &FfmpegBinaries,
    source_path: &Path,
    content_hash: &str,
    duration_sec: f64,
    cache: &CacheManager,
) -> VektorResult<(String, SpriteMeta)> {
    let ext = if bins.capabilities.libwebp { "webp" } else { "jpg" };
    let out_path = cache.sprite_path(content_hash, ext);
    let filename = out_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();

    let dur = duration_sec.max(0.5);
    let count = ((dur / 2.0).ceil() as u32).clamp(4, 40);
    let cols = count.min(10);
    let rows = (count + cols - 1) / cols;
    let interval_sec = dur / count as f64;
    let fps_val = (count as f64 / dur).max(0.05);

    let meta = SpriteMeta {
        cols,
        rows,
        count,
        frame_width: 120,
        frame_height: 68,
        interval_sec,
    };

    if CacheManager::ensure_valid_file(&out_path) {
        return Ok((filename, meta));
    }

    let vf = format!(
        "fps={fps_val:.5},scale=120:68:force_original_aspect_ratio=increase,crop=120:68,tile={cols}x{rows}"
    );

    let mut cmd = silent_tokio_command(&bins.ffmpeg, true);
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-threads",
        "2",
        "-i",
    ])
    .arg(source_path)
    .args(["-vf", &vf, "-frames:v", "1"]);

    if ext == "webp" {
        cmd.args(["-c:v", "libwebp", "-quality", "68"]);
    } else {
        cmd.args(["-q:v", "6"]);
    }

    let status = cmd.arg(&out_path).status().await?;
    if !status.success() {
        // Fallback single-frame thumbnail if duration is too short for tile
        let mut fb = silent_tokio_command(&bins.ffmpeg, true);
        fb.args(["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
            .arg(source_path)
            .args([
                "-vf",
                "scale=120:68:force_original_aspect_ratio=increase,crop=120:68",
                "-frames:v",
                "1",
            ])
            .arg(&out_path);
        let _ = fb.status().await;
        return Ok((
            filename,
            SpriteMeta {
                cols: 1,
                rows: 1,
                count: 1,
                frame_width: 120,
                frame_height: 68,
                interval_sec: dur,
            },
        ));
    }

    Ok((filename, meta))
}
