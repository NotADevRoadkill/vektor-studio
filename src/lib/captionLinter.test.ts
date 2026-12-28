import { describe, expect, it } from 'vitest';
import { lintCaptionsAndGraphics } from './captionLinter';
import {
  defaultCaptionStyle,
  defaultColorGrade,
  defaultLowerThirdGraphic,
  defaultPillGraphic,
  defaultTransform,
  type TimelineClip,
} from '../types/project';

function makeClip(overrides: Partial<TimelineClip>): TimelineClip {
  return {
    id: 'c1',
    trackId: 'v1',
    mediaId: null,
    kind: 'video',
    name: 'Clip',
    startSec: 0,
    durationSec: 5,
    sourceInSec: 0,
    sourceDurationSec: 5,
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

describe('lintCaptionsAndGraphics', () => {
  it('flags short cues, overlapping cues, pill collisions, mid-word cuts, and safe-zone intrusions', () => {
    const pill = makeClip({
      id: 'pill1',
      trackId: 'v3',
      kind: 'graphic',
      name: 'Hook Pill',
      startSec: 0,
      durationSec: 3.0,
      graphic: defaultPillGraphic(), // yPosition: 0.3833
    });
    const cutA = makeClip({ id: 'v1a', startSec: 0, durationSec: 2.5 });
    const cutB = makeClip({ id: 'v1b', startSec: 2.5, durationSec: 5.0 });

    const style = { ...defaultCaptionStyle('hormozi-pop'), yPosition: 0.45 };
    const captions = [
      {
        id: 'cap1',
        startSec: 0.5,
        endSec: 1.1, // 0.6s < 0.85s -> SHORT_CUE + collides with pill (|0.45 - 0.3833| = 0.067 < 0.15)
        text: 'WOI DANU!',
      },
      {
        id: 'cap2',
        startSec: 1.0, // overlaps cap1 by 100ms -> CAPTION_OVERLAP
        endSec: 3.2,
        text: 'NONTON DOANG',
        words: [
          { word: 'NONTON', startSec: 2.2, endSec: 2.8 }, // cut at 2.5 slices mid-word -> MID_WORD_CUT
          { word: 'DOANG', startSec: 2.8, endSec: 3.2 },
        ],
      },
    ];

    const warnings = lintCaptionsAndGraphics(captions, style, [pill, cutA, cutB], 1080, 1920);
    const codes = new Set(warnings.map((w) => w.code));
    expect(codes.has('SHORT_CUE')).toBe(true);
    expect(codes.has('CAPTION_OVERLAP')).toBe(true);
    expect(codes.has('PILL_CAPTION_OVERLAP')).toBe(true);
    expect(codes.has('MID_WORD_CUT')).toBe(true);
  });

  it('passes clean well-spaced captions inside 9:16 safe zone', () => {
    const style = { ...defaultCaptionStyle('hormozi-pop'), yPosition: 0.50 };
    const captions = [
      { id: 'c1', startSec: 0.0, endSec: 1.5, text: 'POCONG RACING!!' },
      { id: 'c2', startSec: 1.6, endSec: 3.0, text: 'KABUR WOI!!' },
    ];
    const warnings = lintCaptionsAndGraphics(captions, style, [], 1080, 1920);
    expect(warnings).toHaveLength(0);
  });

  it('flags 16:9 YouTube bottom 90px scrubber intrusions and passes compliant lower-third pills', () => {
    const unsafeLt = makeClip({
      id: 'lt_low',
      trackId: 'v3',
      kind: 'graphic',
      name: 'Low Third',
      startSec: 0,
      durationSec: 4,
      graphic: {
        template: 'lower-third-pill',
        lowerThird: {
          ...defaultLowerThirdGraphic().lowerThird!,
          bottomMarginPx: 50, // < 90px YouTube scrubber clearance!
        },
      },
    });
    const safeLt = makeClip({
      id: 'lt_safe',
      trackId: 'v3',
      kind: 'graphic',
      name: 'Safe Third',
      startSec: 5,
      durationSec: 4,
      graphic: defaultLowerThirdGraphic(), // 112px >= 90px!
    });

    const lowWarnings = lintCaptionsAndGraphics([], defaultCaptionStyle('clean-auto'), [unsafeLt], 1920, 1080);
    expect(lowWarnings.some((w) => w.code === 'SAFE_ZONE_INTRUSION')).toBe(true);

    const safeWarnings = lintCaptionsAndGraphics([], defaultCaptionStyle('clean-auto'), [safeLt], 1920, 1080);
    expect(safeWarnings).toHaveLength(0);
  });
});
