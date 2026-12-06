export type RenderBudgetMode = 'desktop_60' | 'economy_30' | 'offscreen_paused';

export interface RenderBudgetTransition {
  readonly from: RenderBudgetMode;
  readonly to: RenderBudgetMode;
  readonly reason: string;
  readonly sampleIndex: number;
}

export interface AdaptiveRenderReport {
  readonly mode: RenderBudgetMode;
  readonly targetFps: 0 | 30 | 60;
  readonly sampleCount: number;
  readonly droppedFrames: number;
  readonly p50FrameMs: number;
  readonly p95FrameMs: number;
  readonly transitions: readonly RenderBudgetTransition[];
}

export interface AdaptiveRenderOptions {
  readonly initialMode?: 'desktop_60' | 'economy_30';
  /** Consecutive slow frames (> stepDownFrameMs) required before stepping 60 -> 30 FPS. */
  readonly stepDownStreak?: number;
  /** Consecutive fast frames (< stepUpFrameMs) required before stepping 30 -> 60 FPS (hysteresis). */
  readonly stepUpStreak?: number;
  readonly stepDownFrameMs?: number;
  readonly stepUpFrameMs?: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

/**
 * Adaptive 30/60 FPS & offscreen render budget controller (`PERF-05`, Decision 068).
 *
 * Applies hysteresis (`stepDownStreak` vs `stepUpStreak` with deadband between `stepUpFrameMs`
 * and `stepDownFrameMs`) to prevent rapid oscillation between Desktop 60 FPS and Economy 30 FPS,
 * and transitions cleanly to `offscreen_paused` (`0 FPS`) when hidden or in Engineering Focus.
 */
export class AdaptiveRenderBudgetController {
  private mode: RenderBudgetMode;
  private modeBeforePause: 'desktop_60' | 'economy_30';
  private readonly stepDownStreak: number;
  private readonly stepUpStreak: number;
  private readonly stepDownFrameMs: number;
  private readonly stepUpFrameMs: number;

  private readonly frameSamples: number[] = [];
  private readonly transitions: RenderBudgetTransition[] = [];
  private slowStreak = 0;
  private fastStreak = 0;
  private droppedFrames = 0;
  private totalSamples = 0;

  constructor(options?: AdaptiveRenderOptions) {
    const initial = options?.initialMode ?? 'desktop_60';
    this.mode = initial;
    this.modeBeforePause = initial;
    this.stepDownStreak = options?.stepDownStreak ?? 5;
    this.stepUpStreak = options?.stepUpStreak ?? 8;
    this.stepDownFrameMs = options?.stepDownFrameMs ?? 22;
    this.stepUpFrameMs = options?.stepUpFrameMs ?? 14;
  }

  getTargetFps(): 0 | 30 | 60 {
    if (this.mode === 'offscreen_paused') return 0;
    return this.mode === 'desktop_60' ? 60 : 30;
  }

  setOffscreenPaused(paused: boolean, reason = 'visibility_or_engineering_focus'): void {
    if (paused && this.mode !== 'offscreen_paused') {
      this.modeBeforePause = this.mode;
      this.recordTransition('offscreen_paused', reason);
      this.slowStreak = 0;
      this.fastStreak = 0;
    } else if (!paused && this.mode === 'offscreen_paused') {
      this.recordTransition(this.modeBeforePause, 'resumed_visible');
      this.slowStreak = 0;
      this.fastStreak = 0;
    }
  }

  recordFrame(frameDurationMs: number): RenderBudgetMode {
    if (this.mode === 'offscreen_paused') {
      return this.mode;
    }

    const clamped = Math.max(0, frameDurationMs);
    this.totalSamples += 1;
    this.frameSamples.push(clamped);
    if (this.frameSamples.length > 240) {
      this.frameSamples.shift();
    }

    const budgetMs = this.mode === 'desktop_60' ? 16.67 : 33.33;
    if (clamped > budgetMs * 1.2) {
      this.droppedFrames += 1;
    }

    if (this.mode === 'desktop_60') {
      if (clamped > this.stepDownFrameMs) {
        this.slowStreak += 1;
        this.fastStreak = 0;
        if (this.slowStreak >= this.stepDownStreak) {
          this.recordTransition('economy_30', 'sustained_frame_budget_exceeded');
          this.slowStreak = 0;
        }
      } else {
        this.slowStreak = 0;
      }
    } else if (this.mode === 'economy_30') {
      if (clamped < this.stepUpFrameMs) {
        this.fastStreak += 1;
        this.slowStreak = 0;
        if (this.fastStreak >= this.stepUpStreak) {
          this.recordTransition('desktop_60', 'sustained_headroom_recovered');
          this.fastStreak = 0;
        }
      } else {
        this.fastStreak = 0;
      }
    }

    return this.mode;
  }

  getReport(): AdaptiveRenderReport {
    const sorted = [...this.frameSamples].sort((a, b) => a - b);
    return {
      mode: this.mode,
      targetFps: this.getTargetFps(),
      sampleCount: this.totalSamples,
      droppedFrames: this.droppedFrames,
      p50FrameMs: percentile(sorted, 50),
      p95FrameMs: percentile(sorted, 95),
      transitions: [...this.transitions],
    };
  }

  private recordTransition(nextMode: RenderBudgetMode, reason: string): void {
    if (this.mode === nextMode) return;
    this.transitions.push({
      from: this.mode,
      to: nextMode,
      reason,
      sampleIndex: this.totalSamples,
    });
    this.mode = nextMode;
  }
}
