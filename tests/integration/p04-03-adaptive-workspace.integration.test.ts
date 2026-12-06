import { beforeEach, describe, expect, it } from 'vitest';
import { mapWorkspaceShortcut, useWorkspaceEditorStore } from '../../apps/web/dist/index.js';

describe('P04-03 (SEC-16, PERF-09): Adaptive accessible workspace shell, view persistence & rapid workspace switch', () => {
  beforeEach(() => {
    useWorkspaceEditorStore.getState().resetForWorkspaceSwitch();
  });

  it('switches Office/Split/Engineering Focus without losing selected task/file context and pauses office rendering in Engineering Focus (PERF-09)', () => {
    const store = useWorkspaceEditorStore.getState();
    store.setWorkspaceContext('ws-alpha', [
      { id: 'task-1', title: 'Implement Auth', state: 'implementing', revision: 2 },
      { id: 'task-2', title: 'Add Tests', state: 'queued', revision: 0 },
    ]);
    store.openDocument({
      relativePath: 'src/auth.ts',
      content: 'export const v = 1;\n',
      digest: 'a'.repeat(64),
      language: 'typescript',
    });
    store.updateDraft('export const v = 2;\n');

    expect(useWorkspaceEditorStore.getState().shellLayout).toBe('engineering');
    expect(useWorkspaceEditorStore.getState().officeRenderPaused).toBe(true);
    expect(useWorkspaceEditorStore.getState().noForcedAvatarMotion).toBe(true);

    // Switch Engineering -> Split -> Office -> Engineering
    useWorkspaceEditorStore.getState().setShellLayout('split');
    expect(useWorkspaceEditorStore.getState().officeRenderPaused).toBe(false);
    expect(useWorkspaceEditorStore.getState().selectedTaskId).toBe('task-1');
    expect(useWorkspaceEditorStore.getState().draftContent).toBe('export const v = 2;\n');

    useWorkspaceEditorStore.getState().setShellLayout('office');
    expect(useWorkspaceEditorStore.getState().officeRenderPaused).toBe(false);
    expect(useWorkspaceEditorStore.getState().openFile?.relativePath).toBe('src/auth.ts');
    expect(useWorkspaceEditorStore.getState().isDirty).toBe(true);

    useWorkspaceEditorStore.getState().setShellLayout('engineering');
    expect(useWorkspaceEditorStore.getState().officeRenderPaused).toBe(true);
    expect(useWorkspaceEditorStore.getState().draftContent).toBe('export const v = 2;\n');
  });

  it('enforces SEC-16 rapid workspace switch: flushes cache, unsubscribes channels, drops in-flight stale realtime events, and rejects stale approval modal', () => {
    const unsubscribedChannels: string[] = [];

    // Enter Workspace Alpha with open file, realtime channel, and pending approval modal
    useWorkspaceEditorStore
      .getState()
      .setWorkspaceContext('ws-alpha', [
        { id: 'task-a', title: 'Secret Alpha Task', state: 'in_review', revision: 3 },
      ]);
    const alphaEpoch = useWorkspaceEditorStore.getState().workspaceEpoch;
    useWorkspaceEditorStore.getState().registerChannel('realtime:ws-alpha:tasks');
    useWorkspaceEditorStore.getState().registerChannel('realtime:ws-alpha:approvals');
    useWorkspaceEditorStore.getState().openDocument({
      relativePath: 'secrets-policy.ts',
      content: 'private alpha code',
      digest: 'b'.repeat(64),
      language: 'typescript',
    });
    useWorkspaceEditorStore.getState().openApprovalModal({
      approvalId: 'appr-alpha-1',
      workspaceId: 'ws-alpha',
      actionDigest: 'c'.repeat(64),
      revision: 3,
    });

    expect(
      useWorkspaceEditorStore.getState().validateActiveApprovalModal('appr-alpha-1', alphaEpoch),
    ).toEqual({ valid: true });

    // Rapid workspace switch to Workspace Beta
    useWorkspaceEditorStore
      .getState()
      .setWorkspaceContext(
        'ws-beta',
        [{ id: 'task-b', title: 'Beta Task', state: 'queued', revision: 0 }],
        (channels) => {
          unsubscribedChannels.push(...channels);
        },
      );

    // 1. Old channels unsubscribed immediately
    expect(unsubscribedChannels).toEqual([
      'realtime:ws-alpha:tasks',
      'realtime:ws-alpha:approvals',
    ]);

    // 2. Old private cache, open file, and approval modal flushed
    const betaState = useWorkspaceEditorStore.getState();
    expect(betaState.activeWorkspaceId).toBe('ws-beta');
    expect(betaState.workspaceEpoch).toBeGreaterThan(alphaEpoch);
    expect(betaState.openFile).toBeNull();
    expect(betaState.draftContent).toBe('');
    expect(betaState.pendingApprovalModal).toBeNull();
    expect(betaState.activeChannels).toHaveLength(0);

    // 3. In-flight realtime event from ws-alpha (stale workspace/epoch) is dropped
    const acceptedStale = useWorkspaceEditorStore.getState().ingestRealtimeEvent({
      id: 'evt-stale-1',
      workspaceId: 'ws-alpha',
      workspaceEpoch: alphaEpoch,
      message: 'Late alpha event must not leak into Beta',
      severity: 'warning',
    });
    expect(acceptedStale).toBe(false);
    expect(useWorkspaceEditorStore.getState().notifications).toHaveLength(0);

    // 4. Current ws-beta realtime event is accepted into accessible notifications
    const acceptedCurrent = useWorkspaceEditorStore.getState().ingestRealtimeEvent({
      id: 'evt-beta-1',
      workspaceId: 'ws-beta',
      workspaceEpoch: betaState.workspaceEpoch,
      message: 'Beta task queued',
      severity: 'info',
    });
    expect(acceptedCurrent).toBe(true);
    expect(useWorkspaceEditorStore.getState().notifications).toHaveLength(1);

    // 5. Stale approval modal submission from ws-alpha is rejected
    expect(
      useWorkspaceEditorStore.getState().validateActiveApprovalModal('appr-alpha-1', alphaEpoch),
    ).toEqual({ valid: false, reason: 'STALE_WORKSPACE_MODAL' });
  });

  it('maps direct keyboard shortcuts for accessible view switching', () => {
    expect(mapWorkspaceShortcut({ altKey: true, key: '1' })).toBe('office');
    expect(mapWorkspaceShortcut({ altKey: true, key: '2' })).toBe('split');
    expect(mapWorkspaceShortcut({ altKey: true, key: '3' })).toBe('engineering');
    expect(mapWorkspaceShortcut({ altKey: false, key: '1' })).toBeNull();
    expect(mapWorkspaceShortcut({ altKey: true, key: '9' })).toBeNull();
  });
});
