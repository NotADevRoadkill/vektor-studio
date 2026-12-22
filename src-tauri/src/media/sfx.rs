use crate::error::{VektorError, VektorResult};
use crate::ffmpeg::locator::silent_tokio_command;
use crate::ffmpeg::FfmpegBinaries;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SfxAsset {
    pub id: String,
    pub name: String,
    pub category: String, // "builtin" | "custom"
    pub path: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BgmAsset {
    pub id: String,
    pub name: String,
    pub mood: String,
    pub bpm: u32,
    pub category: String, // "builtin" | "custom"
    pub path: String,
    pub duration_sec: f64,
}

struct BuiltinSfxSpec {
    id: &'static str,
    name: &'static str,
    duration_sec: f64,
    filter_expr: &'static str,
}

struct BuiltinBgmSpec {
    id: &'static str,
    name: &'static str,
    mood: &'static str,
    bpm: u32,
    duration_sec: f64,
    filter_expr: &'static str,
}

const SFX_SCHEMA_VERSION: &str = "v2";

const BUILTIN_SFX: &[BuiltinSfxSpec] = &[
    BuiltinSfxSpec {
        id: "vine-boom",
        name: "Vine Boom",
        duration_sec: 1.15,
        filter_expr: "aevalsrc='0.92*sin(2*PI*(92*exp(-3.4*t)+34)*t)*exp(-3.2*t)+0.35*sin(2*PI*55*t)*exp(-4.5*t)':s=48000:d=1.15,lowpass=f=240,alimiter=limit=0.95",
    },
    BuiltinSfxSpec {
        id: "sub-thud",
        name: "Dry Sub Thud",
        duration_sec: 0.42,
        filter_expr: "aevalsrc='0.95*sin(2*PI*(78*exp(-11*t)+36)*t)*exp(-9.5*t)':s=48000:d=0.42,lowpass=f=180,alimiter=limit=0.95",
    },
    BuiltinSfxSpec {
        id: "bass-drop",
        name: "Bass Drop",
        duration_sec: 1.4,
        filter_expr: "aevalsrc='0.95*sin(2*PI*(110*exp(-2.2*t)+28)*t)*exp(-2.1*t)':s=48000:d=1.4,lowpass=f=180,alimiter=limit=0.95",
    },
    BuiltinSfxSpec {
        id: "horror-sting",
        name: "Horror Sting",
        duration_sec: 1.35,
        filter_expr: "aevalsrc='(0.42*sin(2*PI*440*t)+0.38*sin(2*PI*466.16*t)+0.28*sin(2*PI*932.3*t)+0.25*sin(2*PI*110*t))*min(1,t*18)*exp(-2.1*t)':s=48000:d=1.35,highpass=f=80,alimiter=limit=0.94",
    },
    BuiltinSfxSpec {
        id: "camera-shutter",
        name: "Camera Shutter",
        duration_sec: 0.24,
        filter_expr: "anoisesrc=color=white:r=48000:d=0.24:a=0.9,bandpass=f=2600:w=2200,aeval='val(0)*(exp(-85*t)+0.7*if(gt(t,0.065),exp(-95*(t-0.065)),0))':c=mono",
    },
    BuiltinSfxSpec {
        id: "record-stop",
        name: "Record Stop",
        duration_sec: 0.58,
        filter_expr: "aevalsrc='(0.60*sin(2*PI*(240*exp(-4.8*t)+40)*t)+0.28*sin(2*PI*(480*exp(-4.8*t)+80)*t))*exp(-3.4*t)':s=48000:d=0.58,lowpass=f=2400,alimiter=limit=0.92",
    },
    BuiltinSfxSpec {
        id: "record-scratch",
        name: "Record Scratch",
        duration_sec: 0.42,
        filter_expr: "aevalsrc='0.72*sin(2*PI*(420+320*sin(2*PI*18*t))*t)*exp(-4.5*t)':s=48000:d=0.42,highpass=f=320",
    },
    BuiltinSfxSpec {
        id: "cricket-silence",
        name: "Cricket Silence",
        duration_sec: 1.5,
        filter_expr: "aevalsrc='0.36*sin(2*PI*4200*t)*(0.5+0.5*sin(2*PI*38*t))*(between(t,0.05,0.28)+between(t,0.52,0.75)+between(t,1.00,1.24))':s=48000:d=1.5,bandpass=f=4200:w=900",
    },
    BuiltinSfxSpec {
        id: "dramatic-slap",
        name: "Dramatic Slap",
        duration_sec: 0.34,
        filter_expr: "anoisesrc=color=pink:r=48000:d=0.34:a=0.95,highpass=f=650,aeval='val(0)*exp(-22*t)':c=mono,alimiter=limit=0.95",
    },
    BuiltinSfxSpec {
        id: "subtle-swoosh",
        name: "Subtle Swoosh",
        duration_sec: 0.38,
        filter_expr: "anoisesrc=color=pink:r=48000:d=0.38:a=0.55,bandpass=f=1100:w=700,afade=t=in:st=0:d=0.11,afade=t=out:st=0.16:d=0.22",
    },
    BuiltinSfxSpec {
        id: "whoosh",
        name: "Fast Whoosh",
        duration_sec: 0.48,
        filter_expr: "anoisesrc=color=pink:r=48000:d=0.48:a=0.75,bandpass=f=750:w=550,afade=t=in:st=0:d=0.14,afade=t=out:st=0.22:d=0.26",
    },
    BuiltinSfxSpec {
        id: "pop-click",
        name: "Pop Click",
        duration_sec: 0.14,
        filter_expr: "aevalsrc='0.85*sin(2*PI*(620*exp(-24*t)+180)*t)*exp(-26*t)':s=48000:d=0.14",
    },
    BuiltinSfxSpec {
        id: "ding",
        name: "Bell Ding",
        duration_sec: 0.75,
        filter_expr: "aevalsrc='(0.65*sin(2*PI*1318*t)+0.25*sin(2*PI*2636*t)+0.12*sin(2*PI*3954*t))*exp(-5.2*t)':s=48000:d=0.75",
    },
    BuiltinSfxSpec {
        id: "bleep-censor",
        name: "Censor Bleep",
        duration_sec: 0.45,
        filter_expr: "aevalsrc='0.55*sin(2*PI*1000*t)':s=48000:d=0.45,afade=t=in:st=0:d=0.015,afade=t=out:st=0.42:d=0.03",
    },
    BuiltinSfxSpec {
        id: "tension-swell",
        name: "Cinematic Tension Swell",
        duration_sec: 1.4,
        filter_expr: "aevalsrc='(0.48*sin(2*PI*(55+28*t)*t)+0.30*sin(2*PI*(110+56*t)*t)+0.18*sin(2*PI*(165+84*t)*t))*pow(t/1.4,1.6)':s=48000:d=1.4,lowpass=f=900,afade=t=out:st=1.32:d=0.08",
    },
    BuiltinSfxSpec {
        id: "riser",
        name: "Tension Riser (Sub Swell)",
        duration_sec: 1.25,
        filter_expr: "aevalsrc='(0.46*sin(2*PI*(62+32*t)*t)+0.28*sin(2*PI*(124+64*t)*t)+0.16*sin(2*PI*(186+96*t)*t))*pow(t/1.25,1.5)':s=48000:d=1.25,lowpass=f=950,afade=t=out:st=1.18:d=0.07",
    },
    BuiltinSfxSpec {
        id: "slide-whistle",
        name: "Cartoon Slide Whistle",
        duration_sec: 0.85,
        filter_expr: "aevalsrc='0.52*sin(2*PI*(320+920*t*t)*t)*(t/0.85)':s=48000:d=0.85,afade=t=out:st=0.78:d=0.07",
    },
    BuiltinSfxSpec {
        id: "glitch-zap",
        name: "Glitch Zap",
        duration_sec: 0.28,
        filter_expr: "aevalsrc='0.68*sin(2*PI*(180+1400*mod(t*22,1))*t)*exp(-10*t)':s=48000:d=0.28,highpass=f=240,alimiter=limit=0.92",
    },
    BuiltinSfxSpec {
        id: "bruh-horn",
        name: "Dramatic Low Horn",
        duration_sec: 1.1,
        filter_expr: "aevalsrc='(0.55*sin(2*PI*73.4*t)+0.35*sin(2*PI*146.8*t)+0.25*sin(2*PI*220.2*t)+0.15*sin(2*PI*293.6*t))*min(1,t*25)*exp(-2.0*t)':s=48000:d=1.1,lowpass=f=680,alimiter=limit=0.94",
    },
];

const BUILTIN_BGM: &[BuiltinBgmSpec] = &[
    BuiltinBgmSpec {
        id: "cheeky-indo-meme",
        name: "Cheeky Indo Meme",
        mood: "playful",
        bpm: 120,
        duration_sec: 16.0,
        // Bouncy C-major/A-minor comedic bass + playful staccato marimba plucks at 120 BPM (0.25s 8th notes)
        filter_expr: "aevalsrc='0.28*sin(2*PI*(130.81+32.7*lt(mod(t,2),1)+16.35*gt(mod(t,4),3))*t)*exp(-6*mod(t,0.5))+0.22*sin(2*PI*(523.25+64.0*floor(mod(t*4,4)))*t)*exp(-14*mod(t,0.25))+0.12*sin(2*PI*783.99*t)*exp(-18*mod(t+0.125,0.5))':s=48000:d=16,lowpass=f=3600,afade=t=in:st=0:d=0.05,afade=t=out:st=15.92:d=0.08,alimiter=limit=0.9",
    },
    BuiltinBgmSpec {
        id: "tense-chase",
        name: "Tense Horror Chase",
        mood: "horror",
        bpm: 140,
        duration_sec: 16.0,
        // Driving minor sub-pulse + dissonant tremolo + heartbeat thump
        filter_expr: "aevalsrc='0.36*sin(2*PI*(55.0+3.27*gt(mod(t,4),2))*t)*exp(-8*mod(t,0.2143))+0.18*sin(2*PI*220*t)*sin(2*PI*7*t)*0.5+0.14*sin(2*PI*233.08*t)*(0.5+0.5*sin(2*PI*3.5*t))':s=48000:d=16,lowpass=f=1800,afade=t=in:st=0:d=0.05,afade=t=out:st=15.92:d=0.08,alimiter=limit=0.9",
    },
    BuiltinBgmSpec {
        id: "deadpan-elevator",
        name: "Deadpan Elevator",
        mood: "deadpan",
        bpm: 104,
        duration_sec: 16.0,
        // Warm smooth bossa electric piano chords (Cmaj7 -> Am7 -> Dm7 -> G7)
        filter_expr: "aevalsrc='(0.18*sin(2*PI*261.63*t)+0.14*sin(2*PI*329.63*t)+0.12*sin(2*PI*392.0*t)+0.10*sin(2*PI*493.88*t))*(0.55+0.45*exp(-5*mod(t,0.5769)))+0.20*sin(2*PI*130.81*t)*exp(-6*mod(t,1.1538))':s=48000:d=16,lowpass=f=2400,afade=t=in:st=0:d=0.08,afade=t=out:st=15.90:d=0.10,alimiter=limit=0.88",
    },
    BuiltinBgmSpec {
        id: "sad-violin",
        name: "Sad Dramatic Strings",
        mood: "sad",
        bpm: 72,
        duration_sec: 16.0,
        // Slow melancholic A-minor string pad with subtle vibrato
        filter_expr: "aevalsrc='(0.24*sin(2*PI*(220.0+2.4*sin(2*PI*5.2*t))*t)+0.18*sin(2*PI*(261.63+2.8*sin(2*PI*5.0*t))*t)+0.14*sin(2*PI*(329.63+3.0*sin(2*PI*5.4*t))*t)+0.12*sin(2*PI*110.0*t))*(0.7+0.3*sin(2*PI*0.125*t))':s=48000:d=16,lowpass=f=2100,afade=t=in:st=0:d=0.2,afade=t=out:st=15.75:d=0.25,alimiter=limit=0.88",
    },
    BuiltinBgmSpec {
        id: "chill-lofi",
        name: "Chill Lo-Fi Bed",
        mood: "chill",
        bpm: 84,
        duration_sec: 16.0,
        // Warm soft lo-fi Rhodes seventh chord + gentle mellow kick pulse
        filter_expr: "aevalsrc='(0.17*sin(2*PI*196.0*t)+0.14*sin(2*PI*246.94*t)+0.12*sin(2*PI*293.66*t)+0.10*sin(2*PI*349.23*t))*(0.65+0.35*exp(-3*mod(t,1.4286)))+0.26*sin(2*PI*(68*exp(-14*mod(t,0.7143))+38)*mod(t,0.7143))*exp(-10*mod(t,0.7143))':s=48000:d=16,lowpass=f=1900,afade=t=in:st=0:d=0.08,afade=t=out:st=15.90:d=0.10,alimiter=limit=0.88",
    },
];

pub fn sfx_root_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("com.vektor.studio").join("sfx");
    }
    std::env::temp_dir().join("vektor_sfx")
}

pub fn bgm_root_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("com.vektor.studio").join("bgm");
    }
    std::env::temp_dir().join("vektor_bgm")
}

/// Ensures built-in procedural SFX WAV files exist (19 curated meme/gaming SFX, synthesized in parallel)
/// and returns both built-in and user-dropped custom SFX from `%LOCALAPPDATA%\com.vektor.studio\sfx\custom\`.
pub async fn ensure_and_list_sfx(bins: &FfmpegBinaries) -> VektorResult<Vec<SfxAsset>> {
    let root = sfx_root_dir();
    let builtin_dir = root.join("builtin");
    let custom_dir = root.join("custom");
    tokio::fs::create_dir_all(&builtin_dir).await?;
    tokio::fs::create_dir_all(&custom_dir).await?;

    // Refresh riser.wav if upgrading from v1 (replaces old slide-whistle riser with clean tension swell)
    let version_stamp = builtin_dir.join(".schema_version");
    let current_ver = tokio::fs::read_to_string(&version_stamp).await.unwrap_or_default();
    if current_ver.trim() != SFX_SCHEMA_VERSION {
        let _ = tokio::fs::remove_file(builtin_dir.join("riser.wav")).await;
        let _ = tokio::fs::write(&version_stamp, SFX_SCHEMA_VERSION).await;
    }

    let mut assets = Vec::with_capacity(BUILTIN_SFX.len() + 8);
    let mut to_synth: Vec<(&BuiltinSfxSpec, PathBuf)> = Vec::new();

    for spec in BUILTIN_SFX {
        let wav_path = builtin_dir.join(format!("{}.wav", spec.id));
        if !wav_path.is_file() || std::fs::metadata(&wav_path).map(|m| m.len()).unwrap_or(0) < 128 {
            to_synth.push((spec, wav_path.clone()));
        }
        assets.push(SfxAsset {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            category: "builtin".to_string(),
            path: wav_path.to_string_lossy().to_string(),
            duration_sec: spec.duration_sec,
        });
    }

    // Synthesize any missing SFX in parallel (4-way cap for Ryzen 3 5300U)
    for chunk in to_synth.chunks(4) {
        let mut futs = Vec::with_capacity(chunk.len());
        for (spec, wav_path) in chunk {
            let ffmpeg = bins.ffmpeg.clone();
            let expr = spec.filter_expr;
            let id = spec.id;
            let out_p = wav_path.clone();
            futs.push(tokio::spawn(async move {
                let status = silent_tokio_command(&ffmpeg, false)
                    .args([
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-f",
                        "lavfi",
                        "-i",
                        expr,
                        "-ac",
                        "2",
                        "-ar",
                        "48000",
                        "-c:a",
                        "pcm_s16le",
                    ])
                    .arg(&out_p)
                    .status()
                    .await?;
                if !status.success() {
                    return Err(VektorError::ExportFailed(format!(
                        "Failed to synthesize SFX {id}"
                    )));
                }
                Ok(())
            }));
        }
        for h in futs {
            h.await.map_err(|e| VektorError::Internal(e.to_string()))??;
        }
    }

    if let Ok(mut entries) = tokio::fs::read_dir(&custom_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if !matches!(ext.as_str(), "wav" | "mp3" | "ogg" | "m4a" | "flac" | "aac") {
                continue;
            }
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Custom SFX")
                .to_string();
            assets.push(SfxAsset {
                id: format!("custom_{}", stem.to_lowercase().replace(' ', "_")),
                name: stem,
                category: "custom".to_string(),
                path: p.to_string_lossy().to_string(),
                duration_sec: 1.5,
            });
        }
    }

    Ok(assets)
}

/// Ensures built-in loopable royalty-free BGM beds exist (synthesized once via bundled FFmpeg)
/// and returns both built-in and user custom BGM from `%LOCALAPPDATA%\com.vektor.studio\bgm\custom\`.
pub async fn ensure_and_list_bgm(bins: &FfmpegBinaries) -> VektorResult<Vec<BgmAsset>> {
    let root = bgm_root_dir();
    let builtin_dir = root.join("builtin");
    let custom_dir = root.join("custom");
    tokio::fs::create_dir_all(&builtin_dir).await?;
    tokio::fs::create_dir_all(&custom_dir).await?;

    let mut assets = Vec::with_capacity(BUILTIN_BGM.len() + 4);
    let mut to_synth: Vec<(&BuiltinBgmSpec, PathBuf)> = Vec::new();

    for spec in BUILTIN_BGM {
        let wav_path = builtin_dir.join(format!("{}.wav", spec.id));
        if !wav_path.is_file() || std::fs::metadata(&wav_path).map(|m| m.len()).unwrap_or(0) < 1024 {
            to_synth.push((spec, wav_path.clone()));
        }
        assets.push(BgmAsset {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            mood: spec.mood.to_string(),
            bpm: spec.bpm,
            category: "builtin".to_string(),
            path: wav_path.to_string_lossy().to_string(),
            duration_sec: spec.duration_sec,
        });
    }

    for chunk in to_synth.chunks(2) {
        let mut futs = Vec::with_capacity(chunk.len());
        for (spec, wav_path) in chunk {
            let ffmpeg = bins.ffmpeg.clone();
            let expr = spec.filter_expr;
            let id = spec.id;
            let out_p = wav_path.clone();
            futs.push(tokio::spawn(async move {
                let status = silent_tokio_command(&ffmpeg, false)
                    .args([
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-f",
                        "lavfi",
                        "-i",
                        expr,
                        "-ac",
                        "2",
                        "-ar",
                        "48000",
                        "-c:a",
                        "pcm_s16le",
                    ])
                    .arg(&out_p)
                    .status()
                    .await?;
                if !status.success() {
                    return Err(VektorError::ExportFailed(format!(
                        "Failed to synthesize BGM {id}"
                    )));
                }
                Ok(())
            }));
        }
        for h in futs {
            h.await.map_err(|e| VektorError::Internal(e.to_string()))??;
        }
    }

    if let Ok(mut entries) = tokio::fs::read_dir(&custom_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if !matches!(ext.as_str(), "wav" | "mp3" | "ogg" | "m4a" | "flac" | "aac") {
                continue;
            }
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Custom BGM")
                .to_string();
            assets.push(BgmAsset {
                id: format!("custom_{}", stem.to_lowercase().replace(' ', "_")),
                name: stem,
                mood: "custom".to_string(),
                bpm: 120,
                category: "custom".to_string(),
                path: p.to_string_lossy().to_string(),
                duration_sec: 16.0,
            });
        }
    }

    Ok(assets)
}

pub fn custom_sfx_dir() -> PathBuf {
    let dir = sfx_root_dir().join("custom");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn custom_bgm_dir() -> PathBuf {
    let dir = bgm_root_dir().join("custom");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn is_valid_wav(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.len() > 1000).unwrap_or(false)
}
