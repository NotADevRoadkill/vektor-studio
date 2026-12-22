---
name: viral-streamer-clips
description: >-
  Specialized end-to-end workflow for turning YouTube/Twitch streams (especially
  Indonesian gaming/comedy streamers) into high-retention 9:16 viral Shorts and
  TikToks using Vektor Studio, original-audio 1440p60 VP9 section downloads,
  native single-source split-screen, 2x declarative graphic callouts, fast RMS
  beat cutting, and an iterative >= 85/100 zero-context Indonesian clip-watcher
  QC loop. Use whenever the user asks to clip a stream or VOD, find funny stream
  highlights, or make viral/meme gaming Shorts.
---

# Viral Streamer Clipping & QC Runbook

Builds on **`vektor-studio`** with proven high-retention techniques validated from `40/100 → 87/100` on live Indonesian YouTube streams — now executed natively inside Vektor with zero manual Pillow, pre-crop, or FFT sync scripts.

Load both references before starting:
- [1440p Split-Screen, Meme VFX & Mix Playbook](./references/indo-streamer-clip-playbook.md)
- [Zero-Context Indonesian Clip Auditor Templates](./references/auditor-prompt-template.md)

## Pipeline Steps
1. **Find Self-Contained Comedy Highlights**: Call `vektor_fetch_vod_info` + `vektor_find_highlights` to score Most Replayed peaks + Indonesian hype slang density + audio spikes. Pick a moment with a clear setup → escalation → payoff.
2. **Download Sharp 1440p60 VP9 Section with Original Audio & Exact PTS**: Call `vektor_download_section` with `prefer1440p: true`, `audioLang: "original"` (or `"id"`), `accurateTrim: true`, and `outputDir` inside the active workspace. Vektor automatically blocks AV1 (`399`/`400`), rejects `dubbed-auto` tracks, and syncs audio to the exact first video keyframe (`<= 10ms` A/V sync, returning `actualStartVodSec`).
3. **Analyze Exact Cut Valleys & Scream Beats (`< 2s`)**:
   - Call **`vektor_analyze_beats`** on the downloaded clip (optionally passing `youtubeUrl` + `clipStartVodSec: actualStartVodSec`) to lock exact `±25ms` between-word silence valleys (preventing mid-word freeze cuts!) and scream peaks.
   - Extract key frames + compact mono MP3 (`48–64k`) and inspect via `read_file` to lock facecam bounds and catch slang accurately.
4. **Author Tight 15–22s 3-Act Short Natively in Vektor**:
   - Call **`vektor_setup_splitscreen`** (1-click single-source `V1` facecam + `V2` 1:1 native gameplay + `V3` gold seam divider with pure-YUV `viewportMask` — zero intermediate pre-crop MP4 encodes!).
   - Author the full multi-track timeline (cuts, `red-rage`/`dramatic-bw` on facecam only, `impact-burst` shake, `easeOutBack` punch-zooms, `hormozi-pop` gold split captions) in **1 validated call** via **`vektor_apply_timeline`**.
   - Add hook/timecard pills and freeze-frame meme callouts via **`vektor_add_graphic`** (`pill-badge` / `freeze-callout` — 2× supersampled cached PNGs, draggable live in `vektor.exe`).
   - Add built-in cheeky/tense BGM (`vektor_add_bgm` with `autoSilenceDrop: true` on `A1`) and curated SFX (`vektor_add_sfx` on `A2` — `vine-boom`, `sub-thud`, `horror-sting`, `camera-shutter`, `record-stop`).
   - Fix any warnings reported by the built-in **Caption Legibility & Safe-Zone Linter** (`SHORT_CUE`, `PILL_CAPTION_OVERLAP`, `MID_WORD_CUT`, `SAFE_ZONE_INTRUSION`).
5. **One-Pass Render + Audit QC Copy (`>= 85 / 100`)**:
   - Call **`vektor_render_project`** (`codec: "h264_amf"`, `qualityQp: 18`, `alsoExportAuditPath: "<scratch>/audit_clip.mp4"`) to render BOTH the `1080×1920 @ 60fps` master and the neutral `720×1280 @ 30fps` (`< 15 MB`) QC copy in one call!
   - Inspect QA frames + MP3 mix via `read_file`, open live with `vektor_open_in_app`, and run `zero-context-id-clip-auditor`.
   - If `< 85 / 100`, revise via `vektor_apply_timeline`, re-render, and message the same auditor `conversationId` via `send_message` until **`>= 85 / 100`**.
6. **Quick-Publish**: Call `vektor_publish_prep` (`regionPack: "id-gaming"` | `"id-meme"` | `"global"`, `copyToClipboard: true`).
