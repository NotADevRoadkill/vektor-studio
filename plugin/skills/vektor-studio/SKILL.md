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
   - Use **`vektor_apply_timeline`** (`mode: "replace" | "patch"`) to author or revise entire multi-track timelines in **1 schema-validated atomic MCP call** (auto-resolving `mediaPath`/`mediaName → mediaId`, checking overlaps/bounds, running the caption & safe-zone linter, and hot-reloading `vektor.exe`).
   - Use `vektor_create_project` / `vektor_set_sequence` (`16:9`, `9:16`, `1:1`, `4:5`, `backgroundFill: "black" | "blur"`) and `vektor_inspect_project` / `vektor_probe_media`.
2. **Native Split-Screen, Viewport Masking & Kinetic Motion**:
   - Use **`vektor_setup_splitscreen`** to build crisp `9:16` streamer split-screens (`V1` facecam + `V2` 1:1 native gameplay + `V3` gold seam divider) directly from a **single** 1440p/1080p file via per-clip pure-YUV `viewportMask: { x, y, w, h }` — zero intermediate pre-crop MP4s and 1 shared D3D11VA hardware decode!
   - Use `shakeMode: "impact-burst"` for snappy 150ms comedic jolts and `easing: "easeOutBack"` for single-pair overshoot punch-zooms (`0.72 → 1.06 → 1.00`).
3. **Native 2×-Supersampled Graphics (`vektor_add_graphic`)**:
   - Use `vektor_add_graphic` instead of external Python Pillow scripts:
     - **`pill-badge`**: multi-color rounded hook/timecard pills with glow and `easeOutBack` pop-in.
     - **`freeze-callout`**: radial spotlight vignette + glowing oval ring + directional arrow + dark accent card (cached 2× PNG on export and interactively draggable live in `vektor.exe`).
     - **`seam-divider`**: clean colored split seam with soft shadow.
   - Transparent RGBA `.png` overlays preserve `yuva420p` alpha natively at `opacity: 1.0`.
4. **Fast Beat Analysis, Curated SFX/BGM & Captions**:
   - Call **`vektor_analyze_beats`** (`< 2s`, `< 50 MB` RAM) to locate exact `±25ms` between-word RMS cut valleys and scream peaks before cutting.
   - Use 19 curated built-in SFX (`vektor_list_sfx` / `vektor_add_sfx`) and 5 loopable royalty-free BGM beds (`vektor_list_bgm` / `vektor_add_bgm` with `autoSilenceDrop: true` on `A1` to hard-mute BGM 30ms before every Vine Boom / Bass Drop / Record Scratch on `A2`!).
   - Single-pass `libass` word-level captions (`vektor_set_captions` / `vektor_auto_caption`) automatically run the built-in **Caption Legibility & Safe-Zone Linter** (`SHORT_CUE`, `CAPTION_OVERLAP`, `PILL_CAPTION_OVERLAP`, `MID_WORD_CUT`, `SAFE_ZONE_INTRUSION`).
5. **Hardware Render, Audit Profile & Live Preview**:
   - Call `vektor_render_project` (`codec: "h264_amf"`, `qualityQp: 18–20`, `mode: "smart"`). Pass `alsoExportAuditPath` (or `profile: "audit"`) to produce a `< 15 MB` `720×1280 @ 30fps` `-c:a copy` QC copy in one call, and optional `drawSafeZones: true` for TikTok/Shorts safe-zone QA verification.
   - Call `vektor_open_in_app` to load or hot-reload the editable `.vektor` project live in `vektor.exe` (automatically uses lightweight `<=30fps` proxies on Vega 6).
   - **Ryzen 3 5300U + Vega 6 Guardrail**: `vektor_download_section` blocks AV1 (`399`/`400`) automatically, preferring VP9 (`308`) / H.264 (`299`) for D3D11VA hardware decode.
