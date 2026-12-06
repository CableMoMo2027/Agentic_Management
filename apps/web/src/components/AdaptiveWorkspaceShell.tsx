'use client';

import { useEffect } from 'react';
import {
  mapWorkspaceShortcut,
  useWorkspaceEditorStore,
  type WorkspaceShellLayout,
  type WorkspaceTaskOption,
} from '../workspace-store.js';
import { EngineeringEditor } from './EngineeringEditor.js';
import { VirtualOfficeCanvas } from './VirtualOfficeCanvas.js';

export interface WorkspaceOption {
  readonly id: string;
  readonly name: string;
  readonly tasks: readonly WorkspaceTaskOption[];
}

export interface AdaptiveWorkspaceShellProps {
  readonly runnerBaseUrl: string;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly workspaces: readonly WorkspaceOption[];
}

const LOGICAL_ROLES_PREVIEW = [
  { role: 'Project Manager', status: 'Planning DAG', directJump: true },
  { role: 'Tech Lead', status: 'Independent Review Ready', directJump: true },
  { role: 'Backend Developer', status: 'Scoped Worktree Active', directJump: true },
  { role: 'Frontend Developer', status: 'Editor & Accessibility', directJump: true },
  { role: 'QA Engineer', status: 'Automated Checks', directJump: true },
  { role: 'UX/UI Designer', status: 'Design Tokens', directJump: true },
] as const;

export function AdaptiveWorkspaceShell({
  runnerBaseUrl,
  accessToken,
  deviceGrant,
  workspaces,
}: AdaptiveWorkspaceShellProps) {
  const store = useWorkspaceEditorStore();
  const activeWs =
    workspaces.find((w) => w.id === store.activeWorkspaceId) ?? workspaces[0] ?? null;

  useEffect(() => {
    if (activeWs && store.activeWorkspaceId !== activeWs.id) {
      store.setWorkspaceContext(activeWs.id, activeWs.tasks);
    }
  }, [activeWs, store.activeWorkspaceId, store.setWorkspaceContext]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetLayout = mapWorkspaceShortcut({ altKey: e.altKey, key: e.key });
      if (targetLayout) {
        e.preventDefault();
        store.setShellLayout(targetLayout);
      } else if (e.key === 'Escape' && store.pendingApprovalModal) {
        store.closeApprovalModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store.setShellLayout, store.closeApprovalModal, store.pendingApprovalModal]);

  const handleWorkspaceChange = (nextWorkspaceId: string) => {
    const nextWs = workspaces.find((w) => w.id === nextWorkspaceId);
    if (!nextWs) return;
    store.setWorkspaceContext(nextWs.id, nextWs.tasks);
  };

  const layouts: readonly { readonly id: WorkspaceShellLayout; readonly label: string }[] = [
    { id: 'office', label: 'Office (Alt+1)' },
    { id: 'split', label: 'Split (Alt+2)' },
    { id: 'engineering', label: 'Engineering Focus (Alt+3)' },
  ];

  return (
    <div className="ew-adaptive-root" data-layout={store.shellLayout}>
      <nav className="ew-nav-bar" aria-label="Workspace Mode and Context Navigation">
        <div className="ew-nav-group">
          <label htmlFor="workspace-select" className="ew-muted">
            Workspace
          </label>
          <select
            id="workspace-select"
            className="ew-select"
            value={activeWs?.id ?? ''}
            onChange={(e) => handleWorkspaceChange(e.target.value)}
          >
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>
        </div>

        <div className="ew-nav-group" role="tablist" aria-label="Workspace View Layout">
          {layouts.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={store.shellLayout === item.id}
              className={store.shellLayout === item.id ? 'ew-tab ew-tab-active' : 'ew-tab'}
              onClick={() => store.setShellLayout(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="ew-nav-group">
          <span className="ew-badge">
            Office Render: {store.officeRenderPaused ? 'Paused (PERF-09)' : 'Active'}
          </span>
        </div>
      </nav>

      <output className="ew-sr-live" aria-live="polite">
        {store.notifications[store.notifications.length - 1]?.message ?? ''}
      </output>

      <div className={`ew-layout-grid ew-layout-${store.shellLayout}`}>
        {store.shellLayout !== 'engineering' ? (
          <section className="ew-office-pane" aria-label="Virtual Office Direct Navigation">
            <h2 className="ew-heading">2D Pixel Virtual Office (Phaser)</h2>
            <VirtualOfficeCanvas
              paused={store.officeRenderPaused}
              workspaceId={activeWs?.id ?? null}
              workspaceEpoch={store.workspaceEpoch}
              onOpenLinkedTask={(taskId) => {
                if (taskId) {
                  store.selectTask(taskId);
                }
                store.setShellLayout('split');
              }}
            />
            <h2 className="ew-heading">Office Direct Navigation (No Forced Avatar Motion)</h2>
            <p className="ew-muted">
              Jump directly to any logical role or task without walking an avatar.
            </p>
            <div className="ew-role-grid">
              {LOGICAL_ROLES_PREVIEW.map((r) => (
                <button
                  key={r.role}
                  type="button"
                  className="ew-role-card"
                  onClick={() => store.setShellLayout('engineering')}
                >
                  <strong>{r.role}</strong>
                  <span className="ew-muted">{r.status}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {store.shellLayout !== 'office' && activeWs ? (
          <div className="ew-engineering-pane">
            <EngineeringEditor
              runnerBaseUrl={runnerBaseUrl}
              accessToken={accessToken}
              deviceGrant={deviceGrant}
              workspaceId={activeWs.id}
              tasks={activeWs.tasks}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
