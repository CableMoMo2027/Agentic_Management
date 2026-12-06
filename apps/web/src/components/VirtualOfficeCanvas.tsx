'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AVATAR_PRESETS,
  type AvatarPreset,
  DEFAULT_OFFICE_MAP_LAYOUT,
  OFFICE_ASSET_MANIFEST,
} from '../office/asset-manifest.js';
import { OfficeFrameStateStore } from '../office/frame-state.js';
import { PhaserOfficeController } from '../office/phaser-office-controller.js';

export interface VirtualOfficeCanvasProps {
  readonly paused: boolean;
  readonly workspaceId: string | null;
}

const DEFAULT_ENTITIES = [
  { entityId: 'owner-1', displayName: 'Owner (You)', presetIdx: 0, status: 'working' as const },
  {
    entityId: 'agent-pm',
    displayName: 'Project Manager',
    presetIdx: 3,
    status: 'waiting' as const,
  },
  { entityId: 'agent-tl', displayName: 'Tech Lead', presetIdx: 0, status: 'review' as const },
  { entityId: 'agent-be', displayName: 'Backend Dev', presetIdx: 1, status: 'working' as const },
  { entityId: 'agent-fe', displayName: 'Frontend Dev', presetIdx: 2, status: 'delivered' as const },
  { entityId: 'agent-qa', displayName: 'QA Engineer', presetIdx: 4, status: 'idle' as const },
] as const;

export function VirtualOfficeCanvas({ paused, workspaceId }: VirtualOfficeCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Isolated non-authoritative frame store kept in a ref so 30/60 FPS ticks never churn React
  const frameStoreRef = useRef<OfficeFrameStateStore | null>(null);
  const controllerRef = useRef<PhaserOfficeController | null>(null);
  const pausedRef = useRef<boolean>(paused);
  pausedRef.current = paused;

  const [reducedMotion, setReducedMotion] = useState(false);
  const [targetFps, setTargetFps] = useState<30 | 60>(60);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    AVATAR_PRESETS[0]?.presetId ?? 'architect-slate',
  );
  const [mountError, setMountError] = useState<string | null>(null);

  if (!frameStoreRef.current) {
    const store = new OfficeFrameStateStore();
    const tilePx = DEFAULT_OFFICE_MAP_LAYOUT.tileSizePx * DEFAULT_OFFICE_MAP_LAYOUT.renderScale;
    DEFAULT_ENTITIES.forEach((entry, index) => {
      const spawn =
        DEFAULT_OFFICE_MAP_LAYOUT.spawnPoints[index] ?? DEFAULT_OFFICE_MAP_LAYOUT.spawnPoints[0];
      const preset = AVATAR_PRESETS[entry.presetIdx] ?? AVATAR_PRESETS[0];
      if (spawn && preset) {
        store.upsertEntity({
          entityId: entry.entityId,
          displayName: entry.displayName,
          avatar: preset,
          status: entry.status,
          x: (spawn.tileX + 0.5) * tilePx,
          y: (spawn.tileY + 0.5) * tilePx,
        });
      }
    });
    frameStoreRef.current = store;
  }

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

  const handlePresetChange = (preset: AvatarPreset) => {
    setSelectedPresetId(preset.presetId);
    const frameStore = frameStoreRef.current;
    const existing = frameStore?.getEntity('owner-1');
    if (frameStore && existing) {
      frameStore.upsertEntity({
        entityId: 'owner-1',
        displayName: existing.displayName,
        avatar: preset,
        status: existing.status,
        x: existing.x,
        y: existing.y,
        facing: existing.facing,
      });
    }
  };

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
      </div>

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

      <p className="ew-muted">
        Assets: {OFFICE_ASSET_MANIFEST.length} Project-Original-MIT procedural packs · Frame state
        is non-authoritative and isolated from React state.
      </p>
    </div>
  );
}
