import { useEditorStore } from '../state/editorStore';
import {
  clearAutosave,
  pickProjectSavePath,
  saveProjectFile,
} from './tauriBridge';

export function hasUnsavedChanges(state: {
  revision: number;
  lastSavedRevision: number;
}): boolean {
  return state.revision !== state.lastSavedRevision;
}

/**
 * Race-free manual save: snapshots `revision` BEFORE serializing and writing to disk,
 * so any edit made while the write is in flight keeps the project marked dirty.
 */
export async function saveCurrentProject(): Promise<boolean> {
  const st = useEditorStore.getState();
  const targetRev = st.revision;
  const targetPath = st.projectPath ?? (await pickProjectSavePath(st.projectName));
  if (!targetPath) return false;

  try {
    const json = JSON.stringify(st.serializeProject(), null, 2);
    await saveProjectFile(targetPath, json);
    useEditorStore.setState({ projectPath: targetPath });
    useEditorStore.getState().markSaved(targetRev);
    if (useEditorStore.getState().revision === targetRev) {
      void clearAutosave();
    }
    useEditorStore.getState().showToast('Project saved');
    return true;
  } catch (e) {
    useEditorStore.getState().showToast(`Save failed: ${String(e)}`);
    return false;
  }
}

/**
 * Prompts the user before discarding unsaved changes (closing window, New, Open, external .vektor load).
 * Returns `true` if safe to proceed (already clean, saved, or explicitly discarded), `false` if cancelled.
 */
export async function guardUnsavedChanges(actionLabel: string): Promise<boolean> {
  const st = useEditorStore.getState();
  if (!hasUnsavedChanges(st)) return true;

  const choice = await st.requestUnsavedConfirm(actionLabel);
  if (choice === 'cancel') return false;
  if (choice === 'discard') return true;
  return await saveCurrentProject();
}

export function normalizeClientPathKey(filePath: string): string {
  return filePath
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .toLowerCase();
}
