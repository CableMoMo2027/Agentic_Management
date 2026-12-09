import { create } from 'zustand';
import type { LocalFileDocument, LocalTreeEntry, LocalWorktreeDiff } from './editor-client.js';

export type WorkspaceShellLayout = 'office' | 'split' | 'engineering';

export interface WorkspaceTaskOption {
  readonly id: string;
  readonly projectId?: string;
  readonly title: string;
  readonly state: string;
  readonly revision: number;
  readonly worktreePending?: boolean;
  readonly interactiveGrant?: 'read_only' | 'write';
}

export interface AccessibleNotification {
  readonly id: string;
  readonly workspaceId: string;
  readonly message: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly createdAt: string;
}

export interface PendingApprovalModalState {
  readonly approvalId: string;
  readonly workspaceId: string;
  readonly workspaceEpoch: number;
  readonly actionDigest: string;
  readonly revision: number;
}

export interface InFlightRealtimeEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceEpoch: number;
  readonly message: string;
  readonly severity: 'info' | 'warning' | 'error';
}

export interface WorkspaceEditorState {
  readonly activeWorkspaceId: string | null;
  readonly workspaceEpoch: number;
  readonly shellLayout: WorkspaceShellLayout;
  readonly officeRenderPaused: boolean;
  readonly noForcedAvatarMotion: true;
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
  readonly activeChannels: readonly string[];
  readonly notifications: readonly AccessibleNotification[];
  readonly pendingApprovalModal: PendingApprovalModalState | null;
  readonly setWorkspaceContext: (
    workspaceId: string,
    tasks: readonly WorkspaceTaskOption[],
    onUnsubscribeChannels?: (channels: readonly string[]) => void,
  ) => void;
  readonly setShellLayout: (layout: WorkspaceShellLayout) => void;
  readonly selectTask: (taskId: string) => void;
  readonly setTree: (tree: readonly LocalTreeEntry[]) => void;
  readonly openDocument: (doc: LocalFileDocument) => void;
  readonly updateDraft: (nextContent: string) => void;
  readonly markSaved: (newDigest: string, diff: LocalWorktreeDiff, savedContent?: string) => void;
  readonly setConflict: (message: string) => void;
  readonly setDiff: (diff: LocalWorktreeDiff | null) => void;
  readonly setViewMode: (mode: 'code' | 'diff' | 'terminal') => void;
  readonly setError: (message: string | null) => void;
  readonly registerChannel: (channelId: string) => void;
  readonly ingestRealtimeEvent: (event: InFlightRealtimeEvent) => boolean;
  readonly openApprovalModal: (modal: Omit<PendingApprovalModalState, 'workspaceEpoch'>) => void;
  readonly closeApprovalModal: () => void;
  readonly validateActiveApprovalModal: (
    approvalId: string,
    expectedWorkspaceEpoch: number,
  ) =>
    | { readonly valid: true }
    | { readonly valid: false; readonly reason: 'STALE_WORKSPACE_MODAL' };
  /**
   * Flushes all workspace-scoped private buffers, file trees, diffs, channels, and approval modals
   * on workspace switch or sign-out (`SEC-16`).
   */
  readonly resetForWorkspaceSwitch: (
    onUnsubscribeChannels?: (channels: readonly string[]) => void,
  ) => void;
}

const INITIAL_TASK_STATE = {
  tree: [] as readonly LocalTreeEntry[],
  openFile: null as LocalFileDocument | null,
  draftContent: '',
  isDirty: false,
  conflictMessage: null as string | null,
  diff: null as LocalWorktreeDiff | null,
  errorMessage: null as string | null,
  pendingApprovalModal: null as PendingApprovalModalState | null,
};

const INITIAL_PRIVATE_STATE = {
  ...INITIAL_TASK_STATE,
  selectedTaskId: null as string | null,
  tasks: [] as readonly WorkspaceTaskOption[],
  viewMode: 'code' as 'code' | 'diff' | 'terminal',
  activeChannels: [] as readonly string[],
  notifications: [] as readonly AccessibleNotification[],
};

export function mapWorkspaceShortcut(input: {
  readonly altKey: boolean;
  readonly key: string;
}): WorkspaceShellLayout | null {
  if (!input.altKey) return null;
  if (input.key === '1') return 'office';
  if (input.key === '2') return 'split';
  if (input.key === '3') return 'engineering';
  return null;
}

export const useWorkspaceEditorStore = create<WorkspaceEditorState>((set, get) => ({
  activeWorkspaceId: null,
  workspaceEpoch: 0,
  shellLayout: 'engineering',
  officeRenderPaused: true,
  noForcedAvatarMotion: true,
  ...INITIAL_PRIVATE_STATE,

  setWorkspaceContext: (workspaceId, tasks, onUnsubscribeChannels) =>
    set((prev) => {
      if (prev.activeWorkspaceId && prev.activeWorkspaceId !== workspaceId) {
        if (prev.activeChannels.length > 0 && onUnsubscribeChannels) {
          onUnsubscribeChannels(prev.activeChannels);
        }
        return {
          ...INITIAL_PRIVATE_STATE,
          activeWorkspaceId: workspaceId,
          workspaceEpoch: prev.workspaceEpoch + 1,
          tasks,
          selectedTaskId: tasks[0]?.id ?? null,
        };
      }
      const nextEpoch =
        prev.activeWorkspaceId === null ? prev.workspaceEpoch + 1 : prev.workspaceEpoch;
      const selectedTask = tasks.find((task) => task.id === prev.selectedTaskId);
      return {
        ...(!selectedTask ? INITIAL_TASK_STATE : {}),
        activeWorkspaceId: workspaceId,
        workspaceEpoch: nextEpoch,
        tasks,
        selectedTaskId: selectedTask?.id ?? tasks[0]?.id ?? null,
      };
    }),

  setShellLayout: (shellLayout) =>
    set({
      shellLayout,
      officeRenderPaused: shellLayout === 'engineering',
    }),

  selectTask: (taskId) =>
    set({
      ...INITIAL_TASK_STATE,
      selectedTaskId: taskId,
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

  markSaved: (newDigest, diff, savedContent) =>
    set((prev) => ({
      openFile: prev.openFile
        ? { ...prev.openFile, content: savedContent ?? prev.draftContent, digest: newDigest }
        : null,
      isDirty: savedContent !== undefined && prev.draftContent !== savedContent,
      conflictMessage: null,
      diff,
      errorMessage: null,
    })),

  setConflict: (message) => set({ conflictMessage: message }),

  setDiff: (diff) => set({ diff }),

  setViewMode: (viewMode) => set({ viewMode }),

  setError: (errorMessage) => set({ errorMessage }),

  registerChannel: (channelId) =>
    set((prev) => ({
      activeChannels: prev.activeChannels.includes(channelId)
        ? prev.activeChannels
        : [...prev.activeChannels, channelId],
    })),

  ingestRealtimeEvent: (event) => {
    const state = get();
    // SEC-16: Drop stale in-flight realtime events from prior workspaces or epochs
    if (
      state.activeWorkspaceId !== event.workspaceId ||
      state.workspaceEpoch !== event.workspaceEpoch
    ) {
      return false;
    }
    set((prev) => ({
      notifications: [
        ...prev.notifications.slice(-19),
        {
          id: event.id,
          workspaceId: event.workspaceId,
          message: event.message,
          severity: event.severity,
          createdAt: new Date().toISOString(),
        },
      ],
    }));
    return true;
  },

  openApprovalModal: (modal) =>
    set((prev) => {
      if (prev.activeWorkspaceId !== modal.workspaceId) {
        return prev;
      }
      return {
        pendingApprovalModal: {
          ...modal,
          workspaceEpoch: prev.workspaceEpoch,
        },
      };
    }),

  closeApprovalModal: () => set({ pendingApprovalModal: null }),

  validateActiveApprovalModal: (approvalId, expectedWorkspaceEpoch) => {
    const state = get();
    const modal = state.pendingApprovalModal;
    if (
      !modal ||
      modal.approvalId !== approvalId ||
      modal.workspaceId !== state.activeWorkspaceId ||
      modal.workspaceEpoch !== state.workspaceEpoch ||
      expectedWorkspaceEpoch !== state.workspaceEpoch
    ) {
      return { valid: false, reason: 'STALE_WORKSPACE_MODAL' };
    }
    return { valid: true };
  },

  resetForWorkspaceSwitch: (onUnsubscribeChannels) =>
    set((prev) => {
      if (prev.activeChannels.length > 0 && onUnsubscribeChannels) {
        onUnsubscribeChannels(prev.activeChannels);
      }
      return {
        activeWorkspaceId: null,
        workspaceEpoch: prev.workspaceEpoch + 1,
        ...INITIAL_PRIVATE_STATE,
      };
    }),
}));
