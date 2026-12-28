# Changelog

All notable changes to **Vektor Studio** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.6.0] — 2026-12-28

### Added

#### 2.5D Layer Space, Virtual Camera, Motion Blur & Native `wgpu` Headless Export
- **2.5D Transform & Virtual Camera**: Added per-clip `z`, `rotX`, `rotY`, `perspectiveFov`, `backfaceCull`, and `motionBlur` (`enabled`, `shutterAngle`, `samples`) to `ClipTransform` with deterministic column-major `mat4` perspective projection (`src/lib/math3d.ts` + Rust `glam::Mat4` parity in `src-tauri/src/export/render3d/camera.rs`).
- **100% 2D Backward Compatibility**: At default `z=0, rotX=0, rotY=0`, the virtual camera at $z = 1 / \tan(\text{fov}/2)$ produces bit-exact 2D equivalence with Vektor's legacy 2D compositor.
- **Interactive Viewport Controls**: Added `Alt + Drag` 3D tilt gesture directly in the viewport and a **3D Space & Motion Blur** inspector card with quick presets (`Reset 3D`, `Card Left`, `Card Right`, `Hero Tilt`).
- **Directional Shutter-Angle Motion Blur**: Added 5-tap directional shutter-angle motion blur (`u_blurVel`) in both the WebGL2 live compositor and the native Rust `wgpu` WGSL export shader.
- **Native Rust `wgpu` Headless 3D Renderer (`src-tauri/src/export/render3d/`)**: Added a headless `wgpu` v25 (DX12 → Vulkan → WARP fallback) render pipeline that exports 2.5D planes, motion blur, polygon masks, AI mattes, and `.glb`/`.gltf` 3D models into SHA-256 cached lossless RGBA `utvideo` `.mkv` intermediates (`prepare_3d_clips`) before final FFmpeg AMF compositing.

#### `.glb` / `.gltf` 3D Model Compositing
- **Lazy Three.js Viewport Renderer (`src/engine/ThreeSceneRenderer.ts`)**: Dynamic `import('three')` code-splitting (zero startup overhead for 2D projects), 4-model LRU cache, 1024px preview texture clamping, deterministic `AnimationMixer.setTime()`, 3-point lighting presets (`studio`, `dramatic`, `neon`, `flat`), and `purgeAll()` under critical memory pressure.
- **Native Rust PBR `.glb`/`.gltf` Export (`src-tauri/src/export/render3d/gltf_scene.rs`)**: Headless `gltf` v1.4 parser with node-keyframe animation, PBR lighting matching the Three.js presets, and 2048px texture clamping.
- **Media Ingestion & Inspector**: Extended file pickers, `security.rs` allowlists, `probe.rs`, and the local `axum` range server to accept `.glb` and `.gltf` assets (`model3d` clip/media kind) with a dedicated **3D Model** inspector card.

#### Speed Ramps, Cubic Bezier Curve Editor & Audio-Reactive Motion
- **Cubic Bezier Keyframe Easing & Speed Ramps (`src/lib/speedRamp.ts`)**: Added per-keyframe cubic Bezier handles (`bezier: [x1, y1, x2, y2]`) and piecewise speed-ramp time integration (`SpeedRampPoint[]`).
- **Collapsible Curve Editor (`src/components/CurveEditor.tsx`)**: Interactive SVG Bezier handle editor and speed-ramp drawer in the timeline dock with one-click presets (`Linear`, `Ease`, `Whip`, `Snap`, `Hero Ramp`, `Bullet Time`, `Hype Flash`).
- **Audio-Reactive Motion**: Beat/peak-driven clip transforms (`scale`, `y`, `x`, `rotation`, `rotX`, `rotY`, `z`, `opacity`) evaluated deterministically from cached `VKPK` audio peak files.

#### Tracked Polygon/Bezier Masks & Offline AI Subject Cutout
- **Polygon/Bezier Viewport Masks**: Interactive vertex editor in `Viewport.tsx` (click to add, drag to move, right-click to delete) rendered via offscreen mask texture (`u_maskTex`) in both WebGL2 and Rust `wgpu`.
- **AI Subject Cutout (`tools/segment_subject.py`)**: Offline MediaPipe person segmentation that generates a feathered matte video (`u_matteTex`) for placing titles, graphics, or 3D models behind a speaker without a green screen.

#### Creator Timeline, Transcript Editing & Audio Automation
- **Text-Based Transcript Editing (`src/components/TranscriptPanel.tsx`)**: Word-level transcript view with click-to-seek, word deletion ripple-cuts (`rippleDeleteRange`), and one-click **Auto Jump-Cut Silences**.
- **Compound Clips**: Pack selected multi-track clips into a reusable `compound` clip (`Ctrl+G` / timeline button) and unpack back to tracks, with automatic flattening in the Rust exporter.
- **Reusable Motion Presets**: Save, list, apply, and delete custom motion presets persisted in `%LOCALAPPDATA%\com.vektor.studio\presets\`.
- **`VKPK` Audio Sync**: Sub-25 ms cross-correlation audio alignment (`compute_vkpk_audio_sync`) for multi-cam and external mic sync.
- **Audio Volume Automation, Sidechain Ducking & Stem Separation**: Keyframed `volume` and `pan` curves with visual rubber-bands on audio clips, configurable track sidechain ducking (`duckDepthDb`, `duckAttackSec`, `duckReleaseSec`), and offline Vocal/Music stem separation (`tools/separate_stems.py`).

#### Live MCP Timeline Sync, Auto-Reframe 9:16 & Graded Still Export
- **Live MCP Co-Editing (`POST /api/patch-timeline`)**: Authenticated HTTP endpoint on the embedded `axum` server pushes live timeline patches directly into the running `vektor.exe` editor with full Undo/Redo history.
- **Auto-Reframe 9:16**: One-click vertical reframing in `TopBar` and MCP that tracks subjects and bakes smooth horizontal pan keyframes.
- **Graded Still Export**: Direct PNG/WebP frame capture (`captureStillDataUrl` + `save_still_image`) straight from the graded WebGL2 compositor.
- **MCP Server v0.6.0 (40 Tools)**: Added 7 new tools (`vektor_add_3d_model`, `vektor_apply_preset`, `vektor_auto_reframe`, `vektor_sync_audio`, `vektor_jump_cut_silences`, `vektor_segment_subject`, `vektor_export_frame`) and upgraded `vektor_update_clip` / `vektor_set_keyframes` for 3D, Bezier, speed ramps, and live Undo patching.

### Fixed
- **3D Model Compositing in FFmpeg Pipeline**: Included `"model3d"` in visual clip input preparation and parallel chunk compositing filters in `src-tauri/src/export/pipeline.rs`.
- **`VKPK` Cross-Correlation Edge Aliasing**: Enforced `min_overlap = len / 3`, overlap-weighted normalization (`sqrt(overlap / full_overlap)`), and step-2 + ±6 fine refinement in both Rust and the MCP server for accurate offset recovery.
- **Curve Editor Layout Clipping**: Switched `.studio-shell` in `src/styles/theme.css` to a flex-column layout with locked `.topbar` and `.timeline-dock` heights so opening `CurveEditor` never clips `TimelineCanvas`.
- **`wgpu` Windows Crate Alignment**: Upgraded to `wgpu = "25"` to align `windows 0.58.0` across `gpu-allocator` and `wgpu-hal` with zero compiler warnings.

### Verification
- Frontend unit tests: **25/25 passed** (`vitest`, 7 test suites including `math3d.test.ts` and `speedRamp.test.ts`).
- Rust backend unit tests: **30/30 passed** (`cargo test --lib`, including live headless `wgpu` 2.5D & `.glb` PBR renders and `VKPK` audio sync).
- End-to-end release render (`bench_project.exe` on 2.5D tilted video + spinning `.glb` 3D model): **60/60 CFR frames**, BT.709 VUI, visually verified.
- Windows release build (`npm run tauri:build`): `vektor.exe`, `bench_project.exe`, and `Vektor_0.6.0_x64-setup.exe` NSIS installer built cleanly.

---

## [0.5.0] — 2026-12-20
- Offline 2D motion tracking (`hand`, `face`, `box` via MediaPipe / OpenCV CSRT with One-Euro smoothing and RDP keyframe baking).
- Binary-search keyframe evaluation, sub-pixel Catmull-Rom Ken Burns warping, infinite static image duration, same-track `V2+` `xfade` cross-dissolves, async long-form MCP renders, and 3-pass isolated `arnndn` dialogue cleanup.
- Security & data-safety hardening (atomic render promotion, 5s debounced autosave, unsaved-work guards, CSP & IPC path allowlists, MIT license).

## [0.4.0] — 2026-12-15
- Zero-drift CFR BT.709 broadcast export, non-destructive FX tracks (`impact-burst`, `punch-zoom`, `rgb-glitch`, `vhs-scanline`, `hard-blackout`), streaming `ebur128` preflight QC, and labeled safe-zone contact sheets.

## [0.3.0] — 2026-12-10
- Initial public release: Tauri v2 + WebGL2 GPU compositor + portable AMD AMF/D3D11VA FFmpeg engine tuned for AMD Ryzen 3 5300U (Vega 6, 512 MB UMA, 8 GB RAM) achieving 81.8 fps on 4K smart export.
