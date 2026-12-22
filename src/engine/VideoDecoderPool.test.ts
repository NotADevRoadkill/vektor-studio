// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { VideoDecoderPool } from './VideoDecoderPool';
import type { MediaAsset } from '../types/project';

// Mock HTMLMediaElement pause/load for jsdom
Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
  configurable: true,
  value: vi.fn(),
});
Object.defineProperty(HTMLMediaElement.prototype, 'load', {
  configurable: true,
  value: vi.fn(),
});

function asset(id: string, proxyReady: boolean): MediaAsset {
  return {
    id,
    contentHash: id,
    path: `C:/v/${id}.mp4`,
    name: `${id}.mp4`,
    mediaType: 'video',
    durationSec: 12,
    width: 3840,
    height: 2160,
    fps: 30,
    videoCodec: 'hevc',
    pixFmt: 'yuv420p',
    bitDepth: 10,
    bitrateBps: 40_000_000,
    fileSizeBytes: 60_000_000,
    audioCodec: 'aac',
    audioChannels: 2,
    sampleRate: 48000,
    hasVideo: true,
    hasAudio: true,
    needsProxy: true,
    isAv1: false,
    is4k: true,
    proxyStatus: proxyReady ? 'ready' : 'none',
    proxyProgress: proxyReady ? 1 : 0,
    proxyPath: proxyReady ? `C:/cache/${id}_720p.mp4` : null,
    peaksFile: null,
    spriteFile: null,
    spriteMeta: null,
  };
}

describe('VideoDecoderPool LRU & memory guard', () => {
  it('hard-caps active video decoders to 3 and shrinks to 2 under critical memory pressure', () => {
    const pool = new VideoDecoderPool(3);
    pool.acquireVideo('c1', asset('m1', true), 'auto', 4000, 'tok');
    pool.acquireVideo('c2', asset('m2', true), 'auto', 4000, 'tok');
    pool.acquireVideo('c3', asset('m3', true), 'auto', 4000, 'tok');
    expect(pool.activeCount).toBe(3);

    // Acquiring 4th clip must evict LRU slot -> stays strictly <= 3
    pool.acquireVideo('c4', asset('m4', true), 'auto', 4000, 'tok');
    expect(pool.activeCount).toBe(3);

    // Critical memory pressure drops cap to 2 immediately
    pool.setMemoryPressure('critical');
    expect(pool.getMaxSlots()).toBe(2);
    expect(pool.activeCount).toBe(2);

    pool.disposeAll();
    expect(pool.activeCount).toBe(0);
  });

  it('selects proxy URL in auto mode when proxy is ready and original in original mode', () => {
    const pool = new VideoDecoderPool(3);
    const a = asset('m4k', true);
    expect(pool.resolveVariant(a, 'auto')).toBe('proxy');
    expect(pool.resolveVariant(a, 'original')).toBe('original');
    expect(pool.resolveVariant(asset('mraw', false), 'auto')).toBe('original');
  });
});
