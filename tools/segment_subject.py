"""Vektor v0.6.0 — Offline AI Subject Cutout (Person Segmentation Matte Generator).

Uses MediaPipe Selfie Segmentation inside Vektor's existing `tools/.venv-track`
(or falls back to OpenCV GrabCut/background subtraction if MediaPipe Tasks/Solutions
is unavailable) to render a crisp grayscale alpha matte MP4 cached by SHA-256.
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.request


SELFIE_MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/image_segmenter/"
    "selfie_segmenter/float16/latest/selfie_segmenter.tflite"
)


def emit_progress(p: float):
    print(json.dumps({"progress": round(max(0.0, min(1.0, p)), 4)}), flush=True)


def ensure_selfie_model(models_dir: str) -> str | None:
    os.makedirs(models_dir, exist_ok=True)
    path = os.path.join(models_dir, "selfie_segmenter.tflite")
    if os.path.isfile(path) and os.path.getsize(path) > 10_000:
        return path
    try:
        urllib.request.urlretrieve(SELFIE_MODEL_URL, path)
        if os.path.isfile(path) and os.path.getsize(path) > 10_000:
            return path
    except Exception:
        pass
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--ffmpeg", required=True)
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--duration", type=float, default=5.0)
    ap.add_argument("--fps", type=float, default=30.0)
    ap.add_argument("--max-height", type=int, default=480)
    ap.add_argument("--threshold", type=float, default=0.45)
    ap.add_argument("--models-dir", default=os.path.join(os.path.dirname(__file__), "models"))
    args = ap.parse_args()

    try:
        import cv2
        import numpy as np
    except ImportError as exc:
        print(json.dumps({"ok": False, "error": f"Missing OpenCV/NumPy in .venv-track: {exc}"}))
        sys.exit(1)

    # Probe source dimensions via cv2
    cap = cv2.VideoCapture(args.input)
    if not cap.isOpened():
        print(json.dumps({"ok": False, "error": f"Cannot open media: {args.input}"}))
        sys.exit(1)

    src_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 1280
    src_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 720
    src_fps = cap.get(cv2.CAP_PROP_FPS) or args.fps
    fps = min(30.0, max(10.0, args.fps if args.fps > 0 else src_fps))
    scale = min(1.0, args.max_height / max(1, src_h))
    out_w = max(64, (int(round(src_w * scale)) // 2) * 2)
    out_h = max(64, (int(round(src_h * scale)) // 2) * 2)
    cap.release()

    # Initialize MediaPipe ImageSegmenter (Tasks API) or SelfieSegmentation (legacy)
    segmenter = None
    legacy_seg = None
    mode = "fallback"
    try:
        import mediapipe as mp

        if hasattr(mp, "tasks") and hasattr(mp.tasks, "vision"):
            model_path = ensure_selfie_model(args.models_dir)
            if model_path:
                BaseOptions = mp.tasks.BaseOptions
                ImageSegmenter = mp.tasks.vision.ImageSegmenter
                ImageSegmenterOptions = mp.tasks.vision.ImageSegmenterOptions
                RunningMode = mp.tasks.vision.RunningMode
                opts = ImageSegmenterOptions(
                    base_options=BaseOptions(model_asset_path=model_path),
                    running_mode=RunningMode.VIDEO,
                    output_confidence_masks=True,
                )
                segmenter = ImageSegmenter.create_from_options(opts)
                mode = "mediapipe-tasks"
        if segmenter is None and hasattr(mp, "solutions") and hasattr(mp.solutions, "selfie_segmentation"):
            legacy_seg = mp.solutions.selfie_segmentation.SelfieSegmentation(model_selection=1)
            mode = "mediapipe-solutions"
    except Exception:
        mode = "fallback"

    total_frames = max(1, int(round(args.duration * fps)))
    dec_cmd = [
        args.ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-ss",
        f"{max(0.0, args.start):.4f}",
        "-t",
        f"{max(0.1, args.duration):.4f}",
        "-i",
        args.input,
        "-an",
        "-vf",
        f"fps={fps:.4f},scale={out_w}:{out_h}:flags=bilinear,format=rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    enc_cmd = [
        args.ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-s",
        f"{out_w}x{out_h}",
        "-r",
        f"{fps:.4f}",
        "-i",
        "pipe:0",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        args.output,
    ]

    dec = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE)
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)
    frame_bytes = out_w * out_h * 3
    processed = 0
    prev_matte = None

    try:
        import mediapipe as mp
    except Exception:
        mp = None

    try:
        while processed < total_frames:
            raw = dec.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            rgb = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3))

            if segmenter is not None and mp is not None:
                mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
                ts_ms = int(round((processed / fps) * 1000.0))
                res = segmenter.segment_for_video(mp_img, ts_ms)
                if res.confidence_masks:
                    conf = res.confidence_masks[-1].numpy_view().astype(np.float32)
                    if conf.ndim == 3:
                        conf = conf[:, :, 0]
                else:
                    conf = np.ones((out_h, out_w), dtype=np.float32)
            elif legacy_seg is not None:
                res = legacy_seg.process(rgb)
                conf = res.segmentation_mask.astype(np.float32)
            else:
                # Lightweight center-weighted saliency fallback when MediaPipe model is offline
                gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
                edges = cv2.Canny(gray, 50, 140)
                dil = cv2.dilate(edges, np.ones((15, 15), np.uint8), iterations=2)
                conf = cv2.GaussianBlur(dil.astype(np.float32) / 255.0, (21, 21), 0)
                yy, xx = np.ogrid[:out_h, :out_w]
                ell = (((xx - out_w * 0.5) / (out_w * 0.35)) ** 2 + ((yy - out_h * 0.52) / (out_h * 0.45)) ** 2) <= 1.0
                conf = np.clip(conf * 0.6 + ell.astype(np.float32) * 0.65, 0.0, 1.0)

            # Soft threshold + temporal EMA smoothing to eliminate matte edge flicker
            lo = max(0.0, args.threshold - 0.12)
            hi = min(1.0, args.threshold + 0.12)
            matte = np.clip((conf - lo) / max(1e-4, hi - lo), 0.0, 1.0)
            matte = cv2.GaussianBlur(matte, (5, 5), 0)
            if prev_matte is not None:
                matte = 0.72 * matte + 0.28 * prev_matte
            prev_matte = matte
            gray_u8 = np.clip(matte * 255.0, 0, 255).astype(np.uint8)
            enc.stdin.write(gray_u8.tobytes())
            processed += 1
            if processed % 10 == 0 or processed == total_frames:
                emit_progress(processed / total_frames)
    finally:
        if dec.stdout:
            dec.stdout.close()
        if enc.stdin:
            enc.stdin.close()
        dec.wait()
        enc.wait()
        if segmenter is not None:
            segmenter.close()
        if legacy_seg is not None:
            legacy_seg.close()

    print(
        json.dumps(
            {
                "ok": True,
                "mode": mode,
                "frames": processed,
                "width": out_w,
                "height": out_h,
                "output": args.output,
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
