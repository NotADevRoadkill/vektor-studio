import { evaluateKeyframedValue } from '../state/editorStore';
import type {
  ClipTransform,
  Keyframe,
  TimelineClip,
  ViewportMask,
} from '../types/project';

export interface MotionTrackSample {
  /** Seconds relative to start of tracked source media segment */
  t: number;
  /** Normalized horizontal coordinate in decoded source frame (0..1) */
  x: number;
  /** Normalized vertical coordinate in decoded source frame (0..1) */
  y: number;
  /** Relative scale factor vs initial tracked size (1.0 = baseline) */
  scale?: number;
  /** Per-frame tracker confidence (0..1) */
  confidence?: number;
}

export interface NormalizedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SourceFrameGeometry {
  srcWidth: number;
  srcHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  transform: ClipTransform;
}

export interface CanvasPoint {
  u: number; // 0..1 from left
  v: number; // 0..1 from top
  inViewportMask: boolean;
}

export interface SafeZoneBounds {
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
}

export interface TrackOverlapWindow {
  overlapStartSec: number;
  overlapEndSec: number;
  overlapDurationSec: number;
  sourceMediaStartSec: number;
  sourceMediaDurationSec: number;
  targetLocalStartSec: number;
}

export interface BuildTrackKeyframesOptions {
  sourceClip: TimelineClip;
  targetClip: TimelineClip;
  srcWidth: number;
  srcHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  overlapStartSec: number;
  offset?: [number, number]; // ClipTransform -1..1 delta [dx, dy]
  trackScale?: boolean;
  clampToSafeZone?: boolean;
  idPrefix?: string;
}

export interface BuiltTrackResult {
  keyframesX: Keyframe[];
  keyframesY: Keyframe[];
  keyframesScale?: Keyframe[];
  previewPath: Array<{ t: number; u: number; v: number }>;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function r4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * Returns title/UI safe zone bounds in normalized canvas space (0..1).
 * Portrait 9:16 respects TikTok / YouTube Shorts top, right-rail, and bottom caption zones.
 */
export function getSafeZoneBounds(canvasWidth: number, canvasHeight: number): SafeZoneBounds {
  if (canvasHeight > canvasWidth) {
    return { minU: 0.08, maxU: 0.82, minV: 0.12, maxV: 0.78 };
  }
  return { minU: 0.06, maxU: 0.94, minV: 0.06, maxV: 0.94 };
}

function getEffectiveCrop(tr: ClipTransform) {
  const cl = clamp(tr.cropLeft ?? 0, 0, 0.94);
  const cr = clamp(tr.cropRight ?? 0, 0, Math.max(0, 0.95 - cl));
  const ct = clamp(tr.cropTop ?? 0, 0, 0.94);
  const cb = clamp(tr.cropBottom ?? 0, 0, Math.max(0, 0.95 - ct));
  const visWFrac = Math.max(0.05, 1 - cl - cr);
  const visHFrac = Math.max(0.05, 1 - ct - cb);
  return { cl, cr, ct, cb, visWFrac, visHFrac };
}

/**
 * Evaluates a clip's transform at a given local clip time (incorporating keyframed x/y/scale/rotation).
 */
export function evaluateTransformAt(clip: TimelineClip, localTimeSec: number): ClipTransform {
  return {
    ...clip.transform,
    x: evaluateKeyframedValue(clip, 'x', localTimeSec),
    y: evaluateKeyframedValue(clip, 'y', localTimeSec),
    scale: evaluateKeyframedValue(clip, 'scale', localTimeSec),
    rotation: evaluateKeyframedValue(clip, 'rotation', localTimeSec),
    opacity: evaluateKeyframedValue(clip, 'opacity', localTimeSec),
  };
}

/**
 * Maps a normalized point (u, v) in [0..1] of the decoded source frame into
 * sequence canvas normalized coordinates (0..1), matching WebGLCompositor.ts and pipeline.rs.
 */
export function sourcePointToCanvas(
  u: number,
  v: number,
  geom: SourceFrameGeometry
): CanvasPoint {
  const sw = Math.max(1, geom.srcWidth);
  const sh = Math.max(1, geom.srcHeight);
  const ow = Math.max(1, geom.canvasWidth);
  const oh = Math.max(1, geom.canvasHeight);
  const tr = geom.transform;

  const { cl, ct, visWFrac, visHFrac } = getEffectiveCrop(tr);
  const cw = sw * visWFrac;
  const ch = sh * visHFrac;
  const scale = clamp(tr.scale || 1, 0.05, 8.0);
  const fitRatio = Math.min(ow / cw, oh / ch);
  const scaledW = cw * fitRatio * scale;
  const scaledH = ch * fitRatio * scale;

  const du = (u - cl) / visWFrac - 0.5;
  const dv = (v - ct) / visHFrac - 0.5;
  let rx = du * scaledW;
  let ry = dv * scaledH;

  if (Math.abs(tr.rotation || 0) > 1e-4) {
    const rad = ((tr.rotation || 0) * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = rx * c - ry * s;
    const ny = rx * s + ry * c;
    rx = nx;
    ry = ny;
  }

  const cx = ow * (0.5 + (tr.x || 0) * 0.5);
  const cy = oh * (0.5 + (tr.y || 0) * 0.5);
  const canvasU = (cx + rx) / ow;
  const canvasV = (cy + ry) / oh;

  const vm: ViewportMask | null | undefined = tr.viewportMask;
  const inViewportMask = vm
    ? canvasU >= vm.x - 1e-4 &&
      canvasU <= vm.x + vm.w + 1e-4 &&
      canvasV >= vm.y - 1e-4 &&
      canvasV <= vm.y + vm.h + 1e-4
    : canvasU >= 0 && canvasU <= 1 && canvasV >= 0 && canvasV <= 1;

  return { u: canvasU, v: canvasV, inViewportMask };
}

/**
 * Exact inverse of `sourcePointToCanvas`: maps a sequence canvas normalized point (canvasU, canvasV)
 * back into source-frame normalized (u, v) in [0..1]. Used by Viewport Box Picker.
 */
export function canvasPointToSource(
  canvasU: number,
  canvasV: number,
  geom: SourceFrameGeometry
): { u: number; v: number } {
  const sw = Math.max(1, geom.srcWidth);
  const sh = Math.max(1, geom.srcHeight);
  const ow = Math.max(1, geom.canvasWidth);
  const oh = Math.max(1, geom.canvasHeight);
  const tr = geom.transform;

  const { cl, ct, visWFrac, visHFrac } = getEffectiveCrop(tr);
  const cw = sw * visWFrac;
  const ch = sh * visHFrac;
  const scale = clamp(tr.scale || 1, 0.05, 8.0);
  const fitRatio = Math.min(ow / cw, oh / ch);
  const scaledW = Math.max(1e-4, cw * fitRatio * scale);
  const scaledH = Math.max(1e-4, ch * fitRatio * scale);

  const cx = ow * (0.5 + (tr.x || 0) * 0.5);
  const cy = oh * (0.5 + (tr.y || 0) * 0.5);
  let rx = canvasU * ow - cx;
  let ry = canvasV * oh - cy;

  if (Math.abs(tr.rotation || 0) > 1e-4) {
    const rad = (-(tr.rotation || 0) * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const nx = rx * c - ry * s;
    const ny = rx * s + ry * c;
    rx = nx;
    ry = ny;
  }

  const du = rx / scaledW;
  const dv = ry / scaledH;
  const u = cl + (du + 0.5) * visWFrac;
  const v = ct + (dv + 0.5) * visHFrac;
  return { u, v };
}

/**
 * Converts a user-dragged box on the sequence preview canvas into an axis-aligned
 * normalized bounding box in source-frame [0..1] coordinates for OpenCV box tracking.
 */
export function canvasBoxToSourceInitBox(
  canvasBox: NormalizedBox,
  geom: SourceFrameGeometry
): NormalizedBox {
  const corners = [
    canvasPointToSource(canvasBox.x, canvasBox.y, geom),
    canvasPointToSource(canvasBox.x + canvasBox.w, canvasBox.y, geom),
    canvasPointToSource(canvasBox.x, canvasBox.y + canvasBox.h, geom),
    canvasPointToSource(canvasBox.x + canvasBox.w, canvasBox.y + canvasBox.h, geom),
  ];
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const pt of corners) {
    if (pt.u < minU) minU = pt.u;
    if (pt.u > maxU) maxU = pt.u;
    if (pt.v < minV) minV = pt.v;
    if (pt.v > maxV) maxV = pt.v;
  }
  const x0 = clamp(minU, 0, 0.96);
  const y0 = clamp(minV, 0, 0.96);
  const x1 = clamp(maxU, x0 + 0.02, 1);
  const y1 = clamp(maxV, y0 + 0.02, 1);
  return {
    x: r4(x0),
    y: r4(y0),
    w: r4(Math.max(0.02, x1 - x0)),
    h: r4(Math.max(0.02, y1 - y0)),
  };
}

/**
 * Returns the target clip's base anchor point in normalized canvas coordinates (0..1)
 * corresponding to `transform.x === 0, transform.y === 0`.
 */
export function getTargetBaseAnchor(targetClip: TimelineClip): { u: number; v: number } {
  if (targetClip.kind === 'text' && targetClip.text) {
    return {
      u: clamp(targetClip.text.x ?? 0.5, 0, 1),
      v: clamp(targetClip.text.y ?? 0.5, 0, 1),
    };
  }
  if (
    targetClip.kind === 'graphic' &&
    targetClip.graphic?.template === 'pill-badge' &&
    targetClip.graphic.pill
  ) {
    return {
      u: clamp(targetClip.graphic.pill.xPosition ?? 0.5, 0, 1),
      v: clamp(targetClip.graphic.pill.yPosition ?? 0.3833, 0, 1),
    };
  }
  return { u: 0.5, v: 0.5 };
}

/**
 * Converts a sequence canvas point (0..1) into target clip `ClipTransform` (-1..1),
 * applying caller offset (in -1..1 units) and optional safe-zone clamping.
 */
export function canvasPointToTargetTransform(
  canvasU: number,
  canvasV: number,
  targetClip: TimelineClip,
  canvasWidth: number,
  canvasHeight: number,
  offset: [number, number] = [0, 0],
  clampToSafeZone = true
): { x: number; y: number; canvasU: number; canvasV: number } {
  let u = canvasU + (offset[0] || 0) * 0.5;
  let v = canvasV + (offset[1] || 0) * 0.5;

  if (clampToSafeZone) {
    const safe = getSafeZoneBounds(canvasWidth, canvasHeight);
    u = clamp(u, safe.minU, safe.maxU);
    v = clamp(v, safe.minV, safe.maxV);
  } else {
    u = clamp(u, -0.5, 1.5);
    v = clamp(v, -0.5, 1.5);
  }

  const anchor = getTargetBaseAnchor(targetClip);
  return {
    x: r4((u - anchor.u) * 2),
    y: r4((v - anchor.v) * 2),
    canvasU: r4(u),
    canvasV: r4(v),
  };
}

/**
 * Computes exact timeline overlap and source-media decode window between `sourceClip` and `targetClip`,
 * accounting for `sourceInSec` and playback `speed != 1.0`.
 */
export function computeTrackOverlap(
  sourceClip: TimelineClip,
  targetClip: TimelineClip,
  overrideStartSec?: number,
  overrideDurationSec?: number
): TrackOverlapWindow | null {
  const srcEnd = sourceClip.startSec + sourceClip.durationSec;
  const tgtEnd = targetClip.startSec + targetClip.durationSec;

  const naturalStart = Math.max(sourceClip.startSec, targetClip.startSec);
  const naturalEnd = Math.min(srcEnd, tgtEnd);

  const overlapStartSec =
    overrideStartSec !== undefined
      ? clamp(overrideStartSec, sourceClip.startSec, Math.max(sourceClip.startSec, srcEnd - 0.05))
      : naturalStart;

  const requestedEnd =
    overrideDurationSec !== undefined
      ? overlapStartSec + Math.max(0.05, overrideDurationSec)
      : naturalEnd;

  const overlapEndSec = Math.min(srcEnd, requestedEnd);
  const overlapDurationSec = overlapEndSec - overlapStartSec;
  if (overlapDurationSec <= 0.04) {
    return null;
  }

  const speed = clamp(sourceClip.speed || 1, 0.25, 4.0);
  const sourceMediaStartSec = Math.max(
    0,
    (sourceClip.sourceInSec || 0) + (overlapStartSec - sourceClip.startSec) * speed
  );
  const sourceMediaDurationSec = overlapDurationSec * speed;
  const targetLocalStartSec = Math.max(0, overlapStartSec - targetClip.startSec);

  return {
    overlapStartSec: r4(overlapStartSec),
    overlapEndSec: r4(overlapEndSec),
    overlapDurationSec: r4(overlapDurationSec),
    sourceMediaStartSec: r4(sourceMediaStartSec),
    sourceMediaDurationSec: r4(sourceMediaDurationSec),
    targetLocalStartSec: r4(targetLocalStartSec),
  };
}

/**
 * Converts normalized source-frame tracking samples into undoable Vektor `Keyframe[]` arrays
 * for `targetClip` (`keyframes.x`, `keyframes.y`, and optionally `keyframes.scale`), plus a
 * normalized canvas preview trail for Viewport rendering.
 */
export function buildTrackKeyframes(
  samples: MotionTrackSample[],
  opts: BuildTrackKeyframesOptions
): BuiltTrackResult {
  const {
    sourceClip,
    targetClip,
    srcWidth,
    srcHeight,
    canvasWidth,
    canvasHeight,
    overlapStartSec,
    offset = [0, 0],
    trackScale = false,
    clampToSafeZone = true,
    idPrefix = 'mt',
  } = opts;

  const speed = clamp(sourceClip.speed || 1, 0.25, 4.0);
  const baseScale = clamp(targetClip.transform.scale || 1, 0.05, 4.0);

  const keyframesX: Keyframe[] = [];
  const keyframesY: Keyframe[] = [];
  const keyframesScale: Keyframe[] = [];
  const previewPath: Array<{ t: number; u: number; v: number }> = [];

  const sorted = [...samples].sort((a, b) => a.t - b.t);
  let lastT = -1;

  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const timelineSec = overlapStartSec + s.t / speed;
    const rawTargetLocal = timelineSec - targetClip.startSec;
    const timeOffsetSec = r4(clamp(rawTargetLocal, 0, Math.max(0, targetClip.durationSec)));
    if (lastT >= 0 && Math.abs(timeOffsetSec - lastT) < 0.001) {
      continue;
    }
    lastT = timeOffsetSec;

    const srcLocalT = clamp(
      timelineSec - sourceClip.startSec,
      0,
      Math.max(0, sourceClip.durationSec)
    );
    const srcTransform = evaluateTransformAt(sourceClip, srcLocalT);

    const canvasPt = sourcePointToCanvas(s.x, s.y, {
      srcWidth,
      srcHeight,
      canvasWidth,
      canvasHeight,
      transform: srcTransform,
    });

    const mapped = canvasPointToTargetTransform(
      canvasPt.u,
      canvasPt.v,
      targetClip,
      canvasWidth,
      canvasHeight,
      offset,
      clampToSafeZone
    );

    keyframesX.push({
      id: `${idPrefix}_x_${i}`,
      timeOffsetSec,
      value: mapped.x,
      easing: 'linear',
    });
    keyframesY.push({
      id: `${idPrefix}_y_${i}`,
      timeOffsetSec,
      value: mapped.y,
      easing: 'linear',
    });
    previewPath.push({
      t: timeOffsetSec,
      u: mapped.canvasU,
      v: mapped.canvasV,
    });

    if (trackScale && s.scale !== undefined && Number.isFinite(s.scale)) {
      keyframesScale.push({
        id: `${idPrefix}_s_${i}`,
        timeOffsetSec,
        value: r4(clamp(baseScale * s.scale, 0.05, 4.0)),
        easing: 'linear',
      });
    }
  }

  return {
    keyframesX,
    keyframesY,
    ...(trackScale && keyframesScale.length > 0 ? { keyframesScale } : {}),
    previewPath,
  };
}
