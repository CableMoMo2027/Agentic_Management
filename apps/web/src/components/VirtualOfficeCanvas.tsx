'use client';

import type { LocalExecutionStatus } from '@agentic-management/contracts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type createLocalEditorClient, LocalEditorProblemError } from '../editor-client.js';
import {
  type AgentOfficeProjection,
  AiOfficeStateController,
  MVP_OFFICE_CUSTOMIZATION_SCOPE,
} from '../office/ai-office-state.js';
import {
  AVATAR_PRESETS,
  type AvatarPreset,
  DEFAULT_OFFICE_MAP_LAYOUT,
  OFFICE_ASSET_MANIFEST,
} from '../office/asset-manifest.js';
import { OfficeFrameStateStore } from '../office/frame-state.js';
import { connectOfficeMultiplayerClient } from '../office/multiplayer-client.js';
import { PhaserOfficeController } from '../office/phaser-office-controller.js';
import type { ApprovalTarget } from './ApprovalInbox.js';

export interface VirtualOfficeCanvasProps {
  readonly paused: boolean;
  readonly workspaceId: string | null;
  readonly workspaceEpoch: number;
  readonly officeServerUrl?: string | null;
  readonly officeId?: string | null;
  readonly accessToken?: string | null;
  readonly activityProjectId?: string | null;
  readonly activityClient?: ReturnType<typeof createLocalEditorClient>;
  readonly runnerTaskId?: string;
  readonly runnerStatus?: LocalExecutionStatus | null | undefined;
  readonly onOpenLinkedTask?: (taskId: string | null) => void;
  readonly onOpenApproval?: (target: ApprovalTarget) => void;
}

export function VirtualOfficeCanvas({
  paused,
  workspaceId,
  workspaceEpoch,
  officeServerUrl,
  officeId,
  accessToken,
  activityProjectId,
  activityClient,
  runnerTaskId,
  runnerStatus,
  onOpenLinkedTask,
  onOpenApproval,
}: VirtualOfficeCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Isolated non-authoritative frame store kept in a ref so 30/60 FPS ticks never churn React
  const frameStoreRef = useRef<OfficeFrameStateStore | null>(null);
  const controllerRef = useRef<PhaserOfficeController | null>(null);
  const officeStateRef = useRef<AiOfficeStateController | null>(null);
  const pausedRef = useRef<boolean>(paused);
  pausedRef.current = paused;

  const [reducedMotion, setReducedMotion] = useState(false);
  const [targetFps, setTargetFps] = useState<30 | 60>(60);
  const [mountError, setMountError] = useState<string | null>(null);
  const [multiplayerStatus, setMultiplayerStatus] = useState<
    'local_preview' | 'connected' | 'offline'
  >('local_preview');
  const [agents, setAgents] = useState<readonly AgentOfficeProjection[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>('agent-be');
  const [activityStatus, setActivityStatus] = useState<'syncing' | 'live' | 'unavailable'>(
    'syncing',
  );
  const [activityRefresh, setActivityRefresh] = useState(0);
  const [hasMoreAgents, setHasMoreAgents] = useState(false);

  if (!frameStoreRef.current) {
    frameStoreRef.current = new OfficeFrameStateStore();
  }
  if (!officeStateRef.current) {
    officeStateRef.current = new AiOfficeStateController({
      workspaceId: workspaceId ?? 'ws-default',
      workspaceEpoch,
      frameStore: frameStoreRef.current,
    });
  }

  // Respect OS prefers-reduced-motion automatically on first client mount (P05-01 MINOR-1)
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setReducedMotion(true);
    }
  }, []);

  useLayoutEffect(() => {
    const officeState = officeStateRef.current;
    if (!officeState) return;
    officeState.resetWorkspace(workspaceId ?? 'ws-default', workspaceEpoch);
    setAgents(officeState.listAgents());
    setSelectedAgentId(officeState.getSelectedAgent()?.agentId ?? null);
  }, [workspaceId, workspaceEpoch]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh and workspace changes restart this scope.
  useLayoutEffect(() => {
    const office = officeStateRef.current;
    if (!office) return;
    office.applyProjectActivity(null);
    setAgents(office.listAgents());
    setSelectedAgentId(office.getSelectedAgent()?.agentId ?? null);
    setHasMoreAgents(false);
    setActivityStatus('syncing');
    if (!activityProjectId || !activityClient) return;

    const scope = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let version: string | undefined;
    const setUnavailable = () => {
      version = undefined;
      office.applyProjectActivity(null);
      setAgents(office.listAgents());
      setSelectedAgentId(office.getSelectedAgent()?.agentId ?? null);
      setHasMoreAgents(false);
      setActivityStatus('unavailable');
    };
    const load = async () => {
      try {
        const signal = AbortSignal.any([
          scope.signal,
          AbortSignal.timeout(version ? 12_000 : 5_000),
        ]);
        const snapshot = await activityClient.getOfficeActivity(activityProjectId, signal, version);
        if (scope.signal.aborted) return;
        if (snapshot.projectId !== activityProjectId) {
          setUnavailable();
          return;
        }
        failures = 0;
        if (version !== snapshot.version) {
          office.applyProjectActivity(snapshot);
          setAgents(office.listAgents());
          setSelectedAgentId(office.getSelectedAgent()?.agentId ?? null);
          setHasMoreAgents(snapshot.hasMore);
          version = snapshot.version;
        }
        setActivityStatus('live');
        timer = setTimeout(() => void load(), 200);
      } catch (error) {
        if (scope.signal.aborted) return;
        setUnavailable();
        failures += 1;
        if (
          failures <= 3 &&
          (!(error instanceof LocalEditorProblemError) || error.problem.retriable)
        ) {
          timer = setTimeout(() => void load(), failures * 1_000);
        }
      }
    };
    const goOffline = () => {
      scope.abort();
      clearTimeout(timer);
      setUnavailable();
    };
    const resync = () => setActivityRefresh((value) => value + 1);
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', resync);
    if (navigator.onLine) void load();
    else setUnavailable();
    return () => {
      scope.abort();
      clearTimeout(timer);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', resync);
    };
  }, [activityClient, activityProjectId, activityRefresh, workspaceId, workspaceEpoch]);

  useEffect(() => {
    const el = containerRef.current;
    const frameStore = frameStoreRef.current;
    if (!el || !frameStore) return;

    // Remount cleanly per workspace context so no stale canvas state carries across workspaces
    el.dataset.workspaceId = workspaceId ?? '';

    const controller = new PhaserOfficeController({
      frameStore,
      layout: DEFAULT_OFFICE_MAP_LAYOUT,
    });
    controllerRef.current = controller;

    let active = true;
    void controller.mount(el, { targetFps, paused: pausedRef.current }).catch((err: unknown) => {
      if (active) {
        setMountError(err instanceof Error ? err.message : 'Failed to mount Phaser office');
      }
    });

    const onVisibilityChange = () => {
      controller.setPaused(pausedRef.current || document.visibilityState === 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      controller.unmount();
      controllerRef.current = null;
    };
  }, [workspaceId, targetFps]);

  useEffect(() => {
    controllerRef.current?.setPaused(
      paused || (typeof document !== 'undefined' && document.visibilityState === 'hidden'),
    );
  }, [paused]);

  useEffect(() => {
    frameStoreRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    const frameStore = frameStoreRef.current;
    if (!frameStore || !officeServerUrl || !officeId || !accessToken) {
      setMultiplayerStatus('local_preview');
      return;
    }
    const client = connectOfficeMultiplayerClient({
      serverUrl: officeServerUrl,
      officeId,
      token: accessToken,
      frameStore,
    });
    const onConnect = () => setMultiplayerStatus('connected');
    const onDisconnect = () => setMultiplayerStatus('offline');
    client.socket.on('connect', onConnect);
    client.socket.on('disconnect', onDisconnect);
    client.socket.on('connect_error', onDisconnect);
    return () => {
      client.socket.off('connect', onConnect);
      client.socket.off('disconnect', onDisconnect);
      client.socket.off('connect_error', onDisconnect);
      client.disconnect();
    };
  }, [officeServerUrl, officeId, accessToken]);

  const handlePresetChange = (preset: AvatarPreset) => {
    const office = officeStateRef.current;
    if (!office || !selectedAgentId) return;
    office.setAgentAvatar(selectedAgentId, preset);
    setAgents(office.listAgents());
  };

  const selectedAgent = agents.find((a) => a.agentId === selectedAgentId) ?? null;

  return (
    <div className="ew-office-canvas-wrap">
      <div className="ew-office-toolbar">
        <label className="ew-inline-toggle">
          <input
            type="checkbox"
            checked={reducedMotion}
            onChange={(e) => setReducedMotion(e.target.checked)}
          />
          <span>Reduced Motion</span>
        </label>

        <label className="ew-inline-toggle">
          <span>Render Budget:</span>
          <select
            className="ew-select"
            value={targetFps}
            onChange={(e) => setTargetFps(Number(e.target.value) === 30 ? 30 : 60)}
          >
            <option value={60}>Desktop 60 FPS</option>
            <option value={30}>Economy 30 FPS</option>
          </select>
        </label>

        <label className="ew-inline-toggle">
          <span>Avatar Preset:</span>
          <select
            className="ew-select"
            value={selectedAgent?.avatar.presetId ?? ''}
            disabled={!selectedAgent}
            onChange={(e) => {
              const found = AVATAR_PRESETS.find((p) => p.presetId === e.target.value);
              if (found) handlePresetChange(found);
            }}
          >
            {AVATAR_PRESETS.map((preset) => (
              <option key={preset.presetId} value={preset.presetId}>
                {preset.label} ({preset.roleHint})
              </option>
            ))}
          </select>
        </label>
        <span className="ew-badge" data-testid="office-multiplayer-status">
          Office Sync:{' '}
          {multiplayerStatus === 'connected'
            ? 'Live (Socket.IO)'
            : multiplayerStatus === 'offline'
              ? 'Offline'
              : 'Local Preview'}
        </span>
      </div>

      {runnerTaskId ? (
        <section className="ew-file-header" aria-label="Local Runner activity">
          <div role="status">
            <strong>Local Runner</strong> · Task {runnerTaskId.slice(0, 8)}{' '}
            {runnerStatus ? (
              <>
                · Task {runnerStatus.taskState} · Run {runnerStatus.run?.state ?? 'not started'}
              </>
            ) : (
              <>· {runnerStatus === null ? 'Status unavailable' : 'Syncing status…'}</>
            )}
          </div>
          <a className="ew-tab" href="#task-execution">
            View run controls
          </a>
        </section>
      ) : null}

      {mountError ? (
        <div role="alert" className="ew-alert ew-alert-error">
          {mountError}
        </div>
      ) : null}

      <div
        ref={containerRef}
        className="ew-phaser-host"
        role="img"
        aria-label="2D Pixel Virtual Office Canvas (cosmetic visual view; use direct navigation buttons for accessible controls)"
      />

      {activityProjectId && activityStatus !== 'live' ? (
        <div className="ew-file-header">
          <span role="status">
            {activityStatus === 'syncing' ? 'Syncing desk activity…' : 'Desk activity unavailable'}
          </span>
          {activityStatus === 'unavailable' ? (
            <button
              type="button"
              className="ew-tab"
              onClick={() => setActivityRefresh((value) => value + 1)}
            >
              Refresh desk activity
            </button>
          ) : null}
        </div>
      ) : null}
      <section className="ew-role-grid" aria-label="Department and Agent State Inspector">
        {agents.map((agent) => (
          <div key={agent.agentId} className="ew-office-desk">
            <button
              type="button"
              aria-pressed={agent.agentId === selectedAgentId}
              className={
                agent.agentId === selectedAgentId ? 'ew-role-card ew-item-active' : 'ew-role-card'
              }
              onClick={() => {
                officeStateRef.current?.selectAgent(agent.agentId);
                setSelectedAgentId(agent.agentId);
              }}
            >
              <strong>{agent.displayName}</strong>
              <span className="ew-muted">{agent.departmentId}</span>
              <span className="ew-muted">
                {agent.run
                  ? `Task ${agent.run.taskState} · Run ${agent.run.runState}`
                  : activityProjectId && activityStatus === 'live'
                    ? 'No assigned run'
                    : 'No live activity'}
              </span>
            </button>
            {agent.run?.pendingApproval && agent.run.approvalId && onOpenApproval ? (
              <button
                type="button"
                className="ew-tab"
                aria-label={`Needs approval for ${agent.displayName}`}
                onClick={() => {
                  const run = agent.run;
                  if (run?.approvalId)
                    onOpenApproval({
                      id: run.approvalId,
                      taskId: run.taskId,
                      revision: run.revision,
                    });
                }}
              >
                Needs approval
              </button>
            ) : null}
          </div>
        ))}
      </section>
      {hasMoreAgents ? <p className="ew-muted">Showing active and recent agent desks.</p> : null}

      {selectedAgent ? (
        <div className="ew-file-header">
          <span>
            <strong>{selectedAgent.displayName}</strong>
            {selectedAgent.run
              ? ` · Task ${selectedAgent.run.taskId.slice(0, 8)} · Rev ${selectedAgent.revision}`
              : ''}
          </span>
          {onOpenLinkedTask && selectedAgent.taskId ? (
            <button
              type="button"
              className="ew-primary-btn"
              onClick={() => onOpenLinkedTask(selectedAgent.taskId)}
            >
              Open linked task
            </button>
          ) : null}
        </div>
      ) : null}

      <p className="ew-muted">
        Assets: {OFFICE_ASSET_MANIFEST.length} Project-Original-MIT procedural packs · MVP
        customization: {MVP_OFFICE_CUSTOMIZATION_SCOPE.cosmeticLayoutOnly ? 'cosmetic-only' : ''}{' '}
        (never alters permissions or task identity).
      </p>
    </div>
  );
}
