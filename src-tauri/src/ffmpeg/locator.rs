use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
pub const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareCapabilities {
    pub ffmpeg_version: String,
    pub ffmpeg_path: String,
    pub d3d11va: bool,
    pub dxva2: bool,
    pub h264_amf: bool,
    pub hevc_amf: bool,
    pub vpp_amf: bool,
    pub libwebp: bool,
}

#[derive(Debug, Clone)]
pub struct FfmpegBinaries {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    pub capabilities: HardwareCapabilities,
}

impl FfmpegBinaries {
    /// Discovers portable FFmpeg in bundled resources or `tools/ffmpeg` relative to cwd/exe, falling back to PATH.
    pub fn discover(extra_resource_dir: Option<PathBuf>) -> Option<Self> {
        let mut candidates: Vec<PathBuf> = Vec::new();

        if let Some(res_dir) = extra_resource_dir {
            candidates.push(res_dir.join("ffmpeg"));
            candidates.push(res_dir);
        }

        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("tools").join("ffmpeg"));
            if let Some(parent) = cwd.parent() {
                candidates.push(parent.join("tools").join("ffmpeg"));
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            let mut cur = exe.parent();
            for _ in 0..5 {
                if let Some(dir) = cur {
                    candidates.push(dir.join("tools").join("ffmpeg"));
                    candidates.push(dir.join("ffmpeg"));
                    cur = dir.parent();
                } else {
                    break;
                }
            }
        }

        let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
        let probe_name = if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" };

        for dir in candidates {
            let ff = dir.join(exe_name);
            let fp = dir.join(probe_name);
            if ff.is_file() && fp.is_file() {
                let capabilities = Self::detect_capabilities(&ff);
                return Some(Self {
                    ffmpeg: ff,
                    ffprobe: fp,
                    capabilities,
                });
            }
        }

        // PATH fallback
        let ff_path = PathBuf::from(exe_name);
        let fp_path = PathBuf::from(probe_name);
        let check = silent_command(&ff_path).arg("-version").output().ok()?;
        if check.status.success() {
            let capabilities = Self::detect_capabilities(&ff_path);
            return Some(Self {
                ffmpeg: ff_path,
                ffprobe: fp_path,
                capabilities,
            });
        }

        None
    }

    pub fn detect_capabilities(ffmpeg: &Path) -> HardwareCapabilities {
        let version_out = silent_command(ffmpeg)
            .args(["-hide_banner", "-version"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default();

        let ffmpeg_version = version_out
            .lines()
            .next()
            .unwrap_or("unknown")
            .trim()
            .to_string();

        let hwaccels_out = silent_command(ffmpeg)
            .args(["-hide_banner", "-hwaccels"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase())
            .unwrap_or_default();

        let encoders_out = silent_command(ffmpeg)
            .args(["-hide_banner", "-encoders"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase())
            .unwrap_or_default();

        let filters_out = silent_command(ffmpeg)
            .args(["-hide_banner", "-filters"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase())
            .unwrap_or_default();

        HardwareCapabilities {
            ffmpeg_version,
            ffmpeg_path: ffmpeg.to_string_lossy().to_string(),
            d3d11va: hwaccels_out.contains("d3d11va"),
            dxva2: hwaccels_out.contains("dxva2"),
            h264_amf: encoders_out.contains("h264_amf"),
            hevc_amf: encoders_out.contains("hevc_amf"),
            vpp_amf: filters_out.contains("vpp_amf"),
            libwebp: encoders_out.contains("libwebp"),
        }
    }
}

pub fn silent_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn silent_tokio_command(program: &Path, low_priority: bool) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    {
        let flags = if low_priority {
            CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS
        } else {
            CREATE_NO_WINDOW
        };
        cmd.creation_flags(flags);
    }
    cmd
}
