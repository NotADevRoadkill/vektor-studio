import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bookmark,
  Eye,
  EyeOff,
  Layers,
  Lock,
  Magnet,
  Plus,
  Redo2,
  Scissors,
  Trash2,
  Undo2,
  Unlock,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  evaluateKeyframedValue,
  getTimelineDuration,
  useEditorStore,
} from '../state/editorStore';
import { assetCache } from '../engine/AssetCache';
import { formatShortTime } from '../lib/formatters';
import { syncClipsByAudio } from '../lib/tauriBridge';
import {
  defaultColorGrade,
  defaultTransform,
  type TimelineClip,
  type Track,
} from '../types/project';
import { ContextMenu, type ContextMenuState } from './ContextMenu';

const RULER_H = 24;
const TRACK_H = 48;
const SNAP_PX = 9;

type DragAction =
  | { kind: 'scrub' }
  | { kind: 'marquee'; startX: number; startY: number; curX: number; curY: number }
  | { kind: 'move'; clipId: string; clipIds: string[]; startX: number; lastDeltaSec: number; origStart: number; origTrackId: string }
  | { kind: 'slip'; clipId: string; startX: number; lastDeltaSec: number; totalSlipSec: number }
  | { kind: 'gain'; clipId: string; startY: number; origVol: number }
  | { kind: 'trim-left'; clipId: string; startX: number; lastDeltaSec: number }
  | { kind: 'trim-right'; clipId: string; startX: number; lastDeltaSec: number };

export const TimelineCanvas: React.FC = () => {
  const macroWrapRef = useRef<HTMLDivElement | null>(null);
  const macroRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragAction | null>(null);
  const snapGuideSecRef = useRef<number | null>(null);
  const [renderTick, setRenderTick] = useState(0);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [scrollTopPx, setScrollTopPx] = useState(0);
  const [canvasHeight, setCanvasHeight] = useState(0);
  const vScrollDragRef = useRef<{ startY: number; startScrollTop: number } | null>(null);

  const tracks = useEditorStore((s) => s.tracks);
  const clips = useEditorStore((s) => s.clips);
  const media = useEditorStore((s) => s.media);
  const markers = useEditorStore((s) => s.markers);
  const captions = useEditorStore((s) => s.captions);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedClipIds = useEditorStore((s) => s.selectedClipIds);
  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const inPointSec = useEditorStore((s) => s.inPointSec);
  const outPointSec = useEditorStore((s) => s.outPointSec);
  const magneticEnabled = useEditorStore((s) => s.magneticEnabled);
  const snapEnabled = useEditorStore((s) => s.snapEnabled);
  const pixelsPerSecond = useEditorStore((s) => s.pixelsPerSecond);
  const scrollLeftPx = useEditorStore((s) => s.scrollLeftPx);
  const bootstrap = useEditorStore((s) => s.bootstrap);
  const canUndo = useEditorStore((s) => s.past.length > 0);
  const canRedo = useEditorStore((s) => s.future.length > 0);

  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const selectClip = useEditorStore((s) => s.selectClip);
  const selectClips = useEditorStore((s) => s.selectClips);
  const moveClip = useEditorStore((s) => s.moveClip);
  const moveClipsByDelta = useEditorStore((s) => s.moveClipsByDelta);
  const curveEditorOpen = useEditorStore((s) => s.curveEditorOpen);
  const setCurveEditorOpen = useEditorStore((s) => s.setCurveEditorOpen);
  const setKeyframeValueAt = useEditorStore((s) => s.setKeyframeValueAt);
  const groupSelectedIntoCompound = useEditorStore((s) => s.groupSelectedIntoCompound);
  const unpackCompoundClip = useEditorStore((s) => s.unpackCompoundClip);
  const showToast = useEditorStore((s) => s.showToast);
  const slipClip = useEditorStore((s) => s.slipClip);
  const detachAudioFromClip = useEditorStore((s) => s.detachAudioFromClip);
  const addAdjustmentLayer = useEditorStore((s) => s.addAdjustmentLayer);
  const trimClip = useEditorStore((s) => s.trimClip);
  const beginBatchEdit = useEditorStore((s) => s.beginBatchEdit);
  const endBatchEdit = useEditorStore((s) => s.endBatchEdit);
  const compactMagneticV1 = useEditorStore((s) => s.compactMagneticV1);
  const splitAtPlayhead = useEditorStore((s) => s.splitAtPlayhead);
  const deleteSelectedClip = useEditorStore((s) => s.deleteSelectedClip);
  const toggleMagnetic = useEditorStore((s) => s.toggleMagnetic);
  const toggleSnap = useEditorStore((s) => s.toggleSnap);
  const setZoom = useEditorStore((s) => s.setZoom);
  const setScrollLeft = useEditorStore((s) => s.setScrollLeft);
  const addMarkerAtPlayhead = useEditorStore((s) => s.addMarkerAtPlayhead);
  const addTrack = useEditorStore((s) => s.addTrack);
  const updateTrack = useEditorStore((s) => s.updateTrack);
  const appendMediaToTimeline = useEditorStore((s) => s.appendMediaToTimeline);
  const copySelectedClip = useEditorStore((s) => s.copySelectedClip);
  const pasteClipAtPlayhead = useEditorStore((s) => s.pasteClipAtPlayhead);
  const duplicateSelectedClip = useEditorStore((s) => s.duplicateSelectedClip);
  const updateClipProps = useEditorStore((s) => s.updateClipProps);
  const updateClipTransform = useEditorStore((s) => s.updateClipTransform);
  const updateClipColor = useEditorStore((s) => s.updateClipColor);
  const setClipTransition = useEditorStore((s) => s.setClipTransition);
  const addTextClip = useEditorStore((s) => s.addTextClip);
  const setInOut = useEditorStore((s) => s.setInOut);
  const hasCopiedClip = useEditorStore((s) => s.copiedClip !== null);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);

  const visibleLanesHeight = Math.max(0, canvasHeight - RULER_H);
  const totalTracksHeight = tracks.length * TRACK_H;
  const maxScrollTop = Math.max(0, totalTracksHeight - visibleLanesHeight);
  const effectiveScrollTop = Math.max(0, Math.min(scrollTopPx, maxScrollTop));

  useEffect(() => {
    setScrollTopPx((prev) => Math.max(0, Math.min(prev, maxScrollTop)));
  }, [maxScrollTop]);

  // Re-render canvas when peaks or sprites finish loading from cache
  useEffect(() => {
    return assetCache.subscribe(() => setRenderTick((n) => n + 1));
  }, []);

  // Keep canvas DPR crisp on container resize (observe wrapper divs only to prevent DPR feedback loop)
  useEffect(() => {
    const syncSize = () => {
      if (wrapRef.current) setCanvasHeight(wrapRef.current.clientHeight);
      setRenderTick((n) => n + 1);
    };
    syncSize();
    const obs = new ResizeObserver(syncSize);
    if (wrapRef.current) obs.observe(wrapRef.current);
    if (macroWrapRef.current) obs.observe(macroWrapRef.current);
    return () => obs.disconnect();
  }, []);

  // Draw Dual-Timeline Macro Overview Bar (Resolve Cut Page inspiration)
  useEffect(() => {
    const canvas = macroRef.current;
    const macroWrap = macroWrapRef.current;
    const mainWrap = wrapRef.current;
    if (!canvas || !macroWrap || !mainWrap) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = macroWrap.clientWidth;
    const h = macroWrap.clientHeight;
    if (w <= 0 || h <= 0) return;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#090B10';
    ctx.fillRect(0, 0, w, h);

    const totalDur = Math.max(15, getTimelineDuration(clips, captions) * 1.12);
    const scale = w / totalDur;

    // Draw overview clip blocks
    const trackIdxMap = new Map(tracks.map((tr, i) => [tr.id, i]));
    const laneH = Math.max(3, (h - 6) / Math.max(1, tracks.length));
    for (const clip of clips) {
      const lane = trackIdxMap.get(clip.trackId) ?? 0;
      const x = clip.startSec * scale;
      const cw = Math.max(2, clip.durationSec * scale);
      const y = 3 + lane * laneH;
      ctx.fillStyle =
        clip.kind === 'audio'
          ? 'rgba(52, 211, 153, 0.7)'
          : clip.kind === 'text'
            ? 'rgba(167, 139, 250, 0.8)'
            : clip.id === selectedClipId
              ? '#FF5436'
              : 'rgba(96, 165, 250, 0.75)';
      ctx.fillRect(x, y, cw, Math.max(2, laneH - 1.5));
    }

    // Markers
    for (const mk of markers) {
      const mx = mk.timeSec * scale;
      ctx.fillStyle = mk.color;
      ctx.fillRect(mx - 1, 0, 2, h);
    }

    // Current zoomed viewport bracket
    const viewStartSec = scrollLeftPx / pixelsPerSecond;
    const viewDurSec = mainWrap.clientWidth / pixelsPerSecond;
    const vx = viewStartSec * scale;
    const vw = Math.max(12, Math.min(w - vx, viewDurSec * scale));
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(vx, 1, vw, h - 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)';
    ctx.lineWidth = 1;
    ctx.strokeRect(vx + 0.5, 1.5, Math.max(1, vw - 1), h - 3);

    // Playhead needle
    const px = currentTimeSec * scale;
    ctx.fillStyle = '#FF5436';
    ctx.fillRect(px - 1, 0, 2, h);

    ctx.restore();
  }, [tracks, clips, markers, captions, selectedClipId, currentTimeSec, pixelsPerSecond, scrollLeftPx, renderTick]);

  // Draw Virtualized 60 FPS Multi-Track Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w <= 0 || h <= 0) return;

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#080A0E';
    ctx.fillRect(0, 0, w, h);

    // Track lanes + clips (clipped below the fixed ruler bar)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, w, Math.max(0, h - RULER_H));
    ctx.clip();

    tracks.forEach((tr, idx) => {
      const y = RULER_H + idx * TRACK_H - effectiveScrollTop;
      if (y + TRACK_H < RULER_H || y > h) return;
      ctx.fillStyle = idx % 2 === 0 ? '#0B0E14' : '#0E121A';
      ctx.fillRect(0, y, w, TRACK_H);
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.fillRect(0, y + TRACK_H - 1, w, 1);
    });

    // Clips (virtualized: skip offscreen clips)
    const trackIdxMap = new Map(tracks.map((tr, i) => [tr.id, i]));
    const mediaMap = new Map(media.map((m) => [m.id, m]));

    for (const clip of clips) {
      const laneIdx = trackIdxMap.get(clip.trackId);
      if (laneIdx === undefined) continue;
      const x = clip.startSec * pixelsPerSecond - scrollLeftPx;
      const cw = Math.max(6, clip.durationSec * pixelsPerSecond);
      if (x + cw < 0 || x > w) continue;

      const y = RULER_H + laneIdx * TRACK_H - effectiveScrollTop + 4;
      const ch = TRACK_H - 8;
      if (y + ch < RULER_H || y > h) continue;
      const isSelected = clip.id === selectedClipId || selectedClipIds.includes(clip.id);
      const asset = clip.mediaId ? mediaMap.get(clip.mediaId) : undefined;

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x, y, cw, ch, 5);
      ctx.clip();

      // Clip fill palette by kind
      const grad = ctx.createLinearGradient(0, y, 0, y + ch);
      if (clip.kind === 'audio') {
        grad.addColorStop(0, '#10352B');
        grad.addColorStop(1, '#0A221C');
      } else if (clip.kind === 'text') {
        grad.addColorStop(0, '#2B204A');
        grad.addColorStop(1, '#1B1432');
      } else if (clip.kind === 'graphic') {
        grad.addColorStop(0, '#443510');
        grad.addColorStop(1, '#261C06');
      } else if (clip.kind === 'adjustment') {
        grad.addColorStop(0, '#4A3110');
        grad.addColorStop(1, '#2D1D08');
      } else if (clip.kind === 'model3d') {
        grad.addColorStop(0, '#0F3B4C');
        grad.addColorStop(1, '#082330');
      } else if (clip.kind === 'compound') {
        grad.addColorStop(0, '#3C1E59');
        grad.addColorStop(1, '#221036');
      } else {
        grad.addColorStop(0, '#172947');
        grad.addColorStop(1, '#101C31');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, cw, ch);

      // Filmstrip Sprite for video clips
      if (clip.kind === 'video' && asset?.spriteFile && asset.spriteMeta && cw > 36) {
        const sprite = assetCache.getSprite(
          asset.spriteFile,
          bootstrap?.mediaServerPort,
          bootstrap?.mediaServerToken
        );
        if (sprite) {
          const meta = asset.spriteMeta;
          const tileW = Math.round((ch * meta.frameWidth) / meta.frameHeight);
          ctx.globalAlpha = 0.42;
          for (let dx = 0; dx < cw; dx += tileW) {
            const mediaTime = clip.sourceInSec + (dx / pixelsPerSecond) * clip.speed;
            const frameIdx = Math.min(
              meta.count - 1,
              Math.max(0, Math.floor(mediaTime / Math.max(0.05, meta.intervalSec)))
            );
            const col = frameIdx % meta.cols;
            const row = Math.floor(frameIdx / meta.cols);
            ctx.drawImage(
              sprite,
              col * meta.frameWidth,
              row * meta.frameHeight,
              meta.frameWidth,
              meta.frameHeight,
              x + dx,
              y,
              tileW,
              ch
            );
          }
          ctx.globalAlpha = 1;
        }
      }

      // Audio Waveform Peaks
      if ((clip.kind === 'audio' || (clip.kind === 'video' && asset?.hasAudio)) && asset?.peaksFile) {
        const peakData = assetCache.getPeaks(
          asset.peaksFile,
          bootstrap?.mediaServerPort,
          bootstrap?.mediaServerToken
        );
        if (peakData && peakData.peaks.length > 0) {
          const waveY = clip.kind === 'audio' ? y + ch * 0.5 : y + ch * 0.78;
          const waveAmp = clip.kind === 'audio' ? ch * 0.42 : ch * 0.2;
          ctx.fillStyle = clip.kind === 'audio' ? 'rgba(52, 211, 153, 0.78)' : 'rgba(52, 211, 153, 0.48)';
          const startPx = Math.max(0, Math.floor(-x));
          const endPx = Math.min(Math.ceil(cw), Math.ceil(w - x));
          for (let px = startPx; px < endPx; px += 2) {
            const mediaSec = clip.sourceInSec + (px / pixelsPerSecond) * clip.speed;
            const bin = Math.floor(mediaSec * peakData.binsPerSec);
            if (bin >= 0 && bin < peakData.peaks.length) {
              const norm = peakData.peaks[bin] / 255;
              const bh = Math.max(1, norm * waveAmp * 2);
              ctx.fillRect(x + px, waveY - bh / 2, 1.5, bh);
            }
          }
        }
      }

      // Transition wedges
      if (clip.transitionIn) {
        const tw = Math.min(cw * 0.45, clip.transitionIn.durationSec * pixelsPerSecond);
        ctx.fillStyle = 'rgba(34, 211, 238, 0.28)';
        ctx.beginPath();
        ctx.moveTo(x, y + ch);
        ctx.lineTo(x + tw, y);
        ctx.lineTo(x, y);
        ctx.closePath();
        ctx.fill();
      }
      if (clip.transitionOut) {
        const tw = Math.min(cw * 0.45, clip.transitionOut.durationSec * pixelsPerSecond);
        ctx.fillStyle = 'rgba(34, 211, 238, 0.28)';
        ctx.beginPath();
        ctx.moveTo(x + cw, y + ch);
        ctx.lineTo(x + cw - tw, y);
        ctx.lineTo(x + cw, y);
        ctx.closePath();
        ctx.fill();
      }

      // Keyframe diamonds on clip
      const allKfs = Object.values(clip.keyframes).flat();
      if (allKfs.length > 0) {
        ctx.fillStyle = '#F59E0B';
        for (const kf of allKfs) {
          if (!kf) continue;
          const kx = x + kf.timeOffsetSec * pixelsPerSecond;
          const ky = y + ch - 7;
          ctx.beginPath();
          ctx.moveTo(kx, ky - 4);
          ctx.lineTo(kx + 4, ky);
          ctx.lineTo(kx, ky + 4);
          ctx.lineTo(kx - 4, ky);
          ctx.closePath();
          ctx.fill();
        }
      }

      // Draggable Audio Volume Rubber-Band Line / Keyframed Automation Curve on Audio clips
      if (clip.kind === 'audio') {
        const volKfs = clip.keyframes.volume;
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.92)';
        ctx.lineWidth = 1.6;
        if (volKfs && volKfs.length >= 2) {
          ctx.beginPath();
          const steps = Math.max(8, Math.min(96, Math.round(cw / 6)));
          for (let sIdx = 0; sIdx <= steps; sIdx++) {
            const lt = (sIdx / steps) * clip.durationSec;
            const vNorm = Math.max(0, Math.min(1, evaluateKeyframedValue(clip, 'volume', lt) / 2));
            const px = x + lt * pixelsPerSecond;
            const py = y + ch - 4 - vNorm * (ch - 20);
            if (sIdx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();
          ctx.fillStyle = '#34D399';
          for (const kf of volKfs) {
            const vNorm = Math.max(0, Math.min(1, kf.value / 2));
            const px = x + kf.timeOffsetSec * pixelsPerSecond;
            const py = y + ch - 4 - vNorm * (ch - 20);
            ctx.beginPath();
            ctx.arc(px, py, 3.2, 0, Math.PI * 2);
            ctx.fill();
          }
        } else {
          const volNorm = Math.max(0, Math.min(1, clip.volume / 2));
          const lineY = y + ch - 4 - volNorm * (ch - 20);
          ctx.beginPath();
          ctx.moveTo(x + 2, lineY);
          ctx.lineTo(x + cw - 2, lineY);
          ctx.stroke();
        }
      }

      // Top label strip
      if (cw > 28) {
        ctx.fillStyle = 'rgba(8, 10, 14, 0.55)';
        ctx.fillRect(x, y, cw, 16);
        ctx.fillStyle = '#EEF2F8';
        ctx.font = '600 10.5px Inter, sans-serif';
        ctx.textBaseline = 'middle';
        const slipTxt =
          dragRef.current?.kind === 'slip' && dragRef.current.clipId === clip.id
            ? ` · SLIP ${clip.sourceInSec.toFixed(2)}s`
            : '';
        const tags: string[] = [];
        if (clip.kind === 'model3d') tags.push('3D');
        if (clip.kind === 'compound') tags.push('COMP');
        if ((clip.speedRamp?.length ?? 0) >= 2) tags.push('RAMP');
        else if (clip.speed !== 1) tags.push(`${clip.speed}x`);
        if (clip.subjectMattePath) tags.push('AI');
        if (asset?.proxyStatus === 'ready') tags.push('P');
        const badge = tags.length > 0 ? ` [${tags.join('·')}]` : '';
        ctx.fillText(`${clip.name}${badge}${slipTxt}`, x + 7, y + 8.5, cw - 14);
      }

      ctx.restore();

      // Clip Border & Selection Glow
      ctx.strokeStyle = isSelected
        ? '#FF5436'
        : clip.kind === 'audio'
          ? 'rgba(52, 211, 153, 0.42)'
          : clip.kind === 'model3d'
            ? 'rgba(34, 211, 238, 0.65)'
            : clip.kind === 'compound'
              ? 'rgba(192, 132, 252, 0.68)'
              : clip.kind === 'text'
                ? 'rgba(167, 139, 250, 0.45)'
                : clip.kind === 'adjustment'
                  ? 'rgba(245, 158, 11, 0.58)'
                  : 'rgba(96, 165, 250, 0.38)';
      ctx.lineWidth = isSelected ? 1.8 : 1;
      ctx.beginPath();
      ctx.roundRect(x + 0.5, y + 0.5, cw - 1, ch - 1, 5);
      ctx.stroke();

      // Trim handles on selected clip
      if (isSelected && cw > 18) {
        ctx.fillStyle = '#FF5436';
        ctx.fillRect(x + 1, y + 6, 3, ch - 12);
        ctx.fillRect(x + cw - 4, y + 6, 3, ch - 12);
      }
    }

    ctx.restore(); // End below-ruler clip region

    // Ruler bar (fixed at top)
    ctx.fillStyle = '#11151E';
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, RULER_H - 1, w, 1);

    // In/Out Range highlight on ruler
    if (inPointSec !== null || outPointSec !== null) {
      const s = inPointSec ?? 0;
      const e = outPointSec ?? getTimelineDuration(clips, captions);
      const rx1 = s * pixelsPerSecond - scrollLeftPx;
      const rx2 = e * pixelsPerSecond - scrollLeftPx;
      ctx.fillStyle = 'rgba(34, 211, 238, 0.2)';
      ctx.fillRect(rx1, 0, Math.max(2, rx2 - rx1), RULER_H);
    }

    // Adaptive ruler ticks
    const stepCandidates = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const majorStep =
      stepCandidates.find((s) => s * pixelsPerSecond >= 74) ?? 60;
    const minorStep = majorStep / 4;

    const visStartSec = Math.max(0, Math.floor(scrollLeftPx / pixelsPerSecond / minorStep) * minorStep);
    const visEndSec = (scrollLeftPx + w) / pixelsPerSecond + majorStep;

    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textBaseline = 'top';

    for (let t = visStartSec; t <= visEndSec; t += minorStep) {
      const x = Math.round(t * pixelsPerSecond - scrollLeftPx) + 0.5;
      if (x < -40 || x > w + 40) continue;
      const isMajor = Math.abs(t / majorStep - Math.round(t / majorStep)) < 0.01;
      ctx.strokeStyle = isMajor ? 'rgba(255,255,255,0.24)' : 'rgba(255,255,255,0.09)';
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? RULER_H - 10 : RULER_H - 5);
      ctx.lineTo(x, RULER_H);
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = '#7E8BA3';
        ctx.fillText(formatShortTime(t), x + 4, 4);
      }
    }

    // Markers on ruler
    for (const mk of markers) {
      const x = mk.timeSec * pixelsPerSecond - scrollLeftPx;
      if (x < -10 || x > w + 10) continue;
      ctx.fillStyle = mk.color;
      ctx.beginPath();
      ctx.moveTo(x, RULER_H - 1);
      ctx.lineTo(x - 5, RULER_H - 9);
      ctx.lineTo(x + 5, RULER_H - 9);
      ctx.closePath();
      ctx.fill();
    }

    // Marquee Box Selection Overlay
    if (dragRef.current?.kind === 'marquee') {
      const m = dragRef.current;
      const mx = Math.min(m.startX, m.curX);
      const my = Math.min(m.startY, m.curY);
      const mw = Math.abs(m.curX - m.startX);
      const mh = Math.abs(m.curY - m.startY);
      ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
      ctx.lineWidth = 1;
      ctx.strokeRect(mx + 0.5, my + 0.5, mw, mh);
    }

    // Snap Guide Line
    if (snapGuideSecRef.current !== null) {
      const sx = Math.round(snapGuideSecRef.current * pixelsPerSecond - scrollLeftPx) + 0.5;
      ctx.strokeStyle = '#22D3EE';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, h);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Signature Vermilion Playhead with soft glow
    const phX = Math.round(currentTimeSec * pixelsPerSecond - scrollLeftPx) + 0.5;
    if (phX >= -10 && phX <= w + 10) {
      ctx.save();
      ctx.shadowColor = 'rgba(255, 84, 54, 0.7)';
      ctx.shadowBlur = 8;
      ctx.strokeStyle = '#FF5436';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(phX, 0);
      ctx.lineTo(phX, h);
      ctx.stroke();

      // Playhead cap
      ctx.fillStyle = '#FF5436';
      ctx.beginPath();
      ctx.moveTo(phX - 6, 0);
      ctx.lineTo(phX + 6, 0);
      ctx.lineTo(phX + 6, 8);
      ctx.lineTo(phX, 14);
      ctx.lineTo(phX - 6, 8);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }, [
    tracks,
    clips,
    media,
    markers,
    captions,
    selectedClipId,
    selectedClipIds,
    currentTimeSec,
    inPointSec,
    outPointSec,
    pixelsPerSecond,
    scrollLeftPx,
    effectiveScrollTop,
    bootstrap,
    renderTick,
  ]);

  // Snap helper
  const computeSnappedTime = (rawSec: number, ignoreClipId?: string): number => {
    if (!snapEnabled) {
      snapGuideSecRef.current = null;
      return Math.max(0, rawSec);
    }
    const tolSec = SNAP_PX / pixelsPerSecond;
    const points = [0, currentTimeSec, ...markers.map((m) => m.timeSec)];
    for (const c of clips) {
      if (c.id === ignoreClipId) continue;
      points.push(c.startSec, c.startSec + c.durationSec);
    }
    let best = rawSec;
    let bestDiff = tolSec;
    let snapped: number | null = null;
    for (const p of points) {
      const diff = Math.abs(rawSec - p);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = p;
        snapped = p;
      }
    }
    snapGuideSecRef.current = snapped;
    return Math.max(0, best);
  };

  const hitTestClip = (
    x: number,
    y: number
  ): { clip: TimelineClip; edge: 'left' | 'right' | 'body' } | null => {
    if (y < RULER_H) return null;
    const laneIdx = Math.floor((y - RULER_H + effectiveScrollTop) / TRACK_H);
    const track = tracks[laneIdx];
    if (!track) return null;

    for (let i = clips.length - 1; i >= 0; i--) {
      const c = clips[i];
      if (c.trackId !== track.id) continue;
      const cx = c.startSec * pixelsPerSecond - scrollLeftPx;
      const cw = Math.max(6, c.durationSec * pixelsPerSecond);
      if (x >= cx - 3 && x <= cx + cw + 3) {
        if (x <= cx + 8 && cw > 16) return { clip: c, edge: 'left' };
        if (x >= cx + cw - 8 && cw > 16) return { clip: c, edge: 'right' };
        return { clip: c, edge: 'body' };
      }
    }
    return null;
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    e.currentTarget.setPointerCapture(e.pointerId);

    if (y <= RULER_H) {
      setPlaying(false, 0);
      setCurrentTime(Math.max(0, (x + scrollLeftPx) / pixelsPerSecond));
      dragRef.current = { kind: 'scrub' };
      return;
    }

    const hit = hitTestClip(x, y);
    if (!hit) {
      if (!e.ctrlKey && !e.metaKey) selectClip(null);
      setPlaying(false, 0);
      dragRef.current = { kind: 'marquee', startX: x, startY: y, curX: x, curY: y };
      return;
    }

    const additive = e.ctrlKey || e.metaKey;
    const alreadyMulti = selectedClipIds.includes(hit.clip.id) && selectedClipIds.length > 1;
    if (!alreadyMulti || additive) {
      selectClip(hit.clip.id, additive);
    }

    if (additive) return;

    beginBatchEdit();
    if (e.altKey && (hit.clip.kind === 'video' || hit.clip.kind === 'audio')) {
      dragRef.current = {
        kind: 'slip',
        clipId: hit.clip.id,
        startX: e.clientX,
        lastDeltaSec: 0,
        totalSlipSec: 0,
      };
    } else if (hit.edge === 'left') {
      dragRef.current = { kind: 'trim-left', clipId: hit.clip.id, startX: e.clientX, lastDeltaSec: 0 };
    } else if (hit.edge === 'right') {
      dragRef.current = { kind: 'trim-right', clipId: hit.clip.id, startX: e.clientX, lastDeltaSec: 0 };
    } else if (hit.clip.kind === 'audio') {
      // Check if grabbing near the horizontal audio volume rubber-band line
      const laneIdx = tracks.findIndex((t) => t.id === hit.clip.trackId);
      const clipTop = RULER_H + laneIdx * TRACK_H - effectiveScrollTop + 4;
      const ch = TRACK_H - 8;
      const volNorm = Math.max(0, Math.min(1, hit.clip.volume / 2));
      const lineY = clipTop + ch - 4 - volNorm * (ch - 20);
      if (Math.abs(y - lineY) <= 5 && y > clipTop + 16) {
        dragRef.current = { kind: 'gain', clipId: hit.clip.id, startY: e.clientY, origVol: hit.clip.volume };
        return;
      }
      const group = alreadyMulti ? selectedClipIds : [hit.clip.id];
      dragRef.current = {
        kind: 'move',
        clipId: hit.clip.id,
        clipIds: group,
        startX: e.clientX,
        lastDeltaSec: 0,
        origStart: hit.clip.startSec,
        origTrackId: hit.clip.trackId,
      };
    } else {
      const group = alreadyMulti ? selectedClipIds : [hit.clip.id];
      dragRef.current = {
        kind: 'move',
        clipId: hit.clip.id,
        clipIds: group,
        startX: e.clientX,
        lastDeltaSec: 0,
        origStart: hit.clip.startSec,
        origTrackId: hit.clip.trackId,
      };
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const drag = dragRef.current;

    if (!drag) {
      const hit = hitTestClip(x, y);
      e.currentTarget.style.cursor =
        y <= RULER_H
          ? 'ew-resize'
          : hit?.edge === 'left' || hit?.edge === 'right'
            ? 'col-resize'
            : hit
              ? 'grab'
              : 'default';
      return;
    }

    if (drag.kind === 'scrub') {
      setCurrentTime(Math.max(0, (x + scrollLeftPx) / pixelsPerSecond));
      return;
    }

    if (drag.kind === 'marquee') {
      drag.curX = x;
      drag.curY = y;
      const mx1 = Math.min(drag.startX, drag.curX);
      const mx2 = Math.max(drag.startX, drag.curX);
      const my1 = Math.min(drag.startY, drag.curY);
      const my2 = Math.max(drag.startY, drag.curY);
      if (mx2 - mx1 > 5 || my2 - my1 > 5) {
        const hitIds: string[] = [];
        tracks.forEach((tr, laneIdx) => {
          const ly1 = RULER_H + laneIdx * TRACK_H - effectiveScrollTop + 4;
          const ly2 = ly1 + TRACK_H - 8;
          if (ly2 < my1 || ly1 > my2) return;
          for (const c of clips) {
            if (c.trackId !== tr.id) continue;
            const cx1 = c.startSec * pixelsPerSecond - scrollLeftPx;
            const cx2 = cx1 + Math.max(6, c.durationSec * pixelsPerSecond);
            if (cx2 >= mx1 && cx1 <= mx2) hitIds.push(c.id);
          }
        });
        selectClips(hitIds);
      }
      setRenderTick((n) => n + 1);
      return;
    }

    if (drag.kind === 'slip') {
      const totalDeltaSec = (e.clientX - drag.startX) / pixelsPerSecond;
      const inc = totalDeltaSec - drag.lastDeltaSec;
      drag.lastDeltaSec = totalDeltaSec;
      drag.totalSlipSec = totalDeltaSec;
      slipClip(drag.clipId, -inc);
      setRenderTick((n) => n + 1);
      return;
    }

    if (drag.kind === 'gain') {
      const dy = drag.startY - e.clientY;
      const nextVol = Math.max(0, Math.min(2, Math.round((drag.origVol + dy / 22) * 100) / 100));
      updateClipProps(drag.clipId, { volume: nextVol }, false);
      setRenderTick((n) => n + 1);
      return;
    }

    if (drag.kind === 'move') {
      const totalDeltaSec = (e.clientX - drag.startX) / pixelsPerSecond;
      if (drag.clipIds.length > 1) {
        const inc = totalDeltaSec - drag.lastDeltaSec;
        drag.lastDeltaSec = totalDeltaSec;
        moveClipsByDelta(drag.clipIds, inc);
        setRenderTick((n) => n + 1);
        return;
      }
      const snapped = computeSnappedTime(drag.origStart + totalDeltaSec, drag.clipId);
      const laneIdx = Math.floor((y - RULER_H + effectiveScrollTop) / TRACK_H);
      const hoveredTrack = tracks[laneIdx];
      const clip = clips.find((c) => c.id === drag.clipId);
      let nextTrackId = drag.origTrackId;
      if (hoveredTrack && clip) {
        const compatible =
          (clip.kind === 'audio' && hoveredTrack.kind === 'audio') ||
          (clip.kind === 'text' && hoveredTrack.kind === 'text') ||
          ((clip.kind === 'video' ||
            clip.kind === 'image' ||
            clip.kind === 'adjustment' ||
            clip.kind === 'model3d' ||
            clip.kind === 'compound') &&
            hoveredTrack.kind === 'video');
        if (compatible) nextTrackId = hoveredTrack.id;
      }
      moveClip(drag.clipId, snapped, nextTrackId, false);
      setRenderTick((n) => n + 1);
      return;
    }

    if (drag.kind === 'trim-left' || drag.kind === 'trim-right') {
      const totalDeltaSec = (e.clientX - drag.startX) / pixelsPerSecond;
      const inc = totalDeltaSec - drag.lastDeltaSec;
      drag.lastDeltaSec = totalDeltaSec;
      trimClip(drag.clipId, drag.kind === 'trim-left' ? 'left' : 'right', inc, false);
    }
  };

  const handleCanvasPointerUp = () => {
    const drag = dragRef.current;
    if (drag?.kind === 'marquee') {
      // Single click on empty lane without dragging scrubs playhead there
      if (Math.abs(drag.curX - drag.startX) <= 4 && Math.abs(drag.curY - drag.startY) <= 4) {
        setCurrentTime(Math.max(0, (drag.startX + scrollLeftPx) / pixelsPerSecond));
      }
    } else if (
      drag &&
      (drag.kind === 'move' ||
        drag.kind === 'trim-left' ||
        drag.kind === 'trim-right' ||
        drag.kind === 'slip' ||
        drag.kind === 'gain')
    ) {
      if (magneticEnabled && (drag.kind === 'move' || drag.kind === 'trim-left' || drag.kind === 'trim-right')) {
        compactMagneticV1();
      }
      endBatchEdit();
    }
    dragRef.current = null;
    snapGuideSecRef.current = null;
    setRenderTick((n) => n + 1);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const timeAtCursor = (mouseX + scrollLeftPx) / pixelsPerSecond;
      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      const nextPps = Math.max(8, Math.min(480, pixelsPerSecond * factor));
      const nextScroll = Math.max(0, timeAtCursor * nextPps - mouseX);
      setZoom(nextPps, nextScroll);
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      setScrollLeft(scrollLeftPx + delta);
    } else if (maxScrollTop > 0) {
      setScrollTopPx((prev) => Math.max(0, Math.min(maxScrollTop, prev + e.deltaY)));
    } else {
      setScrollLeft(scrollLeftPx + e.deltaY);
    }
  };

  const handleTrackHeadersWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (maxScrollTop > 0) {
      setScrollTopPx((prev) => Math.max(0, Math.min(maxScrollTop, prev + e.deltaY)));
    }
  };

  const handleMacroInteract = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const totalDur = Math.max(15, getTimelineDuration(clips, captions) * 1.12);
    const targetSec = ratio * totalDur;
    setCurrentTime(targetSec);
    const viewW = wrapRef.current?.clientWidth ?? 800;
    setScrollLeft(Math.max(0, targetSec * pixelsPerSecond - viewW * 0.4));
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const mediaId = e.dataTransfer.getData('application/x-vektor-media');
    if (!mediaId || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const dropSec = Math.max(0, (x + scrollLeftPx) / pixelsPerSecond);
    const laneIdx = Math.floor((y - RULER_H + effectiveScrollTop) / TRACK_H);
    const hoveredTrack: Track | undefined = tracks[laneIdx];
    const asset = media.find((m) => m.id === mediaId);
    const targetTrack =
      hoveredTrack &&
      ((asset?.mediaType === 'audio' && hoveredTrack.kind === 'audio') ||
        (asset?.mediaType !== 'audio' && hoveredTrack.kind === 'video'))
        ? hoveredTrack.id
        : undefined;
    appendMediaToTimeline(mediaId, targetTrack, dropSec);
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const cursorSec = Math.max(0, (x + scrollLeftPx) / pixelsPerSecond);
    const hit = hitTestClip(x, y);

    if (hit) {
      const clip = hit.clip;
      selectClip(clip.id);
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        items: [
          {
            id: 'split',
            label: 'Split at Playhead',
            shortcut: 'S',
            onSelect: () => splitAtPlayhead(),
          },
          {
            id: 'dup',
            label: 'Duplicate Clip',
            shortcut: 'Ctrl+D',
            onSelect: () => duplicateSelectedClip(),
          },
          {
            id: 'copy',
            label: 'Copy Clip',
            shortcut: 'Ctrl+C',
            onSelect: () => copySelectedClip(),
          },
          {
            id: 'paste',
            label: 'Paste at Playhead',
            shortcut: 'Ctrl+V',
            disabled: !hasCopiedClip,
            onSelect: () => pasteClipAtPlayhead(),
          },
          { id: 'd1', divider: true },
          {
            id: 'dissolve',
            label: 'Add Cross-Dissolve In/Out',
            onSelect: () => {
              setClipTransition(clip.id, 'in', { kind: 'cross-dissolve', durationSec: 0.5 });
              setClipTransition(clip.id, 'out', { kind: 'cross-dissolve', durationSec: 0.5 });
            },
          },
          {
            id: 'detach',
            label: 'Detach Audio to A1 (J/L-Cut)',
            disabled: clip.kind !== 'video',
            onSelect: () => detachAudioFromClip(clip.id),
          },
          {
            id: 'vol-kf',
            label: 'Add Volume Envelope Keyframe Here',
            disabled: clip.kind !== 'audio' && clip.kind !== 'video',
            onSelect: () => {
              const lt = Math.max(0, Math.min(clip.durationSec, cursorSec - clip.startSec));
              setKeyframeValueAt(clip.id, 'volume', lt, evaluateKeyframedValue(clip, 'volume', lt));
              setCurveEditorOpen(true, 'volume');
            },
          },
          {
            id: 'sync-audio',
            label: 'Auto-Sync to Primary V1 by Audio',
            disabled: !clip.mediaId || clip.trackId === 'v1',
            onSelect: async () => {
              const refClip = clips.find((c) => c.trackId === 'v1' && c.mediaId);
              if (!refClip?.mediaId || !clip.mediaId) {
                showToast('Place a reference video/audio clip on V1 first');
                return;
              }
              try {
                const res = await syncClipsByAudio(refClip.mediaId, clip.mediaId);
                const alignedStart = Math.max(0, refClip.startSec + res.offsetSec);
                moveClip(clip.id, alignedStart, clip.trackId, true);
                showToast(
                  `Audio Synced (${res.offsetSec >= 0 ? '+' : ''}${res.offsetSec.toFixed(2)}s, ${Math.round(res.confidence * 100)}% match)`
                );
              } catch (err) {
                showToast(`Audio sync failed: ${String(err)}`);
              }
            },
          },
          {
            id: 'compound-group',
            label: 'Group Selected into Compound Clip',
            disabled: selectedClipIds.length < 2,
            onSelect: () => groupSelectedIntoCompound(),
          },
          ...(clip.kind === 'compound'
            ? [
                {
                  id: 'compound-unpack',
                  label: 'Unpack Compound Clip',
                  onSelect: () => unpackCompoundClip(clip.id),
                },
              ]
            : []),
          {
            id: 'mute',
            label: clip.muted ? 'Unmute Clip Audio' : 'Mute Clip Audio',
            disabled: clip.kind === 'text' || clip.kind === 'image' || clip.kind === 'adjustment',
            onSelect: () => updateClipProps(clip.id, { muted: !clip.muted }, true),
          },
          {
            id: 'reset-tr',
            label: 'Reset Transform',
            onSelect: () => updateClipTransform(clip.id, defaultTransform(), true),
          },
          {
            id: 'reset-col',
            label: 'Reset Color Grade',
            onSelect: () => updateClipColor(clip.id, defaultColorGrade(), true),
          },
          { id: 'd2', divider: true },
          {
            id: 'ripple-del',
            label: 'Ripple Delete',
            shortcut: 'Shift+Del',
            danger: true,
            onSelect: () => deleteSelectedClip(true),
          },
          {
            id: 'del',
            label: 'Delete Clip',
            shortcut: 'Del',
            danger: true,
            onSelect: () => deleteSelectedClip(false),
          },
        ],
      });
    } else {
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        items: [
          {
            id: 'paste-here',
            label: 'Paste Clip Here',
            shortcut: 'Ctrl+V',
            disabled: !hasCopiedClip,
            onSelect: () => {
              setCurrentTime(cursorSec);
              pasteClipAtPlayhead();
            },
          },
          {
            id: 'add-title',
            label: 'Add Cinematic Title Here',
            onSelect: () => addTextClip('title', cursorSec),
          },
          {
            id: 'add-pop',
            label: 'Add Kinetic Pop Title Here',
            onSelect: () => addTextClip('kinetic-pop', cursorSec),
          },
          {
            id: 'add-lt',
            label: 'Add Lower Third Here',
            onSelect: () => addTextClip('lower-third', cursorSec),
          },
          {
            id: 'add-adj',
            label: 'Add Adjustment Layer Here',
            onSelect: () => addAdjustmentLayer(cursorSec),
          },
          { id: 'd1', divider: true },
          {
            id: 'marker',
            label: 'Add Marker Here',
            onSelect: () => {
              setCurrentTime(cursorSec);
              addMarkerAtPlayhead();
            },
          },
          {
            id: 'in-pt',
            label: 'Set In Point Here',
            shortcut: 'I',
            onSelect: () => setInOut(cursorSec, outPointSec),
          },
          {
            id: 'out-pt',
            label: 'Set Out Point Here',
            shortcut: 'O',
            onSelect: () => setInOut(inPointSec, cursorSec),
          },
          { id: 'd2', divider: true },
          {
            id: 'add-v',
            label: 'Add Video Track',
            onSelect: () => addTrack('video'),
          },
          {
            id: 'add-a',
            label: 'Add Audio Track',
            onSelect: () => addTrack('audio'),
          },
          {
            id: 'magnet',
            label: magneticEnabled ? 'Disable Magnetic Track' : 'Enable Magnetic Track',
            shortcut: 'M',
            onSelect: () => toggleMagnetic(),
          },
        ],
      });
    }
  };

  return (
    <section className="timeline-dock">
      {/* Dual-Timeline Macro Overview (DaVinci Resolve Cut Page inspiration) */}
      <div className="macro-bar">
        <div className="macro-label">OVERVIEW</div>
        <div ref={macroWrapRef} className="macro-canvas-wrap">
          <canvas
            ref={macroRef}
            className="macro-canvas"
            onClick={handleMacroInteract}
            onMouseMove={(e) => {
              if (e.buttons === 1) handleMacroInteract(e);
            }}
            title="Click or drag overview to scrub and pan timeline"
          />
        </div>
      </div>

      {/* Timeline Action Toolbar */}
      <div className="timeline-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            className={`icon-btn ${magneticEnabled ? 'active' : ''}`}
            onClick={toggleMagnetic}
            title="Magnetic Main Track (M) — auto-closes gaps on V1"
          >
            <Magnet size={13} />
            Magnet
          </button>
          <button
            className={`icon-btn ${snapEnabled ? 'active-cyan' : ''}`}
            onClick={toggleSnap}
            title="Toggle Playhead & Edge Snapping (N)"
          >
            Snap
          </button>
          <button className="icon-btn" onClick={splitAtPlayhead} title="Split Clip at Playhead (S)">
            <Scissors size={13} />
            Split
          </button>
          <button
            className="icon-btn"
            onClick={() => deleteSelectedClip()}
            disabled={!selectedClipId}
            title="Delete / Ripple Delete Selected Clip (Del)"
          >
            <Trash2 size={13} />
            Delete
          </button>
          <button
            className="icon-btn"
            onClick={() => addMarkerAtPlayhead()}
            title="Add Timeline Marker"
          >
            <Bookmark size={13} />
            Marker
          </button>
          <button
            className={`icon-btn ${curveEditorOpen ? 'active-cyan' : ''}`}
            onClick={() => setCurveEditorOpen(!curveEditorOpen)}
            title="Toggle Bezier Keyframe & Speed Ramp Curve Editor"
          >
            <Activity size={13} />
            Curves
          </button>
          <button
            className="icon-btn"
            disabled={selectedClipIds.length < 2}
            onClick={() => groupSelectedIntoCompound()}
            title="Group Selected Clips into Compound Clip"
          >
            <Layers size={13} />
            Group
          </button>
          <span style={{ width: 1, height: 16, background: 'var(--border-subtle)', margin: '0 4px' }} />
          <button className="icon-btn" onClick={() => addTrack('video')} title="Add Video Track">
            <Plus size={12} /> V
          </button>
          <button className="icon-btn" onClick={() => addTrack('audio')} title="Add Audio Track">
            <Plus size={12} /> A
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button className="icon-btn square" onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)">
            <Undo2 size={13} />
          </button>
          <button className="icon-btn square" onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Y)">
            <Redo2 size={13} />
          </button>
          <span style={{ width: 1, height: 16, background: 'var(--border-subtle)', margin: '0 2px' }} />
          <button
            className="icon-btn square"
            onClick={() => setZoom(pixelsPerSecond * 0.78)}
            title="Zoom Out (-)"
          >
            <ZoomOut size={13} />
          </button>
          <input
            type="range"
            className="studio-range"
            style={{ width: 88 }}
            min={8}
            max={360}
            value={Math.round(pixelsPerSecond)}
            onChange={(e) => setZoom(Number(e.target.value))}
            onPointerUp={(e) => e.currentTarget.blur()}
            aria-label="Timeline zoom"
          />
          <button
            className="icon-btn square"
            onClick={() => setZoom(pixelsPerSecond * 1.28)}
            title="Zoom In (+)"
          >
            <ZoomIn size={13} />
          </button>
        </div>
      </div>

      {/* Main Track Headers + Virtualized Canvas */}
      <div className="timeline-main">
        <div className="track-headers" onWheel={handleTrackHeadersWheel}>
          <div className="track-headers-ruler-spacer" />
          <div className="track-headers-viewport">
            <div
              className="track-headers-list"
              style={{ transform: `translateY(${-effectiveScrollTop}px)` }}
            >
              {tracks.map((tr) => (
                <div key={tr.id} className="track-header-row">
                  <div className="track-header-top">
                    <span className={`track-badge ${tr.kind}`} title={tr.name}>{tr.name}</span>
                    <div style={{ display: 'flex', gap: 3, flexShrink: 0 }}>
                      {tr.kind !== 'audio' && (
                        <button
                          className={`mini-toggle ${tr.hidden ? 'on-mute' : ''}`}
                          onClick={() => updateTrack(tr.id, { hidden: !tr.hidden })}
                          title="Toggle track visibility"
                        >
                          {tr.hidden ? <EyeOff size={11} /> : <Eye size={11} />}
                        </button>
                      )}
                      {tr.kind === 'audio' && (
                        <button
                          className={`mini-toggle ${tr.autoSilenceDrop ? 'on-solo' : ''}`}
                          onClick={() => updateTrack(tr.id, { autoSilenceDrop: !tr.autoSilenceDrop })}
                          title="Auto-Silence-Drop around impact SFX (Vine Boom / Bass Drop)"
                        >
                          D
                        </button>
                      )}
                      <button
                        className={`mini-toggle ${tr.muted ? 'on-mute' : ''}`}
                        onClick={() => updateTrack(tr.id, { muted: !tr.muted })}
                        title="Mute track audio"
                      >
                        M
                      </button>
                      <button
                        className={`mini-toggle ${tr.solo ? 'on-solo' : ''}`}
                        onClick={() => updateTrack(tr.id, { solo: !tr.solo })}
                        title="Solo track audio"
                      >
                        S
                      </button>
                      <button
                        className={`mini-toggle ${tr.locked ? 'on-lock' : ''}`}
                        onClick={() => updateTrack(tr.id, { locked: !tr.locked })}
                        title="Lock track"
                      >
                        {tr.locked ? <Lock size={10} /> : <Unlock size={10} />}
                      </button>
                    </div>
                  </div>
                  {tr.kind !== 'text' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input
                        type="range"
                        className="studio-range"
                        min={0}
                        max={2}
                        step={0.05}
                        value={tr.volume}
                        onPointerDown={beginBatchEdit}
                        onPointerUp={(e) => {
                          endBatchEdit();
                          e.currentTarget.blur();
                        }}
                        onChange={(e) => updateTrack(tr.id, { volume: Number(e.target.value) })}
                        aria-label={`${tr.name} volume`}
                      />
                      <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)', width: 26, textAlign: 'right' }}>
                        {Math.round(tr.volume * 100)}%
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div
          ref={wrapRef}
          className="timeline-canvas-wrap"
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          <canvas
            ref={canvasRef}
            className="timeline-canvas"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
            onContextMenu={handleCanvasContextMenu}
            onWheel={handleWheel}
          />
          {maxScrollTop > 0 && visibleLanesHeight > 0 && (() => {
            const thumbH = Math.max(24, (visibleLanesHeight / totalTracksHeight) * visibleLanesHeight);
            const trackTravel = Math.max(1, visibleLanesHeight - thumbH);
            const thumbTop = (effectiveScrollTop / maxScrollTop) * trackTravel;
            return (
              <div
                className="timeline-vscroll-track"
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const clickY = e.clientY - rect.top - thumbH / 2;
                    const ratio = Math.max(0, Math.min(1, clickY / trackTravel));
                    setScrollTopPx(ratio * maxScrollTop);
                  }
                }}
              >
                <div
                  className="timeline-vscroll-thumb"
                  style={{ height: thumbH, transform: `translateY(${thumbTop}px)` }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    vScrollDragRef.current = { startY: e.clientY, startScrollTop: effectiveScrollTop };
                  }}
                  onPointerMove={(e) => {
                    const drag = vScrollDragRef.current;
                    if (!drag) return;
                    const dy = e.clientY - drag.startY;
                    const next = drag.startScrollTop + (dy / trackTravel) * maxScrollTop;
                    setScrollTopPx(Math.max(0, Math.min(maxScrollTop, next)));
                  }}
                  onPointerUp={() => {
                    vScrollDragRef.current = null;
                  }}
                />
              </div>
            );
          })()}
        </div>
      </div>
      <ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </section>
  );
};
