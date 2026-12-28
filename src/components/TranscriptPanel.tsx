import React, { useMemo, useState } from 'react';
import { Scissors, Sparkles, Trash2 } from 'lucide-react';
import { useEditorStore } from '../state/editorStore';
import { detectAudioSilences } from '../lib/tauriBridge';
import { formatShortTime } from '../lib/formatters';

interface FlatWord {
  key: string;
  word: string;
  startSec: number;
  endSec: number;
}

export const TranscriptPanel: React.FC = () => {
  const captions = useEditorStore((s) => s.captions);
  const clips = useEditorStore((s) => s.clips);
  const media = useEditorStore((s) => s.media);
  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const rippleDeleteRange = useEditorStore((s) => s.rippleDeleteRange);
  const showToast = useEditorStore((s) => s.showToast);

  const [selectedStart, setSelectedStart] = useState<number | null>(null);
  const [selectedEnd, setSelectedEnd] = useState<number | null>(null);
  const [jumpCutting, setJumpCutting] = useState(false);

  const words = useMemo<FlatWord[]>(() => {
    const out: FlatWord[] = [];
    for (const cue of captions) {
      if (cue.words && cue.words.length > 0) {
        cue.words.forEach((w, idx) => {
          out.push({
            key: `${cue.id}_${idx}`,
            word: w.word,
            startSec: w.startSec,
            endSec: w.endSec,
          });
        });
      } else {
        const tokens = cue.text.trim().split(/\s+/).filter(Boolean);
        const span = Math.max(0.05, cue.endSec - cue.startSec);
        tokens.forEach((tok, idx) => {
          const s = cue.startSec + (idx / Math.max(1, tokens.length)) * span;
          const e = cue.startSec + ((idx + 1) / Math.max(1, tokens.length)) * span;
          out.push({ key: `${cue.id}_${idx}`, word: tok, startSec: s, endSec: e });
        });
      }
    }
    return out;
  }, [captions]);

  const handleWordClick = (idx: number, shiftKey: boolean) => {
    const w = words[idx];
    if (!w) return;
    setCurrentTime(w.startSec);
    if (shiftKey && selectedStart !== null) {
      setSelectedEnd(idx);
    } else {
      setSelectedStart(idx);
      setSelectedEnd(idx);
    }
  };

  const selRange = useMemo(() => {
    if (selectedStart === null) return null;
    const lo = Math.min(selectedStart, selectedEnd ?? selectedStart);
    const hi = Math.max(selectedStart, selectedEnd ?? selectedStart);
    if (!words[lo] || !words[hi]) return null;
    return {
      lo,
      hi,
      startSec: words[lo].startSec,
      endSec: words[hi].endSec,
      count: hi - lo + 1,
    };
  }, [selectedStart, selectedEnd, words]);

  const handleRippleCutSelection = () => {
    if (!selRange) return;
    rippleDeleteRange(selRange.startSec, selRange.endSec);
    setSelectedStart(null);
    setSelectedEnd(null);
    showToast(`Ripple-cut ${selRange.count} word(s) (${formatShortTime(selRange.endSec - selRange.startSec)})`);
  };

  const handleAutoJumpCutSilences = async () => {
    const primaryClip =
      clips.find((c) => c.trackId === 'v1' && c.mediaId) ??
      clips.find((c) => (c.kind === 'video' || c.kind === 'audio') && c.mediaId);
    const asset = primaryClip?.mediaId ? media.find((m) => m.id === primaryClip.mediaId) : null;
    if (!primaryClip || !asset) {
      showToast('Add a video or audio clip to V1 first');
      return;
    }
    setJumpCutting(true);
    try {
      const silences = await detectAudioSilences(asset.path, -32, 0.45);
      // Map source silences intersecting primaryClip into timeline spans (reverse order for safe ripple!)
      const padding = 0.08;
      const spd = Math.max(0.05, primaryClip.speed || 1);
      const cutSpans: Array<[number, number]> = [];
      for (const sp of silences) {
        const sLocal = (sp.startSec - primaryClip.sourceInSec) / spd;
        const eLocal = (sp.endSec - primaryClip.sourceInSec) / spd;
        const cs = Math.max(0, sLocal + padding);
        const ce = Math.min(primaryClip.durationSec, eLocal - padding);
        if (ce - cs >= 0.25) {
          cutSpans.push([primaryClip.startSec + cs, primaryClip.startSec + ce]);
        }
      }
      if (cutSpans.length === 0) {
        showToast('No long pauses found (>0.45s)');
        return;
      }
      cutSpans.sort((a, b) => b[0] - a[0]);
      let removedSec = 0;
      for (const [s, e] of cutSpans) {
        rippleDeleteRange(s, e);
        removedSec += e - s;
      }
      showToast(`Auto Jump-Cut removed ${cutSpans.length} pause(s) (${removedSec.toFixed(1)}s)`);
    } catch (e) {
      showToast(`Jump-Cut failed: ${String(e)}`);
    } finally {
      setJumpCutting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, height: '100%' }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button
          className="chip-btn active"
          style={{ flex: 1, justifyContent: 'center' }}
          disabled={jumpCutting}
          onClick={() => void handleAutoJumpCutSilences()}
        >
          <Sparkles size={12} /> {jumpCutting ? 'Scanning...' : 'Auto Jump-Cut Silences'}
        </button>
        <button
          className="chip-btn"
          disabled={!selRange}
          onClick={handleRippleCutSelection}
          title="Delete selected words and ripple-cut timeline"
          style={{ color: selRange ? '#FCA5A5' : undefined }}
        >
          <Scissors size={12} /> Cut {selRange ? `(${selRange.count})` : ''}
        </button>
      </div>

      {words.length === 0 ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            color: '#64748B',
            fontSize: 11,
            textAlign: 'center',
            padding: 16,
          }}
        >
          <Trash2 size={18} style={{ opacity: 0.45 }} />
          <span>Import SRT or run Auto-Caption to edit timeline by text.</span>
        </div>
      ) : (
        <div
          className="scroll-y"
          style={{
            flex: 1,
            display: 'flex',
            flexWrap: 'wrap',
            alignContent: 'flex-start',
            gap: 4,
            padding: 8,
            borderRadius: 12,
            background: '#0C1018',
          }}
        >
          {words.map((w, idx) => {
            const isPlaying = currentTimeSec >= w.startSec && currentTimeSec <= w.endSec;
            const isSelected = selRange !== null && idx >= selRange.lo && idx <= selRange.hi;
            return (
              <button
                key={w.key}
                onClick={(e) => handleWordClick(idx, e.shiftKey)}
                style={{
                  border: 'none',
                  borderRadius: 8,
                  padding: '3px 6px',
                  fontSize: 11.5,
                  cursor: 'pointer',
                  background: isSelected
                    ? 'rgba(239, 68, 68, 0.28)'
                    : isPlaying
                      ? 'rgba(250, 204, 21, 0.24)'
                      : 'rgba(148, 163, 184, 0.08)',
                  color: isSelected ? '#FECACA' : isPlaying ? '#FACC15' : '#E2E8F0',
                  outline: isSelected ? '1px solid rgba(248,113,113,0.55)' : 'none',
                }}
                title={`${formatShortTime(w.startSec)} – ${formatShortTime(w.endSec)} (Shift+Click to select range)`}
              >
                {w.word}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
