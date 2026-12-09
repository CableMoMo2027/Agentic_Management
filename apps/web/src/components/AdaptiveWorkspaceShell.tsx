'use client';

import type { LocalExecutionStatus } from '@agentic-management/contracts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { coreProjects, coreTasks, coreWorkspaces, useCoreCollection } from '../core-catalog.js';
import { createLocalEditorClient } from '../editor-client.js';
import {
  mapWorkspaceShortcut,
  useWorkspaceEditorStore,
  type WorkspaceShellLayout,
  type WorkspaceTaskOption,
} from '../workspace-store.js';
import { ApprovalInbox, type ApprovalTarget } from './ApprovalInbox.js';
import { EngineeringEditor } from './EngineeringEditor.js';
import { LocalProjectForm, LocalRepositoryPanel } from './RepositoryProjectPanel.js';
import { TaskDraftForm } from './TaskDraftForm.js';
import { TaskExecutionPanel } from './TaskExecutionPanel.js';
import { VirtualOfficeCanvas } from './VirtualOfficeCanvas.js';

export interface AdaptiveWorkspaceShellProps {
  readonly runnerBaseUrl: string;
  readonly officeServerUrl?: string | null;
  readonly officeId?: string | null;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly localTaskId?: string | null;
  readonly executionFixtureProjectId?: string | null;
  readonly repositorySelectionEnabled?: boolean;
}

interface RunnerCredentials {
  readonly token: string;
  readonly grant: string;
}

interface LocalPairing {
  readonly provided: RunnerCredentials | null;
  readonly credentials: RunnerCredentials | null;
  readonly officeId?: string;
}

export function AdaptiveWorkspaceShell({
  runnerBaseUrl,
  officeServerUrl = null,
  officeId = null,
  accessToken,
  deviceGrant,
  localTaskId = null,
  executionFixtureProjectId = null,
  repositorySelectionEnabled = false,
}: AdaptiveWorkspaceShellProps) {
  const store = useWorkspaceEditorStore();
  const providedCredentials = useMemo(
    () => (accessToken && deviceGrant ? { token: accessToken, grant: deviceGrant } : null),
    [accessToken, deviceGrant],
  );
  const [localPairing, setLocalPairing] = useState<LocalPairing | null>(null);
  const pairing = localPairing?.provided === providedCredentials ? localPairing : null;
  const credentials = pairing ? pairing.credentials : providedCredentials;
  const activeCredentials = useRef(credentials);
  const previousCredentials = useRef(credentials);
  const projectAttempts = useRef(new Map<string, string>());
  const [pairingRejected, setPairingRejected] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  const [grantDraft, setGrantDraft] = useState('');
  const [selection, setSelection] = useState<{
    readonly workspaceId?: string;
    readonly projectId?: string;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const [taskRefresh, setTaskRefresh] = useState(0);
  const [boundProject, setBoundProject] = useState<string | null>(null);
  const refreshTasks = useCallback(() => setTaskRefresh((value) => value + 1), []);
  const refreshCatalog = useCallback(() => setRetry((value) => value + 1), []);
  const rememberBinding = useCallback((projectId: string, bound: boolean) => {
    setBoundProject((previous) => (bound ? projectId : previous === projectId ? null : previous));
  }, []);

  useLayoutEffect(() => {
    if (previousCredentials.current !== credentials) {
      previousCredentials.current = credentials;
      setSelection(null);
      setBoundProject(null);
      projectAttempts.current = new Map();
      setRetry((value) => value + 1);
      useWorkspaceEditorStore.getState().resetForWorkspaceSwitch();
    }
    activeCredentials.current = credentials;
    return () => {
      activeCredentials.current = null;
    };
  }, [credentials]);

  const isCurrentSession = useCallback(
    () => credentials !== null && activeCredentials.current === credentials,
    [credentials],
  );

  const handleSessionRejected = useCallback(() => {
    if (!isCurrentSession()) return;
    activeCredentials.current = null;
    setLocalPairing({ provided: providedCredentials, credentials: null });
    setPairingRejected(true);
  }, [isCurrentSession, providedCredentials]);

  const executionClient = useMemo(
    () =>
      createLocalEditorClient({
        runnerBaseUrl,
        getAccessToken: () => credentials?.token ?? null,
        getDeviceGrant: () => credentials?.grant ?? null,
        isCurrentSession,
        onSessionRejected: handleSessionRejected,
      }),
    [runnerBaseUrl, credentials, isCurrentSession, handleSessionRejected],
  );

  // Strict Mode replays the effect after the URL has already been scrubbed.
  useEffect(() => {
    const consumePairing = () => {
      const params = new URLSearchParams(window.location.hash.slice(1));
      if (!params.has('token') && !params.has('grant')) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      const token = params.get('token')?.trim();
      const grant = params.get('grant')?.trim();
      if (!token || !grant) return;

      const pairedOfficeId = params.get('officeId');
      activeCredentials.current = null;
      setLocalPairing({
        provided: providedCredentials,
        credentials: { token, grant },
        ...(pairedOfficeId ? { officeId: pairedOfficeId } : {}),
      });
      setPairingRejected(false);
    };

    consumePairing();
    window.addEventListener('hashchange', consumePairing);
    return () => window.removeEventListener('hashchange', consumePairing);
  }, [providedCredentials]);

  const preferred = selection;
  const token = credentials?.token ?? null;
  const workspaces = useCoreCollection(
    token,
    '/api/catalog',
    coreWorkspaces,
    retry,
    handleSessionRejected,
  );
  const activeWs =
    workspaces.state === 'ready'
      ? (workspaces.items.find((item) => item.id === preferred?.workspaceId) ?? workspaces.items[0])
      : undefined;
  const projects = useCoreCollection(
    token,
    activeWs ? `/api/catalog?workspaceId=${encodeURIComponent(activeWs.id)}` : null,
    coreProjects,
    retry,
    handleSessionRejected,
  );
  const activeProject =
    projects.state === 'ready'
      ? (projects.items.find((item) => item.id === preferred?.projectId) ?? projects.items[0])
      : undefined;
  const repositoryProjectId =
    repositorySelectionEnabled && activeProject?.id === boundProject ? boundProject : null;
  const executionProjectId = repositoryProjectId ?? executionFixtureProjectId;
  const tasks = useCoreCollection(
    token,
    activeProject ? `/api/catalog?projectId=${encodeURIComponent(activeProject.id)}` : null,
    coreTasks,
    retry + taskRefresh,
    handleSessionRejected,
  );
  const taskOptions = useMemo<readonly WorkspaceTaskOption[]>(
    () =>
      tasks.state === 'ready'
        ? tasks.items.map((task) => ({
            id: task.id,
            projectId: task.projectId,
            title: `Task ${task.id.slice(0, 8)}`,
            state: task.state,
            revision: task.revision,
            worktreePending:
              task.id !== localTaskId &&
              (task.state === 'draft' || task.projectId === executionProjectId),
            interactiveGrant: task.id === localTaskId ? 'write' : 'read_only',
          }))
        : [],
    [tasks, localTaskId, executionProjectId],
  );
  const executionTask =
    executionProjectId && executionProjectId === activeProject?.id
      ? taskOptions.find((task) => task.id === store.selectedTaskId && task.id !== localTaskId)
      : undefined;
  const executionTaskId = executionTask?.id;
  const workspaceEpoch = store.workspaceEpoch;
  const approvalProjectId = activeProject?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity changes invalidate the inbox selection.
  const approvalScope = useMemo(
    () => Symbol(),
    [approvalProjectId, workspaceEpoch, executionClient],
  );
  const [approvalPane, setApprovalPane] = useState<{
    scope: symbol;
    target: ApprovalTarget | null;
  } | null>(null);
  const approvalOpenButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    setApprovalPane((current) => (current?.scope === approvalScope ? current : null));
  }, [approvalScope]);
  const openApproval = (target: ApprovalTarget | null) =>
    setApprovalPane({ scope: approvalScope, target });
  // biome-ignore lint/correctness/useExhaustiveDependencies: invalidate snapshots without retaining their client.
  const officeRunScope = useMemo(
    () => Symbol(),
    [executionTaskId, executionProjectId, workspaceEpoch, executionClient],
  );
  const activeOfficeRunScope = useRef<symbol | null>(null);
  const [officeRun, setOfficeRun] = useState<{
    readonly scope: typeof officeRunScope;
    readonly status: LocalExecutionStatus | null;
  } | null>(null);
  useLayoutEffect(() => {
    activeOfficeRunScope.current = officeRunScope;
    setOfficeRun(null);
    return () => {
      activeOfficeRunScope.current = null;
    };
  }, [officeRunScope]);
  const updateOfficeRun = useCallback(
    (status: LocalExecutionStatus | null) => {
      if (activeOfficeRunScope.current === officeRunScope) {
        setOfficeRun({ scope: officeRunScope, status });
      }
    },
    [officeRunScope],
  );
  const officeRunStatus = officeRun?.scope === officeRunScope ? officeRun.status : undefined;
  const catalogError = [workspaces, projects, tasks]
    .map((stage) =>
      stage.state === 'error' ? stage.message : stage.state === 'ready' ? stage.refreshError : null,
    )
    .find(Boolean);
  const catalogLoading = [workspaces, projects, tasks].some((stage) => stage.state === 'loading');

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

  const changeScope = (workspaceId: string, projectId?: string) => {
    if (activeWs?.id === workspaceId && (!projectId || activeProject?.id === projectId)) return;
    if (store.isDirty && !window.confirm('Discard unsaved changes and switch scope?')) return;
    store.resetForWorkspaceSwitch();
    setSelection({ workspaceId, ...(projectId ? { projectId } : {}) });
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
            disabled={workspaces.state !== 'ready' || workspaces.items.length === 0}
            onChange={(e) => changeScope(e.target.value)}
          >
            {workspaces.state === 'ready'
              ? workspaces.items.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))
              : null}
          </select>
        </div>

        <div className="ew-nav-group">
          <label htmlFor="project-select" className="ew-muted">
            Project
          </label>
          <select
            id="project-select"
            className="ew-select"
            value={activeProject?.id ?? ''}
            disabled={!activeWs || projects.state !== 'ready' || projects.items.length === 0}
            onChange={(e) => activeWs && changeScope(activeWs.id, e.target.value)}
          >
            {projects.state === 'ready'
              ? projects.items.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))
              : null}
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

      {!credentials ? (
        <section className="ew-nav-bar" aria-label="Local Runner Pairing">
          <span className="ew-muted">
            {pairingRejected
              ? 'Pairing was rejected or expired. Open a current pairing link or enter valid credentials.'
              : 'Open the pairing link from the Local Runner launcher or enter its credentials.'}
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
                setLocalPairing({
                  provided: providedCredentials,
                  credentials: { token: tokenDraft.trim(), grant: grantDraft.trim() },
                });
                setPairingRejected(false);
                setTokenDraft('');
                setGrantDraft('');
              }
            }}
          >
            Pair Local Runner
          </button>
        </section>
      ) : null}

      {credentials && catalogError ? (
        <div role="alert" className="ew-banner ew-banner-error">
          <span>{catalogError}</span>
          <button type="button" className="ew-tab" onClick={() => setRetry((value) => value + 1)}>
            Retry catalog
          </button>
        </div>
      ) : null}
      {credentials && !catalogError && catalogLoading ? (
        <div role="status" className="ew-banner">
          Loading engineering catalog...
        </div>
      ) : null}
      {credentials && !catalogError && !catalogLoading ? (
        <div role="status" className="ew-banner">
          {workspaces.state === 'ready' && !activeWs
            ? 'No workspaces available to this account.'
            : null}
          {projects.state === 'ready' && !activeProject
            ? 'No projects available in this workspace.'
            : null}
          {tasks.state === 'ready' && !taskOptions.length
            ? 'No tasks available in this project.'
            : null}
        </div>
      ) : null}

      {token ? (
        <TaskDraftForm
          projectId={activeProject?.hasRepository ? activeProject.id : null}
          token={token}
          isCurrentSession={isCurrentSession}
          onSessionRejected={handleSessionRejected}
          onCreated={refreshTasks}
        />
      ) : null}
      {token && repositorySelectionEnabled && activeWs ? (
        <details className="ew-repository-project">
          <summary>New project</summary>
          <LocalProjectForm
            key={`${activeWs.id}:${store.workspaceEpoch}`}
            workspaceId={activeWs.id}
            token={token}
            attempts={projectAttempts.current}
            onCreated={(workspaceId, projectId) => {
              if (!store.isDirty) changeScope(workspaceId, projectId);
              refreshCatalog();
            }}
            onSessionRejected={handleSessionRejected}
          />
        </details>
      ) : null}
      {credentials && repositorySelectionEnabled && activeProject ? (
        <LocalRepositoryPanel
          key={`${activeProject.id}:${store.workspaceEpoch}`}
          projectId={activeProject.id}
          client={executionClient}
          onSelection={rememberBinding}
          onBound={refreshCatalog}
        />
      ) : null}
      {credentials && executionTask && executionProjectId ? (
        <TaskExecutionPanel
          key={`${executionProjectId}:${executionTask.id}:${workspaceEpoch}`}
          taskId={executionTask.id}
          projectId={executionProjectId}
          sandboxed={repositoryProjectId === executionProjectId}
          client={executionClient}
          onTaskChanged={refreshTasks}
          onRunStatus={updateOfficeRun}
        />
      ) : null}

      {credentials && approvalProjectId ? (
        <>
          <button
            type="button"
            className="ew-tab"
            ref={approvalOpenButton}
            aria-expanded={approvalPane?.scope === approvalScope}
            onClick={() => openApproval(null)}
          >
            Approval inbox
          </button>
          {approvalPane?.scope === approvalScope ? (
            <ApprovalInbox
              projectId={approvalProjectId}
              client={executionClient}
              target={approvalPane.target}
              onSelect={openApproval}
              onClose={() => {
                setApprovalPane(null);
                approvalOpenButton.current?.focus();
              }}
            />
          ) : null}
        </>
      ) : null}

      <div className={`ew-layout-grid ew-layout-${store.shellLayout}`}>
        {store.shellLayout !== 'engineering' ? (
          <section className="ew-office-pane" aria-label="Virtual Office Direct Navigation">
            <h2 className="ew-heading">2D Pixel Virtual Office (Phaser)</h2>
            <VirtualOfficeCanvas
              paused={store.officeRenderPaused}
              workspaceId={activeWs?.id ?? null}
              workspaceEpoch={store.workspaceEpoch}
              officeServerUrl={officeServerUrl}
              officeId={pairing?.officeId ?? officeId}
              accessToken={credentials?.token ?? null}
              activityProjectId={
                credentials && activeProject?.id === executionProjectId ? executionProjectId : null
              }
              activityClient={executionClient}
              onOpenApproval={openApproval}
              {...(credentials && executionTaskId
                ? { runnerTaskId: executionTaskId, runnerStatus: officeRunStatus }
                : {})}
              onOpenLinkedTask={(taskId) => {
                if (taskId) {
                  if (!taskOptions.some((task) => task.id === taskId)) return;
                  store.selectTask(taskId);
                }
                store.setShellLayout('split');
              }}
            />
          </section>
        ) : null}

        {store.shellLayout !== 'office' &&
        activeWs &&
        activeProject &&
        taskOptions.length > 0 &&
        credentials ? (
          <div className="ew-engineering-pane">
            <EngineeringEditor
              key={`${activeWs.id}:${activeProject.id}`}
              runnerBaseUrl={runnerBaseUrl}
              accessToken={credentials.token}
              deviceGrant={credentials.grant}
              onSessionRejected={handleSessionRejected}
              isCurrentSession={isCurrentSession}
              workspaceId={activeWs.id}
              projectId={activeProject.id}
              tasks={taskOptions}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
