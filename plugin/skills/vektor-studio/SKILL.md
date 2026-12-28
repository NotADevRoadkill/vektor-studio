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
   - Use **`vektor_apply_timeline`** (`mode: "replace" | "patch"`) to author or revise entire multi-track timelines in **1 schema-validated atomic MCP call** (auto-resolving `mediaPath`/`mediaName → mediaId`, auto-re-probing modified files on disk, pruning stale unreferenced `media[]` on `mode: "replace"`, optionally resolving clip `onWord` + `offsetSec` from `timingsJsonPath` — supporting both flat `words[]` and nested `scenes[].words` with scene-relative `startSec` — checking overlaps/bounds, running the caption & 9:16/16:9 safe-zone linter, and hot-reloading `vektor.exe`).
   - Use `vektor_create_project` / `vektor_set_sequence` (`16:9`, `9:16`, `1:1`, `4:5`, `backgroundFill: "black" | "blur"`) and `vektor_inspect_project` / `vektor_probe_media` (accepts `mediaPath` or `filePath`).
2. **Sub-Pixel Smooth Transforms (`kenBurns`), Infinite Stills & Same-Track `V2+` Cross-Dissolves**:
   - **True Floating-Point Sub-Pixel Motion (`kenBurns`)**: Set `kenBurns: { enabled: true, startScale: 1.0, endScale: 1.04, panX: 0, panY: 0, easing: "easeInOut" }` on any image or video clip (or animate `scale`/`x`/`y` keyframes). The Rust export engine evaluates true 64-bit floating-point separable 4-tap Catmull-Rom cubic warps cached in `vektor_cache/motion/` — **zero integer-rounded edge jitter** on slow 1080p60 zooms!
   - **Infinite Static Image Duration & Identity Fast-Path**: Static image clips (`kind: "image"`) have infinite duration (`tpad=stop_mode=clone:stop=-1`, `sourceDurationSec: 86400`) so stills held `> 5s` (e.g., 12s+ visual essay plates) never flash or loop-glitch at `5.0s`/`10.0s`. Full-frame `V2+` plates matching sequence resolution at `scale=1, x=0, y=0` automatically hit the identity-transform fast-path (skipping redundant per-frame CPU scaling).
   - **Proper Same-Track `V2+` Cross-Dissolves**: Adjacent or overlapping full-screen plates on `V2`+ with `transitionOut`/`transitionIn: { kind: "cross-dissolve", durationSec }` automatically compile through FFmpeg `xfade` BEFORE compositing over `V1` — **0% `V1` bleed-through** at the 50% midpoint!
   - **Non-Destructive FX Track & Strict Layer Isolation**: Place localized FX clips (`kind: "effect"` on `FX1` / `kind: "fx"` track, or inline `effects[]` on a clip) with built-in presets: **`impact-burst`**, **`punch-zoom`**, **`rgb-glitch`**, **`vhs-scanline`**, and **`hard-blackout`** — no clip splitting required! `V1` transforms (`scale`, `shake`, `FX1`) apply strictly to `V1` (`order <= 0`) BEFORE `V2`/`V3` overlays are composited at native `1.0` scale.
   - Use **`vektor_setup_splitscreen`** to build crisp `9:16` streamer split-screens (`V1` facecam + `V2` 1:1 native gameplay + `V3` gold seam divider) directly from a **single** 1440p/1080p file via per-clip pure-YUV `viewportMask: { x, y, w, h }`.
   - Use `shakeMode: "impact-burst"` for snappy 150ms comedic jolts and `easing: "easeOutBack"` for single-pair overshoot punch-zooms (`0.72 → 1.06 → 1.00`).
3. **Native 2×-Supersampled Graphics (`vektor_add_graphic`)**:
   - Use `vektor_add_graphic` instead of external Python Pillow scripts:
     - **`pill-badge`**: multi-color rounded hook/timecard pills with glow and `easeOutBack` pop-in.
     - **`lower-third-pill`**: 16:9 YouTube-safe static lower-third card (`title`, `subtitle`, `accentColor`, `anchor: "bottom-left" | "bottom-center"`, default `bottomMarginPx: 112` @ 1080p — safely above YouTube's 90px bottom scrubber bar!).
     - **`freeze-callout`**: radial spotlight vignette + glowing oval ring + directional arrow + dark accent card (cached 2× PNG on export and interactively draggable live in `vektor.exe`).
     - **`seam-divider`**: clean colored split seam with soft shadow.
   - Transparent RGBA `.png` overlays preserve `yuva420p` alpha natively at `opacity: 1.0`.
4. **Offline 2D Motion Tracking (`vektor_track_motion`)**:
   - Use **`vektor_track_motion`** (`mode: "hand" | "face" | "box"`) to lock image, video, text, or graphic overlays onto pointing fingertips/palms, faces/foreheads, or arbitrary regions (`initBox: [x,y,w,h]`) and bake smooth, editable `x`/`y` (and optional `scale`) keyframes directly onto `targetClipId` (**zero extra playback or `h264_amf` render cost**).
   - **Laptop-tuned defaults** (Ryzen 3 5300U / 8 GB RAM): `sampleFps: 15`, `maxHeight: 480` (auto-capped to `240p` for BlazeFace and `288p` for OpenCV CSRT), One-Euro filter (`smoothing: "medium"`), and RDP decimation (`rdpEpsilon: 0.004`) — typically **~2–3s** and **< 150 MB peak RAM** for a 5s clip.
   - **Video-essay pointing workflow**: place a PNG card/badge or title on `V2`/`T1` overlapping the talking-head clip on `V1`, then call `vektor_track_motion` with `mode: "hand"`, `landmark: "index_tip"`, `offset: [0, -0.15]` (floats above fingertip), `clampToSafeZone: true`. Requires `scripts/setup-tracking-tools.ps1` (isolated `tools/.venv-track`).
5. **Dialogue Cleanup, Fast Beat Analysis, Curated SFX/BGM & Atomic Captions**:
   - Call **`vektor_clean_dialogue`** on raw voiceover/narration files before assembly: executes a crash-safe **3-pass isolated pipeline** (Pass 1: 48 kHz WAV decode + optional `adeclick`; Pass 2: **isolated** `arnndn` neural denoiser using `bd.rnnn`/`sh.rnnn` at consonant-safe default `mix: 0.68`, preventing Windows FFmpeg exit `3221225477` crashes when chaining `arnndn`; Pass 3: `highpass=80Hz` + toggleable room de-box `-3 dB @ 380 Hz` + vocal presence `+3 dB @ 3.6 kHz` + limiter + optional 2-pass `loudnorm` / video remux).
   - Call **`vektor_analyze_beats`** (`< 2s`, `< 50 MB` RAM) to locate exact `±25ms` between-word RMS cut valleys and scream peaks before cutting.
   - Use 19 curated built-in SFX (`vektor_list_sfx` / `vektor_add_sfx`) and 5 loopable royalty-free BGM beds (`vektor_list_bgm` / `vektor_add_bgm` with `autoSilenceDrop: true` on `A1` to hard-mute BGM 30ms before every Vine Boom / Bass Drop / Record Scratch on `A2`!).
   - Single-pass `libass` word-level captions (`vektor_set_captions` / `vektor_auto_caption`) include an **atomic pair grouper** (never splitting `"2 AM"`, `"3 AM"`, `"Room 404"`, `"Door 404"`, `"Key 404"` across caption pills or line wraps) and run the built-in **Caption Legibility & Safe-Zone Linter** (enforcing 9:16 TikTok/Shorts UI rails AND 16:9 YouTube `bottom >= 90px` scrubber clearance).
6. **Zero-Drift Async Broadcast Render, Preflight QC & Contact Sheets**:
   - Call **`vektor_render_project`** (`codec: "h264_amf"`, `qualityQp: 18–20`, `mode: "smart" | "full"`):
     - **Async Long-Form Renders**: For timelines `> 2 minutes` (e.g., 5–15 min YouTube essays), pass **`async: true`** to receive `{ jobId, tempPath, state: "running" }` immediately (zero MCP timeout risk!) and poll progress/FPS/ETA via **`vektor_render_status({ jobId })`** (or cancel cleanly with `cancel: true`, which kills the full `bench_project.exe` + `ffmpeg.exe` process tree and deletes temp artifacts).
     - **Direct CLI Escape Hatch**: For ultra-long standalone batch renders outside MCP, invoke `src-tauri\target\release\bench_project.exe <project.vektor> <output.mp4> h264_amf 18 smart --audio-mode loudnorm` directly (uses identical atomic temp-file replacement, frame verification, and `kill_on_drop` cleanup).
     - **Atomic Output Replacement**: Renders write to a temporary file and atomically replace `outputPath` ONLY after exit code `0` and frame verification, so existing masters are never corrupted on cancellation or timeout.
     - **Aspect-Aware `audit` Profile**: `profile: "audit"` and `alsoExportAuditPath` preserve sequence aspect ratio (`1280×720` for 16:9, `720×1280` for 9:16, `720×720` for 1:1, proportional even dims otherwise) at `30fps`.
     - Exact integer-frame CFR math + keyframe-backed `sourceInSec` seek + broadcast-compliant `yuv420p` + `High` profile (`level 4.0`) + full `bt709/bt709/bt709/tv` VUI on both `h264_amf` and `libx264`.
     - `audioMode: "passthrough"` (default `-c:a copy` when untouched), `"encode"`, or `"loudnorm"` (2-pass EBU R128 `I=-14.0, TP=-1.5, LRA=7, 256k AAC 48kHz stereo`) + optional `loopSafeFadeMs` (e.g. `45` for click-free loops).
     - Returns post-mux `bytes`, `durationSec`, `nbFrames`, `colorSpace`, `lufs`, and `truePeakDbtp`, and optionally syncs them into `qa_report.json` (`syncQaReportPath`) and `POSTING_KIT.md` (`syncPostingKitPath`).
   - Call **`vektor_preflight_qc`** (`~3–6s`, `< 150 MB` streaming RAM) for a deterministic broadcast/audio/sync/visual QC gate using an **O(1)-memory streaming `ebur128` parser** (accurately parses final `Summary:` LUFS/LRA/True Peak on 3+ min and multi-hour videos with zero truncation) and aspect-aware luma sampling.
   - Call **`vektor_contact_sheet`** (`~1.5–2.5s`) to generate ONE labeled JPEG grid (`f=N | T.TTs | lum=Y`) with aspect-aware `drawSafeZones: true` (9:16 TikTok/Shorts rails OR 16:9 YouTube 90px bottom scrubber red danger band + 5%/10% safe boxes).
   - Call `vektor_open_in_app` to load or hot-reload the editable `.vektor` project live in `vektor.exe`.
   - **Ryzen 3 5300U + Vega 6 Guardrail**: `vektor_download_section` blocks AV1 (`399`/`400`) automatically, preferring VP9 (`308`) / H.264 (`299`) for D3D11VA hardware decode.
7. **v0.6.0 2.5D/3D Compositing, Curves, AI Cutout & Live Co-Editing**:
   - **2.5D Space & `.glb`/`.gltf` 3D Models**: Animate `z`, `rotX`, `rotY`, `perspectiveFov`, `backfaceCull`, and `motionBlur` via `vektor_update_clip` / `vektor_set_keyframes` (with cubic `bezier` handles), or insert 3D models via **`vektor_add_3d_model`** (`studio`/`dramatic`/`neon`/`flat` lighting). Exported headlessly via native Rust `wgpu` with exact WebGL2/Three.js parity.
   - **Creator Automation & Cutout**: Use **`vektor_apply_preset`** for saved motion presets, **`vektor_auto_reframe`** for face-tracked 16:9 → 9:16 conversion, **`vektor_sync_audio`** for `<25ms` `VKPK` cross-correlation audio alignment, **`vektor_jump_cut_silences`** for one-click silence removal, **`vektor_segment_subject`** for offline AI person cutout mattes, and **`vektor_export_frame`** for graded PNG/WebP stills.
   - **Live Undo Sync**: Single-clip updates automatically push live patches to a running `vektor.exe` via `POST /api/patch-timeline` with full Undo/Redo support.
