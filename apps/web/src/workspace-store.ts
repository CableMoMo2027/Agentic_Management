import { create } from 'zustand';
import type { LocalFileDocument, LocalTreeEntry, LocalWorktreeDiff } from './editor-client.js';

export interface WorkspaceTaskOption {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly revision: number;
}

export interface WorkspaceEditorState {
  readonly activeWorkspaceId: string | null;
  readonly selectedTaskId: string | null;
  readonly tasks: readonly WorkspaceTaskOption[];
  readonly tree: readonly LocalTreeEntry[];
  readonly openFile: LocalFileDocument | null;
  readonly draftContent: string;
  readonly isDirty: boolean;
  readonly conflictMessage: string | null;
  readonly diff: LocalWorktreeDiff | null;
  readonly viewMode: 'code' | 'diff' | 'terminal';
  readonly errorMessage: string | null;
  readonly setWorkspaceContext: (
    workspaceId: string,
    tasks: readonly WorkspaceTaskOption[],
  ) => void;
  readonly selectTask: (taskId: string) => void;
  readonly setTree: (tree: readonly LocalTreeEntry[]) => void;
  readonly openDocument: (doc: LocalFileDocument) => void;
  readonly updateDraft: (nextContent: string) => void;
  readonly markSaved: (newDigest: string, diff: LocalWorktreeDiff) => void;
  readonly setConflict: (message: string) => void;
  readonly setDiff: (diff: LocalWorktreeDiff | null) => void;
  readonly setViewMode: (mode: 'code' | 'diff' | 'terminal') => void;
  readonly setError: (message: string | null) => void;
  /**
   * Flushes all workspace-scoped private buffers, file trees, and diffs on workspace switch or sign-out.
   */
  readonly resetForWorkspaceSwitch: () => void;
}

const INITIAL_STATE = {
  activeWorkspaceId: null as string | null,
  selectedTaskId: null as string | null,
  tasks: [] as readonly WorkspaceTaskOption[],
  tree: [] as readonly LocalTreeEntry[],
  openFile: null as LocalFileDocument | null,
  draftContent: '',
  isDirty: false,
  conflictMessage: null as string | null,
  diff: null as LocalWorktreeDiff | null,
  viewMode: 'code' as 'code' | 'diff' | 'terminal',
  errorMessage: null as string | null,
};

export const useWorkspaceEditorStore = create<WorkspaceEditorState>((set) => ({
  ...INITIAL_STATE,

  setWorkspaceContext: (workspaceId, tasks) =>
    set((prev) => {
      if (prev.activeWorkspaceId && prev.activeWorkspaceId !== workspaceId) {
        return {
          ...INITIAL_STATE,
          activeWorkspaceId: workspaceId,
          tasks,
          selectedTaskId: tasks[0]?.id ?? null,
        };
      }
      return {
        activeWorkspaceId: workspaceId,
        tasks,
        selectedTaskId: prev.selectedTaskId ?? tasks[0]?.id ?? null,
      };
    }),

  selectTask: (taskId) =>
    set({
      selectedTaskId: taskId,
      tree: [],
      openFile: null,
      draftContent: '',
      isDirty: false,
      conflictMessage: null,
      diff: null,
      errorMessage: null,
    }),

  setTree: (tree) => set({ tree, errorMessage: null }),

  openDocument: (doc) =>
    set({
      openFile: doc,
      draftContent: doc.content,
      isDirty: false,
      conflictMessage: null,
      errorMessage: null,
    }),

  updateDraft: (nextContent) =>
    set((prev) => ({
      draftContent: nextContent,
      isDirty: prev.openFile ? nextContent !== prev.openFile.content : false,
    })),

  markSaved: (newDigest, diff) =>
    set((prev) => ({
      openFile: prev.openFile
        ? { ...prev.openFile, content: prev.draftContent, digest: newDigest }
        : null,
      isDirty: false,
      conflictMessage: null,
      diff,
      errorMessage: null,
    })),

  setConflict: (message) => set({ conflictMessage: message }),

  setDiff: (diff) => set({ diff }),

  setViewMode: (viewMode) => set({ viewMode }),

  setError: (errorMessage) => set({ errorMessage }),

  resetForWorkspaceSwitch: () => set({ ...INITIAL_STATE }),
}));
