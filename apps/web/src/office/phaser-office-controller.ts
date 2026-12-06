import {
  DEFAULT_OFFICE_MAP_LAYOUT,
  type OfficeMapLayout,
  validateOfficeMapLayout,
} from './asset-manifest.js';
import type { OfficeFrameStateStore } from './frame-state.js';

export interface PhaserGameHandle {
  readonly id: string;
  sleep(): void;
  wake(): void;
  destroy(removeCanvas: boolean): void;
  isSleeping(): boolean;
}

export type OfficeCanvasHost = object;

export interface PhaserMountOptions {
  readonly parent: OfficeCanvasHost;
  readonly layout: OfficeMapLayout;
  readonly frameStore: OfficeFrameStateStore;
  readonly targetFps: 30 | 60;
  readonly paused: boolean;
}

export interface PhaserRuntimeAdapter {
  createGame(options: PhaserMountOptions): Promise<PhaserGameHandle>;
}

const ZONE_FILL_COLORS: Record<string, number> = {
  open_workspace: 0x1e293b,
  private_meeting: 0x312e81,
  ai_consultation: 0x0f3d3e,
  lounge: 0x3b2f2f,
};

const BASE_TONE_HEX: Record<string, number> = {
  warm: 0xf1c27d,
  light: 0xffdbac,
  tan: 0xc68642,
  deep: 0x8d5524,
};

function hexToNumber(hex: string): number {
  return Number.parseInt(hex.replace('#', ''), 16);
}

/**
 * Default browser-only Phaser 4 adapter. Dynamically imports `phaser` only on the client
 * so Next.js SSR/hydration never touches `window`, `document`, or WebGL/Canvas globals.
 */
export const browserPhaserAdapter: PhaserRuntimeAdapter = {
  async createGame(options: PhaserMountOptions): Promise<PhaserGameHandle> {
    if (
      typeof globalThis === 'undefined' ||
      !('window' in globalThis) ||
      !('document' in globalThis)
    ) {
      throw new Error('Phaser can only be mounted in a browser environment');
    }

    const PhaserModule = await import('phaser');
    const Phaser = PhaserModule.default ?? PhaserModule;

    const tileDisplayPx = options.layout.tileSizePx * options.layout.renderScale;
    const widthPx = options.layout.widthTiles * tileDisplayPx;
    const heightPx = options.layout.heightTiles * tileDisplayPx;
    const layout = options.layout;
    const frameStore = options.frameStore;

    let sleeping = false;
    const entityVisuals = new Map<
      string,
      {
        container: InstanceType<typeof Phaser.GameObjects.Container>;
        avatarGfx: InstanceType<typeof Phaser.GameObjects.Graphics>;
        label: InstanceType<typeof Phaser.GameObjects.Text>;
        lastLabelText: string;
        lastAvatarKey: string;
      }
    >();

    const drawModularAvatar = (
      avatarGfx: InstanceType<typeof Phaser.GameObjects.Graphics>,
      avatar: ReturnType<OfficeFrameStateStore['listEntities']>[number]['avatar'],
    ): void => {
      avatarGfx.clear();
      // Layered modular pixel avatar: body/clothing -> head/base -> hair -> accessory
      avatarGfx.fillStyle(hexToNumber(avatar.clothingColor), 1);
      avatarGfx.fillRect(-8, -2, 16, 12);

      avatarGfx.fillStyle(BASE_TONE_HEX[avatar.baseTone] ?? 0xffdbac, 1);
      avatarGfx.fillRect(-6, -12, 12, 10);

      avatarGfx.fillStyle(hexToNumber(avatar.hairColor), 1);
      avatarGfx.fillRect(-6, -14, 12, 4);

      if (avatar.accessory === 'glasses') {
        avatarGfx.fillStyle(0x0f172a, 1);
        avatarGfx.fillRect(-5, -8, 4, 2);
        avatarGfx.fillRect(1, -8, 4, 2);
      } else if (avatar.accessory === 'headset') {
        avatarGfx.fillStyle(0x38bdf8, 1);
        avatarGfx.fillRect(-8, -11, 2, 6);
        avatarGfx.fillRect(6, -11, 2, 6);
      } else if (avatar.accessory === 'cap') {
        avatarGfx.fillStyle(0xf59e0b, 1);
        avatarGfx.fillRect(-7, -15, 14, 3);
      }
    };

    class VirtualOfficeScene extends Phaser.Scene {
      constructor() {
        super({ key: 'VirtualOfficeScene' });
      }

      create(): void {
        const gfx = this.add.graphics();
        gfx.fillStyle(0x0b1120, 1);
        gfx.fillRect(0, 0, widthPx, heightPx);

        // Draw zones with crisp pixel borders
        for (const zone of layout.zones) {
          const fill = ZONE_FILL_COLORS[zone.kind] ?? 0x1e293b;
          gfx.fillStyle(fill, 1);
          gfx.fillRect(
            zone.x * tileDisplayPx,
            zone.y * tileDisplayPx,
            zone.width * tileDisplayPx,
            zone.height * tileDisplayPx,
          );
          gfx.lineStyle(2, zone.privateAcoustic ? 0x818cf8 : 0x334155, 1);
          gfx.strokeRect(
            zone.x * tileDisplayPx,
            zone.y * tileDisplayPx,
            zone.width * tileDisplayPx,
            zone.height * tileDisplayPx,
          );

          this.add.text(zone.x * tileDisplayPx + 6, zone.y * tileDisplayPx + 4, zone.name, {
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: '11px',
            color: '#cbd5e1',
            backgroundColor: '#0f172a',
            padding: { x: 4, y: 2 },
          });
        }

        // Draw blocked tiles (walls / desks)
        gfx.fillStyle(0x475569, 1);
        for (const blocked of layout.blockedTiles) {
          gfx.fillRect(
            blocked.x * tileDisplayPx + 2,
            blocked.y * tileDisplayPx + 2,
            tileDisplayPx - 4,
            tileDisplayPx - 4,
          );
        }

        this.syncEntities();
      }

      override update(_time: number, delta: number): void {
        frameStore.step(delta);
        this.syncEntities();
      }

      private syncEntities(): void {
        const current = frameStore.listEntities();
        const activeIds = new Set<string>();

        for (const entity of current) {
          activeIds.add(entity.entityId);
          let visual = entityVisuals.get(entity.entityId);
          const avatarKey = `${entity.avatar.presetId}:${entity.avatar.baseTone}:${entity.avatar.hairStyle}:${entity.avatar.hairColor}:${entity.avatar.clothingStyle}:${entity.avatar.clothingColor}:${entity.avatar.accessory}`;

          if (!visual) {
            const container = this.add.container(entity.x, entity.y);
            const avatarGfx = this.add.graphics();
            drawModularAvatar(avatarGfx, entity.avatar);

            const label = this.add
              .text(0, -26, entity.nameTag.formattedLabel, {
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: '11px',
                color: '#f8fafc',
                backgroundColor: '#0f172a',
                padding: { x: 4, y: 2 },
              })
              .setOrigin(0.5, 0.5);

            container.add([avatarGfx, label]);
            visual = {
              container,
              avatarGfx,
              label,
              lastLabelText: entity.nameTag.formattedLabel,
              lastAvatarKey: avatarKey,
            };
            entityVisuals.set(entity.entityId, visual);
          }

          visual.container.setPosition(
            Math.round(entity.x),
            Math.round(entity.y + entity.bobOffsetPx),
          );
          if (visual.lastAvatarKey !== avatarKey) {
            drawModularAvatar(visual.avatarGfx, entity.avatar);
            visual.lastAvatarKey = avatarKey;
          }
          if (visual.lastLabelText !== entity.nameTag.formattedLabel) {
            visual.label.setText(entity.nameTag.formattedLabel);
            visual.lastLabelText = entity.nameTag.formattedLabel;
          }
        }

        for (const [id, visual] of entityVisuals.entries()) {
          if (!activeIds.has(id)) {
            visual.container.destroy(true);
            entityVisuals.delete(id);
          }
        }
      }
    }

    const game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: options.parent as Exclude<
        NonNullable<ConstructorParameters<typeof Phaser.Game>[0]>['parent'],
        undefined
      >,
      width: widthPx,
      height: heightPx,
      pixelArt: true,
      antialias: false,
      backgroundColor: '#0b1120',
      fps: {
        target: options.targetFps,
        forceSetTimeOut: false,
      },
      scene: [VirtualOfficeScene],
    });

    if (options.paused) {
      game.loop.sleep();
      sleeping = true;
    }

    const handleId = `phaser-game-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return {
      id: handleId,
      sleep() {
        if (!sleeping) {
          game.loop.sleep();
          sleeping = true;
        }
      },
      wake() {
        if (sleeping) {
          game.loop.wake();
          sleeping = false;
        }
      },
      destroy(removeCanvas: boolean) {
        entityVisuals.clear();
        game.destroy(removeCanvas);
        sleeping = true;
      },
      isSleeping() {
        return sleeping;
      },
    };
  },
};

export interface OfficeControllerMetrics {
  readonly mounted: boolean;
  readonly activeHandleCount: number;
  readonly mountGeneration: number;
  readonly paused: boolean;
  readonly destroyedCount: number;
}

/**
 * Manages the Phaser game lifecycle with strict single-loop guarantees across React
 * StrictMode double-mounts, rapid workspace switches, and visibility/focus pauses (`PERF-09`).
 */
export class PhaserOfficeController {
  private readonly adapter: PhaserRuntimeAdapter;
  private readonly frameStore: OfficeFrameStateStore;
  private readonly layout: OfficeMapLayout;

  private activeHandle: PhaserGameHandle | null = null;
  private mountGeneration = 0;
  private paused = false;
  private destroyedCount = 0;

  constructor(options: {
    readonly frameStore: OfficeFrameStateStore;
    readonly layout?: OfficeMapLayout;
    readonly adapter?: PhaserRuntimeAdapter;
  }) {
    const candidateLayout = options.layout ?? DEFAULT_OFFICE_MAP_LAYOUT;
    const validation = validateOfficeMapLayout(candidateLayout);
    if (!validation.valid) {
      throw new Error(`Invalid office map layout: ${validation.errors.join('; ')}`);
    }
    this.frameStore = options.frameStore;
    this.layout = candidateLayout;
    this.adapter = options.adapter ?? browserPhaserAdapter;
  }

  async mount(
    parent: OfficeCanvasHost,
    options?: { readonly targetFps?: 30 | 60; readonly paused?: boolean },
  ): Promise<void> {
    // Destroy any prior handle synchronously before creating a new one (zero duplicate loops)
    this.unmount();

    const generation = ++this.mountGeneration;
    const targetFps = options?.targetFps ?? 60;
    const paused = options?.paused ?? this.paused;
    this.paused = paused;
    this.frameStore.setTargetFps(targetFps);
    this.frameStore.setPaused(paused);

    const handle = await this.adapter.createGame({
      parent,
      layout: this.layout,
      frameStore: this.frameStore,
      targetFps,
      paused,
    });

    // Guard against unmount or newer mount completing while async Phaser import was in flight
    if (generation !== this.mountGeneration) {
      handle.destroy(true);
      this.destroyedCount += 1;
      return;
    }

    this.activeHandle = handle;
    if (this.paused) {
      handle.sleep();
    } else {
      handle.wake();
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.frameStore.setPaused(paused);
    if (!this.activeHandle) {
      return;
    }
    if (paused) {
      this.activeHandle.sleep();
    } else {
      this.activeHandle.wake();
    }
  }

  unmount(): void {
    this.mountGeneration += 1;
    if (this.activeHandle) {
      this.activeHandle.destroy(true);
      this.activeHandle = null;
      this.destroyedCount += 1;
    }
    this.frameStore.setPaused(true);
  }

  getMetrics(): OfficeControllerMetrics {
    return {
      mounted: this.activeHandle !== null,
      activeHandleCount: this.activeHandle ? 1 : 0,
      mountGeneration: this.mountGeneration,
      paused: this.paused,
      destroyedCount: this.destroyedCount,
    };
  }
}
