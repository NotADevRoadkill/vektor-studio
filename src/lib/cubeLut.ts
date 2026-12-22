export interface ParsedCubeLut {
  size: number;
  data: Uint8Array; // size^3 * 4 RGBA bytes ready for WebGL2 gl.texImage3D
  title: string;
}

const MAX_CACHED_LUTS = 6;
const lutCache = new Map<string, ParsedCubeLut>();

/**
 * Parses an Adobe/Resolve `.cube` 3D LUT file into a compact RGBA8 Uint8Array
 * (a 33x33x33 LUT occupies only 143 KB in GPU VRAM and evaluates in 1 hardware trilinear fetch).
 */
export function parseCubeLutText(raw: string, fallbackTitle = 'Custom LUT'): ParsedCubeLut | null {
  let size = 0;
  let title = fallbackTitle;
  const floats: number[] = [];

  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('TITLE')) {
      const m = line.match(/TITLE\s+"?([^"]+)"?/i);
      if (m) title = m[1].trim();
      continue;
    }
    if (line.startsWith('LUT_3D_SIZE')) {
      const parts = line.split(/\s+/);
      size = parseInt(parts[1] || '0', 10);
      continue;
    }
    if (
      line.startsWith('DOMAIN_MIN') ||
      line.startsWith('DOMAIN_MAX') ||
      line.startsWith('LUT_1D_SIZE')
    ) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        floats.push(r, g, b);
      }
    }
  }

  if (size < 2 || size > 65) return null;
  const expected = size * size * size;
  if (floats.length < expected * 3) return null;

  const data = new Uint8Array(expected * 4);
  for (let i = 0; i < expected; i++) {
    const fi = i * 3;
    const di = i * 4;
    data[di] = Math.max(0, Math.min(255, Math.round(floats[fi] * 255)));
    data[di + 1] = Math.max(0, Math.min(255, Math.round(floats[fi + 1] * 255)));
    data[di + 2] = Math.max(0, Math.min(255, Math.round(floats[fi + 2] * 255)));
    data[di + 3] = 255;
  }

  return { size, data, title };
}

export function getCachedCubeLut(path: string | null | undefined): ParsedCubeLut | null {
  if (!path) return null;
  return lutCache.get(path) ?? null;
}

export function setCachedCubeLut(path: string, lut: ParsedCubeLut): void {
  if (lutCache.size >= MAX_CACHED_LUTS) {
    const oldest = lutCache.keys().next().value;
    if (oldest) lutCache.delete(oldest);
  }
  lutCache.set(path, lut);
}
