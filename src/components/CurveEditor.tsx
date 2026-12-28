import React, { useMemo, useRef, useState } from 'react';
import { Activity, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { evaluateKeyframedValue, useEditorStore } from '../state/editorStore';
import { evaluateSpeedRampSpeed } from '../lib/speedRamp';
import type { EasingKind, KeyframableProperty, SpeedRampPoint } from '../types/project';

const CURVE_PROPS: { id: KeyframableProperty | 'speedRamp'; label: string; min: number; max: number; unit: string }[] = [
  { id: 'speedRamp', label: 'Speed', min: 0.1, max: 4.0, unit: 'x' },
  { id: 'scale', label: 'Scale', min: 0.2, max: 3.0, unit: 'x' },
  { id: 'x', label: 'Pos X', min: -1, max: 1, unit: '' },
  { id: 'y', label: 'Pos Y', min: -1, max: 1, unit: '' },
  { id: 'z', label: 'Depth Z', min: -1.5, max: 1.5, unit: '' },
  { id: 'rotX', label: 'Pitch X', min: -90, max: 90, unit: '°' },
  { id: 'rotY', label: 'Yaw Y', min: -90, max: 90, unit: '°' },
  { id: 'rotation', label: 'Roll', min: -180, max: 180, unit: '°' },
  { id: 'opacity', label: 'Opacity', min: 0, max: 1, unit: '' },
  { id: 'volume', label: 'Volume', min: 0, max: 2, unit: '' },
];

const BEZIER_PRESETS: { label: string; easing: EasingKind; bezier?: [number, number, number, number] }[] = [
  { label: 'Linear', easing: 'linear' },
  { label: 'Ease', easing: 'bezier', bezier: [0.42, 0, 0.58, 1] },
  { label: 'Whip', easing: 'bezier', bezier: [0.16, 1, 0.3, 1] },
  { label: 'Snap', easing: 'bezier', bezier: [0.68, -0.35, 0.27, 1.35] },
];

const SPEED_PRESETS: { label: string; pts: (dur: number) => SpeedRampPoint[] }[] = [
  {
    label: 'Hero Ramp',
    pts: (d) => [
      { id: 'sr1', timeOffsetSec: 0, speed: 2.5, easing: 'easeInOut' },
      { id: 'sr2', timeOffsetSec: d * 0.32, speed: 0.35, easing: 'easeInOut' },
      { id: 'sr3', timeOffsetSec: d * 0.72, speed: 0.35, easing: 'easeInOut' },
      { id: 'sr4', timeOffsetSec: d, speed: 2.5, easing: 'easeInOut' },
    ],
  },
  {
    label: 'Bullet Time',
    pts: (d) => [
      { id: 'sr1', timeOffsetSec: 0, speed: 1.0, easing: 'easeOut' },
      { id: 'sr2', timeOffsetSec: d * 0.25, speed: 0.2, easing: 'easeInOut' },
      { id: 'sr3', timeOffsetSec: d * 0.8, speed: 0.2, easing: 'easeInOut' },
      { id: 'sr4', timeOffsetSec: d, speed: 1.4, easing: 'easeOut' },
    ],
  },
  {
    label: 'Hype Flash',
    pts: (d) => [
      { id: 'sr1', timeOffsetSec: 0, speed: 3.5, easing: 'easeOut' },
      { id: 'sr2', timeOffsetSec: d * 0.45, speed: 0.5, easing: 'easeInOut' },
      { id: 'sr3', timeOffsetSec: d, speed: 1.0, easing: 'easeOut' },
    ],
  },
];

export const CurveEditor: React.FC = () => {
  const open = useEditorStore((s) => s.curveEditorOpen);
  const prop = useEditorStore((s) => s.curveEditorProp);
  const setCurveEditorOpen = useEditorStore((s) => s.setCurveEditorOpen);
  const clip = useEditorStore((s) => s.clips.find((c) => c.id === s.selectedClipId) ?? null);
  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const setKeyframeValueAt = useEditorStore((s) => s.setKeyframeValueAt);
  const updateKeyframe = useEditorStore((s) => s.updateKeyframe);
  const deleteKeyframe = useEditorStore((s) => s.deleteKeyframe);
  const setClipSpeedRamp = useEditorStore((s) => s.setClipSpeedRamp);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const meta = CURVE_PROPS.find((p) => p.id === prop) ?? CURVE_PROPS[0];

  const dur = Math.max(0.2, clip?.durationSec ?? 1);
  const localT = clip ? Math.max(0, Math.min(dur, currentTimeSec - clip.startSec)) : 0;

  const nodes = useMemo(() => {
    if (!clip) return [];
    if (prop === 'speedRamp') {
      const pts = clip.speedRamp ?? [];
      return [...pts]
        .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec)
        .map((p) => ({
          id: p.id,
          t: p.timeOffsetSec,
          v: p.speed,
          easing: p.easing ?? 'easeInOut',
          bezier: undefined as [number, number, number, number] | undefined,
        }));
    }
    const kfs = clip.keyframes[prop] ?? [];
    return [...kfs]
      .sort((a, b) => a.timeOffsetSec - b.timeOffsetSec)
      .map((k) => ({
        id: k.id,
        t: k.timeOffsetSec,
        v: k.value,
        easing: k.easing,
        bezier: k.bezier,
      }));
  }, [clip, prop]);

  const pathD = useMemo(() => {
    if (!clip) return '';
    const W = 720;
    const H = 104;
    const padX = 14;
    const padY = 10;
    const innerW = W - padX * 2;
    const innerH = H - padY * 2;
    const samples = 96;
    const parts: string[] = [];
    for (let i = 0; i <= samples; i++) {
      const u = i / samples;
      const t = u * dur;
      const val =
        prop === 'speedRamp'
          ? evaluateSpeedRampSpeed(clip, t)
          : evaluateKeyframedValue(clip, prop, t);
      const normY = (val - meta.min) / Math.max(1e-5, meta.max - meta.min);
      const x = padX + u * innerW;
      const y = padY + (1 - Math.max(0, Math.min(1, normY))) * innerH;
      parts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
    }
    return parts.join(' ');
  }, [clip, dur, meta.max, meta.min, prop]);

  if (!open) return null;

  const W = 720;
  const H = 104;
  const padX = 14;
  const padY = 10;
  const innerW = W - padX * 2;
  const innerH = H - padY * 2;

  const toXY = (t: number, v: number) => {
    const u = Math.max(0, Math.min(1, t / dur));
    const ny = Math.max(0, Math.min(1, (v - meta.min) / Math.max(1e-5, meta.max - meta.min)));
    return { x: padX + u * innerW, y: padY + (1 - ny) * innerH };
  };

  const clientToTV = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return { t: 0, v: meta.min };
    const rect = svg.getBoundingClientRect();
    const sx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * W;
    const sy = ((e.clientY - rect.top) / Math.max(1, rect.height)) * H;
    const u = Math.max(0, Math.min(1, (sx - padX) / innerW));
    const ny = Math.max(0, Math.min(1, 1 - (sy - padY) / innerH));
    return {
      t: Number((u * dur).toFixed(3)),
      v: Number((meta.min + ny * (meta.max - meta.min)).toFixed(3)),
    };
  };

  const handleSvgDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!clip) return;
    const { t, v } = clientToTV(e);
    if (prop === 'speedRamp') {
      const next: SpeedRampPoint[] = [
        ...(clip.speedRamp ?? [
          { id: 'sr_start', timeOffsetSec: 0, speed: clip.speed || 1, easing: 'easeInOut' },
          { id: 'sr_end', timeOffsetSec: dur, speed: clip.speed || 1, easing: 'easeInOut' },
        ]),
        { id: `sr_${Math.random().toString(36).slice(2, 7)}`, timeOffsetSec: t, speed: v, easing: 'easeInOut' },
      ];
      setClipSpeedRamp(clip.id, next);
    } else {
      setKeyframeValueAt(clip.id, prop, t, v, 'bezier');
    }
  };

  const handlePointerMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!draggingId || !clip) return;
    const { t, v } = clientToTV(e);
    if (prop === 'speedRamp') {
      const next = (clip.speedRamp ?? []).map((p) =>
        p.id === draggingId ? { ...p, timeOffsetSec: t, speed: Math.max(0.1, Math.min(4, v)) } : p
      );
      setClipSpeedRamp(clip.id, next, false);
    } else {
      updateKeyframe(clip.id, prop, draggingId, { timeOffsetSec: t, value: v });
    }
    setCurrentTime(clip.startSec + t);
  };

  const handleDeleteSelected = () => {
    if (!clip || !selectedId) return;
    if (prop === 'speedRamp') {
      setClipSpeedRamp(
        clip.id,
        (clip.speedRamp ?? []).filter((p) => p.id !== selectedId)
      );
    } else {
      deleteKeyframe(clip.id, prop, selectedId);
    }
    setSelectedId(null);
  };

  const applyBezierPreset = (easing: EasingKind, bezier?: [number, number, number, number]) => {
    if (!clip || !selectedId || prop === 'speedRamp') return;
    updateKeyframe(clip.id, prop, selectedId, { easing, bezier });
  };

  const playheadX = padX + (localT / dur) * innerW;

  return (
    <div
      style={{
        height: 164,
        flexShrink: 0,
        background: '#111520',
        borderTop: '1px solid rgba(148,163,184,0.16)',
        display: 'flex',
        flexDirection: 'column',
        padding: '6px 12px',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto' }}>
          <Activity size={13} style={{ color: '#22D3EE', flexShrink: 0 }} />
          <span style={{ fontSize: 11, fontWeight: 700, color: '#E2E8F0', marginRight: 4 }}>
            CURVES
          </span>
          {CURVE_PROPS.map((p) => (
            <button
              key={p.id}
              className={`chip-btn ${prop === p.id ? 'active' : ''}`}
              style={{ fontSize: 10, padding: '2px 7px' }}
              onClick={() => {
                setSelectedId(null);
                setCurveEditorOpen(true, p.id);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          {clip && prop === 'speedRamp' && (
            <>
              {SPEED_PRESETS.map((sp) => (
                <button
                  key={sp.label}
                  className="chip-btn"
                  style={{ fontSize: 10, padding: '2px 7px' }}
                  onClick={() => setClipSpeedRamp(clip.id, sp.pts(dur))}
                >
                  <Sparkles size={10} /> {sp.label}
                </button>
              ))}
              {(clip.speedRamp?.length ?? 0) > 0 && (
                <button
                  className="chip-btn"
                  style={{ fontSize: 10, padding: '2px 7px' }}
                  onClick={() => setClipSpeedRamp(clip.id, [])}
                >
                  Reset
                </button>
              )}
            </>
          )}
          {clip && prop !== 'speedRamp' && selectedId && (
            <>
              {BEZIER_PRESETS.map((bp) => (
                <button
                  key={bp.label}
                  className="chip-btn"
                  style={{ fontSize: 10, padding: '2px 6px' }}
                  onClick={() => applyBezierPreset(bp.easing, bp.bezier)}
                >
                  {bp.label}
                </button>
              ))}
            </>
          )}
          {clip && (
            <button
              className="chip-btn"
              style={{ fontSize: 10, padding: '2px 7px' }}
              onClick={() => {
                if (prop === 'speedRamp') {
                  const base = clip.speedRamp?.length
                    ? clip.speedRamp
                    : [
                        { id: 'sr_0', timeOffsetSec: 0, speed: clip.speed || 1, easing: 'easeInOut' as EasingKind },
                        { id: 'sr_1', timeOffsetSec: dur, speed: clip.speed || 1, easing: 'easeInOut' as EasingKind },
                      ];
                  setClipSpeedRamp(clip.id, [
                    ...base,
                    { id: `sr_${Math.random().toString(36).slice(2, 6)}`, timeOffsetSec: localT, speed: evaluateSpeedRampSpeed(clip, localT), easing: 'easeInOut' },
                  ]);
                } else {
                  setKeyframeValueAt(clip.id, prop, localT, evaluateKeyframedValue(clip, prop, localT), 'bezier');
                }
              }}
              title="Add node at playhead"
            >
              <Plus size={11} />
            </button>
          )}
          {selectedId && (
            <button
              className="chip-btn"
              style={{ fontSize: 10, padding: '2px 7px', color: '#FCA5A5' }}
              onClick={handleDeleteSelected}
              title="Delete selected node"
            >
              <Trash2 size={11} />
            </button>
          )}
          <button
            className="icon-btn"
            onClick={() => setCurveEditorOpen(false)}
            title="Close Curve Editor"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {!clip ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: '#64748B' }}>
          Select a clip to edit keyframes or speed ramps
        </div>
      ) : (
        <div style={{ flex: 1, position: 'relative', background: '#0B0E17', borderRadius: 10, overflow: 'hidden' }}>
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            style={{ width: '100%', height: '100%', display: 'block', cursor: draggingId ? 'grabbing' : 'crosshair' }}
            onDoubleClick={handleSvgDoubleClick}
            onMouseMove={handlePointerMove}
            onMouseUp={() => setDraggingId(null)}
            onMouseLeave={() => setDraggingId(null)}
          >
            {/* Reference gridlines */}
            {[0.25, 0.5, 0.75].map((r) => (
              <line
                key={r}
                x1={padX}
                x2={W - padX}
                y1={padY + r * innerH}
                y2={padY + r * innerH}
                stroke="rgba(148,163,184,0.12)"
                strokeDasharray="3 4"
              />
            ))}
            {/* Evaluated curve */}
            <path d={pathD} fill="none" stroke={prop === 'speedRamp' ? '#FACC15' : '#22D3EE'} strokeWidth="2.2" />
            {/* Playhead */}
            <line x1={playheadX} x2={playheadX} y1={0} y2={H} stroke="#FF5436" strokeWidth="1.2" opacity={0.85} />
            {/* Draggable nodes */}
            {nodes.map((n) => {
              const pt = toXY(n.t, n.v);
              const isSel = selectedId === n.id;
              return (
                <g
                  key={n.id}
                  onMouseDown={(ev) => {
                    ev.stopPropagation();
                    setSelectedId(n.id);
                    setDraggingId(n.id);
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (prop === 'speedRamp') {
                      setClipSpeedRamp(
                        clip.id,
                        (clip.speedRamp ?? []).filter((p) => p.id !== n.id)
                      );
                    } else {
                      deleteKeyframe(clip.id, prop, n.id);
                    }
                  }}
                  style={{ cursor: 'grab' }}
                >
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={isSel ? 6 : 4.5}
                    fill={isSel ? '#FACC15' : '#0F172A'}
                    stroke={prop === 'speedRamp' ? '#FACC15' : '#22D3EE'}
                    strokeWidth="2"
                  />
                </g>
              );
            })}
          </svg>
          <div
            style={{
              position: 'absolute',
              right: 8,
              bottom: 4,
              fontSize: 10,
              color: '#64748B',
              pointerEvents: 'none',
            }}
          >
            Double-click to add · Right-click to remove · {meta.min}..{meta.max}
            {meta.unit}
          </div>
        </div>
      )}
    </div>
  );
};
