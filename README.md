# Vektor Studio v0.6.0 — Hyperoptimized 4K & 3D Video Editor & MCP Server

Native **Rust (Tauri v2 + WebView2 + `wgpu`)** + **WebGL2 / Lazy Three.js GPU Compositor** + **Portable AMD AMF/D3D11VA FFmpeg** non-linear video editor and **40-tool Model Context Protocol (MCP) server** engineered for **AMD Ryzen 3 5300U (4C/8T, Vega 6 VCN 2.0, 512 MB UMA)** and **8 GB RAM**.

> See [CHANGELOG.md](CHANGELOG.md) for the full **v0.6.0** release notes, architecture details, and verification summary.

---

## Key Capabilities & Hardware Optimizations

- **2.5D Layer Space, Virtual Camera, Motion Blur & `.glb`/`.gltf` 3D Compositing**: Per-clip `z`, `rotX`/`rotY`/`rotation`, perspective FOV, backface culling, 5-tap directional shutter-angle motion blur, and `.glb`/`.gltf` 3D model overlays with PBR lighting & animations—previewed live via WebGL2 + lazy Three.js (1024px texture clamp & critical-memory purge) and exported headlessly via native Rust `wgpu` (DX12/Vulkan/WARP) with exact preview-to-export parity.
- **Speed Ramps, Cubic Bezier Curve Editor & Audio-Reactive Motion**: Collapsible curve drawer for Bezier keyframe handles & piecewise speed ramps (`Hero Ramp`, `Bullet Time`, `Hype Flash`), plus beat/peak-driven audio-reactive transforms baked from cached `VKPK` peaks.
- **Tracked Polygon/Bezier Masks & AI Subject Cutout**: Interactive viewport vertex masks and offline MediaPipe person segmentation (`tools/segment_subject.py`) for placing text, graphics, or 3D models behind a subject without a green screen.
- **Creator Timeline & Audio Automation**: Transcript-based word deletion ripple-cuts, one-click Auto Jump-Cut silence removal, Compound Clips, reusable Motion Presets, `<25 ms` `VKPK` cross-correlation Audio Sync, keyframed volume automation rubber-bands, sidechain ducking, and Vocal/Music stem separation.
- **Live MCP Timeline Sync, Auto-Reframe 9:16 & Graded Still Export**: Authenticated `POST /api/patch-timeline` live co-editing with full Undo/Redo, one-click face-tracked 16:9 → 9:16 Auto-Reframe, and direct PNG/WebP graded thumbnail export.

- **Zero-Copy File Ingestion**: Native Tauri file dialogs & OS drag-and-drop pass disk paths directly to Rust; an embedded `axum` HTTP `206 Partial Content` range server streams 256 KB chunks directly to WebView2's D3D11VA hardware decoder.
- **Strict LRU Decoder Pool**: Hard-capped at **3 active `<video>` decoders** (auto-drops to **2** under critical memory pressure `< 400 MB` free RAM) so 512 MB UMA VRAM is never exhausted.
- **Background AMD AMF Proxy Engine**: Single-worker queue (`BELOW_NORMAL_PRIORITY_CLASS`, `-threads 4`) using `d3d11va` + `h264_amf` (`-g 15`, `+faststart`) for ~2× realtime 4K→720p short-GOP proxy creation with automatic AV1 software decode fallback.
- **Sub-Pixel Smooth Transforms & Ken Burns**: Native multi-threaded 64-bit floating-point separable 4-tap Catmull-Rom cubic warping (SHA-256 cached) for jitter-free slow zooms and pans.
- **Zero-Seam Stills, Identity Fast-Path & Clean `V2+` Cross-Dissolves**: Infinite-duration static image rendering (`tpad=stop_mode=clone:stop=-1`), identity-transform bypass on full-frame `V2+` plates, and same-track `V2+` `xfade` compositing with 0% `V1` bleed-through.
- **Dual-Mode Broadcast Export**: Instant **Lossless Stream Copy (`-c copy`)** and **Smart Turbo** hybrid render + full multi-track **4K AMD AMF (`h264_amf` / `hevc_amf`)** zero-drift CFR BT.709 export.
- **Data-Safety & Security Guardrails**: Refuses overwriting imported source media, promotes completed renders via direct atomic rename (preserving temp renders on finalize failure), guards unsaved work with race-free 5s debounced autosave and close/open confirmation prompts, enforces strict CSP & IPC path allowlists, and opens `https://` links directly via Win32 `ShellExecuteW`.

---

## MCP Server (`vektor_studio`)

Vektor ships a zero-dependency **Node.js stdio JSON-RPC 2.0 MCP server** at [`plugin/server/vektor-mcp.mjs`](plugin/server/vektor-mcp.mjs) (packaged as a plugin under [`plugin/`](plugin/)) that lets AI coding agents inspect, author, track, clean audio, QC, hot-reload, and hardware-render `.vektor` projects directly.

### Prerequisites
1. **Node.js 18+**
2. **Portable FFmpeg**: run `npm run setup:ffmpeg` (downloads into `tools/ffmpeg/`).
3. **Release CLI render engine** (`src-tauri/target/release/bench_project.exe`): built via `cargo build --manifest-path src-tauri/Cargo.toml --release --bin bench_project` (or `npm run tauri:build` for the desktop app + installer).
4. *(Optional)* **VOD clipping & Whisper captions**: `powershell -ExecutionPolicy Bypass -File scripts/setup-clipping-tools.ps1`
5. *(Optional)* **Offline 2D motion tracking (hand/face/box)**: `powershell -ExecutionPolicy Bypass -File scripts/setup-tracking-tools.ps1`

### Connecting the MCP Server

**Option A — Antigravity Plugin (recommended)**

Deploy the [`plugin/`](plugin/) bundle to your local Antigravity plugins directory (`%USERPROFILE%\.gemini\config\plugins\vektor`):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/sync-plugin.ps1 -Direction ToInstalled
```

**Option B — Any MCP Client (`claude_desktop_config.json`, Cursor, Windsurf, etc.)**

Add `vektor_studio` to your client's MCP configuration, pointing to your local clone of this repository:

```json
{
  "mcpServers": {
    "vektor_studio": {
      "command": "node",
      "args": [
        "<path-to-vektor-repo>/plugin/server/vektor-mcp.mjs"
      ],
      "env": {
        "VEKTOR_WORKSPACE": "<path-to-vektor-repo>"
      }
    }
  }
}
```

> **Automatic discovery:** `VEKTOR_WORKSPACE` is optional. When omitted, the server automatically locates your checkout or installed Vektor binaries via the script directory, `%LOCALAPPDATA%\com.vektor.studio\runtime.json` (written whenever `vektor.exe` runs), the current working directory, or standard install folders (`%LOCALAPPDATA%\Vektor`, `C:\Program Files\Vektor`).

### Available MCP Tools (40)

| Category | Tools |
| --- | --- |
| **Status, Media & Live App** | `vektor_status`, `vektor_open_in_app`, `vektor_probe_media`, `vektor_inspect_project`, `vektor_extract_freeze_frame`, `vektor_export_frame` |
| **Project, 3D & Timeline Authoring** | `vektor_create_project`, `vektor_set_sequence`, `vektor_apply_timeline` (atomic batch replace/patch + word-timing sync + safe-zone lint), `vektor_add_clip`, `vektor_update_clip` (2.5D/3D/motionBlur/speedRamp/audioReactive + live Undo sync), `vektor_delete_clip`, `vektor_set_keyframes` (`x`/`y`/`z`/`scale`/`rotation`/`rotX`/`rotY`/`opacity`/`volume`/`pan` + cubic `bezier`), `vektor_add_3d_model` (`.glb`/`.gltf`), `vektor_apply_preset`, `vektor_auto_reframe` (16:9→9:16), `vektor_jump_cut_silences`, `vektor_setup_splitscreen`, `vektor_apply_clip_style` |
| **Graphics, AI Cutout & Tracking** | `vektor_add_graphic` (`pill-badge`, `lower-third-pill`, `freeze-callout`, `seam-divider`), `vektor_track_motion` (`hand`, `face`, `box` with One-Euro smoothing & RDP keyframe baking), `vektor_segment_subject` (offline AI person cutout matte) |
| **Audio, Sync, SFX, BGM & Dialogue** | `vektor_clean_dialogue` (crash-safe 3-pass isolated `arnndn` + `adeclick` + room de-box + vocal presence), `vektor_sync_audio`, `vektor_analyze_beats`, `vektor_detect_silence`, `vektor_list_sfx`, `vektor_add_sfx`, `vektor_list_bgm`, `vektor_add_bgm` |
| **VOD Clipping, Captions & Publish** | `vektor_fetch_vod_info`, `vektor_download_section` (AV1-blocked, original-audio-guarded, ≤10ms PTS sync), `vektor_find_highlights`, `vektor_auto_caption`, `vektor_set_captions`, `vektor_publish_prep` |
| **Rendering & Deterministic QC** | `vektor_render_project` (supports `async: true` for long-form renders, aspect-aware `profile: "audit"`, `audioMode: "passthrough" \| "encode" \| "loudnorm"`), `vektor_render_status` (progress/FPS/ETA & process-tree `cancel`), `vektor_preflight_qc` (streaming `ebur128` LUFS/True Peak + BT.709 VUI + cut-drift + white-clip check), `vektor_contact_sheet` (labeled grid with 9:16 & 16:9 YouTube safe-zone guides) |

### Direct CLI Rendering (Escape Hatch)

For standalone batch renders outside MCP, invoke the Rust render CLI directly:

```powershell
.\src-tauri\target\release\bench_project.exe my_edit.vektor output.mp4 h264_amf 20 smart --audio-mode loudnorm
```

---

## Development & Build Commands

```powershell
# 1. Install frontend dependencies & portable AMD AMF + D3D11VA FFmpeg
npm install
npm run setup:ffmpeg

# 2. Run frontend unit tests & production bundle
npm test
npm run build

# 3. Run Rust backend unit tests
cargo test --manifest-path src-tauri/Cargo.toml --lib

# 4. Launch Vektor desktop app (dev)
npm run tauri:dev

# 5. Build CLI renderer + optimized Windows desktop executable & NSIS installer
cargo build --manifest-path src-tauri/Cargo.toml --release --bin bench_project
npm run tauri:build

# 6. Run synthetic 4K AMD AMF hardware benchmark
powershell -ExecutionPolicy Bypass -File scripts/benchmark-4k.ps1
```

---

## License

Released under the [MIT License](LICENSE).
