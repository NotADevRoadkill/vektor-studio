import type {
  AudioReactiveBinding,
  EasingKind,
  SpeedRampPoint,
  TimelineClip,
} from '../types/project';

/**
 * Solves a CSS-style cubic Bezier timing curve (0,0) -> (x1,y1) -> (x2,y2) -> (1,1)
 * for input progress x in [0, 1] using hybrid Newton-Raphson + bisection.
 */
export function evaluateCubicBezier(
  x: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const tClamped = Math.max(0, Math.min(1, x));
  if (tClamped <= 0) return 0;
  if (tClamped >= 1) return 1;

  const cx1 = Math.max(0, Math.min(1, x1));
  const cx2 = Math.max(0, Math.min(1, x2));

  const sampleX = (u: number) =>
    3 * (1 - u) * (1 - u) * u * cx1 + 3 * (1 - u) * u * u * cx2 + u * u * u;
  const sampleDX = (u: number) =>
    3 * (1 - u) * (1 - u) * cx1 + 6 * (1 - u) * u * (cx2 - cx1) + 3 * u * u * (1 - cx2);
  const sampleY = (u: number) =>
    3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;

  let u = tClamped;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - tClamped;
    if (Math.abs(err) < 1e-6) return sampleY(u);
    const d = sampleDX(u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
    if (u < 0 || u > 1) break;
  }

  // Guaranteed-convergent bisection fallback
  let lo = 0;
  let hi = 1;
  u = tClamped;
  for (let i = 0; i < 16; i++) {
    const xm = sampleX(u);
    if (Math.abs(xm - tClamped) < 1e-6) break;
    if (xm < tClamped) lo = u;
    else hi = u;
    u = 0.5 * (lo + hi);
  }
  return sampleY(u);
}

export function evaluateEasing(
  rawT: number,
  easing: EasingKind = 'linear',
  bezier?: [number, number, number, number]
): number {
  const t = Math.max(0, Math.min(1, rawT));
  if (easing === 'bezier' && bezier && bezier.length === 4) {
    return evaluateCubicBezier(t, bezier[0], bezier[1], bezier[2], bezier[3]);
  }
  if (easing === 'easeInOut') {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }
  if (easing === 'easeOut') {
    return 1 - Math.pow(1 - t, 3);
  }
  if (easing === 'easeOutBack') {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }
  return t;
}

export function hasActiveSpeedRamp(clip: TimelineClip): boolean {
  return Boolean(clip.speedRamp && clip.speedRamp.length >= 2);
}

function sortedRamp(points: SpeedRampPoint[]): SpeedRampPoint[] {
  let ok = true;
  for (let i = 1; i < points.length; i++) {
    if (points[i].timeOffsetSec < points[i - 1].timeOffsetSec) {
      ok = false;
      break;
    }
  }
  return ok ? points : [...points].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
}

/**
 * Evaluates instantaneous playback speed at `localTimeSec` (output timeline offset).
 */
export function evaluateSpeedRampSpeed(clip: TimelineClip, localTimeSec: number): number {
  if (!clip.speedRamp || clip.speedRamp.length === 0) {
    return Math.max(0.05, clip.speed || 1);
  }
  const pts = sortedRamp(clip.speedRamp);
  if (pts.length === 1 || localTimeSec <= pts[0].timeOffsetSec) {
    return Math.max(0.05, pts[0].speed);
  }
  if (localTimeSec >= pts[pts.length - 1].timeOffsetSec) {
    return Math.max(0.05, pts[pts.length - 1].speed);
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (localTimeSec >= a.timeOffsetSec && localTimeSec <= b.timeOffsetSec) {
      const span = Math.max(1e-5, b.timeOffsetSec - a.timeOffsetSec);
      const p = evaluateEasing((localTimeSec - a.timeOffsetSec) / span, b.easing ?? 'easeInOut');
      return Math.max(0.05, a.speed + (b.speed - a.speed) * p);
    }
  }
  return Math.max(0.05, clip.speed || 1);
}

/**
 * Integrates the clip's speed curve from [0, localTimeSec] using Simpson's / composite midpoint
 * integration (24 steps/sec) to yield the exact source timestamp in seconds.
 */
export function evaluateSpeedRampSourceTime(clip: TimelineClip, localTimeSec: number): number {
  const t = Math.max(0, localTimeSec);
  if (!hasActiveSpeedRamp(clip)) {
    return clip.sourceInSec + t * Math.max(0.05, clip.speed || 1);
  }
  const steps = Math.max(8, Math.min(240, Math.ceil(t * 24)));
  const dt = t / steps;
  let integral = 0;
  for (let i = 0; i < steps; i++) {
    const midT = (i + 0.5) * dt;
    integral += evaluateSpeedRampSpeed(clip, midT) * dt;
  }
  return clip.sourceInSec + integral;
}

export interface AudioReactiveDeltas {
  scale: number;
  shake: number;
  z: number;
  rotY: number;
  exposure: number;
}

export const ZERO_AUDIO_REACTIVE: AudioReactiveDeltas = {
  scale: 0,
  shake: 0,
  z: 0,
  rotY: 0,
  exposure: 0,
};

/**
 * Samples normalized peak energy [0..1] from a VKPK peak buffer at `sourceTimeSec`
 * with exponential smoothing over a trailing window.
 */
export function samplePeakEnergy(
  peaks: Uint8Array,
  binsPerSec: number,
  sourceTimeSec: number,
  smoothing = 0.35
): number {
  if (peaks.length === 0 || binsPerSec <= 0) return 0;
  const centerIdx = Math.floor(sourceTimeSec * binsPerSec);
  const windowBins = Math.max(1, Math.min(16, Math.round(1 + smoothing * 12)));
  let acc = 0;
  let weightSum = 0;
  for (let k = 0; k < windowBins; k++) {
    const idx = centerIdx - k;
    if (idx < 0 || idx >= peaks.length) continue;
    const w = Math.pow(Math.max(0.15, smoothing), k);
    acc += (peaks[idx] / 255) * w;
    weightSum += w;
  }
  return weightSum > 0 ? Math.min(1, acc / weightSum) : 0;
}

/**
 * Computes additive audio-reactive deltas for a clip given a peak-level lookup callback.
 */
export function evaluateAudioReactiveBindings(
  bindings: AudioReactiveBinding[] | undefined,
  getTrackLevel: (sourceTrackId: string, smoothing: number) => number
): AudioReactiveDeltas {
  if (!bindings || bindings.length === 0) return ZERO_AUDIO_REACTIVE;
  const out: AudioReactiveDeltas = { scale: 0, shake: 0, z: 0, rotY: 0, exposure: 0 };
  for (const b of bindings) {
    if (!b.enabled) continue;
    const raw = getTrackLevel(b.sourceTrackId, b.smoothing ?? 0.35);
    const thresh = b.threshold ?? 0.15;
    const norm = raw > thresh ? (raw - thresh) / Math.max(0.05, 1 - thresh) : 0;
    const drive = norm * (b.sensitivity ?? 0.5);
    switch (b.target) {
      case 'scale':
        out.scale += drive * 0.25;
        break;
      case 'shake':
        out.shake += drive * 0.6;
        break;
      case 'z':
        out.z += drive * 0.35;
        break;
      case 'rotY':
        out.rotY += drive * 28;
        break;
      case 'exposure':
        out.exposure += drive * 0.45;
        break;
    }
  }
  return out;
}
