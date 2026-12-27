import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Loader2,
  ScanSearch,
  Trash2,
} from 'lucide-react';
import { useEditorStore } from '../state/editorStore';
import {
  checkTrackingAvailable,
  subscribeTrackingProgress,
  trackClipMotion,
  type TrackingCapabilities,
} from '../lib/tauriBridge';
import {
  buildTrackKeyframes,
  canvasBoxToSourceInitBox,
  computeTrackOverlap,
  evaluateTransformAt,
} from '../lib/motionTrackCoords';
import type { TimelineClip } from '../types/project';

type TrackMode = 'hand' | 'face' | 'box';
type SmoothingLevel = 'low' | 'medium' | 'high';
type HandLandmark = 'index_tip' | 'palm' | 'wrist' | 'thumb_tip';
type FaceLandmark = 'forehead' | 'nose' | 'center';

interface MotionTrackSectionProps {
  clip: TimelineClip;
}

export const MotionTrackSection: React.FC<MotionTrackSectionProps> = ({ clip }) => {
  const clips = useEditorStore((s) => s.clips);
  const tracks = useEditorStore((s) => s.tracks);
  const media = useEditorStore((s) => s.media);
  const projectWidth = useEditorStore((s) => s.projectWidth);
  const projectHeight = useEditorStore((s) => s.projectHeight);

  const trackPickerActive = useEditorStore((s) => s.trackPickerActive);
  const trackInitBox = useEditorStore((s) => s.trackInitBox);
  const trackingBusy = useEditorStore((s) => s.trackingBusy);
  const setTrackPickerActive = useEditorStore((s) => s.setTrackPickerActive);
  const setTrackInitBox = useEditorStore((s) => s.setTrackInitBox);
  const setTrackPreviewPath = useEditorStore((s) => s.setTrackPreviewPath);
  const setTrackingBusy = useEditorStore((s) => s.setTrackingBusy);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const applyMotionTrackKeyframes = useEditorStore((s) => s.applyMotionTrackKeyframes);
  const clearMotionTrackKeyframes = useEditorStore((s) => s.clearMotionTrackKeyframes);
  const showToast = useEditorStore((s) => s.showToast);

  const [expanded, setExpanded] = useState(true);
  const [caps, setCaps] = useState<TrackingCapabilities | null>(null);
  const [mode, setMode] = useState<TrackMode>('hand');
  const [handLandmark, setHandLandmark] = useState<HandLandmark>('index_tip');
  const [handSide, setHandSide] = useState<'auto' | 'left' | 'right'>('auto');
  const [faceLandmark, setFaceLandmark] = useState<FaceLandmark>('forehead');
  const [trackScale, setTrackScale] = useState(false);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(-0.15);
  const [offsetTouched, setOffsetTouched] = useState(false);
  const [smoothing, setSmoothing] = useState<SmoothingLevel>('medium');
  const [clampToSafeZone, setClampToSafeZone] = useState(true);
  const [progressPct, setProgressPct] = useState(0);
  const [resultMsg, setResultMsg] = useState<{ text: string; tone: 'ok' | 'warn' | 'err' } | null>(
    null
  );

  // Check backend tracking availability once
  useEffect(() => {
    let alive = true;
    void checkTrackingAvailable().then((res) => {
      if (alive) setCaps(res);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Candidate underlying video clips sorted by lowest track order (V1 first)
  const sourceCandidates = useMemo(() => {
    const trackOrder = new Map(tracks.map((t) => [t.id, t.order]));
    const clipEnd = clip.startSec + clip.durationSec;
    return clips
      .filter((c) => c.kind === 'video' && c.id !== clip.id && Boolean(c.mediaId))
      .map((c) => {
        const ovStart = Math.max(c.startSec, clip.startSec);
        const ovEnd = Math.min(c.startSec + c.durationSec, clipEnd);
        const overlap = Math.max(0, ovEnd - ovStart);
        return { clip: c, overlap, order: trackOrder.get(c.trackId) ?? 0 };
      })
      .sort((a, b) => {
        if ((b.overlap > 0.04 ? 1 : 0) !== (a.overlap > 0.04 ? 1 : 0)) {
          return (b.overlap > 0.04 ? 1 : 0) - (a.overlap > 0.04 ? 1 : 0);
        }
        if (a.order !== b.order) return a.order - b.order;
        return b.overlap - a.overlap;
      });
  }, [clips, tracks, clip.id, clip.startSec, clip.durationSec]);

  const [sourceClipId, setSourceClipId] = useState<string>('');

  useEffect(() => {
    if (
      !sourceClipId ||
      !sourceCandidates.some((c) => c.clip.id === sourceClipId)
    ) {
      setSourceClipId(sourceCandidates[0]?.clip.id ?? '');
    }
  }, [sourceCandidates, sourceClipId]);

  const selectedSourceClip = useMemo(
    () => sourceCandidates.find((c) => c.clip.id === sourceClipId)?.clip ?? null,
    [sourceCandidates, sourceClipId]
  );

  const hasBakedTrack =
    (clip.keyframes.x?.length ?? 0) >= 2 || (clip.keyframes.y?.length ?? 0) >= 2;
  const kfCount = Math.max(clip.keyframes.x?.length ?? 0, clip.keyframes.y?.length ?? 0);

  const handleModeChange = (next: TrackMode) => {
    setMode(next);
    if (next !== 'box' && trackPickerActive) {
      setTrackPickerActive(false);
    }
    if (!offsetTouched) {
      setOffsetX(0);
      setOffsetY(next === 'hand' ? -0.15 : 0);
    }
  };

  const handleToggleBoxPicker = () => {
    if (!trackPickerActive && selectedSourceClip) {
      const ov = computeTrackOverlap(selectedSourceClip, clip);
      if (ov) {
        setPlaying(false, 0);
        setCurrentTime(ov.overlapStartSec);
      }
    }
    setTrackPickerActive(!trackPickerActive);
  };

  const handleRunTrack = async () => {
    if (trackingBusy) return;
    if (!selectedSourceClip) {
      setResultMsg({ text: 'Add an underlying video clip first.', tone: 'warn' });
      return;
    }
    const srcAsset = media.find((m) => m.id === selectedSourceClip.mediaId);
    if (!srcAsset) {
      setResultMsg({ text: 'Source media asset not found.', tone: 'err' });
      return;
    }

    const overlap = computeTrackOverlap(selectedSourceClip, clip);
    if (!overlap) {
      setResultMsg({ text: 'Selected clip does not overlap source video.', tone: 'warn' });
      return;
    }

    let initBoxArr: [number, number, number, number] | undefined;
    if (mode === 'box') {
      if (!trackInitBox) {
        setResultMsg({ text: 'Pick a region on the viewport first.', tone: 'warn' });
        handleToggleBoxPicker();
        return;
      }
      const srcLocalAtStart = Math.max(0, overlap.overlapStartSec - selectedSourceClip.startSec);
      const srcTr = evaluateTransformAt(selectedSourceClip, srcLocalAtStart);
      const mappedBox = canvasBoxToSourceInitBox(trackInitBox, {
        srcWidth: srcAsset.width || projectWidth,
        srcHeight: srcAsset.height || projectHeight,
        canvasWidth: projectWidth,
        canvasHeight: projectHeight,
        transform: srcTr,
      });
      initBoxArr = [mappedBox.x, mappedBox.y, mappedBox.w, mappedBox.h];
    }

    // Auto-focus ROI crop when source clip is cropped (e.g., split-screen facecam)
    const tr = selectedSourceClip.transform;
    const cl = Math.max(0, Math.min(0.94, tr.cropLeft ?? 0));
    const cr = Math.max(0, Math.min(Math.max(0, 0.95 - cl), tr.cropRight ?? 0));
    const ct = Math.max(0, Math.min(0.94, tr.cropTop ?? 0));
    const cb = Math.max(0, Math.min(Math.max(0, 0.95 - ct), tr.cropBottom ?? 0));
    const roiCrop: [number, number, number, number] | undefined =
      cl + cr > 0.05 || ct + cb > 0.05
        ? [cl, ct, Math.max(0.05, 1 - cl - cr), Math.max(0.05, 1 - ct - cb)]
        : undefined;

    setTrackingBusy(true, 'Tracking...');
    setProgressPct(0);
    setResultMsg(null);
    setTrackPickerActive(false);

    let unlisten: (() => void) | null = null;
    try {
      unlisten = await subscribeTrackingProgress((ev) => {
        setProgressPct(Math.round(ev.progress * 100));
      });

      const res = await trackClipMotion({
        mediaPath: srcAsset.path,
        startSec: overlap.sourceMediaStartSec,
        durationSec: overlap.sourceMediaDurationSec,
        mode,
        landmark: mode === 'hand' ? handLandmark : mode === 'face' ? faceLandmark : 'center',
        handSide: mode === 'hand' ? handSide : undefined,
        initBox: initBoxArr,
        roiCrop,
        sampleFps: 15,
        maxHeight: 480,
        smoothing,
        rdpEpsilon: 0.004,
        trackScale,
      });

      if (!res.samples || res.samples.length === 0) {
        const warnText = res.warnings?.[0] || `No ${mode} target detected.`;
        setResultMsg({ text: warnText, tone: 'warn' });
        showToast(warnText);
        return;
      }

      const built = buildTrackKeyframes(res.samples, {
        sourceClip: selectedSourceClip,
        targetClip: clip,
        srcWidth: srcAsset.width || projectWidth,
        srcHeight: srcAsset.height || projectHeight,
        canvasWidth: projectWidth,
        canvasHeight: projectHeight,
        overlapStartSec: overlap.overlapStartSec,
        offset: [offsetX, offsetY],
        trackScale,
        clampToSafeZone,
      });

      applyMotionTrackKeyframes(
        clip.id,
        built.keyframesX,
        built.keyframesY,
        trackScale ? built.keyframesScale : undefined
      );
      setTrackPreviewPath(built.previewPath);
      setTrackInitBox(null);

      const secStr = (res.elapsedMs / 1000).toFixed(1);
      const hasLost = (res.lostTrackSpans?.length ?? 0) > 0;
      const summary = `Baked ${built.keyframesX.length} KF · ${Math.round(res.coveragePct)}% · ${secStr}s`;
      setResultMsg({
        text: hasLost ? `${summary} (partial track)` : summary,
        tone: hasLost ? 'warn' : 'ok',
      });
      showToast(summary);
    } catch (err) {
      const msg = String(err);
      setResultMsg({ text: msg.slice(0, 96), tone: 'err' });
      showToast(`Track error: ${msg}`);
    } finally {
      if (unlisten) unlisten();
      setTrackingBusy(false, null);
      setProgressPct(0);
    }
  };

  const handleClearTrack = () => {
    clearMotionTrackKeyframes(clip.id);
    setTrackInitBox(null);
    setResultMsg(null);
    showToast('Cleared motion track keyframes');
  };

  return (
    <div className="inspector-section">
      <button
        type="button"
        className="section-title motion-track-header"
        onClick={() => setExpanded((v) => !v)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <ScanSearch size={11} />
          <span>Motion Track</span>
        </span>
        {hasBakedTrack && <span className="pill proxy mono">{kfCount} KF</span>}
      </button>

      {expanded && (
        <div className="motion-track-body">
          {caps && !caps.available ? (
            <div className="motion-track-hint">
              {caps.setupHint || 'Run scripts/setup-tracking-tools.ps1'}
            </div>
          ) : (
            <>
              <div className="param-row">
                <span className="param-label">Source</span>
                <select
                  className="studio-select"
                  style={{ padding: '3px 6px' }}
                  value={sourceClipId}
                  disabled={sourceCandidates.length === 0 || trackingBusy}
                  onChange={(e) => setSourceClipId(e.target.value)}
                >
                  {sourceCandidates.length === 0 ? (
                    <option value="">No video clip</option>
                  ) : (
                    sourceCandidates.map(({ clip: sc, overlap }) => (
                      <option key={sc.id} value={sc.id}>
                        {sc.name}
                        {overlap > 0.04 ? ` (${overlap.toFixed(1)}s)` : ' (no overlap)'}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="param-row">
                <span className="param-label">Mode</span>
                <div className="segmented" style={{ flex: 1 }} role="group" aria-label="Tracking mode">
                  {(['hand', 'face', 'box'] as TrackMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      disabled={trackingBusy}
                      className={mode === m ? 'active' : ''}
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => handleModeChange(m)}
                    >
                      {m === 'hand' ? 'Hand' : m === 'face' ? 'Face' : 'Box'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Fixed-height mode-specific controls slot (zero layout shift) */}
              <div className="motion-track-mode-slot">
                {mode === 'hand' && (
                  <>
                    <div className="param-row">
                      <span className="param-label">Landmark</span>
                      <select
                        className="studio-select"
                        style={{ padding: '3px 6px' }}
                        disabled={trackingBusy}
                        value={handLandmark}
                        onChange={(e) => setHandLandmark(e.target.value as HandLandmark)}
                      >
                        <option value="index_tip">Index Tip</option>
                        <option value="palm">Palm</option>
                        <option value="wrist">Wrist</option>
                        <option value="thumb_tip">Thumb Tip</option>
                      </select>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Hand</span>
                      <div className="segmented" style={{ flex: 1 }}>
                        {(['auto', 'left', 'right'] as const).map((side) => (
                          <button
                            key={side}
                            type="button"
                            disabled={trackingBusy}
                            className={handSide === side ? 'active' : ''}
                            style={{ flex: 1, minWidth: 0 }}
                            onClick={() => setHandSide(side)}
                          >
                            {side === 'auto' ? 'Auto' : side === 'left' ? 'Left' : 'Right'}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                {mode === 'face' && (
                  <>
                    <div className="param-row">
                      <span className="param-label">Anchor</span>
                      <select
                        className="studio-select"
                        style={{ padding: '3px 6px' }}
                        disabled={trackingBusy}
                        value={faceLandmark}
                        onChange={(e) => setFaceLandmark(e.target.value as FaceLandmark)}
                      >
                        <option value="forehead">Forehead</option>
                        <option value="nose">Nose</option>
                        <option value="center">Center</option>
                      </select>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Scale</span>
                      <label className="motion-track-check">
                        <input
                          type="checkbox"
                          disabled={trackingBusy}
                          checked={trackScale}
                          onChange={(e) => setTrackScale(e.target.checked)}
                        />
                        <span>Track Scale</span>
                      </label>
                    </div>
                  </>
                )}

                {mode === 'box' && (
                  <>
                    <div className="param-row">
                      <button
                        type="button"
                        disabled={trackingBusy || !selectedSourceClip}
                        className={`btn-secondary ${trackPickerActive ? 'active-cyan' : ''}`}
                        style={{ flex: 1, height: 24, fontSize: 11 }}
                        onClick={handleToggleBoxPicker}
                      >
                        <Crosshair size={12} />
                        {trackPickerActive ? 'Drawing on Viewport...' : 'Pick Region on Viewport'}
                      </button>
                      <span className="pill mono" style={{ flexShrink: 0 }}>
                        {trackInitBox
                          ? `${Math.round(trackInitBox.w * 100)}×${Math.round(trackInitBox.h * 100)}%`
                          : 'None'}
                      </span>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Scale</span>
                      <label className="motion-track-check">
                        <input
                          type="checkbox"
                          disabled={trackingBusy}
                          checked={trackScale}
                          onChange={(e) => setTrackScale(e.target.checked)}
                        />
                        <span>Track Scale</span>
                      </label>
                    </div>
                  </>
                )}
              </div>

              <div className="param-row">
                <span className="param-label">Offset X</span>
                <input
                  type="range"
                  className="studio-range"
                  disabled={trackingBusy}
                  min={-0.8}
                  max={0.8}
                  step={0.01}
                  value={offsetX}
                  onChange={(e) => {
                    setOffsetTouched(true);
                    setOffsetX(Number(e.target.value));
                  }}
                />
                <span className="param-val mono">{Math.round(offsetX * 100)}%</span>
              </div>

              <div className="param-row">
                <span className="param-label">Offset Y</span>
                <input
                  type="range"
                  className="studio-range"
                  disabled={trackingBusy}
                  min={-0.8}
                  max={0.8}
                  step={0.01}
                  value={offsetY}
                  onChange={(e) => {
                    setOffsetTouched(true);
                    setOffsetY(Number(e.target.value));
                  }}
                />
                <span className="param-val mono">{Math.round(offsetY * 100)}%</span>
              </div>

              <div className="param-row">
                <span className="param-label">Smooth</span>
                <div className="segmented" style={{ flex: 1 }} role="group" aria-label="Smoothing">
                  {(['low', 'medium', 'high'] as SmoothingLevel[]).map((sm) => (
                    <button
                      key={sm}
                      type="button"
                      disabled={trackingBusy}
                      className={smoothing === sm ? 'active' : ''}
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => setSmoothing(sm)}
                    >
                      {sm === 'low' ? 'Low' : sm === 'medium' ? 'Med' : 'High'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="param-row">
                <span className="param-label">Bounds</span>
                <label className="motion-track-check">
                  <input
                    type="checkbox"
                    disabled={trackingBusy}
                    checked={clampToSafeZone}
                    onChange={(e) => setClampToSafeZone(e.target.checked)}
                  />
                  <span>Safe-Zone Clamp</span>
                </label>
              </div>

              <div className="motion-track-actions">
                <button
                  type="button"
                  className="btn-primary"
                  style={{ flex: 1, height: 28 }}
                  disabled={trackingBusy || !selectedSourceClip}
                  onClick={handleRunTrack}
                >
                  {trackingBusy ? (
                    <>
                      <Loader2 size={12} className="spin" />
                      <span>{progressPct > 0 ? `Tracking ${progressPct}%` : 'Tracking...'}</span>
                    </>
                  ) : (
                    <span>Track & Bake Keyframes</span>
                  )}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ width: 64, height: 28, padding: 0 }}
                  disabled={trackingBusy || !hasBakedTrack}
                  onClick={handleClearTrack}
                  title="Clear X/Y motion track keyframes"
                >
                  <Trash2 size={11} />
                  <span>Clear</span>
                </button>
              </div>

              <div
                className={`motion-track-status mono ${resultMsg ? resultMsg.tone : 'empty'}`}
                aria-live="polite"
              >
                {resultMsg ? resultMsg.text : '\u00A0'}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
