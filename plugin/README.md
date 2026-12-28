# Vektor Studio Plugin for Antigravity

Connects Antigravity directly to your local **Vektor 4K Video Editor** via the `vektor_studio` MCP server.

## Capabilities
- Inspect and edit `.vektor` project timelines, clips, color grades, LUTs, keyframes, chroma key, masks, audio FX, and animated text.
- Open or live-reload `.vektor` projects inside your running Vektor desktop window.
- Hardware-render `.vektor` projects using Vektor's Rust AMD AMF GPU exporter (`h264_amf` / `hevc_amf`).

## Configuration
- The MCP server automatically discovers your Vektor installation via `VEKTOR_WORKSPACE`, the repository checkout directory, `%LOCALAPPDATA%\com.vektor.studio\runtime.json`, or standard Windows install locations (`%LOCALAPPDATA%\Vektor`, `C:\Program Files\Vektor`).
- Optionally set `VEKTOR_WORKSPACE` in your environment to point to a custom local Vektor checkout.
