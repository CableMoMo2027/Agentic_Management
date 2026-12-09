'use client';

import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  createLocalEditorClient,
  LocalEditorProblemError,
  type LocalTreeEntry,
} from '../editor-client.js';
import { useWorkspaceEditorStore, type WorkspaceTaskOption } from '../workspace-store.js';
import { TerminalAndApprovalsPanel } from './TerminalAndApprovalsPanel.js';
import { WorktreeExplorer } from './WorktreeExplorer.js';

const LazyMonacoEditor = lazy(async () => {
  const mod = await import('@monaco-editor/react');
  return { default: mod.Editor };
});

export interface EngineeringEditorProps {
  readonly runnerBaseUrl: string;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly onSessionRejected?: () => void;
  readonly isCurrentSession?: () => boolean;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly interactiveGrant?: 'read_only' | 'write';
  readonly tasks: readonly WorkspaceTaskOption[];
}

export function EngineeringEditor({
  runnerBaseUrl,
  accessToken,
  deviceGrant,
  onSessionRejected,
  isCurrentSession,
  workspaceId,
  projectId,
  interactiveGrant,
  tasks,
}: EngineeringEditorProps) {
  const store = useWorkspaceEditorStore();
  const [saving, setSaving] = useState(false);
  const [terminal, setTerminal] = useState<'unopened' | 'open' | 'collapsed'>('unopened');
  const terminalId = useId();
  const fileRequest = useRef<AbortController | null>(null);
  const selectedTask = tasks.find((t) => t.id === store.selectedTaskId) ?? null;
  const worktreeTaskId = selectedTask?.worktreePending ? null : (selectedTask?.id ?? null);

  const client = useMemo(
    () =>
      createLocalEditorClient({
        runnerBaseUrl,
        getAccessToken: () => accessToken,
        getDeviceGrant: () => deviceGrant,
        ...(onSessionRejected ? { onSessionRejected } : {}),
        ...(isCurrentSession ? { isCurrentSession } : {}),
      }),
    [runnerBaseUrl, accessToken, deviceGrant, onSessionRejected, isCurrentSession],
  );

  useEffect(() => {
    store.setWorkspaceContext(workspaceId, tasks);
  }, [workspaceId, tasks, store.setWorkspaceContext]);

  const loadTaskFilesAndDiff = useCallback(
    async (taskId: string, signal: AbortSignal) => {
      const stillSelected = () => {
        const current = useWorkspaceEditorStore.getState();
        return (
          !signal.aborted &&
          (isCurrentSession?.() ?? true) &&
          current.activeWorkspaceId === workspaceId &&
          current.selectedTaskId === taskId
        );
      };
      try {
        const [tree, diff] = await Promise.all([
          client.listTree(taskId, signal),
          client.getDiff(taskId, signal),
        ]);
        if (!stillSelected()) return;
        store.setTree(tree);
        store.setDiff(diff);
      } catch (err) {
        if (!stillSelected()) return;
        const msg =
          err instanceof LocalEditorProblemError
            ? `${err.problem.code}: ${err.problem.title}`
            : 'Unable to connect to local runner';
        store.setError(msg);
      }
    },
    [client, workspaceId, isCurrentSession, store.setTree, store.setDiff, store.setError],
  );

  useEffect(() => {
    const scope = new AbortController();
    if (worktreeTaskId) {
      void loadTaskFilesAndDiff(worktreeTaskId, scope.signal);
    }
    return () => {
      scope.abort();
      fileRequest.current?.abort();
    };
  }, [worktreeTaskId, loadTaskFilesAndDiff]);

  const loadDocument = async (relativePath: string) => {
    const { openFile, draftContent } = store;
    const taskId = worktreeTaskId;
    if (!taskId) return;
    fileRequest.current?.abort();
    const request = new AbortController();
    fileRequest.current = request;
    const workspaceEpoch = store.workspaceEpoch;
    const stillSelected = () => {
      const current = useWorkspaceEditorStore.getState();
      return (
        !request.signal.aborted &&
        (isCurrentSession?.() ?? true) &&
        current.workspaceEpoch === workspaceEpoch &&
        current.selectedTaskId === taskId
      );
    };
    try {
      const doc = await client.readFile(taskId, relativePath, request.signal);
      if (!stillSelected()) return;
      const current = useWorkspaceEditorStore.getState();
      if (current.openFile !== openFile || current.draftContent !== draftContent) {
        store.setError('The current file changed while loading. Your edits were kept.');
        return;
      }
      store.openDocument(doc);
      store.setViewMode('code');
    } catch (err) {
      if (!stillSelected()) return;
      store.setError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Failed to open file',
      );
    }
  };

  const handleOpenFile = (entry: LocalTreeEntry) => {
    if (entry.relativePath === store.openFile?.relativePath) {
      fileRequest.current?.abort();
      store.setViewMode('code');
      return;
    }
    if (store.isDirty && !window.confirm('Discard unsaved changes and open another file?')) return;
    void loadDocument(entry.relativePath);
  };

  const handleSave = async () => {
    const { openFile, draftContent, workspaceEpoch } = store;
    const taskId = worktreeTaskId;
    if (!taskId || !openFile) return;
    const stillSelected = () => {
      const current = useWorkspaceEditorStore.getState();
      return (
        (isCurrentSession?.() ?? true) &&
        current.workspaceEpoch === workspaceEpoch &&
        current.selectedTaskId === taskId &&
        current.openFile === openFile
      );
    };
    setSaving(true);
    try {
      const saved = await client.saveFile(taskId, {
        relativePath: openFile.relativePath,
        content: draftContent,
        expectedDigest: openFile.digest,
      });
      const updatedDiff = await client.getDiff(taskId);
      if (stillSelected()) store.markSaved(saved.digest, updatedDiff, draftContent);
    } catch (err) {
      if (!stillSelected()) return;
      if (err instanceof LocalEditorProblemError && err.problem.code === 'FILE_REVISION_CONFLICT') {
        store.setConflict(
          'File changed on disk since you opened it. Your local edits are preserved. Reload the latest revision before overwriting.',
        );
      } else {
        store.setError(
          err instanceof LocalEditorProblemError
            ? `${err.problem.code}: ${err.problem.title}`
            : 'Failed to save file',
        );
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ew-shell" data-testid="engineering-workspace">
      <header className="ew-topbar">
        <div className="ew-brand">
          <span className="ew-dot" aria-hidden="true" />
          <strong>Agentic Engineering Workspace</strong>
          <span className="ew-badge">Local Runner Scoped</span>
        </div>
        <div className="ew-actions">
          <button
            type="button"
            className={store.viewMode === 'code' ? 'ew-tab ew-tab-active' : 'ew-tab'}
            onClick={() => store.setViewMode('code')}
          >
            Editor
          </button>
          <button
            type="button"
            className={store.viewMode === 'diff' ? 'ew-tab ew-tab-active' : 'ew-tab'}
            onClick={() => store.setViewMode('diff')}
          >
            Diff ({store.diff?.changedFiles.length ?? 0})
          </button>
          <button
            type="button"
            className={terminal === 'open' ? 'ew-tab ew-tab-active' : 'ew-tab'}
            aria-expanded={terminal === 'open'}
            aria-controls={terminalId}
            disabled={!worktreeTaskId}
            onClick={() => setTerminal((current) => (current === 'open' ? 'collapsed' : 'open'))}
          >
            Terminal &amp; Approvals
          </button>
          <button
            type="button"
            className="ew-primary-btn"
            disabled={!worktreeTaskId || !store.openFile || !store.isDirty || saving}
            onClick={() => void handleSave()}
          >
            {saving ? 'Saving…' : 'Save Revision'}
          </button>
        </div>
      </header>

      {store.conflictMessage ? (
        <div role="alert" className="ew-banner ew-banner-conflict">
          <span>{store.conflictMessage}</span>
          <button
            type="button"
            className="ew-tab"
            onClick={() => store.openFile && void loadDocument(store.openFile.relativePath)}
          >
            Reload Latest
          </button>
        </div>
      ) : null}

      {store.errorMessage ? (
        <div role="alert" className="ew-banner ew-banner-error">
          {store.errorMessage}
        </div>
      ) : null}

      <div className="ew-body">
        <aside className="ew-sidebar" aria-label="Task and File Explorer">
          <section className="ew-panel">
            <h2 className="ew-heading">Tasks</h2>
            <ul className="ew-list">
              {store.tasks.map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    className={
                      task.id === store.selectedTaskId ? 'ew-item ew-item-active' : 'ew-item'
                    }
                    onClick={() => store.selectTask(task.id)}
                  >
                    <span className="ew-item-title">{task.title}</span>
                    <span className="ew-item-meta">
                      {task.state} · r{task.revision}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <WorktreeExplorer
            key={store.selectedTaskId}
            entries={worktreeTaskId ? store.tree : []}
            activePath={store.openFile?.relativePath}
            onOpenFile={handleOpenFile}
          />
        </aside>

        <main className="ew-main">
          <div className="ew-editor-content">
            {!worktreeTaskId ? (
              <div className="ew-empty">
                {selectedTask?.worktreePending
                  ? 'This task has no worktree connected to the editor.'
                  : 'Select a task to open its scoped worktree.'}
              </div>
            ) : store.viewMode === 'diff' ? (
              <section className="ew-diff-panel" aria-label="Worktree Unified Diff">
                <div className="ew-file-header">
                  <span>Changed files: {store.diff?.changedFiles.join(', ') || 'none'}</span>
                  <span className="ew-muted">{store.diff?.sourceDigest ?? ''}</span>
                </div>
                <pre className="ew-diff-pre">
                  {store.diff?.unifiedDiff || 'No uncommitted diff in scoped worktree.'}
                </pre>
              </section>
            ) : store.openFile ? (
              <section className="ew-editor-panel" aria-label="Scoped Code Editor">
                <div className="ew-file-header">
                  <span>
                    {store.openFile.relativePath}
                    {store.isDirty ? ' ●' : ''}
                  </span>
                  <span className="ew-muted">sha256: {store.openFile.digest.slice(0, 12)}</span>
                </div>
                <Suspense
                  fallback={
                    <textarea
                      aria-label="Fallback code editor"
                      className="ew-fallback-textarea"
                      value={store.draftContent}
                      onChange={(e) => store.updateDraft(e.target.value)}
                    />
                  }
                >
                  <LazyMonacoEditor
                    height="100%"
                    theme="vs-dark"
                    language={store.openFile.language}
                    value={store.draftContent}
                    onChange={(val: string | undefined) => store.updateDraft(val ?? '')}
                    options={{
                      minimap: { enabled: false },
                      fontSize: 13,
                      automaticLayout: true,
                    }}
                  />
                </Suspense>
              </section>
            ) : (
              <div className="ew-empty">
                Select a file from the scoped local worktree to inspect or edit.
              </div>
            )}
          </div>
          <section
            id={terminalId}
            aria-label="Terminal and approvals"
            className="ew-terminal-dock"
            hidden={terminal !== 'open'}
          >
            {terminal !== 'unopened' && worktreeTaskId ? (
              <TerminalAndApprovalsPanel
                key={`${workspaceId}:${worktreeTaskId}`}
                runnerBaseUrl={runnerBaseUrl}
                accessToken={accessToken}
                deviceGrant={deviceGrant}
                {...(onSessionRejected ? { onSessionRejected } : {})}
                {...(isCurrentSession ? { isCurrentSession } : {})}
                projectId={selectedTask?.projectId ?? projectId ?? workspaceId}
                taskId={worktreeTaskId}
                interactiveGrant={selectedTask?.interactiveGrant ?? interactiveGrant ?? 'read_only'}
              />
            ) : null}
          </section>
        </main>
      </div>
    </div>
  );
}
