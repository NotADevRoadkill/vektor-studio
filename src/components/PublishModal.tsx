import React, { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, FolderOpen, Share2, X } from 'lucide-react';
import { useEditorStore } from '../state/editorStore';
import { openExternalUrl, revealInExplorer } from '../lib/tauriBridge';

type PlatformTab = 'youtube' | 'tiktok';

const TAG_PACKS = {
  idGaming: '#shorts #klipindo #streamerindo #gamingindo #ngakak #fyp #tiktokindo',
  idMeme: '#shorts #memeindo #ngakak #kocak #fyp #fypindo #viralindo',
  global: '#shorts #clips #gaming #funny #viral #fyp',
};

export const PublishModal: React.FC = () => {
  const show = useEditorStore((s) => s.showPublishModal);
  const setShow = useEditorStore((s) => s.setShowPublishModal);
  const projectName = useEditorStore((s) => s.projectName);
  const lastExportedPath = useEditorStore((s) => s.lastExportedPath);
  const showToast = useEditorStore((s) => s.showToast);

  const [platform, setPlatform] = useState<PlatformTab>('youtube');
  const [title, setTitle] = useState('');
  const [caption, setCaption] = useState('');
  const [tags, setTags] = useState(TAG_PACKS.idGaming);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!show) return;
    setTitle(projectName || 'Momen Kocak Stream');
    setCaption(`${projectName || 'Momen Kocak Stream'} — potong & edit di Vektor`);
    setCopied(false);
  }, [show, projectName]);

  if (!show) return null;

  const fullText =
    platform === 'youtube'
      ? `${title.trim()}\n\n${caption.trim()}\n\n${tags.trim()}`
      : `${title.trim()} ${tags.trim()}`;

  const copyPayload = async () => {
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      showToast('Copied title & hashtags');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast('Clipboard blocked — copy manually');
    }
  };

  const handleLaunchStudio = async () => {
    await copyPayload();
    if (lastExportedPath) {
      await revealInExplorer(lastExportedPath);
    }
    const url =
      platform === 'youtube'
        ? 'https://studio.youtube.com/'
        : 'https://www.tiktok.com/tiktokstudio/upload';
    await openExternalUrl(url);
  };

  return (
    <div className="modal-backdrop" onClick={() => setShow(false)}>
      <div className="modal-card" style={{ height: 470 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Share2 size={15} color="var(--cyan)" />
            Quick-Publish Short
          </div>
          <button className="icon-btn square" onClick={() => setShow(false)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ flex: 1 }}>
          <div className="segmented" style={{ width: '100%' }}>
            <button
              style={{ flex: 1, height: 28 }}
              className={platform === 'youtube' ? 'active' : ''}
              onClick={() => setPlatform('youtube')}
            >
              YouTube Shorts
            </button>
            <button
              style={{ flex: 1, height: 28 }}
              className={platform === 'tiktok' ? 'active' : ''}
              onClick={() => setPlatform('tiktok')}
            >
              TikTok Studio
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="wheel-label">Title / Hook</span>
              <input
                className="studio-input"
                value={title}
                maxLength={100}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="wheel-label">Description</span>
              <textarea
                className="studio-textarea"
                style={{ minHeight: 54 }}
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="wheel-label">Hashtags</span>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    className="pill"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setTags(TAG_PACKS.idGaming)}
                  >
                    ID Gaming
                  </button>
                  <button
                    className="pill"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setTags(TAG_PACKS.idMeme)}
                  >
                    ID Meme
                  </button>
                  <button
                    className="pill"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setTags(TAG_PACKS.global)}
                  >
                    Global
                  </button>
                </div>
              </div>
              <input
                className="studio-input mono"
                style={{ fontSize: 11 }}
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </div>

            {lastExportedPath && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '6px 10px',
                  borderRadius: 6,
                  background: 'var(--bg-0)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 10.5,
                }}
              >
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {lastExportedPath}
                </span>
                <button
                  className="icon-btn square"
                  style={{ width: 22, height: 22 }}
                  onClick={() => void revealInExplorer(lastExportedPath)}
                  title="Reveal exported MP4"
                >
                  <FolderOpen size={12} />
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn-secondary" onClick={() => void copyPayload()}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? 'Copied' : 'Copy Text'}
          </button>
          <button className="btn-primary" onClick={() => void handleLaunchStudio()}>
            <ExternalLink size={13} />
            {platform === 'youtube' ? 'Copy & Open YouTube Studio' : 'Copy & Open TikTok Studio'}
          </button>
        </div>
      </div>
    </div>
  );
};
