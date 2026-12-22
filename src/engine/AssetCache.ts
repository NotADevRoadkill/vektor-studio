import { buildCacheUrl } from '../lib/tauriBridge';

export interface PeakData {
  binsPerSec: number;
  peaks: Uint8Array;
}

const MAX_PEAK_ENTRIES = 48;
const MAX_SPRITE_ENTRIES = 24;

class AssetCache {
  private peaks = new Map<string, PeakData>();
  private peaksPending = new Set<string>();
  private sprites = new Map<string, HTMLImageElement>();
  private spritesPending = new Set<string>();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  getPeaks(filename: string | null, port?: number, token?: string): PeakData | null {
    if (!filename) return null;
    const hit = this.peaks.get(filename);
    if (hit) {
      // Refresh LRU order
      this.peaks.delete(filename);
      this.peaks.set(filename, hit);
      return hit;
    }
    if (port && token && !this.peaksPending.has(filename)) {
      this.peaksPending.add(filename);
      const url = buildCacheUrl(port, token, 'peaks', filename);
      fetch(url)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject()))
        .then((buf) => {
          if (buf.byteLength < 12) return;
          const view = new DataView(buf);
          const binsPerSec = view.getUint32(4, true);
          const count = view.getUint32(8, true);
          const peaks = new Uint8Array(buf, 12, Math.min(count, buf.byteLength - 12));
          if (this.peaks.size >= MAX_PEAK_ENTRIES) {
            const oldest = this.peaks.keys().next().value;
            if (oldest) this.peaks.delete(oldest);
          }
          this.peaks.set(filename, { binsPerSec, peaks });
          this.notify();
        })
        .catch(() => {})
        .finally(() => this.peaksPending.delete(filename));
    }
    return null;
  }

  getSprite(filename: string | null, port?: number, token?: string): HTMLImageElement | null {
    if (!filename) return null;
    const hit = this.sprites.get(filename);
    if (hit) {
      this.sprites.delete(filename);
      this.sprites.set(filename, hit);
      return hit;
    }
    if (port && token && !this.spritesPending.has(filename)) {
      this.spritesPending.add(filename);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (this.sprites.size >= MAX_SPRITE_ENTRIES) {
          const oldest = this.sprites.keys().next().value;
          if (oldest) this.sprites.delete(oldest);
        }
        this.sprites.set(filename, img);
        this.spritesPending.delete(filename);
        this.notify();
      };
      img.onerror = () => {
        this.spritesPending.delete(filename);
      };
      img.src = buildCacheUrl(port, token, 'sprites', filename);
    }
    return null;
  }

  /** Called by Memory Pressure Guard when Windows free RAM < 400 MB */
  purgeNonEssential() {
    this.sprites.clear();
  }
}

export const assetCache = new AssetCache();
