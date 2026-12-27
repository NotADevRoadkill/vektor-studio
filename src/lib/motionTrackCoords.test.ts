import { describe, expect, it } from 'vitest';
import {
  buildTrackKeyframes,
  canvasBoxToSourceInitBox,
  canvasPointToSource,
  computeTrackOverlap,
  sourcePointToCanvas,
} from './motionTrackCoords';
import {
  defaultColorGrade,
  defaultPillGraphic,
  defaultTextStyle,
  defaultTransform,
  type TimelineClip,
} from '../types/project';

function makeClip(overrides: Partial<TimelineClip>): TimelineClip {
  return {
    id: 'clip_1',
    trackId: 'v1',
    mediaId: 'm1',
    kind: 'video',
    name: 'Clip',
    startSec: 0,
    durationSec: 10,
    sourceInSec: 0,
    sourceDurationSec: 30,
    speed: 1,
    volume: 1,
    muted: false,
    fadeInSec: 0,
    fadeOutSec: 0,
    linkedToClipId: null,
    transform: defaultTransform(),
    color: defaultColorGrade(),
    keyframes: {},
    transitionIn: null,
    transitionOut: null,
    text: null,
    graphic: null,
    ...overrides,
  };
}

describe('motionTrackCoords coordinate mapping', () => {
  it('maps 16:9 essay frame points accurately with hand offset and safe-zone clamping', () => {
    const src = makeClip({ id: 'v1_src', startSec: 0, durationSec: 10 });
    const badge = makeClip({
      id: 'v2_badge',
      trackId: 'v2',
      kind: 'image',
      startSec: 2,
      durationSec: 4,
      transform: { ...defaultTransform(), scale: 0.35 },
    });

    const res = buildTrackKeyframes(
      [
        { t: 0, x: 0.5, y: 0.5, scale: 1.0 },
        { t: 2, x: 0.75, y: 0.25, scale: 1.2 },
        { t: 4, x: 0.99, y: 0.01, scale: 0.8 },
      ],
      {
        sourceClip: src,
        targetClip: badge,
        srcWidth: 1920,
        srcHeight: 1080,
        canvasWidth: 1920,
        canvasHeight: 1080,
        overlapStartSec: 2,
        offset: [0, -0.15],
        trackScale: true,
        clampToSafeZone: true,
      }
    );

    expect(res.keyframesX).toHaveLength(3);
    expect(res.keyframesY).toHaveLength(3);
    expect(res.keyframesScale).toHaveLength(3);

    // Center (0.5, 0.5) + offset [0, -0.15] => transform (0, -0.15)
    expect(res.keyframesX[0].timeOffsetSec).toBeCloseTo(0);
    expect(res.keyframesX[0].value).toBeCloseTo(0);
    expect(res.keyframesY[0].value).toBeCloseTo(-0.15);

    // (0.75, 0.25) => transform (0.5, -0.5) + [0, -0.15] => (0.5, -0.65)
    expect(res.keyframesX[1].value).toBeCloseTo(0.5);
    expect(res.keyframesY[1].value).toBeCloseTo(-0.65);
    expect(res.keyframesScale![1].value).toBeCloseTo(0.35 * 1.2);

    // Near-corner (0.99, 0.01) clamped into 16:9 safe zone [0.06..0.94] => [-0.88..0.88]
    expect(res.keyframesX[2].value).toBeCloseTo(0.88);
    expect(res.keyframesY[2].value).toBeCloseTo(-0.88);
  });

  it('handles 16:9 source letterboxed inside 9:16 portrait canvas and round-trips box picker', () => {
    const geom = {
      srcWidth: 1920,
      srcHeight: 1080,
      canvasWidth: 1080,
      canvasHeight: 1920,
      transform: defaultTransform(),
    };

    // 1920x1080 fit into 1080x1920 => scaledW = 1080, scaledH = 607.5 (vertical span 0.3418..0.6582)
    const topLeft = sourcePointToCanvas(0, 0, geom);
    expect(topLeft.u).toBeCloseTo(0, 4);
    expect(topLeft.v).toBeCloseTo(0.5 - 607.5 / 1920 / 2, 4);

    // Round-trip inverse for Viewport box picker
    const back = canvasPointToSource(topLeft.u, topLeft.v, geom);
    expect(back.u).toBeCloseTo(0, 4);
    expect(back.v).toBeCloseTo(0, 4);

    const midBox = canvasBoxToSourceInitBox({ x: 0.25, y: 0.42, w: 0.5, h: 0.16 }, geom);
    expect(midBox.x).toBeCloseTo(0.25, 3);
    expect(midBox.w).toBeCloseTo(0.5, 3);
    expect(midBox.y).toBeGreaterThan(0.2);
    expect(midBox.h).toBeGreaterThan(0.45);
  });

  it('maps cropped 9:16 split-screen viewportMask panel accurately', () => {
    // 1440p source bottom-right facecam cropped into top 38.33% panel of 1080x1920
    const srcW = 2560;
    const srcH = 1440;
    const outW = 1080;
    const outH = 1920;
    const splitRatio = 736 / 1920; // 0.38333
    const fRect = { x: 0.72, y: 0.66, w: 0.28, h: 0.34 };
    const cw = srcW * fRect.w;
    const ch = srcH * fRect.h;
    const baseFit = Math.min(outW / cw, outH / ch);
    const coverScale = Math.max(outW / (cw * baseFit), (outH * splitRatio) / (ch * baseFit));

    const tr = {
      ...defaultTransform(),
      x: 0,
      y: (splitRatio * 0.5 - 0.5) * 2,
      scale: coverScale,
      cropLeft: fRect.x,
      cropRight: 1 - fRect.x - fRect.w,
      cropTop: fRect.y,
      cropBottom: 1 - fRect.y - fRect.h,
      viewportMask: { x: 0, y: 0, w: 1, h: splitRatio },
    };

    // Center of facecam rect in raw 1440p frame should land at center of top split panel!
    const faceCenterU = fRect.x + fRect.w * 0.5;
    const faceCenterV = fRect.y + fRect.h * 0.5;
    const mapped = sourcePointToCanvas(faceCenterU, faceCenterV, {
      srcWidth: srcW,
      srcHeight: srcH,
      canvasWidth: outW,
      canvasHeight: outH,
      transform: tr,
    });

    expect(mapped.u).toBeCloseTo(0.5, 3);
    expect(mapped.v).toBeCloseTo(splitRatio * 0.5, 3);
    expect(mapped.inViewportMask).toBe(true);

    // Point outside top panel reports inViewportMask = false
    const outside = sourcePointToCanvas(0.1, 0.1, {
      srcWidth: srcW,
      srcHeight: srcH,
      canvasWidth: outW,
      canvasHeight: outH,
      transform: tr,
    });
    expect(outside.inViewportMask).toBe(false);
  });

  it('computes overlap window and timestamps accurately when clip speed != 1.0', () => {
    const src = makeClip({
      id: 'fast_v1',
      startSec: 1.0,
      durationSec: 6.0,
      sourceInSec: 10.0,
      speed: 2.0,
    });
    const overlay = makeClip({
      id: 'badge',
      trackId: 'v2',
      kind: 'image',
      startSec: 2.5,
      durationSec: 3.0,
    });

    const win = computeTrackOverlap(src, overlay);
    expect(win).not.toBeNull();
    // Overlap is [2.5 .. 5.5] (3.0s timeline)
    // Source offset = 10.0 + (2.5 - 1.0) * 2.0 = 13.0s; source duration = 3.0 * 2.0 = 6.0s
    expect(win!.overlapStartSec).toBeCloseTo(2.5);
    expect(win!.overlapDurationSec).toBeCloseTo(3.0);
    expect(win!.sourceMediaStartSec).toBeCloseTo(13.0);
    expect(win!.sourceMediaDurationSec).toBeCloseTo(6.0);

    // Sample at t=3.0s in source segment => 3.0 / 2.0 = 1.5s on timeline => timeOffsetSec = 1.5s on overlay
    const built = buildTrackKeyframes(
      [
        { t: 0.0, x: 0.5, y: 0.5 },
        { t: 3.0, x: 0.6, y: 0.4 },
        { t: 6.0, x: 0.7, y: 0.3 },
      ],
      {
        sourceClip: src,
        targetClip: overlay,
        srcWidth: 1920,
        srcHeight: 1080,
        canvasWidth: 1920,
        canvasHeight: 1080,
        overlapStartSec: win!.overlapStartSec,
        clampToSafeZone: false,
      }
    );
    expect(built.keyframesX.map((k) => k.timeOffsetSec)).toEqual([0, 1.5, 3]);
  });

  it('accounts for text and pill-badge base anchors so overlays lock cleanly to targets', () => {
    const src = makeClip({ id: 'v1', startSec: 0, durationSec: 5 });
    const txt = makeClip({
      id: 'txt1',
      trackId: 't1',
      kind: 'text',
      startSec: 0,
      durationSec: 5,
      text: { ...defaultTextStyle('LOOK HERE'), x: 0.5, y: 0.82 },
    });
    const pill = makeClip({
      id: 'pill1',
      trackId: 'v2',
      kind: 'graphic',
      startSec: 0,
      durationSec: 5,
      graphic: defaultPillGraphic(), // xPosition=0.5, yPosition=0.3833
    });

    // Track point at (0.5, 0.5) on 16:9 canvas:
    // Text base is y=0.82, so to move to y=0.5 it needs transform.y = (0.5 - 0.82) * 2 = -0.64
    const resTxt = buildTrackKeyframes([{ t: 0, x: 0.5, y: 0.5 }], {
      sourceClip: src,
      targetClip: txt,
      srcWidth: 1920,
      srcHeight: 1080,
      canvasWidth: 1920,
      canvasHeight: 1080,
      overlapStartSec: 0,
      clampToSafeZone: false,
    });
    expect(resTxt.keyframesX[0].value).toBeCloseTo(0);
    expect(resTxt.keyframesY[0].value).toBeCloseTo(-0.64, 4);

    // Pill base is y=0.3833, so to move to y=0.5 it needs transform.y = (0.5 - 0.3833) * 2 = +0.2334
    const resPill = buildTrackKeyframes([{ t: 0, x: 0.5, y: 0.5 }], {
      sourceClip: src,
      targetClip: pill,
      srcWidth: 1920,
      srcHeight: 1080,
      canvasWidth: 1920,
      canvasHeight: 1080,
      overlapStartSec: 0,
      clampToSafeZone: false,
    });
    expect(resPill.keyframesX[0].value).toBeCloseTo(0);
    expect(resPill.keyframesY[0].value).toBeCloseTo((0.5 - 0.3833) * 2, 4);
  });
});
