'use client';

import { useEffect, useRef, useState } from 'react';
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

export interface VirtualOfficeCanvasProps {
  readonly paused: boolean;
  readonly workspaceId: string | null;
  readonly workspaceEpoch: number;
  readonly officeServerUrl?: string | null;
  readonly officeId?: string | null;
  readonly accessToken?: string | null;
  readonly onOpenLinkedTask?: (taskId: string | null) => void;
}

export function VirtualOfficeCanvas({
  paused,
  workspaceId,
  workspaceEpoch,
  officeServerUrl,
  officeId,
  accessToken,
  onOpenLinkedTask,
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
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    AVATAR_PRESETS[0]?.presetId ?? 'architect-slate',
  );
  const [mountError, setMountError] = useState<string | null>(null);
  const [multiplayerStatus, setMultiplayerStatus] = useState<
    'local_preview' | 'connected' | 'offline'
  >('local_preview');
  const [agents, setAgents] = useState<readonly AgentOfficeProjection[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>('agent-be');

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

  useEffect(() => {
    const officeState = officeStateRef.current;
    if (!officeState) return;
    officeState.resetWorkspace(workspaceId ?? 'ws-default', workspaceEpoch);
    setAgents(officeState.listAgents());
    setSelectedAgentId(officeState.getSelectedAgent()?.agentId ?? null);
  }, [workspaceId, workspaceEpoch]);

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
    setSelectedPresetId(preset.presetId);
    const frameStore = frameStoreRef.current;
    const existing = frameStore?.getEntity('agent-be');
    if (frameStore && existing) {
      frameStore.upsertEntity({
        entityId: 'agent-be',
        displayName: existing.displayName,
        avatar: preset,
        status: existing.status,
        x: existing.x,
        y: existing.y,
        facing: existing.facing,
      });
    }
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
            value={selectedPresetId}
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

      {mountError ? (
        <div role="alert" className="ew-alert ew-alert-error">
          {mountError}
          <span className="ew-badge" data-testid="office-multiplayer-status">
            Office Sync:{' '}
            {multiplayerStatus === 'connected'
              ? 'Live (Socket.IO)'
              : multiplayerStatus === 'offline'
                ? 'Offline'
                : 'Local Preview'}
          </span>
        </div>
      ) : null}

      <div
        ref={containerRef}
        className="ew-phaser-host"
        role="img"
        aria-label="2D Pixel Virtual Office Canvas (cosmetic visual view; use direct navigation buttons for accessible controls)"
      />

      <section className="ew-role-grid" aria-label="Department and Agent State Inspector">
        {agents.map((agent) => (
          <button
            key={agent.agentId}
            type="button"
            className={
              agent.agentId === selectedAgentId ? 'ew-role-card ew-item-active' : 'ew-role-card'
            }
            onClick={() => {
              officeStateRef.current?.selectAgent(agent.agentId);
              setSelectedAgentId(agent.agentId);
            }}
          >
            <strong>{agent.displayName}</strong>
            <span className="ew-muted">
              Dept: {agent.departmentId} · {agent.activity}
            </span>
            <span className="ew-muted">
              {agent.taskState ?? 'idle'}
              {agent.source === 'simulated_fixture' ? ' [SIMULATED]' : ''}
            </span>
          </button>
        ))}
      </section>

      {selectedAgent ? (
        <div className="ew-file-header">
          <span>
            Selected: <strong>{selectedAgent.displayName}</strong> ({selectedAgent.role}) · Scope:{' '}
            <code>{selectedAgent.permissionScope}</code> · Rev {selectedAgent.revision}
          </span>
          {onOpenLinkedTask ? (
            <button
              type="button"
              className="ew-primary-btn"
              onClick={() => onOpenLinkedTask(selectedAgent.taskId)}
            >
              Open Linked Panel
            </button>
          ) : null}
          <span className="ew-badge" data-testid="office-multiplayer-status">
            Office Sync:{' '}
            {multiplayerStatus === 'connected'
              ? 'Live (Socket.IO)'
              : multiplayerStatus === 'offline'
                ? 'Offline'
                : 'Local Preview'}
          </span>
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
