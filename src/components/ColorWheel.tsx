import React, { useEffect, useRef } from 'react';

interface ColorWheelProps {
  label: string;
  value: [number, number, number]; // RGB offset [-0.5..0.5]
  onChange: (rgb: [number, number, number]) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}

/**
 * Interactive Canvas 3-Way Color Wheel (Lift / Gamma / Gain).
 * Maps polar (angle, radius) to balanced RGB chromatic shifts; double-click resets.
 */
export const ColorWheel: React.FC<ColorWheelProps> = ({
  label,
  value,
  onChange,
  onDragStart,
  onDragEnd,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);

  // Inverse approximate handle position from RGB delta
  const rx = (value[0] - 0.5 * (value[1] + value[2])) * 1.4;
  const ry = ((value[1] - value[2]) * 0.866) * 1.4;
  const clampedR = Math.min(1, Math.hypot(rx, ry));
  const ang = Math.atan2(ry, rx);
  const hx = Math.cos(ang) * clampedR;
  const hy = Math.sin(ang) * clampedR;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const sz = canvas.width;
    const c = sz / 2;
    const rad = sz / 2 - 4;

    ctx.clearRect(0, 0, sz, sz);

    // Draw chromatic hue wheel
    for (let deg = 0; deg < 360; deg += 3) {
      const a0 = ((deg - 1.6) * Math.PI) / 180;
      const a1 = ((deg + 1.6) * Math.PI) / 180;
      const grad = ctx.createRadialGradient(c, c, 2, c, c, rad);
      grad.addColorStop(0, '#1B2230');
      grad.addColorStop(1, `hsl(${deg}, 78%, 52%)`);
      ctx.beginPath();
      ctx.moveTo(c, c);
      ctx.arc(c, c, rad, a0, a1);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Outer precision ring & crosshair
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(c, c, rad, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.moveTo(c - rad, c);
    ctx.lineTo(c + rad, c);
    ctx.moveTo(c, c - rad);
    ctx.lineTo(c, c + rad);
    ctx.stroke();

    // Handle puck
    const px = c + hx * (rad - 6);
    const py = c + hy * (rad - 6);
    ctx.beginPath();
    ctx.arc(px, py, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#FF5436';
    ctx.stroke();
  }, [hx, hy]);

  const updateFromPointer = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width / 2 - 4;
    let dx = (clientX - cx) / maxR;
    let dy = (clientY - cy) / maxR;
    const dist = Math.hypot(dx, dy);
    if (dist > 1) {
      dx /= dist;
      dy /= dist;
    }

    const strength = Math.min(1, dist) * 0.42;
    const angle = Math.atan2(dy, dx);
    // Project angle onto R (0 rad), G (+120 deg), B (-120 deg)
    const r = Math.cos(angle) * strength;
    const g = Math.cos(angle - (2 * Math.PI) / 3) * strength;
    const b = Math.cos(angle + (2 * Math.PI) / 3) * strength;
    onChange([
      Math.round(r * 1000) / 1000,
      Math.round(g * 1000) / 1000,
      Math.round(b * 1000) / 1000,
    ]);
  };

  return (
    <div className="wheel-box">
      <canvas
        ref={canvasRef}
        width={82}
        height={82}
        style={{ width: 82, height: 82, cursor: 'crosshair', display: 'block' }}
        onPointerDown={(e) => {
          draggingRef.current = true;
          onDragStart();
          e.currentTarget.setPointerCapture(e.pointerId);
          updateFromPointer(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) updateFromPointer(e.clientX, e.clientY);
        }}
        onPointerUp={() => {
          if (draggingRef.current) {
            draggingRef.current = false;
            onDragEnd();
          }
        }}
        onDoubleClick={() => {
          onDragStart();
          onChange([0, 0, 0]);
          onDragEnd();
        }}
        title={`${label} (double-click to reset)`}
      />
      <span className="wheel-label">{label}</span>
    </div>
  );
};
