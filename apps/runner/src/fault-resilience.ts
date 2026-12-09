import { spawnSync } from 'node:child_process';
import {
  type DbActorContext,
  type EngDatabase,
  eq,
  runnerLeases,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import { sandboxDockerEnvironment } from './docker-sandbox.js';
import { RunnerProblemError } from './errors.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly nowMs?: () => number;
}

interface ScopeBreakerEntry {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number;
  halfOpenInFlight: boolean;
}

/**
 * Per-scope (`provider:account:operation`) circuit breaker (`REC-01`, `ERROR_HANDLING.md`).
 * - `closed` -> `open` after `failureThreshold` consecutive transient failures.
 * - `open` -> `half_open` after `cooldownMs` on monotonic clock.
 * - `half_open` allows a single probe; success closes, failure reopens immediately.
 * Never triggers unauthorized provider fallback.
 */
export class ScopedCircuitBreaker {
  private readonly scopes = new Map<string, ScopeBreakerEntry>();
  private readonly nowMs: () => number;

  constructor(private readonly config: CircuitBreakerConfig) {
    this.nowMs = config.nowMs ?? (() => performance.now());
  }

  getState(scopeKey: string): CircuitState {
    const entry = this.scopes.get(scopeKey);
    if (!entry) return 'closed';
    if (entry.state === 'open' && this.nowMs() - entry.openedAtMs >= this.config.cooldownMs) {
      return 'half_open';
    }
    return entry.state;
  }

  async execute<T>(scopeKey: string, operation: () => Promise<T>): Promise<T> {
    let entry = this.scopes.get(scopeKey);
    if (!entry) {
      entry = {
        state: 'closed',
        consecutiveFailures: 0,
        openedAtMs: 0,
        halfOpenInFlight: false,
      };
      this.scopes.set(scopeKey, entry);
    }

    const now = this.nowMs();
    if (entry.state === 'open') {
      const elapsed = now - entry.openedAtMs;
      if (elapsed < this.config.cooldownMs) {
        const retryAfterSec = Math.max(1, Math.ceil((this.config.cooldownMs - elapsed) / 1000));
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:circuit-open',
          title: `Circuit breaker is open for scope '${scopeKey}'`,
          status: 503,
          category: 'transient',
          code: 'CIRCUIT_OPEN',
          retriable: true,
          retryAfter: retryAfterSec,
        });
      }
      entry.state = 'half_open';
      entry.halfOpenInFlight = false;
    }

    if (entry.state === 'half_open') {
      if (entry.halfOpenInFlight) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:circuit-half-open-busy',
          title: `Circuit breaker half-open probe already in flight for '${scopeKey}'`,
          status: 503,
          category: 'transient',
          code: 'CIRCUIT_OPEN',
          retriable: true,
          retryAfter: 1,
        });
      }
      entry.halfOpenInFlight = true;
    }

    try {
      const result = await operation();
      entry.state = 'closed';
      entry.consecutiveFailures = 0;
      entry.halfOpenInFlight = false;
      return result;
    } catch (error) {
      entry.halfOpenInFlight = false;
      const isTransient =
        !(error instanceof RunnerProblemError) || error.problem.category === 'transient';

      if (isTransient) {
        entry.consecutiveFailures += 1;
        if (
          entry.state === 'half_open' ||
          entry.consecutiveFailures >= this.config.failureThreshold
        ) {
          entry.state = 'open';
          entry.openedAtMs = this.nowMs();
        }
      }
      throw error;
    }
  }
}

export interface CoordinatedRetryOptions<T> {
  readonly scopeKey: string;
  readonly breaker: ScopedCircuitBreaker;
  readonly maxRetries: number;
  readonly totalDeadlineMs: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly nowMs?: () => number;
  readonly sleepMs?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly operation: (attempt: number) => Promise<T>;
}

/**
 * Coordinates retries across SDK/runner layers without nested retry multiplication (`REC-01`):
 * - Honors `RunnerProblemError.problem.retryAfter` (pauses with `429 RETRY_AFTER_EXCEEDS_DEADLINE`
 *   if `Retry-After` exceeds remaining deadline instead of shortening the wait).
 * - Feeds every transient failure into `ScopedCircuitBreaker`.
 */
export async function executeWithCoordinatedRetry<T>(
  options: CoordinatedRetryOptions<T>,
): Promise<{ readonly value: T; readonly attempts: number }> {
  const nowMs = options.nowMs ?? (() => performance.now());
  const baseBackoffMs = options.baseBackoffMs ?? 100;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const startMs = nowMs();

  const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(
          new RunnerProblemError({
            type: 'urn:agentic:problem:cancelled',
            title: 'Retry wait aborted',
            status: 499,
            category: 'permanent',
            code: 'RUN_CANCELLED',
            retriable: false,
          }),
        );
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        rejectPromise(
          new RunnerProblemError({
            type: 'urn:agentic:problem:cancelled',
            title: 'Retry wait aborted',
            status: 499,
            category: 'permanent',
            code: 'RUN_CANCELLED',
            retriable: false,
          }),
        );
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolvePromise();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });

  const sleep = options.sleepMs ?? defaultSleep;

  for (let attempt = 1; attempt <= options.maxRetries + 1; attempt += 1) {
    try {
      const value = await options.breaker.execute(options.scopeKey, () =>
        options.operation(attempt),
      );
      return { value, attempts: attempt };
    } catch (error) {
      if (error instanceof RunnerProblemError && !error.problem.retriable) {
        throw error;
      }
      if (error instanceof RunnerProblemError && error.problem.code === 'CIRCUIT_OPEN') {
        throw error;
      }
      if (attempt > options.maxRetries) {
        throw error;
      }

      const elapsedMs = nowMs() - startMs;
      const remainingMs = options.totalDeadlineMs - elapsedMs;
      const retryAfterMs =
        error instanceof RunnerProblemError && error.problem.retryAfter !== undefined
          ? error.problem.retryAfter * 1000
          : null;

      if (retryAfterMs !== null && retryAfterMs > remainingMs) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:retry-after-exceeds-deadline',
          title:
            'Provider Retry-After exceeds remaining deadline; pausing instead of shortening wait',
          status: 429,
          category: 'transient',
          code: 'RETRY_AFTER_EXCEEDS_DEADLINE',
          retriable: true,
          retryAfter: Math.ceil(retryAfterMs / 1000),
        });
      }

      const backoffMs = retryAfterMs ?? Math.min(maxBackoffMs, baseBackoffMs * 2 ** (attempt - 1));
      if (backoffMs > remainingMs) {
        throw error;
      }
      await sleep(backoffMs, options.signal);
    }
  }

  throw new Error('Unreachable retry termination');
}

export interface HostSleepGuardConfig {
  readonly heartbeatIntervalMs: number;
  readonly maxClockSkewMs?: number;
  readonly wallClockMs?: () => number;
  readonly monotonicClockMs?: () => number;
}

/**
 * Host-sleep and wall-clock jump watchdog (`REC-10`, `RECOVERY_PROTOCOL.md`).
 * Detects host hibernation or wall-clock jumps exceeding the heartbeat threshold,
 * pauses scheduling, and requires explicit PostgreSQL `now()` lease revalidation
 * before any new tool effect may execute.
 */
export class HostSleepGuard {
  private readonly wallClockMs: () => number;
  private readonly monotonicClockMs: () => number;
  private readonly maxClockSkewMs: number;
  private lastWallMs: number;
  private lastMonotonicMs: number;
  private pausedForRevalidation = false;
  private pauseReason: string | null = null;

  constructor(private readonly config: HostSleepGuardConfig) {
    this.wallClockMs = config.wallClockMs ?? (() => Date.now());
    this.monotonicClockMs = config.monotonicClockMs ?? (() => performance.now());
    this.maxClockSkewMs = config.maxClockSkewMs ?? config.heartbeatIntervalMs;
    this.lastWallMs = this.wallClockMs();
    this.lastMonotonicMs = this.monotonicClockMs();
  }

  get requiresRevalidation(): boolean {
    return this.pausedForRevalidation;
  }

  get reason(): string | null {
    return this.pauseReason;
  }

  /**
   * Samples wall and monotonic clocks; if wall-clock skew or sleep gap exceeds threshold,
   * latches `requiresRevalidation = true` until `revalidateLeaseAgainstDb` succeeds.
   */
  checkHeartbeat(): { readonly ok: boolean; readonly reason: string | null } {
    const wallNow = this.wallClockMs();
    const monoNow = this.monotonicClockMs();
    const wallDelta = wallNow - this.lastWallMs;
    const monoDelta = monoNow - this.lastMonotonicMs;
    this.lastWallMs = wallNow;
    this.lastMonotonicMs = monoNow;

    const skew = Math.abs(wallDelta - monoDelta);
    if (skew > this.maxClockSkewMs) {
      this.pausedForRevalidation = true;
      this.pauseReason = 'wall_clock_jump_detected';
    } else if (monoDelta > this.config.heartbeatIntervalMs * 2) {
      this.pausedForRevalidation = true;
      this.pauseReason = 'host_sleep_gap_detected';
    }

    return { ok: !this.pausedForRevalidation, reason: this.pauseReason };
  }

  assertReadyForToolEffect(): void {
    this.checkHeartbeat();
    if (this.pausedForRevalidation) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:revalidation-required',
        title: `Execution paused (${this.pauseReason ?? 'clock_anomaly'}); revalidate lease against PostgreSQL now() before next tool effect`,
        status: 409,
        category: 'security',
        code: 'REVALIDATION_REQUIRED_AFTER_CLOCK_JUMP',
        retriable: false,
      });
    }
  }

  /**
   * Revalidates the active runner lease strictly against PostgreSQL server `now()`.
   * Clears the pause latch only if the lease is active and matches `expectedLeaseEpoch`.
   */
  async revalidateLeaseAgainstDb(
    db: EngDatabase,
    actor: DbActorContext,
    projectId: string,
    expectedLeaseEpoch: number,
  ): Promise<{ readonly revalidated: true; readonly epoch: number }> {
    const lease = await withActorTransaction(db, actor, async (tx) => {
      const rows = await tx
        .select({
          epoch: runnerLeases.epoch,
          isActive: sql<boolean>`${runnerLeases.expiresAt} > now()`,
        })
        .from(runnerLeases)
        .where(eq(runnerLeases.projectId, projectId))
        .limit(1);
      return rows[0];
    });

    if (!lease?.isActive || lease.epoch !== expectedLeaseEpoch) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-lease',
        title: 'Lease revalidation against PostgreSQL now() failed (expired or superseded)',
        status: 409,
        category: 'security',
        code: 'STALE_LEASE_EPOCH',
        retriable: false,
      });
    }

    this.pausedForRevalidation = false;
    this.pauseReason = null;
    this.lastWallMs = this.wallClockMs();
    this.lastMonotonicMs = this.monotonicClockMs();
    return { revalidated: true, epoch: lease.epoch };
  }
}

/**
 * Verifies that an ephemeral sandbox container is completely absent after termination (`SB-07`).
 */
export function verifyContainerAbsent(containerName: string, dockerHost?: string): boolean {
  const res = spawnSync(
    'docker',
    [
      ...(dockerHost ? ['--host', dockerHost] : []),
      'ps',
      '-a',
      '-q',
      '--filter',
      `name=^/${containerName}$`,
    ],
    {
      encoding: 'utf8',
      timeout: 3000,
      env: sandboxDockerEnvironment(),
    },
  );
  return res.status === 0 && (res.stdout ?? '').trim() === '';
}
