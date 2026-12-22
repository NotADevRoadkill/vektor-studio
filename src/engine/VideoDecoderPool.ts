import { buildMediaUrl } from '../lib/tauriBridge';
import type { MediaAsset, ProxyMode } from '../types/project';

export interface DecoderSlot {
  key: string; // `${clipId}:${variant}`
  clipId: string;
  mediaId: string;
  variant: 'proxy' | 'original';
  element: HTMLVideoElement;
  lastUsedMs: number;
  lastSeekTarget: number;
}

/**
 * Strict LRU Hardware Video Decoder Pool engineered for 8 GB RAM / 512 MB UMA VRAM.
 * Hard-caps active `<video>` decoders to 3 (or 2 under critical memory pressure),
 * preventing D3D11VA surface exhaustion on long multi-clip 4K timelines.
 */
export class VideoDecoderPool {
  private slots = new Map<string, DecoderSlot>();
  private imageCache = new Map<string, HTMLImageElement>();
  private maxSlots = 3;

  constructor(maxSlots = 3) {
    this.maxSlots = Math.max(1, maxSlots);
  }

  get activeCount(): number {
    return this.slots.size;
  }

  getMaxSlots(): number {
    return this.maxSlots;
  }

  setMemoryPressure(pressure: 'normal' | 'elevated' | 'critical') {
    const nextMax = pressure === 'critical' ? 2 : 3;
    this.maxSlots = nextMax;
    this.evictIfNeeded();
    if (pressure === 'critical') {
      this.imageCache.clear();
    }
  }

  resolveVariant(asset: MediaAsset, proxyMode: ProxyMode): 'proxy' | 'original' {
    if (proxyMode === 'original') return 'original';
    if (asset.proxyStatus === 'ready' && asset.proxyPath) {
      if (proxyMode === 'proxy' || asset.needsProxy) {
        return 'proxy';
      }
    }
    return 'original';
  }

  acquireVideo(
    clipId: string,
    asset: MediaAsset,
    proxyMode: ProxyMode,
    port: number,
    token: string
  ): HTMLVideoElement {
    const variant = this.resolveVariant(asset, proxyMode);
    const key = `${clipId}:${variant}`;
    const existing = this.slots.get(key);
    if (existing) {
      existing.lastUsedMs = performance.now();
      return existing.element;
    }

    // Remove old variant of the same clip if proxy just became ready
    for (const [k, s] of this.slots) {
      if (s.clipId === clipId && k !== key) {
        this.disposeSlot(k, s);
      }
    }

    this.evictIfNeeded(this.maxSlots - 1);

    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = false;
    video.src = buildMediaUrl(port, token, asset.id, variant);
    video.load();

    const slot: DecoderSlot = {
      key,
      clipId,
      mediaId: asset.id,
      variant,
      element: video,
      lastUsedMs: performance.now(),
      lastSeekTarget: -1,
    };
    this.slots.set(key, slot);
    return video;
  }

  acquireImage(asset: MediaAsset, port: number, token: string): HTMLImageElement | null {
    const cached = this.imageCache.get(asset.id);
    if (cached) return cached.complete && cached.naturalWidth > 0 ? cached : null;

    if (this.imageCache.size >= 12) {
      const oldest = this.imageCache.keys().next().value;
      if (oldest) this.imageCache.delete(oldest);
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = buildMediaUrl(port, token, asset.id, 'original');
    this.imageCache.set(asset.id, img);
    return null;
  }

  /**
   * Synchronizes a pooled video decoder to the target media time without causing seek storms.
   */
  syncVideo(
    video: HTMLVideoElement,
    clipId: string,
    targetMediaSec: number,
    isPlaying: boolean,
    playbackRate: number
  ) {
    const clampedTarget = Math.max(
      0,
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(video.duration - 0.01, targetMediaSec)
        : targetMediaSec
    );

    const slot = this.findSlotByClip(clipId);
    const absRate = Math.max(0.25, Math.min(4, Math.abs(playbackRate)));

    if (isPlaying && playbackRate > 0) {
      if (Math.abs(video.playbackRate - absRate) > 0.01) {
        video.playbackRate = absRate;
      }
      const drift = Math.abs(video.currentTime - clampedTarget);
      if (drift > 0.22 && !video.seeking) {
        video.currentTime = clampedTarget;
      }
      if (video.paused && video.readyState >= 2) {
        void video.play().catch(() => {});
      }
    } else {
      if (!video.paused) {
        video.pause();
      }
      const drift = Math.abs(video.currentTime - clampedTarget);
      const lastTarget = slot?.lastSeekTarget ?? -1;
      // Avoid redundant seeks to identical timestamps during pause/scrub
      if (drift > 0.025 && Math.abs(lastTarget - clampedTarget) > 0.015 && !video.seeking) {
        if (slot) slot.lastSeekTarget = clampedTarget;
        try {
          video.currentTime = clampedTarget;
        } catch {
          // Video metadata not yet loaded
        }
      }
    }
  }

  pauseInactive(activeClipIds: Set<string>) {
    for (const slot of this.slots.values()) {
      if (!activeClipIds.has(slot.clipId) && !slot.element.paused) {
        slot.element.pause();
      }
    }
  }

  pauseAll() {
    for (const slot of this.slots.values()) {
      if (!slot.element.paused) slot.element.pause();
    }
  }

  disposeAll() {
    for (const [k, s] of [...this.slots.entries()]) {
      this.disposeSlot(k, s);
    }
    this.imageCache.clear();
  }

  private findSlotByClip(clipId: string): DecoderSlot | undefined {
    for (const s of this.slots.values()) {
      if (s.clipId === clipId) return s;
    }
    return undefined;
  }

  private evictIfNeeded(targetLimit = this.maxSlots) {
    while (this.slots.size > targetLimit) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, s] of this.slots) {
        if (s.lastUsedMs < oldestTime) {
          oldestTime = s.lastUsedMs;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const slot = this.slots.get(oldestKey)!;
      this.disposeSlot(oldestKey, slot);
    }
  }

  private disposeSlot(key: string, slot: DecoderSlot) {
    slot.element.pause();
    slot.element.removeAttribute('src');
    slot.element.load(); // Forces immediate release of D3D11VA video surfaces
    this.slots.delete(key);
  }
}
