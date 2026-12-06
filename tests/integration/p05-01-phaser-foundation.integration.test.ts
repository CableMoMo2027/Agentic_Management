import { describe, expect, it } from 'vitest';
import {
  AVATAR_PRESETS,
  browserPhaserAdapter,
  DEFAULT_OFFICE_MAP_LAYOUT,
  formatAvatarNameTag,
  OFFICE_ASSET_MANIFEST,
  OfficeFrameStateStore,
  type PhaserGameHandle,
  PhaserOfficeController,
  type PhaserRuntimeAdapter,
  useWorkspaceEditorStore,
  validateModularAvatarConfig,
  validateOfficeMapLayout,
} from '../../apps/web/src/index.js';

function createDeterministicPhaserAdapter(options?: { readonly delayMs?: number }) {
  const handles: Array<{
    readonly id: string;
    sleeping: boolean;
    destroyed: boolean;
    sleepCalls: number;
    wakeCalls: number;
  }> = [];

  const adapter: PhaserRuntimeAdapter = {
    async createGame(mountOptions): Promise<PhaserGameHandle> {
      if (options?.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      const record = {
        id: `test-handle-${handles.length + 1}`,
        sleeping: mountOptions.paused,
        destroyed: false,
        sleepCalls: 0,
        wakeCalls: 0,
      };
      handles.push(record);
      return {
        id: record.id,
        sleep() {
          record.sleeping = true;
          record.sleepCalls += 1;
        },
        wake() {
          record.sleeping = false;
          record.wakeCalls += 1;
        },
        destroy() {
          record.destroyed = true;
          record.sleeping = true;
        },
        isSleeping() {
          return record.sleeping;
        },
      };
    },
  };

  return { adapter, handles };
}

describe('P05-01: Shared Phaser foundation (client-only lifecycle, isolated frame state, assets)', () => {
  it('mounts/unmounts without duplicate loops, cancels stale async mounts, and pauses/resumes cleanly (PERF-09)', async () => {
    const frameStore = new OfficeFrameStateStore();
    const { adapter, handles } = createDeterministicPhaserAdapter({ delayMs: 15 });
    const controller = new PhaserOfficeController({
      frameStore,
      layout: DEFAULT_OFFICE_MAP_LAYOUT,
      adapter,
    });

    const fakeParent: object = {};

    // Rapid double-mount (simulates React StrictMode mount -> unmount -> mount race)
    const firstMount = controller.mount(fakeParent, { targetFps: 60, paused: false });
    controller.unmount();
    const secondMount = controller.mount(fakeParent, { targetFps: 30, paused: false });
    await Promise.all([firstMount, secondMount]);

    const aliveHandles = handles.filter((h) => !h.destroyed);
    expect(aliveHandles).toHaveLength(1);
    expect(controller.getMetrics().activeHandleCount).toBe(1);
    expect(controller.getMetrics().destroyedCount).toBe(1);

    // Pause puts Phaser loop to sleep and halts frame store stepping
    controller.setPaused(true);
    expect(aliveHandles[0]?.sleeping).toBe(true);
    const beforeTicks = frameStore.getTelemetry().tickCount;
    frameStore.step(16.67);
    expect(frameStore.getTelemetry().tickCount).toBe(beforeTicks);

    // Resume wakes Phaser loop and allows stepping
    controller.setPaused(false);
    expect(aliveHandles[0]?.sleeping).toBe(false);
    frameStore.step(16.67);
    expect(frameStore.getTelemetry().tickCount).toBe(beforeTicks + 1);

    // Final unmount leaves zero active handles
    controller.unmount();
    expect(handles.every((h) => h.destroyed)).toBe(true);
    expect(controller.getMetrics().activeHandleCount).toBe(0);
  });

  it('keeps frame state non-authoritative and completely isolated from global React/Zustand churn', () => {
    const frameStore = new OfficeFrameStateStore();
    const preset = AVATAR_PRESETS[0];
    expect(preset).toBeDefined();
    if (!preset) return;

    frameStore.upsertEntity({
      entityId: 'agent-be',
      displayName: 'Backend Dev',
      avatar: preset,
      status: 'working',
      x: 100,
      y: 100,
    });
    // Move target across the room
    frameStore.upsertEntity({
      entityId: 'agent-be',
      displayName: 'Backend Dev',
      avatar: preset,
      status: 'working',
      x: 260,
      y: 180,
    });

    let reactStoreNotifications = 0;
    const unsubscribe = useWorkspaceEditorStore.subscribe(() => {
      reactStoreNotifications += 1;
    });

    try {
      for (let i = 0; i < 120; i += 1) {
        frameStore.step(16.67);
      }
    } finally {
      unsubscribe();
    }

    expect(reactStoreNotifications).toBe(0);
    expect(frameStore.authoritative).toBe(false);
    const telemetry = frameStore.getTelemetry();
    expect(telemetry.authoritative).toBe(false);
    expect(telemetry.tickCount).toBe(120);
    expect(telemetry.fpsEstimate).toBeGreaterThan(50);

    const entity = frameStore.getEntity('agent-be');
    expect(entity?.x).toBeCloseTo(260, 0);
    expect(entity?.y).toBeCloseTo(180, 0);
  });

  it('supports reduced-motion mode without continuous bobbing or interpolation', () => {
    const frameStore = new OfficeFrameStateStore();
    const preset = AVATAR_PRESETS[1];
    if (!preset) throw new Error('Missing preset');

    frameStore.setReducedMotion(true);
    frameStore.upsertEntity({
      entityId: 'owner-1',
      displayName: 'Owner',
      avatar: preset,
      status: 'working',
      x: 64,
      y: 64,
    });
    frameStore.upsertEntity({
      entityId: 'owner-1',
      displayName: 'Owner',
      avatar: preset,
      status: 'working',
      x: 320,
      y: 224,
    });

    // Snaps immediately with zero animation/bob offset
    const entity = frameStore.getEntity('owner-1');
    expect(entity?.x).toBe(320);
    expect(entity?.y).toBe(224);
    expect(entity?.animFrame).toBe(0);
    expect(entity?.bobOffsetPx).toBe(0);

    frameStore.step(16.67);
    expect(frameStore.getEntity('owner-1')?.bobOffsetPx).toBe(0);
  });

  it('records licensed asset provenance, validates modular avatars, readable name tags, and map layout', () => {
    expect(OFFICE_ASSET_MANIFEST.length).toBeGreaterThanOrEqual(3);
    for (const asset of OFFICE_ASSET_MANIFEST) {
      expect(asset.license).toBe('Project-Original-MIT');
      expect(asset.derivedFromReferenceVideo).toBe(false);
    }

    expect(AVATAR_PRESETS.length).toBeGreaterThanOrEqual(6);
    for (const preset of AVATAR_PRESETS) {
      expect(validateModularAvatarConfig(preset)).toEqual({ valid: true });
    }

    const invalidAvatar = validateModularAvatarConfig({
      presetId: '',
      baseTone: 'light',
      hairStyle: 'short',
      hairColor: 'not-a-hex',
      clothingStyle: 'hoodie',
      clothingColor: '#123456',
      accessory: 'none',
    });
    expect(invalidAvatar.valid).toBe(false);

    const tag = formatAvatarNameTag('Tech Lead Reviewer With A Very Long Display Name', 'review');
    expect(tag.formattedLabel).toContain('[◎ REVW]');
    expect(tag.displayName.length).toBeLessThanOrEqual(24);
    expect(tag.minContrastRatio).toBeGreaterThanOrEqual(15);

    expect(validateOfficeMapLayout(DEFAULT_OFFICE_MAP_LAYOUT)).toEqual({ valid: true });

    // Negative test: spawn on blocked tile & private meeting missing privateAcoustic
    const invalidLayout = validateOfficeMapLayout({
      ...DEFAULT_OFFICE_MAP_LAYOUT,
      zones: DEFAULT_OFFICE_MAP_LAYOUT.zones.map((z) =>
        z.kind === 'private_meeting' ? { ...z, privateAcoustic: false } : z,
      ),
      spawnPoints: [{ id: 'bad-spawn', tileX: 4, tileY: 4, zoneId: 'zone-open-eng' }],
    });
    expect(invalidLayout.valid).toBe(false);
  });

  it('fails closed when attempting to mount browserPhaserAdapter during Node.js SSR', async () => {
    const frameStore = new OfficeFrameStateStore();
    await expect(
      browserPhaserAdapter.createGame({
        parent: {},
        layout: DEFAULT_OFFICE_MAP_LAYOUT,
        frameStore,
        targetFps: 60,
        paused: false,
      }),
    ).rejects.toThrow(/browser environment/i);
  });
});
