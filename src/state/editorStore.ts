import { create } from 'zustand';
import {
  defaultAudioFx,
  defaultCalloutGraphic,
  defaultCaptionStyle,
  defaultChromaKey,
  defaultColorGrade,
  defaultDividerGraphic,
  defaultLowerThirdGraphic,
  defaultMask,
  defaultModel3DConfig,
  defaultPillGraphic,
  defaultTextStyle,
  defaultTransform,
  type AudioFxConfig,
  type AudioReactiveBinding,
  type BackgroundFillMode,
  type BootstrapInfo,
  type CaptionCue,
  type CaptionPresetId,
  type CaptionStyleConfig,
  type ChromaKeyConfig,
  type ClipTransform,
  type ClipTransition,
  type ColorGrade,
  type EasingKind,
  type ExportProgressEvent,
  type GraphicConfig,
  type GraphicTemplateKind,
  type KenBurnsConfig,
  type Keyframe,
  type KeyframableProperty,
  type MaskConfig,
  type MediaAsset,
  type Model3DConfig,
  type MotionPreset,
  type PreviewScale,
  type ProjectFile,
  type ProxyMode,
  type SpeedRampPoint,
  type SystemTelemetry,
  type TextOverlayStyle,
  type TimelineClip,
  type TimelineMarker,
  type Track,
} from '../types/project';
import { evaluateEasing } from '../lib/speedRamp';

const MAX_HISTORY = 100;

interface TimelineSnapshot {
  tracks: Track[];
  clips: TimelineClip[];
  markers: TimelineMarker[];
  captions: CaptionCue[];
}

export type InspectorTab = 'transform' | 'color' | 'transitions' | 'text' | 'audio';

export interface EditorState {
  // Backend & Telemetry
  bootstrap: BootstrapInfo | null;
  telemetry: SystemTelemetry | null;
  systemFonts: string[];
  previewFps: number;

  // Project settings
  projectName: string;
  projectPath: string | null;
  projectWidth: number;
  projectHeight: number;
  projectFps: number;
  backgroundFill: BackgroundFillMode;
  captionStyle: CaptionStyleConfig;
  lastExportedPath: string | null;

  // Media & Timeline
  media: MediaAsset[];
  tracks: Track[];
  clips: TimelineClip[];
  markers: TimelineMarker[];
  captions: CaptionCue[];

  // Editing controls
  selectedClipId: string | null;
  selectedClipIds: string[];
  selectedTrackId: string | null;
  currentTimeSec: number;
  isPlaying: boolean;
  shuttleRate: number; // -4, -2, -1, 0, 1, 2, 4
  inPointSec: number | null;
  outPointSec: number | null;
  magneticEnabled: boolean;
  snapEnabled: boolean;
  proxyMode: ProxyMode;
  previewScale: PreviewScale;
  showSafeZones: boolean;
  showScopes: boolean;
  autosaveRecoveryJson: string | null;
  lastSavedRevision: number;
  lastAutosavedRevision: number;
  revision: number;
  unsavedPrompt: {
    actionLabel: string;
    resolve: (choice: 'save' | 'discard' | 'cancel') => void;
  } | null;

  // Timeline Viewport
  pixelsPerSecond: number;
  scrollLeftPx: number;

  // UI state
  activeInspectorTab: InspectorTab;
  showExportModal: boolean;
  showPublishModal: boolean;
  showShortcutsModal: boolean;
  exportProgress: ExportProgressEvent | null;
  toastMessage: string | null;

  // Interactive Motion Tracking UI state
  trackPickerActive: boolean;
  trackInitBox: { x: number; y: number; w: number; h: number } | null;
  trackPreviewPath: Array<{ t: number; u: number; v: number }> | null;
  trackingBusy: boolean;
  trackingStatus: string | null;

  // v0.6.0 Studio Panels & Interactive Modes
  curveEditorOpen: boolean;
  curveEditorProp: KeyframableProperty | 'speedRamp';
  maskEditActive: boolean;

  // Undo/Redo & Clipboard
  past: TimelineSnapshot[];
  future: TimelineSnapshot[];
  pendingSnapshot: TimelineSnapshot | null;
  copiedClip: TimelineClip | null;

  // Actions
  setBootstrap: (info: BootstrapInfo) => void;
  setTelemetry: (t: SystemTelemetry) => void;
  setSystemFonts: (families: string[]) => void;
  setPreviewFps: (fps: number) => void;
  showToast: (msg: string) => void;

  addMediaAssets: (assets: MediaAsset[]) => void;
  removeMediaAsset: (mediaId: string) => void;
  updateMediaProxy: (
    mediaId: string,
    status: MediaAsset['proxyStatus'],
    progress: number,
    proxyPath: string | null
  ) => void;
  updateMediaCacheAssets: (
    mediaId: string,
    peaksFile: string | null,
    spriteFile: string | null,
    spriteMeta: MediaAsset['spriteMeta']
  ) => void;

  setCurrentTime: (t: number) => void;
  setPlaying: (playing: boolean, rate?: number) => void;
  shuttleStep: (dir: -1 | 0 | 1) => void;
  setInOut: (inSec: number | null, outSec: number | null) => void;
  toggleMagnetic: () => void;
  toggleSnap: () => void;
  setProxyMode: (mode: ProxyMode) => void;
  setPreviewScale: (scale: PreviewScale) => void;
  toggleSafeZones: () => void;
  toggleScopes: () => void;
  setAutosaveRecovery: (json: string | null) => void;
  setProjectName: (name: string) => void;
  markSaved: (savedRevision?: number) => void;
  markAutosaved: (savedRevision: number) => void;
  requestUnsavedConfirm: (actionLabel: string) => Promise<'save' | 'discard' | 'cancel'>;
  resolveUnsavedPrompt: (choice: 'save' | 'discard' | 'cancel') => void;
  setZoom: (pps: number, scrollLeftPx?: number) => void;
  setScrollLeft: (px: number) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setSequenceFormat: (width: number, height: number, fps?: number) => void;
  setBackgroundFill: (fill: BackgroundFillMode) => void;
  setCaptionStyle: (patch: Partial<CaptionStyleConfig>) => void;
  setCaptionPreset: (preset: CaptionPresetId) => void;
  setShowExportModal: (open: boolean) => void;
  setShowPublishModal: (open: boolean, videoPath?: string | null) => void;
  setShowShortcutsModal: (open: boolean) => void;
  setExportProgress: (ev: ExportProgressEvent | null) => void;
  selectClip: (clipId: string | null, additive?: boolean) => void;
  selectClips: (clipIds: string[]) => void;

  // Timeline Mutations (all push Undo history)
  appendMediaToTimeline: (mediaId: string, targetTrackId?: string, startSec?: number) => void;
  addTextClip: (
    preset: 'title' | 'lower-third' | 'minimal' | 'kinetic-pop' | 'typewriter',
    atTimeSec?: number
  ) => void;
  addGraphicClip: (template: GraphicTemplateKind, atTimeSec?: number) => void;
  addAdjustmentLayer: (atTimeSec?: number) => void;
  detachAudioFromClip: (clipId: string) => void;
  moveClip: (clipId: string, newStartSec: number, newTrackId?: string, commitHistory?: boolean) => void;
  moveClipsByDelta: (clipIds: string[], deltaSec: number) => void;
  slipClip: (clipId: string, deltaSec: number) => void;
  trimClip: (clipId: string, edge: 'left' | 'right', deltaSec: number, commitHistory?: boolean) => void;
  splitAtPlayhead: () => void;
  deleteSelectedClip: (ripple?: boolean) => void;
  updateClipProps: (clipId: string, patch: Partial<TimelineClip>, commitHistory?: boolean) => void;
  updateClipTransform: (clipId: string, patch: Partial<ClipTransform>, commitHistory?: boolean) => void;
  updateClipKenBurns: (clipId: string, patch: Partial<KenBurnsConfig> | null, commitHistory?: boolean) => void;
  updateClipColor: (clipId: string, patch: Partial<ColorGrade>, commitHistory?: boolean) => void;
  updateClipChromaKey: (clipId: string, patch: Partial<ChromaKeyConfig>, commitHistory?: boolean) => void;
  updateClipMask: (clipId: string, patch: Partial<MaskConfig>, commitHistory?: boolean) => void;
  updateClipAudioFx: (clipId: string, patch: Partial<AudioFxConfig>, commitHistory?: boolean) => void;
  updateClipText: (clipId: string, patch: Partial<TextOverlayStyle>, commitHistory?: boolean) => void;
  updateClipGraphic: (clipId: string, patch: Partial<GraphicConfig>, commitHistory?: boolean) => void;
  setClipTransition: (
    clipId: string,
    side: 'in' | 'out',
    tr: ClipTransition | null
  ) => void;
  toggleKeyframe: (clipId: string, prop: KeyframableProperty, easing?: EasingKind) => void;
  updateKeyframe: (clipId: string, prop: KeyframableProperty, kfId: string, patch: Partial<Keyframe>) => void;
  setKeyframeValueAt: (clipId: string, prop: KeyframableProperty, timeOffsetSec: number, value: number, easing?: EasingKind) => void;
  deleteKeyframe: (clipId: string, prop: KeyframableProperty, kfId: string) => void;
  updateClipModel3D: (clipId: string, patch: Partial<Model3DConfig>, commitHistory?: boolean) => void;
  setClipSpeedRamp: (clipId: string, points: SpeedRampPoint[], commitHistory?: boolean) => void;
  setClipAudioReactive: (clipId: string, bindings: AudioReactiveBinding[], commitHistory?: boolean) => void;
  setClipSubjectMatte: (clipId: string, mattePath: string | null) => void;
  applyMotionPresetToClip: (clipId: string, preset: MotionPreset) => void;
  rippleDeleteRange: (startSec: number, endSec: number) => void;
  groupSelectedIntoCompound: () => void;
  unpackCompoundClip: (clipId: string) => void;
  applyLiveTimelinePatch: (patch: {
    tracks?: Track[];
    clips?: TimelineClip[];
    captions?: CaptionCue[];
    markers?: TimelineMarker[];
    width?: number;
    height?: number;
    fps?: number;
    label?: string;
  }) => void;
  setCurveEditorOpen: (open: boolean, prop?: KeyframableProperty | 'speedRamp') => void;
  setMaskEditActive: (active: boolean) => void;
  setTrackPickerActive: (active: boolean) => void;
  setTrackInitBox: (box: { x: number; y: number; w: number; h: number } | null) => void;
  setTrackPreviewPath: (path: Array<{ t: number; u: number; v: number }> | null) => void;
  setTrackingBusy: (busy: boolean, status?: string | null) => void;
  applyMotionTrackKeyframes: (
    targetClipId: string,
    keyframesX: Keyframe[],
    keyframesY: Keyframe[],
    keyframesScale?: Keyframe[]
  ) => void;
  clearMotionTrackKeyframes: (targetClipId: string) => void;

  // Track controls
  updateTrack: (trackId: string, patch: Partial<Track>) => void;
  addTrack: (kind: Track['kind']) => void;

  // Markers & Captions
  addMarkerAtPlayhead: (label?: string) => void;
  removeMarker: (id: string) => void;
  setCaptions: (cues: CaptionCue[]) => void;
  addCaptionAtPlayhead: (text?: string) => void;
  updateCaption: (id: string, patch: Partial<CaptionCue>) => void;
  deleteCaption: (id: string) => void;

  // Undo/Redo, Clipboard & Persistence
  pushSnapshot: () => void;
  beginBatchEdit: () => void;
  endBatchEdit: () => void;
  compactMagneticV1: () => void;
  copySelectedClip: () => void;
  pasteClipAtPlayhead: () => void;
  duplicateSelectedClip: () => void;
  undo: () => void;
  redo: () => void;
  serializeProject: () => ProjectFile;
  loadProjectData: (proj: ProjectFile, path: string | null) => void;
  newProject: () => void;
}

function defaultTracks(): Track[] {
  return [
    { id: 't1', name: 'T1', kind: 'text', order: 2, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0 },
    { id: 'v2', name: 'V2', kind: 'video', order: 1, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0 },
    { id: 'v1', name: 'V1', kind: 'video', order: 0, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0 },
    { id: 'a1', name: 'A1', kind: 'audio', order: -1, muted: false, solo: false, hidden: false, locked: false, volume: 1, pan: 0 },
  ];
}

function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Enforces Final Cut / CapCut-style Magnetic Primary Storyline on V1:
 * Closes all gaps sequentially on V1 and shifts any clips linked to moved V1 clips.
 */
export function applyMagneticV1(clips: TimelineClip[]): TimelineClip[] {
  const v1 = clips
    .filter((c) => c.trackId === 'v1')
    .sort((a, b) => a.startSec - b.startSec);

  const deltaMap = new Map<string, number>();
  let cursor = 0;
  for (const clip of v1) {
    const newStart = cursor;
    const delta = newStart - clip.startSec;
    if (Math.abs(delta) > 1e-5) {
      deltaMap.set(clip.id, delta);
    }
    cursor = newStart + clip.durationSec;
  }

  if (deltaMap.size === 0) return clips;

  return clips.map((c) => {
    const direct = deltaMap.get(c.id);
    if (direct !== undefined) {
      return { ...c, startSec: Math.max(0, c.startSec + direct) };
    }
    if (c.linkedToClipId && deltaMap.has(c.linkedToClipId)) {
      const ld = deltaMap.get(c.linkedToClipId)!;
      return { ...c, startSec: Math.max(0, c.startSec + ld) };
    }
    return c;
  });
}

/**
 * Evaluates a keyframed transform property at a time offset relative to clip start.
 * Hyper-optimized zero-allocation O(log N) binary search for sorted keyframe arrays
 * (eliminates per-frame array cloning/sorting at 60 FPS on motion-tracked clips).
 */
export function evaluateKeyframedValue(
  clip: TimelineClip,
  prop: KeyframableProperty,
  localTimeSec: number
): number {
  const kfs = clip.keyframes[prop];
  let baseVal: number;
  if (prop === 'volume') {
    baseVal = clip.volume ?? 1;
  } else if (prop === 'pan') {
    baseVal = 0;
  } else if (prop === 'z') {
    baseVal = clip.transform.z ?? 0;
  } else if (prop === 'rotX') {
    baseVal = clip.transform.rotX ?? 0;
  } else if (prop === 'rotY') {
    baseVal = clip.transform.rotY ?? 0;
  } else {
    baseVal = clip.transform[prop];
  }
  if (!kfs || kfs.length === 0) return baseVal;
  const len = kfs.length;
  if (len === 1) return kfs[0].value;

  // Verify ascending order without allocating; only copy+sort if unsorted
  let isSorted = true;
  for (let i = 1; i < len; i++) {
    if (kfs[i].timeOffsetSec < kfs[i - 1].timeOffsetSec) {
      isSorted = false;
      break;
    }
  }
  const arr = isSorted ? kfs : [...kfs].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);

  if (localTimeSec <= arr[0].timeOffsetSec) return arr[0].value;
  if (localTimeSec >= arr[len - 1].timeOffsetSec) return arr[len - 1].value;

  // O(log N) binary search for interval [arr[lo], arr[lo + 1]]
  let lo = 0;
  let hi = len - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (localTimeSec < arr[mid].timeOffsetSec) {
      hi = mid - 1;
    } else if (localTimeSec > arr[mid + 1].timeOffsetSec) {
      lo = mid + 1;
    } else {
      lo = mid;
      break;
    }
  }

  const a = arr[lo];
  const b = arr[lo + 1];
  const span = Math.max(1e-5, b.timeOffsetSec - a.timeOffsetSec);
  const rawT = (localTimeSec - a.timeOffsetSec) / span;
  const t = evaluateEasing(rawT, b.easing, b.bezier);
  return a.value + (b.value - a.value) * t;
}

export function getTimelineDuration(clips: TimelineClip[], captions: CaptionCue[]): number {
  let maxT = 0;
  for (const c of clips) {
    maxT = Math.max(maxT, c.startSec + c.durationSec);
  }
  for (const cap of captions) {
    maxT = Math.max(maxT, cap.endSec);
  }
  return maxT;
}

function snapshotOf(s: EditorState): TimelineSnapshot {
  return {
    tracks: structuredClone(s.tracks),
    clips: structuredClone(s.clips),
    markers: structuredClone(s.markers),
    captions: structuredClone(s.captions),
  };
}

let toastTimer: number | null = null;

export const useEditorStore = create<EditorState>((set, get) => ({
  bootstrap: null,
  telemetry: null,
  systemFonts: [],
  previewFps: 0,

  projectName: 'Untitled 4K Edit',
  projectPath: null,
  projectWidth: 3840,
  projectHeight: 2160,
  projectFps: 30,
  backgroundFill: 'black',
  captionStyle: defaultCaptionStyle('clean-auto'),
  lastExportedPath: null,

  media: [],
  tracks: defaultTracks(),
  clips: [],
  markers: [],
  captions: [],

  selectedClipId: null,
  selectedClipIds: [],
  selectedTrackId: 'v1',
  currentTimeSec: 0,
  isPlaying: false,
  shuttleRate: 0,
  inPointSec: null,
  outPointSec: null,
  magneticEnabled: true,
  snapEnabled: true,
  proxyMode: 'auto',
  previewScale: 'auto',
  showSafeZones: false,
  showScopes: false,
  autosaveRecoveryJson: null,
  lastSavedRevision: 0,
  lastAutosavedRevision: 0,
  revision: 0,
  unsavedPrompt: null,

  pixelsPerSecond: 64,
  scrollLeftPx: 0,

  activeInspectorTab: 'transform',
  showExportModal: false,
  showPublishModal: false,
  showShortcutsModal: false,
  exportProgress: null,
  toastMessage: null,

  trackPickerActive: false,
  trackInitBox: null,
  trackPreviewPath: null,
  trackingBusy: false,
  trackingStatus: null,

  curveEditorOpen: false,
  curveEditorProp: 'scale',
  maskEditActive: false,

  past: [],
  future: [],
  pendingSnapshot: null,
  copiedClip: null,

  setBootstrap: (info) => set({ bootstrap: info }),
  setTelemetry: (t) => set({ telemetry: t }),
  setSystemFonts: (families) => set({ systemFonts: families }),
  setPreviewFps: (fps) => set({ previewFps: fps }),

  showToast: (msg) => {
    set({ toastMessage: msg });
    if (typeof window !== 'undefined') {
      if (toastTimer !== null) window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => set({ toastMessage: null }), 2800);
    }
  },

  addMediaAssets: (assets) =>
    set((s) => {
      const existingPaths = new Set(s.media.map((m) => m.path));
      const fresh = assets.filter((a) => !existingPaths.has(a.path));
      if (fresh.length === 0) return s;
      return { media: [...s.media, ...fresh], revision: s.revision + 1 };
    }),

  removeMediaAsset: (mediaId) =>
    set((s) => {
      const removedIds = new Set(s.clips.filter((c) => c.mediaId === mediaId).map((c) => c.id));
      const nextIds = s.selectedClipIds.filter((id) => !removedIds.has(id));
      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        revision: s.revision + 1,
        media: s.media.filter((m) => m.id !== mediaId),
        clips: s.clips.filter((c) => c.mediaId !== mediaId),
        selectedClipIds: nextIds,
        selectedClipId: nextIds[nextIds.length - 1] ?? null,
      };
    }),

  updateMediaProxy: (mediaId, status, progress, proxyPath) =>
    set((s) => ({
      media: s.media.map((m) =>
        m.id === mediaId
          ? { ...m, proxyStatus: status, proxyProgress: progress, proxyPath: proxyPath ?? m.proxyPath }
          : m
      ),
    })),

  updateMediaCacheAssets: (mediaId, peaksFile, spriteFile, spriteMeta) =>
    set((s) => ({
      media: s.media.map((m) =>
        m.id === mediaId
          ? {
              ...m,
              peaksFile: peaksFile ?? m.peaksFile,
              spriteFile: spriteFile ?? m.spriteFile,
              spriteMeta: spriteMeta ?? m.spriteMeta,
            }
          : m
      ),
    })),

  setCurrentTime: (t) => set({ currentTimeSec: Math.max(0, t) }),
  setPlaying: (playing, rate) =>
    set((s) => ({
      isPlaying: playing,
      shuttleRate: playing ? (rate ?? (s.shuttleRate === 0 ? 1 : s.shuttleRate)) : 0,
    })),

  shuttleStep: (dir) =>
    set((s) => {
      if (dir === 0) return { isPlaying: false, shuttleRate: 0 };
      const ladder = [-4, -2, -1, 0, 1, 2, 4];
      const curIdx = ladder.indexOf(s.shuttleRate);
      let nextRate: number = dir;
      if (curIdx !== -1) {
        if (dir > 0) {
          nextRate = s.shuttleRate <= 0 ? 1 : ladder[Math.min(ladder.length - 1, curIdx + 1)];
        } else {
          nextRate = s.shuttleRate >= 0 ? -1 : ladder[Math.max(0, curIdx - 1)];
        }
      }
      return { isPlaying: nextRate !== 0, shuttleRate: nextRate };
    }),

  setInOut: (inSec, outSec) => set({ inPointSec: inSec, outPointSec: outSec }),
  toggleMagnetic: () =>
    set((s) => {
      const next = !s.magneticEnabled;
      return {
        magneticEnabled: next,
        clips: next ? applyMagneticV1(s.clips) : s.clips,
      };
    }),
  toggleSnap: () => set((s) => ({ snapEnabled: !s.snapEnabled })),
  setProxyMode: (mode) => set({ proxyMode: mode }),
  setPreviewScale: (scale) => set({ previewScale: scale }),
  toggleSafeZones: () => set((s) => ({ showSafeZones: !s.showSafeZones })),
  toggleScopes: () => set((s) => ({ showScopes: !s.showScopes })),
  setAutosaveRecovery: (json) => set({ autosaveRecoveryJson: json }),
  setProjectName: (name) =>
    set((s) => ({
      projectName: name,
      revision: name === s.projectName ? s.revision : s.revision + 1,
    })),
  markSaved: (savedRevision) =>
    set((s) => {
      const rev = savedRevision !== undefined ? savedRevision : s.revision;
      return {
        lastSavedRevision: Math.max(s.lastSavedRevision, rev),
        lastAutosavedRevision: Math.max(s.lastAutosavedRevision, rev),
      };
    }),
  markAutosaved: (savedRevision) =>
    set((s) => ({
      lastAutosavedRevision: Math.max(s.lastAutosavedRevision, savedRevision),
    })),
  requestUnsavedConfirm: (actionLabel) =>
    new Promise<'save' | 'discard' | 'cancel'>((resolve) => {
      const existing = get().unsavedPrompt;
      if (existing) {
        existing.resolve('cancel');
      }
      set({ unsavedPrompt: { actionLabel, resolve } });
    }),
  resolveUnsavedPrompt: (choice) => {
    const prompt = get().unsavedPrompt;
    set({ unsavedPrompt: null });
    prompt?.resolve(choice);
  },
  setZoom: (pps, scrollLeftPx) =>
    set((s) => ({
      pixelsPerSecond: Math.max(8, Math.min(480, pps)),
      scrollLeftPx: scrollLeftPx !== undefined ? Math.max(0, scrollLeftPx) : s.scrollLeftPx,
    })),
  setScrollLeft: (px) => set({ scrollLeftPx: Math.max(0, px) }),
  setInspectorTab: (tab) => set({ activeInspectorTab: tab }),
  setSequenceFormat: (width, height, fps) =>
    set((s) => ({
      projectWidth: width,
      projectHeight: height,
      projectFps: fps ?? s.projectFps,
      revision: s.revision + 1,
    })),
  setBackgroundFill: (fill) => set((s) => ({ backgroundFill: fill, revision: s.revision + 1 })),
  setCaptionStyle: (patch) =>
    set((s) => ({
      captionStyle: { ...s.captionStyle, ...patch },
      revision: s.revision + 1,
    })),
  setCaptionPreset: (preset) =>
    set((s) => ({
      captionStyle: { ...defaultCaptionStyle(preset), yPosition: s.captionStyle.yPosition },
      revision: s.revision + 1,
    })),
  setShowExportModal: (open) => set({ showExportModal: open }),
  setShowPublishModal: (open, videoPath) =>
    set((s) => ({
      showPublishModal: open,
      lastExportedPath: videoPath !== undefined ? videoPath : s.lastExportedPath,
    })),
  setShowShortcutsModal: (open) => set({ showShortcutsModal: open }),
  setExportProgress: (ev) => set({ exportProgress: ev }),
  selectClip: (clipId, additive = false) =>
    set((s) => {
      if (!clipId) {
        return {
          selectedClipId: null,
          selectedClipIds: [],
          trackPickerActive: false,
          trackPreviewPath: null,
        };
      }
      const clip = s.clips.find((c) => c.id === clipId);
      let tab = s.activeInspectorTab;
      if (clip?.kind === 'text' || clip?.kind === 'graphic') tab = 'text';
      else if (clip?.kind === 'audio') tab = 'audio';
      else if (clip?.kind === 'adjustment') tab = 'color';

      if (additive) {
        const exists = s.selectedClipIds.includes(clipId);
        const nextIds = exists
          ? s.selectedClipIds.filter((id) => id !== clipId)
          : [...s.selectedClipIds, clipId];
        return {
          selectedClipIds: nextIds,
          selectedClipId: nextIds[nextIds.length - 1] ?? null,
          activeInspectorTab: tab,
          trackPickerActive: false,
        };
      }
      const switched = s.selectedClipId !== clipId;
      return {
        selectedClipId: clipId,
        selectedClipIds: [clipId],
        activeInspectorTab: tab,
        trackPickerActive: switched ? false : s.trackPickerActive,
        trackPreviewPath: switched ? null : s.trackPreviewPath,
      };
    }),
  selectClips: (clipIds) =>
    set((s) => {
      const uniq = Array.from(new Set(clipIds));
      return {
        selectedClipIds: uniq,
        selectedClipId: uniq[uniq.length - 1] ?? null,
        activeInspectorTab: s.activeInspectorTab,
      };
    }),

  pushSnapshot: () =>
    set((s) => {
      const snap = snapshotOf(s);
      const prev = s.past[s.past.length - 1];
      if (prev && JSON.stringify(prev) === JSON.stringify(snap)) {
        return s;
      }
      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snap],
        future: [],
      };
    }),

  beginBatchEdit: () =>
    set((s) => ({
      pendingSnapshot: s.pendingSnapshot ?? snapshotOf(s),
    })),

  endBatchEdit: () =>
    set((s) => {
      const pending = s.pendingSnapshot;
      if (!pending) return s;
      const cur = snapshotOf(s);
      if (JSON.stringify(pending) === JSON.stringify(cur)) {
        return { pendingSnapshot: null };
      }
      return {
        pendingSnapshot: null,
        past: [...s.past.slice(-(MAX_HISTORY - 1)), pending],
        future: [],
        revision: s.revision + 1,
      };
    }),

  compactMagneticV1: () =>
    set((s) => ({
      clips: s.magneticEnabled ? applyMagneticV1(s.clips) : s.clips,
    })),

  copySelectedClip: () => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip) return;
    set({ copiedClip: structuredClone(clip) });
    s.showToast(`Copied "${clip.name}"`);
  },

  pasteClipAtPlayhead: () => {
    const s = get();
    if (!s.copiedClip) return;
    const pasted: TimelineClip = {
      ...structuredClone(s.copiedClip),
      id: uid('clip'),
      startSec: Math.max(0, s.currentTimeSec),
      linkedToClipId: null,
    };
    const nextClips = [...s.clips, pasted];
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.magneticEnabled && pasted.trackId === 'v1' ? applyMagneticV1(nextClips) : nextClips,
      selectedClipId: pasted.id,
      selectedClipIds: [pasted.id],
    });
    s.showToast(`Pasted "${pasted.name}"`);
  },

  duplicateSelectedClip: () => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip) return;
    const dup: TimelineClip = {
      ...structuredClone(clip),
      id: uid('clip'),
      startSec: clip.startSec + clip.durationSec,
      linkedToClipId: null,
    };
    const nextClips = [...s.clips, dup];
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.magneticEnabled && dup.trackId === 'v1' ? applyMagneticV1(nextClips) : nextClips,
      selectedClipId: dup.id,
      selectedClipIds: [dup.id],
    });
    s.showToast(`Duplicated "${dup.name}"`);
  },

  appendMediaToTimeline: (mediaId, targetTrackId, startSec) => {
    const s = get();
    const asset = s.media.find((m) => m.id === mediaId);
    if (!asset) return;

    const hasV2 = s.tracks.some((t) => t.id === 'v2');
    const trackId =
      targetTrackId ??
      (asset.mediaType === 'audio'
        ? 'a1'
        : asset.mediaType === 'model3d' && hasV2
          ? 'v2'
          : 'v1');
    const trackClips = s.clips.filter((c) => c.trackId === trackId);
    const tail = trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0);
    const insertStart = startSec !== undefined ? Math.max(0, startSec) : tail;

    // Auto-match sequence resolution/fps on first video clip
    const isFirstVideo = s.clips.filter((c) => c.kind === 'video').length === 0 && asset.mediaType === 'video';

    const isImageOr3D = asset.mediaType === 'image' || asset.mediaType === 'model3d';
    const modelCfg =
      asset.mediaType === 'model3d'
        ? {
            ...defaultModel3DConfig(),
            animationName: asset.modelAnimations?.[0] ?? null,
          }
        : null;
    const newClip: TimelineClip = {
      id: uid('clip'),
      trackId,
      mediaId: asset.id,
      kind: asset.mediaType,
      name: asset.name,
      startSec: insertStart,
      durationSec: Math.max(0.25, asset.durationSec || 5),
      sourceInSec: 0,
      sourceDurationSec: isImageOr3D ? 86400 : Math.max(0.25, asset.durationSec),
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
      model3d: modelCfg,
    };

    const nextClips = [...s.clips, newClip];
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.magneticEnabled ? applyMagneticV1(nextClips) : nextClips,
      selectedClipId: newClip.id,
      selectedClipIds: [newClip.id],
      projectWidth: isFirstVideo && asset.width > 0 ? asset.width : s.projectWidth,
      projectHeight: isFirstVideo && asset.height > 0 ? asset.height : s.projectHeight,
      projectFps: isFirstVideo && asset.fps > 0 ? Math.round(asset.fps) : s.projectFps,
    });
  },

  addTextClip: (preset, atTimeSec) => {
    const s = get();
    let t = Math.max(0, atTimeSec ?? s.currentTimeSec);
    // Avoid invisible stacking when clicking multiple title presets at the same playhead
    const t1Clips = s.clips
      .filter((c) => c.trackId === 't1')
      .sort((a, b) => a.startSec - b.startSec);
    for (const existing of t1Clips) {
      if (t >= existing.startSec - 0.05 && t < existing.startSec + existing.durationSec - 0.05) {
        t = existing.startSec + existing.durationSec;
      }
    }
    const style = defaultTextStyle(
      preset === 'lower-third'
        ? 'SPEAKER NAME — Director'
        : preset === 'minimal'
          ? 'Chapter 01'
          : preset === 'kinetic-pop'
            ? 'BOOM! BIG MOMENT'
            : preset === 'typewriter'
              ? 'SCENE 01 // TOKYO 4K'
              : 'VEKTOR STUDIO'
    );
    if (preset === 'lower-third') {
      style.fontFamily = 'Segoe UI';
      style.fontSize = 34;
      style.x = 0.08;
      style.y = 0.84;
      style.bgColor = '#FF5436';
      style.bgOpacity = 0.9;
      style.align = 'left';
      style.animationIn = 'slide-right';
      style.animationOut = 'slide-left';
      style.animationDurationSec = 0.45;
    } else if (preset === 'minimal') {
      style.fontFamily = 'Georgia';
      style.fontSize = 46;
      style.x = 0.5;
      style.y = 0.5;
      style.bgOpacity = 0;
      style.italic = true;
      style.bold = false;
      style.animationIn = 'cinematic-reveal';
      style.animationOut = 'fade';
      style.animationDurationSec = 0.8;
    } else if (preset === 'kinetic-pop') {
      style.fontFamily = 'Impact';
      style.fontSize = 72;
      style.x = 0.5;
      style.y = 0.5;
      style.color = '#FBBF24';
      style.strokeColor = '#0A0C10';
      style.strokeWidth = 5;
      style.bgOpacity = 0;
      style.animationIn = 'pop';
      style.animationOut = 'zoom-in';
      style.animationDurationSec = 0.45;
    } else if (preset === 'typewriter') {
      style.fontFamily = 'Consolas';
      style.fontSize = 38;
      style.x = 0.5;
      style.y = 0.78;
      style.color = '#22D3EE';
      style.bgColor = '#080A0E';
      style.bgOpacity = 0.82;
      style.animationIn = 'typewriter';
      style.animationOut = 'fade';
      style.animationDurationSec = 1.1;
    } else {
      style.fontFamily = 'Bahnschrift';
      style.fontSize = 62;
      style.letterSpacing = 4;
      style.bgOpacity = 0.45;
      style.animationIn = 'cinematic-reveal';
      style.animationOut = 'fade';
      style.animationDurationSec = 0.7;
    }

    const newClip: TimelineClip = {
      id: uid('txt'),
      trackId: 't1',
      mediaId: null,
      kind: 'text',
      name: style.content.slice(0, 24),
      startSec: Math.max(0, t),
      durationSec: 4.0,
      sourceInSec: 0,
      sourceDurationSec: 600,
      speed: 1,
      volume: 1,
      muted: true,
      fadeInSec: 0,
      fadeOutSec: 0,
      linkedToClipId: null,
      transform: defaultTransform(),
      color: defaultColorGrade(),
      keyframes: {},
      transitionIn: null,
      transitionOut: null,
      text: style,
    };

    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: [...s.clips, newClip],
      selectedClipId: newClip.id,
      selectedClipIds: [newClip.id],
      activeInspectorTab: 'text',
    });
  },

  addGraphicClip: (template, atTimeSec) => {
    const s = get();
    const t = Math.max(0, atTimeSec ?? s.currentTimeSec);
    const gfx =
      template === 'pill-badge'
        ? defaultPillGraphic()
        : template === 'freeze-callout'
          ? defaultCalloutGraphic()
          : template === 'lower-third-pill'
            ? defaultLowerThirdGraphic()
            : defaultDividerGraphic();
    const label =
      template === 'pill-badge'
        ? 'Hook Pill'
        : template === 'freeze-callout'
          ? 'Freeze Callout'
          : template === 'lower-third-pill'
            ? 'Lower-Third Pill'
            : 'Seam Divider';
    const topVideoTrack =
      [...s.tracks]
        .filter((tr) => tr.kind === 'video')
        .sort((a, b) => b.order - a.order)[0]?.id ?? 'v2';

    const newClip: TimelineClip = {
      id: uid('gfx'),
      trackId: topVideoTrack,
      mediaId: null,
      kind: 'graphic',
      name: label,
      startSec: t,
      durationSec: template === 'seam-divider' ? Math.max(5.0, getTimelineDuration(s.clips, s.captions)) : 3.0,
      sourceInSec: 0,
      sourceDurationSec: 3600,
      speed: 1,
      volume: 1,
      muted: true,
      fadeInSec: 0,
      fadeOutSec: 0,
      linkedToClipId: null,
      transform: defaultTransform(),
      color: defaultColorGrade(),
      keyframes: {},
      transitionIn: null,
      transitionOut: null,
      text: null,
      graphic: gfx,
    };

    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: [...s.clips, newClip],
      selectedClipId: newClip.id,
      selectedClipIds: [newClip.id],
      activeInspectorTab: 'text',
    });
    s.showToast(`Added ${label}`);
  },

  addAdjustmentLayer: (atTimeSec) => {
    const s = get();
    const t = Math.max(0, atTimeSec ?? s.currentTimeSec);
    const v2 = s.tracks.find((tr) => tr.kind === 'video' && tr.id !== 'v1')?.id ?? 'v2';
    const newClip: TimelineClip = {
      id: uid('adj'),
      trackId: v2,
      mediaId: null,
      kind: 'adjustment',
      name: 'Adjustment Layer',
      startSec: t,
      durationSec: 5.0,
      sourceInSec: 0,
      sourceDurationSec: 3600,
      speed: 1,
      volume: 1,
      muted: true,
      fadeInSec: 0,
      fadeOutSec: 0,
      linkedToClipId: null,
      transform: defaultTransform(),
      color: defaultColorGrade(),
      keyframes: {},
      chromaKey: defaultChromaKey(),
      mask: defaultMask(),
      audioFx: defaultAudioFx(),
      transitionIn: null,
      transitionOut: null,
      text: null,
    };
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: [...s.clips, newClip],
      selectedClipId: newClip.id,
      selectedClipIds: [newClip.id],
      activeInspectorTab: 'color',
    });
    s.showToast('Added Adjustment Layer on V2');
  },

  detachAudioFromClip: (clipId) => {
    const s = get();
    const clip = s.clips.find((c) => c.id === clipId);
    if (!clip || clip.kind !== 'video' || !clip.mediaId) return;
    const asset = s.media.find((m) => m.id === clip.mediaId);
    if (!asset?.hasAudio) {
      s.showToast('Clip has no audio stream');
      return;
    }
    const audioTrackId = s.tracks.find((tr) => tr.kind === 'audio')?.id ?? 'a1';
    const detached: TimelineClip = {
      id: uid('aud'),
      trackId: audioTrackId,
      mediaId: clip.mediaId,
      kind: 'audio',
      name: `${clip.name} (Audio)`,
      startSec: clip.startSec,
      durationSec: clip.durationSec,
      sourceInSec: clip.sourceInSec,
      sourceDurationSec: clip.sourceDurationSec,
      speed: clip.speed,
      volume: clip.volume,
      muted: false,
      fadeInSec: clip.fadeInSec,
      fadeOutSec: clip.fadeOutSec,
      linkedToClipId: null,
      transform: defaultTransform(),
      color: defaultColorGrade(),
      keyframes: {},
      audioFx: clip.audioFx ? structuredClone(clip.audioFx) : defaultAudioFx(),
      transitionIn: null,
      transitionOut: null,
      text: null,
    };
    const nextClips = s.clips.map((c) => (c.id === clip.id ? { ...c, muted: true } : c));
    nextClips.push(detached);
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: nextClips,
      selectedClipId: detached.id,
      selectedClipIds: [detached.id],
      activeInspectorTab: 'audio',
    });
    s.showToast('Detached audio to A1 (J/L-cut ready)');
  },

  moveClipsByDelta: (clipIds, deltaSec) =>
    set((s) => {
      if (clipIds.length === 0 || Math.abs(deltaSec) < 1e-6) return s;
      const idSet = new Set(clipIds);
      // Clamp delta so no selected clip goes below t=0
      let minStart = Infinity;
      for (const c of s.clips) {
        if (idSet.has(c.id)) minStart = Math.min(minStart, c.startSec);
      }
      const clampedDelta = Math.max(-minStart, deltaSec);
      return {
        clips: s.clips.map((c) =>
          idSet.has(c.id) ? { ...c, startSec: Math.max(0, c.startSec + clampedDelta) } : c
        ),
      };
    }),

  slipClip: (clipId, deltaSec) =>
    set((s) => {
      const clip = s.clips.find((c) => c.id === clipId);
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) return s;
      const maxIn = Math.max(0, clip.sourceDurationSec - clip.durationSec * clip.speed);
      const nextIn = Math.max(0, Math.min(maxIn, clip.sourceInSec + deltaSec * clip.speed));
      return {
        clips: s.clips.map((c) => (c.id === clipId ? { ...c, sourceInSec: nextIn } : c)),
      };
    }),

  moveClip: (clipId, newStartSec, newTrackId, commitHistory = false) =>
    set((s) => {
      const target = s.clips.find((c) => c.id === clipId);
      if (!target) return s;
      const track = s.tracks.find((t) => t.id === (newTrackId ?? target.trackId));
      if (track?.locked) return s;

      const clampedStart = Math.max(0, newStartSec);
      const delta = clampedStart - target.startSec;

      let updated = s.clips.map((c) => {
        if (c.id === clipId) {
          return { ...c, startSec: clampedStart, trackId: newTrackId ?? c.trackId };
        }
        if (c.linkedToClipId === clipId) {
          return { ...c, startSec: Math.max(0, c.startSec + delta) };
        }
        return c;
      });

      if (s.magneticEnabled && (newTrackId ?? target.trackId) === 'v1' && commitHistory) {
        updated = applyMagneticV1(updated);
      }

      return {
        past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
        future: commitHistory ? [] : s.future,
        clips: updated,
      };
    }),

  trimClip: (clipId, edge, deltaSec, commitHistory = false) =>
    set((s) => {
      const clip = s.clips.find((c) => c.id === clipId);
      if (!clip) return s;
      const track = s.tracks.find((t) => t.id === clip.trackId);
      if (track?.locked) return s;

      const minDur = 0.1;
      let nextStart = clip.startSec;
      let nextDur = clip.durationSec;
      let nextIn = clip.sourceInSec;

      if (edge === 'left') {
        const maxDelta = clip.durationSec - minDur;
        const minDelta =
          clip.kind === 'video' || clip.kind === 'audio'
            ? -Math.min(clip.startSec, clip.sourceInSec / clip.speed)
            : -clip.startSec;
        const clamped = Math.max(minDelta, Math.min(maxDelta, deltaSec));
        nextStart = clip.startSec + clamped;
        nextDur = clip.durationSec - clamped;
        if (clip.kind === 'video' || clip.kind === 'audio') {
          nextIn = Math.max(0, clip.sourceInSec + clamped * clip.speed);
        }
      } else {
        const maxSourceDur =
          clip.kind === 'video' || clip.kind === 'audio'
            ? (clip.sourceDurationSec - clip.sourceInSec) / clip.speed
            : 86400;
        nextDur = Math.max(minDur, Math.min(maxSourceDur, clip.durationSec + deltaSec));
      }

      let updated = s.clips.map((c) =>
        c.id === clipId
          ? { ...c, startSec: nextStart, durationSec: nextDur, sourceInSec: nextIn }
          : c
      );

      if (s.magneticEnabled && clip.trackId === 'v1' && commitHistory) {
        updated = applyMagneticV1(updated);
      }

      return {
        past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
        future: commitHistory ? [] : s.future,
        clips: updated,
      };
    }),

  splitAtPlayhead: () => {
    const s = get();
    const t = s.currentTimeSec;
    const candidates =
      s.selectedClipIds.length > 0
        ? s.clips.filter((c) => s.selectedClipIds.includes(c.id))
        : s.selectedClipId
          ? s.clips.filter((c) => c.id === s.selectedClipId)
          : s.clips;

    const toSplit = candidates.filter(
      (c) => t > c.startSec + 0.05 && t < c.startSec + c.durationSec - 0.05
    );
    if (toSplit.length === 0) return;

    const splitIds = new Set(toSplit.map((c) => c.id));
    const nextClips: TimelineClip[] = [];
    let lastCreatedId: string | null = null;

    for (const clip of s.clips) {
      if (!splitIds.has(clip.id)) {
        nextClips.push(clip);
        continue;
      }
      const leftDur = t - clip.startSec;
      const rightDur = clip.durationSec - leftDur;

      const leftClip: TimelineClip = {
        ...clip,
        durationSec: leftDur,
        transitionOut: null,
        fadeOutSec: Math.min(clip.fadeOutSec, leftDur * 0.5),
      };
      const rightId = uid('clip');
      lastCreatedId = rightId;
      const rightClip: TimelineClip = {
        ...structuredClone(clip),
        id: rightId,
        startSec: t,
        durationSec: rightDur,
        sourceInSec: clip.sourceInSec + leftDur * clip.speed,
        transitionIn: null,
        fadeInSec: Math.min(clip.fadeInSec, rightDur * 0.5),
      };
      nextClips.push(leftClip, rightClip);
    }

    const nextSelected = lastCreatedId ?? s.selectedClipId;
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: nextClips,
      selectedClipId: nextSelected,
      selectedClipIds: nextSelected ? [nextSelected] : [],
    });
  },

  deleteSelectedClip: (ripple) => {
    const s = get();
    const ids =
      s.selectedClipIds.length > 0
        ? s.selectedClipIds
        : s.selectedClipId
          ? [s.selectedClipId]
          : [];
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const targets = s.clips.filter((c) => idSet.has(c.id));
    if (targets.length === 0) return;

    let next = s.clips.filter(
      (c) => !idSet.has(c.id) && (!c.linkedToClipId || !idSet.has(c.linkedToClipId))
    );

    const anyV1 = targets.some((t) => t.trackId === 'v1');
    const shouldRipple = ripple ?? (s.magneticEnabled && anyV1);

    if (shouldRipple) {
      if (anyV1) {
        next = applyMagneticV1(next);
      } else if (targets.length === 1) {
        const target = targets[0];
        next = next.map((c) =>
          c.trackId === target.trackId && c.startSec > target.startSec
            ? { ...c, startSec: Math.max(0, c.startSec - target.durationSec) }
            : c
        );
      }
    }

    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: next,
      selectedClipId: null,
      selectedClipIds: [],
    });
  },

  updateClipProps: (clipId, patch, commitHistory = false) =>
    set((s) => {
      let updated = s.clips.map((c) => {
        if (c.id !== clipId) return c;
        const next = { ...c, ...patch };
        // If speed changes, rescale clip duration proportionally to keep same source segment
        if (patch.speed !== undefined && Math.abs(patch.speed - c.speed) > 1e-4) {
          const sourceSpan = c.durationSec * c.speed;
          next.durationSec = Math.max(0.1, sourceSpan / patch.speed);
        }
        return next;
      });
      if (s.magneticEnabled && patch.speed !== undefined) {
        updated = applyMagneticV1(updated);
      }
      return {
        past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
        future: commitHistory ? [] : s.future,
        clips: updated,
      };
    }),

  updateClipTransform: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        const nextTransform = { ...c.transform, ...patch };
        // If a modified property already has keyframes, update/insert keyframe at playhead
        const nextKfs = { ...c.keyframes };
        const localT = Math.max(0, Math.min(c.durationSec, s.currentTimeSec - c.startSec));
        for (const prop of ['x', 'y', 'z', 'scale', 'rotation', 'rotX', 'rotY', 'opacity'] as const) {
          const val = patch[prop];
          if (val !== undefined && nextKfs[prop] && nextKfs[prop]!.length > 0) {
            const list = [...nextKfs[prop]!];
            const existingIdx = list.findIndex((k) => Math.abs(k.timeOffsetSec - localT) < 0.05);
            if (existingIdx >= 0) {
              list[existingIdx] = { ...list[existingIdx], value: val };
            } else {
              list.push({ id: uid('kf'), timeOffsetSec: localT, value: val, easing: 'easeInOut' });
            }
            nextKfs[prop] = list;
          }
        }
        return { ...c, transform: nextTransform, keyframes: nextKfs };
      }),
    })),

  updateClipKenBurns: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        if (patch === null) return { ...c, kenBurns: null };
        const base: KenBurnsConfig = c.kenBurns ?? {
          enabled: true,
          startScale: 1.0,
          endScale: 1.05,
          panX: 0,
          panY: 0,
          easing: 'linear',
        };
        return { ...c, kenBurns: { ...base, ...patch } };
      }),
    })),

  updateClipColor: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) =>
        c.id === clipId ? { ...c, color: { ...c.color, ...patch } } : c
      ),
    })),

  updateClipChromaKey: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) =>
        c.id === clipId
          ? { ...c, chromaKey: { ...(c.chromaKey ?? defaultChromaKey()), ...patch } }
          : c
      ),
    })),

  updateClipMask: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) =>
        c.id === clipId
          ? { ...c, mask: { ...(c.mask ?? defaultMask()), ...patch } }
          : c
      ),
    })),

  updateClipAudioFx: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) =>
        c.id === clipId
          ? { ...c, audioFx: { ...(c.audioFx ?? defaultAudioFx()), ...patch } }
          : c
      ),
    })),

  updateClipText: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId || !c.text) return c;
        const nextText = { ...c.text, ...patch };
        return {
          ...c,
          name: patch.content ? patch.content.slice(0, 24) : c.name,
          text: nextText,
        };
      }),
    })),

  updateClipGraphic: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId || !c.graphic) return c;
        return {
          ...c,
          graphic: {
            ...c.graphic,
            ...patch,
            pill: patch.pill !== undefined ? patch.pill : c.graphic.pill,
            callout: patch.callout !== undefined ? patch.callout : c.graphic.callout,
            divider: patch.divider !== undefined ? patch.divider : c.graphic.divider,
            lowerThird: patch.lowerThird !== undefined ? patch.lowerThird : c.graphic.lowerThird,
          },
        };
      }),
    })),

  setClipTransition: (clipId, side, tr) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      clips: s.clips.map((c) =>
        c.id === clipId
          ? side === 'in'
            ? { ...c, transitionIn: tr }
            : { ...c, transitionOut: tr }
          : c
      ),
    })),

  toggleKeyframe: (clipId, prop, easing = 'easeInOut') =>
    set((s) => {
      const clip = s.clips.find((c) => c.id === clipId);
      if (!clip) return s;
      const localT = Math.max(0, Math.min(clip.durationSec, s.currentTimeSec - clip.startSec));
      const existing = clip.keyframes[prop] ?? [];
      const nearIdx = existing.findIndex((k) => Math.abs(k.timeOffsetSec - localT) < 0.06);

      const nextList =
        nearIdx >= 0
          ? existing.filter((_, idx) => idx !== nearIdx)
          : [
              ...existing,
              {
                id: uid('kf'),
                timeOffsetSec: localT,
                value: evaluateKeyframedValue(clip, prop, localT),
                easing,
              },
            ];

      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        revision: s.revision + 1,
        clips: s.clips.map((c) =>
          c.id === clipId
            ? { ...c, keyframes: { ...c.keyframes, [prop]: nextList } }
            : c
        ),
      };
    }),

  updateKeyframe: (clipId, prop, kfId, patch) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        const list = (c.keyframes[prop] ?? [])
          .map((k) => (k.id === kfId ? { ...k, ...patch } : k))
          .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
        return { ...c, keyframes: { ...c.keyframes, [prop]: list } };
      }),
    })),

  setKeyframeValueAt: (clipId, prop, timeOffsetSec, value, easing = 'easeInOut') =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        const clampedT = Math.max(0, Math.min(c.durationSec, timeOffsetSec));
        const list = [...(c.keyframes[prop] ?? [])];
        const idx = list.findIndex((k) => Math.abs(k.timeOffsetSec - clampedT) < 0.05);
        if (idx >= 0) {
          list[idx] = { ...list[idx], value, easing };
        } else {
          list.push({ id: uid('kf'), timeOffsetSec: clampedT, value, easing });
        }
        list.sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
        return { ...c, keyframes: { ...c.keyframes, [prop]: list } };
      }),
    })),

  deleteKeyframe: (clipId, prop, kfId) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        const list = (c.keyframes[prop] ?? []).filter((k) => k.id !== kfId);
        return { ...c, keyframes: { ...c.keyframes, [prop]: list } };
      }),
    })),

  updateClipModel3D: (clipId, patch, commitHistory = false) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: commitHistory ? s.revision + 1 : s.revision,
      clips: s.clips.map((c) =>
        c.id === clipId
          ? { ...c, model3d: { ...(c.model3d ?? defaultModel3DConfig()), ...patch } }
          : c
      ),
    })),

  setClipSpeedRamp: (clipId, points, commitHistory = true) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: s.revision + 1,
      clips: s.clips.map((c) =>
        c.id === clipId
          ? { ...c, speedRamp: [...points].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec) }
          : c
      ),
    })),

  setClipAudioReactive: (clipId, bindings, commitHistory = true) =>
    set((s) => ({
      past: commitHistory ? [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)] : s.past,
      future: commitHistory ? [] : s.future,
      revision: s.revision + 1,
      clips: s.clips.map((c) => (c.id === clipId ? { ...c, audioReactive: bindings } : c)),
    })),

  setClipSubjectMatte: (clipId, mattePath) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.clips.map((c) =>
        c.id === clipId ? { ...c, subjectMattePath: mattePath } : c
      ),
    })),

  applyMotionPresetToClip: (clipId, preset) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        return {
          ...c,
          transform: preset.transform ? { ...c.transform, ...preset.transform } : c.transform,
          color: preset.color ? { ...c.color, ...preset.color } : c.color,
          keyframes: preset.keyframes
            ? { ...c.keyframes, ...preset.keyframes }
            : c.keyframes,
          effects: preset.effects ? [...(c.effects ?? []), ...preset.effects] : c.effects,
          model3d: preset.model3d ? { ...(c.model3d ?? defaultModel3DConfig()), ...preset.model3d } : c.model3d,
        };
      }),
    })),

  rippleDeleteRange: (rawStart, rawEnd) =>
    set((s) => {
      const startSec = Math.max(0, Math.min(rawStart, rawEnd));
      const endSec = Math.max(startSec, Math.max(rawStart, rawEnd));
      const cutDur = endSec - startSec;
      if (cutDur < 0.03) return s;

      const nextClips: TimelineClip[] = [];
      for (const c of s.clips) {
        const cStart = c.startSec;
        const cEnd = c.startSec + c.durationSec;
        if (cEnd <= startSec) {
          nextClips.push(c);
        } else if (cStart >= endSec) {
          nextClips.push({ ...c, startSec: Math.max(0, cStart - cutDur) });
        } else if (cStart >= startSec && cEnd <= endSec) {
          // Completely inside cut range -> drop
        } else if (cStart < startSec && cEnd > endSec) {
          // Straddles cut range -> split into left + shifted right
          const leftDur = startSec - cStart;
          const rightDur = cEnd - endSec;
          const rightSourceAdvance = (endSec - cStart) * Math.max(0.05, c.speed || 1);
          if (leftDur >= 0.04) {
            nextClips.push({ ...c, durationSec: leftDur });
          }
          if (rightDur >= 0.04) {
            nextClips.push({
              ...c,
              id: uid('clip'),
              startSec: startSec,
              durationSec: rightDur,
              sourceInSec: c.sourceInSec + rightSourceAdvance,
            });
          }
        } else if (cStart < startSec && cEnd > startSec) {
          // Overlaps left boundary
          const leftDur = startSec - cStart;
          if (leftDur >= 0.04) {
            nextClips.push({ ...c, durationSec: leftDur });
          }
        } else {
          // Overlaps right boundary
          const trimLeft = endSec - cStart;
          const remDur = cEnd - endSec;
          if (remDur >= 0.04) {
            nextClips.push({
              ...c,
              startSec: startSec,
              durationSec: remDur,
              sourceInSec: c.sourceInSec + trimLeft * Math.max(0.05, c.speed || 1),
            });
          }
        }
      }

      // Shift captions & prune words inside deleted span
      const nextCaptions: CaptionCue[] = [];
      for (const cue of s.captions) {
        if (cue.endSec <= startSec) {
          nextCaptions.push(cue);
        } else if (cue.startSec >= endSec) {
          nextCaptions.push({
            ...cue,
            startSec: Math.max(0, cue.startSec - cutDur),
            endSec: Math.max(0, cue.endSec - cutDur),
            words: cue.words?.map((w) => ({
              ...w,
              startSec: Math.max(0, w.startSec - cutDur),
              endSec: Math.max(0, w.endSec - cutDur),
            })),
          });
        } else {
          const keptWords = (cue.words ?? [])
            .filter((w) => w.endSec <= startSec + 0.02 || w.startSec >= endSec - 0.02)
            .map((w) =>
              w.startSec >= endSec - 0.02
                ? {
                    ...w,
                    startSec: Math.max(0, w.startSec - cutDur),
                    endSec: Math.max(0, w.endSec - cutDur),
                  }
                : w
            );
          if (keptWords.length > 0) {
            nextCaptions.push({
              ...cue,
              startSec: keptWords[0].startSec,
              endSec: keptWords[keptWords.length - 1].endSec,
              text: keptWords.map((w) => w.word).join(' '),
              words: keptWords,
            });
          }
        }
      }

      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        revision: s.revision + 1,
        clips: s.magneticEnabled ? applyMagneticV1(nextClips) : nextClips,
        captions: nextCaptions,
        currentTimeSec: Math.min(s.currentTimeSec, startSec),
      };
    }),

  groupSelectedIntoCompound: () => {
    const s = get();
    const ids = new Set(
      s.selectedClipIds.length > 0
        ? s.selectedClipIds
        : s.selectedClipId
          ? [s.selectedClipId]
          : []
    );
    const selected = s.clips.filter((c) => ids.has(c.id));
    if (selected.length < 2) {
      s.showToast('Select 2 or more clips to create a Compound Clip');
      return;
    }
    const minStart = Math.min(...selected.map((c) => c.startSec));
    const maxEnd = Math.max(...selected.map((c) => c.startSec + c.durationSec));
    const primaryTrack = selected.find((c) => c.trackId === 'v1')?.trackId ?? selected[0].trackId;
    const nestedClips = selected.map((c) => ({
      ...c,
      startSec: Math.max(0, c.startSec - minStart),
    }));
    const usedTrackIds = new Set(selected.map((c) => c.trackId));
    const nestedTracks = s.tracks.filter((t) => usedTrackIds.has(t.id));

    const compound: TimelineClip = {
      id: uid('compound'),
      trackId: primaryTrack,
      mediaId: null,
      kind: 'compound',
      name: `Compound (${selected.length} clips)`,
      startSec: minStart,
      durationSec: Math.max(0.1, maxEnd - minStart),
      sourceInSec: 0,
      sourceDurationSec: Math.max(0.1, maxEnd - minStart),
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
      compoundClips: nestedClips,
      compoundTracks: nestedTracks,
    };

    const nextClips = [...s.clips.filter((c) => !ids.has(c.id)), compound];
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: nextClips,
      selectedClipId: compound.id,
      selectedClipIds: [compound.id],
    });
    s.showToast(`Created ${compound.name}`);
  },

  unpackCompoundClip: (clipId) => {
    const s = get();
    const target = s.clips.find((c) => c.id === clipId && c.kind === 'compound');
    if (!target || !target.compoundClips?.length) return;
    const restored = target.compoundClips.map((nc) => ({
      ...nc,
      id: uid('clip'),
      startSec: Math.max(0, target.startSec + nc.startSec),
    }));
    const nextClips = [...s.clips.filter((c) => c.id !== clipId), ...restored];
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      clips: nextClips,
      selectedClipId: restored[0]?.id ?? null,
      selectedClipIds: restored.map((c) => c.id),
    });
    s.showToast(`Unpacked ${restored.length} clips`);
  },

  applyLiveTimelinePatch: (patch) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      revision: s.revision + 1,
      tracks: patch.tracks ?? s.tracks,
      clips: patch.clips ?? s.clips,
      captions: patch.captions ?? s.captions,
      markers: patch.markers ?? s.markers,
      projectWidth: patch.width ?? s.projectWidth,
      projectHeight: patch.height ?? s.projectHeight,
      projectFps: patch.fps ?? s.projectFps,
      toastMessage: patch.label ? `Live Sync: ${patch.label}` : 'Live Sync applied',
    })),

  setCurveEditorOpen: (open, prop) =>
    set((s) => ({
      curveEditorOpen: open,
      curveEditorProp: prop ?? s.curveEditorProp,
    })),

  setMaskEditActive: (active) => set({ maskEditActive: active }),

  setTrackPickerActive: (active) => set({ trackPickerActive: active }),
  setTrackInitBox: (box) => set({ trackInitBox: box }),
  setTrackPreviewPath: (path) => set({ trackPreviewPath: path }),
  setTrackingBusy: (busy, status) =>
    set((s) => ({
      trackingBusy: busy,
      trackingStatus: status !== undefined ? status : s.trackingStatus,
    })),

  applyMotionTrackKeyframes: (targetClipId, keyframesX, keyframesY, keyframesScale) =>
    set((s) => {
      const target = s.clips.find((c) => c.id === targetClipId);
      if (!target) return s;
      const sortedX = [...keyframesX].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
      const sortedY = [...keyframesY].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
      const sortedS =
        keyframesScale && keyframesScale.length > 0
          ? [...keyframesScale].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec)
          : undefined;
      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        revision: s.revision + 1,
        trackPickerActive: false,
        clips: s.clips.map((c) => {
          if (c.id !== targetClipId) return c;
          const nextKfs = {
            ...c.keyframes,
            x: sortedX,
            y: sortedY,
          };
          if (sortedS) {
            nextKfs.scale = sortedS;
          }
          return {
            ...c,
            transform: {
              ...c.transform,
              x: sortedX[0]?.value ?? c.transform.x,
              y: sortedY[0]?.value ?? c.transform.y,
              scale: sortedS?.[0]?.value ?? c.transform.scale,
            },
            keyframes: nextKfs,
          };
        }),
      };
    }),

  clearMotionTrackKeyframes: (targetClipId) =>
    set((s) => {
      const target = s.clips.find((c) => c.id === targetClipId);
      if (!target) return s;
      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        revision: s.revision + 1,
        trackPreviewPath: null,
        clips: s.clips.map((c) => {
          if (c.id !== targetClipId) return c;
          const nextKfs = { ...c.keyframes };
          delete nextKfs.x;
          delete nextKfs.y;
          return { ...c, keyframes: nextKfs };
        }),
      };
    }),

  updateTrack: (trackId, patch) =>
    set((s) => ({
      tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, ...patch } : t)),
    })),

  addTrack: (kind) =>
    set((s) => {
      const sameKind = s.tracks.filter((t) => t.kind === kind);
      const prefix = kind === 'video' ? 'V' : kind === 'audio' ? 'A' : 'T';
      const idx = sameKind.length + 1;
      const maxOrder = s.tracks.reduce((m, t) => Math.max(m, t.order), 0);
      const minOrder = s.tracks.reduce((m, t) => Math.min(m, t.order), 0);
      const newTrack: Track = {
        id: `${prefix.toLowerCase()}${idx}_${Date.now().toString(36).slice(-3)}`,
        name: `${prefix}${idx}`,
        kind,
        order: kind === 'audio' ? minOrder - 1 : maxOrder + 1,
        muted: false,
        solo: false,
        hidden: false,
        locked: false,
        volume: 1,
        pan: 0,
      };
      const tracks = [...s.tracks, newTrack].sort((a, b) => b.order - a.order);
      return {
        past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
        future: [],
        tracks,
      };
    }),

  addMarkerAtPlayhead: (label) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      markers: [
        ...s.markers,
        {
          id: uid('mk'),
          timeSec: s.currentTimeSec,
          label: label ?? `M${s.markers.length + 1}`,
          color: '#22D3EE',
        },
      ],
    })),

  removeMarker: (id) =>
    set((s) => ({ markers: s.markers.filter((m) => m.id !== id) })),

  setCaptions: (cues) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      captions: cues,
    })),

  addCaptionAtPlayhead: (text = 'New caption') =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      captions: [
        ...s.captions,
        {
          id: uid('cap'),
          startSec: s.currentTimeSec,
          endSec: s.currentTimeSec + 3.0,
          text,
        },
      ].sort((a, b) => a.startSec - b.startSec),
    })),

  updateCaption: (id, patch) =>
    set((s) => ({
      captions: s.captions.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    })),

  deleteCaption: (id) =>
    set((s) => ({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: [],
      captions: s.captions.filter((c) => c.id !== id),
    })),

  undo: () => {
    const s = get();
    if (s.past.length === 0) return;
    const prev = s.past[s.past.length - 1];
    const nextSelected =
      s.selectedClipId && prev.clips.some((c) => c.id === s.selectedClipId)
        ? s.selectedClipId
        : null;
    set({
      past: s.past.slice(0, -1),
      future: [snapshotOf(s), ...s.future.slice(0, MAX_HISTORY - 1)],
      revision: s.revision + 1,
      pendingSnapshot: null,
      tracks: prev.tracks,
      clips: prev.clips,
      markers: prev.markers,
      captions: prev.captions,
      selectedClipId: nextSelected,
      selectedClipIds: nextSelected ? [nextSelected] : [],
    });
    get().showToast('Undo');
  },

  redo: () => {
    const s = get();
    if (s.future.length === 0) return;
    const next = s.future[0];
    const nextSelected =
      s.selectedClipId && next.clips.some((c) => c.id === s.selectedClipId)
        ? s.selectedClipId
        : null;
    set({
      past: [...s.past.slice(-(MAX_HISTORY - 1)), snapshotOf(s)],
      future: s.future.slice(1),
      revision: s.revision + 1,
      pendingSnapshot: null,
      tracks: next.tracks,
      clips: next.clips,
      markers: next.markers,
      captions: next.captions,
      selectedClipId: nextSelected,
      selectedClipIds: nextSelected ? [nextSelected] : [],
    });
    get().showToast('Redo');
  },

  serializeProject: () => {
    const s = get();
    return {
      version: 1,
      name: s.projectName,
      width: s.projectWidth,
      height: s.projectHeight,
      fps: s.projectFps,
      backgroundFill: s.backgroundFill,
      captionStyle: s.captionStyle,
      media: s.media,
      tracks: s.tracks,
      clips: s.clips,
      markers: s.markers,
      captions: s.captions,
    };
  },

  loadProjectData: (proj, path) => {
    const audioExts = new Set(['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'opus', 'wma']);
    const isAudioPath = (p: string) => {
      const ext = p.split('.').pop()?.toLowerCase() ?? '';
      return audioExts.has(ext);
    };

    const sanitizedMedia: MediaAsset[] = (proj.media || []).map((m) =>
      isAudioPath(m.path)
        ? {
            ...m,
            mediaType: 'audio',
            hasVideo: false,
            needsProxy: false,
            proxyStatus: 'none',
            proxyPath: null,
          }
        : m
    );
    const audioMediaIds = new Set(
      sanitizedMedia.filter((m) => m.mediaType === 'audio').map((m) => m.id)
    );
    const tracks = proj.tracks?.length ? proj.tracks : defaultTracks();
    const firstAudioTrackId = tracks.find((t) => t.kind === 'audio')?.id ?? 'a1';

    const sanitizedClips: TimelineClip[] = (proj.clips || []).map((c) =>
      c.mediaId && audioMediaIds.has(c.mediaId) && c.kind === 'video'
        ? { ...c, kind: 'audio', trackId: firstAudioTrackId }
        : c
    );

    set({
      projectName: proj.name || 'Untitled Project',
      projectPath: path,
      projectWidth: proj.width || 3840,
      projectHeight: proj.height || 2160,
      projectFps: proj.fps || 30,
      backgroundFill: proj.backgroundFill || 'black',
      captionStyle: proj.captionStyle
        ? { ...defaultCaptionStyle(proj.captionStyle.preset), ...proj.captionStyle }
        : defaultCaptionStyle('clean-auto'),
      media: sanitizedMedia,
      tracks,
      clips: sanitizedClips,
      markers: proj.markers || [],
      captions: proj.captions || [],
      selectedClipId: null,
      selectedClipIds: [],
      currentTimeSec: 0,
      isPlaying: false,
      past: [],
      future: [],
      pendingSnapshot: null,
      revision: 0,
      lastSavedRevision: 0,
      lastAutosavedRevision: 0,
    });
  },

  newProject: () =>
    set({
      projectName: 'Untitled 4K Edit',
      projectPath: null,
      projectWidth: 3840,
      projectHeight: 2160,
      projectFps: 30,
      backgroundFill: 'black',
      captionStyle: defaultCaptionStyle('clean-auto'),
      tracks: defaultTracks(),
      clips: [],
      markers: [],
      captions: [],
      selectedClipId: null,
      selectedClipIds: [],
      currentTimeSec: 0,
      isPlaying: false,
      inPointSec: null,
      outPointSec: null,
      past: [],
      future: [],
      revision: 0,
      lastSavedRevision: 0,
      lastAutosavedRevision: 0,
    }),
}));
