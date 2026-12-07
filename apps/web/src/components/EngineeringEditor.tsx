'use client';

import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import {
  createLocalEditorClient,
  LocalEditorProblemError,
  type LocalTreeEntry,
} from '../editor-client.js';
import { useWorkspaceEditorStore, type WorkspaceTaskOption } from '../workspace-store.js';
import { TerminalAndApprovalsPanel } from './TerminalAndApprovalsPanel.js';

const LazyMonacoEditor = lazy(async () => {
  const mod = await import('@monaco-editor/react');
  return { default: mod.Editor };
});

export interface EngineeringEditorProps {
  readonly runnerBaseUrl: string;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly interactiveGrant?: 'read_only' | 'write';
  readonly tasks: readonly WorkspaceTaskOption[];
}

export function EngineeringEditor({
  runnerBaseUrl,
  accessToken,
  deviceGrant,
  workspaceId,
  projectId,
  interactiveGrant,
  tasks,
}: EngineeringEditorProps) {
  const store = useWorkspaceEditorStore();
  const [saving, setSaving] = useState(false);
  const selectedTask = tasks.find((t) => t.id === store.selectedTaskId) ?? null;

  const client = useMemo(
    () =>
      createLocalEditorClient({
        runnerBaseUrl,
        getAccessToken: () => accessToken,
        getDeviceGrant: () => deviceGrant,
      }),
    [runnerBaseUrl, accessToken, deviceGrant],
  );

  useEffect(() => {
    store.setWorkspaceContext(workspaceId, tasks);
  }, [workspaceId, tasks, store.setWorkspaceContext]);

  const loadTaskFilesAndDiff = useCallback(
    async (taskId: string) => {
      try {
        const [tree, diff] = await Promise.all([client.listTree(taskId), client.getDiff(taskId)]);
        store.setTree(tree);
        store.setDiff(diff);
      } catch (err) {
        const msg =
          err instanceof LocalEditorProblemError
            ? `${err.problem.code}: ${err.problem.title}`
            : 'Unable to connect to local runner';
        store.setError(msg);
      }
    },
    [client, store.setTree, store.setDiff, store.setError],
  );

  useEffect(() => {
    if (store.selectedTaskId) {
      void loadTaskFilesAndDiff(store.selectedTaskId);
    }
  }, [store.selectedTaskId, loadTaskFilesAndDiff]);

  const handleOpenFile = async (entry: LocalTreeEntry) => {
    if (entry.kind !== 'file' || !store.selectedTaskId) return;
    try {
      const doc = await client.readFile(store.selectedTaskId, entry.relativePath);
      store.openDocument(doc);
    } catch (err) {
      const msg =
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Failed to open file';
      store.setError(msg);
    }
  };

  const handleSave = async () => {
    if (!store.selectedTaskId || !store.openFile) return;
    setSaving(true);
    try {
      const saved = await client.saveFile(store.selectedTaskId, {
        relativePath: store.openFile.relativePath,
        content: store.draftContent,
        expectedDigest: store.openFile.digest,
      });
      const updatedDiff = await client.getDiff(store.selectedTaskId);
      store.markSaved(saved.digest, updatedDiff);
    } catch (err) {
      if (err instanceof LocalEditorProblemError && err.problem.code === 'FILE_REVISION_CONFLICT') {
        store.setConflict(
          'File changed on disk since you opened it. Your local edits are preserved—reload latest before overwriting.',
        );
      } else {
        const msg =
          err instanceof LocalEditorProblemError
            ? `${err.problem.code}: ${err.problem.title}`
            : 'Failed to save file';
        store.setError(msg);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleReloadLatest = async () => {
    if (!store.selectedTaskId || !store.openFile) return;
    const doc = await client.readFile(store.selectedTaskId, store.openFile.relativePath);
    store.openDocument(doc);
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
            className={store.viewMode === 'terminal' ? 'ew-tab ew-tab-active' : 'ew-tab'}
            onClick={() => store.setViewMode('terminal')}
          >
            Terminal & Approvals
          </button>
          <button
            type="button"
            className="ew-primary-btn"
            disabled={!store.openFile || !store.isDirty || saving}
            onClick={() => void handleSave()}
          >
            {saving ? 'Saving…' : 'Save Revision'}
          </button>
        </div>
      </header>

      {store.conflictMessage ? (
        <div role="alert" className="ew-banner ew-banner-conflict">
          <span>{store.conflictMessage}</span>
          <button type="button" className="ew-tab" onClick={() => void handleReloadLatest()}>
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

          <section className="ew-panel">
            <h2 className="ew-heading">Scoped Worktree</h2>
            {store.tree.length === 0 ? (
              <p className="ew-muted">No files loaded (connect local runner).</p>
            ) : (
              <ul className="ew-list">
                {store.tree.map((entry) => (
                  <li key={entry.relativePath}>
                    <button
                      type="button"
                      disabled={entry.kind === 'directory'}
                      className={
                        store.openFile?.relativePath === entry.relativePath
                          ? 'ew-item ew-item-active'
                          : 'ew-item'
                      }
                      onClick={() => void handleOpenFile(entry)}
                    >
                      <span>
                        {entry.kind === 'directory'
                          ? `📁 ${entry.relativePath}`
                          : entry.relativePath}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>

        <main className="ew-main">
          {store.viewMode === 'terminal' && store.selectedTaskId ? (
            <TerminalAndApprovalsPanel
              runnerBaseUrl={runnerBaseUrl}
              accessToken={accessToken}
              deviceGrant={deviceGrant}
              projectId={selectedTask?.projectId ?? projectId ?? workspaceId}
              taskId={store.selectedTaskId}
              interactiveGrant={selectedTask?.interactiveGrant ?? interactiveGrant ?? 'read_only'}
            />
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
        </main>
      </div>
    </div>
  );
}
