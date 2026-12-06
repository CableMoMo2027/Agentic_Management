import {
  type AvatarStatusKind,
  formatAvatarNameTag,
  type ModularAvatarConfig,
  type ReadableNameTag,
  type SpriteDirection,
} from './asset-manifest.js';

export interface OfficeEntityFrameState {
  readonly entityId: string;
  readonly displayName: string;
  avatar: ModularAvatarConfig;
  status: AvatarStatusKind;
  nameTag: ReadableNameTag;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  facing: SpriteDirection;
  animFrame: number;
  bobOffsetPx: number;
}

export interface OfficeFrameTelemetry {
  readonly authoritative: false;
  readonly tickCount: number;
  readonly lastDeltaMs: number;
  readonly fpsEstimate: number;
  readonly targetFps: 30 | 60;
  readonly reducedMotion: boolean;
  readonly paused: boolean;
  readonly entityCount: number;
}

/**
 * Isolated, non-authoritative frame state store for the 2D Phaser world (`P05-01`).
 *
 * Intentionally NOT stored in React state or Zustand so 30/60 FPS updates never trigger
 * React re-renders or mutate authoritative engineering/permission state.
 */
export class OfficeFrameStateStore {
  readonly authoritative = false as const;

  private readonly entities = new Map<string, OfficeEntityFrameState>();
  private tickCount = 0;
  private lastDeltaMs = 0;
  private fpsEstimate = 0;
  private targetFps: 30 | 60 = 60;
  private reducedMotion = false;
  private paused = false;
  private elapsedMs = 0;

  setTargetFps(fps: 30 | 60): void {
    this.targetFps = fps;
  }

  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
    if (enabled) {
      for (const entity of this.entities.values()) {
        entity.x = entity.targetX;
        entity.y = entity.targetY;
        entity.animFrame = 0;
        entity.bobOffsetPx = 0;
      }
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  upsertEntity(input: {
    readonly entityId: string;
    readonly displayName: string;
    readonly avatar: ModularAvatarConfig;
    readonly status: AvatarStatusKind;
    readonly x: number;
    readonly y: number;
    readonly facing?: SpriteDirection;
  }): void {
    const existing = this.entities.get(input.entityId);
    const nameTag = formatAvatarNameTag(input.displayName, input.status);
    if (existing) {
      existing.avatar = input.avatar;
      existing.status = input.status;
      existing.nameTag = nameTag;
      existing.targetX = input.x;
      existing.targetY = input.y;
      if (this.reducedMotion) {
        existing.x = input.x;
        existing.y = input.y;
        existing.animFrame = 0;
        existing.bobOffsetPx = 0;
      }
      if (input.facing) {
        existing.facing = input.facing;
      }
      return;
    }

    this.entities.set(input.entityId, {
      entityId: input.entityId,
      displayName: input.displayName,
      avatar: input.avatar,
      status: input.status,
      nameTag,
      x: input.x,
      y: input.y,
      targetX: input.x,
      targetY: input.y,
      facing: input.facing ?? 'down',
      animFrame: 0,
      bobOffsetPx: 0,
    });
  }

  removeEntity(entityId: string): void {
    this.entities.delete(entityId);
  }

  clearEntities(): void {
    this.entities.clear();
  }

  getEntity(entityId: string): Readonly<OfficeEntityFrameState> | undefined {
    return this.entities.get(entityId);
  }

  listEntities(): readonly Readonly<OfficeEntityFrameState>[] {
    return Array.from(this.entities.values());
  }

  /**
   * Advances non-authoritative visual interpolation by `deltaMs`.
   * No-ops cleanly when paused so offscreen/Engineering-Focus mode consumes zero update work.
   */
  step(deltaMs: number): void {
    if (this.paused) {
      return;
    }

    const clampedDelta = Math.max(0, Math.min(deltaMs, 100));
    this.tickCount += 1;
    this.lastDeltaMs = clampedDelta;
    this.elapsedMs += clampedDelta;
    if (clampedDelta > 0) {
      const instantFps = 1000 / clampedDelta;
      this.fpsEstimate =
        this.fpsEstimate === 0 ? instantFps : this.fpsEstimate * 0.85 + instantFps * 0.15;
    }

    const lerpFactor = Math.min(1, clampedDelta / 120);
    for (const entity of this.entities.values()) {
      const dx = entity.targetX - entity.x;
      const dy = entity.targetY - entity.y;
      const moving = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5;

      if (this.reducedMotion) {
        entity.x = entity.targetX;
        entity.y = entity.targetY;
        entity.animFrame = 0;
        entity.bobOffsetPx = 0;
        continue;
      }

      if (moving) {
        entity.x += dx * lerpFactor;
        entity.y += dy * lerpFactor;
        if (Math.abs(dx) >= Math.abs(dy)) {
          entity.facing = dx >= 0 ? 'right' : 'left';
        } else {
          entity.facing = dy >= 0 ? 'down' : 'up';
        }
        entity.animFrame = Math.floor(this.elapsedMs / 160) % 4;
        entity.bobOffsetPx = entity.animFrame % 2 === 1 ? -1 : 0;
      } else {
        entity.x = entity.targetX;
        entity.y = entity.targetY;
        entity.animFrame = 0;
        // Subtle cosmetic idle breathing only when not reducedMotion
        entity.bobOffsetPx =
          entity.status === 'working' ? (Math.floor(this.elapsedMs / 400) % 2 === 0 ? 0 : -1) : 0;
      }
    }
  }

  getTelemetry(): OfficeFrameTelemetry {
    return {
      authoritative: this.authoritative,
      tickCount: this.tickCount,
      lastDeltaMs: this.lastDeltaMs,
      fpsEstimate: Math.round(this.fpsEstimate * 10) / 10,
      targetFps: this.targetFps,
      reducedMotion: this.reducedMotion,
      paused: this.paused,
      entityCount: this.entities.size,
    };
  }
}
