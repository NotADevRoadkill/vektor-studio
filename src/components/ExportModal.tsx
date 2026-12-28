import React, { useEffect, useState } from 'react';
import { CheckCircle2, FolderOpen, Share2, Sparkles, X, Zap } from 'lucide-react';
import {
  getTimelineDuration,
  useEditorStore,
} from '../state/editorStore';
import {
  analyzeLossless,
  cancelExport,
  pickExportOutputPath,
  revealInExplorer,
  startExport,
} from '../lib/tauriBridge';
import { normalizeClientPathKey } from '../lib/projectGuard';
import type { LosslessEligibility } from '../types/project';

type ResPreset = 'source' | '2160p' | '1440p' | '1080p' | '720p' | 'shorts-1080' | 'shorts-720' | 'audit-qc';

export const ExportModal: React.FC = () => {
  const show = useEditorStore((s) => s.showExportModal);
  const setShow = useEditorStore((s) => s.setShowExportModal);
  const projectName = useEditorStore((s) => s.projectName);
  const projectPath = useEditorStore((s) => s.projectPath);
  const media = useEditorStore((s) => s.media);
  const projectWidth = useEditorStore((s) => s.projectWidth);
  const projectHeight = useEditorStore((s) => s.projectHeight);
  const projectFps = useEditorStore((s) => s.projectFps);
  const tracks = useEditorStore((s) => s.tracks);
  const clips = useEditorStore((s) => s.clips);
  const captions = useEditorStore((s) => s.captions);
  const backgroundFill = useEditorStore((s) => s.backgroundFill);
  const captionStyle = useEditorStore((s) => s.captionStyle);
  const setShowPublishModal = useEditorStore((s) => s.setShowPublishModal);
  const inPointSec = useEditorStore((s) => s.inPointSec);
  const outPointSec = useEditorStore((s) => s.outPointSec);
  const bootstrap = useEditorStore((s) => s.bootstrap);
  const exportProgress = useEditorStore((s) => s.exportProgress);
  const setExportProgress = useEditorStore((s) => s.setExportProgress);
  const showToast = useEditorStore((s) => s.showToast);

  const [mode, setMode] = useState<'lossless' | 'smart' | 'encode'>('smart');
  const [resPreset, setResPreset] = useState<ResPreset>('source');
  const [codec, setCodec] = useState<'h264_amf' | 'hevc_amf' | 'libx264'>('h264_amf');
  const [qp, setQp] = useState(20);
  const [audioBitrate, setAudioBitrate] = useState(192);
  const [useRange, setUseRange] = useState(false);
  const [drawSafeZones, setDrawSafeZones] = useState(false);
  const [eligibility, setEligibility] = useState<LosslessEligibility | null>(null);

  const totalDur = getTimelineDuration(clips, captions);

  const buildPayload = (outputPath: string, chosenMode: 'lossless' | 'smart' | 'encode') => {
    const isAudit = resPreset === 'audit-qc';
    const computeAuditDims = (pw: number, ph: number): [number, number] => {
      if (pw === ph) return [720, 720];
      const ar = pw / Math.max(1, ph);
      if (pw > ph) {
        if (Math.abs(ar - 16 / 9) < 0.05) return [1280, 720];
        return [Math.round(Math.max(360, Math.min(1280, 720 * ar)) / 2) * 2, 720];
      }
      if (Math.abs(1 / ar - 16 / 9) < 0.05) return [720, 1280];
      return [720, Math.round(Math.max(360, Math.min(1280, 720 / ar)) / 2) * 2];
    };
    const dims: Record<ResPreset, [number, number]> = {
      source: [projectWidth, projectHeight],
      'shorts-1080': [1080, 1920],
      'shorts-720': [720, 1280],
      'audit-qc': computeAuditDims(projectWidth, projectHeight),
      '2160p': [3840, 2160],
      '1440p': [2560, 1440],
      '1080p': [1920, 1080],
      '720p': [1280, 720],
    };
    const [w, h] = dims[resPreset];

    return {
      outputPath,
      mode: chosenMode,
      width: w,
      height: h,
      fps: isAudit ? Math.min(30, projectFps) : projectFps,
      codec,
      qualityQp: isAudit ? Math.max(25, qp) : qp,
      audioBitrateKbps: isAudit ? 128 : audioBitrate,
      totalDurationSec: Math.max(0.1, totalDur),
      rangeStartSec: useRange ? inPointSec : null,
      rangeEndSec: useRange ? outPointSec : null,
      tracks: tracks.map((t) => ({
        id: t.id,
        kind: t.kind,
        order: t.order,
        muted: t.muted,
        solo: t.solo,
        hidden: t.hidden,
        volume: t.volume,
        pan: t.pan,
        autoSilenceDrop: Boolean(t.autoSilenceDrop),
      })),
      clips: clips.map((c) => ({
        id: c.id,
        trackId: c.trackId,
        mediaId: c.mediaId,
        kind: c.kind,
        startSec: c.startSec,
        durationSec: c.durationSec,
        sourceInSec: c.sourceInSec,
        speed: c.speed,
        volume: c.volume,
        muted: c.muted,
        fadeInSec: c.fadeInSec,
        fadeOutSec: c.fadeOutSec,
        transform: {
          x: c.transform.x,
          y: c.transform.y,
          scale: c.transform.scale,
          rotation: c.transform.rotation,
          opacity: c.transform.opacity,
          blendMode: c.transform.blendMode,
          shake: c.transform.shake ?? 0,
          shakeMode: c.transform.shakeMode ?? 'smooth',
          viewportMask: c.transform.viewportMask ?? null,
          cropTop: c.transform.cropTop,
          cropBottom: c.transform.cropBottom,
          cropLeft: c.transform.cropLeft,
          cropRight: c.transform.cropRight,
        },
        color: {
          ...c.color,
          customLutPath: c.color.customLutPath ?? null,
        },
        keyframes: {
          x: c.keyframes.x ?? [],
          y: c.keyframes.y ?? [],
          scale: c.keyframes.scale ?? [],
          rotation: c.keyframes.rotation ?? [],
          opacity: c.keyframes.opacity ?? [],
        },
        kenBurns: c.kenBurns ?? null,
        chromaKey: c.chromaKey ?? {
          enabled: false,
          color: '#00B140',
          similarity: 0.22,
          smoothness: 0.08,
          spill: 0.35,
        },
        mask: c.mask ?? { shape: 'none', feather: 0.05, radius: 0.42, invert: false },
        audioFx: c.audioFx ?? {
          denoise: 0,
          highpassHz: 0,
          eqLowDb: 0,
          eqMidDb: 0,
          eqHighDb: 0,
          normalize: false,
        },
        transitionIn: c.transitionIn,
        transitionOut: c.transitionOut,
        text: c.text
          ? {
              content: c.text.content,
              fontFamily: c.text.fontFamily,
              fontSize: c.text.fontSize,
              color: c.text.color,
              bgColor: c.text.bgColor,
              bgOpacity: c.text.bgOpacity,
              strokeColor: c.text.strokeColor ?? '#000000',
              strokeWidth: c.text.strokeWidth ?? 0,
              x: c.text.x,
              y: c.text.y,
              bold: c.text.bold,
              italic: c.text.italic ?? false,
              align: c.text.align ?? 'center',
              animationIn: c.text.animationIn ?? 'none',
              animationOut: c.text.animationOut ?? 'none',
              animationDurationSec: c.text.animationDurationSec ?? 0.55,
            }
          : null,
        graphic: c.graphic ?? null,
      })),
      captions,
      backgroundFill,
      captionStyle,
      drawSafeZones,
    };
  };

  useEffect(() => {
    if (!show) return;
    setExportProgress(null);
    const hasAmf = bootstrap?.capabilities?.h264Amf ?? false;
    setCodec(hasAmf ? 'h264_amf' : 'libx264');

    void analyzeLossless(buildPayload('preview.mp4', 'smart'))
      .then((res) => {
        setEligibility(res);
        setMode(res.eligible ? 'lossless' : res.smartRenderEligible ? 'smart' : 'encode');
      })
      .catch(() => setEligibility(null));
  }, [show, resPreset, codec]);

  if (!show) return null;

  const isRunning = exportProgress?.status === 'running';
  const isDone = exportProgress?.status === 'done';

  const handleStart = async () => {
    const outputPath = await pickExportOutputPath(projectName.replace(/[^a-z0-9-_ ]/gi, '_'));
    if (!outputPath) return;

    const outKey = normalizeClientPathKey(outputPath);
    const conflictingSource = media.find(
      (m) =>
        normalizeClientPathKey(m.path) === outKey ||
        (m.proxyPath && normalizeClientPathKey(m.proxyPath) === outKey)
    );
    if (conflictingSource || (projectPath && normalizeClientPathKey(projectPath) === outKey)) {
      const msg = conflictingSource
        ? `Refusing to overwrite imported source media "${conflictingSource.name}". Choose a different export file.`
        : 'Refusing to overwrite the active project file. Choose a different export file.';
      setExportProgress({
        status: 'error',
        progress: 0,
        fps: 0,
        speed: '0x',
        etaSec: null,
        outputPath,
        modeUsed: mode === 'lossless' ? 'lossless' : codec,
        error: msg,
      });
      showToast(msg);
      return;
    }

    setExportProgress({
      status: 'running',
      progress: 0.01,
      fps: 0,
      speed: 'starting',
      etaSec: null,
      outputPath,
      modeUsed: mode === 'lossless' ? 'lossless' : codec,
      error: null,
    });
    try {
      await startExport(buildPayload(outputPath, mode));
    } catch (e) {
      const msg = String(e);
      setExportProgress({
        status: 'error',
        progress: 0,
        fps: 0,
        speed: '0x',
        etaSec: null,
        outputPath,
        modeUsed: mode === 'lossless' ? 'lossless' : codec,
        error: msg,
      });
      showToast(`Export error: ${msg}`);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !isRunning && setShow(false)}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Zap size={16} color="var(--accent)" />
            Export Sequence
          </div>
          <button
            className="icon-btn square"
            onClick={() => setShow(false)}
            disabled={isRunning}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {/* Smart Render & Lossless Analyzer Banner */}
          <div
            className={`lossless-banner ${
              eligibility?.eligible || eligibility?.smartRenderEligible ? 'ready' : 'unavailable'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Sparkles
                  size={13}
                  color={
                    eligibility?.eligible || eligibility?.smartRenderEligible
                      ? 'var(--emerald)'
                      : 'var(--cyan)'
                  }
                />
                {eligibility?.eligible
                  ? 'Instant Lossless Stream-Copy Eligible'
                  : eligibility?.smartRenderEligible
                    ? `Smart Turbo Ready (${eligibility.cleanPercent}% Stream-Copied)`
                    : 'GPU Fast-Path Active (D3D11VA + Native YUV AMF)'}
              </span>
              {eligibility?.eligible ? (
                <span className="pill ok">ZERO RE-ENCODE</span>
              ) : eligibility?.smartRenderEligible ? (
                <span className="pill ok mono">~{eligibility.estimatedSpeedup}x FASTER</span>
              ) : (
                <span className="pill proxy">FAST-PATH</span>
              )}
            </div>
            {eligibility && !eligibility.eligible && eligibility.reasons.length > 0 && (
              <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {eligibility.smartRenderEligible
                  ? `Only edited intervals render on GPU; untouched ${eligibility.cleanPercent}% copies bit-exact.`
                  : eligibility.reasons[0]}
              </span>
            )}
          </div>

          {/* 3-Way Export Mode Segmented */}
          <div className="segmented" style={{ width: '100%' }}>
            <button
              style={{ flex: 1, height: 28 }}
              className={mode === 'lossless' ? 'active' : ''}
              disabled={!eligibility?.eligible || isRunning}
              onClick={() => setMode('lossless')}
            >
              Instant Lossless
            </button>
            <button
              style={{ flex: 1, height: 28 }}
              className={mode === 'smart' ? 'active' : ''}
              disabled={isRunning}
              onClick={() => setMode('smart')}
            >
              Smart Turbo
            </button>
            <button
              style={{ flex: 1, height: 28 }}
              className={mode === 'encode' ? 'active' : ''}
              disabled={isRunning}
              onClick={() => setMode('encode')}
            >
              Full AMF GPU
            </button>
          </div>

          {mode !== 'lossless' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="param-row">
                <span className="param-label">Resolution</span>
                <select
                  className="studio-select"
                  value={resPreset}
                  disabled={isRunning}
                  onChange={(e) => setResPreset(e.target.value as ResPreset)}
                >
                  <option value="source">
                    Match Source ({projectWidth}×{projectHeight})
                  </option>
                  <option value="shorts-1080">Shorts / TikTok 9:16 (1080×1920)</option>
                  <option value="shorts-720">Shorts Fast 9:16 (720×1280)</option>
                  <option value="audit-qc">Audit QC Copy (720p @ 30fps, &lt;15 MB)</option>
                  <option value="2160p">4K UHD (3840×2160)</option>
                  <option value="1440p">QHD (2560×1440)</option>
                  <option value="1080p">Full HD (1920×1080)</option>
                  <option value="720p">HD (1280×720)</option>
                </select>
              </div>

              <div className="param-row">
                <span className="param-label">Encoder</span>
                <select
                  className="studio-select"
                  value={codec}
                  disabled={isRunning}
                  onChange={(e) => setCodec(e.target.value as typeof codec)}
                >
                  <option value="h264_amf">H.264 — AMD AMF GPU (Fastest)</option>
                  <option value="hevc_amf">HEVC / H.265 — AMD AMF GPU (4K Compact)</option>
                  <option value="libx264">H.264 — CPU x264 Software</option>
                </select>
              </div>

              <div className="param-row">
                <span className="param-label">Quality QP</span>
                <input
                  type="range"
                  className="studio-range"
                  min={16}
                  max={28}
                  value={qp}
                  disabled={isRunning}
                  onChange={(e) => setQp(Number(e.target.value))}
                />
                <span className="param-val mono">QP {qp}</span>
              </div>

              <div className="param-row">
                <span className="param-label">Audio AAC</span>
                <select
                  className="studio-select"
                  value={audioBitrate}
                  disabled={isRunning}
                  onChange={(e) => setAudioBitrate(Number(e.target.value))}
                >
                  <option value={128}>128 kbps</option>
                  <option value={192}>192 kbps (Recommended)</option>
                  <option value={320}>320 kbps Studio</option>
                </select>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={drawSafeZones}
                  disabled={isRunning}
                  onChange={(e) => setDrawSafeZones(e.target.checked)}
                />
                <span>Burn TikTok / Shorts Safe-Zone QA Guides</span>
              </label>

              {(inPointSec !== null || outPointSec !== null) && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={useRange}
                    onChange={(e) => setUseRange(e.target.checked)}
                  />
                  <span>Export In/Out range only</span>
                </label>
              )}
            </div>
          )}

          {/* Live Progress Bar */}
          {exportProgress && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: 11.5 }}>
                <span style={{ fontWeight: 600 }}>
                  {exportProgress.status === 'done' ? (
                    <span style={{ color: 'var(--emerald)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <CheckCircle2 size={14} /> Render Complete
                    </span>
                  ) : exportProgress.status === 'error' ? (
                    <span style={{ color: '#F87171' }}>Render Failed</span>
                  ) : exportProgress.status === 'cancelled' ? (
                    'Cancelled'
                  ) : (
                    `Rendering (${exportProgress.modeUsed})...`
                  )}
                </span>
                {exportProgress.status !== 'error' && (
                  <span className="mono">
                    {Math.round(exportProgress.progress * 100)}%
                    {exportProgress.speed && exportProgress.status === 'running'
                      ? ` · ${exportProgress.speed}`
                      : ''}
                    {exportProgress.etaSec && exportProgress.status === 'running'
                      ? ` · ETA ${Math.ceil(exportProgress.etaSec)}s`
                      : ''}
                  </span>
                )}
              </div>
              {exportProgress.status === 'error' && exportProgress.error ? (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'rgba(239, 68, 68, 0.12)',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    color: '#FCA5A5',
                    fontSize: 11,
                    wordBreak: 'break-word',
                    userSelect: 'text',
                  }}
                >
                  {exportProgress.error}
                </div>
              ) : (
                <div className="proxy-bar" style={{ height: 6 }}>
                  <div
                    className="proxy-bar-fill"
                    style={{ width: `${Math.round(exportProgress.progress * 100)}%` }}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          {isDone && exportProgress?.outputPath && (
            <>
              <button
                className="btn-secondary"
                onClick={() => void revealInExplorer(exportProgress.outputPath)}
              >
                <FolderOpen size={13} /> Reveal
              </button>
              <button
                className="btn-secondary"
                style={{ borderColor: 'rgba(34, 211, 238, 0.45)', color: 'var(--cyan)' }}
                onClick={() => {
                  setShow(false);
                  setShowPublishModal(true, exportProgress.outputPath);
                }}
              >
                <Share2 size={13} /> Publish Short
              </button>
            </>
          )}
          {isRunning ? (
            <button className="btn-secondary" onClick={() => void cancelExport()}>
              Cancel Render
            </button>
          ) : (
            <>
              <button className="btn-secondary" onClick={() => setShow(false)}>
                Close
              </button>
              <button
                className="btn-primary"
                disabled={clips.length === 0}
                onClick={handleStart}
              >
                {mode === 'lossless'
                  ? 'Export Lossless'
                  : mode === 'smart'
                    ? 'Smart Turbo Export'
                    : 'Render MP4'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
