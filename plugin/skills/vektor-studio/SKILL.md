---
name: vektor-studio
description: >-
  General-purpose video editing, compositing, color grading, motion graphics,
  long-form compilation, and AMD AMF hardware rendering using the local Vektor
  desktop editor and vektor_studio MCP server from any workspace (VideoEditor,
  VideoEssay, etc.). Use whenever the user asks to edit a video, assemble a
  timeline, add titles/captions/SFX/BGM/graphics/keyframes/LUTs, compile episodes,
  or render a .vektor project. For YouTube/Twitch streamer highlight clipping and
  viral meme Shorts QC, use the specialized viral-streamer-clips skill alongside this.
---

# Vektor Studio — General Video Editing Runbook

Use the **`vektor_studio`** MCP tools for native multi-track editing and AMD AMF GPU rendering across **any workspace**. When working outside `VideoEditor`, always pass absolute paths (`projectPath`, `outputPath`, `outputDir`) so projects and renders stay inside the active workspace.

## Core Editing Capabilities & Best Practices
1. **Project, Sequence & Transactional Batch Editing**:
   - Use **`vektor_apply_timeline`** (`mode: "replace" | "patch"`) to author or revise entire multi-track timelines in **1 schema-validated atomic MCP call** (auto-resolving `mediaPath`/`mediaName → mediaId`, auto-re-probing modified files on disk, pruning stale unreferenced `media[]` on `mode: "replace"`, optionally resolving clip `onWord` + `offsetSec` from `timingsJsonPath` — supporting both flat `words[]` and nested `scenes[].words` with scene-relative `startSec` — checking overlaps/bounds, running the caption & safe-zone linter, and hot-reloading `vektor.exe`).
   - Use `vektor_create_project` / `vektor_set_sequence` (`16:9`, `9:16`, `1:1`, `4:5`, `backgroundFill: "black" | "blur"`) and `vektor_inspect_project` / `vektor_probe_media` (accepts `mediaPath` or `filePath`).
2. **Non-Destructive FX Track & Strict Layer Isolation**:
   - Place localized FX clips (`kind: "effect"` on `FX1` / `kind: "fx"` track, or inline `effects[]` on a clip) with built-in presets: **`impact-burst`**, **`punch-zoom`**, **`rgb-glitch`**, **`vhs-scanline`**, and **`hard-blackout`** — no clip splitting required!
   - **Strict V1/V2 Transform Isolation**: `V1` transforms (`scale`, `shake`, `FX1`) apply strictly to `V1` (`order <= 0`) BEFORE `V2`/`V3` overlays (locked HUD PNGs, `RuleStamp` banners, `pill-badge`, `CinemaCaptions`) are composited at native `1.0` scale inside `SAFE_ZONE`.
   - Use **`vektor_setup_splitscreen`** to build crisp `9:16` streamer split-screens (`V1` facecam + `V2` 1:1 native gameplay + `V3` gold seam divider) directly from a **single** 1440p/1080p file via per-clip pure-YUV `viewportMask: { x, y, w, h }`.
   - Use `shakeMode: "impact-burst"` for snappy 150ms comedic jolts and `easing: "easeOutBack"` for single-pair overshoot punch-zooms (`0.72 → 1.06 → 1.00`).
3. **Native 2×-Supersampled Graphics (`vektor_add_graphic`)**:
   - Use `vektor_add_graphic` instead of external Python Pillow scripts:
     - **`pill-badge`**: multi-color rounded hook/timecard pills with glow and `easeOutBack` pop-in.
     - **`freeze-callout`**: radial spotlight vignette + glowing oval ring + directional arrow + dark accent card (cached 2× PNG on export and interactively draggable live in `vektor.exe`).
     - **`seam-divider`**: clean colored split seam with soft shadow.
   - Transparent RGBA `.png` overlays preserve `yuva420p` alpha natively at `opacity: 1.0`.
4. **Offline 2D Motion Tracking (`vektor_track_motion`)**:
   - Use **`vektor_track_motion`** (`mode: "hand" | "face" | "box"`) to lock image, video, text, or graphic overlays onto pointing fingertips/palms, faces/foreheads, or arbitrary regions (`initBox: [x,y,w,h]`) and bake smooth, editable `x`/`y` (and optional `scale`) keyframes directly onto `targetClipId` (**zero extra playback or `h264_amf` render cost**).
   - **Laptop-tuned defaults** (Ryzen 3 5300U / 8 GB RAM): `sampleFps: 15`, `maxHeight: 480` (auto-capped to `240p` for BlazeFace and `288p` for OpenCV CSRT), One-Euro filter (`smoothing: "medium"`), and RDP decimation (`rdpEpsilon: 0.004`) — typically **~2–3s** and **< 150 MB peak RAM** for a 5s clip.
   - **Video-essay pointing workflow**: place a PNG card/badge or title on `V2`/`T1` overlapping the talking-head clip on `V1`, then call `vektor_track_motion` with `mode: "hand"`, `landmark: "index_tip"`, `offset: [0, -0.15]` (floats above fingertip), `clampToSafeZone: true`. Requires `scripts/setup-tracking-tools.ps1` (isolated `tools/.venv-track`).
5. **Fast Beat Analysis, Curated SFX/BGM & Atomic Captions**:
   - Call **`vektor_analyze_beats`** (`< 2s`, `< 50 MB` RAM) to locate exact `±25ms` between-word RMS cut valleys and scream peaks before cutting.
   - Use 19 curated built-in SFX (`vektor_list_sfx` / `vektor_add_sfx`) and 5 loopable royalty-free BGM beds (`vektor_list_bgm` / `vektor_add_bgm` with `autoSilenceDrop: true` on `A1` to hard-mute BGM 30ms before every Vine Boom / Bass Drop / Record Scratch on `A2`!).
   - Single-pass `libass` word-level captions (`vektor_set_captions` / `vektor_auto_caption`) include an **atomic pair grouper** (never splitting `"2 AM"`, `"3 AM"`, `"Room 404"`, `"Door 404"`, `"Key 404"` across caption pills or line wraps) and run the built-in **Caption Legibility & Safe-Zone Linter**.
5. **Zero-Drift Broadcast Render, Preflight QC & Contact Sheets**:
   - Call **`vektor_render_project`** (`codec: "h264_amf"`, `qualityQp: 18–20`, `mode: "smart" | "full"`):
     - Exact integer-frame CFR math + keyframe-backed `sourceInSec` seek + GOP-safe `mode: "smart"` with output frame-count assertion.
     - Broadcast-compliant `yuv420p` + `High` profile (`level 4.0`) + full `bt709/bt709/bt709/tv` VUI on both `h264_amf` and `libx264`.
     - `audioMode: "passthrough"` (default `-c:a copy` when untouched — zero double-encode tax), `"encode"`, or `"loudnorm"` (2-pass EBU R128 `I=-14.0, TP=-1.5, LRA=7, 256k AAC 48kHz stereo`) + optional `loopSafeFadeMs` (e.g. `45` for click-free loops).
     - Returns post-mux `bytes`, `durationSec`, `nbFrames`, `colorSpace`, `lufs`, and `truePeakDbtp` directly in the tool JSON, and optionally syncs them directly into `qa_report.json` (`syncQaReportPath`) and `POSTING_KIT.md` (`syncPostingKitPath`).
   - Call **`vektor_preflight_qc`** (`~3–6s`, `< 150 MB` streaming RAM) for a deterministic broadcast/audio/sync/visual QC gate (`bt709Valid`, `integratedLufs`, `truePeakDbtp`, `clippedSamples`, `lrBalanceDb`, `lrDiffRmsDb`, `silenceGaps`, `eofMaxSample`, `maxAbsDriftFrames`, `blackoutTailFrames`, `hookMotionMadMean`, plus optional `syncQaReportPath` / `syncPostingKitPath`).
   - Call **`vektor_contact_sheet`** (`~1.5–2.5s`) to generate ONE labeled JPEG grid (`f=N | T.TTs | lum=Y` + optional `drawSafeZones: true`) instead of inspecting dozens of individual full-res PNGs.
   - Call `vektor_open_in_app` to load or hot-reload the editable `.vektor` project live in `vektor.exe`.
   - **Ryzen 3 5300U + Vega 6 Guardrail**: `vektor_download_section` blocks AV1 (`399`/`400`) automatically, preferring VP9 (`308`) / H.264 (`299`) for D3D11VA hardware decode.
