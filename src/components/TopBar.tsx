import React, { useState } from 'react';
import {
  Cpu,
  Download,
  FilePlus2,
  FolderOpen,
  HardDrive,
  HelpCircle,
  Save,
  Share2,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { useEditorStore } from '../state/editorStore';
import {
  clearAutosave,
  clearCache,
  loadProjectFile,
  pickProjectOpenPath,
  registerProjectMedia,
  trackClipMotion,
} from '../lib/tauriBridge';
import { guardUnsavedChanges, saveCurrentProject } from '../lib/projectGuard';
import { ASPECT_PRESETS, formatBytes } from '../lib/formatters';
import type { ProjectFile, ProxyMode } from '../types/project';

export const TopBar: React.FC = () => {
  const projectName = useEditorStore((s) => s.projectName);
  const revision = useEditorStore((s) => s.revision);
  const lastSavedRevision = useEditorStore((s) => s.lastSavedRevision);
  const projectWidth = useEditorStore((s) => s.projectWidth);
  const projectHeight = useEditorStore((s) => s.projectHeight);
  const backgroundFill = useEditorStore((s) => s.backgroundFill);
  const proxyMode = useEditorStore((s) => s.proxyMode);
  const telemetry = useEditorStore((s) => s.telemetry);
  const bootstrap = useEditorStore((s) => s.bootstrap);
  const setProjectName = useEditorStore((s) => s.setProjectName);
  const setProxyMode = useEditorStore((s) => s.setProxyMode);
  const setSequenceFormat = useEditorStore((s) => s.setSequenceFormat);
  const setBackgroundFill = useEditorStore((s) => s.setBackgroundFill);
  const setShowExportModal = useEditorStore((s) => s.setShowExportModal);
  const setShowPublishModal = useEditorStore((s) => s.setShowPublishModal);
  const setShowShortcutsModal = useEditorStore((s) => s.setShowShortcutsModal);
  const loadProjectData = useEditorStore((s) => s.loadProjectData);
  const newProject = useEditorStore((s) => s.newProject);
  const showToast = useEditorStore((s) => s.showToast);

  const [hudOpen, setHudOpen] = useState(false);
  const [reframing, setReframing] = useState(false);
  const isDirty = revision !== lastSavedRevision;

  const handleAutoReframe916 = async () => {
    const st = useEditorStore.getState();
    const v1Clips = st.clips.filter((c) => c.trackId === 'v1' && c.kind === 'video' && c.mediaId);
    setSequenceFormat(1080, 1920);
    if (v1Clips.length === 0) {
      showToast('Switched to 9:16 (1080×1920)');
      return;
    }
    setReframing(true);
    showToast(`Auto-Reframing ${v1Clips.length} clip(s) to 9:16...`);
    let tracked = 0;
    try {
      for (const clip of v1Clips) {
        const asset = st.media.find((m) => m.id === clip.mediaId);
        if (!asset || asset.width <= asset.height) continue;
        // Fill 9:16 vertical frame with 16:9 clip: scale = (16/9) / (9/16) = 3.16x -> cover nicely
        const coverScale = Number(
          Math.max(1.0, (asset.width / Math.max(1, asset.height)) / (9 / 16)).toFixed(3)
        );
        st.updateClipTransform(clip.id, { scale: coverScale }, true);
        try {
          const res = await trackClipMotion({
            mediaPath: asset.path,
            startSec: clip.sourceInSec,
            durationSec: Math.min(clip.durationSec * (clip.speed || 1), 60),
            mode: 'face',
            sampleFps: 8,
            maxHeight: 360,
            smoothing: 'high',
            rdpEpsilon: 0.02,
          });
          if (res.ok && res.samples.length >= 2) {
            const kfsX = res.samples.map((sm, idx) => ({
              id: `rfx_${clip.id}_${idx}`,
              timeOffsetSec: Math.max(0, Math.min(clip.durationSec, sm.t / Math.max(0.05, clip.speed || 1))),
              value: Math.max(-1.05, Math.min(1.05, (0.5 - sm.x) * coverScale * 0.95)),
              easing: 'easeInOut' as const,
            }));
            st.applyMotionTrackKeyframes(clip.id, kfsX, []);
            tracked++;
          }
        } catch {
          // Face tracker optional; coverScale framing still applied!
        }
      }
      showToast(
        tracked > 0
          ? `Auto-Reframed 9:16 (${tracked} face-tracked)`
          : 'Auto-Reframed 9:16 (center fill)'
      );
    } finally {
      setReframing(false);
    }
  };

  const handleNew = async () => {
    const ok = await guardUnsavedChanges('starting a new project');
    if (!ok) return;
    newProject();
    void clearAutosave();
  };

  const handleOpen = async () => {
    const ok = await guardUnsavedChanges('opening another project');
    if (!ok) return;
    const path = await pickProjectOpenPath();
    if (!path) return;
    try {
      const raw = await loadProjectFile(path);
      const parsed = JSON.parse(raw) as ProjectFile;
      loadProjectData(parsed, path);
      await registerProjectMedia(useEditorStore.getState().media);
      void clearAutosave();
      showToast(`Opened ${parsed.name}`);
    } catch (e) {
      showToast(`Open failed: ${String(e)}`);
    }
  };

  const handleSave = async () => {
    await saveCurrentProject();
  };

  const handleClearCache = async () => {
    try {
      const freed = await clearCache();
      showToast(`Freed ${formatBytes(freed)} cache`);
      setHudOpen(false);
    } catch (e) {
      showToast(`Cache clear failed: ${String(e)}`);
    }
  };

  const amfReady = Boolean(bootstrap?.capabilities?.h264Amf);
  const pressure = telemetry?.memoryPressure ?? 'normal';

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand-mark">
          <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <rect width="24" height="24" rx="6" fill="#171C26" stroke="rgba(255,255,255,0.12)" />
            <path d="M5.5 6.5L11.5 18.5H13.2L8.2 6.5H5.5Z" fill="#EEF2F8" />
            <path d="M18.5 6.5L12.5 18.5H10.8L15.8 6.5H18.5Z" fill="#FF5436" />
          </svg>
          <span className="brand-word">VEKTOR</span>
        </div>

        <input
          className="project-title-input"
          value={projectName}
          onChange={(e) => setProjectName(e.target.value)}
          aria-label="Project name"
        />

        <button className="icon-btn" onClick={() => void handleNew()} title="New Project">
          <FilePlus2 size={13} />
          New
        </button>
        <button className="icon-btn" onClick={() => void handleOpen()} title="Open Project">
          <FolderOpen size={13} />
          Open
        </button>
        <button className="icon-btn" onClick={() => void handleSave()} title="Save Project (Ctrl+S)">
          <Save size={13} />
          Save{isDirty ? ' •' : ''}
        </button>
      </div>

      <div className="topbar-center">
        <div className="segmented" role="group" aria-label="Aspect ratio">
          {ASPECT_PRESETS.map((ap) => {
            const active =
              Math.abs(projectWidth / Math.max(1, projectHeight) - ap.width / ap.height) < 0.04;
            return (
              <button
                key={ap.id}
                className={active ? 'active' : ''}
                style={{ minWidth: 36 }}
                onClick={() => {
                  setSequenceFormat(ap.width, ap.height);
                  showToast(`Canvas ${ap.label} (${ap.width}×${ap.height})`);
                }}
                title={`Set canvas to ${ap.label} (${ap.width}×${ap.height})`}
              >
                {ap.label}
              </button>
            );
          })}
        </div>
        <button
          className={`icon-btn ${backgroundFill === 'blur' ? 'active-cyan' : ''}`}
          style={{ height: 24, padding: '0 7px', fontSize: 10.5 }}
          onClick={() => setBackgroundFill(backgroundFill === 'blur' ? 'black' : 'blur')}
          title="Blurred background fill for 9:16 Shorts"
        >
          Blur BG
        </button>
        <button
          className="icon-btn"
          style={{ height: 24, padding: '0 7px', fontSize: 10.5, color: '#FACC15' }}
          disabled={reframing}
          onClick={() => void handleAutoReframe916()}
          title="Auto-Reframe 16:9 → 9:16 with Face Tracking"
        >
          <Sparkles size={11} /> {reframing ? 'Reframing...' : 'Auto 9:16'}
        </button>

        <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontWeight: 600, marginLeft: 4 }}>
          PROXY
        </span>
        <div className="segmented" role="group" aria-label="Proxy mode">
          {(['auto', 'proxy', 'original'] as ProxyMode[]).map((mode) => (
            <button
              key={mode}
              className={proxyMode === mode ? 'active' : ''}
              onClick={() => setProxyMode(mode)}
            >
              {mode === 'auto' ? 'Auto' : mode === 'proxy' ? 'Proxy' : '4K Orig'}
            </button>
          ))}
        </div>
      </div>

      <div className="topbar-right">
        <div
          className="telemetry-pill"
          onClick={() => setHudOpen((v) => !v)}
          role="button"
          tabIndex={0}
          title="System RAM, CPU & AMD Hardware Telemetry"
        >
          <span className={`telemetry-dot ${pressure}`} />
          <span className="mono">
            {telemetry ? `${telemetry.appRamMb} MB` : '-- MB'}
          </span>
          <span style={{ color: 'var(--text-muted)' }}>|</span>
          <span className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <Cpu size={11} />
            {telemetry ? `${Math.round(telemetry.cpuUsagePct)}%` : '--%'}
          </span>
          {amfReady && (
            <span className="hw-badge">
              <Zap size={10} />
              AMF
            </span>
          )}
          {telemetry && telemetry.activeProxies > 0 && (
            <span className="pill warn mono">P:{telemetry.activeProxies}</span>
          )}

          {hudOpen && (
            <div className="telemetry-popover" onClick={(e) => e.stopPropagation()}>
              <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--text-primary)' }}>
                Ryzen / 8 GB Resource Guard
              </div>
              <div className="telemetry-row">
                <span>Vektor Footprint</span>
                <strong className="mono">{telemetry?.appRamMb ?? 0} MB</strong>
              </div>
              <div className="telemetry-row">
                <span>System Free RAM</span>
                <strong className="mono">
                  {telemetry ? `${telemetry.freeRamMb} / ${telemetry.totalRamMb} MB` : '--'}
                </strong>
              </div>
              <div className="telemetry-row">
                <span>Memory Guard</span>
                <strong style={{ textTransform: 'uppercase' }}>{pressure}</strong>
              </div>
              <div className="telemetry-row">
                <span>Hardware Pipeline</span>
                <strong className="mono">
                  {bootstrap?.capabilities?.d3d11va ? 'D3D11VA' : 'SW'} /{' '}
                  {bootstrap?.capabilities?.h264Amf ? 'H264+HEVC AMF' : 'x264'}
                </strong>
              </div>
              <div className="telemetry-row">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <HardDrive size={11} /> Proxy Cache
                </span>
                <strong className="mono">
                  {telemetry ? `${telemetry.cacheUsedMb} / ${telemetry.cacheMaxMb} MB` : '--'}
                </strong>
              </div>
              <button
                className="btn-secondary"
                style={{ width: '100%', marginTop: 4 }}
                onClick={handleClearCache}
              >
                <Trash2 size={12} /> Clear Proxy & Sprite Cache
              </button>
            </div>
          )}
        </div>

        <button
          className="icon-btn square"
          onClick={() => setShowShortcutsModal(true)}
          title="Keyboard Shortcuts (?)"
        >
          <HelpCircle size={15} />
        </button>

        <button
          className="icon-btn square"
          onClick={() => setShowPublishModal(true)}
          title="Quick-Publish to YouTube Shorts / TikTok"
        >
          <Share2 size={14} />
        </button>

        <button className="btn-primary" onClick={() => setShowExportModal(true)}>
          <Download size={13} />
          Export
        </button>
      </div>
    </header>
  );
};
