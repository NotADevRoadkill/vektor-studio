import React, { useEffect } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getTimelineDuration, useEditorStore } from './state/editorStore';
import {
  clearAutosave,
  getBootstrapInfo,
  importMediaFiles,
  isTauriRuntime,
  listSystemFonts,
  loadAutosave,
  loadProjectFile,
  readTextFile,
  registerProjectMedia,
  saveAutosave,
  subscribeBackendEvents,
} from './lib/tauriBridge';
import { guardUnsavedChanges, hasUnsavedChanges, saveCurrentProject } from './lib/projectGuard';
import { getCachedCubeLut, parseCubeLutText, setCachedCubeLut } from './lib/cubeLut';
import type { ProjectFile } from './types/project';
import { TopBar } from './components/TopBar';
import { MediaBin } from './components/MediaBin';
import { Viewport } from './components/Viewport';
import { Inspector } from './components/Inspector';
import { CurveEditor } from './components/CurveEditor';
import { TimelineCanvas } from './components/TimelineCanvas';
import { ExportModal } from './components/ExportModal';
import { PublishModal } from './components/PublishModal';
import { ShortcutsModal } from './components/ShortcutsModal';

export const App: React.FC = () => {
  const toastMessage = useEditorStore((s) => s.toastMessage);
  const autosaveRecoveryJson = useEditorStore((s) => s.autosaveRecoveryJson);
  const unsavedPrompt = useEditorStore((s) => s.unsavedPrompt);
  const resolveUnsavedPrompt = useEditorStore((s) => s.resolveUnsavedPrompt);
  const projectName = useEditorStore((s) => s.projectName);
  const revision = useEditorStore((s) => s.revision);
  const lastSavedRevision = useEditorStore((s) => s.lastSavedRevision);
  const clips = useEditorStore((s) => s.clips);

  // Reflect unsaved status clearly in the window title
  useEffect(() => {
    const dirty = revision !== lastSavedRevision;
    document.title = `${dirty ? '• ' : ''}${projectName || 'Untitled'} — Vektor`;
  }, [projectName, revision, lastSavedRevision]);

  // Lazily hydrate custom .cube 3D LUTs when opening saved projects
  useEffect(() => {
    for (const c of clips) {
      const p = c.color?.customLutPath;
      if (p && !getCachedCubeLut(p)) {
        void readTextFile(p)
          .then((raw) => {
            const parsed = parseCubeLutText(raw, c.color.customLutName ?? 'Custom LUT');
            if (parsed) setCachedCubeLut(p, parsed);
          })
          .catch(() => {});
      }
    }
  }, [clips]);

  // Bootstrap Rust backend connection, telemetry & native file drag-and-drop
  useEffect(() => {
    let unlisteners: (() => void)[] = [];

    const openProjectFromPath = async (projectPath: string, confirmIfDirty = false) => {
      if (confirmIfDirty) {
        const ok = await guardUnsavedChanges('opening another project');
        if (!ok) return;
      }
      try {
        const raw = await loadProjectFile(projectPath);
        const parsed = JSON.parse(raw) as ProjectFile;
        useEditorStore.getState().loadProjectData(parsed, projectPath);
        await registerProjectMedia(useEditorStore.getState().media);
        useEditorStore.getState().setAutosaveRecovery(null);
        void clearAutosave();
        useEditorStore.getState().showToast(`Opened ${parsed.name || 'project'}`);
      } catch (e) {
        useEditorStore.getState().showToast(`Open failed: ${String(e)}`);
      }
    };

    const init = async () => {
      const info = await getBootstrapInfo();
      if (info) {
        useEditorStore.getState().setBootstrap(info);
      }

      void listSystemFonts()
        .then((fonts) => {
          if (fonts.length > 0) {
            useEditorStore.getState().setSystemFonts(fonts.map((f) => f.family));
          }
        })
        .catch(() => {});

      // Auto-open .vektor project passed via OS file click / CLI argument
      if (info?.initialProjectPath) {
        await openProjectFromPath(info.initialProjectPath);
      } else {
        // Check for crash recovery autosave only when launching blank
        void loadAutosave()
          .then((raw) => {
            if (raw && raw.trim().startsWith('{')) {
              const parsed = JSON.parse(raw) as ProjectFile;
              if ((parsed.clips?.length ?? 0) > 0) {
                useEditorStore.getState().setAutosaveRecovery(raw);
              }
            }
          })
          .catch(() => {});
      }

      unlisteners = await subscribeBackendEvents({
        onProxyStatus: (ev) => {
          useEditorStore
            .getState()
            .updateMediaProxy(ev.mediaId, ev.status, ev.progress, ev.proxyPath);
        },
        onMediaAssetsReady: (ev) => {
          useEditorStore
            .getState()
            .updateMediaCacheAssets(ev.mediaId, ev.peaksFile, ev.spriteFile, ev.spriteMeta);
        },
        onTelemetry: (t) => {
          useEditorStore.getState().setTelemetry(t);
        },
        onExportProgress: (ev) => {
          useEditorStore.getState().setExportProgress(ev);
        },
        onOpenProject: (path) => {
          void openProjectFromPath(path, true);
        },
        onPatchTimeline: (patch) => {
          useEditorStore.getState().applyLiveTimelinePatch(patch as Parameters<ReturnType<typeof useEditorStore.getState>['applyLiveTimelinePatch']>[0]);
        },
      });

      // Protect unsaved changes on window close (native Tauri close button / Alt+F4)
      if (isTauriRuntime()) {
        try {
          let closePromptActive = false;
          const win = getCurrentWindow();
          const unClose = await win.onCloseRequested(async (event) => {
            const st = useEditorStore.getState();
            if (!hasUnsavedChanges(st)) return;
            event.preventDefault();
            if (closePromptActive) return;
            closePromptActive = true;
            try {
              const proceed = await guardUnsavedChanges('closing Vektor');
              if (proceed) {
                await win.destroy();
              }
            } finally {
              closePromptActive = false;
            }
          });
          unlisteners.push(unClose);
        } catch {
          // Non-Tauri browser preview
        }
      }

      // Native OS drag-and-drop -> zero-copy disk path ingestion
      if (isTauriRuntime()) {
        try {
          const unDrop = await getCurrentWebview().onDragDropEvent(async (event) => {
            if (event.payload.type === 'drop' && event.payload.paths.length > 0) {
              const st = useEditorStore.getState();
              try {
                const imported = await importMediaFiles(
                  event.payload.paths,
                  st.proxyMode !== 'original'
                );
                if (imported.length > 0) {
                  st.addMediaAssets(imported);
                  st.showToast(`Imported ${imported.length} dropped file(s)`);
                }
              } catch (e) {
                st.showToast(`Drop import failed: ${String(e)}`);
              }
            }
          });
          unlisteners.push(unDrop);
        } catch {
          // Non-Tauri browser preview
        }
      }
    };

    void init();
    return () => {
      for (const fn of unlisteners) fn();
    };
  }, []);

  // Fast, race-free debounced background autosave (5s idle debounce + 15s max wait).
  // Snapshots `revision` before writing and updates ONLY `lastAutosavedRevision` (never clears manual dirty state).
  useEffect(() => {
    let debounceId: number | null = null;
    let inFlight = false;
    let needsRetry = false;

    const flushAutosave = async () => {
      if (inFlight) {
        needsRetry = true;
        return;
      }
      const st = useEditorStore.getState();
      const hasContent = st.clips.length > 0 || st.media.length > 0 || st.captions.length > 0;
      if (!hasContent || st.revision === st.lastAutosavedRevision) return;

      const targetRev = st.revision;
      inFlight = true;
      needsRetry = false;
      try {
        const json = JSON.stringify(st.serializeProject());
        await saveAutosave(json);
        useEditorStore.getState().markAutosaved(targetRev);
      } catch {
        // Non-fatal: retry on next edit or fallback interval
      } finally {
        inFlight = false;
        const latest = useEditorStore.getState();
        if (needsRetry || latest.revision !== latest.lastAutosavedRevision) {
          scheduleDebounce();
        }
      }
    };

    const scheduleDebounce = () => {
      if (debounceId !== null) window.clearTimeout(debounceId);
      debounceId = window.setTimeout(() => {
        debounceId = null;
        void flushAutosave();
      }, 5_000);
    };

    const unsub = useEditorStore.subscribe((state, prev) => {
      if (state.revision !== prev.revision && state.revision !== state.lastAutosavedRevision) {
        scheduleDebounce();
      }
    });

    const intervalId = window.setInterval(() => {
      void flushAutosave();
    }, 15_000);

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedChanges(useEditorStore.getState())) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      unsub();
      if (debounceId !== null) window.clearTimeout(debounceId);
      window.clearInterval(intervalId);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  // Global NLE Keyboard Shortcuts (capture phase so sliders/buttons/WebView2 never swallow Ctrl+Z/Y/Space)
  useEffect(() => {
    const isTextEntry = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
      if (el.tagName === 'INPUT') {
        const type = (el as HTMLInputElement).type?.toLowerCase() ?? 'text';
        return ['text', 'search', 'number', 'email', 'password', 'url', 'tel'].includes(type);
      }
      return false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typingText = isTextEntry(target);
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const code = e.code;
      const st = useEditorStore.getState();

      if (e.key === 'Escape') {
        if (st.unsavedPrompt) {
          e.preventDefault();
          st.resolveUnsavedPrompt('cancel');
          return;
        }
        if (st.showShortcutsModal) {
          e.preventDefault();
          st.setShowShortcutsModal(false);
          return;
        }
        if (st.showExportModal && st.exportProgress?.status !== 'running') {
          e.preventDefault();
          st.setShowExportModal(false);
          return;
        }
        if (!typingText) {
          st.selectClip(null);
        }
        return;
      }

      // Allow native text undo/copy/paste only when actively typing inside a text field
      if (typingText) {
        if (mod && (code === 'KeyS' || key === 's')) {
          e.preventDefault();
          void saveCurrentProject();
        }
        return;
      }

      // Blur non-text controls (range sliders, buttons, selects) so Space/Arrows/Ctrl+Z never trigger native control behavior
      if (
        target &&
        (target.tagName === 'BUTTON' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'INPUT')
      ) {
        target.blur();
      }

      // Modifier shortcuts (checked via both e.code & e.key for layout/CapsLock resilience)
      if (mod && !e.altKey) {
        if ((code === 'KeyZ' || key === 'z') && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          st.undo();
          return;
        }
        if (
          code === 'KeyY' ||
          key === 'y' ||
          ((code === 'KeyZ' || key === 'z') && e.shiftKey)
        ) {
          e.preventDefault();
          e.stopPropagation();
          st.redo();
          return;
        }
        if (code === 'KeyB' || key === 'b') {
          e.preventDefault();
          e.stopPropagation();
          st.splitAtPlayhead();
          return;
        }
        if (code === 'KeyC' || key === 'c') {
          e.preventDefault();
          e.stopPropagation();
          st.copySelectedClip();
          return;
        }
        if (code === 'KeyV' || key === 'v') {
          e.preventDefault();
          e.stopPropagation();
          st.pasteClipAtPlayhead();
          return;
        }
        if (code === 'KeyD' || key === 'd') {
          e.preventDefault();
          e.stopPropagation();
          st.duplicateSelectedClip();
          return;
        }
        if (code === 'KeyS' || key === 's') {
          e.preventDefault();
          e.stopPropagation();
          void saveCurrentProject();
          return;
        }
        return;
      }

      if (e.altKey && (code === 'KeyX' || key === 'x')) {
        e.preventDefault();
        st.setInOut(null, null);
        st.showToast('Cleared In/Out range');
        return;
      }

      if (code === 'Space') {
        e.preventDefault();
        st.setPlaying(!st.isPlaying, st.isPlaying ? 0 : 1);
      } else if (code === 'KeyJ' || key === 'j') {
        e.preventDefault();
        st.shuttleStep(-1);
      } else if (code === 'KeyK' || key === 'k') {
        e.preventDefault();
        st.shuttleStep(0);
      } else if (code === 'KeyL' || key === 'l') {
        e.preventDefault();
        st.shuttleStep(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        st.setPlaying(false, 0);
        const mult = e.shiftKey ? 10 : 1;
        st.setCurrentTime(Math.max(0, st.currentTimeSec - mult / Math.max(1, st.projectFps)));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        st.setPlaying(false, 0);
        const mult = e.shiftKey ? 10 : 1;
        st.setCurrentTime(st.currentTimeSec + mult / Math.max(1, st.projectFps));
      } else if (e.key === 'Home') {
        e.preventDefault();
        st.setPlaying(false, 0);
        st.setCurrentTime(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        st.setPlaying(false, 0);
        st.setCurrentTime(getTimelineDuration(st.clips, st.captions));
      } else if (code === 'KeyS' || key === 's') {
        e.preventDefault();
        st.splitAtPlayhead();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        st.deleteSelectedClip(e.shiftKey ? true : undefined);
      } else if (code === 'KeyM' || key === 'm') {
        e.preventDefault();
        st.toggleMagnetic();
      } else if (code === 'KeyN' || key === 'n') {
        e.preventDefault();
        st.toggleSnap();
      } else if (code === 'KeyI' || key === 'i') {
        e.preventDefault();
        st.setInOut(st.currentTimeSec, st.outPointSec);
      } else if (code === 'KeyO' || key === 'o') {
        e.preventDefault();
        st.setInOut(st.inPointSec, st.currentTimeSec);
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        st.setZoom(st.pixelsPerSecond * 1.25);
      } else if (e.key === '-') {
        e.preventDefault();
        st.setZoom(st.pixelsPerSecond * 0.8);
      } else if (e.key === '?') {
        e.preventDefault();
        st.setShowShortcutsModal(!st.showShortcutsModal);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  return (
    <div
      className="studio-shell"
      onContextMenu={(e) => {
        const el = e.target as HTMLElement | null;
        if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'text'))) {
          return;
        }
        e.preventDefault();
      }}
    >
      <TopBar />
      <main className="studio-middle">
        <MediaBin />
        <Viewport />
        <Inspector />
      </main>
      <CurveEditor />
      <TimelineCanvas />
      <ExportModal />
      <PublishModal />
      <ShortcutsModal />
      {unsavedPrompt && (
        <div
          className="modal-backdrop"
          onClick={() => resolveUnsavedPrompt('cancel')}
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-modal-title"
        >
          <div
            className="modal-card"
            style={{ width: 420, maxWidth: '92vw' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div id="unsaved-modal-title" className="modal-title">
                Unsaved changes
              </div>
            </div>
            <div className="modal-body" style={{ padding: '16px 20px', fontSize: 13, color: 'var(--text-secondary)' }}>
              Save changes to <strong style={{ color: 'var(--text-primary)' }}>{projectName}</strong> before{' '}
              {unsavedPrompt.actionLabel}?
            </div>
            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                className="btn-secondary"
                style={{ minWidth: 82 }}
                onClick={() => resolveUnsavedPrompt('cancel')}
              >
                Cancel
              </button>
              <button
                className="btn-secondary"
                style={{ minWidth: 88, color: '#FCA5A5', borderColor: 'rgba(239, 68, 68, 0.35)' }}
                onClick={() => resolveUnsavedPrompt('discard')}
              >
                Discard
              </button>
              <button
                className="btn-primary"
                style={{ minWidth: 88 }}
                onClick={() => resolveUnsavedPrompt('save')}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
      {autosaveRecoveryJson && (
        <div className="autosave-pill">
          <span>Restore unsaved session?</span>
          <button
            className="btn-primary"
            style={{ height: 24, padding: '0 10px', fontSize: 11 }}
            onClick={async () => {
              try {
                const parsed = JSON.parse(autosaveRecoveryJson) as ProjectFile;
                useEditorStore.getState().loadProjectData(parsed, null);
                await registerProjectMedia(useEditorStore.getState().media);
                useEditorStore.getState().setAutosaveRecovery(null);
                useEditorStore.getState().showToast('Restored autosaved session');
              } catch {
                useEditorStore.getState().setAutosaveRecovery(null);
              }
            }}
          >
            Restore
          </button>
          <button
            className="btn-secondary"
            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
            onClick={() => {
              useEditorStore.getState().setAutosaveRecovery(null);
              void clearAutosave();
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {toastMessage && <div className="toast">{toastMessage}</div>}
    </div>
  );
};
