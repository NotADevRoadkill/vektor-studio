import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  BgmAsset,
  BootstrapInfo,
  CacheStats,
  CaptionCue,
  ExportProgressEvent,
  LosslessEligibility,
  MediaAsset,
  MotionPreset,
  SfxAsset,
  SpriteMeta,
  SystemFontInfo,
  SystemTelemetry,
} from '../types/project';

export interface ProxyStatusEvent {
  mediaId: string;
  status: MediaAsset['proxyStatus'];
  progress: number;
  proxyPath: string | null;
  error: string | null;
}

export interface MediaAssetsReadyEvent {
  mediaId: string;
  peaksFile: string | null;
  spriteFile: string | null;
  spriteMeta: SpriteMeta | null;
}

export interface TrackingCapabilities {
  available: boolean;
  pythonPath: string | null;
  scriptPath: string | null;
  hasHandModel: boolean;
  hasFaceModel: boolean;
  setupHint: string | null;
}

export interface TrackMotionRequest {
  mediaPath: string;
  startSec: number;
  durationSec: number;
  mode: 'hand' | 'face' | 'box';
  landmark?: 'index_tip' | 'palm' | 'wrist' | 'thumb_tip' | 'nose' | 'forehead' | 'center';
  handSide?: 'auto' | 'left' | 'right';
  initBox?: [number, number, number, number];
  roiCrop?: [number, number, number, number];
  sampleFps?: number;
  maxHeight?: number;
  smoothing?: 'low' | 'medium' | 'high';
  rdpEpsilon?: number;
  trackScale?: boolean;
}

export interface TrackMotionSample {
  t: number;
  x: number;
  y: number;
  scale: number;
  confidence: number;
}

export interface LostTrackSpan {
  startSec: number;
  endSec: number;
}

export interface TrackMotionResponse {
  ok: boolean;
  mode: string;
  landmark: string;
  framesProcessed: number;
  coveragePct: number;
  elapsedMs: number;
  peakRssMb: number | null;
  lostTrackSpans: LostTrackSpan[];
  samples: TrackMotionSample[];
  warnings: string[];
  error?: string | null;
}

export interface TrackingProgressEvent {
  progress: number;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getBootstrapInfo(): Promise<BootstrapInfo | null> {
  if (!isTauriRuntime()) return null;
  return invoke<BootstrapInfo>('get_bootstrap_info');
}

export async function pickMediaFiles(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const selected = await open({
    multiple: true,
    title: 'Import Video, Audio, Images, or 3D Models (.glb)',
    filters: [
      {
        name: 'Media & 3D Files',
        extensions: [
          'mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ts', 'mts',
          'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg',
          'png', 'jpg', 'jpeg', 'webp',
          'glb', 'gltf',
        ],
      },
    ],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickSrtFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    title: 'Import SRT Subtitles',
    filters: [{ name: 'SubRip Subtitles', extensions: ['srt'] }],
  });
  return typeof selected === 'string' ? selected : null;
}

export async function pickSaveSrtPath(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return save({
    title: 'Export SRT Subtitles',
    defaultPath: 'captions.srt',
    filters: [{ name: 'SubRip Subtitles', extensions: ['srt'] }],
  });
}

export async function pickProjectOpenPath(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    title: 'Open Vektor Project',
    filters: [{ name: 'Vektor Project', extensions: ['vektor', 'json'] }],
  });
  return typeof selected === 'string' ? selected : null;
}

export async function pickProjectSavePath(defaultName: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return save({
    title: 'Save Vektor Project',
    defaultPath: `${defaultName}.vektor`,
    filters: [{ name: 'Vektor Project', extensions: ['vektor'] }],
  });
}

export async function pickExportOutputPath(defaultName: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return save({
    title: 'Export Video',
    defaultPath: `${defaultName}.mp4`,
    filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
  });
}

export async function pickCubeLutFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    title: 'Import 3D LUT (.cube)',
    filters: [{ name: '3D LUT Cube', extensions: ['cube'] }],
  });
  return typeof selected === 'string' ? selected : null;
}

export async function importMediaFiles(paths: string[], autoProxy: boolean): Promise<MediaAsset[]> {
  return invoke<MediaAsset[]>('import_media_files', { paths, autoProxy });
}

export async function requestProxy(mediaId: string): Promise<void> {
  return invoke<void>('request_proxy', { mediaId });
}

export async function analyzeLossless(request: unknown): Promise<LosslessEligibility> {
  return invoke<LosslessEligibility>('analyze_lossless', { request });
}

export async function startExport(request: unknown): Promise<void> {
  return invoke<void>('start_export', { request });
}

export async function cancelExport(): Promise<void> {
  return invoke<void>('cancel_export');
}

export async function registerProjectMedia(assets: MediaAsset[]): Promise<number> {
  if (!isTauriRuntime()) return 0;
  return invoke<number>('register_project_media', { assets });
}

export async function saveProjectFile(path: string, json: string): Promise<void> {
  return invoke<void>('save_project', { path, json });
}

export async function loadProjectFile(path: string): Promise<string> {
  return invoke<string>('load_project', { path });
}

export async function saveAutosave(json: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('save_autosave', { json });
}

export async function loadAutosave(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('load_autosave');
}

export async function clearAutosave(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('clear_autosave');
}

export async function readTextFile(path: string): Promise<string> {
  return invoke<string>('read_text_file', { path });
}

export async function importSrtFile(path: string): Promise<CaptionCue[]> {
  return invoke<CaptionCue[]>('import_srt_file', { path });
}

export async function exportSrtFile(path: string, cues: CaptionCue[]): Promise<void> {
  return invoke<void>('export_srt_file', { path, cues });
}

export async function getCacheStats(): Promise<CacheStats> {
  return invoke<CacheStats>('get_cache_stats');
}

export async function clearCache(): Promise<number> {
  return invoke<number>('clear_cache');
}

export async function listSystemFonts(): Promise<SystemFontInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SystemFontInfo[]>('list_system_fonts');
}

export async function listSfxAssets(): Promise<SfxAsset[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SfxAsset[]>('list_sfx');
}

export async function openSfxFolder(): Promise<string> {
  if (!isTauriRuntime()) return '';
  return invoke<string>('open_sfx_folder');
}

export async function listBgmAssets(): Promise<BgmAsset[]> {
  if (!isTauriRuntime()) return [];
  return invoke<BgmAsset[]>('list_bgm');
}

export async function openBgmFolder(): Promise<string> {
  if (!isTauriRuntime()) return '';
  return invoke<string>('open_bgm_folder');
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  return invoke<void>('open_external_url', { url });
}

export async function revealInExplorer(path: string): Promise<void> {
  return invoke<void>('reveal_in_explorer', { path });
}

export async function checkTrackingAvailable(): Promise<TrackingCapabilities> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      pythonPath: null,
      scriptPath: null,
      hasHandModel: false,
      hasFaceModel: false,
      setupHint: 'Motion tracking requires the Vektor desktop app.',
    };
  }
  return invoke<TrackingCapabilities>('check_tracking_available');
}

export async function trackClipMotion(args: TrackMotionRequest): Promise<TrackMotionResponse> {
  return invoke<TrackMotionResponse>('track_clip_motion', { args });
}

export async function subscribeTrackingProgress(
  onProgress: (ev: TrackingProgressEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<TrackingProgressEvent>('tracking:progress', (ev) => onProgress(ev.payload));
}

export async function pickSaveStillPath(defaultName: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return save({
    title: 'Export Graded Still / Thumbnail',
    defaultPath: `${defaultName}_frame.png`,
    filters: [
      { name: 'PNG Image', extensions: ['png'] },
      { name: 'WebP Image', extensions: ['webp'] },
    ],
  });
}

export async function saveStillImage(path: string, dataUrl: string): Promise<void> {
  return invoke<void>('save_still_image', { path, dataUrl });
}

export interface AudioSyncResult {
  offsetSec: number;
  confidence: number;
}

export async function syncClipsByAudio(
  referenceMediaId: string,
  targetMediaId: string
): Promise<AudioSyncResult> {
  return invoke<AudioSyncResult>('sync_clips_by_audio', {
    referenceMediaId,
    targetMediaId,
  });
}

export interface SilenceSpan {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export async function detectAudioSilences(
  mediaPath: string,
  noiseDb = -32,
  minDurationSec = 0.45
): Promise<SilenceSpan[]> {
  return invoke<SilenceSpan[]>('detect_audio_silences', {
    mediaPath,
    noiseDb,
    minDurationSec,
  });
}

export async function listMotionPresets(): Promise<MotionPreset[]> {
  if (!isTauriRuntime()) return [];
  return invoke<MotionPreset[]>('list_motion_presets');
}

export async function saveMotionPreset(preset: MotionPreset): Promise<void> {
  return invoke<void>('save_motion_preset', { preset });
}

export async function deleteMotionPreset(id: string): Promise<void> {
  return invoke<void>('delete_motion_preset', { id });
}

export interface SegmentSubjectResult {
  ok: boolean;
  mattePath: string;
  cacheFilename: string;
  mode: string;
}

export async function segmentClipSubject(
  mediaPath: string,
  startSec: number,
  durationSec: number,
  threshold = 0.45
): Promise<SegmentSubjectResult> {
  return invoke<SegmentSubjectResult>('segment_clip_subject', {
    mediaPath,
    startSec,
    durationSec,
    threshold,
  });
}

export interface SeparateStemsResult {
  ok: boolean;
  mode: string;
  vocalsPath: string;
  otherPath: string;
}

export async function separateAudioStems(mediaPath: string): Promise<SeparateStemsResult> {
  return invoke<SeparateStemsResult>('separate_audio_stems', { mediaPath });
}

export async function subscribeBackendEvents(handlers: {
  onProxyStatus: (e: ProxyStatusEvent) => void;
  onMediaAssetsReady: (e: MediaAssetsReadyEvent) => void;
  onTelemetry: (e: SystemTelemetry) => void;
  onExportProgress: (e: ExportProgressEvent) => void;
  onOpenProject?: (path: string) => void;
  onPatchTimeline?: (patch: Record<string, unknown>) => void;
}): Promise<UnlistenFn[]> {
  if (!isTauriRuntime()) return [];
  const listeners = [
    listen<ProxyStatusEvent>('proxy:status', (ev) => handlers.onProxyStatus(ev.payload)),
    listen<MediaAssetsReadyEvent>('media:assets_ready', (ev) =>
      handlers.onMediaAssetsReady(ev.payload)
    ),
    listen<SystemTelemetry>('system:telemetry', (ev) => handlers.onTelemetry(ev.payload)),
    listen<ExportProgressEvent>('export:progress', (ev) => handlers.onExportProgress(ev.payload)),
  ];
  if (handlers.onOpenProject) {
    const cb = handlers.onOpenProject;
    listeners.push(listen<string>('app:open_project', (ev) => cb(ev.payload)));
  }
  if (handlers.onPatchTimeline) {
    const cb = handlers.onPatchTimeline;
    listeners.push(
      listen<Record<string, unknown>>('app:patch_timeline', (ev) => cb(ev.payload))
    );
  }
  return Promise.all(listeners);
}

export function buildMediaUrl(
  port: number,
  token: string,
  mediaId: string,
  variant: 'proxy' | 'original'
): string {
  return `http://127.0.0.1:${port}/media/${encodeURIComponent(mediaId)}?variant=${variant}&token=${encodeURIComponent(token)}`;
}

export function buildCacheUrl(
  port: number,
  token: string,
  subdir: 'peaks' | 'sprites' | 'mattes',
  filename: string
): string {
  return `http://127.0.0.1:${port}/cache/${subdir}/${encodeURIComponent(filename)}?token=${encodeURIComponent(token)}`;
}
