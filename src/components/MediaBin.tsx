import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Box,
  Film,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Music,
  Plus,
  Sparkles,
  Subtitles,
  Trash2,
  Type,
  Upload,
  Volume2,
} from 'lucide-react';
import { useEditorStore } from '../state/editorStore';
import {
  exportSrtFile,
  importMediaFiles,
  importSrtFile,
  listBgmAssets,
  listSfxAssets,
  openBgmFolder,
  openSfxFolder,
  pickMediaFiles,
  pickSaveSrtPath,
  pickSrtFile,
  requestProxy,
  revealInExplorer,
  separateAudioStems,
} from '../lib/tauriBridge';
import { lintCaptionsAndGraphics } from '../lib/captionLinter';
import { CAPTION_PRESETS, formatShortTime } from '../lib/formatters';
import type { BgmAsset, SfxAsset } from '../types/project';
import { ContextMenu, type ContextMenuState } from './ContextMenu';
import { TranscriptPanel } from './TranscriptPanel';

type BinTab = 'media' | 'titles' | 'sfx' | 'captions' | 'transcript';

export const MediaBin: React.FC = () => {
  const [tab, setTab] = useState<BinTab>('media');
  const [importing, setImporting] = useState(false);
  const [sfxList, setSfxList] = useState<SfxAsset[]>([]);
  const [bgmList, setBgmList] = useState<BgmAsset[]>([]);
  const [audioSubTab, setAudioSubTab] = useState<'sfx' | 'bgm'>('sfx');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const media = useEditorStore((s) => s.media);
  const clips = useEditorStore((s) => s.clips);
  const projectWidth = useEditorStore((s) => s.projectWidth);
  const projectHeight = useEditorStore((s) => s.projectHeight);
  const proxyMode = useEditorStore((s) => s.proxyMode);
  const captions = useEditorStore((s) => s.captions);
  const captionStyle = useEditorStore((s) => s.captionStyle);
  const currentTimeSec = useEditorStore((s) => s.currentTimeSec);
  const addMediaAssets = useEditorStore((s) => s.addMediaAssets);
  const removeMediaAsset = useEditorStore((s) => s.removeMediaAsset);
  const appendMediaToTimeline = useEditorStore((s) => s.appendMediaToTimeline);
  const addTextClip = useEditorStore((s) => s.addTextClip);
  const addGraphicClip = useEditorStore((s) => s.addGraphicClip);
  const addAdjustmentLayer = useEditorStore((s) => s.addAdjustmentLayer);
  const updateTrack = useEditorStore((s) => s.updateTrack);
  const setCaptions = useEditorStore((s) => s.setCaptions);
  const setCaptionPreset = useEditorStore((s) => s.setCaptionPreset);
  const setCaptionStyle = useEditorStore((s) => s.setCaptionStyle);
  const addCaptionAtPlayhead = useEditorStore((s) => s.addCaptionAtPlayhead);
  const updateCaption = useEditorStore((s) => s.updateCaption);
  const deleteCaption = useEditorStore((s) => s.deleteCaption);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const showToast = useEditorStore((s) => s.showToast);

  const captionWarnings = useMemo(
    () => lintCaptionsAndGraphics(captions, captionStyle, clips, projectWidth, projectHeight),
    [captions, captionStyle, clips, projectWidth, projectHeight]
  );

  useEffect(() => {
    if (tab !== 'sfx') return;
    void listSfxAssets()
      .then((list) => setSfxList(list))
      .catch(() => {});
    void listBgmAssets()
      .then((list) => setBgmList(list))
      .catch(() => {});
  }, [tab]);

  const handleAddBgm = async (bgm: BgmAsset) => {
    try {
      const existing = useEditorStore.getState().media.find((m) => m.path === bgm.path);
      if (existing) {
        appendMediaToTimeline(existing.id, 'a1', 0);
        updateTrack('a1', { autoSilenceDrop: true });
        showToast(`Added BGM: ${bgm.name} (Auto-Duck ON)`);
        return;
      }
      const imported = await importMediaFiles([bgm.path], false);
      if (imported.length > 0) {
        addMediaAssets(imported);
        appendMediaToTimeline(imported[0].id, 'a1', 0);
        updateTrack('a1', { autoSilenceDrop: true });
        showToast(`Added BGM: ${bgm.name} (Auto-Duck ON)`);
      }
    } catch (e) {
      showToast(`BGM error: ${String(e)}`);
    }
  };

  const handleAddSfx = async (sfx: SfxAsset) => {
    try {
      const existing = useEditorStore.getState().media.find((m) => m.path === sfx.path);
      if (existing) {
        appendMediaToTimeline(existing.id, 'a1', currentTimeSec);
        showToast(`Added SFX: ${sfx.name}`);
        return;
      }
      const imported = await importMediaFiles([sfx.path], false);
      if (imported.length > 0) {
        addMediaAssets(imported);
        appendMediaToTimeline(imported[0].id, 'a1', currentTimeSec);
        showToast(`Added SFX: ${sfx.name}`);
      }
    } catch (e) {
      showToast(`SFX error: ${String(e)}`);
    }
  };

  const handleImport = async () => {
    const paths = await pickMediaFiles();
    if (paths.length === 0) return;
    setImporting(true);
    try {
      const assets = await importMediaFiles(paths, proxyMode !== 'original');
      addMediaAssets(assets);
      const proxCount = assets.filter((a) => a.needsProxy).length;
      showToast(
        proxCount > 0
          ? `Imported ${assets.length} clip(s) — building ${proxCount} AMF proxy`
          : `Imported ${assets.length} clip(s)`
      );
    } catch (e) {
      showToast(`Import error: ${String(e)}`);
    } finally {
      setImporting(false);
    }
  };

  const handleImportSrt = async () => {
    const p = await pickSrtFile();
    if (!p) return;
    try {
      const cues = await importSrtFile(p);
      setCaptions(cues);
      showToast(`Loaded ${cues.length} SRT captions`);
    } catch (e) {
      showToast(`SRT import failed: ${String(e)}`);
    }
  };

  const handleExportSrt = async () => {
    const p = await pickSaveSrtPath();
    if (!p) return;
    try {
      await exportSrtFile(p, captions);
      showToast('Exported SRT file');
    } catch (e) {
      showToast(`SRT export failed: ${String(e)}`);
    }
  };

  return (
    <aside className="panel panel-left">
      <div className="panel-header">
        <div className="tab-strip">
          <button
            className={`tab-btn ${tab === 'media' ? 'active' : ''}`}
            onClick={() => setTab('media')}
          >
            Media
          </button>
          <button
            className={`tab-btn ${tab === 'titles' ? 'active' : ''}`}
            onClick={() => setTab('titles')}
          >
            Titles
          </button>
          <button
            className={`tab-btn ${tab === 'sfx' ? 'active' : ''}`}
            onClick={() => setTab('sfx')}
          >
            SFX
          </button>
          <button
            className={`tab-btn ${tab === 'captions' ? 'active' : ''}`}
            onClick={() => setTab('captions')}
          >
            Caps ({captions.length})
          </button>
          <button
            className={`tab-btn ${tab === 'transcript' ? 'active' : ''}`}
            onClick={() => setTab('transcript')}
          >
            Text
          </button>
        </div>
      </div>

      {tab === 'media' && (
        <div className="bin-body scroll-y">
          <button
            className="btn-secondary"
            style={{ width: '100%' }}
            onClick={handleImport}
            disabled={importing}
          >
            <Upload size={13} />
            {importing ? 'Probing...' : 'Import Media'}
          </button>

          {media.length === 0 ? (
            <div className="drop-empty" onClick={handleImport}>
              <Film size={24} strokeWidth={1.5} />
              <span style={{ fontWeight: 500, color: 'var(--text-secondary)' }}>
                Drop 4K clips or .GLB 3D models
              </span>
              <span style={{ fontSize: 10.5 }}>MP4 · MOV · MKV · WAV · PNG · GLB</span>
            </div>
          ) : (
            media.map((asset) => (
              <div
                key={asset.id}
                className="media-card"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/x-vektor-media', asset.id);
                }}
                onDoubleClick={() => appendMediaToTimeline(asset.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      {
                        id: 'append',
                        label: 'Append to Timeline',
                        onSelect: () => appendMediaToTimeline(asset.id),
                      },
                      {
                        id: 'insert',
                        label: 'Insert at Playhead',
                        onSelect: () => appendMediaToTimeline(asset.id, undefined, currentTimeSec),
                      },
                      { id: 'd1', divider: true },
                      {
                        id: 'proxy',
                        label: 'Generate 720p AMF Proxy',
                        disabled: asset.mediaType !== 'video' || asset.proxyStatus === 'ready' || asset.proxyStatus === 'generating',
                        onSelect: () => void requestProxy(asset.id),
                      },
                      {
                        id: 'stems',
                        label: 'Separate Audio Stems (Vocals / Music)',
                        disabled: !asset.hasAudio,
                        onSelect: async () => {
                          showToast(`Separating stems for ${asset.name}...`);
                          try {
                            const res = await separateAudioStems(asset.path);
                            if (res.ok) {
                              const imp = await importMediaFiles([res.vocalsPath, res.otherPath], false);
                              if (imp.length > 0) addMediaAssets(imp);
                              showToast(`Stems ready (${res.mode})`);
                            }
                          } catch (err) {
                            showToast(`Stem split failed: ${String(err)}`);
                          }
                        },
                      },
                      {
                        id: 'reveal',
                        label: 'Reveal File in Explorer',
                        onSelect: () => void revealInExplorer(asset.path),
                      },
                      { id: 'd2', divider: true },
                      {
                        id: 'remove',
                        label: 'Remove from Media Bin',
                        danger: true,
                        onSelect: () => removeMediaAsset(asset.id),
                      },
                    ],
                  });
                }}
              >
                <div className="media-card-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    {asset.mediaType === 'video' ? (
                      <Film size={13} color="#60A5FA" />
                    ) : asset.mediaType === 'audio' ? (
                      <Music size={13} color="#34D399" />
                    ) : asset.mediaType === 'model3d' ? (
                      <Box size={13} color="#22D3EE" />
                    ) : (
                      <ImageIcon size={13} color="#A78BFA" />
                    )}
                    <span className="media-name" title={asset.name}>
                      {asset.name}
                    </span>
                  </div>
                  <button
                    className="icon-btn square"
                    style={{ width: 22, height: 22 }}
                    onClick={() => appendMediaToTimeline(asset.id)}
                    title="Append to timeline"
                  >
                    <Plus size={13} />
                  </button>
                </div>

                <div className="media-meta">
                  {asset.is4k ? (
                    <span className="pill uhd">4K</span>
                  ) : asset.height > 0 ? (
                    <span className="pill mono">{asset.height}p</span>
                  ) : null}
                  {asset.videoCodec && (
                    <span className="pill mono">{asset.videoCodec.toUpperCase()}</span>
                  )}
                  <span className="pill mono">{formatShortTime(asset.durationSec)}</span>

                  {asset.proxyStatus === 'ready' && <span className="pill proxy">PROXY</span>}
                  {asset.proxyStatus === 'generating' && (
                    <span className="pill warn mono">
                      {Math.round(asset.proxyProgress * 100)}%
                    </span>
                  )}
                  {asset.proxyStatus === 'queued' && <span className="pill warn">QUEUED</span>}
                  {asset.mediaType === 'video' && asset.proxyStatus === 'none' && (
                    <button
                      className="pill"
                      style={{ cursor: 'pointer' }}
                      onClick={() => void requestProxy(asset.id)}
                      title="Generate 720p AMF Proxy"
                    >
                      <Sparkles size={9} /> Proxy
                    </button>
                  )}
                </div>

                {asset.proxyStatus === 'generating' && (
                  <div className="proxy-bar">
                    <div
                      className="proxy-bar-fill"
                      style={{ width: `${Math.round(asset.proxyProgress * 100)}%` }}
                    />
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'titles' && (
        <div className="bin-body scroll-y">
          <button
            className="media-card"
            style={{
              textAlign: 'left',
              cursor: 'pointer',
              borderColor: 'rgba(250, 204, 21, 0.35)',
              background: 'rgba(250, 204, 21, 0.08)',
            }}
            onClick={() => addGraphicClip('pill-badge')}
          >
            <div className="media-card-top">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, color: '#FACC15' }}>
                <Sparkles size={13} color="#FACC15" />
                Designer Hook Pill (2×)
              </span>
              <Plus size={13} color="#FACC15" />
            </div>
            <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
              Glowing capsule badge with bounce pop-in
            </span>
          </button>

          <button
            className="media-card"
            style={{
              textAlign: 'left',
              cursor: 'pointer',
              borderColor: 'rgba(34, 211, 238, 0.35)',
              background: 'rgba(34, 211, 238, 0.08)',
            }}
            onClick={() => addGraphicClip('freeze-callout')}
          >
            <div className="media-card-top">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, color: '#22D3EE' }}>
                <Sparkles size={13} color="#22D3EE" />
                Freeze-Frame Callout (2×)
              </span>
              <Plus size={13} color="#22D3EE" />
            </div>
            <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
              Spotlight ring, arrow & card (draggable)
            </span>
          </button>

          <button
            className="media-card"
            style={{
              textAlign: 'left',
              cursor: 'pointer',
              borderColor: 'rgba(52, 211, 153, 0.35)',
              background: 'rgba(52, 211, 153, 0.08)',
            }}
            onClick={() => addGraphicClip('lower-third-pill')}
          >
            <div className="media-card-top">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, color: '#34D399' }}>
                <Sparkles size={13} color="#34D399" />
                Lower-Third Pill (2×)
              </span>
              <Plus size={13} color="#34D399" />
            </div>
            <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
              Static title + subtitle pill (YT safe)
            </span>
          </button>

          <button
            className="media-card"
            style={{
              textAlign: 'left',
              cursor: 'pointer',
              borderColor: 'rgba(245, 158, 11, 0.35)',
              background: 'rgba(245, 158, 11, 0.08)',
            }}
            onClick={() => addAdjustmentLayer()}
          >
            <div className="media-card-top">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600, color: '#FBBF24' }}>
                <Sparkles size={13} color="#FBBF24" />
                Adjustment Layer (V2)
              </span>
              <Plus size={13} color="#FBBF24" />
            </div>
            <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
              Grade & LUT all tracks underneath
            </span>
          </button>

          {(
            [
              { id: 'title', label: 'Cinematic Tracking', sample: 'VEKTOR STUDIO', font: 'Bahnschrift', color: '#EEF2F8' },
              { id: 'lower-third', label: 'Lower Third Slide', sample: 'SPEAKER — Director', font: 'Segoe UI', color: '#FF8066' },
              { id: 'kinetic-pop', label: 'Kinetic Elastic Pop', sample: 'BOOM! BIG MOMENT', font: 'Impact', color: '#FBBF24' },
              { id: 'typewriter', label: 'Typewriter Terminal', sample: 'SCENE 01 // TOKYO 4K', font: 'Consolas', color: '#22D3EE' },
              { id: 'minimal', label: 'Editorial Serif Reveal', sample: 'Chapter 01', font: 'Georgia', color: '#E2E8F0' },
            ] as const
          ).map((preset) => (
            <button
              key={preset.id}
              className="media-card"
              style={{ textAlign: 'left', cursor: 'pointer' }}
              onClick={() => addTextClip(preset.id)}
            >
              <div className="media-card-top">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <Type size={13} color="#C4B5FD" />
                  {preset.label}
                </span>
                <Plus size={13} color="var(--text-secondary)" />
              </div>
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 5,
                  background: 'var(--bg-0)',
                  fontSize: 11.5,
                  fontWeight: 700,
                  fontFamily: `"${preset.font}", sans-serif`,
                  color: preset.color,
                }}
              >
                {preset.sample}
              </div>
            </button>
          ))}
        </div>
      )}

      {tab === 'sfx' && (
        <div className="bin-body scroll-y">
          <div className="segmented" style={{ width: '100%' }}>
            <button
              style={{ flex: 1 }}
              className={audioSubTab === 'sfx' ? 'active' : ''}
              onClick={() => setAudioSubTab('sfx')}
            >
              SFX ({sfxList.length})
            </button>
            <button
              style={{ flex: 1 }}
              className={audioSubTab === 'bgm' ? 'active' : ''}
              onClick={() => setAudioSubTab('bgm')}
            >
              BGM ({bgmList.length})
            </button>
          </div>
          {audioSubTab === 'sfx' ? (
            <>
              <button
                className="btn-secondary"
                style={{ width: '100%' }}
                onClick={async () => {
                  await openSfxFolder();
                  const refreshed = await listSfxAssets();
                  setSfxList(refreshed);
                }}
              >
                <FolderOpen size={12} /> Open Custom SFX Folder
              </button>
              {sfxList.map((sfx) => (
                <button
                  key={sfx.id}
                  className="media-card"
                  style={{ textAlign: 'left', cursor: 'pointer' }}
                  onClick={() => void handleAddSfx(sfx)}
                >
                  <div className="media-card-top">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <Volume2 size={13} color={sfx.category === 'custom' ? '#FBBF24' : '#34D399'} />
                      {sfx.name}
                    </span>
                    <Plus size={13} color="var(--text-secondary)" />
                  </div>
                  <div className="media-meta">
                    <span className="pill">{sfx.category === 'custom' ? 'CUSTOM' : 'MEME SFX'}</span>
                    <span className="pill mono">{sfx.durationSec.toFixed(2)}s</span>
                  </div>
                </button>
              ))}
            </>
          ) : (
            <>
              <button
                className="btn-secondary"
                style={{ width: '100%' }}
                onClick={async () => {
                  await openBgmFolder();
                  const refreshed = await listBgmAssets();
                  setBgmList(refreshed);
                }}
              >
                <FolderOpen size={12} /> Open Custom BGM Folder
              </button>
              {bgmList.map((bgm) => (
                <button
                  key={bgm.id}
                  className="media-card"
                  style={{ textAlign: 'left', cursor: 'pointer' }}
                  onClick={() => void handleAddBgm(bgm)}
                >
                  <div className="media-card-top">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <Music size={13} color="#60A5FA" />
                      {bgm.name}
                    </span>
                    <Plus size={13} color="var(--text-secondary)" />
                  </div>
                  <div className="media-meta">
                    <span className="pill">{bgm.mood.toUpperCase()}</span>
                    <span className="pill mono">{bgm.bpm} BPM</span>
                    <span className="pill mono">{bgm.durationSec.toFixed(0)}s</span>
                  </div>
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {tab === 'captions' && (
        <div className="bin-body scroll-y">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            {CAPTION_PRESETS.map((cp) => (
              <button
                key={cp.id}
                className={`btn-secondary ${captionStyle.preset === cp.id ? 'active' : ''}`}
                style={{
                  height: 26,
                  fontSize: 10.5,
                  borderColor: captionStyle.preset === cp.id ? 'var(--accent)' : undefined,
                  color: captionStyle.preset === cp.id ? '#FFFFFF' : undefined,
                }}
                onClick={() => setCaptionPreset(cp.id)}
              >
                {cp.label}
              </button>
            ))}
          </div>
          <div className="param-row" style={{ padding: '2px 2px' }}>
            <span className="param-label">Y Pos</span>
            <input
              type="range"
              className="studio-range"
              min={0.2}
              max={0.9}
              step={0.01}
              value={captionStyle.yPosition}
              onChange={(e) => setCaptionStyle({ yPosition: Number(e.target.value) })}
            />
            <span className="param-val mono">{Math.round(captionStyle.yPosition * 100)}%</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn-secondary" style={{ flex: 1 }} onClick={handleImportSrt}>
              <Subtitles size={12} /> Import SRT
            </button>
            <button
              className="btn-secondary"
              style={{ flex: 1 }}
              onClick={handleExportSrt}
              disabled={captions.length === 0}
            >
              <FileText size={12} /> Save SRT
            </button>
          </div>
          <button
            className="btn-secondary"
            style={{ width: '100%' }}
            onClick={() => addCaptionAtPlayhead('Caption text')}
          >
            <Plus size={12} /> Add Cue at Playhead
          </button>

          {captionWarnings.length > 0 && (
            <div
              style={{
                padding: '7px 8px',
                borderRadius: 6,
                background: 'rgba(245, 158, 11, 0.10)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, fontWeight: 600, color: '#FBBF24' }}>
                <AlertTriangle size={12} /> {captionWarnings.length} Lint Warning{captionWarnings.length > 1 ? 's' : ''}
              </span>
              {captionWarnings.slice(0, 4).map((w, idx) => (
                <button
                  key={idx}
                  style={{ textAlign: 'left', fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.3 }}
                  onClick={() => setCurrentTime(w.timeSec)}
                >
                  • {w.message}
                </button>
              ))}
            </div>
          )}

          {captions.map((cue) => (
            <div key={cue.id} className="media-card" style={{ cursor: 'default' }}>
              <div className="media-card-top">
                <button
                  className="mono"
                  style={{ fontSize: 10.5, color: 'var(--cyan)' }}
                  onClick={() => setCurrentTime(cue.startSec)}
                >
                  {formatShortTime(cue.startSec)} → {formatShortTime(cue.endSec)}
                </button>
                <button
                  className="icon-btn square"
                  style={{ width: 20, height: 20 }}
                  onClick={() => deleteCaption(cue.id)}
                >
                  <Trash2 size={11} />
                </button>
              </div>
              <input
                className="studio-input"
                value={cue.text}
                onChange={(e) => updateCaption(cue.id, { text: e.target.value })}
              />
            </div>
          ))}
        </div>
      )}
      {tab === 'transcript' && (
        <div className="bin-body" style={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <TranscriptPanel />
        </div>
      )}
      <ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </aside>
  );
};
