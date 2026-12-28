# Vektor Studio Plugin v0.6.0 for Antigravity

Connects Antigravity directly to your local **Vektor 4K & 3D Video Editor** via the 40-tool `vektor_studio` MCP server.

## Capabilities
- Inspect and edit `.vektor` project timelines, clips, 2.5D/3D transforms, `.glb`/`.gltf` 3D models, shutter-angle motion blur, color grades, LUTs, cubic Bezier keyframes, speed ramps, audio-reactive motion, chroma key, polygon/shape masks, AI subject cutout, audio FX, and animated text.
- Live-patch `.vektor` edits straight into your running Vektor desktop window with full Undo/Redo (`POST /api/patch-timeline`), or open/hot-reload projects cleanly.
- Auto-Reframe 16:9 → 9:16, Audio Sync via peak cross-correlation, Auto Jump-Cut silences, graded PNG/WebP frame export, and hardware-render via Vektor's Rust `wgpu` + AMD AMF GPU exporter (`h264_amf` / `hevc_amf`).

## Configuration
- The MCP server automatically discovers your Vektor installation via `VEKTOR_WORKSPACE`, the repository checkout directory, `%LOCALAPPDATA%\com.vektor.studio\runtime.json`, or standard Windows install locations (`%LOCALAPPDATA%\Vektor`, `C:\Program Files\Vektor`).
- Optionally set `VEKTOR_WORKSPACE` in your environment to point to a custom local Vektor checkout.
