import type {
  AspectPreset,
  CaptionPresetId,
  LutPresetId,
  TextAnimationKind,
  TransitionKind,
} from '../types/project';

export function formatTimecode(seconds: number, fps = 30): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalFrames = Math.floor(safe * fps + 1e-6);
  const f = totalFrames % Math.max(1, Math.round(fps));
  const totalSec = Math.floor(totalFrames / Math.max(1, Math.round(fps)));
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}:${pad2(f)}`;
}

export function formatShortTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${pad2(m)}:${pad2(s)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx >= 2 ? 1 : 0)} ${units[idx]}`;
}

function pad2(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

export const LUT_PRESETS: { id: LutPresetId; label: string; swatch: [string, string] }[] = [
  { id: 'none', label: 'Rec.709', swatch: ['#3B4252', '#94A3B8'] },
  { id: 'teal-orange', label: 'Teal & Orange', swatch: ['#0EA5A4', '#F97316'] },
  { id: 'kodak-2383', label: 'Kodak 2383', swatch: ['#1E3A5F', '#F59E0B'] },
  { id: 'fuji-eterna', label: 'Fuji Eterna', swatch: ['#334155', '#86EFAC'] },
  { id: 'noir', label: 'Noir B&W', swatch: ['#0F172A', '#E2E8F0'] },
  { id: 'warm-vintage', label: 'Warm Film', swatch: ['#78350F', '#FDE68A'] },
  { id: 'dramatic-bw', label: 'Dramatic B&W', swatch: ['#050507', '#9CA3AF'] },
  { id: 'deep-fry', label: 'Deep Fry', swatch: ['#EF4444', '#FACC15'] },
  { id: 'red-rage', label: 'Red Rage', swatch: ['#450A0A', '#FF2E2E'] },
];

export const ASPECT_PRESETS: { id: AspectPreset; label: string; width: number; height: number }[] = [
  { id: '16:9', label: '16:9', width: 1920, height: 1080 },
  { id: '9:16', label: '9:16', width: 1080, height: 1920 },
  { id: '1:1', label: '1:1', width: 1080, height: 1080 },
  { id: '4:5', label: '4:5', width: 1080, height: 1350 },
];

export const CAPTION_PRESETS: { id: CaptionPresetId; label: string }[] = [
  { id: 'clean-auto', label: 'Clean Auto' },
  { id: 'hormozi-pop', label: 'Creator Pop' },
  { id: 'hyper-meme', label: 'Hyper Meme' },
  { id: 'podcast-minimal', label: 'Podcast' },
];

export const TRANSITION_OPTIONS: { id: TransitionKind; label: string }[] = [
  { id: 'cross-dissolve', label: 'Cross Dissolve' },
  { id: 'dip-black', label: 'Dip to Black' },
  { id: 'dip-white', label: 'Dip to White' },
  { id: 'flash-white', label: 'Impact Flash' },
  { id: 'wipe-left', label: 'Wipe Left' },
  { id: 'wipe-right', label: 'Wipe Right' },
  { id: 'slide-left', label: 'Slide Left' },
  { id: 'zoom', label: 'Zoom Dissolve' },
];

export const TEXT_ANIMATION_OPTIONS: { id: TextAnimationKind; label: string }[] = [
  { id: 'none', label: 'None (Cut)' },
  { id: 'fade', label: 'Smooth Fade' },
  { id: 'slide-up', label: 'Rise Up' },
  { id: 'slide-down', label: 'Drop Down' },
  { id: 'slide-left', label: 'Slide Left' },
  { id: 'slide-right', label: 'Slide Right' },
  { id: 'pop', label: 'Elastic Pop' },
  { id: 'zoom-in', label: 'Cinematic Zoom' },
  { id: 'typewriter', label: 'Typewriter' },
  { id: 'cinematic-reveal', label: 'Cinematic Tracking' },
];

export const CURATED_STUDIO_FONTS: string[] = [
  'Segoe UI',
  'Impact',
  'Georgia',
  'Bahnschrift',
  'Arial Black',
  'Trebuchet MS',
  'Consolas',
  'Times New Roman',
  'Verdana',
  'Franklin Gothic',
  'Courier New',
  'Inter',
  'Montserrat',
  'Bebas Neue',
  'Oswald',
  'Playfair Display',
  'Space Grotesk',
  'JetBrains Mono',
];
