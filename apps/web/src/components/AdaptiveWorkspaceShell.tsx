'use client';

import { useEffect, useState } from 'react';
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
  readonly projectId?: string;
  readonly name: string;
  readonly tasks: readonly WorkspaceTaskOption[];
}

export interface AdaptiveWorkspaceShellProps {
  readonly runnerBaseUrl: string;
  readonly officeServerUrl?: string | null;
  readonly officeId?: string | null;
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
  officeServerUrl = null,
  officeId = null,
  accessToken,
  deviceGrant,
  workspaces,
}: AdaptiveWorkspaceShellProps) {
  const store = useWorkspaceEditorStore();
  const [sessionToken, setSessionToken] = useState<string | null>(accessToken);
  const [sessionGrant, setSessionGrant] = useState<string | null>(deviceGrant);
  const [sessionOfficeUrl, setSessionOfficeUrl] = useState<string | null>(officeServerUrl);
  const [sessionOfficeId, setSessionOfficeId] = useState<string | null>(officeId);
  const [tokenDraft, setTokenDraft] = useState('');
  const [grantDraft, setGrantDraft] = useState('');
  const [overrideWorkspaces, setOverrideWorkspaces] = useState<readonly WorkspaceOption[] | null>(
    null,
  );

  useEffect(() => {
    setSessionToken(accessToken);
  }, [accessToken]);

  useEffect(() => {
    setSessionGrant(deviceGrant);
  }, [deviceGrant]);

  // Accept one-time local pairing credentials from URL fragment (#token=...&grant=...) and scrub hash immediately
  useEffect(() => {
    if (typeof window === 'undefined' || !window.location.hash.startsWith('#')) return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const hashToken = params.get('token');
    const hashGrant = params.get('grant');
    const hashOfficeUrl = params.get('officeUrl');
    const hashOfficeId = params.get('officeId');
    const hashWsId = params.get('workspaceId');
    const hashProjectId = params.get('projectId');
    const hashTaskId = params.get('taskId');
    if (hashToken && hashGrant) {
      setSessionToken(hashToken);
      setSessionGrant(hashGrant);
      if (hashOfficeUrl) setSessionOfficeUrl(hashOfficeUrl);
      if (hashOfficeId) setSessionOfficeId(hashOfficeId);
      if (hashWsId && hashProjectId && hashTaskId) {
        setOverrideWorkspaces([
          {
            id: hashWsId,
            projectId: hashProjectId,
            name: 'Paired Local Workspace',
            tasks: [
              {
                id: hashTaskId,
                projectId: hashProjectId,
                title: 'Local Runner Active Task',
                state: 'implementing',
                revision: 1,
                interactiveGrant: 'write',
              },
            ],
          },
        ]);
      }
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  const effectiveWorkspaces = overrideWorkspaces ?? workspaces;
  const activeWs =
    effectiveWorkspaces.find((w) => w.id === store.activeWorkspaceId) ??
    effectiveWorkspaces[0] ??
    null;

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
    const nextWs = effectiveWorkspaces.find((w) => w.id === nextWorkspaceId);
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
            {effectiveWorkspaces.map((ws) => (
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

      {!sessionToken || !sessionGrant ? (
        <section className="ew-nav-bar" aria-label="Local Runner Pairing">
          <span className="ew-muted">
            Local runner unpaired (fail-closed). Run <code>bun run dev:stack</code> and open its
            pairing link, or paste credentials:
          </span>
          <input
            type="password"
            aria-label="Bearer access token"
            placeholder="Bearer token"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
          />
          <input
            type="password"
            aria-label="Ed25519 device grant"
            placeholder="X-Device-Grant"
            value={grantDraft}
            onChange={(e) => setGrantDraft(e.target.value)}
          />
          <button
            type="button"
            className="ew-tab"
            onClick={() => {
              if (tokenDraft.trim() && grantDraft.trim()) {
                setSessionToken(tokenDraft.trim());
                setSessionGrant(grantDraft.trim());
                setTokenDraft('');
                setGrantDraft('');
              }
            }}
          >
            Pair Local Runner
          </button>
        </section>
      ) : null}

      <div className={`ew-layout-grid ew-layout-${store.shellLayout}`}>
        {store.shellLayout !== 'engineering' ? (
          <section className="ew-office-pane" aria-label="Virtual Office Direct Navigation">
            <h2 className="ew-heading">2D Pixel Virtual Office (Phaser)</h2>
            <VirtualOfficeCanvas
              paused={store.officeRenderPaused}
              workspaceId={activeWs?.id ?? null}
              workspaceEpoch={store.workspaceEpoch}
              officeServerUrl={sessionOfficeUrl}
              officeId={sessionOfficeId}
              accessToken={sessionToken}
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
              accessToken={sessionToken}
              deviceGrant={sessionGrant}
              workspaceId={activeWs.id}
              {...(activeWs.projectId ? { projectId: activeWs.projectId } : {})}
              tasks={activeWs.tasks}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
