import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Box,
  Diamond,
  FolderOpen,
  Italic,
  Layers,
  Play,
  RotateCcw,
  Save,
  Scissors,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import {
  evaluateKeyframedValue,
  useEditorStore,
  type InspectorTab,
} from '../state/editorStore';
import { ColorWheel } from './ColorWheel';
import { ColorScopes } from './ColorScopes';
import { MotionTrackSection } from './MotionTrackSection';
import { parseCubeLutText, setCachedCubeLut } from '../lib/cubeLut';
import {
  deleteMotionPreset,
  importMediaFiles,
  listMotionPresets,
  pickCubeLutFile,
  readTextFile,
  saveMotionPreset,
  segmentClipSubject,
  separateAudioStems,
} from '../lib/tauriBridge';
import {
  CURATED_STUDIO_FONTS,
  LUT_PRESETS,
  TEXT_ANIMATION_OPTIONS,
  TRANSITION_OPTIONS,
} from '../lib/formatters';
import {
  defaultAudioFx,
  defaultChromaKey,
  defaultColorGrade,
  defaultMask,
  defaultModel3DConfig,
  defaultTransform,
  type AudioReactiveTarget,
  type BlendMode,
  type KeyframableProperty,
  type LightPreset3D,
  type MaskShape,
  type MotionPreset,
  type ShakeMode,
  type TextAnimationKind,
  type TransitionKind,
} from '../types/project';

const TABS: { id: InspectorTab; label: string }[] = [
  { id: 'transform', label: 'Transform' },
  { id: 'color', label: 'Color' },
  { id: 'transitions', label: 'FX' },
  { id: 'text', label: 'Text' },
  { id: 'audio', label: 'Audio' },
];

export const Inspector: React.FC = () => {
  const activeTab = useEditorStore((s) => s.activeInspectorTab);
  const setTab = useEditorStore((s) => s.setInspectorTab);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const systemFonts = useEditorStore((s) => s.systemFonts);
  const clip = useEditorStore((s) => s.clips.find((c) => c.id === s.selectedClipId) ?? null);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const setPlaying = useEditorStore((s) => s.setPlaying);

  const fontChoices = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const f of [...CURATED_STUDIO_FONTS, ...systemFonts]) {
      const k = f.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(f);
      }
    }
    return out;
  }, [systemFonts]);

  const updateClipTransform = useEditorStore((s) => s.updateClipTransform);
  const updateClipModel3D = useEditorStore((s) => s.updateClipModel3D);
  const setClipAudioReactive = useEditorStore((s) => s.setClipAudioReactive);
  const setClipSubjectMatte = useEditorStore((s) => s.setClipSubjectMatte);
  const applyMotionPresetToClip = useEditorStore((s) => s.applyMotionPresetToClip);
  const setCurveEditorOpen = useEditorStore((s) => s.setCurveEditorOpen);
  const maskEditActive = useEditorStore((s) => s.maskEditActive);
  const setMaskEditActive = useEditorStore((s) => s.setMaskEditActive);
  const media = useEditorStore((s) => s.media);
  const tracks = useEditorStore((s) => s.tracks);
  const addMediaAssets = useEditorStore((s) => s.addMediaAssets);
  const updateTrack = useEditorStore((s) => s.updateTrack);
  const updateClipKenBurns = useEditorStore((s) => s.updateClipKenBurns);
  const updateClipColor = useEditorStore((s) => s.updateClipColor);
  const updateClipChromaKey = useEditorStore((s) => s.updateClipChromaKey);
  const updateClipMask = useEditorStore((s) => s.updateClipMask);
  const updateClipAudioFx = useEditorStore((s) => s.updateClipAudioFx);
  const detachAudioFromClip = useEditorStore((s) => s.detachAudioFromClip);
  const showScopes = useEditorStore((s) => s.showScopes);
  const toggleScopes = useEditorStore((s) => s.toggleScopes);
  const showToast = useEditorStore((s) => s.showToast);
  const updateClipProps = useEditorStore((s) => s.updateClipProps);
  const updateClipText = useEditorStore((s) => s.updateClipText);
  const updateClipGraphic = useEditorStore((s) => s.updateClipGraphic);
  const setClipTransition = useEditorStore((s) => s.setClipTransition);
  const toggleKeyframe = useEditorStore((s) => s.toggleKeyframe);
  const beginBatchEdit = useEditorStore((s) => s.beginBatchEdit);
  const endBatchEdit = useEditorStore((s) => s.endBatchEdit);

  const [presets, setPresets] = useState<MotionPreset[]>([]);
  const [cutoutBusy, setCutoutBusy] = useState(false);
  const [stemBusy, setStemBusy] = useState(false);

  useEffect(() => {
    void listMotionPresets().then(setPresets).catch(() => {});
  }, []);

  const clipAsset = clip?.mediaId ? media.find((m) => m.id === clip.mediaId) ?? null : null;
  const clipTrack = clip ? tracks.find((t) => t.id === clip.trackId) ?? null : null;

  const localT = clip ? Math.max(0, Math.min(clip.durationSec, currentTimeSec - clip.startSec)) : 0;

  const hasKfAtPlayhead = (prop: KeyframableProperty): boolean => {
    if (!clip) return false;
    const list = clip.keyframes[prop] ?? [];
    return list.some((k) => Math.abs(k.timeOffsetSec - localT) < 0.06);
  };

  return (
    <aside className="panel panel-right">
      <div className="panel-header">
        <div className="tab-strip">
          {TABS.map((t) => (
            <button
              key={t.id}
              className={`tab-btn ${activeTab === t.id ? 'active' : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="inspector-body scroll-y">
        {!clip ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-muted)',
              fontSize: 11.5,
            }}
          >
            Select a clip to inspect
          </div>
        ) : (
          <>
            {activeTab === 'transform' && (
              <>
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Geometry & Keyframes</span>
                    <button
                      className="icon-btn square"
                      style={{ width: 20, height: 20 }}
                      onClick={() => updateClipTransform(clip.id, defaultTransform(), true)}
                      title="Reset Transform"
                    >
                      <RotateCcw size={11} />
                    </button>
                  </div>

                  {(
                    [
                      { prop: 'x', label: 'Pos X', min: -1, max: 1, step: 0.01, fmt: (v: number) => `${Math.round(v * 100)}%` },
                      { prop: 'y', label: 'Pos Y', min: -1, max: 1, step: 0.01, fmt: (v: number) => `${Math.round(v * 100)}%` },
                      { prop: 'scale', label: 'Scale', min: 0.1, max: 3.5, step: 0.01, fmt: (v: number) => `${Math.round(v * 100)}%` },
                      { prop: 'rotation', label: 'Rotate', min: -180, max: 180, step: 0.5, fmt: (v: number) => `${v.toFixed(0)}°` },
                      { prop: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, fmt: (v: number) => `${Math.round(v * 100)}%` },
                    ] as const
                  ).map((cfg) => {
                    const val = evaluateKeyframedValue(clip, cfg.prop, localT);
                    const kfActive = hasKfAtPlayhead(cfg.prop);
                    const hasAnyKf = (clip.keyframes[cfg.prop]?.length ?? 0) > 0;
                    return (
                      <div key={cfg.prop} className="param-row">
                        <span className="param-label">{cfg.label}</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={cfg.min}
                          max={cfg.max}
                          step={cfg.step}
                          value={val}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipTransform(clip.id, { [cfg.prop]: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{cfg.fmt(val)}</span>
                        <button
                          className={`kf-btn ${kfActive || hasAnyKf ? 'active' : ''}`}
                          onClick={() => toggleKeyframe(clip.id, cfg.prop)}
                          title={`Toggle ${cfg.label} keyframe at playhead`}
                        >
                          <Diamond size={11} fill={kfActive ? 'currentColor' : 'none'} />
                        </button>
                      </div>
                    );
                  })}

                  <div className="param-row" style={{ marginTop: 4 }}>
                    <span className="param-label">Blend</span>
                    <select
                      className="studio-select"
                      style={{ padding: '3px 6px' }}
                      value={clip.transform.blendMode}
                      onChange={(e) =>
                        updateClipTransform(
                          clip.id,
                          { blendMode: e.target.value as BlendMode },
                          true
                        )
                      }
                    >
                      <option value="normal">Normal</option>
                      <option value="multiply">Multiply</option>
                      <option value="screen">Screen</option>
                      <option value="overlay">Overlay</option>
                      <option value="add">Additive</option>
                    </select>
                  </div>

                  <div className="param-row">
                    <span className="param-label">Shake</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={clip.transform.shake ?? 0}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipTransform(clip.id, { shake: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">
                      {Math.round((clip.transform.shake ?? 0) * 100)}%
                    </span>
                  </div>

                  {(clip.transform.shake ?? 0) > 0.005 && (
                    <div className="param-row">
                      <span className="param-label">Shake Curve</span>
                      <select
                        className="studio-select"
                        style={{ padding: '3px 6px' }}
                        value={clip.transform.shakeMode ?? 'smooth'}
                        onChange={(e) =>
                          updateClipTransform(
                            clip.id,
                            { shakeMode: e.target.value as ShakeMode },
                            true
                          )
                        }
                      >
                        <option value="smooth">Smooth Sway</option>
                        <option value="impact-burst">Impact Burst (150ms Jolt)</option>
                      </select>
                    </div>
                  )}
                </div>

                {/* 2.5D / 3D Perspective & Shutter-Angle Motion Blur */}
                <div className="inspector-section">
                  <div className="section-title">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Box size={12} color="#22D3EE" /> 3D Space & Motion Blur
                    </span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        className="chip-btn"
                        style={{ fontSize: 10, padding: '1px 6px' }}
                        onClick={() => setCurveEditorOpen(true, 'speedRamp')}
                        title="Open Bezier Curve & Speed Ramp Editor"
                      >
                        <Activity size={10} /> Curves
                      </button>
                      <button
                        className="icon-btn square"
                        style={{ width: 20, height: 20 }}
                        onClick={() =>
                          updateClipTransform(
                            clip.id,
                            { z: 0, rotX: 0, rotY: 0, perspectiveFov: 45, backfaceCull: false, motionBlur: 0 },
                            true
                          )
                        }
                        title="Reset 3D Perspective"
                      >
                        <RotateCcw size={11} />
                      </button>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                    {(
                      [
                        ['Flat', { z: 0, rotX: 0, rotY: 0 }],
                        ['Card L', { z: -0.1, rotX: 4, rotY: 28 }],
                        ['Card R', { z: -0.1, rotX: 4, rotY: -28 }],
                        ['Tilt Up', { z: -0.12, rotX: -24, rotY: 0 }],
                      ] as const
                    ).map(([lbl, vals]) => (
                      <button
                        key={lbl}
                        className="btn-secondary"
                        style={{ flex: 1, height: 22, fontSize: 10, padding: '0 4px' }}
                        onClick={() => updateClipTransform(clip.id, vals, true)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  {(
                    [
                      ['z', 'Depth Z', -1.5, 1.5, 0.02, ''],
                      ['rotX', 'Pitch X', -180, 180, 1, '°'],
                      ['rotY', 'Yaw Y', -180, 180, 1, '°'],
                    ] as const
                  ).map(([prop, lbl, min, max, step, unit]) => {
                    const val = evaluateKeyframedValue(clip, prop, localT);
                    return (
                      <div key={prop} className="param-row">
                        <button
                          className={`kf-btn ${hasKfAtPlayhead(prop) ? 'active' : ''}`}
                          onClick={() => toggleKeyframe(clip.id, prop)}
                          title={`Toggle ${lbl} keyframe`}
                        >
                          <Diamond size={10} />
                        </button>
                        <span className="param-label">{lbl}</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={min}
                          max={max}
                          step={step}
                          value={val}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipTransform(clip.id, { [prop]: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">
                          {unit === '°' ? `${Math.round(val)}°` : val.toFixed(2)}
                        </span>
                      </div>
                    );
                  })}
                  <div className="param-row">
                    <span className="param-label">FOV</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={20}
                      max={90}
                      step={1}
                      value={clip.transform.perspectiveFov ?? 45}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipTransform(clip.id, { perspectiveFov: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">
                      {Math.round(clip.transform.perspectiveFov ?? 45)}°
                    </span>
                  </div>
                  <div className="param-row">
                    <span className="param-label">Motion Blur</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={clip.transform.motionBlur ?? 0}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipTransform(clip.id, { motionBlur: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">
                      {Math.round((clip.transform.motionBlur ?? 0) * 100)}%
                    </span>
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(clip.transform.backfaceCull)}
                      onChange={(e) =>
                        updateClipTransform(clip.id, { backfaceCull: e.target.checked }, true)
                      }
                    />
                    Backface Cull (hide reverse side on flips)
                  </label>
                </div>

                {/* Dedicated 3D Model (.GLB/.GLTF) Inspector */}
                {clip.kind === 'model3d' && (() => {
                  const m3 = { ...defaultModel3DConfig(), ...(clip.model3d ?? {}) };
                  const anims = clipAsset?.modelAnimations ?? [];
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Layers size={12} color="#FACC15" /> 3D Model (.GLB)
                        </span>
                      </div>
                      {anims.length > 0 && (
                        <div className="param-row">
                          <span className="param-label">Animation</span>
                          <select
                            className="studio-select"
                            style={{ padding: '3px 6px' }}
                            value={m3.animationName ?? anims[0]}
                            onChange={(e) =>
                              updateClipModel3D(clip.id, { animationName: e.target.value }, true)
                            }
                          >
                            {anims.map((an) => (
                              <option key={an} value={an}>
                                {an}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: 4 }}>
                        {(['studio', 'dramatic', 'neon', 'flat'] as LightPreset3D[]).map((lp) => (
                          <button
                            key={lp}
                            className={`btn-secondary ${m3.lightPreset === lp ? 'active' : ''}`}
                            style={{ flex: 1, height: 22, fontSize: 10, padding: '0 4px', textTransform: 'capitalize' }}
                            onClick={() => updateClipModel3D(clip.id, { lightPreset: lp }, true)}
                          >
                            {lp}
                          </button>
                        ))}
                      </div>
                      <div className="param-row">
                        <span className="param-label">Auto-Spin Y</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={-180}
                          max={180}
                          step={5}
                          value={m3.autoSpinYDegPerSec ?? 0}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipModel3D(clip.id, { autoSpinYDegPerSec: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{Math.round(m3.autoSpinYDegPerSec ?? 0)}°/s</span>
                      </div>
                      <div className="param-row">
                        <span className="param-label">Anim Speed</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0}
                          max={3}
                          step={0.1}
                          value={m3.animationSpeed ?? 1}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipModel3D(clip.id, { animationSpeed: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{(m3.animationSpeed ?? 1).toFixed(1)}x</span>
                      </div>
                    </div>
                  );
                })()}

                {/* Reusable Motion Presets */}
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Motion Presets</span>
                    <button
                      className="chip-btn"
                      style={{ fontSize: 10, padding: '1px 6px' }}
                      onClick={async () => {
                        const preset: MotionPreset = {
                          id: `preset_${Date.now().toString(36)}`,
                          name: `${clip.name.slice(0, 14)} Style`,
                          category: clip.kind,
                          createdAt: new Date().toISOString(),
                          transform: { ...clip.transform },
                          color: { ...clip.color },
                          keyframes: { ...clip.keyframes },
                          model3d: clip.model3d ?? null,
                        };
                        try {
                          await saveMotionPreset(preset);
                          const refreshed = await listMotionPresets();
                          setPresets(refreshed);
                          showToast(`Saved preset "${preset.name}"`);
                        } catch (e) {
                          showToast(`Save preset failed: ${String(e)}`);
                        }
                      }}
                    >
                      <Save size={10} /> Save
                    </button>
                  </div>
                  {presets.length === 0 ? (
                    <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      Save 2.5D/3D, color & keyframe styles for 1-click reuse.
                    </span>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {presets.map((pr) => (
                        <div key={pr.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                          <button
                            className="chip-btn"
                            style={{ fontSize: 10, padding: '2px 7px' }}
                            onClick={() => {
                              applyMotionPresetToClip(clip.id, pr);
                              showToast(`Applied "${pr.name}"`);
                            }}
                          >
                            {pr.name}
                          </button>
                          <button
                            className="icon-btn square"
                            style={{ width: 18, height: 18 }}
                            onClick={async () => {
                              await deleteMotionPreset(pr.id);
                              setPresets(await listMotionPresets());
                            }}
                            title="Delete preset"
                          >
                            <X size={9} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Per-Clip Viewport Panel Clip-Rect Mask (Native Split-Screen Containment) */}
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Panel Clip Mask</span>
                    {clip.transform.viewportMask && (
                      <button
                        className="icon-btn square"
                        style={{ width: 20, height: 20 }}
                        onClick={() => updateClipTransform(clip.id, { viewportMask: null }, true)}
                        title="Clear Panel Mask"
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      className={`btn-secondary ${!clip.transform.viewportMask ? 'active' : ''}`}
                      style={{ flex: 1, height: 24, fontSize: 10, padding: '0 4px' }}
                      onClick={() => updateClipTransform(clip.id, { viewportMask: null }, true)}
                    >
                      Off
                    </button>
                    <button
                      className="btn-secondary"
                      style={{ flex: 1, height: 24, fontSize: 10, padding: '0 4px' }}
                      onClick={() =>
                        updateClipTransform(
                          clip.id,
                          { viewportMask: { x: 0, y: 0, w: 1, h: 0.3833 } },
                          true
                        )
                      }
                    >
                      Top Cam
                    </button>
                    <button
                      className="btn-secondary"
                      style={{ flex: 1, height: 24, fontSize: 10, padding: '0 4px' }}
                      onClick={() =>
                        updateClipTransform(
                          clip.id,
                          { viewportMask: { x: 0, y: 0.3833, w: 1, h: 0.6167 } },
                          true
                        )
                      }
                    >
                      Bot Game
                    </button>
                  </div>
                  {clip.transform.viewportMask && (
                    <>
                      {(
                        [
                          ['x', 'Mask X'],
                          ['y', 'Mask Y'],
                          ['w', 'Mask W'],
                          ['h', 'Mask H'],
                        ] as const
                      ).map(([k, lbl]) => (
                        <div key={k} className="param-row">
                          <span className="param-label">{lbl}</span>
                          <input
                            type="range"
                            className="studio-range"
                            min={k === 'w' || k === 'h' ? 0.05 : 0}
                            max={1}
                            step={0.005}
                            value={clip.transform.viewportMask![k]}
                            onPointerDown={beginBatchEdit}
                            onPointerUp={(e) => {
                              endBatchEdit();
                              e.currentTarget.blur();
                            }}
                            onChange={(e) =>
                              updateClipTransform(clip.id, {
                                viewportMask: {
                                  ...clip.transform.viewportMask!,
                                  [k]: Number(e.target.value),
                                },
                              })
                            }
                          />
                          <span className="param-val mono">
                            {Math.round(clip.transform.viewportMask![k] * 100)}%
                          </span>
                        </div>
                      ))}
                    </>
                  )}
                </div>

                <div className="inspector-section">
                  <div className="section-title">
                    <span>Crop</span>
                  </div>
                  {(
                    [
                      ['cropTop', 'Top'],
                      ['cropBottom', 'Bottom'],
                      ['cropLeft', 'Left'],
                      ['cropRight', 'Right'],
                    ] as const
                  ).map(([key, lbl]) => (
                    <div key={key} className="param-row">
                      <span className="param-label">{lbl}</span>
                      <input
                        type="range"
                        className="studio-range"
                        min={0}
                        max={0.9}
                        step={0.005}
                        value={clip.transform[key]}
                        onPointerDown={beginBatchEdit}
                        onPointerUp={(e) => {
                          endBatchEdit();
                          e.currentTarget.blur();
                        }}
                        onChange={(e) =>
                          updateClipTransform(clip.id, { [key]: Number(e.target.value) })
                        }
                      />
                      <span className="param-val mono">{Math.round(clip.transform[key] * 100)}%</span>
                    </div>
                  ))}
                </div>

                {(clip.kind === 'video' || clip.kind === 'image') && (() => {
                  const kb = clip.kenBurns;
                  const kbOn = Boolean(kb && kb.enabled !== false);
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span>Ken Burns (Sub-Pixel)</span>
                        <input
                          type="checkbox"
                          checked={kbOn}
                          onChange={(e) =>
                            e.target.checked
                              ? updateClipKenBurns(
                                  clip.id,
                                  {
                                    enabled: true,
                                    startScale: kb?.startScale ?? 1.0,
                                    endScale: kb?.endScale ?? 1.05,
                                    panX: kb?.panX ?? 0,
                                    panY: kb?.panY ?? 0,
                                    easing: kb?.easing ?? 'linear',
                                  },
                                  true
                                )
                              : updateClipKenBurns(clip.id, null, true)
                          }
                        />
                      </div>
                      {kbOn && kb && (
                        <>
                          <div className="param-row">
                            <span className="param-label">Start Scale</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.8}
                              max={2.0}
                              step={0.01}
                              value={kb.startScale}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) => updateClipKenBurns(clip.id, { startScale: Number(e.target.value) })}
                            />
                            <span className="param-val mono">{Math.round(kb.startScale * 100)}%</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">End Scale</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.8}
                              max={2.0}
                              step={0.01}
                              value={kb.endScale}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) => updateClipKenBurns(clip.id, { endScale: Number(e.target.value) })}
                            />
                            <span className="param-val mono">{Math.round(kb.endScale * 100)}%</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Pan X</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={-0.3}
                              max={0.3}
                              step={0.005}
                              value={kb.panX ?? 0}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) => updateClipKenBurns(clip.id, { panX: Number(e.target.value) })}
                            />
                            <span className="param-val mono">{Math.round((kb.panX ?? 0) * 100)}%</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Pan Y</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={-0.3}
                              max={0.3}
                              step={0.005}
                              value={kb.panY ?? 0}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) => updateClipKenBurns(clip.id, { panY: Number(e.target.value) })}
                            />
                            <span className="param-val mono">{Math.round((kb.panY ?? 0) * 100)}%</span>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}

                {(clip.kind === 'video' ||
                  clip.kind === 'image' ||
                  clip.kind === 'text' ||
                  clip.kind === 'graphic') && <MotionTrackSection clip={clip} />}
              </>
            )}

            {activeTab === 'color' && (
              <>
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Cinematic LUTs & Scopes</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        className={`icon-btn square ${showScopes ? 'active-cyan' : ''}`}
                        style={{ width: 22, height: 22 }}
                        onClick={toggleScopes}
                        title="Toggle Live 12 Hz Color Scopes (Waveform / RGB)"
                      >
                        <Activity size={12} />
                      </button>
                      <button
                        className="icon-btn square"
                        style={{ width: 22, height: 22 }}
                        onClick={() => updateClipColor(clip.id, defaultColorGrade(), true)}
                        title="Reset Color Grade"
                      >
                        <RotateCcw size={11} />
                      </button>
                    </div>
                  </div>

                  {showScopes && <ColorScopes />}

                  <div className="lut-grid">
                    {LUT_PRESETS.map((lut) => (
                      <button
                        key={lut.id}
                        className={`lut-card ${clip.color.lutId === lut.id ? 'active' : ''}`}
                        onClick={() =>
                          updateClipColor(
                            clip.id,
                            { lutId: lut.id, customLutPath: null, customLutName: null },
                            true
                          )
                        }
                      >
                        <div
                          className="lut-swatch"
                          style={{
                            background: `linear-gradient(135deg, ${lut.swatch[0]}, ${lut.swatch[1]})`,
                          }}
                        />
                        <span className="lut-name">{lut.label}</span>
                      </button>
                    ))}
                  </div>

                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <button
                      className="btn-secondary"
                      style={{ flex: 1, height: 25, fontSize: 11 }}
                      onClick={async () => {
                        const path = await pickCubeLutFile();
                        if (!path) return;
                        try {
                          const raw = await readTextFile(path);
                          const base = path.split(/[\\/]/).pop() ?? 'Custom.cube';
                          const parsed = parseCubeLutText(raw, base);
                          if (!parsed) {
                            showToast('Unsupported .cube LUT format');
                            return;
                          }
                          setCachedCubeLut(path, parsed);
                          updateClipColor(
                            clip.id,
                            { lutId: 'custom', customLutPath: path, customLutName: parsed.title },
                            true
                          );
                          showToast(`Loaded 3D LUT: ${parsed.title} (${parsed.size}³)`);
                        } catch (e) {
                          showToast(`LUT load error: ${String(e)}`);
                        }
                      }}
                    >
                      <FolderOpen size={11} />
                      {clip.color.customLutName
                        ? `3D LUT: ${clip.color.customLutName}`
                        : 'Import .cube 3D LUT'}
                    </button>
                    {clip.color.customLutPath && (
                      <button
                        className="icon-btn square"
                        style={{ width: 25, height: 25 }}
                        onClick={() =>
                          updateClipColor(
                            clip.id,
                            { lutId: 'none', customLutPath: null, customLutName: null },
                            true
                          )
                        }
                        title="Remove custom .cube LUT"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="inspector-section">
                  <div className="section-title">
                    <span>3-Way Color Wheels</span>
                  </div>
                  <div className="wheels-row">
                    <ColorWheel
                      label="Lift"
                      value={clip.color.lift}
                      onChange={(rgb) => updateClipColor(clip.id, { lift: rgb })}
                      onDragStart={beginBatchEdit}
                      onDragEnd={endBatchEdit}
                    />
                    <ColorWheel
                      label="Gamma"
                      value={clip.color.gamma}
                      onChange={(rgb) => updateClipColor(clip.id, { gamma: rgb })}
                      onDragStart={beginBatchEdit}
                      onDragEnd={endBatchEdit}
                    />
                    <ColorWheel
                      label="Gain"
                      value={clip.color.gain}
                      onChange={(rgb) => updateClipColor(clip.id, { gain: rgb })}
                      onDragStart={beginBatchEdit}
                      onDragEnd={endBatchEdit}
                    />
                  </div>
                </div>

                <div className="inspector-section">
                  <div className="section-title">
                    <span>Primary Grade</span>
                  </div>
                  {(
                    [
                      ['exposure', 'Exposure', -2, 2, 0.02],
                      ['contrast', 'Contrast', -1, 1, 0.02],
                      ['highlights', 'Highlights', -1, 1, 0.02],
                      ['shadows', 'Shadows', -1, 1, 0.02],
                      ['saturation', 'Saturation', -1, 1, 0.02],
                      ['vibrance', 'Vibrance', -1, 1, 0.02],
                      ['temperature', 'Temp', -1, 1, 0.02],
                      ['tint', 'Tint', -1, 1, 0.02],
                      ['vignette', 'Vignette', 0, 1, 0.02],
                    ] as const
                  ).map(([key, lbl, min, max, step]) => (
                    <div key={key} className="param-row">
                      <span className="param-label">{lbl}</span>
                      <input
                        type="range"
                        className="studio-range"
                        min={min}
                        max={max}
                        step={step}
                        value={clip.color[key]}
                        onPointerDown={beginBatchEdit}
                        onPointerUp={(e) => {
                          endBatchEdit();
                          e.currentTarget.blur();
                        }}
                        onChange={(e) =>
                          updateClipColor(clip.id, { [key]: Number(e.target.value) })
                        }
                      />
                      <span className="param-val mono">{clip.color[key].toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}

            {activeTab === 'transitions' && (
              <>
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Speed & Retiming</span>
                  </div>
                  <div className="param-row">
                    <span className="param-label">Speed</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0.25}
                      max={4}
                      step={0.05}
                      value={clip.speed}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipProps(clip.id, { speed: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">{clip.speed.toFixed(2)}x</span>
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {[0.5, 1, 1.5, 2, 4].map((spd) => (
                      <button
                        key={spd}
                        className={`btn-secondary mono ${Math.abs(clip.speed - spd) < 0.02 ? 'active' : ''}`}
                        style={{ flex: 1, height: 24, padding: 0, fontSize: 10.5 }}
                        onClick={() => updateClipProps(clip.id, { speed: spd }, true)}
                      >
                        {spd}x
                      </button>
                    ))}
                  </div>
                </div>

                {(['in', 'out'] as const).map((side) => {
                  const tr = side === 'in' ? clip.transitionIn : clip.transitionOut;
                  return (
                    <div key={side} className="inspector-section">
                      <div className="section-title">
                        <span>{side === 'in' ? 'Transition In' : 'Transition Out'}</span>
                      </div>
                      <select
                        className="studio-select"
                        value={tr?.kind ?? 'none'}
                        onChange={(e) => {
                          const val = e.target.value;
                          setClipTransition(
                            clip.id,
                            side,
                            val === 'none'
                              ? null
                              : { kind: val as TransitionKind, durationSec: tr?.durationSec ?? 0.6 }
                          );
                        }}
                      >
                        <option value="none">None (Hard Cut)</option>
                        {TRANSITION_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {tr && (
                        <div className="param-row">
                          <span className="param-label">Duration</span>
                          <input
                            type="range"
                            className="studio-range"
                            min={0.1}
                            max={Math.min(3, clip.durationSec * 0.5)}
                            step={0.05}
                            value={tr.durationSec}
                            onChange={(e) =>
                              setClipTransition(clip.id, side, {
                                ...tr,
                                durationSec: Number(e.target.value),
                              })
                            }
                          />
                          <span className="param-val mono">{tr.durationSec.toFixed(2)}s</span>
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Single-Pass GPU Chroma Key (Green Screen) */}
                {(() => {
                  const ck = clip.chromaKey ?? defaultChromaKey();
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span>Chroma Key (Green Screen)</span>
                        <input
                          type="checkbox"
                          checked={ck.enabled}
                          onChange={(e) =>
                            updateClipChromaKey(clip.id, { enabled: e.target.checked }, true)
                          }
                        />
                      </div>
                      {ck.enabled && (
                        <>
                          <div className="param-row">
                            <span className="param-label">Key Color</span>
                            <input
                              type="color"
                              value={ck.color}
                              onChange={(e) =>
                                updateClipChromaKey(clip.id, { color: e.target.value }, true)
                              }
                            />
                            <span className="param-val mono" style={{ flex: 1 }}>
                              {ck.color.toUpperCase()}
                            </span>
                          </div>
                          {(
                            [
                              ['similarity', 'Tolerance', 0.02, 0.55, 0.01],
                              ['smoothness', 'Edge Soft', 0.0, 0.35, 0.01],
                              ['spill', 'Despill', 0.0, 1.0, 0.02],
                            ] as const
                          ).map(([k, lbl, min, max, step]) => (
                            <div key={k} className="param-row">
                              <span className="param-label">{lbl}</span>
                              <input
                                type="range"
                                className="studio-range"
                                min={min}
                                max={max}
                                step={step}
                                value={ck[k]}
                                onPointerDown={beginBatchEdit}
                                onPointerUp={(e) => {
                                  endBatchEdit();
                                  e.currentTarget.blur();
                                }}
                                onChange={(e) =>
                                  updateClipChromaKey(clip.id, { [k]: Number(e.target.value) })
                                }
                              />
                              <span className="param-val mono">{Math.round(ck[k] * 100)}%</span>
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* Single-Pass GPU Feathered Mask */}
                {(() => {
                  const mk = clip.mask ?? defaultMask();
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span>Shape Mask</span>
                      </div>
                      <select
                        className="studio-select"
                        value={mk.shape}
                        onChange={(e) => {
                          const nextShape = e.target.value as MaskShape;
                          const pts =
                            nextShape === 'polygon' && (!mk.points || mk.points.length < 3)
                              ? [
                                  { x: 0.25, y: 0.2 },
                                  { x: 0.75, y: 0.2 },
                                  { x: 0.75, y: 0.8 },
                                  { x: 0.25, y: 0.8 },
                                ]
                              : mk.points;
                          updateClipMask(clip.id, { shape: nextShape, points: pts }, true);
                          if (nextShape !== 'polygon') setMaskEditActive(false);
                        }}
                      >
                        <option value="none">None</option>
                        <option value="rect">Rectangle</option>
                        <option value="ellipse">Ellipse / Circle</option>
                        <option value="polygon">Polygon / Bezier Path</option>
                      </select>
                      {mk.shape === 'polygon' && (
                        <button
                          className={`btn-secondary ${maskEditActive ? 'active' : ''}`}
                          style={{ width: '100%', height: 26, fontSize: 11 }}
                          onClick={() => setMaskEditActive(!maskEditActive)}
                        >
                          <Wand2 size={12} /> {maskEditActive ? 'Finish Editing Vertices' : 'Edit Mask Vertices'}
                        </button>
                      )}
                      {mk.shape !== 'none' && (
                        <>
                          <div className="param-row">
                            <span className="param-label">Size</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.1}
                              max={0.5}
                              step={0.01}
                              value={mk.radius}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => {
                                endBatchEdit();
                                e.currentTarget.blur();
                              }}
                              onChange={(e) =>
                                updateClipMask(clip.id, { radius: Number(e.target.value) })
                              }
                            />
                            <span className="param-val mono">{Math.round(mk.radius * 200)}%</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Feather</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0}
                              max={0.3}
                              step={0.005}
                              value={mk.feather}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => {
                                endBatchEdit();
                                e.currentTarget.blur();
                              }}
                              onChange={(e) =>
                                updateClipMask(clip.id, { feather: Number(e.target.value) })
                              }
                            />
                            <span className="param-val mono">{Math.round(mk.feather * 100)}%</span>
                          </div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11 }}>
                            <input
                              type="checkbox"
                              checked={mk.invert}
                              onChange={(e) =>
                                updateClipMask(clip.id, { invert: e.target.checked }, true)
                              }
                            />
                            Invert Mask
                          </label>
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* AI Subject Cutout (Person Matte for Text / 3D Behind Subject) */}
                {clip.kind === 'video' && clipAsset && (
                  <div className="inspector-section">
                    <div className="section-title">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Sparkles size={12} color="#22D3EE" /> AI Subject Cutout
                      </span>
                      {clip.subjectMattePath && (
                        <button
                          className="icon-btn square"
                          style={{ width: 20, height: 20 }}
                          onClick={() => setClipSubjectMatte(clip.id, null)}
                          title="Clear Subject Cutout"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    <button
                      className={`btn-secondary ${clip.subjectMattePath ? 'active' : ''}`}
                      style={{ width: '100%', height: 26, fontSize: 11 }}
                      disabled={cutoutBusy}
                      onClick={async () => {
                        setCutoutBusy(true);
                        showToast('Generating AI Subject Cutout matte...');
                        try {
                          const res = await segmentClipSubject(
                            clipAsset.path,
                            clip.sourceInSec,
                            Math.min(clip.durationSec * (clip.speed || 1), 60)
                          );
                          if (res.ok) {
                            setClipSubjectMatte(clip.id, res.mattePath);
                            showToast(`AI Cutout ready (${res.mode})`);
                          }
                        } catch (e) {
                          showToast(`Cutout failed: ${String(e)}`);
                        } finally {
                          setCutoutBusy(false);
                        }
                      }}
                    >
                      <Sparkles size={12} />{' '}
                      {cutoutBusy
                        ? 'Segmenting...'
                        : clip.subjectMattePath
                          ? 'Cutout Active (Regenerate)'
                          : 'Generate Person Cutout'}
                    </button>
                  </div>
                )}

                {/* Audio-Reactive Motion (Beat / Peak Driven) */}
                {(() => {
                  const ar = clip.audioReactive?.[0];
                  const active = Boolean(ar?.enabled);
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span>Audio-Reactive Motion</span>
                        <input
                          type="checkbox"
                          checked={active}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setClipAudioReactive(clip.id, [
                                ar ?? {
                                  id: `ar_${Date.now().toString(36)}`,
                                  enabled: true,
                                  sourceTrackId: 'master',
                                  target: 'scale',
                                  sensitivity: 0.75,
                                  smoothing: 0.35,
                                  threshold: 0.18,
                                },
                                ...(ar ? [] : []),
                              ].map((b, i) => (i === 0 ? { ...b, enabled: true } : b)));
                            } else if (ar) {
                              setClipAudioReactive(clip.id, [{ ...ar, enabled: false }]);
                            }
                          }}
                        />
                      </div>
                      {active && ar && (
                        <>
                          <div className="param-row">
                            <span className="param-label">Drive Prop</span>
                            <select
                              className="studio-select"
                              style={{ padding: '3px 6px' }}
                              value={ar.target}
                              onChange={(e) =>
                                setClipAudioReactive(clip.id, [
                                  { ...ar, target: e.target.value as AudioReactiveTarget },
                                ])
                              }
                            >
                              <option value="scale">Scale Pulse</option>
                              <option value="z">3D Depth Z</option>
                              <option value="rotY">3D Yaw Spin</option>
                              <option value="shake">Camera Shake</option>
                              <option value="exposure">Exposure Flash</option>
                            </select>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Sensitivity</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.1}
                              max={2}
                              step={0.05}
                              value={ar.sensitivity}
                              onChange={(e) =>
                                setClipAudioReactive(
                                  clip.id,
                                  [{ ...ar, sensitivity: Number(e.target.value) }],
                                  false
                                )
                              }
                            />
                            <span className="param-val mono">{Math.round(ar.sensitivity * 100)}%</span>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}
              </>
            )}

            {activeTab === 'text' && (
              <>
                {clip.kind === 'graphic' && clip.graphic ? (
                  <div className="inspector-section">
                    <div className="section-title">
                      <span>Native 2× Graphic ({clip.graphic.template})</span>
                    </div>
                    {clip.graphic.template === 'pill-badge' && clip.graphic.pill && (() => {
                      const p = clip.graphic.pill!;
                      return (
                        <>
                          {p.segments.map((seg, si) => (
                            <div key={si} style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                              <input
                                className="studio-input"
                                style={{ flex: 1 }}
                                value={seg.text}
                                onFocus={beginBatchEdit}
                                onBlur={endBatchEdit}
                                onChange={(e) => {
                                  const nextSegs = p.segments.map((s, idx) =>
                                    idx === si ? { ...s, text: e.target.value } : s
                                  );
                                  updateClipGraphic(clip.id, { pill: { ...p, segments: nextSegs } });
                                }}
                              />
                              <input
                                type="color"
                                value={seg.color}
                                onChange={(e) => {
                                  const nextSegs = p.segments.map((s, idx) =>
                                    idx === si ? { ...s, color: e.target.value } : s
                                  );
                                  updateClipGraphic(clip.id, { pill: { ...p, segments: nextSegs } }, true);
                                }}
                              />
                            </div>
                          ))}
                          <div className="param-row">
                            <span className="param-label">Y Pos</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.08}
                              max={0.92}
                              step={0.005}
                              value={p.yPosition}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { pill: { ...p, yPosition: Number(e.target.value) } })
                              }
                            />
                            <span className="param-val mono">{Math.round(p.yPosition * 100)}%</span>
                          </div>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                              <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>BG</span>
                              <input
                                type="color"
                                value={p.bgColor}
                                onChange={(e) =>
                                  updateClipGraphic(clip.id, { pill: { ...p, bgColor: e.target.value } }, true)
                                }
                              />
                            </label>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                              <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>Border</span>
                              <input
                                type="color"
                                value={p.borderColor}
                                onChange={(e) =>
                                  updateClipGraphic(clip.id, { pill: { ...p, borderColor: e.target.value } }, true)
                                }
                              />
                            </label>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                              <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>Glow</span>
                              <input
                                type="color"
                                value={p.glowColor || '#FF5436'}
                                onChange={(e) =>
                                  updateClipGraphic(clip.id, { pill: { ...p, glowColor: e.target.value } }, true)
                                }
                              />
                            </label>
                          </div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11 }}>
                            <input
                              type="checkbox"
                              checked={p.popInAnim !== false}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { pill: { ...p, popInAnim: e.target.checked } }, true)
                              }
                            />
                            Bounce Pop-In (easeOutBack)
                          </label>
                        </>
                      );
                    })()}
                    {clip.graphic.template === 'freeze-callout' && clip.graphic.callout && (() => {
                      const co = clip.graphic.callout!;
                      return (
                        <>
                          {co.spotlight && (
                            <div className="param-row">
                              <span className="param-label">Dim BG</span>
                              <input
                                type="range"
                                className="studio-range"
                                min={0}
                                max={0.9}
                                step={0.02}
                                value={co.spotlight.dimAlpha}
                                onPointerDown={beginBatchEdit}
                                onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                                onChange={(e) =>
                                  updateClipGraphic(clip.id, {
                                    callout: {
                                      ...co,
                                      spotlight: { ...co.spotlight!, dimAlpha: Number(e.target.value) },
                                    },
                                  })
                                }
                              />
                              <span className="param-val mono">{Math.round(co.spotlight.dimAlpha * 100)}%</span>
                            </div>
                          )}
                          {co.card && co.card.lines.map((ln, li) => (
                            <div key={li} style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                              <input
                                className="studio-input"
                                style={{ flex: 1 }}
                                value={ln.text}
                                onFocus={beginBatchEdit}
                                onBlur={endBatchEdit}
                                onChange={(e) => {
                                  const nextLines = co.card!.lines.map((item, idx) =>
                                    idx === li ? { ...item, text: e.target.value } : item
                                  );
                                  updateClipGraphic(clip.id, {
                                    callout: { ...co, card: { ...co.card!, lines: nextLines } },
                                  });
                                }}
                              />
                              <input
                                type="color"
                                value={ln.color}
                                onChange={(e) => {
                                  const nextLines = co.card!.lines.map((item, idx) =>
                                    idx === li ? { ...item, color: e.target.value } : item
                                  );
                                  updateClipGraphic(
                                    clip.id,
                                    { callout: { ...co, card: { ...co.card!, lines: nextLines } } },
                                    true
                                  );
                                }}
                              />
                            </div>
                          ))}
                        </>
                      );
                    })()}
                    {clip.graphic.template === 'seam-divider' && clip.graphic.divider && (() => {
                      const d = clip.graphic.divider!;
                      return (
                        <>
                          <div className="param-row">
                            <span className="param-label">Seam Y</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={0.05}
                              max={0.95}
                              step={0.002}
                              value={d.position}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { divider: { ...d, position: Number(e.target.value) } })
                              }
                            />
                            <span className="param-val mono">{Math.round(d.position * 100)}%</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Thickness</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={1}
                              max={12}
                              step={1}
                              value={d.heightPx}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { divider: { ...d, heightPx: Number(e.target.value) } })
                              }
                            />
                            <span className="param-val mono">{d.heightPx}px</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Color</span>
                            <input
                              type="color"
                              value={d.color}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { divider: { ...d, color: e.target.value } }, true)
                              }
                            />
                            <span className="param-val mono" style={{ flex: 1 }}>{d.color.toUpperCase()}</span>
                          </div>
                        </>
                      );
                    })()}
                    {clip.graphic.template === 'lower-third-pill' && clip.graphic.lowerThird && (() => {
                      const lt = clip.graphic.lowerThird!;
                      return (
                        <>
                          <input
                            className="studio-input"
                            placeholder="Title"
                            value={lt.title}
                            onFocus={beginBatchEdit}
                            onBlur={endBatchEdit}
                            onChange={(e) =>
                              updateClipGraphic(clip.id, { lowerThird: { ...lt, title: e.target.value } })
                            }
                          />
                          <input
                            className="studio-input"
                            placeholder="Subtitle"
                            value={lt.subtitle ?? ''}
                            onFocus={beginBatchEdit}
                            onBlur={endBatchEdit}
                            onChange={(e) =>
                              updateClipGraphic(clip.id, { lowerThird: { ...lt, subtitle: e.target.value } })
                            }
                          />
                          <div className="param-row">
                            <span className="param-label">Anchor</span>
                            <select
                              className="studio-select"
                              style={{ padding: '3px 6px' }}
                              value={lt.anchor ?? 'bottom-left'}
                              onChange={(e) =>
                                updateClipGraphic(
                                  clip.id,
                                  { lowerThird: { ...lt, anchor: e.target.value as 'bottom-left' | 'bottom-center' } },
                                  true
                                )
                              }
                            >
                              <option value="bottom-left">Bottom Left</option>
                              <option value="bottom-center">Bottom Center</option>
                            </select>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Bottom px</span>
                            <input
                              type="range"
                              className="studio-range"
                              min={40}
                              max={320}
                              step={2}
                              value={lt.bottomMarginPx ?? 112}
                              onPointerDown={beginBatchEdit}
                              onPointerUp={(e) => { endBatchEdit(); e.currentTarget.blur(); }}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, {
                                  lowerThird: { ...lt, bottomMarginPx: Number(e.target.value) },
                                })
                              }
                            />
                            <span className="param-val mono">{Math.round(lt.bottomMarginPx ?? 112)}px</span>
                          </div>
                          <div className="param-row">
                            <span className="param-label">Accent</span>
                            <input
                              type="color"
                              value={lt.accentColor}
                              onChange={(e) =>
                                updateClipGraphic(clip.id, { lowerThird: { ...lt, accentColor: e.target.value } }, true)
                              }
                            />
                            <span className="param-val mono" style={{ flex: 1 }}>{lt.accentColor.toUpperCase()}</span>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                ) : (
                  <div className="inspector-section">
                    <div className="section-title">
                      <span>Typography & Style</span>
                    </div>
                    {clip.kind !== 'text' || !clip.text ? (
                      <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                        Select a Title or Graphic clip or create one from Media Bin → Titles.
                      </span>
                    ) : (
                    <>
                      <textarea
                        className="studio-textarea"
                        value={clip.text.content}
                        onFocus={beginBatchEdit}
                        onBlur={endBatchEdit}
                        onChange={(e) => updateClipText(clip.id, { content: e.target.value })}
                      />

                      <div className="param-row">
                        <span className="param-label">Font</span>
                        <select
                          className="studio-select"
                          style={{ padding: '4px 6px', fontFamily: `"${clip.text.fontFamily}", sans-serif` }}
                          value={clip.text.fontFamily}
                          onChange={(e) =>
                            updateClipText(clip.id, { fontFamily: e.target.value }, true)
                          }
                        >
                          {fontChoices.map((fam) => (
                            <option key={fam} value={fam} style={{ fontFamily: `"${fam}", sans-serif` }}>
                              {fam}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          className={`icon-btn square ${clip.text.bold ? 'active' : ''}`}
                          onClick={() => updateClipText(clip.id, { bold: !clip.text!.bold }, true)}
                          title="Bold"
                        >
                          <Bold size={13} />
                        </button>
                        <button
                          className={`icon-btn square ${clip.text.italic ? 'active' : ''}`}
                          onClick={() => updateClipText(clip.id, { italic: !clip.text!.italic }, true)}
                          title="Italic"
                        >
                          <Italic size={13} />
                        </button>
                        <span style={{ width: 1, background: 'var(--border-subtle)', margin: '2px 4px' }} />
                        {(
                          [
                            ['left', AlignLeft],
                            ['center', AlignCenter],
                            ['right', AlignRight],
                          ] as const
                        ).map(([al, Icon]) => (
                          <button
                            key={al}
                            className={`icon-btn square ${clip.text!.align === al ? 'active-cyan' : ''}`}
                            onClick={() => updateClipText(clip.id, { align: al }, true)}
                            title={`Align ${al}`}
                          >
                            <Icon size={13} />
                          </button>
                        ))}
                      </div>

                      <div className="param-row">
                        <span className="param-label">Size</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={18}
                          max={120}
                          value={clip.text.fontSize}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipText(clip.id, { fontSize: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{clip.text.fontSize}px</span>
                      </div>

                      <div className="param-row">
                        <span className="param-label">Tracking</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={-4}
                          max={24}
                          step={0.5}
                          value={clip.text.letterSpacing ?? 0}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipText(clip.id, { letterSpacing: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{(clip.text.letterSpacing ?? 0).toFixed(1)}</span>
                      </div>

                      <div className="param-row">
                        <span className="param-label">Outline</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0}
                          max={10}
                          step={0.5}
                          value={clip.text.strokeWidth ?? 0}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipText(clip.id, { strokeWidth: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{(clip.text.strokeWidth ?? 0).toFixed(1)}px</span>
                      </div>

                      <div className="param-row">
                        <span className="param-label">X Pos</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0.05}
                          max={0.95}
                          step={0.01}
                          value={clip.text.x}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) => updateClipText(clip.id, { x: Number(e.target.value) })}
                        />
                        <span className="param-val mono">{Math.round(clip.text.x * 100)}%</span>
                      </div>
                      <div className="param-row">
                        <span className="param-label">Y Pos</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0.05}
                          max={0.95}
                          step={0.01}
                          value={clip.text.y}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) => updateClipText(clip.id, { y: Number(e.target.value) })}
                        />
                        <span className="param-val mono">{Math.round(clip.text.y * 100)}%</span>
                      </div>
                      <div className="param-row">
                        <span className="param-label">Pill Alpha</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={clip.text.bgOpacity}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipText(clip.id, { bgOpacity: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{Math.round(clip.text.bgOpacity * 100)}%</span>
                      </div>

                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                          <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>Fill</span>
                          <input
                            type="color"
                            value={clip.text.color}
                            onChange={(e) => updateClipText(clip.id, { color: e.target.value }, true)}
                          />
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                          <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>Stroke</span>
                          <input
                            type="color"
                            value={clip.text.strokeColor ?? '#000000'}
                            onChange={(e) => updateClipText(clip.id, { strokeColor: e.target.value }, true)}
                          />
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1 }}>
                          <span style={{ color: 'var(--text-secondary)', fontSize: 10.5 }}>Pill</span>
                          <input
                            type="color"
                            value={clip.text.bgColor}
                            onChange={(e) => updateClipText(clip.id, { bgColor: e.target.value }, true)}
                          />
                        </label>
                      </div>
                    </>
                  )}
                  </div>
                )}

                {clip.kind === 'text' && clip.text && (
                  <div className="inspector-section">
                    <div className="section-title">
                      <span>Text Animations</span>
                      <button
                        className="icon-btn"
                        style={{ height: 22, padding: '0 7px' }}
                        onClick={() => {
                          setCurrentTime(clip.startSec);
                          setPlaying(true, 1);
                        }}
                        title="Play from title start to preview animation"
                      >
                        <Play size={10} /> Preview
                      </button>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Animate In</span>
                      <select
                        className="studio-select"
                        style={{ padding: '4px 6px' }}
                        value={clip.text.animationIn ?? 'none'}
                        onChange={(e) =>
                          updateClipText(
                            clip.id,
                            { animationIn: e.target.value as TextAnimationKind },
                            true
                          )
                        }
                      >
                        {TEXT_ANIMATION_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Animate Out</span>
                      <select
                        className="studio-select"
                        style={{ padding: '4px 6px' }}
                        value={clip.text.animationOut ?? 'none'}
                        onChange={(e) =>
                          updateClipText(
                            clip.id,
                            { animationOut: e.target.value as TextAnimationKind },
                            true
                          )
                        }
                      >
                        {TEXT_ANIMATION_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="param-row">
                      <span className="param-label">Duration</span>
                      <input
                        type="range"
                        className="studio-range"
                        min={0.15}
                        max={2.0}
                        step={0.05}
                        value={clip.text.animationDurationSec ?? 0.55}
                        onPointerDown={beginBatchEdit}
                        onPointerUp={(e) => {
                          endBatchEdit();
                          e.currentTarget.blur();
                        }}
                        onChange={(e) =>
                          updateClipText(clip.id, {
                            animationDurationSec: Number(e.target.value),
                          })
                        }
                      />
                      <span className="param-val mono">
                        {(clip.text.animationDurationSec ?? 0.55).toFixed(2)}s
                      </span>
                    </div>
                  </div>
                )}

                {(clip.kind === 'text' || clip.kind === 'graphic') && (
                  <MotionTrackSection clip={clip} />
                )}
              </>
            )}

            {activeTab === 'audio' && (
              <>
                <div className="inspector-section">
                  <div className="section-title">
                    <span>Clip Audio</span>
                  </div>
                  <div className="param-row">
                    <span className="param-label">Volume</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={2}
                      step={0.02}
                      value={clip.volume}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipProps(clip.id, { volume: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">{Math.round(clip.volume * 100)}%</span>
                  </div>
                  <div className="param-row">
                    <span className="param-label">Fade In</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={Math.min(4, clip.durationSec * 0.5)}
                      step={0.05}
                      value={clip.fadeInSec}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipProps(clip.id, { fadeInSec: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">{clip.fadeInSec.toFixed(2)}s</span>
                  </div>
                  <div className="param-row">
                    <span className="param-label">Fade Out</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={Math.min(4, clip.durationSec * 0.5)}
                      step={0.05}
                      value={clip.fadeOutSec}
                      onPointerDown={beginBatchEdit}
                      onPointerUp={(e) => {
                        endBatchEdit();
                        e.currentTarget.blur();
                      }}
                      onChange={(e) =>
                        updateClipProps(clip.id, { fadeOutSec: Number(e.target.value) })
                      }
                    />
                    <span className="param-val mono">{clip.fadeOutSec.toFixed(2)}s</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      className={`btn-secondary ${clip.muted ? 'active' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => updateClipProps(clip.id, { muted: !clip.muted }, true)}
                    >
                      {clip.muted ? 'Unmute' : 'Mute'}
                    </button>
                    <button
                      className="btn-secondary"
                      style={{ flex: 1 }}
                      onClick={() => setCurveEditorOpen(true, 'volume')}
                      title="Edit Volume Automation Curve"
                    >
                      <Activity size={12} /> Envelope
                    </button>
                    {clip.kind === 'video' && (
                      <button
                        className="btn-secondary"
                        style={{ flex: 1 }}
                        onClick={() => detachAudioFromClip(clip.id)}
                        title="Separate audio onto A1 for J-cuts & L-cuts"
                      >
                        <Scissors size={12} /> Detach A1
                      </button>
                    )}
                    {clipAsset?.hasAudio && (
                      <button
                        className="btn-secondary"
                        style={{ width: '100%' }}
                        disabled={stemBusy}
                        onClick={async () => {
                          setStemBusy(true);
                          showToast('Separating Vocals & Music stems...');
                          try {
                            const res = await separateAudioStems(clipAsset.path);
                            if (res.ok) {
                              const imp = await importMediaFiles([res.vocalsPath, res.otherPath], false);
                              if (imp.length > 0) addMediaAssets(imp);
                              showToast(`Stems added to Media Bin (${res.mode})`);
                            }
                          } catch (e) {
                            showToast(`Stem split failed: ${String(e)}`);
                          } finally {
                            setStemBusy(false);
                          }
                        }}
                      >
                        <Sparkles size={12} /> {stemBusy ? 'Splitting Stems...' : 'Split Vocals / Music Stems'}
                      </button>
                    )}
                  </div>
                  {clipTrack?.autoSilenceDrop && (
                    <div className="param-row" style={{ marginTop: 4 }}>
                      <span className="param-label">Duck Depth</span>
                      <input
                        type="range"
                        className="studio-range"
                        min={-36}
                        max={-3}
                        step={1}
                        value={clipTrack.duckDepthDb ?? -14}
                        onChange={(e) =>
                          updateTrack(clipTrack.id, { duckDepthDb: Number(e.target.value) })
                        }
                      />
                      <span className="param-val mono">{Math.round(clipTrack.duckDepthDb ?? -14)}dB</span>
                    </div>
                  )}
                </div>

                {/* Audio Sweetening (3-Band EQ, High-Pass, Denoise, Loudness Normalize) */}
                {(() => {
                  const fx = clip.audioFx ?? defaultAudioFx();
                  return (
                    <div className="inspector-section">
                      <div className="section-title">
                        <span>Audio Sweetening & EQ</span>
                        <button
                          className="icon-btn square"
                          style={{ width: 20, height: 20 }}
                          onClick={() => updateClipAudioFx(clip.id, defaultAudioFx(), true)}
                          title="Reset Audio FX"
                        >
                          <RotateCcw size={11} />
                        </button>
                      </div>
                      <div className="param-row">
                        <span className="param-label">Denoise</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={fx.denoise}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipAudioFx(clip.id, { denoise: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{Math.round(fx.denoise * 100)}%</span>
                      </div>
                      <div className="param-row">
                        <span className="param-label">High-Pass</span>
                        <input
                          type="range"
                          className="studio-range"
                          min={0}
                          max={300}
                          step={10}
                          value={fx.highpassHz}
                          onPointerDown={beginBatchEdit}
                          onPointerUp={(e) => {
                            endBatchEdit();
                            e.currentTarget.blur();
                          }}
                          onChange={(e) =>
                            updateClipAudioFx(clip.id, { highpassHz: Number(e.target.value) })
                          }
                        />
                        <span className="param-val mono">{fx.highpassHz}Hz</span>
                      </div>
                      {(
                        [
                          ['eqLowDb', 'EQ Bass'],
                          ['eqMidDb', 'EQ Mid'],
                          ['eqHighDb', 'EQ Treble'],
                        ] as const
                      ).map(([k, lbl]) => (
                        <div key={k} className="param-row">
                          <span className="param-label">{lbl}</span>
                          <input
                            type="range"
                            className="studio-range"
                            min={-12}
                            max={12}
                            step={0.5}
                            value={fx[k]}
                            onPointerDown={beginBatchEdit}
                            onPointerUp={(e) => {
                              endBatchEdit();
                              e.currentTarget.blur();
                            }}
                            onChange={(e) =>
                              updateClipAudioFx(clip.id, { [k]: Number(e.target.value) })
                            }
                          />
                          <span className="param-val mono">
                            {fx[k] > 0 ? `+${fx[k].toFixed(1)}` : fx[k].toFixed(1)}dB
                          </span>
                        </div>
                      ))}
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 11 }}>
                        <input
                          type="checkbox"
                          checked={fx.normalize}
                          onChange={(e) =>
                            updateClipAudioFx(clip.id, { normalize: e.target.checked }, true)
                          }
                        />
                        Loudness Normalize (-14 LUFS on export)
                      </label>
                    </div>
                  );
                })()}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
