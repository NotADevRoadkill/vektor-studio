import { describe, expect, it } from 'vitest';
import { defaultColorGrade, defaultTransform, type TimelineClip } from '../types/project';
import {
  evaluateAudioReactiveBindings,
  evaluateCubicBezier,
  evaluateSpeedRampSourceTime,
  evaluateSpeedRampSpeed,
  samplePeakEnergy,
} from './speedRamp';

function makeClip(overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id: 'c1',
    trackId: 'v1',
    mediaId: 'm1',
    kind: 'video',
    name: 'Test',
    startSec: 0,
    durationSec: 4,
    sourceInSec: 1,
    sourceDurationSec: 10,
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
    ...overrides,
  };
}

describe('speedRamp & cubic Bezier helpers', () => {
  it('evaluates linear and ease cubic Bezier curves accurately', () => {
    expect(evaluateCubicBezier(0, 0.25, 0.1, 0.25, 1)).toBe(0);
    expect(evaluateCubicBezier(1, 0.25, 0.1, 0.25, 1)).toBe(1);
    // Linear diagonal (0,0)-(1,1)
    expect(evaluateCubicBezier(0.37, 0.33, 0.33, 0.66, 0.66)).toBeCloseTo(0.37, 3);
    // Fast-out ease-out curve should exceed 0.5 at x=0.5
    expect(evaluateCubicBezier(0.5, 0.16, 1, 0.3, 1)).toBeGreaterThan(0.8);
  });

  it('integrates piecewise speed ramp into monotonic source timestamps', () => {
    const clip = makeClip({
      sourceInSec: 2,
      speedRamp: [
        { id: 'p1', timeOffsetSec: 0, speed: 1, easing: 'linear' },
        { id: 'p2', timeOffsetSec: 2, speed: 3, easing: 'linear' },
      ],
    });
    // Linear ramp from 1x to 3x over 2s has exact integral = (1 + 3) / 2 * 2 = 4.0s
    expect(evaluateSpeedRampSpeed(clip, 1)).toBeCloseTo(2, 3);
    expect(evaluateSpeedRampSourceTime(clip, 2)).toBeCloseTo(2 + 4, 2);
  });

  it('computes audio-reactive deltas from peak energy above threshold', () => {
    const peaks = new Uint8Array(200).fill(0);
    for (let i = 90; i <= 110; i++) peaks[i] = 255;
    const energy = samplePeakEnergy(peaks, 100, 1.0, 0.4);
    expect(energy).toBeGreaterThan(0.9);

    const deltas = evaluateAudioReactiveBindings(
      [
        {
          id: 'ar1',
          enabled: true,
          sourceTrackId: 'master',
          target: 'scale',
          sensitivity: 1.0,
          smoothing: 0.3,
          threshold: 0.2,
        },
      ],
      () => energy
    );
    expect(deltas.scale).toBeGreaterThan(0.2);
  });
});
