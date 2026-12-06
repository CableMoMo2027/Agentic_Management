import { randomUUID } from 'node:crypto';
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

export interface OpenScopedPtyOptions {
  readonly taskId: string;
  readonly worktreeRoot: string;
  readonly principalId: string;
  readonly interactiveGrant: PtyInteractiveGrant;
  readonly transportMode: PtyTransportMode;
  readonly e2eeVerified?: boolean;
  readonly cols?: number;
  readonly rows?: number;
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
  readonly interactiveGrant: PtyInteractiveGrant;
  readonly proc: pty.IPty;
  state: PtySessionState;
  exitCode: number | null;
  rawBuffer: string;
}

const MAX_BUFFER_CHARS = 64 * 1024;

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

  openSession(options: OpenScopedPtyOptions): ScopedPtySessionInfo {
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
    const record: ActivePtyRecord = {
      sessionId,
      taskId: options.taskId,
      principalId: options.principalId,
      interactiveGrant: options.interactiveGrant,
      proc,
      state: 'open',
      exitCode: null,
      rawBuffer: '',
    };

    proc.onData((chunk) => {
      record.rawBuffer += chunk;
      if (record.rawBuffer.length > MAX_BUFFER_CHARS) {
        record.rawBuffer = record.rawBuffer.slice(record.rawBuffer.length - MAX_BUFFER_CHARS);
      }
    });

    proc.onExit((ev) => {
      record.state = 'closed';
      record.exitCode = ev.exitCode;
    });

    this.sessions.set(sessionId, record);

    return {
      sessionId,
      taskId: record.taskId,
      interactiveGrant: record.interactiveGrant,
      state: record.state,
      exitCode: record.exitCode,
    };
  }

  writeInput(sessionId: string, principalId: string, data: string): void {
    const record = this.getOwnedRecord(sessionId, principalId);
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
    if (record.state !== 'open') {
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

  readOutput(sessionId: string, principalId: string): ScopedPtyOutputSnapshot {
    const record = this.getOwnedRecord(sessionId, principalId);
    const sanitized = sanitizeToolOutput(record.rawBuffer);
    return {
      sessionId: record.sessionId,
      state: record.state,
      exitCode: record.exitCode,
      output: sanitized.text,
      truncated: sanitized.truncated,
    };
  }

  cancelSession(sessionId: string, principalId: string): ScopedPtySessionInfo {
    const record = this.getOwnedRecord(sessionId, principalId);
    if (record.state === 'open') {
      try {
        record.proc.kill();
      } catch {
        // Already exited
      }
      record.state = 'closed';
    }
    return {
      sessionId: record.sessionId,
      taskId: record.taskId,
      interactiveGrant: record.interactiveGrant,
      state: record.state,
      exitCode: record.exitCode,
    };
  }

  closeAll(): void {
    for (const record of this.sessions.values()) {
      if (record.state === 'open') {
        try {
          record.proc.kill();
        } catch {
          // Ignore teardown errors
        }
        record.state = 'closed';
      }
    }
    this.sessions.clear();
  }

  private getOwnedRecord(sessionId: string, principalId: string): ActivePtyRecord {
    const record = this.sessions.get(sessionId);
    if (!record || record.principalId !== principalId) {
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
