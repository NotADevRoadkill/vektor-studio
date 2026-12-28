import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Frame,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import {
  evaluateKeyframedValue,
  getTimelineDuration,
  useEditorStore,
} from '../state/editorStore';
import { getTargetBaseAnchor } from '../lib/motionTrackCoords';
import { VideoDecoderPool } from '../engine/VideoDecoderPool';
import {
  emitScopeSample,
  WebGLCompositor,
  type RenderLayer,
} from '../engine/WebGLCompositor';
import { ThreeSceneRenderer } from '../engine/ThreeSceneRenderer';
import { AudioEngine, type StereoMeterLevels } from '../engine/AudioEngine';
import { assetCache } from '../engine/AssetCache';
import { formatTimecode } from '../lib/formatters';
import {
  evaluateAudioReactiveBindings,
  evaluateSpeedRampSourceTime,
  evaluateSpeedRampSpeed,
  samplePeakEnergy,
} from '../lib/speedRamp';
import {
  buildCacheUrl,
  buildMediaUrl,
  pickSaveStillPath,
  saveStillImage,
} from '../lib/tauriBridge';
import { defaultTransform, type PreviewScale, type TimelineClip } from '../types/project';
import { ContextMenu, type ContextMenuState } from './ContextMenu';

export const Viewport: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const poolRef = useRef<VideoDecoderPool | null>(null);
  const compRef = useRef<WebGLCompositor | null>(null);
  const threeRef = useRef<ThreeSceneRenderer | null>(null);
  const audioRef = useRef<AudioEngine | null>(null);
  const matteVideosRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const stillCaptureReqRef = useRef<{
    mime: 'image/png' | 'image/webp';
    resolve: (url: string | null) => void;
  } | null>(null);
  const dragStateRef = useRef<{
    clipId: string;
    mode:
      | 'move-video'
      | 'tilt-3d'
      | 'scale-video'
      | 'rotate-video'
      | 'move-text'
      | 'scale-text'
      | 'move-pill'
      | 'move-callout-ring'
      | 'scale-callout-ring'
      | 'move-callout-card'
      | 'move-callout-arrow-from'
      | 'move-callout-arrow-to';
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origScale: number;
    origRot: number;
    origRotX?: number;
    origRotY?: number;
    origFontSize: number;
    origRx?: number;
    origRy?: number;
  } | null>(null);
  const [dragMaskIdx, setDragMaskIdx] = useState<number | null>(null);

  const [meter, setMeter] = useState<StereoMeterLevels>({
    leftDb: -60,
    rightDb: -60,
    clipping: false,
  });
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [pickerDraft, setPickerDraft] = useState<{
    startU: number;
    startV: number;
    curU: number;
    curV: number;
  } | null>(null);

  const trackPickerActive = useEditorStore((s) => s.trackPickerActive);
  const trackInitBox = useEditorStore((s) => s.trackInitBox);
  const trackPreviewPath = useEditorStore((s) => s.trackPreviewPath);
  const maskEditActive = useEditorStore((s) => s.maskEditActive);
  const setMaskEditActive = useEditorStore((s) => s.setMaskEditActive);
  const updateClipMask = useEditorStore((s) => s.updateClipMask);
  const projectName = useEditorStore((s) => s.projectName);
  const setTrackPickerActive = useEditorStore((s) => s.setTrackPickerActive);
  const setTrackInitBox = useEditorStore((s) => s.setTrackInitBox);
  const showToast = useEditorStore((s) => s.showToast);

  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const isPlaying = useEditorStore((s) => s.isPlaying);
  const shuttleRate = useEditorStore((s) => s.shuttleRate);
  const projectWidth = useEditorStore((s) => s.projectWidth);
  const projectHeight = useEditorStore((s) => s.projectHeight);
  const projectFps = useEditorStore((s) => s.projectFps);
  const previewFps = useEditorStore((s) => s.previewFps);
  const previewScale = useEditorStore((s) => s.previewScale);
  const showSafeZones = useEditorStore((s) => s.showSafeZones);
  const clips = useEditorStore((s) => s.clips);
  const captions = useEditorStore((s) => s.captions);
  const telemetry = useEditorStore((s) => s.telemetry);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const shuttleStep = useEditorStore((s) => s.shuttleStep);
  const setPreviewScale = useEditorStore((s) => s.setPreviewScale);
  const toggleSafeZones = useEditorStore((s) => s.toggleSafeZones);
  const updateClipTransform = useEditorStore((s) => s.updateClipTransform);
  const updateClipText = useEditorStore((s) => s.updateClipText);
  const updateClipGraphic = useEditorStore((s) => s.updateClipGraphic);
  const splitAtPlayhead = useEditorStore((s) => s.splitAtPlayhead);
  const setShowExportModal = useEditorStore((s) => s.setShowExportModal);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedClip = useEditorStore((s) => s.clips.find((c) => c.id === s.selectedClipId) ?? null);
  const beginBatchEdit = useEditorStore((s) => s.beginBatchEdit);
  const endBatchEdit = useEditorStore((s) => s.endBatchEdit);

  const totalDur = getTimelineDuration(clips, captions);

  // React to Memory Pressure Guard from Rust backend
  useEffect(() => {
    if (!telemetry) return;
    poolRef.current?.setMemoryPressure(telemetry.memoryPressure);
    if (telemetry.memoryPressure === 'critical') {
      assetCache.purgeNonEssential();
      threeRef.current?.purgeAll();
    }
  }, [telemetry?.memoryPressure]);

  // Master 60 FPS Render & Sync Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const pool = new VideoDecoderPool(3);
    const comp = new WebGLCompositor(canvas);
    const three = new ThreeSceneRenderer();
    const audio = new AudioEngine();
    poolRef.current = pool;
    compRef.current = comp;
    threeRef.current = three;
    audioRef.current = audio;

    let rafId = 0;
    let lastTs = performance.now();
    let lastFrameMs = 16;
    let fpsCounter = 0;
    let fpsWindowStart = performance.now();
    let lastMeterUpdate = 0;
    let lastScopeUpdate = 0;
    let lastIdleSig = '';
    let lastClipsRef: unknown = null;
    let lastTracksRef: unknown = null;
    let lastMediaRef: unknown = null;
    let lastCaptionsRef: unknown = null;
    let lastCapStyleRef: unknown = null;
    let cachedTrackMap = new Map<string, ReturnType<typeof useEditorStore.getState>['tracks'][number]>();
    let cachedMediaMap = new Map<string, ReturnType<typeof useEditorStore.getState>['media'][number]>();
    let cachedAnySolo = false;

    const IMPACT_SFX_RE = /vine[-_ ]?boom|bass[-_ ]?drop|record[-_ ]?(scratch|stop)|sub[-_ ]?thud|horror[-_ ]?sting|camera[-_ ]?shutter|dramatic[-_ ]?slap|bruh[-_ ]?horn/i;

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      const state = useEditorStore.getState();
      let t = state.currentTimeSec;
      const dur = Math.max(0.1, getTimelineDuration(state.clips, state.captions));

      if (state.isPlaying && state.shuttleRate !== 0) {
        t += dtSec * state.shuttleRate;
        const loopEnd = state.outPointSec ?? dur;
        const loopStart = state.inPointSec ?? 0;
        if (state.shuttleRate > 0 && t >= loopEnd) {
          t = loopEnd;
          state.setPlaying(false, 0);
        } else if (state.shuttleRate < 0 && t <= loopStart) {
          t = loopStart;
          state.setPlaying(false, 0);
        }
        state.setCurrentTime(t);
      }

      const bootstrap = state.bootstrap;
      if (state.tracks !== lastTracksRef) {
        cachedTrackMap = new Map(state.tracks.map((tr) => [tr.id, tr]));
        cachedAnySolo = state.tracks.some((tr) => tr.solo);
      }
      if (state.media !== lastMediaRef) {
        cachedMediaMap = new Map(state.media.map((m) => [m.id, m]));
        lastMediaRef = state.media;
      }
      const trackMap = cachedTrackMap;
      const mediaMap = cachedMediaMap;
      const anySolo = cachedAnySolo;

      // Flatten any compound clips for live preview playback
      const effectiveClips: TimelineClip[] = [];
      for (const c of state.clips) {
        if (c.kind === 'compound' && c.compoundClips?.length) {
          for (const child of c.compoundClips) {
            const absStart = c.startSec + child.startSec;
            const clippedDur = Math.min(child.durationSec, Math.max(0.05, c.startSec + c.durationSec - absStart));
            effectiveClips.push({ ...child, startSec: absStart, durationSec: clippedDur });
          }
        } else {
          effectiveClips.push(c);
        }
      }

      // Sort visual layers bottom-to-top (including 3D models)
      const activeVisual = effectiveClips
        .filter((c) => c.kind === 'video' || c.kind === 'image' || c.kind === 'model3d')
        .filter((c) => !trackMap.get(c.trackId)?.hidden)
        .filter((c) => t >= c.startSec && t < c.startSec + c.durationSec)
        .sort((a, b) => (trackMap.get(a.trackId)?.order ?? 0) - (trackMap.get(b.trackId)?.order ?? 0));

      const activeGraphics = effectiveClips
        .filter((c) => c.kind === 'graphic')
        .filter((c) => !trackMap.get(c.trackId)?.hidden)
        .filter((c) => t >= c.startSec && t < c.startSec + c.durationSec)
        .sort((a, b) => (trackMap.get(a.trackId)?.order ?? 0) - (trackMap.get(b.trackId)?.order ?? 0))
        .map((clip) => ({ clip, localTimeSec: t - clip.startSec }));

      const activeAudioOnly = effectiveClips
        .filter((c) => c.kind === 'audio')
        .filter((c) => t >= c.startSec && t < c.startSec + c.durationSec);

      const activeText = effectiveClips
        .filter((c) => c.kind === 'text')
        .filter((c) => !trackMap.get(c.trackId)?.hidden)
        .filter((c) => t >= c.startSec && t < c.startSec + c.durationSec)
        .map((clip) => ({ clip, localTimeSec: t - clip.startSec }));

      const activeAdjustments = effectiveClips
        .filter((c) => c.kind === 'adjustment')
        .filter((c) => !trackMap.get(c.trackId)?.hidden)
        .filter((c) => t >= c.startSec && t < c.startSec + c.durationSec);

      // Peak lookup helper for Audio-Reactive bindings (0 CPU overhead when unused)
      const sampleTrackAudioLevel = (sourceTrackId: string, smoothing: number) => {
        let peak = 0;
        for (const ac of effectiveClips) {
          if (ac.muted || !ac.mediaId) continue;
          if (sourceTrackId !== 'master' && ac.trackId !== sourceTrackId) continue;
          if (t < ac.startSec || t > ac.startSec + ac.durationSec) continue;
          const pData = assetCache.getPeaks(ac.mediaId);
          if (!pData) continue;
          const srcT = ac.sourceInSec + (t - ac.startSec) * Math.max(0.05, ac.speed || 1);
          peak = Math.max(peak, samplePeakEnergy(pData.peaks, pData.binsPerSec, srcT, smoothing));
        }
        return peak;
      };

      const activeCaps = state.captions.filter((c) => t >= c.startSec && t <= c.endSec);

      // Compute Auto-Silence-Drop duck factor from any impact SFX active within [t-dur, t+30ms]
      const impactTrackIds = new Set<string>();
      for (const ac of state.clips) {
        if (ac.kind !== 'audio' || ac.muted) continue;
        if (trackMap.get(ac.trackId)?.muted) continue;
        const duckEnd = ac.startSec + Math.min(1.35, Math.max(0.25, ac.durationSec));
        if (t >= ac.startSec - 0.03 && t <= duckEnd) {
          const asset = ac.mediaId ? mediaMap.get(ac.mediaId) : null;
          const hay = `${ac.id} ${ac.name} ${asset?.path ?? ''}`;
          if (IMPACT_SFX_RE.test(hay)) {
            impactTrackIds.add(ac.trackId);
          }
        }
      }

      const activeIds = new Set<string>();
      const layers: RenderLayer[] = [];
      // Split-screen shared decoder map: reuse ONE <video> when V1+V2 read same media at same timestamp!
      const sharedVideoMap = new Map<string, { video: HTMLVideoElement; targetSec: number; speed: number }>();
      let videoStateStamp = '';

      if (bootstrap) {
        for (const clip of activeVisual) {
          if (!clip.mediaId) continue;
          const asset = mediaMap.get(clip.mediaId);
          if (!asset) continue;
          const localTimeSec = t - clip.startSec;
          const arDelta = clip.audioReactive?.some((b) => b.enabled)
            ? evaluateAudioReactiveBindings(clip.audioReactive, sampleTrackAudioLevel)
            : undefined;

          if (clip.kind === 'model3d') {
            const url = buildMediaUrl(
              bootstrap.mediaServerPort,
              bootstrap.mediaServerToken,
              asset.id,
              'original'
            );
            const cvs = three.renderModelFrame(
              clip,
              url,
              localTimeSec,
              canvas.width || 960,
              canvas.height || 540,
              arDelta
            );
            if (cvs) {
              layers.push({ clip, source: cvs, localTimeSec, audioReactiveDelta: arDelta });
              videoStateStamp += `3d:${clip.id}:${Math.round(localTimeSec * 1000)};`;
            } else {
              // Model still loading asynchronously -> force refresh next frame
              videoStateStamp += `3dload:${clip.id}:${Math.floor(now / 120)};`;
            }
            continue;
          }

          if (clip.kind === 'image') {
            const img = pool.acquireImage(asset, bootstrap.mediaServerPort, bootstrap.mediaServerToken);
            if (img) {
              layers.push({ clip, source: img, localTimeSec, audioReactiveDelta: arDelta });
              videoStateStamp += `i:${asset.id}:${img.naturalWidth};`;
            }
            continue;
          }

          const targetMediaSec = evaluateSpeedRampSourceTime(clip, localTimeSec);
          const instSpeed = evaluateSpeedRampSpeed(clip, localTimeSec);
          const shared = sharedVideoMap.get(asset.id);
          let video: HTMLVideoElement;
          const track = trackMap.get(clip.trackId);
          const clipAudioMuted = clip.muted || (track?.muted ?? false) || !asset.hasAudio;

          if (
            shared &&
            clipAudioMuted &&
            Math.abs(shared.targetSec - targetMediaSec) < 0.05 &&
            Math.abs(shared.speed - instSpeed) < 0.01
          ) {
            video = shared.video;
          } else {
            activeIds.add(clip.id);
            video = pool.acquireVideo(
              clip.id,
              asset,
              state.proxyMode,
              bootstrap.mediaServerPort,
              bootstrap.mediaServerToken
            );
            pool.syncVideo(
              video,
              clip.id,
              targetMediaSec,
              state.isPlaying,
              state.shuttleRate * instSpeed
            );
            if (!shared) {
              sharedVideoMap.set(asset.id, { video, targetSec: targetMediaSec, speed: instSpeed });
            }
            if (asset.hasAudio) {
              const shouldDuck =
                (track?.autoSilenceDrop ?? false) &&
                Array.from(impactTrackIds).some((tid) => tid !== clip.trackId);
              const duckGain = shouldDuck
                ? Math.pow(10, (track?.duckDepthDb ?? -60) / 20)
                : 1.0;
              audio.attachAndMix(
                video,
                clip,
                track,
                anySolo,
                localTimeSec,
                state.isPlaying && state.shuttleRate > 0,
                shouldDuck ? (track?.duckDepthDb !== undefined ? duckGain : 0.0) : 1.0
              );
            } else {
              video.muted = true;
            }
          }

          // Optional AI Subject Cutout matte video sync
          let matteSource: HTMLVideoElement | null = null;
          if (clip.subjectMattePath) {
            const fname = clip.subjectMattePath.split(/[\\/]/).pop();
            if (fname) {
              let mv = matteVideosRef.current.get(clip.id);
              const mUrl = buildCacheUrl(
                bootstrap.mediaServerPort,
                bootstrap.mediaServerToken,
                'mattes',
                fname
              );
              if (!mv) {
                mv = document.createElement('video');
                mv.crossOrigin = 'anonymous';
                mv.muted = true;
                mv.playsInline = true;
                mv.preload = 'auto';
                mv.src = mUrl;
                matteVideosRef.current.set(clip.id, mv);
              } else if (mv.src !== mUrl) {
                mv.src = mUrl;
              }
              if (mv.readyState >= 1 && Math.abs(mv.currentTime - localTimeSec) > 0.06) {
                mv.currentTime = Math.max(0, localTimeSec);
              }
              if (state.isPlaying && mv.paused && mv.readyState >= 2) {
                void mv.play().catch(() => {});
              } else if (!state.isPlaying && !mv.paused) {
                mv.pause();
              }
              if (mv.readyState >= 2) matteSource = mv;
            }
          }

          if (video.readyState >= 2) {
            layers.push({ clip, source: video, matteSource, localTimeSec, audioReactiveDelta: arDelta });
            videoStateStamp += `v:${clip.id}:${video.readyState}:${Math.round(video.currentTime * 1000)};`;
          }
        }

        // Route standalone audio clips through pooled HTMLVideoElement/Audio mixer
        for (const clip of activeAudioOnly) {
          if (!clip.mediaId) continue;
          const asset = mediaMap.get(clip.mediaId);
          if (!asset) continue;
          activeIds.add(clip.id);
          const localTimeSec = t - clip.startSec;
          const el = pool.acquireVideo(
            clip.id,
            asset,
            'original',
            bootstrap.mediaServerPort,
            bootstrap.mediaServerToken
          );
          pool.syncVideo(
            el,
            clip.id,
            clip.sourceInSec + localTimeSec * clip.speed,
            state.isPlaying,
            state.shuttleRate * clip.speed
          );
          const track = trackMap.get(clip.trackId);
          const shouldDuck =
            (track?.autoSilenceDrop ?? false) &&
            Array.from(impactTrackIds).some((tid) => tid !== clip.trackId);
          audio.attachAndMix(
            el,
            clip,
            track,
            anySolo,
            localTimeSec,
            state.isPlaying && state.shuttleRate > 0,
            shouldDuck ? 0.0 : 1.0
          );
        }

        // Lookahead pre-warm next cut clip within 1.2s if decoder pool has spare slot
        if (state.isPlaying && pool.activeCount < pool.getMaxSlots()) {
          const upcoming = state.clips.find(
            (c) =>
              c.kind === 'video' &&
              !activeIds.has(c.id) &&
              c.startSec > t &&
              c.startSec - t < 1.2
          );
          if (upcoming?.mediaId) {
            const asset = mediaMap.get(upcoming.mediaId);
            if (asset) {
              const v = pool.acquireVideo(
                upcoming.id,
                asset,
                state.proxyMode,
                bootstrap.mediaServerPort,
                bootstrap.mediaServerToken
              );
              pool.syncVideo(v, upcoming.id, upcoming.sourceInSec, false, 1);
            }
          }
        }
      }

      pool.pauseInactive(activeIds);

      // Zero-Idle-GPU Optimization (Ryzen 3 5300U / Vega 6):
      // When paused and no state/frame/resize changed, skip WebGL rendering completely (0% idle GPU!).
      const idleSig = `${Math.round(t * 1000)}|${state.previewScale}|${state.projectWidth}x${state.projectHeight}|${state.backgroundFill}|${videoStateStamp}|g:${activeGraphics.length}`;
      const refsUnchanged =
        state.clips === lastClipsRef &&
        state.tracks === lastTracksRef &&
        state.captions === lastCaptionsRef &&
        state.captionStyle === lastCapStyleRef;

      if (!state.isPlaying && refsUnchanged && idleSig === lastIdleSig && !stillCaptureReqRef.current) {
        if (now - lastMeterUpdate >= 120) {
          lastMeterUpdate = now;
          setMeter(audio.sampleLevels(false));
        }
        return;
      }

      lastIdleSig = idleSig;
      lastClipsRef = state.clips;
      lastTracksRef = state.tracks;
      lastCaptionsRef = state.captions;
      lastCapStyleRef = state.captionStyle;

      const renderStart = performance.now();
      comp.resizeForPreview(
        state.projectWidth,
        state.projectHeight,
        stillCaptureReqRef.current ? 'full' : state.previewScale,
        state.isPlaying,
        lastFrameMs
      );
      comp.render(
        layers,
        activeAdjustments,
        activeText,
        activeCaps,
        state.projectWidth,
        state.projectHeight,
        t,
        state.captionStyle,
        state.backgroundFill,
        activeGraphics
      );
      lastFrameMs = performance.now() - renderStart;

      // Capture graded still / thumbnail in the SAME WebGL turn (works with preserveDrawingBuffer: false!)
      if (stillCaptureReqRef.current) {
        const req = stillCaptureReqRef.current;
        stillCaptureReqRef.current = null;
        void comp.captureStillDataUrl(req.mime, 0.96).then((url) => req.resolve(url));
      }

      // Throttle tiny 96x54 scope readback to 12 Hz ONLY when Color Scopes are open
      if (state.showScopes && now - lastScopeUpdate >= 84) {
        lastScopeUpdate = now;
        const sample = comp.captureScopeSample();
        if (sample) emitScopeSample(sample);
      }

      // Update live preview FPS every 500ms
      fpsCounter++;
      if (now - fpsWindowStart >= 500) {
        const fpsVal = Math.round((fpsCounter * 1000) / (now - fpsWindowStart));
        state.setPreviewFps(fpsVal);
        fpsCounter = 0;
        fpsWindowStart = now;
      }

      // Throttle stereo dB meter React state updates to ~20 Hz
      if (now - lastMeterUpdate >= 48) {
        lastMeterUpdate = now;
        setMeter(audio.sampleLevels(state.isPlaying && state.shuttleRate > 0));
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      pool.disposeAll();
      comp.dispose();
      three.dispose();
      audio.dispose();
      for (const mv of matteVideosRef.current.values()) {
        mv.pause();
        mv.src = '';
      }
      matteVideosRef.current.clear();
    };
  }, []);

  const stepFrame = (delta: number) => {
    setPlaying(false, 0);
    setCurrentTime(Math.max(0, currentTimeSec + delta / Math.max(1, projectFps)));
  };

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const state = useEditorStore.getState();
    if (!state.selectedClipId) return;
    const clip = state.clips.find((c) => c.id === state.selectedClipId);
    if (!clip) return;
    if (clip.kind === 'text' && clip.text) {
      beginBatchEdit();
      dragStateRef.current = {
        clipId: clip.id,
        mode: 'move-text',
        startX: e.clientX,
        startY: e.clientY,
        origX: clip.text.x,
        origY: clip.text.y,
        origScale: 1,
        origRot: 0,
        origFontSize: clip.text.fontSize,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (clip.kind === 'graphic' && clip.graphic?.template === 'pill-badge' && clip.graphic.pill) {
      beginBatchEdit();
      dragStateRef.current = {
        clipId: clip.id,
        mode: 'move-pill',
        startX: e.clientX,
        startY: e.clientY,
        origX: clip.graphic.pill.xPosition ?? 0.5,
        origY: clip.graphic.pill.yPosition ?? 0.3833,
        origScale: 1,
        origRot: 0,
        origFontSize: 54,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (clip.kind !== 'video' && clip.kind !== 'image' && clip.kind !== 'model3d') return;
    beginBatchEdit();
    dragStateRef.current = {
      clipId: clip.id,
      mode: e.altKey ? 'tilt-3d' : 'move-video',
      startX: e.clientX,
      startY: e.clientY,
      origX: clip.transform.x,
      origY: clip.transform.y,
      origScale: clip.transform.scale,
      origRot: clip.transform.rotation,
      origRotX: clip.transform.rotX ?? 0,
      origRotY: clip.transform.rotY ?? 0,
      origFontSize: 48,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();

    if (drag.mode === 'tilt-3d') {
      const dyDeg = ((e.clientX - drag.startX) / Math.max(1, rect.width)) * 180;
      const dxDeg = ((e.clientY - drag.startY) / Math.max(1, rect.height)) * 180;
      const nextRotY = Math.max(-180, Math.min(180, Math.round(((drag.origRotY ?? 0) + dyDeg) * 10) / 10));
      const nextRotX = Math.max(-180, Math.min(180, Math.round(((drag.origRotX ?? 0) + dxDeg) * 10) / 10));
      updateClipTransform(drag.clipId, { rotX: nextRotX, rotY: nextRotY }, false);
    } else if (drag.mode === 'move-video') {
      const dx = ((e.clientX - drag.startX) / Math.max(1, rect.width)) * 2;
      const dy = ((e.clientY - drag.startY) / Math.max(1, rect.height)) * 2;
      let nx = drag.origX + dx;
      let ny = drag.origY + dy;
      if (Math.abs(nx) < 0.03) nx = 0;
      if (Math.abs(ny) < 0.03) ny = 0;
      updateClipTransform(
        drag.clipId,
        { x: Math.round(nx * 1000) / 1000, y: Math.round(ny * 1000) / 1000 },
        false
      );
    } else if (drag.mode === 'scale-video') {
      const distDelta = (e.clientX - drag.startX) / Math.max(1, rect.width * 0.45);
      const nextScale = Math.max(0.1, Math.min(4, drag.origScale + distDelta));
      updateClipTransform(drag.clipId, { scale: Math.round(nextScale * 100) / 100 }, false);
    } else if (drag.mode === 'rotate-video') {
      const cx = rect.left + rect.width * (0.5 + drag.origX * 0.5);
      const cy = rect.top + rect.height * (0.5 + drag.origY * 0.5);
      const a0 = Math.atan2(drag.startY - cy, drag.startX - cx);
      const a1 = Math.atan2(e.clientY - cy, e.clientX - cx);
      let deg = drag.origRot + ((a1 - a0) * 180) / Math.PI;
      if (e.shiftKey) deg = Math.round(deg / 15) * 15;
      updateClipTransform(drag.clipId, { rotation: Math.round(deg * 10) / 10 }, false);
    } else if (drag.mode === 'move-text') {
      const dx = (e.clientX - drag.startX) / Math.max(1, rect.width);
      const dy = (e.clientY - drag.startY) / Math.max(1, rect.height);
      let nx = Math.max(0.05, Math.min(0.95, drag.origX + dx));
      let ny = Math.max(0.05, Math.min(0.95, drag.origY + dy));
      if (Math.abs(nx - 0.5) < 0.02) nx = 0.5;
      if (Math.abs(ny - 0.5) < 0.02) ny = 0.5;
      updateClipText(
        drag.clipId,
        { x: Math.round(nx * 1000) / 1000, y: Math.round(ny * 1000) / 1000 },
        false
      );
    } else if (drag.mode === 'scale-text') {
      const delta = (e.clientX - drag.startX) * 0.25;
      const nextFs = Math.max(18, Math.min(140, Math.round(drag.origFontSize + delta)));
      updateClipText(drag.clipId, { fontSize: nextFs }, false);
    } else if (drag.mode === 'move-pill') {
      const clip = useEditorStore.getState().clips.find((c) => c.id === drag.clipId);
      if (clip?.graphic?.pill) {
        const dx = (e.clientX - drag.startX) / Math.max(1, rect.width);
        const dy = (e.clientY - drag.startY) / Math.max(1, rect.height);
        let nx = Math.max(0.1, Math.min(0.9, drag.origX + dx));
        const ny = Math.max(0.06, Math.min(0.94, drag.origY + dy));
        if (Math.abs(nx - 0.5) < 0.025) nx = 0.5;
        updateClipGraphic(
          drag.clipId,
          {
            pill: {
              ...clip.graphic.pill,
              xPosition: Math.round(nx * 1000) / 1000,
              yPosition: Math.round(ny * 1000) / 1000,
            },
          },
          false
        );
      }
    } else if (
      drag.mode === 'move-callout-ring' ||
      drag.mode === 'scale-callout-ring' ||
      drag.mode === 'move-callout-card' ||
      drag.mode === 'move-callout-arrow-from' ||
      drag.mode === 'move-callout-arrow-to'
    ) {
      const clip = useEditorStore.getState().clips.find((c) => c.id === drag.clipId);
      const co = clip?.graphic?.callout;
      if (clip?.graphic && co) {
        const pr = co.panelRect;
        const pw = rect.width * (pr ? pr.w : 1);
        const ph = rect.height * (pr ? pr.h : 1);
        const dx = (e.clientX - drag.startX) / Math.max(1, pw);
        const dy = (e.clientY - drag.startY) / Math.max(1, ph);
        const r3 = (v: number) => Math.round(v * 1000) / 1000;

        if (drag.mode === 'move-callout-ring' && co.spotlight) {
          updateClipGraphic(
            drag.clipId,
            {
              callout: {
                ...co,
                spotlight: {
                  ...co.spotlight,
                  cx: r3(Math.max(0.05, Math.min(0.95, drag.origX + dx))),
                  cy: r3(Math.max(0.05, Math.min(0.95, drag.origY + dy))),
                },
              },
            },
            false
          );
        } else if (drag.mode === 'scale-callout-ring' && co.spotlight) {
          updateClipGraphic(
            drag.clipId,
            {
              callout: {
                ...co,
                spotlight: {
                  ...co.spotlight,
                  rx: r3(Math.max(0.04, Math.min(0.48, (drag.origRx ?? 0.14) + dx))),
                  ry: r3(Math.max(0.04, Math.min(0.48, (drag.origRy ?? 0.14) + dy))),
                },
              },
            },
            false
          );
        } else if (drag.mode === 'move-callout-card' && co.card) {
          updateClipGraphic(
            drag.clipId,
            {
              callout: {
                ...co,
                card: {
                  ...co.card,
                  x: r3(Math.max(0.01, Math.min(0.95 - co.card.w, drag.origX + dx))),
                  y: r3(Math.max(0.01, Math.min(0.95 - co.card.h, drag.origY + dy))),
                },
              },
            },
            false
          );
        } else if (drag.mode === 'move-callout-arrow-from' && co.arrow) {
          updateClipGraphic(
            drag.clipId,
            {
              callout: {
                ...co,
                arrow: {
                  ...co.arrow,
                  from: [
                    r3(Math.max(0.02, Math.min(0.98, drag.origX + dx))),
                    r3(Math.max(0.02, Math.min(0.98, drag.origY + dy))),
                  ],
                },
              },
            },
            false
          );
        } else if (drag.mode === 'move-callout-arrow-to' && co.arrow) {
          updateClipGraphic(
            drag.clipId,
            {
              callout: {
                ...co,
                arrow: {
                  ...co.arrow,
                  to: [
                    r3(Math.max(0.02, Math.min(0.98, drag.origX + dx))),
                    r3(Math.max(0.02, Math.min(0.98, drag.origY + dy))),
                  ],
                },
              },
            },
            false
          );
        }
      }
    }
  };

  const handleViewportPointerUp = () => {
    if (dragStateRef.current) {
      endBatchEdit();
    }
    dragStateRef.current = null;
  };

  const startGizmoDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    mode: 'scale-video' | 'rotate-video' | 'scale-text'
  ) => {
    if (!selectedClip) return;
    e.stopPropagation();
    beginBatchEdit();
    dragStateRef.current = {
      clipId: selectedClip.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origX: selectedClip.kind === 'text' ? (selectedClip.text?.x ?? 0.5) : selectedClip.transform.x,
      origY: selectedClip.kind === 'text' ? (selectedClip.text?.y ?? 0.5) : selectedClip.transform.y,
      origScale: selectedClip.transform.scale,
      origRot: selectedClip.transform.rotation,
      origFontSize: selectedClip.text?.fontSize ?? 52,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const gizmoVisible =
    selectedClip &&
    currentTimeSec >= selectedClip.startSec &&
    currentTimeSec <= selectedClip.startSec + selectedClip.durationSec &&
    (selectedClip.kind === 'video' || selectedClip.kind === 'image' || selectedClip.kind === 'text');

  const gizmoLocalT = selectedClip ? Math.max(0, currentTimeSec - selectedClip.startSec) : 0;
  const gizmoAnchor = selectedClip ? getTargetBaseAnchor(selectedClip) : { u: 0.5, v: 0.5 };
  const gizmoCenterX = selectedClip
    ? (gizmoAnchor.u + evaluateKeyframedValue(selectedClip, 'x', gizmoLocalT) * 0.5) * 100
    : 50;
  const gizmoCenterY = selectedClip
    ? (gizmoAnchor.v + evaluateKeyframedValue(selectedClip, 'y', gizmoLocalT) * 0.5) * 100
    : 50;
  const gizmoRot =
    selectedClip && selectedClip.kind !== 'text'
      ? evaluateKeyframedValue(selectedClip, 'rotation', gizmoLocalT)
      : 0;

  // Lightweight memoized motion trail polyline (zero extra WebGL passes)
  const motionTrail = useMemo(() => {
    if (!selectedClip) return null;
    if (trackPreviewPath && trackPreviewPath.length >= 2) {
      return trackPreviewPath;
    }
    const kx = selectedClip.keyframes.x;
    const ky = selectedClip.keyframes.y;
    if ((!kx || kx.length < 2) && (!ky || ky.length < 2)) return null;
    const times = new Set<number>();
    for (const k of kx ?? []) times.add(k.timeOffsetSec);
    for (const k of ky ?? []) times.add(k.timeOffsetSec);
    const sortedT = Array.from(times).sort((a, b) => a - b);
    const anchor = getTargetBaseAnchor(selectedClip);
    return sortedT.map((ts) => ({
      t: ts,
      u: anchor.u + evaluateKeyframedValue(selectedClip, 'x', ts) * 0.5,
      v: anchor.v + evaluateKeyframedValue(selectedClip, 'y', ts) * 0.5,
    }));
  }, [selectedClip, trackPreviewPath]);

  const trailVisible =
    Boolean(motionTrail && motionTrail.length >= 2) &&
    Boolean(
      selectedClip &&
        currentTimeSec >= selectedClip.startSec &&
        currentTimeSec <= selectedClip.startSec + selectedClip.durationSec
    );

  const handlePickerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    setPickerDraft({ startU: u, startV: v, curU: u, curV: v });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePickerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pickerDraft) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    setPickerDraft((prev) => (prev ? { ...prev, curU: u, curV: v } : null));
  };

  const handlePickerPointerUp = () => {
    if (!pickerDraft) return;
    const x = Math.min(pickerDraft.startU, pickerDraft.curU);
    const y = Math.min(pickerDraft.startV, pickerDraft.curV);
    const w = Math.abs(pickerDraft.curU - pickerDraft.startU);
    const h = Math.abs(pickerDraft.curV - pickerDraft.startV);
    setPickerDraft(null);
    if (w < 0.02 || h < 0.02) {
      showToast('Drag a larger box to pick tracking region');
      return;
    }
    setTrackInitBox({ x, y, w, h });
    setTrackPickerActive(false);
    showToast(`Region picked (${Math.round(w * 100)}×${Math.round(h * 100)}%)`);
  };

  const activeBoxRect = pickerDraft
    ? {
        x: Math.min(pickerDraft.startU, pickerDraft.curU),
        y: Math.min(pickerDraft.startV, pickerDraft.curV),
        w: Math.abs(pickerDraft.curU - pickerDraft.startU),
        h: Math.abs(pickerDraft.curV - pickerDraft.startV),
      }
    : trackInitBox;

  const startCalloutDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    mode:
      | 'move-callout-ring'
      | 'scale-callout-ring'
      | 'move-callout-card'
      | 'move-callout-arrow-from'
      | 'move-callout-arrow-to',
    origX: number,
    origY: number,
    origRx?: number,
    origRy?: number
  ) => {
    if (!selectedClip) return;
    e.stopPropagation();
    beginBatchEdit();
    dragStateRef.current = {
      clipId: selectedClip.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origX,
      origY,
      origScale: 1,
      origRot: 0,
      origFontSize: 48,
      origRx,
      origRy,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const calloutGizmoActive =
    selectedClip &&
    selectedClip.kind === 'graphic' &&
    selectedClip.graphic?.template === 'freeze-callout' &&
    selectedClip.graphic.callout &&
    currentTimeSec >= selectedClip.startSec &&
    currentTimeSec <= selectedClip.startSec + selectedClip.durationSec;

  const isPortrait = projectHeight > projectWidth;
  const dbToPct = (db: number) => Math.max(0, Math.min(100, ((db + 60) / 60) * 100));

  return (
    <section className="viewport-panel">
      <div className="viewport-stage-row">
        <div className="viewport-canvas-wrap">
          <div
            className="viewport-stage-box"
            style={{ aspectRatio: `${projectWidth || 16} / ${projectHeight || 9}` }}
          >
            <canvas
              ref={canvasRef}
              className="viewport-canvas"
              width={1280}
              height={720}
              onPointerDown={handleViewportPointerDown}
              onPointerMove={handleViewportPointerMove}
              onPointerUp={handleViewportPointerUp}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCtxMenu({
                  x: e.clientX,
                  y: e.clientY,
                  items: [
                    {
                      id: 'play',
                      label: isPlaying ? 'Pause Playback' : 'Play Sequence',
                      shortcut: 'Space',
                      onSelect: () => setPlaying(!isPlaying, isPlaying ? 0 : 1),
                    },
                    {
                      id: 'split',
                      label: 'Split at Playhead',
                      shortcut: 'S',
                      onSelect: () => splitAtPlayhead(),
                    },
                    { id: 'd1', divider: true },
                    {
                      id: 'guides',
                      label: showSafeZones ? 'Hide Safe Zone Guides' : 'Show TikTok / Shorts Safe Zones',
                      onSelect: () => toggleSafeZones(),
                    },
                    {
                      id: 'reset',
                      label: 'Reset Selected Clip Transform',
                      disabled: !selectedClipId,
                      onSelect: () => {
                        if (selectedClipId) {
                          updateClipTransform(selectedClipId, defaultTransform(), true);
                        }
                      },
                    },
                    { id: 'd2', divider: true },
                    {
                      id: 'export',
                      label: 'Export Sequence...',
                      onSelect: () => setShowExportModal(true),
                    },
                  ],
                });
              }}
            />
            {showSafeZones && (
              <div className="safe-guides">
                {isPortrait ? (
                  <>
                    <div className="safe-shorts-top"><span>TOP UI</span></div>
                    <div className="safe-shorts-right"><span>ACTIONS</span></div>
                    <div className="safe-shorts-bottom"><span>CAPTION / HANDLE UI</span></div>
                    <div className="safe-shorts-box" />
                  </>
                ) : (
                  <>
                    <div className="safe-action" />
                    <div className="safe-title" />
                    <div className="safe-yt-bottom"><span>YT SCRUBBER (90px)</span></div>
                  </>
                )}
              </div>
            )}

            {/* Live Interactive Handles for Freeze-Frame Callout Graphics (Ring, Card, Arrow) */}
            {calloutGizmoActive && selectedClip?.graphic?.callout && (() => {
              const co = selectedClip.graphic.callout;
              const pr = co.panelRect;
              const px = (nx: number) => ((pr ? pr.x + nx * pr.w : nx) * 100);
              const py = (ny: number) => ((pr ? pr.y + ny * pr.h : ny) * 100);
              const pw = (nw: number) => ((pr ? nw * pr.w : nw) * 100);
              const ph = (nh: number) => ((pr ? nh * pr.h : nh) * 100);
              return (
                <>
                  {co.spotlight && (
                    <div
                      className="callout-handle-ring"
                      style={{
                        left: `${px(co.spotlight.cx)}%`,
                        top: `${py(co.spotlight.cy)}%`,
                        width: `${pw(co.spotlight.rx * 2)}%`,
                        height: `${ph(co.spotlight.ry * 2)}%`,
                      }}
                      title="Drag spotlight ring"
                      onPointerDown={(e) =>
                        startCalloutDrag(e, 'move-callout-ring', co.spotlight!.cx, co.spotlight!.cy)
                      }
                      onPointerMove={handleViewportPointerMove}
                      onPointerUp={handleViewportPointerUp}
                    >
                      <div
                        className="gizmo-scale-handle"
                        title="Resize spotlight oval"
                        onPointerDown={(e) =>
                          startCalloutDrag(
                            e,
                            'scale-callout-ring',
                            co.spotlight!.cx,
                            co.spotlight!.cy,
                            co.spotlight!.rx,
                            co.spotlight!.ry
                          )
                        }
                        onPointerMove={handleViewportPointerMove}
                        onPointerUp={handleViewportPointerUp}
                      />
                    </div>
                  )}
                  {co.card && (
                    <div
                      className="callout-handle-card"
                      style={{
                        left: `${px(co.card.x)}%`,
                        top: `${py(co.card.y)}%`,
                        width: `${pw(co.card.w)}%`,
                        height: `${ph(co.card.h)}%`,
                      }}
                      title="Drag callout card"
                      onPointerDown={(e) =>
                        startCalloutDrag(e, 'move-callout-card', co.card!.x, co.card!.y)
                      }
                      onPointerMove={handleViewportPointerMove}
                      onPointerUp={handleViewportPointerUp}
                    />
                  )}
                  {co.arrow && (
                    <>
                      <div
                        className="callout-handle-dot"
                        style={{ left: `${px(co.arrow.from[0])}%`, top: `${py(co.arrow.from[1])}%` }}
                        title="Drag arrow tail"
                        onPointerDown={(e) =>
                          startCalloutDrag(e, 'move-callout-arrow-from', co.arrow!.from[0], co.arrow!.from[1])
                        }
                        onPointerMove={handleViewportPointerMove}
                        onPointerUp={handleViewportPointerUp}
                      />
                      <div
                        className="callout-handle-dot tip"
                        style={{ left: `${px(co.arrow.to[0])}%`, top: `${py(co.arrow.to[1])}%` }}
                        title="Drag arrow tip"
                        onPointerDown={(e) =>
                          startCalloutDrag(e, 'move-callout-arrow-to', co.arrow!.to[0], co.arrow!.to[1])
                        }
                        onPointerMove={handleViewportPointerMove}
                        onPointerUp={handleViewportPointerUp}
                      />
                    </>
                  )}
                </>
              );
            })()}

            {/* Interactive Polygon / Bezier Mask Editor Overlay */}
            {maskEditActive && selectedClip && selectedClip.mask?.shape === 'polygon' && (
              <svg
                className="motion-trail-svg"
                style={{ pointerEvents: 'auto', cursor: 'crosshair' }}
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                onPointerMove={(e) => {
                  if (dragMaskIdx === null) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                  const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
                  const pts = [...(selectedClip.mask?.points ?? [])];
                  if (pts[dragMaskIdx]) {
                    pts[dragMaskIdx] = { ...pts[dragMaskIdx], x: Number(u.toFixed(3)), y: Number(v.toFixed(3)) };
                    updateClipMask(selectedClip.id, { points: pts }, false);
                  }
                }}
                onPointerUp={() => setDragMaskIdx(null)}
                onDoubleClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const u = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                  const v = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
                  const pts = [...(selectedClip.mask?.points ?? []), { x: Number(u.toFixed(3)), y: Number(v.toFixed(3)) }];
                  updateClipMask(selectedClip.id, { points: pts }, true);
                }}
              >
                {(selectedClip.mask.points?.length ?? 0) >= 2 && (
                  <polygon
                    points={(selectedClip.mask.points ?? [])
                      .map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
                      .join(' ')}
                    fill="rgba(34, 211, 238, 0.14)"
                    stroke="#22D3EE"
                    strokeWidth="0.6"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {(selectedClip.mask.points ?? []).map((pt, idx) => (
                  <circle
                    key={idx}
                    cx={pt.x * 100}
                    cy={pt.y * 100}
                    r="1.8"
                    fill="#FACC15"
                    stroke="#0A0C10"
                    strokeWidth="0.4"
                    vectorEffect="non-scaling-stroke"
                    style={{ cursor: 'grab' }}
                    onPointerDown={(ev) => {
                      ev.stopPropagation();
                      setDragMaskIdx(idx);
                    }}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      const pts = (selectedClip.mask?.points ?? []).filter((_, j) => j !== idx);
                      if (pts.length >= 3) updateClipMask(selectedClip.id, { points: pts }, true);
                    }}
                  />
                ))}
              </svg>
            )}
            {maskEditActive && (
              <div
                style={{
                  position: 'absolute',
                  top: 8,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: 'rgba(15,23,42,0.9)',
                  color: '#22D3EE',
                  fontSize: 11,
                  padding: '4px 10px',
                  borderRadius: 999,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  pointerEvents: 'auto',
                }}
              >
                <span>Mask Edit: Drag vertices · Double-click to add · Right-click to remove</span>
                <button
                  className="chip-btn active"
                  style={{ fontSize: 10, padding: '1px 6px' }}
                  onClick={() => setMaskEditActive(false)}
                >
                  Done
                </button>
              </div>
            )}

            {/* Lightweight Dotted Motion Track Path + Current Anchor Reticle (0 WebGL overhead) */}
            {trailVisible && motionTrail && (
              <svg
                className="motion-trail-svg"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <polyline
                  points={motionTrail.map((p) => `${(p.u * 100).toFixed(2)},${(p.v * 100).toFixed(2)}`).join(' ')}
                  fill="none"
                  stroke="rgba(34, 211, 238, 0.7)"
                  strokeWidth="0.45"
                  strokeDasharray="1.2 1.2"
                  vectorEffect="non-scaling-stroke"
                />
                <circle
                  cx={gizmoCenterX}
                  cy={gizmoCenterY}
                  r="1.15"
                  fill="rgba(255, 84, 54, 0.9)"
                  stroke="#ffffff"
                  strokeWidth="0.35"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            )}

            {/* Picked / Active Box-Track Region Outline */}
            {activeBoxRect && (
              <div
                className="track-box-outline"
                style={{
                  left: `${activeBoxRect.x * 100}%`,
                  top: `${activeBoxRect.y * 100}%`,
                  width: `${activeBoxRect.w * 100}%`,
                  height: `${activeBoxRect.h * 100}%`,
                }}
              />
            )}

            {/* Interactive Click-Drag Region Picker Overlay (Box Tracking Mode) */}
            {trackPickerActive && (
              <div
                className="track-picker-layer"
                onPointerDown={handlePickerPointerDown}
                onPointerMove={handlePickerPointerMove}
                onPointerUp={handlePickerPointerUp}
              >
                <span className="track-picker-badge">Drag box around target</span>
              </div>
            )}

            {/* Lightweight On-Screen Transform Gizmo (Scale + Rotate handles, zero extra WebGL pass) */}
            {gizmoVisible && selectedClip && !trackPickerActive && (
              <div
                className="viewport-gizmo"
                style={{
                  left: `${gizmoCenterX}%`,
                  top: `${gizmoCenterY}%`,
                  transform: `translate(-50%, -50%) rotate(${gizmoRot}deg)`,
                }}
              >
                <div className="gizmo-crosshair" />
                {selectedClip.kind !== 'text' && (
                  <div
                    className="gizmo-rotate-handle"
                    title="Drag to rotate (Shift snaps 15°)"
                    onPointerDown={(e) => startGizmoDrag(e, 'rotate-video')}
                    onPointerMove={handleViewportPointerMove}
                    onPointerUp={handleViewportPointerUp}
                  />
                )}
                <div
                  className="gizmo-scale-handle"
                  title={selectedClip.kind === 'text' ? 'Drag to resize font' : 'Drag to scale clip'}
                  onPointerDown={(e) =>
                    startGizmoDrag(e, selectedClip.kind === 'text' ? 'scale-text' : 'scale-video')
                  }
                  onPointerMove={handleViewportPointerMove}
                  onPointerUp={handleViewportPointerUp}
                />
              </div>
            )}
          </div>
        </div>

        {/* Stereo dB Peak Meter */}
        <div className="db-meter" title={`L: ${Math.round(meter.leftDb)} dB · R: ${Math.round(meter.rightDb)} dB`}>
          <div className={`db-clip ${meter.clipping ? 'active' : ''}`} />
          <div className="db-bars">
            <div className="db-channel">
              <div className="db-fill" style={{ height: `${dbToPct(meter.leftDb)}%` }} />
            </div>
            <div className="db-channel">
              <div className="db-fill" style={{ height: `${dbToPct(meter.rightDb)}%` }} />
            </div>
          </div>
          <span className="mono" style={{ fontSize: 9, color: 'var(--text-muted)' }}>
            dB
          </span>
        </div>
      </div>

      {/* Tactile Transport Deck */}
      <div className="transport-bar">
        <div className="timecode-readout mono">
          <span className="timecode-now">{formatTimecode(currentTimeSec, projectFps)}</span>
          <span className="timecode-dur">/ {formatTimecode(totalDur, projectFps)}</span>
        </div>

        <div className="transport-controls">
          <button className="icon-btn square" onClick={() => setCurrentTime(0)} title="Jump to Start (Home)">
            <SkipBack size={14} />
          </button>
          <button className="icon-btn square" onClick={() => stepFrame(-1)} title="Previous Frame (Left)">
            <ChevronLeft size={15} />
          </button>
          <button
            className="icon-btn square mono"
            onClick={() => shuttleStep(-1)}
            title="Shuttle Reverse (J)"
          >
            J
          </button>
          <button
            className="play-btn"
            onClick={() => setPlaying(!isPlaying, isPlaying ? 0 : 1)}
            title="Play / Pause (Space)"
          >
            {isPlaying ? <Pause size={15} /> : <Play size={15} style={{ marginLeft: 1 }} />}
          </button>
          <button
            className="icon-btn square mono"
            onClick={() => shuttleStep(1)}
            title="Shuttle Forward (L)"
          >
            L
          </button>
          <button className="icon-btn square" onClick={() => stepFrame(1)} title="Next Frame (Right)">
            <ChevronRight size={15} />
          </button>
          <button className="icon-btn square" onClick={() => setCurrentTime(totalDur)} title="Jump to End (End)">
            <SkipForward size={14} />
          </button>

          <span className={`shuttle-chip mono ${shuttleRate !== 0 ? 'active' : ''}`}>
            {shuttleRate === 0 ? '0x' : `${shuttleRate}x`}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="pill mono" title="Live WebGL2 Preview FPS">
            {previewFps} FPS
          </span>
          <button
            className="icon-btn square"
            title="Export Graded Still / Thumbnail (PNG/WebP)"
            onClick={async () => {
              const outPath = await pickSaveStillPath(projectName || 'vektor');
              if (!outPath) return;
              const mime: 'image/png' | 'image/webp' = outPath.toLowerCase().endsWith('.webp')
                ? 'image/webp'
                : 'image/png';
              const dataUrl = await new Promise<string | null>((resolve) => {
                stillCaptureReqRef.current = { mime, resolve };
              });
              if (!dataUrl) {
                showToast('Still capture failed');
                return;
              }
              try {
                await saveStillImage(outPath, dataUrl);
                showToast(`Saved graded still: ${outPath.split(/[\\/]/).pop()}`);
              } catch (e) {
                showToast(`Still export failed: ${String(e)}`);
              }
            }}
          >
            <Camera size={14} />
          </button>
          <button
            className={`icon-btn square ${showSafeZones ? 'active-cyan' : ''}`}
            onClick={toggleSafeZones}
            title="Toggle Action/Title Safe Guides"
          >
            <Frame size={14} />
          </button>
          <div className="segmented" role="group" aria-label="Preview quality">
            {(['auto', 'full', 'half', 'quarter'] as PreviewScale[]).map((sc) => (
              <button
                key={sc}
                className={previewScale === sc ? 'active' : ''}
                style={{ minWidth: 36 }}
                onClick={() => setPreviewScale(sc)}
              >
                {sc === 'auto' ? 'Auto' : sc === 'full' ? '1:1' : sc === 'half' ? '1/2' : '1/4'}
              </button>
            ))}
          </div>
        </div>
      </div>
      <ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </section>
  );
};
