import { randomUUID } from 'node:crypto';
import { PtyAckRequestSchema } from '@agentic-management/config';
import {
  and,
  approvals,
  type DbActorContext,
  desc,
  type EngDatabase,
  eq,
  evidence,
  reviews,
  withActorTransaction,
} from '@agentic-management/database';
import * as pty from 'node-pty';
import { RunnerProblemError } from './errors.js';
import { resolveScopedPath, sanitizeToolOutput } from './policy-broker.js';

export type PtyInteractiveGrant = 'read_only' | 'write';
export type PtyTransportMode = 'local_direct' | 'remote_relay';
export type PtySessionState = 'open' | 'closed' | 'offline';

export const PTY_HIGH_WATER_BYTES = 64 * 1024;
export const PTY_LOW_WATER_BYTES = 16 * 1024;

export interface OpenScopedPtyOptions {
  readonly taskId: string;
  readonly worktreeRoot: string;
  readonly principalId: string;
  readonly deviceId?: string;
  readonly verifyAuthority?: () => Promise<unknown>;
  readonly interactiveGrant: PtyInteractiveGrant;
  readonly transportMode: PtyTransportMode;
  readonly e2eeVerified?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly highWaterBytes?: number;
  readonly lowWaterBytes?: number;
}

export interface ScopedPtySessionInfo {
  readonly sessionId: string;
  readonly taskId: string;
  readonly interactiveGrant: PtyInteractiveGrant;
  readonly state: PtySessionState;
  readonly exitCode: number | null;
}

export interface ScopedPtyOutputSnapshot {
  readonly sessionId: string;
  readonly state: PtySessionState;
  readonly exitCode: number | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly unackedBytes: number;
  readonly paused: boolean;
}

export interface ScopedPtyAckResult {
  readonly sessionId: string;
  readonly state: PtySessionState;
  readonly bytesConsumed: number;
  readonly unackedBytes: number;
  readonly totalBytesAcked: number;
  readonly paused: boolean;
  readonly resumed: boolean;
  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
  readonly spilledBytes: number;
}

export interface TaskQualityReport {
  readonly taskId: string;
  readonly evidence: readonly {
    readonly id: string;
    readonly revision: number;
    readonly kind: string;
    readonly digest: string;
    readonly passed: boolean;
    readonly createdAt: string;
  }[];
  readonly reviews: readonly {
    readonly id: string;
    readonly reviewerId: string;
    readonly revision: number;
    readonly sourceDigest: string;
    readonly evidenceDigest: string;
    readonly outcome: string;
    readonly findings: Record<string, unknown>;
    readonly createdAt: string;
  }[];
  readonly approvals: readonly {
    readonly id: string;
    readonly approverId: string | null;
    readonly actionDigest: string;
    readonly revision: number;
    readonly state: string;
    readonly expiresAt: string;
    readonly createdAt: string;
  }[];
}

interface ActivePtyRecord {
  readonly sessionId: string;
  readonly taskId: string;
  readonly principalId: string;
  readonly deviceId: string | undefined;
  authorityTimer?: ReturnType<typeof setTimeout>;
  stopping: boolean;
  stopPromise?: Promise<void>;
  readonly interactiveGrant: PtyInteractiveGrant;
  readonly proc: pty.IPty;
  readonly exited: Promise<void>;
  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
  state: PtySessionState;
  exitCode: number | null;
  rawBuffer: string;
  unackedBytes: number;
  totalBytesProduced: number;
  totalBytesAcked: number;
  paused: boolean;
  spilledBytes: number;
}

const MAX_BUFFER_CHARS = 64 * 1024;
const PTY_AUTHORITY_CHECK_MS = 1000;
const PTY_AUTHORITY_TIMEOUT_MS = 2000;
const PTY_SHUTDOWN_TIMEOUT_MS = 5000;

async function withPtyDeadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function buildScrubbedPtyEnv(): Record<string, string> {
  const env: Record<string, string> = {
    TERM: 'xterm-256color',
    NODE_ENV: 'development',
  };
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec']) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Runner-owned scoped local PTY manager (`P04-02`):
 * - Uses real `node-pty` bound strictly to the task's scoped worktree with scrubbed env.
 * - Enforces explicit `interactiveGrant`: `read_only` viewers can never type (`403 PTY_READ_ONLY_DENIED`).
 * - Blocks remote sensitive streams until E2EE is verified (`403 REMOTE_E2EE_REQUIRED`).
 * - Redacts credentials from all terminal output via `sanitizeToolOutput`.
 * - Tracks truthful `open` / `closed` states and kills the PTY cleanly on cancel.
 */
export class ScopedPtySessionManager {
  private readonly sessions = new Map<string, ActivePtyRecord>();
  private closing = false;

  openSession(options: OpenScopedPtyOptions): ScopedPtySessionInfo {
    if (this.closing) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:runner-closing',
        title: 'Runner is shutting down',
        status: 503,
        category: 'transient',
        code: 'RUNNER_CLOSING',
        retriable: true,
      });
    }
    if (options.transportMode === 'remote_relay' && !options.e2eeVerified) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:remote-e2ee-required',
        title: 'Remote sensitive terminal stream is blocked until E2EE is validated',
        status: 403,
        category: 'security',
        code: 'REMOTE_E2EE_REQUIRED',
        retriable: false,
      });
    }

    const highWaterBytes = options.highWaterBytes ?? PTY_HIGH_WATER_BYTES;
    const lowWaterBytes = options.lowWaterBytes ?? PTY_LOW_WATER_BYTES;
    if (
      !Number.isInteger(highWaterBytes) ||
      !Number.isInteger(lowWaterBytes) ||
      lowWaterBytes < 0 ||
      highWaterBytes <= lowWaterBytes
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid PTY backpressure watermark configuration',
        status: 400,
        category: 'permanent',
        code: 'INVALID_PTY_WATERMARKS',
        retriable: false,
      });
    }

    if (
      [...this.sessions.values()].some(
        (session) =>
          session.state === 'open' &&
          session.taskId === options.taskId &&
          session.principalId === options.principalId,
      )
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:pty-already-open',
        title: 'A terminal session is already open for this task',
        status: 409,
        category: 'permanent',
        code: 'PTY_ALREADY_OPEN',
        retriable: false,
      });
    }

    const scopedCwd = resolveScopedPath(options.worktreeRoot, '.');
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const proc = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: options.cols ?? 100,
      rows: options.rows ?? 30,
      cwd: scopedCwd,
      env: buildScrubbedPtyEnv(),
    });

    const sessionId = randomUUID();
    let confirmExit: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      confirmExit = resolve;
    });
    const record: ActivePtyRecord = {
      sessionId,
      taskId: options.taskId,
      principalId: options.principalId,
      deviceId: options.deviceId,
      interactiveGrant: options.interactiveGrant,
      proc,
      exited,
      stopping: false,
      highWaterBytes,
      lowWaterBytes,
      state: 'open',
      exitCode: null,
      rawBuffer: '',
      unackedBytes: 0,
      totalBytesProduced: 0,
      totalBytesAcked: 0,
      paused: false,
      spilledBytes: 0,
    };

    proc.onData((chunk) => {
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      record.totalBytesProduced += chunkBytes;
      record.unackedBytes += chunkBytes;
      record.rawBuffer += chunk;
      if (record.rawBuffer.length > MAX_BUFFER_CHARS) {
        const overflow = record.rawBuffer.length - MAX_BUFFER_CHARS;
        if (record.paused) {
          record.spilledBytes += overflow;
        }
        record.rawBuffer = record.rawBuffer.slice(overflow);
      }
      if (
        !record.paused &&
        record.state === 'open' &&
        record.unackedBytes >= record.highWaterBytes
      ) {
        record.paused = true;
        try {
          record.proc.pause();
        } catch {
          // PTY may have closed concurrently; backpressure state remains tracked
        }
      }
    });

    proc.onExit((ev) => {
      confirmExit();
      clearTimeout(record.authorityTimer);
      record.state = 'closed';
      record.exitCode = ev.exitCode;
      record.paused = false;
    });

    this.sessions.set(sessionId, record);
    if (options.verifyAuthority) this.watchAuthority(record, options.verifyAuthority);

    return {
      sessionId,
      taskId: record.taskId,
      interactiveGrant: record.interactiveGrant,
      state: record.state,
      exitCode: record.exitCode,
    };
  }

  writeInput(sessionId: string, principalId: string, data: string, deviceId?: string): void {
    const record = this.getOwnedRecord(sessionId, principalId, deviceId);
    if (record.interactiveGrant !== 'write') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:pty-read-only',
        title: 'Read-only terminal session cannot accept keyboard input',
        status: 403,
        category: 'security',
        code: 'PTY_READ_ONLY_DENIED',
        retriable: false,
      });
    }
    if (record.state !== 'open' || record.stopping) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:pty-closed',
        title: 'Terminal session is already closed or offline',
        status: 409,
        category: 'permanent',
        code: 'PTY_SESSION_CLOSED',
        retriable: false,
      });
    }
    record.proc.write(data);
  }

  readOutput(sessionId: string, principalId: string, deviceId?: string): ScopedPtyOutputSnapshot {
    const record = this.getOwnedRecord(sessionId, principalId, deviceId);
    const sanitized = sanitizeToolOutput(record.rawBuffer, 32 * 1024, 'end');
    return {
      sessionId: record.sessionId,
      state: record.state,
      exitCode: record.exitCode,
      output: sanitized.text,
      truncated:
        sanitized.truncated || record.totalBytesProduced > Buffer.byteLength(record.rawBuffer),
      unackedBytes: record.unackedBytes,
      paused: record.paused,
    };
  }

  /**
   * Credit-based PTY flow control acknowledgement (`API_SPECIFICATION.md:22`):
   * - Validates `bytesConsumed > 0` via Zod (`PtyAckRequestSchema`).
   * - Decrements the unacknowledged byte window (clamped at 0).
   * - Calls `pty.resume()` when a paused open session drains to or below `lowWaterBytes`.
   */
  ackPtyOutput(
    sessionId: string,
    actor: string | Pick<DbActorContext, 'principalId'>,
    bytesConsumed: number,
    deviceId?: string,
  ): ScopedPtyAckResult {
    const parsed = PtyAckRequestSchema.safeParse({ bytesConsumed });
    if (!parsed.success) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:validation-error',
        title: 'PTY ack requires positive integer bytesConsumed',
        status: 400,
        category: 'permanent',
        code: 'INVALID_PTY_ACK',
        retriable: false,
      });
    }

    const principalId = typeof actor === 'string' ? actor : actor.principalId;
    const record = this.getOwnedRecord(sessionId, principalId, deviceId);
    const consumed = parsed.data.bytesConsumed;

    record.unackedBytes = Math.max(0, record.unackedBytes - consumed);
    record.totalBytesAcked += consumed;

    let resumed = false;
    if (
      record.paused &&
      !record.stopping &&
      record.state === 'open' &&
      record.unackedBytes <= record.lowWaterBytes
    ) {
      record.paused = false;
      resumed = true;
      try {
        record.proc.resume();
      } catch {
        // PTY may have exited concurrently; resume attempt is best-effort on closed handle
      }
    }

    return {
      sessionId: record.sessionId,
      state: record.state,
      bytesConsumed: consumed,
      unackedBytes: record.unackedBytes,
      totalBytesAcked: record.totalBytesAcked,
      paused: record.paused,
      resumed,
      highWaterBytes: record.highWaterBytes,
      lowWaterBytes: record.lowWaterBytes,
      spilledBytes: record.spilledBytes,
    };
  }

  async cancelSession(
    sessionId: string,
    principalId: string,
    deviceId?: string,
  ): Promise<ScopedPtySessionInfo> {
    const record = this.getOwnedRecord(sessionId, principalId, deviceId);
    await this.stopSession(record);
    return {
      sessionId: record.sessionId,
      taskId: record.taskId,
      interactiveGrant: record.interactiveGrant,
      state: record.state,
      exitCode: record.exitCode,
    };
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.sessions.values()].map((record) => this.stopSession(record)));
    this.sessions.clear();
  }

  private watchAuthority(record: ActivePtyRecord, verifyAuthority: () => Promise<unknown>): void {
    record.authorityTimer = setTimeout(async () => {
      if (record.state !== 'open' || record.stopping) return;
      try {
        await withPtyDeadline(
          verifyAuthority(),
          PTY_AUTHORITY_TIMEOUT_MS,
          'Terminal authority could not be confirmed.',
        );
        if (record.state === 'open' && !record.stopping)
          this.watchAuthority(record, verifyAuthority);
      } catch {
        // Input remains fenced until native exit. Shutdown or a later cancel can retry a failed stop.
        await this.stopSession(record).catch(() => undefined);
      }
    }, PTY_AUTHORITY_CHECK_MS);
    record.authorityTimer.unref();
  }

  private async stopSession(record: ActivePtyRecord): Promise<void> {
    clearTimeout(record.authorityTimer);
    if (record.state !== 'open') return;
    if (record.stopPromise) return record.stopPromise;
    record.stopping = true;
    try {
      record.proc.kill();
    } catch {
      // Process exit may already be en route; verify it below in either case.
    }
    const stop = withPtyDeadline(
      record.exited,
      PTY_SHUTDOWN_TIMEOUT_MS,
      'PTY shutdown could not be confirmed.',
    );
    record.stopPromise = stop;
    try {
      await stop;
    } finally {
      delete record.stopPromise;
    }
  }

  private getOwnedRecord(
    sessionId: string,
    principalId: string,
    deviceId?: string,
  ): ActivePtyRecord {
    const record = this.sessions.get(sessionId);
    if (!record || record.principalId !== principalId || record.deviceId !== deviceId) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:pty-not-found',
        title: 'Authorized PTY session not found',
        status: 404,
        category: 'permanent',
        code: 'PTY_SESSION_NOT_FOUND',
        retriable: false,
      });
    }
    return record;
  }
}

/**
 * Fetches actual persisted QA evidence, independent Tech Lead reviews, and human approvals
 * for a task from PostgreSQL under RLS (`P04-02`).
 */
export async function getTaskQualityReport(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
  taskId: string,
): Promise<TaskQualityReport> {
  return withActorTransaction(db, actor, async (tx) => {
    const qaRows = await tx
      .select()
      .from(evidence)
      .where(and(eq(evidence.projectId, projectId), eq(evidence.taskId, taskId)))
      .orderBy(desc(evidence.createdAt));
    const reviewRows = await tx
      .select()
      .from(reviews)
      .where(and(eq(reviews.projectId, projectId), eq(reviews.taskId, taskId)))
      .orderBy(desc(reviews.createdAt));
    const approvalRows = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.projectId, projectId), eq(approvals.taskId, taskId)))
      .orderBy(desc(approvals.createdAt));

    return {
      taskId,
      evidence: qaRows.map((r) => ({
        id: r.id,
        revision: r.revision,
        kind: r.kind,
        digest: r.digest,
        passed: r.passed,
        createdAt: r.createdAt.toISOString(),
      })),
      reviews: reviewRows.map((r) => ({
        id: r.id,
        reviewerId: r.reviewerId,
        revision: r.revision,
        sourceDigest: r.sourceDigest,
        evidenceDigest: r.evidenceDigest,
        outcome: r.outcome,
        findings: r.findings,
        createdAt: r.createdAt.toISOString(),
      })),
      approvals: approvalRows.map((r) => ({
        id: r.id,
        approverId: r.approverId,
        actionDigest: r.actionDigest,
        revision: r.revision,
        state: r.state,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  });
}
