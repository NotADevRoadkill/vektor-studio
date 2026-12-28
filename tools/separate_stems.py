"""Vektor v0.6.0 — Audio Stem Separation (Vocals vs. Game/Music Accompaniment).

Uses `audio-separator` / ONNX MDX-Net if installed in `.venv-track`, and automatically
falls back to fast zero-dependency FFmpeg mid-side + vocal-formant spectral separation
so streamer VOD cleanup works out of the box even on 8 GB RAM laptops.
"""
import argparse
import json
import os
import subprocess
import sys


def run_ffmpeg_fallback(ffmpeg: str, src: str, vocals_out: str, other_out: str):
    # Mid-channel vocal formant isolation (200Hz-4.2kHz center extraction)
    vf_vocals = (
        "pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1,"
        "highpass=f=140,lowpass=f=4800,"
        "equalizer=f=300:t=q:w=1.2:g=-2.5,"
        "equalizer=f=2800:t=q:w=1.3:g=3.5"
    )
    # Side + sub-bass + air accompaniment extraction (phase-inverted center cancellation)
    vf_other = (
        "pan=stereo|c0=c0-0.65*c1|c1=c1-0.65*c0,"
        "equalizer=f=2200:t=q:w=1.4:g=-5.0"
    )
    subprocess.run(
        [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-af", vf_vocals, "-c:a", "pcm_s16le", vocals_out],
        check=True,
    )
    subprocess.run(
        [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-af", vf_other, "-c:a", "pcm_s16le", other_out],
        check=True,
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--ffmpeg", required=True)
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(args.input))[0]
    vocals_path = os.path.join(args.out_dir, f"{stem}_vocals.wav")
    other_path = os.path.join(args.out_dir, f"{stem}_accompaniment.wav")
    mode = "ffmpeg-midside"

    try:
        from audio_separator.separator import Separator  # type: ignore

        sep = Separator(output_dir=args.out_dir, output_format="WAV")
        sep.load_model()
        out_files = sep.separate(args.input)
        if len(out_files) >= 2:
            for f in out_files:
                full = os.path.join(args.out_dir, f) if not os.path.isabs(f) else f
                if "vocal" in f.lower():
                    os.replace(full, vocals_path)
                else:
                    os.replace(full, other_path)
            mode = "onnx-mdx"
        else:
            run_ffmpeg_fallback(args.ffmpeg, args.input, vocals_path, other_path)
    except Exception:
        try:
            run_ffmpeg_fallback(args.ffmpeg, args.input, vocals_path, other_path)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            sys.exit(1)

    print(
        json.dumps(
            {
                "ok": True,
                "mode": mode,
                "vocalsPath": vocals_path,
                "otherPath": other_path,
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
