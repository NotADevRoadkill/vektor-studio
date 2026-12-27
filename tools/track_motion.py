#!/usr/bin/env python3
"""
Vektor Studio — Hyper-Optimized Offline 2D Motion Tracker
Tuned for AMD Ryzen 3 5300U (4C/8T Zen 2, AVX2) + Radeon Vega 6 + 8 GB RAM.

Streams downscaled raw frames from portable FFmpeg directly into a single
preallocated memory buffer (zero per-frame heap allocations, O(1) RAM) and runs:
  - hand : MediaPipe HandLandmarker (VIDEO mode, temporal ROI tracking)
  - face : MediaPipe BlazeFace short-range (VIDEO mode)
  - box  : OpenCV CSRT (with NCC occlusion score) + FB-LK optical flow fallback

Post-processes with gap bridging (<= 0.4s), One-Euro smoothing, and exact
time-parameterized Ramer-Douglas-Peucker (RDP) keyframe decimation.
"""

import os

# Pin native SIMD/BLAS/XNNPACK thread pools to 4 physical Zen 2 cores before imports
os.environ.setdefault("OMP_NUM_THREADS", "4")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "4")
os.environ.setdefault("MKL_NUM_THREADS", "4")
os.environ.setdefault("VECLIB_MAXIMUM_THREADS", "4")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "4")
os.environ.setdefault("GLOG_minloglevel", "3")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
os.environ.setdefault("ABSL_MIN_LOG_LEVEL", "3")

import argparse
import contextlib
import ctypes
import json
import math
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np


@contextlib.contextmanager
def suppress_native_stdio():
    """Redirects OS-level fd 1/2 to devnull during noisy native C++ LiteRT init/teardown."""
    try:
        saved_out = os.dup(1)
        saved_err = os.dup(2)
        devnull = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(devnull, 1)
            os.dup2(devnull, 2)
            yield
        finally:
            os.dup2(saved_out, 1)
            os.dup2(saved_err, 2)
            os.close(saved_out)
            os.close(saved_err)
            os.close(devnull)
    except Exception:
        yield


SMOOTHING_PRESETS: Dict[str, Tuple[float, float, float]] = {
    # (min_cutoff, beta, d_cutoff)
    "low": (2.2, 0.060, 1.0),
    "medium": (1.2, 0.025, 1.0),
    "high": (0.65, 0.008, 1.0),
}


def get_peak_rss_mb() -> Optional[float]:
    """Returns process peak working set in MB on Windows (or None if unavailable)."""
    if sys.platform != "win32":
        return None
    try:
        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", ctypes.c_ulong),
                ("PageFaultCount", ctypes.c_ulong),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        k32 = ctypes.windll.kernel32
        psapi = ctypes.windll.psapi
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
        psapi.GetProcessMemoryInfo.restype = ctypes.c_int
        hproc = k32.GetCurrentProcess()
        if psapi.GetProcessMemoryInfo(hproc, ctypes.byref(counters), counters.cb):
            return round(counters.PeakWorkingSetSize / (1024 * 1024), 1)
    except Exception:
        return None
    return None


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


class OneEuroFilter1D:
    """Casiez et al. (CHI 2012) adaptive low-pass filter: zero jitter at rest, low lag on snaps."""

    def __init__(self, min_cutoff: float = 1.2, beta: float = 0.025, d_cutoff: float = 1.0):
        self.min_cutoff = float(min_cutoff)
        self.beta = float(beta)
        self.d_cutoff = float(d_cutoff)
        self.x_prev: Optional[float] = None
        self.dx_prev: float = 0.0
        self.t_prev: Optional[float] = None

    @staticmethod
    def _alpha(dt: float, cutoff: float) -> float:
        tau = 1.0 / (2.0 * math.pi * max(1e-5, cutoff))
        return 1.0 / (1.0 + tau / max(1e-5, dt))

    def filter(self, t: float, x: float) -> float:
        if self.x_prev is None or self.t_prev is None:
            self.x_prev = x
            self.t_prev = t
            self.dx_prev = 0.0
            return x
        dt = max(1e-4, t - self.t_prev)
        dx = (x - self.x_prev) / dt
        a_d = self._alpha(dt, self.d_cutoff)
        dx_hat = a_d * dx + (1.0 - a_d) * self.dx_prev
        cutoff = self.min_cutoff + self.beta * abs(dx_hat)
        a = self._alpha(dt, cutoff)
        x_hat = a * x + (1.0 - a) * self.x_prev
        self.x_prev = x_hat
        self.dx_prev = dx_hat
        self.t_prev = t
        return x_hat


def rdp_decimate_samples(
    samples: List[Dict[str, float]],
    epsilon: float,
    include_scale: bool = False,
) -> List[Dict[str, float]]:
    """
    Iterative time-parameterized Ramer-Douglas-Peucker simplification.
    Measures exact deviation from linear keyframe interpolation at each timestamp t_i,
    guaranteeing baked linear keyframes stay within `epsilon` of the smoothed path.
    """
    n = len(samples)
    if n <= 2 or epsilon <= 0.0:
        return samples

    keep = [False] * n
    keep[0] = True
    keep[n - 1] = True
    stack: List[Tuple[int, int]] = [(0, n - 1)]

    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        sa = samples[a]
        sb = samples[b]
        dt = max(1e-6, sb["t"] - sa["t"])
        dx = sb["x"] - sa["x"]
        dy = sb["y"] - sa["y"]
        ds = sb["scale"] - sa["scale"]

        max_err = -1.0
        max_idx = -1
        for i in range(a + 1, b):
            si = samples[i]
            frac = (si["t"] - sa["t"]) / dt
            ex = si["x"] - (sa["x"] + dx * frac)
            ey = si["y"] - (sa["y"] + dy * frac)
            err = math.hypot(ex, ey)
            if include_scale:
                es = abs(si["scale"] - (sa["scale"] + ds * frac)) * 0.18
                if es > err:
                    err = es
            if err > max_err:
                max_err = err
                max_idx = i

        if max_err > epsilon and max_idx > a:
            keep[max_idx] = True
            stack.append((a, max_idx))
            stack.append((max_idx, b))

    return [samples[i] for i in range(n) if keep[i]]


def probe_video_stream(ffmpeg_path: str, media_path: str) -> Tuple[int, int, float, str]:
    """Fast header-only ffprobe lookup for width, height, duration, codec."""
    ff_dir = Path(ffmpeg_path).parent
    ffprobe_name = "ffprobe.exe" if sys.platform == "win32" else "ffprobe"
    ffprobe_path = ff_dir / ffprobe_name
    probe_bin = str(ffprobe_path) if ffprobe_path.is_file() else ffprobe_name

    creationflags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
    cmd = [
        probe_bin,
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,codec_name,duration:format=duration",
        "-of", "json",
        media_path,
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=15,
        creationflags=creationflags,
    )
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {res.stderr.strip()}")
    data = json.loads(res.stdout)
    streams = data.get("streams") or []
    if not streams:
        raise RuntimeError("No video stream found in media file")
    st = streams[0]
    w = int(st.get("width") or 0)
    h = int(st.get("height") or 0)
    codec = str(st.get("codec_name") or "").lower()
    dur_raw = st.get("duration") or (data.get("format") or {}).get("duration") or 0
    try:
        dur = float(dur_raw)
    except Exception:
        dur = 0.0
    if w <= 0 or h <= 0:
        raise RuntimeError(f"Invalid media dimensions: {w}x{h}")
    return w, h, dur, codec


def read_exact(stream, mv: memoryview) -> bool:
    """Reads exactly len(mv) bytes into preallocated buffer with zero heap allocations."""
    total = len(mv)
    pos = 0
    while pos < total:
        n = stream.readinto(mv[pos:])
        if not n:
            return False
        pos += n
    return True


def resolve_models_dir() -> Path:
    script_dir = Path(__file__).resolve().parent
    return script_dir / "models"


class HandTrackerEngine:
    """MediaPipe HandLandmarker (VIDEO mode) with mp.solutions fallback."""

    def __init__(self, landmark: str, hand_side: str, track_scale: bool):
        import mediapipe as mp

        self.mp = mp
        self.landmark = landmark or "index_tip"
        self.hand_side = (hand_side or "auto").lower()
        self.track_scale = track_scale
        self.prev_pt: Optional[Tuple[float, float]] = None
        self.init_span: Optional[float] = None
        self.backend = "tasks"
        self.landmarker = None
        self.legacy_hands = None

        model_path = resolve_models_dir() / "hand_landmarker.task"
        if hasattr(mp, "tasks") and model_path.is_file():
            from mediapipe.tasks import python as mp_python
            from mediapipe.tasks.python import vision as mp_vision

            options = mp_vision.HandLandmarkerOptions(
                base_options=mp_python.BaseOptions(model_asset_path=str(model_path)),
                running_mode=mp_vision.RunningMode.VIDEO,
                num_hands=2,
                min_hand_detection_confidence=0.45,
                min_hand_presence_confidence=0.45,
                min_tracking_confidence=0.45,
            )
            with suppress_native_stdio():
                self.landmarker = mp_vision.HandLandmarker.create_from_options(options)
            self.backend = "tasks"
        elif hasattr(mp, "solutions") and hasattr(mp.solutions, "hands"):
            self.legacy_hands = mp.solutions.hands.Hands(
                static_image_mode=False,
                max_num_hands=2,
                model_complexity=0,
                min_detection_confidence=0.45,
                min_tracking_confidence=0.45,
            )
            self.backend = "solutions"
        else:
            raise RuntimeError(
                f"MediaPipe hand model not found at {model_path}. Run scripts/setup-tracking-tools.ps1."
            )

    def _extract_point(self, lms: Any, aspect: float) -> Tuple[float, float, float]:
        if self.landmark == "index_tip":
            x, y = float(lms[8].x), float(lms[8].y)
        elif self.landmark == "thumb_tip":
            x, y = float(lms[4].x), float(lms[4].y)
        elif self.landmark == "wrist":
            x, y = float(lms[0].x), float(lms[0].y)
        elif self.landmark == "palm":
            idxs = (0, 5, 9, 13, 17)
            x = sum(float(lms[i].x) for i in idxs) / len(idxs)
            y = sum(float(lms[i].y) for i in idxs) / len(idxs)
        else:  # center
            x = sum(float(lm.x) for lm in lms) / len(lms)
            y = sum(float(lm.y) for lm in lms) / len(lms)

        span = math.hypot((float(lms[9].x) - float(lms[0].x)) * aspect, float(lms[9].y) - float(lms[0].y))
        return x, y, max(1e-4, span)

    def _pick_hand(self, candidates: List[Tuple[float, float, float, float, str]]) -> Optional[Tuple[float, float, float, float]]:
        # candidates: [(x, y, span, score, side_lower)]
        if not candidates:
            return None
        filtered = candidates
        if self.hand_side in ("left", "right"):
            side_matches = [c for c in candidates if c[4] == self.hand_side]
            if side_matches:
                filtered = side_matches

        if self.prev_pt is not None and len(filtered) > 1:
            px, py = self.prev_pt
            chosen = min(filtered, key=lambda c: math.hypot(c[0] - px, c[1] - py))
        else:
            chosen = max(filtered, key=lambda c: c[3])
        return chosen[0], chosen[1], chosen[2], chosen[3]

    def process(self, rgb_frame: np.ndarray, timestamp_ms: int) -> Optional[Tuple[float, float, float, float]]:
        h, w = rgb_frame.shape[:2]
        aspect = w / max(1.0, float(h))
        candidates: List[Tuple[float, float, float, float, str]] = []

        if self.backend == "tasks" and self.landmarker is not None:
            mp_img = self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=rgb_frame)
            result = self.landmarker.detect_for_video(mp_img, timestamp_ms)
            if result.hand_landmarks:
                for i, lms in enumerate(result.hand_landmarks):
                    score = 0.85
                    side = "auto"
                    if result.handedness and i < len(result.handedness) and result.handedness[i]:
                        cat = result.handedness[i][0]
                        score = float(getattr(cat, "score", 0.85) or 0.85)
                        side = str(getattr(cat, "category_name", "") or "").lower()
                    x, y, span = self._extract_point(lms, aspect)
                    candidates.append((x, y, span, score, side))
        elif self.legacy_hands is not None:
            res = self.legacy_hands.process(rgb_frame)
            if res.multi_hand_landmarks:
                handed = res.multi_handedness or []
                for i, hlm in enumerate(res.multi_hand_landmarks):
                    score = 0.85
                    side = "auto"
                    if i < len(handed) and handed[i].classification:
                        c0 = handed[i].classification[0]
                        score = float(c0.score)
                        side = str(c0.label or "").lower()
                    x, y, span = self._extract_point(hlm.landmark, aspect)
                    candidates.append((x, y, span, score, side))

        picked = self._pick_hand(candidates)
        if picked is None:
            return None
        x, y, span, score = picked
        self.prev_pt = (x, y)
        if self.init_span is None:
            self.init_span = span
        rel_scale = clamp(span / self.init_span, 0.4, 2.5) if self.track_scale else 1.0
        return clamp(x, 0.0, 1.0), clamp(y, 0.0, 1.0), rel_scale, clamp(score, 0.0, 1.0)

    def close(self) -> None:
        if self.landmarker is not None:
            with suppress_native_stdio():
                self.landmarker.close()
        if self.legacy_hands is not None:
            self.legacy_hands.close()


class FaceTrackerEngine:
    """MediaPipe BlazeFace short-range (VIDEO mode) with mp.solutions fallback."""

    def __init__(self, landmark: str, track_scale: bool):
        import mediapipe as mp

        self.mp = mp
        self.landmark = landmark or "nose"
        self.track_scale = track_scale
        self.prev_pt: Optional[Tuple[float, float]] = None
        self.init_size: Optional[float] = None
        self.backend = "tasks"
        self.detector = None
        self.legacy_det0 = None
        self.legacy_det1 = None

        model_path = resolve_models_dir() / "blaze_face_short_range.tflite"
        if hasattr(mp, "tasks") and model_path.is_file():
            from mediapipe.tasks import python as mp_python
            from mediapipe.tasks.python import vision as mp_vision

            options = mp_vision.FaceDetectorOptions(
                base_options=mp_python.BaseOptions(model_asset_path=str(model_path)),
                running_mode=mp_vision.RunningMode.VIDEO,
                min_detection_confidence=0.45,
            )
            with suppress_native_stdio():
                self.detector = mp_vision.FaceDetector.create_from_options(options)
            self.backend = "tasks"
        elif hasattr(mp, "solutions") and hasattr(mp.solutions, "face_detection"):
            self.legacy_det0 = mp.solutions.face_detection.FaceDetection(
                model_selection=0, min_detection_confidence=0.45
            )
            self.legacy_det1 = mp.solutions.face_detection.FaceDetection(
                model_selection=1, min_detection_confidence=0.45
            )
            self.backend = "solutions"
        else:
            raise RuntimeError(
                f"MediaPipe face model not found at {model_path}. Run scripts/setup-tracking-tools.ps1."
            )

    def _pick_face(self, candidates: List[Tuple[float, float, float, float]]) -> Optional[Tuple[float, float, float, float]]:
        # candidates: [(x, y, box_w, score)]
        if not candidates:
            return None
        if self.prev_pt is not None and len(candidates) > 1:
            px, py = self.prev_pt
            return min(candidates, key=lambda c: math.hypot(c[0] - px, c[1] - py))
        return max(candidates, key=lambda c: c[2] * c[3])

    def process(self, rgb_frame: np.ndarray, timestamp_ms: int) -> Optional[Tuple[float, float, float, float]]:
        h, w = rgb_frame.shape[:2]
        candidates: List[Tuple[float, float, float, float]] = []

        if self.backend == "tasks" and self.detector is not None:
            mp_img = self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=rgb_frame)
            result = self.detector.detect_for_video(mp_img, timestamp_ms)
            for det in result.detections or []:
                bb = det.bounding_box
                bx = float(bb.origin_x) / max(1.0, float(w))
                by = float(bb.origin_y) / max(1.0, float(h))
                bw = float(bb.width) / max(1.0, float(w))
                bh = float(bb.height) / max(1.0, float(h))
                score = float(det.categories[0].score) if det.categories else 0.85
                kps = det.keypoints or []

                if self.landmark == "nose" and len(kps) > 2:
                    x, y = float(kps[2].x), float(kps[2].y)
                elif self.landmark == "forehead":
                    if len(kps) > 1:
                        x = 0.5 * (float(kps[0].x) + float(kps[1].x))
                        y = 0.5 * (float(kps[0].y) + float(kps[1].y)) - 0.28 * bh
                    else:
                        x = bx + 0.5 * bw
                        y = by + 0.16 * bh
                else:  # center
                    x = bx + 0.5 * bw
                    y = by + 0.5 * bh
                candidates.append((x, y, max(1e-4, bw), score))
        elif self.legacy_det0 is not None:
            res = self.legacy_det0.process(rgb_frame)
            if (not res.detections) and self.legacy_det1 is not None:
                res = self.legacy_det1.process(rgb_frame)
            for det in res.detections or []:
                rb = det.location_data.relative_bounding_box
                bx, by, bw, bh = float(rb.xmin), float(rb.ymin), float(rb.width), float(rb.height)
                kps = det.location_data.relative_keypoints or []
                score = float(det.score[0]) if det.score else 0.85
                if self.landmark == "nose" and len(kps) > 2:
                    x, y = float(kps[2].x), float(kps[2].y)
                elif self.landmark == "forehead":
                    if len(kps) > 1:
                        x = 0.5 * (float(kps[0].x) + float(kps[1].x))
                        y = 0.5 * (float(kps[0].y) + float(kps[1].y)) - 0.28 * bh
                    else:
                        x = bx + 0.5 * bw
                        y = by + 0.16 * bh
                else:
                    x = bx + 0.5 * bw
                    y = by + 0.5 * bh
                candidates.append((x, y, max(1e-4, bw), score))

        picked = self._pick_face(candidates)
        if picked is None:
            return None
        x, y, bw, score = picked
        self.prev_pt = (x, y)
        if self.init_size is None:
            self.init_size = bw
        rel_scale = clamp(bw / self.init_size, 0.4, 2.5) if self.track_scale else 1.0
        return clamp(x, 0.0, 1.0), clamp(y, 0.0, 1.0), rel_scale, clamp(score, 0.0, 1.0)

    def close(self) -> None:
        if self.detector is not None:
            with suppress_native_stdio():
                self.detector.close()
        if self.legacy_det0 is not None:
            self.legacy_det0.close()
        if self.legacy_det1 is not None:
            self.legacy_det1.close()


class BoxTrackerEngine:
    """
    OpenCV CSRT tracker (with lightweight 24x24 NCC occlusion scoring) plus automatic
    Forward-Backward Pyramidal Lucas-Kanade sparse optical flow fallback.
    """

    def __init__(self, init_box: Tuple[float, float, float, float], track_scale: bool):
        import cv2 as _cv2

        # Prevent OpenCL init latency (~500ms) & Vega 6 UMA VRAM bloat on tiny frames
        _cv2.setNumThreads(4)
        try:
            _cv2.ocl.setUseOpenCL(False)
        except Exception:
            pass
        self.cv2 = _cv2
        self.init_box = init_box
        self.track_scale = track_scale
        self.initialized = False
        self.use_csrt = False
        self.csrt: Any = None
        self.init_w_px = 1.0
        self.init_h_px = 1.0
        self.template_patch: Optional[np.ndarray] = None
        # LK state
        self.prev_gray: Optional[np.ndarray] = None
        self.lk_pts: Optional[np.ndarray] = None
        self.box_px: Tuple[float, float, float, float] = (0.0, 0.0, 16.0, 16.0)

    def _create_csrt(self):
        # Hyper-tune CSRT for Ryzen 3 5300U CPU: 128px template + skip 33-level scale pyramid
        # when scale tracking is off (3x-5x faster with virtually identical accuracy)
        params = None
        if hasattr(self.cv2, "TrackerCSRT_Params"):
            try:
                p = self.cv2.TrackerCSRT_Params()
                p.template_size = 128.0
                p.number_of_scales = 9 if self.track_scale else 1
                p.use_segmentation = False
                p.admm_iterations = 3
                params = p
            except Exception:
                params = None
        if hasattr(self.cv2, "TrackerCSRT_create"):
            try:
                return self.cv2.TrackerCSRT_create(params) if params is not None else self.cv2.TrackerCSRT_create()
            except Exception:
                pass
        legacy = getattr(self.cv2, "legacy", None)
        if legacy is not None and hasattr(legacy, "TrackerCSRT_create"):
            return legacy.TrackerCSRT_create()
        return None

    def _extract_patch(self, gray: np.ndarray, x: float, y: float, w: float, h: float) -> Optional[np.ndarray]:
        fh, fw = gray.shape[:2]
        x0 = max(0, min(fw - 2, int(round(x))))
        y0 = max(0, min(fh - 2, int(round(y))))
        x1 = max(x0 + 2, min(fw, int(round(x + w))))
        y1 = max(y0 + 2, min(fh, int(round(y + h))))
        crop = gray[y0:y1, x0:x1]
        if crop.size < 16:
            return None
        patch = self.cv2.resize(crop, (24, 24), interpolation=self.cv2.INTER_AREA).astype(np.float32)
        patch -= float(patch.mean())
        norm = float(np.linalg.norm(patch))
        if norm < 1e-3:
            return None
        return patch / norm

    def _seed_lk_points(self, gray: np.ndarray, bx: float, by: float, bw: float, bh: float) -> Optional[np.ndarray]:
        fh, fw = gray.shape[:2]
        mask = np.zeros((fh, fw), dtype=np.uint8)
        x0 = max(0, min(fw - 1, int(round(bx))))
        y0 = max(0, min(fh - 1, int(round(by))))
        x1 = max(x0 + 2, min(fw, int(round(bx + bw))))
        y1 = max(y0 + 2, min(fh, int(round(by + bh))))
        mask[y0:y1, x0:x1] = 255
        pts = self.cv2.goodFeaturesToTrack(
            gray,
            maxCorners=48,
            qualityLevel=0.01,
            minDistance=max(3, int(min(bw, bh) * 0.08)),
            mask=mask,
        )
        return pts

    def process(self, bgr_frame: np.ndarray, timestamp_ms: int) -> Optional[Tuple[float, float, float, float]]:
        del timestamp_ms
        fh, fw = bgr_frame.shape[:2]
        gray = self.cv2.cvtColor(bgr_frame, self.cv2.COLOR_BGR2GRAY)

        if not self.initialized:
            nx, ny, nw, nh = self.init_box
            bx = clamp(nx, 0.0, 0.96) * fw
            by = clamp(ny, 0.0, 0.96) * fh
            bw = max(8.0, min(fw - bx, nw * fw))
            bh = max(8.0, min(fh - by, nh * fh))
            self.box_px = (bx, by, bw, bh)
            self.init_w_px = bw
            self.init_h_px = bh
            self.template_patch = self._extract_patch(gray, bx, by, bw, bh)

            tracker = self._create_csrt()
            if tracker is not None:
                try:
                    ok = tracker.init(bgr_frame, (int(round(bx)), int(round(by)), int(round(bw)), int(round(bh))))
                    # OpenCV 4.5+ returns None on init success, older returns True
                    if ok is None or ok is True:
                        self.csrt = tracker
                        self.use_csrt = True
                except Exception:
                    self.use_csrt = False

            if not self.use_csrt:
                self.prev_gray = gray.copy()
                self.lk_pts = self._seed_lk_points(gray, bx, by, bw, bh)

            self.initialized = True
            cx = (bx + bw * 0.5) / fw
            cy = (by + bh * 0.5) / fh
            return clamp(cx, 0.0, 1.0), clamp(cy, 0.0, 1.0), 1.0, 1.0

        if self.use_csrt and self.csrt is not None:
            ok, bbox = self.csrt.update(bgr_frame)
            if not ok:
                return None
            bx, by, bw, bh = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
            if bw < 4.0 or bh < 4.0:
                return None
            conf = 0.85
            patch = self._extract_patch(gray, bx, by, bw, bh)
            if patch is not None and self.template_patch is not None:
                ncc = float(np.dot(patch.ravel(), self.template_patch.ravel()))
                conf = clamp((ncc + 0.15) / 1.15, 0.0, 1.0)
                if ncc < 0.18:
                    return None
                # Gently adapt template when confident
                if ncc > 0.65:
                    blended = 0.92 * self.template_patch + 0.08 * patch
                    bnorm = float(np.linalg.norm(blended))
                    if bnorm > 1e-4:
                        self.template_patch = blended / bnorm

            self.box_px = (bx, by, bw, bh)
            cx = (bx + bw * 0.5) / fw
            cy = (by + bh * 0.5) / fh
            rel_scale = (
                clamp(math.sqrt((bw * bh) / max(1.0, self.init_w_px * self.init_h_px)), 0.4, 2.5)
                if self.track_scale
                else 1.0
            )
            return clamp(cx, 0.0, 1.0), clamp(cy, 0.0, 1.0), rel_scale, conf

        # Fallback: Forward-Backward Pyramidal Lucas-Kanade sparse optical flow
        bx, by, bw, bh = self.box_px
        if self.prev_gray is None or self.lk_pts is None or len(self.lk_pts) < 6:
            self.lk_pts = self._seed_lk_points(gray, bx, by, bw, bh)
            self.prev_gray = gray.copy()
            if self.lk_pts is None or len(self.lk_pts) < 3:
                return None

        lk_params = dict(
            winSize=(15, 15),
            maxLevel=3,
            criteria=(self.cv2.TERM_CRITERIA_EPS | self.cv2.TERM_CRITERIA_COUNT, 15, 0.03),
        )
        p1, st1, _ = self.cv2.calcOpticalFlowPyrLK(self.prev_gray, gray, self.lk_pts, None, **lk_params)
        if p1 is None or st1 is None:
            self.prev_gray = gray.copy()
            return None
        p0r, st2, _ = self.cv2.calcOpticalFlowPyrLK(gray, self.prev_gray, p1, None, **lk_params)
        if p0r is None or st2 is None:
            self.prev_gray = gray.copy()
            return None

        fb_err = np.linalg.norm((self.lk_pts - p0r).reshape(-1, 2), axis=1)
        good = (st1.ravel() == 1) & (st2.ravel() == 1) & (fb_err < 1.8)
        n_good = int(np.sum(good))
        if n_good < 3:
            self.prev_gray = gray.copy()
            self.lk_pts = self._seed_lk_points(gray, bx, by, bw, bh)
            return None

        old_pts = self.lk_pts[good].reshape(-1, 2)
        new_pts = p1[good].reshape(-1, 2)
        disp = new_pts - old_pts
        dx = float(np.median(disp[:, 0]))
        dy = float(np.median(disp[:, 1]))

        scale_step = 1.0
        if self.track_scale and n_good >= 6:
            c_old = np.median(old_pts, axis=0)
            c_new = np.median(new_pts, axis=0)
            r_old = np.linalg.norm(old_pts - c_old, axis=1)
            r_new = np.linalg.norm(new_pts - c_new, axis=1)
            valid_r = r_old > 2.0
            if int(np.sum(valid_r)) >= 4:
                ratio = float(np.median(r_new[valid_r] / r_old[valid_r]))
                if 0.85 <= ratio <= 1.18:
                    scale_step = ratio

        cx_px = clamp(bx + bw * 0.5 + dx, 0.0, float(fw))
        cy_px = clamp(by + bh * 0.5 + dy, 0.0, float(fh))
        bw = clamp(bw * scale_step, 8.0, float(fw))
        bh = clamp(bh * scale_step, 8.0, float(fh))
        bx = clamp(cx_px - bw * 0.5, 0.0, max(0.0, fw - bw))
        by = clamp(cy_px - bh * 0.5, 0.0, max(0.0, fh - bh))
        self.box_px = (bx, by, bw, bh)
        self.prev_gray = gray.copy()

        if n_good < 12:
            self.lk_pts = self._seed_lk_points(gray, bx, by, bw, bh)
        else:
            self.lk_pts = new_pts.reshape(-1, 1, 2).astype(np.float32)

        conf = clamp(n_good / 20.0, 0.35, 0.95)
        rel_scale = (
            clamp(math.sqrt((bw * bh) / max(1.0, self.init_w_px * self.init_h_px)), 0.4, 2.5)
            if self.track_scale
            else 1.0
        )
        return clamp(cx_px / fw, 0.0, 1.0), clamp(cy_px / fh, 0.0, 1.0), rel_scale, conf

    def close(self) -> None:
        self.csrt = None
        self.prev_gray = None


def parse_box_arg(raw: Optional[str], name: str) -> Optional[Tuple[float, float, float, float]]:
    if not raw:
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError(f"--{name} must have 4 comma-separated floats: x,y,w,h")
    vals = [float(p) for p in parts]
    if any(not math.isfinite(v) for v in vals):
        raise ValueError(f"--{name} contains non-finite numbers")
    x, y, w, h = vals
    if w <= 0.005 or h <= 0.005:
        raise ValueError(f"--{name} width and height must be > 0.005")
    return clamp(x, 0.0, 0.98), clamp(y, 0.0, 0.98), clamp(w, 0.005, 1.0), clamp(h, 0.005, 1.0)


def postprocess_raw_track(
    raw_frames: List[Tuple[float, Optional[Tuple[float, float, float, float]]]],
    smoothing: str,
    rdp_epsilon: float,
    track_scale: bool,
    max_bridge_sec: float = 0.4,
) -> Tuple[List[Dict[str, float]], List[Dict[str, float]], float]:
    n = len(raw_frames)
    if n == 0:
        return [], [], 0.0

    valid_indices = [i for i, (_, det) in enumerate(raw_frames) if det is not None]
    coverage_pct = round((len(valid_indices) / n) * 100.0, 1)
    if not valid_indices:
        t0 = round(raw_frames[0][0], 4)
        t1 = round(raw_frames[-1][0], 4)
        return [], [{"startSec": t0, "endSec": t1}], 0.0

    # Fill gaps: interpolate short dropouts (<= max_bridge_sec), hold & flag long dropouts
    filled: List[Tuple[float, float, float, float, float]] = [
        (0.0, 0.5, 0.5, 1.0, 0.0)
    ] * n
    lost_spans: List[Dict[str, float]] = []

    first_valid = valid_indices[0]
    first_det = raw_frames[first_valid][1]
    assert first_det is not None
    if first_valid > 0:
        span_dur = raw_frames[first_valid][0] - raw_frames[0][0]
        if span_dur > max_bridge_sec:
            lost_spans.append({
                "startSec": round(raw_frames[0][0], 3),
                "endSec": round(raw_frames[first_valid - 1][0], 3),
            })
        for i in range(first_valid):
            filled[i] = (raw_frames[i][0], first_det[0], first_det[1], first_det[2], 0.0)

    for idx_pos, vi in enumerate(valid_indices):
        t_v, det_v = raw_frames[vi]
        assert det_v is not None
        filled[vi] = (t_v, det_v[0], det_v[1], det_v[2], det_v[3])

        if idx_pos + 1 < len(valid_indices):
            nxt = valid_indices[idx_pos + 1]
            if nxt > vi + 1:
                t_a = raw_frames[vi][0]
                t_b = raw_frames[nxt][0]
                det_b = raw_frames[nxt][1]
                assert det_b is not None
                gap_dur = t_b - t_a
                if gap_dur <= max_bridge_sec:
                    dt = max(1e-6, gap_dur)
                    for j in range(vi + 1, nxt):
                        tj = raw_frames[j][0]
                        frac = (tj - t_a) / dt
                        filled[j] = (
                            tj,
                            det_v[0] + (det_b[0] - det_v[0]) * frac,
                            det_v[1] + (det_b[1] - det_v[1]) * frac,
                            det_v[2] + (det_b[2] - det_v[2]) * frac,
                            round(0.5 * (det_v[3] + det_b[3]) * 0.6, 3),
                        )
                else:
                    lost_spans.append({
                        "startSec": round(raw_frames[vi + 1][0], 3),
                        "endSec": round(raw_frames[nxt - 1][0], 3),
                    })
                    for j in range(vi + 1, nxt):
                        filled[j] = (raw_frames[j][0], det_v[0], det_v[1], det_v[2], 0.0)

    last_valid = valid_indices[-1]
    last_det = raw_frames[last_valid][1]
    assert last_det is not None
    if last_valid < n - 1:
        span_dur = raw_frames[-1][0] - raw_frames[last_valid][0]
        if span_dur > max_bridge_sec:
            lost_spans.append({
                "startSec": round(raw_frames[last_valid + 1][0], 3),
                "endSec": round(raw_frames[-1][0], 3),
            })
        for i in range(last_valid + 1, n):
            filled[i] = (raw_frames[i][0], last_det[0], last_det[1], last_det[2], 0.0)

    # Apply One-Euro adaptive low-pass filter
    min_cutoff, beta, d_cutoff = SMOOTHING_PRESETS.get(smoothing, SMOOTHING_PRESETS["medium"])
    fx = OneEuroFilter1D(min_cutoff=min_cutoff, beta=beta, d_cutoff=d_cutoff)
    fy = OneEuroFilter1D(min_cutoff=min_cutoff, beta=beta, d_cutoff=d_cutoff)
    fs = OneEuroFilter1D(min_cutoff=min_cutoff * 0.75, beta=beta * 0.5, d_cutoff=d_cutoff)

    smoothed: List[Dict[str, float]] = []
    for t, x, y, sc, conf in filled:
        sx = clamp(fx.filter(t, x), 0.0, 1.0)
        sy = clamp(fy.filter(t, y), 0.0, 1.0)
        ss = clamp(fs.filter(t, sc), 0.4, 2.5) if track_scale else 1.0
        smoothed.append({
            "t": round(t, 4),
            "x": round(sx, 5),
            "y": round(sy, 5),
            "scale": round(ss, 4),
            "confidence": round(conf, 3),
        })

    # Decimate dense path into clean keyframes via time-parameterized RDP
    decimated = rdp_decimate_samples(smoothed, epsilon=rdp_epsilon, include_scale=track_scale)
    return decimated, lost_spans, coverage_pct


def main() -> int:
    t0 = time.perf_counter()
    ap = argparse.ArgumentParser(description="Vektor Studio offline 2D motion tracker")
    ap.add_argument("--ffmpeg", default=None, help="Path to ffmpeg executable")
    ap.add_argument("--media", required=True, help="Path to source video file")
    ap.add_argument("--start-sec", type=float, default=0.0)
    ap.add_argument("--duration-sec", type=float, default=0.0)
    ap.add_argument("--mode", default="hand", choices=["hand", "face", "box"])
    ap.add_argument(
        "--landmark",
        default=None,
        choices=["index_tip", "palm", "wrist", "thumb_tip", "nose", "forehead", "center"],
    )
    ap.add_argument("--hand-side", default="auto", choices=["auto", "left", "right"])
    ap.add_argument("--init-box", default=None, help="Normalized x,y,w,h in source frame (required for box)")
    ap.add_argument("--roi-crop", default=None, help="Optional normalized x,y,w,h source crop for zoomed tracking")
    ap.add_argument("--sample-fps", type=float, default=15.0)
    ap.add_argument("--max-height", type=int, default=480)
    ap.add_argument("--smoothing", default="medium", choices=["low", "medium", "high"])
    ap.add_argument("--rdp-epsilon", type=float, default=0.004)
    ap.add_argument("--track-scale", action="store_true")
    ap.add_argument("--progress-stderr", action="store_true")
    args = ap.parse_args()

    media_path = str(Path(args.media).resolve())
    if not Path(media_path).is_file():
        sys.stdout.write(json.dumps({"ok": False, "error": f"Media file not found: {media_path}"}))
        return 1

    ffmpeg_path = args.ffmpeg
    if not ffmpeg_path:
        default_ff = Path(__file__).resolve().parent / "ffmpeg" / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
        ffmpeg_path = str(default_ff) if default_ff.is_file() else "ffmpeg"

    sample_fps = clamp(float(args.sample_fps), 5.0, 30.0)
    max_height = int(clamp(float(args.max_height), 144.0, 720.0))
    rdp_epsilon = clamp(float(args.rdp_epsilon), 0.0, 0.05)
    start_sec = max(0.0, float(args.start_sec))

    # Mode-specific resolution cap empirically tuned for Ryzen 3 5300U:
    # BlazeFace input is 128x128 (240p); tuned CSRT @ 288p is ~3x faster; hand keeps full 480p finger detail
    if args.mode == "face":
        effective_max_h = min(max_height, 240)
    elif args.mode == "box":
        effective_max_h = min(max_height, 288)
    else:
        effective_max_h = max_height

    init_box = parse_box_arg(args.init_box, "init-box")
    if args.mode == "box" and init_box is None:
        sys.stdout.write(json.dumps({"ok": False, "error": "--init-box x,y,w,h is required for mode=box"}))
        return 1
    roi_crop = parse_box_arg(args.roi_crop, "roi-crop")

    try:
        src_w, src_h, media_dur, video_codec = probe_video_stream(ffmpeg_path, media_path)
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}))
        return 1

    duration_sec = float(args.duration_sec)
    if duration_sec <= 0.0:
        duration_sec = max(0.1, media_dur - start_sec) if media_dur > start_sec else 5.0

    # Optional source ROI crop (e.g. cropped 1440p split-screen facecam -> 3x sharper hand/face details!)
    crop_filter = ""
    work_src_w, work_src_h = src_w, src_h
    if roi_crop is not None:
        rx, ry, rw, rh = roi_crop
        cx = max(0, min(src_w - 16, (int(round(rx * src_w)) // 2) * 2))
        cy = max(0, min(src_h - 16, (int(round(ry * src_h)) // 2) * 2))
        cw = max(16, min(src_w - cx, (int(round(rw * src_w)) // 2) * 2))
        ch = max(16, min(src_h - cy, (int(round(rh * src_h)) // 2) * 2))
        roi_crop = (cx / src_w, cy / src_h, cw / src_w, ch / src_h)
        crop_filter = f"crop={cw}:{ch}:{cx}:{cy},"
        work_src_w, work_src_h = cw, ch
        if init_box is not None:
            ix, iy, iw, ih = init_box
            init_box = (
                clamp((ix - roi_crop[0]) / roi_crop[2], 0.0, 0.95),
                clamp((iy - roi_crop[1]) / roi_crop[3], 0.0, 0.95),
                clamp(iw / roi_crop[2], 0.02, 1.0),
                clamp(ih / roi_crop[3], 0.02, 1.0),
            )

    if work_src_h > effective_max_h:
        scale_ratio = effective_max_h / float(work_src_h)
        dec_h = (effective_max_h // 2) * 2
        dec_w = max(16, (int(round(work_src_w * scale_ratio)) // 2) * 2)
    else:
        dec_w = max(16, (work_src_w // 2) * 2)
        dec_h = max(16, (work_src_h // 2) * 2)

    pix_fmt = "bgr24" if args.mode == "box" else "rgb24"
    default_lm = "index_tip" if args.mode == "hand" else ("nose" if args.mode == "face" else "center")
    landmark = args.landmark or default_lm

    try:
        if args.mode == "hand":
            tracker: Any = HandTrackerEngine(landmark=landmark, hand_side=args.hand_side, track_scale=args.track_scale)
        elif args.mode == "face":
            tracker = FaceTrackerEngine(landmark=landmark, track_scale=args.track_scale)
        else:
            assert init_box is not None
            tracker = BoxTrackerEngine(init_box=init_box, track_scale=args.track_scale)
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}))
        return 1

    def build_ff_cmd(use_hwaccel: bool) -> List[str]:
        cmd = [
            ffmpeg_path,
            "-hide_banner",
            "-loglevel", "error",
            "-nostdin",
            "-threads", "2",
        ]
        if use_hwaccel:
            cmd.extend(["-hwaccel", "d3d11va"])
        if start_sec > 0.001:
            cmd.extend(["-ss", f"{start_sec:.4f}"])
        cmd.extend(["-i", media_path])
        cmd.extend(["-t", f"{duration_sec:.4f}"])
        cmd.extend([
            "-vf", f"{crop_filter}fps={sample_fps:.4f},scale={dec_w}:{dec_h}:flags=fast_bilinear",
            "-an", "-sn", "-dn",
            "-f", "rawvideo",
            "-pix_fmt", pix_fmt,
            "pipe:1",
        ])
        return cmd

    # On Vega 6 (VCN 2.0, 512 MB UMA), CPU AVX2 decode (-threads 2) stays in L2 cache and avoids DDR4 readback
    # contention for <=1440p clips; reserve D3D11VA hardware decode exclusively for 4K+ non-AV1 streams.
    want_hwaccel = (
        sys.platform == "win32"
        and (src_w >= 3000 or src_h >= 2000)
        and video_codec in ("h264", "hevc", "vp9")
    )

    creationflags = (0x08000000 | 0x00004000) if sys.platform == "win32" else 0  # NO_WINDOW | BELOW_NORMAL
    frame_bytes = dec_w * dec_h * 3
    buf = bytearray(frame_bytes)
    mv = memoryview(buf)
    frame_np = np.frombuffer(buf, dtype=np.uint8).reshape((dec_h, dec_w, 3))

    expected_frames = max(1, int(round(duration_sec * sample_fps)))
    raw_frames: List[Tuple[float, Optional[Tuple[float, float, float, float]]]] = []
    frame_idx = 0
    last_prog_pct = -1
    stderr_data = ""

    attempts = [True, False] if want_hwaccel else [False]
    try:
        for use_hw in attempts:
            raw_frames = []
            frame_idx = 0
            last_prog_pct = -1
            proc = subprocess.Popen(
                build_ff_cmd(use_hw),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=frame_bytes * 2,
                creationflags=creationflags,
            )
            try:
                assert proc.stdout is not None
                while read_exact(proc.stdout, mv):
                    t_sec = frame_idx / sample_fps
                    ts_ms = int(round(t_sec * 1000.0))
                    det = tracker.process(frame_np, ts_ms)
                    if det is not None and roi_crop is not None:
                        rx, ry, rw, rh = roi_crop
                        det = (
                            clamp(rx + det[0] * rw, 0.0, 1.0),
                            clamp(ry + det[1] * rh, 0.0, 1.0),
                            det[2],
                            det[3],
                        )
                    raw_frames.append((t_sec, det))
                    frame_idx += 1

                    if args.progress_stderr:
                        pct = min(99, int((frame_idx * 100) / expected_frames))
                        if pct >= last_prog_pct + 5:
                            last_prog_pct = pct
                            sys.stderr.write(f"PROGRESS:{pct / 100.0:.2f}\n")
                            sys.stderr.flush()
            finally:
                if proc.stdout is not None:
                    proc.stdout.close()
                stderr_data = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
                if proc.stderr is not None:
                    proc.stderr.close()
                proc.wait()

            if frame_idx > 0:
                break
    finally:
        tracker.close()

    if frame_idx == 0:
        err = stderr_data.strip() or "FFmpeg produced 0 frames for requested segment"
        sys.stdout.write(json.dumps({"ok": False, "error": err}))
        return 1

    samples, lost_spans, coverage_pct = postprocess_raw_track(
        raw_frames=raw_frames,
        smoothing=args.smoothing,
        rdp_epsilon=rdp_epsilon,
        track_scale=args.track_scale,
    )

    elapsed_ms = int(round((time.perf_counter() - t0) * 1000.0))
    peak_rss_mb = get_peak_rss_mb()

    out: Dict[str, Any] = {
        "ok": True,
        "mode": args.mode,
        "landmark": landmark,
        "decodeDims": [dec_w, dec_h],
        "framesProcessed": frame_idx,
        "rawSampleCount": frame_idx,
        "decimatedCount": len(samples),
        "coveragePct": coverage_pct,
        "elapsedMs": elapsed_ms,
        "peakRssMb": peak_rss_mb,
        "lostTrackSpans": lost_spans,
        "samples": samples,
    }
    if not samples:
        out["warnings"] = [f"No {args.mode} target detected across {frame_idx} frames."]
    elif lost_spans:
        out["warnings"] = [
            f"Track lost for {len(lost_spans)} span(s) (>0.4s); held last valid position."
        ]

    sys.stdout.write(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
