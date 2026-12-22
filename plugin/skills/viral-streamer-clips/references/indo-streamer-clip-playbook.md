# Indonesian Streamer Clip & 1440p Split-Screen Playbook

Battle-tested rules distilled from iterating a real 3h47m Indonesian YouTube stream clip from **`40/100` (`Swipe Past`) → `72/100` (`Watch Once`) → `87/100` (`Like & Comment`)** on an AMD Ryzen 3 5300U + Vega 6 (8 GB RAM).

---

## 1. High-Res Source & Subtitle Rules (`yt-dlp`)
- **Prefer 1440p60/4K VP9 (`308+140`) over 1080p H.264 (`299`)**: YouTube's 1080p `avc1` stream (~4.2 Mbps) macroblocks badly in dark/dusty games and makes tight facecam crops blurry. `308` (`2560×1440 @ 60fps` VP9, ~8.7–11.5 Mbps) decodes in hardware via Vega 6 `d3d11va` and yields native 1:1 `1080×1184` gameplay pixels with zero upscaling blur.
- **Avoid AV1 (`399`/`400`)**: Vega 6 VCN 2.0 lacks AV1 hardware decode.
- **NEVER pass `--force-keyframes-at-cuts` on VP9**: It forces CPU `libvpx-vp9` re-encoding at ~4 fps and adds generation loss. Always stream-copy (`-c copy`), padding `1–2s` early if needed, and trim accurately inside Vektor.
- **JS Challenge Handling**: Pass `--js-runtimes node` on DASH video section downloads (`308+140`) so `yt-dlp` solves YouTube's `n`-challenge and avoids 120 KB/s throttling. Do **NOT** pass `--js-runtimes node` on `--list-formats` or subtitle-only calls (keeps them fast).
- **Subtitle Fetching on Long VODs (2–5h)**: Download **one language at a time** (`--sub-langs id` first, fallback `en`, `90s` timeout) instead of `id,id-orig,en` simultaneously.

---

## 2. Story Structure & Zero-Context Retention Rules
- **Sweet Spot Duration**: **`15–22s`** tight 3-act arc (`Hook/Setup` → `Escalation/Betrayal` → `Payoff/Karma`). Cut all jogging, silence, or context-less warm-up banter aggressively.
- **0–3s Scroll-Stop Test**:
  - Open cleanly at `0.00s` (never mid-word; add `0.06–0.08s` audio fade-in).
  - Put a crisp context hook pill right on the split seam (`y = -0.233`, e.g., `NGAREP DI-CARRY SUMMON...`) paired with immediate speech + visual action within 1–2s. Never block the streamer's forehead or TikTok's top nav tabs.
- **Zero-Context Name / Lore Rule**:
  - If the punchline references a stream-specific name/item (e.g., `"Lades"`), **visually introduce and label it earlier** (e.g., circle & label `LADES (AFK)` during the mid-clip freeze-frame) so cold FYP viewers immediately get the payoff when `"Mati Lades gua!"` hits seconds later.
- **Never Cut Abruptly Mid-Swing**: End on a deliberate payoff beat (e.g., `0.9–1.2s` freeze-frame callout + `bass-drop` + `0.35–0.45s` `dip-black` and audio `fadeOutSec`).

---

## 3. Exact `1080×1920` Split-Screen Masking & Selective VFX
- **Layer Order Trick (Zero Zoom Bleed)**:
  - **`V1` (`order: 0`, bottom layer) — Tight Facecam (`1080×736` at `y = -0.6167`)**: Crop **~1.7× tighter** onto head + shoulders + iconic stream vibe (light `hqdn3d=1.2:1.2:2:2`, `scale=1080:736:flags=lanczos`, `unsharp=5:5:0.45`, `h264_amf` `QP 16`). Because `V2` sits on top, zooming `V1` (`1.0 → 1.48×`) on comedic reactions NEVER leaks onto gameplay!
  - **`V2` (`order: 1`, top layer) — Native 1:1 1440p Gameplay (`1080×1184` at `y = +0.3833`)**: Crop directly from `2560×1440` starting below the top HUD/boss HP bars (e.g., `y >= 230`) so **zero sliced HUD letters ever poke behind subtitles** and zero upscaling blur occurs (`736 + 1184 = 1920`).
  - **`V3` (`order: 2`, top overlay) — Designer Rounded RGBA Pill Badges (`1080×150` at `y = -0.233`, `opacity: 0.99`)**: Setting `opacity: 0.99` guarantees FFmpeg preserves `yuva420p` alpha transparency. Animate subtle pop-in `scale` keyframes (`0.72 → 1.05 → 1.00` over `0.25s`).
- **Selective Facecam-Only Meme VFX**:
  - Apply `red-rage` and `dramatic-bw` **ONLY to `V1` facecam clips** (split `V1` around the beat). Keep `V2` gameplay crisp and full-color so viewers can always read the action and summon/enemy colors.
- **2×-Supersampled Pillow Graphic Callouts (Mobile Legibility)**:
  - Render freeze-frame annotations at **2× resolution** (`2160×2368`), then Lanczos-downscale to `1080×1184`.
  - Use thick glowing rings (`14–18px` at 2×), directional arrows, subtle corner vignette keeping the target bright, and rounded dark/red pills with high-contrast text (`white` or `#FACC15` gold with black stroke — never dark text with black stroke!). Make callout text generous enough to read effortlessly on a 6-inch phone during a `1.1–1.4s` freeze.

---

## 4. Indonesian Captions & Audio Mix Standards
- **Mandatory By-Ear MP3 Sync**: Extract a compact mono MP3 (`-ac 1 -ar 24000 -b:a 64k`) and listen via `read_file` before finalizing captions and SFX. Never rely solely on unverified auto-caption timestamps for fast bursts.
- **Caption Style (`hormozi-pop` default for clarity)**:
  - Use `hormozi-pop` (`Impact`, white base + crisp gold `#FACC15` active spoken word) at `yPosition: 0.455` (cleanly below the split seam, clear of TikTok/Shorts bottom & right UI). Avoid random color cycling on filler words like `GUA` / `ITU`.
  - Keep cues tight (`1–3` words per cue). Split rapid curse/panic chains (e.g., `WAH G*BLOK!` → `GUA DIGRAB!` → `ANJ*NG SETAN!`) so every audible line appears right on syllable onset and disappears cleanly when the voice stops.
  - Use TikTok/Shorts-friendly censored spelling (`ANJ*NG`, `G*BLOK`, `T*LOL`, `BANGS*T`) in captions.
- **BGM & SFX Dynamics**:
  - Dialogue track (`V2`): `audioFx: { normalize: true, highpassHz: 85, eqHighDb: 1.8 }`.
  - Cheeky comedic BGM (`A1`): Set `volume: 0.36–0.42` against loudnorm'd combat audio (`~-12 dB`) so it clearly glues pauses without masking speech.
  - **Pro Silence-Drop Contrast**: **Hard-cut BGM dead silent** (`fadeOutSec: 0.03`) `0.03s` before freeze-frame `vine-boom` / `bass-drop` hits so the visual punchline slaps 3× harder.
  - **Zero Vocal Stepping**: Place `record-scratch` **`0.25–0.35s` BEFORE** the comedic vocal attack (never on top of the first syllable). Pair jump-cut timecards (`3 DETIK KEMUDIAN...`) with a crisp `pop-click` + `ding` + `whoosh` sting.
