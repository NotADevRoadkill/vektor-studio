import type { CaptionCue, CaptionStyleConfig, TimelineClip } from '../types/project';

export type CaptionLintCode =
  | 'SHORT_CUE'
  | 'CAPTION_OVERLAP'
  | 'PILL_CAPTION_OVERLAP'
  | 'MID_WORD_CUT'
  | 'SAFE_ZONE_INTRUSION';

export interface CaptionLintWarning {
  code: CaptionLintCode;
  severity: 'warn' | 'info';
  cueId?: string;
  clipId?: string;
  timeSec: number;
  message: string;
}

/**
 * Built-in non-blocking Caption Legibility, Vertical Collision & Safe-Zone Linter (Roadmap 2.5).
 * Runs in <1ms on any timeline so issues like <0.85s flash cues, V3 pill collisions,
 * mid-word freeze cuts, or TikTok bottom/right UI intrusions are caught immediately.
 */
export function lintCaptionsAndGraphics(
  captions: CaptionCue[],
  captionStyle: CaptionStyleConfig,
  clips: TimelineClip[],
  projectWidth: number,
  projectHeight: number
): CaptionLintWarning[] {
  const warnings: CaptionLintWarning[] = [];
  const sortedCaps = [...captions].sort((a, b) => a.startSec - b.startSec);
  const capY = captionStyle.yPosition ?? 0.78;
  const isPortrait = projectHeight > projectWidth;
  const isLandscape = projectWidth > projectHeight;
  // 16:9 YouTube desktop/mobile bottom scrubber danger zone: bottom 90px @ 1080p (y > 0.9167)
  const ytBottomLimit = 1 - 90 / 1080;

  if (isPortrait && sortedCaps.length > 0 && (capY > 0.80 || capY < 0.12)) {
    warnings.push({
      code: 'SAFE_ZONE_INTRUSION',
      severity: 'warn',
      timeSec: sortedCaps[0].startSec,
      message: `Caption Y (${Math.round(capY * 100)}%) intrudes into TikTok/Shorts UI zone (keep within 12%–80%).`,
    });
  } else if (isLandscape && sortedCaps.length > 0 && capY > ytBottomLimit) {
    warnings.push({
      code: 'SAFE_ZONE_INTRUSION',
      severity: 'warn',
      timeSec: sortedCaps[0].startSec,
      message: `Caption Y (${Math.round(capY * 100)}%) intrudes into 16:9 YouTube bottom scrubber bar (keep bottom clearance >= 90px / y <= 91.7%).`,
    });
  }

  // Collect visual cut timestamps on video tracks
  const cutTimes: number[] = [];
  for (const c of clips) {
    if (c.kind === 'video' || c.kind === 'image') {
      if (c.startSec > 0.05) cutTimes.push(c.startSec);
      cutTimes.push(c.startSec + c.durationSec);
    }
  }

  // Collect vertical overlay anchors (pill-badge, lower-third-pill, text, callout cards)
  const overlays: { clipId: string; startSec: number; endSec: number; y: number; label: string }[] = [];
  for (const c of clips) {
    if (c.kind === 'text' && c.text) {
      overlays.push({
        clipId: c.id,
        startSec: c.startSec,
        endSec: c.startSec + c.durationSec,
        y: c.text.y,
        label: c.name || 'Text',
      });
      if (isLandscape && c.text.y > ytBottomLimit) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          severity: 'warn',
          clipId: c.id,
          timeSec: c.startSec,
          message: `Text "${c.name || c.text.content.slice(0, 18)}" (Y=${Math.round(c.text.y * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'pill-badge' && c.graphic.pill) {
      overlays.push({
        clipId: c.id,
        startSec: c.startSec,
        endSec: c.startSec + c.durationSec,
        y: c.graphic.pill.yPosition,
        label: c.name || 'Pill Badge',
      });
      if (isLandscape && c.graphic.pill.yPosition > ytBottomLimit - 0.03) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          severity: 'warn',
          clipId: c.id,
          timeSec: c.startSec,
          message: `Pill "${c.name || 'Pill Badge'}" (Y=${Math.round(c.graphic.pill.yPosition * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'lower-third-pill' && c.graphic.lowerThird) {
      const lt = c.graphic.lowerThird;
      const bottomPx = lt.bottomMarginPx ?? 112;
      const centerY = Math.max(0.05, Math.min(0.95, 1 - (bottomPx + 42) / 1080));
      overlays.push({
        clipId: c.id,
        startSec: c.startSec,
        endSec: c.startSec + c.durationSec,
        y: centerY,
        label: c.name || lt.title || 'Lower-Third Pill',
      });
      if (isLandscape && bottomPx < 90) {
        warnings.push({
          code: 'SAFE_ZONE_INTRUSION',
          severity: 'warn',
          clipId: c.id,
          timeSec: c.startSec,
          message: `Lower-third "${lt.title}" bottomMarginPx (${Math.round(bottomPx)}px) is below YouTube's 90px scrubber safe clearance.`,
        });
      }
    } else if (c.kind === 'graphic' && c.graphic?.template === 'freeze-callout' && c.graphic.callout) {
      const co = c.graphic.callout;
      const pr = co.panelRect;
      const mapY = (ny: number) => (pr ? pr.y + ny * pr.h : ny);
      const mapX = (nx: number) => (pr ? pr.x + nx * pr.w : nx);
      if (co.card) {
        const cardCenterY = mapY(co.card.y + co.card.h * 0.5);
        overlays.push({
          clipId: c.id,
          startSec: c.startSec,
          endSec: c.startSec + c.durationSec,
          y: cardCenterY,
          label: c.name || 'Callout Card',
        });
        const cardBot = mapY(co.card.y + co.card.h);
        const cardRight = mapX(co.card.x + co.card.w);
        if (isPortrait) {
          if (cardBot > 0.80 || cardRight > 0.86) {
            warnings.push({
              code: 'SAFE_ZONE_INTRUSION',
              severity: 'warn',
              clipId: c.id,
              timeSec: c.startSec,
              message: `Callout card "${c.name}" intrudes into TikTok/Shorts safe zone (bot=${Math.round(cardBot * 100)}%, right=${Math.round(cardRight * 100)}%).`,
            });
          }
        } else if (isLandscape && cardBot > ytBottomLimit) {
          warnings.push({
            code: 'SAFE_ZONE_INTRUSION',
            severity: 'warn',
            clipId: c.id,
            timeSec: c.startSec,
            message: `Callout card "${c.name}" (bot=${Math.round(cardBot * 100)}%) intrudes into YouTube 90px bottom scrubber bar.`,
          });
        }
      }
      if (isPortrait && co.spotlight) {
        const ringBot = mapY(co.spotlight.cy + co.spotlight.ry);
        const ringRight = mapX(co.spotlight.cx + co.spotlight.rx);
        if (ringBot > 0.82 || ringRight > 0.88) {
          warnings.push({
            code: 'SAFE_ZONE_INTRUSION',
            severity: 'warn',
            clipId: c.id,
            timeSec: c.startSec,
            message: `Spotlight oval "${c.name}" extends near TikTok/Shorts UI overlay (bot=${Math.round(ringBot * 100)}%, right=${Math.round(ringRight * 100)}%).`,
          });
        }
      }
    }
  }

  for (let i = 0; i < sortedCaps.length; i++) {
    const cue = sortedCaps[i];
    const dur = cue.endSec - cue.startSec;

    if (dur < 0.85) {
      warnings.push({
        code: 'SHORT_CUE',
        severity: 'warn',
        cueId: cue.id,
        timeSec: cue.startSec,
        message: `Cue "${cue.text}" is too brief (${dur.toFixed(2)}s < 0.85s) — may flash too fast for cold viewers.`,
      });
    }

    if (i + 1 < sortedCaps.length) {
      const next = sortedCaps[i + 1];
      if (cue.endSec > next.startSec + 0.01) {
        warnings.push({
          code: 'CAPTION_OVERLAP',
          severity: 'warn',
          cueId: cue.id,
          timeSec: next.startSec,
          message: `Cue "${cue.text}" overlaps next cue "${next.text}" by ${((cue.endSec - next.startSec) * 1000).toFixed(0)}ms.`,
        });
      }
    }

    for (const ov of overlays) {
      const timeOverlap = cue.endSec > ov.startSec + 0.02 && cue.startSec < ov.endSec - 0.02;
      if (timeOverlap && Math.abs(capY - ov.y) < 0.15) {
        warnings.push({
          code: 'PILL_CAPTION_OVERLAP',
          severity: 'warn',
          cueId: cue.id,
          clipId: ov.clipId,
          timeSec: Math.max(cue.startSec, ov.startSec),
          message: `Caption "${cue.text}" (Y=${Math.round(capY * 100)}%) collides vertically with "${ov.label}" (Y=${Math.round(ov.y * 100)}%).`,
        });
      }
    }

    if (cue.words && cue.words.length > 0) {
      for (const w of cue.words) {
        for (const cut of cutTimes) {
          if (cut > w.startSec + 0.035 && cut < w.endSec - 0.035) {
            warnings.push({
              code: 'MID_WORD_CUT',
              severity: 'warn',
              cueId: cue.id,
              timeSec: cut,
              message: `Clip cut at ${cut.toFixed(2)}s slices mid-word inside "${w.word}" (${w.startSec.toFixed(2)}s–${w.endSec.toFixed(2)}s).`,
            });
            break;
          }
        }
      }
    }
  }

  return warnings;
}
