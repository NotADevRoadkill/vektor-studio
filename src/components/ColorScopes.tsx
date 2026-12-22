import React, { useEffect, useRef, useState } from 'react';
import { subscribeScopeSamples, type ScopeSample } from '../engine/WebGLCompositor';

type ScopeMode = 'waveform' | 'histogram';

/**
 * Lightweight GPU-downsampled Color Scope (Luma Waveform + RGB Histogram).
 * Consumes a tiny 96x54 (20 KB) sample at <= 12 Hz only while mounted -> <0.3ms CPU, ~0 MB RAM.
 */
export const ColorScopes: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [mode, setMode] = useState<ScopeMode>('waveform');
  const modeRef = useRef<ScopeMode>(mode);
  modeRef.current = mode;

  useEffect(() => {
    const draw = (sample: ScopeSample) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      ctx.fillStyle = '#07090D';
      ctx.fillRect(0, 0, w, h);

      // Subtle IRE graticule lines (0, 25, 50, 75, 100%)
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.lineWidth = 1;
      for (const frac of [0.25, 0.5, 0.75]) {
        const gy = Math.round(h * frac) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }

      const { width: sw, height: sh, rgba } = sample;

      if (modeRef.current === 'waveform') {
        // RGB Parade / Luma Waveform scatter
        const colScale = w / sw;
        ctx.fillStyle = 'rgba(34, 211, 238, 0.36)';
        for (let y = 0; y < sh; y++) {
          for (let x = 0; x < sw; x++) {
            const idx = (y * sw + x) * 4;
            const r = rgba[idx];
            const g = rgba[idx + 1];
            const b = rgba[idx + 2];
            const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
            const px = x * colScale;
            const py = (1 - luma) * (h - 2) + 1;
            ctx.fillRect(px, py, Math.max(1.5, colScale * 0.8), 1.4);
          }
        }
      } else {
        // 64-bin RGB Histogram
        const bins = 64;
        const rH = new Uint32Array(bins);
        const gH = new Uint32Array(bins);
        const bH = new Uint32Array(bins);
        let maxBin = 1;
        for (let i = 0; i < rgba.length; i += 4) {
          const rb = rgba[i] >> 2;
          const gb = rgba[i + 1] >> 2;
          const bb = rgba[i + 2] >> 2;
          rH[rb]++;
          gH[gb]++;
          bH[bb]++;
          if (rH[rb] > maxBin) maxBin = rH[rb];
          if (gH[gb] > maxBin) maxBin = gH[gb];
          if (bH[bb] > maxBin) maxBin = bH[bb];
        }

        const drawChannel = (arr: Uint32Array, fill: string, stroke: string) => {
          ctx.beginPath();
          ctx.moveTo(0, h);
          for (let i = 0; i < bins; i++) {
            const x = (i / (bins - 1)) * w;
            const y = h - (arr[i] / maxBin) * (h - 6);
            ctx.lineTo(x, y);
          }
          ctx.lineTo(w, h);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        };

        ctx.globalCompositeOperation = 'screen';
        drawChannel(rH, 'rgba(239, 68, 68, 0.35)', 'rgba(248, 113, 113, 0.85)');
        drawChannel(gH, 'rgba(34, 197, 94, 0.35)', 'rgba(74, 222, 128, 0.85)');
        drawChannel(bH, 'rgba(59, 130, 246, 0.35)', 'rgba(96, 165, 250, 0.85)');
        ctx.globalCompositeOperation = 'source-over';
      }
    };

    return subscribeScopeSamples(draw);
  }, []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 600 }}>
          LIVE SCOPE (12 Hz)
        </span>
        <div className="segmented">
          <button
            className={mode === 'waveform' ? 'active' : ''}
            style={{ minWidth: 52, height: 18, fontSize: 9.5 }}
            onClick={() => setMode('waveform')}
          >
            Wave
          </button>
          <button
            className={mode === 'histogram' ? 'active' : ''}
            style={{ minWidth: 52, height: 18, fontSize: 9.5 }}
            onClick={() => setMode('histogram')}
          >
            RGB
          </button>
        </div>
      </div>
      <canvas
        ref={canvasRef}
        width={268}
        height={82}
        style={{
          width: '100%',
          height: 82,
          borderRadius: 6,
          border: '1px solid var(--border-subtle)',
          display: 'block',
        }}
      />
    </div>
  );
};
