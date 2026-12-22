import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { useEditorStore } from '../state/editorStore';

const SHORTCUTS: [string, string][] = [
  ['Space', 'Play / Pause'],
  ['J / K / L', 'Shuttle Reverse / Stop / Forward (1x–4x)'],
  ['← / → (Shift)', 'Step 1 Frame (or 10 Frames with Shift)'],
  ['Home / End', 'Jump to Timeline Start / End'],
  ['S or Ctrl+B', 'Split Clip at Playhead'],
  ['Alt+Drag Clip', 'Slip Trim (Slide Source In/Out)'],
  ['Ctrl+Click / Drag Lane', 'Multi-Select / Marquee Box Select'],
  ['Ctrl+C / Ctrl+V', 'Copy / Paste Clip at Playhead'],
  ['Ctrl+D', 'Duplicate Selected Clip'],
  ['Del / Shift+Del', 'Delete / Force Ripple Delete'],
  ['M / N', 'Toggle Magnetic Track / Edge Snapping'],
  ['I / O / Alt+X', 'Set In / Set Out / Clear Range'],
  ['Ctrl+Z', 'Undo'],
  ['Ctrl+Y / Ctrl+Shift+Z', 'Redo'],
  ['Ctrl+S', 'Save Project'],
  ['Ctrl+Wheel / +/-', 'Zoom Timeline'],
  ['Esc', 'Close Modal / Deselect Clip'],
];

export const ShortcutsModal: React.FC = () => {
  const show = useEditorStore((s) => s.showShortcutsModal);
  const setShow = useEditorStore((s) => s.setShowShortcutsModal);

  if (!show) return null;

  return (
    <div className="modal-backdrop" onClick={() => setShow(false)}>
      <div className="modal-card" style={{ width: 430 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Keyboard size={15} color="var(--cyan)" />
            Keyboard Shortcuts
          </div>
          <button className="icon-btn square" onClick={() => setShow(false)}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body" style={{ gap: 8 }}>
          {SHORTCUTS.map(([keys, desc]) => (
            <div
              key={keys}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '5px 0',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <span style={{ color: 'var(--text-secondary)' }}>{desc}</span>
              <span className="kbd">{keys}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
