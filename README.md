# Vektor — Hyperoptimized 4K Studio Video Editor

Native **Rust (Tauri v2 + WebView2)** + **WebGL2 GPU Compositor** + **Portable AMD AMF/D3D11VA FFmpeg** non-linear video editor engineered for **AMD Ryzen 3 5300U (4C/8T, Vega 6 VCN 2.0, 512 MB UMA)** and **8 GB RAM**.

## Hardware-Specific Optimizations

- **Zero-Copy File Ingestion**: Native Tauri file dialogs & OS drag-and-drop pass disk paths directly to Rust; an embedded `axum` HTTP `206 Partial Content` range server streams 256 KB chunks directly to WebView2's D3D11VA hardware decoder.
- **Strict LRU Decoder Pool**: Hard-capped at **3 active `<video>` decoders** (auto-drops to **2** under critical memory pressure `< 400 MB` free RAM) so 512 MB UMA VRAM is never exhausted.
- **Background AMD AMF Proxy Engine**: Single-worker queue (`BELOW_NORMAL_PRIORITY_CLASS`, `-threads 4`) using `d3d11va` + `h264_amf` (`-g 15`, `+faststart`) for ~2× realtime 4K→720p short-GOP proxy creation with automatic AV1 software decode fallback.
- **Single-Pass WebGL2 Compositor**: Preallocated GPU texture slots running affine transforms, 4-edge crop, 3-way Lift/Gamma/Gain color wheels, 6 cinematic LUT presets, 7 GPU transitions, keyframes, and cached text/SRT overlays at 60 FPS with adaptive preview resolution scaling.
- **Dual-Mode Export**: LosslessCut-inspired **Instant Lossless Stream Copy (`-c copy`)** when eligible + full multi-track **4K AMD AMF (`h264_amf` / `hevc_amf`)** hardware render from full-resolution original sources.
- **LRU Disk Cache & Live Telemetry HUD**: Tracks RAM, CPU, AMF status, and enforces a 2 GB LRU proxy/waveform/filmstrip cache cap.

## Commands

```powershell
# Download portable AMD AMF + D3D11VA FFmpeg into tools/ffmpeg/
npm run setup:ffmpeg

# Run frontend unit tests & production bundle
npm test
npm run build

# Run Rust backend unit tests
cargo test --manifest-path src-tauri/Cargo.toml

# Launch Vektor desktop app (dev)
npm run tauri:dev

# Build optimized native Windows release binary
npm run tauri:build

# Run synthetic 4K AMD AMF hardware benchmark
powershell -ExecutionPolicy Bypass -File scripts/benchmark-4k.ps1
```
