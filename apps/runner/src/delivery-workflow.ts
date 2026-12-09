import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { IdempotencyKeySchema, LocalApprovalInboxSchema } from '@agentic-management/contracts';
import {
  agents,
  and,
  approvals,
  auditEvents,
  canDecideProjectApproval,
  checkpoints,
  commandJournal,
  type DbActorContext,
  deliveries,
  desc,
  devices,
  type EngDatabase,
  type EngTransaction,
  eq,
  evidence,
  isNull,
  lt,
  principals,
  reviews,
  revisionAuthors,
  runnerLeases,
  runs,
  sql,
  taskRevisions,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^(?:sha256:)?[0-9a-f]{64}$/i;
const GIT_SHA_REGEX = /^[0-9a-f]{40,64}$/i;

function assertUuid(value: string, field: string): string {
  if (!UUID_REGEX.test(value)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: `Invalid UUID for ${field}`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_UUID',
      retriable: false,
    });
  }
  return value;
}

function assertSha256Hex(value: string, field: string): string {
  if (!SHA256_HEX_REGEX.test(value)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: `Expected 64-char SHA-256 hex digest for ${field}`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_DIGEST_FORMAT',
      retriable: false,
    });
  }
  return value;
}

function assertGitCommitSha(value: string, field: string): string {
  if (!GIT_SHA_REGEX.test(value)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: `Expected 40-64 char Git commit SHA for ${field}`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_COMMIT_SHA',
      retriable: false,
    });
  }
  return value;
}

const RESUMABLE_STATES = new Set([
  'discovery',
  'planned',
  'queued',
  'verifying',
  'in_review',
  'changes_requested',
  'ready_for_delivery',
]);

export interface VerifiedCheckpointRecord {
  readonly id: string;
  readonly projectId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly state: Record<string, unknown>;
  readonly createdAt: string;
}

export interface TaskRevisionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly baseCommitSha: string;
  readonly sourceDigest: string;
  readonly state: string;
  readonly stateVersion: number;
  readonly authorPrincipalIds: readonly string[];
  readonly createdAt: string;
}

export interface QaEvidenceRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly kind: string;
  readonly artifactRef: string;
  readonly digest: string;
  readonly passed: boolean;
  readonly taskState: string;
  readonly stateVersion: number;
  readonly createdAt: string;
}

export interface IndependentReviewRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly reviewerId: string;
  readonly revision: number;
  readonly sourceDigest: string;
  readonly evidenceDigest: string;
  readonly outcome: 'approved' | 'changes_requested';
  readonly findings: Record<string, unknown>;
  readonly taskState: string;
  readonly stateVersion: number;
  readonly createdAt: string;
}

export interface HumanApprovalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly approverId: string | null;
  readonly actionDigest: string;
  readonly revision: number;
  readonly state: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
  readonly expiresAt: string;
  readonly createdAt: string;
}

function approvalRecord(row: typeof approvals.$inferSelect): HumanApprovalRecord {
  return {
    ...row,
    state: row.state as HumanApprovalRecord['state'],
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listLocalApprovalInbox(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
  approvalId?: string,
) {
  return withActorTransaction(db, actor, async (tx) => {
    const current = sql<boolean>`${approvals.state} = 'pending' and ${approvals.expiresAt} > statement_timestamp()
      and ${approvals.revision} = ${tasks.revision} and not ${tasks.cancelIntent}
      and ${tasks.state} not in ('cancelled', 'cancel_requested')`;
    const rows = await tx
      .select({
        row: approvals,
        actionable: sql<boolean>`${current} and (${canDecideProjectApproval(projectId)})`,
      })
      .from(approvals)
      .innerJoin(
        tasks,
        and(eq(tasks.id, approvals.taskId), eq(tasks.projectId, approvals.projectId)),
      )
      .where(
        and(
          eq(approvals.projectId, projectId),
          approvalId ? eq(approvals.id, approvalId) : current,
        ),
      )
      .orderBy(approvals.expiresAt, approvals.id)
      .limit(101);
    return LocalApprovalInboxSchema.parse({
      items: rows.slice(0, 100).map(({ row, actionable }) => ({
        ...approvalRecord(row),
        actionable,
      })),
      hasMore: rows.length > 100,
    });
  });
}

export interface DeliveryRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly reviewId: string;
  readonly manifestDigest: string;
  readonly taskState: 'completed';
  readonly stateVersion: number;
  readonly createdAt: string;
}

export interface SideEffectCommandRecord {
  readonly id: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly action: string;
  readonly state: 'accepted' | 'running' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled';
  readonly revision: number;
  readonly leaseEpoch: number;
  readonly receipt: Record<string, unknown>;
  readonly createdAt: string;
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Deterministic key-sorted JSON serializer so SHA-256 digests are invariant
 * to PostgreSQL `jsonb` object key reordering.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Computes canonical SHA-256 action digest binding human delivery approval
 * to the exact project, task, revision, source digest, review ID, and QA evidence digest.
 */
export function computeDeliveryActionDigest(input: {
  readonly projectId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly sourceDigest: string;
  readonly reviewId: string;
  readonly evidenceDigest: string;
}): string {
  const canonical = JSON.stringify({
    action: 'deliver_task',
    evidenceDigest: input.evidenceDigest,
    projectId: input.projectId,
    reviewId: input.reviewId,
    revision: input.revision,
    sourceDigest: input.sourceDigest,
    taskId: input.taskId,
  });
  return sha256Hex(canonical);
}

/**
 * Atomically writes bytes to disk using fsync + temp-file rename so no partial
 * checkpoint or evidence artifact is ever referenced by PostgreSQL.
 */
export function writeArtifactAtomically(filePath: string, payloadBytes: Uint8Array): string {
  const absPath = resolve(filePath);
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    writeSync(fd, payloadBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, absPath);
  return sha256Hex(payloadBytes);
}

async function assertActiveLease(
  tx: EngTransaction,
  projectId: string,
  expectedLeaseEpoch: number,
  expectedDeviceId?: string,
): Promise<void> {
  const leaseRows = await tx
    .select({
      deviceId: runnerLeases.deviceId,
      epoch: runnerLeases.epoch,
      isActive: sql<boolean>`${runnerLeases.expiresAt} > now()`,
    })
    .from(runnerLeases)
    .where(eq(runnerLeases.projectId, projectId))
    .limit(1);

  const lease = leaseRows[0];
  if (
    !lease?.isActive ||
    lease.epoch !== expectedLeaseEpoch ||
    (expectedDeviceId !== undefined && lease.deviceId !== expectedDeviceId)
  ) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:stale-lease',
      title: 'Runner lease is missing, expired, or stale',
      status: 409,
      category: 'security',
      code: 'STALE_LEASE_EPOCH',
      retriable: false,
    });
  }
}

async function recordAuditEvent(
  tx: EngTransaction,
  projectId: string,
  actor: DbActorContext,
  action: string,
  safeDetails: Record<string, unknown>,
): Promise<void> {
  await tx.insert(auditEvents).values({
    id: randomUUID(),
    projectId,
    actorRef: `principal:${actor.principalId}`,
    action,
    correlationId: randomUUID(),
    safeDetails,
  });
}

function deriveResumeTargetState(currentState: string): string {
  if (currentState === 'implementing') {
    return 'queued';
  }
  if (RESUMABLE_STATES.has(currentState)) {
    return currentState;
  }
  return 'queued';
}

/**
 * Transitions a task through standard pre-implementation states (`draft -> implementing`)
 * or advances state via CAS so real runner workflows can begin cleanly.
 */
export async function transitionTaskToImplementing(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly leaseEpoch: number;
    readonly expectedStateVersion: number;
  },
): Promise<{ readonly state: 'implementing'; readonly stateVersion: number }> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');

  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch);
    const updated = await tx
      .update(tasks)
      .set({
        state: 'implementing',
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, input.expectedStateVersion),
          eq(tasks.cancelIntent, false),
          sql`${tasks.state} in ('draft', 'planned', 'queued', 'changes_requested')`,
        ),
      )
      .returning({ state: tasks.state, stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:transition-conflict',
        title: 'Task transition to implementing rejected by state_version or cancel_intent guard',
        status: 409,
        category: 'permanent',
        code: 'STATE_TRANSITION_REJECTED',
        retriable: false,
      });
    }

    await recordAuditEvent(tx, input.projectId, actor, 'task.implementing_started', {
      taskId: input.taskId,
      leaseEpoch: input.leaseEpoch,
      stateVersion: row.stateVersion,
    });

    return { state: 'implementing', stateVersion: row.stateVersion };
  });
}

/**
 * Persists a verified checkpoint:
 * 1. Writes canonical JSON bytes atomically to disk BEFORE DB insert.
 * 2. Verifies active lease epoch and `cancel_intent = false`.
 * 3. Stores SHA-256 `artifact_digest` in `eng.checkpoints` alongside run metadata.
 */
export async function writeVerifiedCheckpoint(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly leaseEpoch: number;
    readonly revision: number;
    readonly artifactPath: string;
    readonly checkpointState: Record<string, unknown>;
    readonly agentRole?: string;
    readonly modelRef?: string;
  },
): Promise<VerifiedCheckpointRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');

  const canonicalJson = canonicalJsonStringify(input.checkpointState);
  const payloadBytes = Buffer.from(canonicalJson, 'utf8');
  const artifactDigest = writeArtifactAtomically(input.artifactPath, payloadBytes);
  const absArtifactRef = resolve(input.artifactPath);

  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch);

    const taskRows = await tx
      .select({
        id: tasks.id,
        state: tasks.state,
        cancelIntent: tasks.cancelIntent,
      })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = taskRows[0];
    if (!task) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Task not found for checkpoint persistence',
        status: 404,
        category: 'permanent',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }

    if (task.cancelIntent || task.state === 'cancelled' || task.state === 'cancel_requested') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cancel-active',
        title: 'Cannot persist active checkpoint for cancelled task',
        status: 409,
        category: 'permanent',
        code: 'CANCEL_INTENT_BLOCKS_CHECKPOINT',
        retriable: false,
      });
    }

    const agentPrincipalId = randomUUID();
    await tx.insert(principals).values({
      id: agentPrincipalId,
      issuer: actor.issuer,
      subject: `agent:${agentPrincipalId}`,
      actorKind: 'agent',
    });

    const agentId = randomUUID();
    await tx.insert(agents).values({
      id: agentId,
      projectId: input.projectId,
      principalId: agentPrincipalId,
      actorKind: 'agent',
      role: input.agentRole ?? 'backend',
      modelRef: input.modelRef ?? 'local-baseline',
    });

    const runId = randomUUID();
    await tx.insert(runs).values({
      id: runId,
      projectId: input.projectId,
      taskId: input.taskId,
      agentId,
      state: 'running',
      attempt: 1,
      leaseEpoch: input.leaseEpoch,
      revision: input.revision,
    });

    const inserted = await tx
      .insert(checkpoints)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        runId,
        revision: input.revision,
        artifactRef: absArtifactRef,
        artifactDigest,
        state: input.checkpointState,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to persist verified checkpoint');
    }

    await recordAuditEvent(tx, input.projectId, actor, 'checkpoint.persisted', {
      checkpointId: row.id,
      runId: row.runId,
      taskId: input.taskId,
      revision: row.revision,
      artifactDigest: row.artifactDigest,
    });

    return {
      id: row.id,
      projectId: row.projectId,
      runId: row.runId,
      taskId: input.taskId,
      revision: row.revision,
      artifactRef: row.artifactRef,
      artifactDigest: row.artifactDigest,
      state: row.state,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Loads a checkpoint during restart/recovery and verifies:
 * - Parent task does NOT have `cancel_intent = true` or terminal cancelled/failed state (`REC-07`).
 * - Artifact file exists on disk and its SHA-256 matches `checkpoints.artifact_digest` (`REC-03`).
 * - Persisted DB state digest matches `checkpoints.artifact_digest` (`REC-03`).
 * Fails closed on any corruption or cancellation.
 */
export async function loadAndVerifyCheckpoint(
  db: EngDatabase,
  actor: DbActorContext,
  checkpointId: string,
): Promise<VerifiedCheckpointRecord> {
  assertUuid(checkpointId, 'checkpointId');

  return withActorTransaction(db, actor, async (tx) => {
    const rows = await tx
      .select({
        checkpoint: checkpoints,
        taskId: runs.taskId,
        taskState: tasks.state,
        cancelIntent: tasks.cancelIntent,
      })
      .from(checkpoints)
      .innerJoin(
        runs,
        and(eq(runs.projectId, checkpoints.projectId), eq(runs.id, checkpoints.runId)),
      )
      .innerJoin(tasks, and(eq(tasks.projectId, runs.projectId), eq(tasks.id, runs.taskId)))
      .where(eq(checkpoints.id, checkpointId))
      .limit(1);

    const match = rows[0];
    if (!match) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Checkpoint not found',
        status: 404,
        category: 'permanent',
        code: 'CHECKPOINT_NOT_FOUND',
        retriable: false,
      });
    }

    if (
      match.cancelIntent ||
      match.taskState === 'cancelled' ||
      match.taskState === 'cancel_requested' ||
      match.taskState === 'failed'
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cancel-blocks-resume',
        title: 'Task cancellation or terminal state permanently blocks automatic checkpoint resume',
        status: 409,
        category: 'security',
        code: 'CANCEL_INTENT_BLOCKS_RESUME',
        retriable: false,
      });
    }

    let diskBytes: Buffer;
    try {
      diskBytes = readFileSync(match.checkpoint.artifactRef);
    } catch {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:checkpoint-corrupted',
        title: 'Checkpoint artifact missing or unreadable on disk',
        status: 422,
        category: 'permanent',
        code: 'CHECKPOINT_CORRUPTED',
        retriable: false,
      });
    }

    const diskDigest = sha256Hex(diskBytes);
    const dbStateDigest = sha256Hex(canonicalJsonStringify(match.checkpoint.state));
    if (
      diskDigest !== match.checkpoint.artifactDigest ||
      dbStateDigest !== match.checkpoint.artifactDigest
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:checkpoint-corrupted',
        title: 'Checkpoint digest verification failed; resume blocked',
        status: 422,
        category: 'security',
        code: 'CHECKPOINT_CORRUPTED',
        retriable: false,
      });
    }

    return {
      id: match.checkpoint.id,
      projectId: match.checkpoint.projectId,
      runId: match.checkpoint.runId,
      taskId: match.taskId,
      revision: match.checkpoint.revision,
      artifactRef: match.checkpoint.artifactRef,
      artifactDigest: match.checkpoint.artifactDigest,
      state: match.checkpoint.state,
      createdAt: match.checkpoint.createdAt.toISOString(),
    };
  });
}

/**
 * Requests task cancellation (`REC-07`): atomically persists `cancel_intent = true`,
 * clears `resume_target_state = NULL`, and moves task to `cancel_requested`.
 */
export async function requestTaskCancellation(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly reason: string;
  },
): Promise<{
  readonly state: 'cancel_requested';
  readonly cancelIntent: true;
  readonly stateVersion: number;
}> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');

  return withActorTransaction(db, actor, async (tx) => {
    const existing = await tx
      .select({ state: tasks.state })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const currentTask = existing[0];
    if (!currentTask) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Task not found for cancellation',
        status: 404,
        category: 'permanent',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }

    if (
      currentTask.state === 'completed' ||
      currentTask.state === 'cancelled' ||
      currentTask.state === 'failed'
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-transition',
        title: `Cannot cancel task in terminal state '${currentTask.state}'`,
        status: 409,
        category: 'permanent',
        code: 'INVALID_CANCEL_TRANSITION',
        retriable: false,
      });
    }

    const updated = await tx
      .update(tasks)
      .set({
        state: 'cancel_requested',
        cancelIntent: true,
        resumeTargetState: null,
        pauseOrBlockReason: input.reason.slice(0, 200),
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          sql`${tasks.state} not in ('completed', 'cancelled', 'failed')`,
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-transition',
        title: 'Task transitioned to a terminal state before cancellation could be applied',
        status: 409,
        category: 'permanent',
        code: 'INVALID_CANCEL_TRANSITION',
        retriable: false,
      });
    }

    await recordAuditEvent(tx, input.projectId, actor, 'task.cancel_requested', {
      taskId: input.taskId,
      reason: input.reason.slice(0, 200),
      stateVersion: row.stateVersion,
    });

    return { state: 'cancel_requested', cancelIntent: true, stateVersion: row.stateVersion };
  });
}

/**
 * Confirms process stop for a `cancel_requested` task (`REC-07`).
 * - `verified: true` -> transitions `cancel_requested -> cancelled`.
 * - `verified: false` -> transitions `cancel_requested -> blocked` with `cancel_intent = true`
 *   and `resume_target_state = null`, permanently preventing auto-resume.
 */
export async function confirmTaskStopped(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly verified: boolean;
    readonly details?: string;
  },
): Promise<{
  readonly state: 'cancelled' | 'blocked';
  readonly cancelIntent: true;
  readonly stateVersion: number;
}> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');

  const nextState: 'cancelled' | 'blocked' = input.verified ? 'cancelled' : 'blocked';

  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({
        state: nextState,
        cancelIntent: true,
        resumeTargetState: null,
        pauseOrBlockReason: input.verified
          ? 'verified_process_stop'
          : (input.details ?? 'stop_uncertain').slice(0, 200),
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'cancel_requested'),
          eq(tasks.cancelIntent, true),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:transition-conflict',
        title: 'Task must be in cancel_requested state with cancel_intent=true',
        status: 409,
        category: 'permanent',
        code: 'INVALID_STOP_CONFIRMATION',
        retriable: false,
      });
    }

    await recordAuditEvent(
      tx,
      input.projectId,
      actor,
      input.verified ? 'task.cancelled' : 'task.stop_uncertain',
      {
        taskId: input.taskId,
        verified: input.verified,
        stateVersion: row.stateVersion,
      },
    );

    return { state: nextState, cancelIntent: true, stateVersion: row.stateVersion };
  });
}

/**
 * Begins a durable side-effect command (`REC-02`).
 * - Rejects blind replay if an existing entry with the same idempotency key is `uncertain` or `running`.
 * - Returns cached receipt if already `succeeded` with matching `requestDigest`.
 * - Rejects `409 IDEMPOTENCY_KEY_MISMATCH` if payload digest changed.
 */
export async function beginSideEffectCommand(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly deviceId: string;
    readonly idempotencyKey: string;
    readonly action: string;
    readonly payload: Record<string, unknown>;
    readonly expectedRevision: number;
    readonly leaseEpoch: number;
  },
): Promise<{ readonly command: SideEffectCommandRecord; readonly replayed: boolean }> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  const idempotencyKey = IdempotencyKeySchema.parse(input.idempotencyKey);
  const requestDigest = sha256Hex(
    JSON.stringify({
      action: input.action,
      expectedRevision: input.expectedRevision,
      payload: input.payload,
      projectId: input.projectId,
      taskId: input.taskId,
    }),
  );

  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch, input.deviceId);

    const taskRows = await tx
      .select({ cancelIntent: tasks.cancelIntent })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);
    if (!taskRows[0]) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Task not found for side-effect command',
        status: 404,
        category: 'permanent',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }
    if (taskRows[0].cancelIntent) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cancel-active',
        title: 'Task cancellation blocks new side-effect commands',
        status: 409,
        category: 'security',
        code: 'CANCEL_INTENT_BLOCKS_EFFECT',
        retriable: false,
      });
    }

    const existing = await tx
      .select()
      .from(commandJournal)
      .where(
        and(
          eq(commandJournal.projectId, input.projectId),
          eq(commandJournal.principalId, actor.principalId),
          eq(commandJournal.action, input.action),
          eq(commandJournal.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);

    const prior = existing[0];
    if (prior) {
      if (prior.requestDigest !== requestDigest) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:idempotency-conflict',
          title: 'Idempotency-Key reused with different side-effect payload',
          status: 409,
          category: 'permanent',
          code: 'IDEMPOTENCY_KEY_MISMATCH',
          retriable: false,
        });
      }
      if (prior.state === 'uncertain' || prior.state === 'running') {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:uncertain-effect',
          title: 'Prior side-effect command is uncertain/in-flight; reconcile before any retry',
          status: 409,
          category: 'transient',
          code: 'UNCERTAIN_EFFECT_REQUIRES_RECONCILIATION',
          retriable: false,
        });
      }
      return {
        command: {
          id: prior.id,
          projectId: prior.projectId,
          taskId: prior.taskId,
          action: prior.action,
          state: prior.state as SideEffectCommandRecord['state'],
          revision: prior.revision,
          leaseEpoch: prior.leaseEpoch,
          receipt: prior.receipt,
          createdAt: prior.createdAt.toISOString(),
        },
        replayed: true,
      };
    }

    const inserted = await tx
      .insert(commandJournal)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        principalId: actor.principalId,
        idempotencyKey,
        action: input.action,
        requestDigest,
        revision: input.expectedRevision,
        leaseEpoch: input.leaseEpoch,
        state: 'running',
        expiresAt: sql`now() + interval '1 hour'`,
        receipt: { startedByDeviceId: input.deviceId },
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to create side-effect command journal entry');
    }

    return {
      command: {
        id: row.id,
        projectId: row.projectId,
        taskId: row.taskId,
        action: row.action,
        state: row.state as SideEffectCommandRecord['state'],
        revision: row.revision,
        leaseEpoch: row.leaseEpoch,
        receipt: row.receipt,
        createdAt: row.createdAt.toISOString(),
      },
      replayed: false,
    };
  });
}

export async function markCommandUncertain(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly commandId: string;
    readonly reason: string;
  },
): Promise<SideEffectCommandRecord> {
  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(commandJournal)
      .set({
        state: 'uncertain',
        receipt: { uncertainReason: input.reason.slice(0, 200) },
      })
      .where(
        and(eq(commandJournal.projectId, input.projectId), eq(commandJournal.id, input.commandId)),
      )
      .returning();

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Command journal entry not found',
        status: 404,
        category: 'permanent',
        code: 'COMMAND_NOT_FOUND',
        retriable: false,
      });
    }

    await recordAuditEvent(tx, input.projectId, actor, 'command.marked_uncertain', {
      commandId: row.id,
      taskId: row.taskId,
      reason: input.reason.slice(0, 200),
    });

    return {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      action: row.action,
      state: row.state as SideEffectCommandRecord['state'],
      revision: row.revision,
      leaseEpoch: row.leaseEpoch,
      receipt: row.receipt,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Reconciles an `uncertain` or `running` side-effect command against the observed external state (`REC-02`):
 * - `'applied'` -> marks command `'succeeded'` with verified external receipt.
 * - `'not_applied'` -> marks command `'failed'` (safe for explicit bounded retry).
 * - `'unknown'` -> keeps command `'uncertain'` and blocks parent task (`state = 'blocked'`) for Owner review.
 */
export async function reconcileSideEffectCommand(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly commandId: string;
    readonly leaseEpoch: number;
    readonly observedOutcome: 'applied' | 'not_applied' | 'unknown';
    readonly externalReceipt?: Record<string, unknown>;
  },
): Promise<{
  readonly command: SideEffectCommandRecord;
  readonly taskBlocked: boolean;
}> {
  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch);

    const existing = await tx
      .select()
      .from(commandJournal)
      .where(
        and(eq(commandJournal.projectId, input.projectId), eq(commandJournal.id, input.commandId)),
      )
      .limit(1);

    const cmd = existing[0];
    if (!cmd) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Command journal entry not found for reconciliation',
        status: 404,
        category: 'permanent',
        code: 'COMMAND_NOT_FOUND',
        retriable: false,
      });
    }

    if (input.observedOutcome === 'unknown') {
      const taskRows = await tx
        .select({
          state: tasks.state,
          cancelIntent: tasks.cancelIntent,
        })
        .from(tasks)
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, cmd.taskId)))
        .limit(1);

      const taskRow = taskRows[0];
      const resumeTarget =
        taskRow && !taskRow.cancelIntent ? deriveResumeTargetState(taskRow.state) : null;

      await tx
        .update(tasks)
        .set({
          state: 'blocked',
          resumeTargetState: resumeTarget,
          pauseOrBlockReason: 'uncertain_side_effect',
          stateVersion: sql`${tasks.stateVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, cmd.taskId)));

      const updatedCmd = await tx
        .update(commandJournal)
        .set({
          state: 'uncertain',
          receipt: {
            ...cmd.receipt,
            reconciliation: 'unknown_blocked',
          },
        })
        .where(eq(commandJournal.id, cmd.id))
        .returning();

      await recordAuditEvent(tx, input.projectId, actor, 'command.reconciliation_blocked', {
        commandId: cmd.id,
        taskId: cmd.taskId,
      });

      const row = updatedCmd[0] ?? cmd;
      return {
        command: {
          id: row.id,
          projectId: row.projectId,
          taskId: row.taskId,
          action: row.action,
          state: row.state as SideEffectCommandRecord['state'],
          revision: row.revision,
          leaseEpoch: row.leaseEpoch,
          receipt: row.receipt,
          createdAt: row.createdAt.toISOString(),
        },
        taskBlocked: true,
      };
    }

    const nextState = input.observedOutcome === 'applied' ? 'succeeded' : 'failed';
    const updatedCmd = await tx
      .update(commandJournal)
      .set({
        state: nextState,
        receipt: {
          ...cmd.receipt,
          reconciliation: input.observedOutcome,
          ...(input.externalReceipt ? { externalReceipt: input.externalReceipt } : {}),
        },
      })
      .where(eq(commandJournal.id, cmd.id))
      .returning();

    const row = updatedCmd[0] ?? cmd;
    await recordAuditEvent(tx, input.projectId, actor, 'command.reconciled', {
      commandId: row.id,
      taskId: row.taskId,
      observedOutcome: input.observedOutcome,
      nextState,
    });

    return {
      command: {
        id: row.id,
        projectId: row.projectId,
        taskId: row.taskId,
        action: row.action,
        state: row.state as SideEffectCommandRecord['state'],
        revision: row.revision,
        leaseEpoch: row.leaseEpoch,
        receipt: row.receipt,
        createdAt: row.createdAt.toISOString(),
      },
      taskBlocked: false,
    };
  });
}

/**
 * Submits an immutable source revision (`implementing -> verifying` or `revision_changed -> verifying`).
 * - Persists `eng.task_revisions` + `eng.revision_authors`.
 * - Increments `tasks.revision` and `tasks.state_version` atomically.
 * - When `revision_changed` occurs from `verifying`/`in_review`/`ready_for_delivery`,
 *   revokes any prior pending/approved human approvals so stale approvals cannot be reused.
 */
export async function submitTaskRevision(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly leaseEpoch: number;
    readonly baseCommitSha: string;
    readonly sourceDigest: string;
    readonly authorPrincipalIds: readonly string[];
  },
): Promise<TaskRevisionRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  assertGitCommitSha(input.baseCommitSha, 'baseCommitSha');
  assertSha256Hex(input.sourceDigest, 'sourceDigest');
  if (input.authorPrincipalIds.length === 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-revision',
      title: 'At least one author principal ID is required for a task revision',
      status: 400,
      category: 'permanent',
      code: 'REVISION_AUTHOR_REQUIRED',
      retriable: false,
    });
  }
  const uniqueAuthors = [
    ...new Set(input.authorPrincipalIds.map((id) => assertUuid(id, 'authorPrincipalId'))),
  ];

  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch);

    const taskRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = taskRows[0];
    if (!task) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Task not found',
        status: 404,
        category: 'permanent',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }

    if (task.cancelIntent) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cancel-active',
        title: 'Cannot submit revision for a cancelled task',
        status: 409,
        category: 'security',
        code: 'CANCEL_INTENT_BLOCKS_REVISION',
        retriable: false,
      });
    }

    const allowedSourceStates = new Set([
      'implementing',
      'verifying',
      'in_review',
      'ready_for_delivery',
    ]);
    if (!allowedSourceStates.has(task.state)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-transition',
        title: `Cannot submit revision from task state '${task.state}'`,
        status: 409,
        category: 'permanent',
        code: 'INVALID_REVISION_TRANSITION',
        retriable: false,
      });
    }

    const isRevisionChanged = task.state !== 'implementing';
    const nextRevision = task.revision + 1;

    const updatedTasks = await tx
      .update(tasks)
      .set({
        state: 'verifying',
        revision: nextRevision,
        sourceDigest: input.sourceDigest,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, task.stateVersion),
        ),
      )
      .returning({ state: tasks.state, stateVersion: tasks.stateVersion });

    const updatedTask = updatedTasks[0];
    if (!updatedTask) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent task state mutation detected during revision submit',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    const insertedRev = await tx
      .insert(taskRevisions)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        revision: nextRevision,
        baseCommitSha: input.baseCommitSha,
        sourceDigest: input.sourceDigest,
      })
      .returning();

    const revRow = insertedRev[0];
    if (!revRow) {
      throw new Error('Failed to insert immutable task_revisions row');
    }

    for (const authorPrincipalId of uniqueAuthors) {
      await tx.insert(revisionAuthors).values({
        id: randomUUID(),
        projectId: input.projectId,
        revisionId: revRow.id,
        principalId: authorPrincipalId,
      });
    }

    // Invalidate prior pending/approved approvals on revision_changed
    if (isRevisionChanged) {
      await tx
        .update(approvals)
        .set({ state: 'revoked' })
        .where(
          and(
            eq(approvals.projectId, input.projectId),
            eq(approvals.taskId, input.taskId),
            lt(approvals.revision, nextRevision),
          ),
        );
    }

    await recordAuditEvent(
      tx,
      input.projectId,
      actor,
      isRevisionChanged ? 'task.revision_changed' : 'task.revision_submitted',
      {
        taskId: input.taskId,
        revision: nextRevision,
        baseCommitSha: input.baseCommitSha,
        sourceDigest: input.sourceDigest,
        previousState: task.state,
        authorCount: uniqueAuthors.length,
      },
    );

    return {
      id: revRow.id,
      projectId: revRow.projectId,
      taskId: revRow.taskId,
      revision: revRow.revision,
      baseCommitSha: revRow.baseCommitSha,
      sourceDigest: revRow.sourceDigest,
      state: updatedTask.state,
      stateVersion: updatedTask.stateVersion,
      authorPrincipalIds: uniqueAuthors,
      createdAt: revRow.createdAt.toISOString(),
    };
  });
}

/**
 * Records actual QA evidence for the current revision (`verifying -> in_review` or `changes_requested`).
 * Verifies the QA artifact file exists on disk and its SHA-256 matches `expectedDigest` (`SEC-03`/`SEC-12`).
 */
export async function recordQaEvidence(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly revision: number;
    readonly kind: string;
    readonly artifactPath: string;
    readonly expectedDigest: string;
    readonly passed: boolean;
  },
): Promise<QaEvidenceRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  assertSha256Hex(input.expectedDigest, 'expectedDigest');

  const absArtifactPath = resolve(input.artifactPath);
  let artifactBytes: Buffer;
  try {
    artifactBytes = readFileSync(absArtifactPath);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-evidence',
      title: 'QA evidence artifact does not exist on disk',
      status: 422,
      category: 'security',
      code: 'INVALID_EVIDENCE_DIGEST',
      retriable: false,
    });
  }

  if (artifactBytes.length === 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-evidence',
      title: 'QA evidence artifact cannot be empty',
      status: 422,
      category: 'security',
      code: 'INVALID_EVIDENCE_DIGEST',
      retriable: false,
    });
  }

  const computedDigest = sha256Hex(artifactBytes);
  if (computedDigest !== input.expectedDigest) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-evidence',
      title: 'QA evidence digest does not match artifact contents',
      status: 422,
      category: 'security',
      code: 'INVALID_EVIDENCE_DIGEST',
      retriable: false,
    });
  }

  return withActorTransaction(db, actor, async (tx) => {
    const taskRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = taskRows[0];
    if (task?.state !== 'verifying' || task.revision !== input.revision) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-revision',
        title: 'QA evidence requires task in verifying state at matching revision',
        status: 409,
        category: 'permanent',
        code: 'STALE_QA_REVISION',
        retriable: false,
      });
    }

    const inserted = await tx
      .insert(evidence)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        revision: input.revision,
        kind: input.kind,
        artifactRef: absArtifactPath,
        digest: computedDigest,
        passed: input.passed,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to persist QA evidence row');
    }

    const nextState = input.passed ? 'in_review' : 'changes_requested';
    const updatedTasks = await tx
      .update(tasks)
      .set({
        state: nextState,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, task.stateVersion),
        ),
      )
      .returning({ state: tasks.state, stateVersion: tasks.stateVersion });

    const updatedTask = updatedTasks[0];
    if (!updatedTask) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent task state change during QA evidence recording',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    await recordAuditEvent(tx, input.projectId, actor, 'qa.evidence_recorded', {
      evidenceId: row.id,
      taskId: input.taskId,
      revision: input.revision,
      digest: row.digest,
      passed: row.passed,
      nextState,
    });

    return {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      revision: row.revision,
      kind: row.kind,
      artifactRef: row.artifactRef,
      digest: row.digest,
      passed: row.passed,
      taskState: updatedTask.state,
      stateVersion: updatedTask.stateVersion,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Submits a mandatory Independent Tech Lead review (`in_review -> ready_for_delivery` or `changes_requested`).
 * - Enforces distinct reviewer identity (`reviewerActor.principalId` NOT in `eng.revision_authors`),
 *   backed by DB RLS `reviewer_id = eng.current_principal_id()` and `trg_prevent_self_review` (`SEC-12`).
 * - Verifies passing QA evidence exists for `(projectId, taskId, revision)` with matching `evidenceDigest` (`SEC-03`/`SEC-12`).
 */
export async function submitIndependentReview(
  db: EngDatabase,
  reviewerActor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly revision: number;
    readonly sourceDigest: string;
    readonly evidenceDigest: string;
    readonly outcome: 'approved' | 'changes_requested';
    readonly findings: Record<string, unknown>;
  },
): Promise<IndependentReviewRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  assertSha256Hex(input.sourceDigest, 'sourceDigest');
  assertSha256Hex(input.evidenceDigest, 'evidenceDigest');

  return withActorTransaction(db, reviewerActor, async (tx) => {
    const taskRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = taskRows[0];
    if (
      task?.state !== 'in_review' ||
      task.revision !== input.revision ||
      task.sourceDigest !== input.sourceDigest
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-review',
        title: 'Task is not in_review at the specified revision and sourceDigest',
        status: 409,
        category: 'security',
        code: 'STALE_REVIEW_TARGET',
        retriable: false,
      });
    }

    // Verify passing QA evidence exists for this exact revision & digest
    const passingEvidence = await tx
      .select()
      .from(evidence)
      .where(
        and(
          eq(evidence.projectId, input.projectId),
          eq(evidence.taskId, input.taskId),
          eq(evidence.revision, input.revision),
          eq(evidence.passed, true),
          eq(evidence.digest, input.evidenceDigest),
        ),
      )
      .limit(1);

    if (!passingEvidence[0]) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:evidence-mismatch',
        title: 'No passing QA evidence matches the supplied revision and evidenceDigest',
        status: 422,
        category: 'security',
        code: 'EVIDENCE_DIGEST_MISMATCH',
        retriable: false,
      });
    }

    // Service-level self-review check (DB trigger trg_prevent_self_review also enforces this)
    const selfAuthorRows = await tx
      .select({ id: revisionAuthors.id })
      .from(taskRevisions)
      .innerJoin(
        revisionAuthors,
        and(
          eq(revisionAuthors.projectId, taskRevisions.projectId),
          eq(revisionAuthors.revisionId, taskRevisions.id),
        ),
      )
      .where(
        and(
          eq(taskRevisions.projectId, input.projectId),
          eq(taskRevisions.taskId, input.taskId),
          eq(taskRevisions.revision, input.revision),
          eq(revisionAuthors.principalId, reviewerActor.principalId),
        ),
      )
      .limit(1);

    if (selfAuthorRows[0]) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:self-review-forbidden',
        title: 'Independent Tech Lead review requires a reviewer distinct from revision authors',
        status: 403,
        category: 'security',
        code: 'SELF_REVIEW_FORBIDDEN',
        retriable: false,
      });
    }

    const inserted = await tx
      .insert(reviews)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        reviewerId: reviewerActor.principalId,
        revision: input.revision,
        sourceDigest: input.sourceDigest,
        evidenceDigest: input.evidenceDigest,
        outcome: input.outcome,
        findings: input.findings,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to persist independent review');
    }

    const nextState = input.outcome === 'approved' ? 'ready_for_delivery' : 'changes_requested';
    const updatedTasks = await tx
      .update(tasks)
      .set({
        state: nextState,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, task.stateVersion),
        ),
      )
      .returning({ state: tasks.state, stateVersion: tasks.stateVersion });

    const updatedTask = updatedTasks[0];
    if (!updatedTask) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent task state mutation detected during review submission',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    await recordAuditEvent(tx, input.projectId, reviewerActor, 'review.submitted', {
      reviewId: row.id,
      taskId: input.taskId,
      revision: input.revision,
      outcome: row.outcome,
      evidenceDigest: row.evidenceDigest,
      nextState,
    });

    return {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      reviewerId: row.reviewerId,
      revision: row.revision,
      sourceDigest: row.sourceDigest,
      evidenceDigest: row.evidenceDigest,
      outcome: row.outcome as 'approved' | 'changes_requested',
      findings: row.findings,
      taskState: updatedTask.state,
      stateVersion: updatedTask.stateVersion,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Requests a human delivery approval bound to the exact revision and canonical `actionDigest`.
 */
export async function requestHumanApproval(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly revision: number;
    readonly actionDigest: string;
    readonly ttlSeconds?: number;
  },
): Promise<HumanApprovalRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  assertSha256Hex(input.actionDigest, 'actionDigest');
  const ttlSeconds = input.ttlSeconds ?? 3600;
  if (ttlSeconds <= 0 || ttlSeconds > 86_400) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-ttl',
      title: 'Approval TTL must be between 1 and 86400 seconds',
      status: 400,
      category: 'permanent',
      code: 'INVALID_APPROVAL_TTL',
      retriable: false,
    });
  }

  return withActorTransaction(db, actor, async (tx) => {
    const inserted = await tx
      .insert(approvals)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        actionDigest: input.actionDigest,
        revision: input.revision,
        state: 'pending',
        expiresAt: sql`now() + make_interval(secs => ${ttlSeconds})`,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to create human approval request');
    }

    await recordAuditEvent(tx, input.projectId, actor, 'approval.requested', {
      approvalId: row.id,
      taskId: row.taskId,
      revision: row.revision,
      actionDigest: row.actionDigest,
    });

    return {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      approverId: row.approverId,
      actionDigest: row.actionDigest,
      revision: row.revision,
      state: row.state as HumanApprovalRecord['state'],
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Decides a pending human approval (`SEC-03`).
 * - Requires `approverActor.actorKind === 'human'`.
 * - Evaluates expiry strictly against PostgreSQL `now()`.
 * - Rejects tampered `expectedActionDigest` with `409 APPROVAL_DIGEST_MISMATCH`.
 */
export async function decideHumanApproval(
  db: EngDatabase,
  approverActor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly approvalId: string;
    readonly expectedActionDigest: string;
    readonly decision: 'approved' | 'rejected';
    readonly expectedTaskId?: string;
    readonly expectedRevision?: number;
    readonly device?: { readonly id: string; readonly expiresAtSeconds: number };
  },
): Promise<HumanApprovalRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.approvalId, 'approvalId');
  assertSha256Hex(input.expectedActionDigest, 'expectedActionDigest');

  return withActorTransaction(db, approverActor, async (tx) => {
    const principalRows = await tx
      .select({ actorKind: principals.actorKind })
      .from(principals)
      .where(eq(principals.id, approverActor.principalId))
      .limit(1);

    if (principalRows[0]?.actorKind !== 'human') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:human-approver-required',
        title: 'Delivery approval requires an authenticated human principal',
        status: 403,
        category: 'security',
        code: 'HUMAN_APPROVER_REQUIRED',
        retriable: false,
      });
    }
    const permission = await tx.execute<{ allowed: boolean }>(
      sql`select (${canDecideProjectApproval(input.projectId)}) as allowed`,
    );
    if (!permission.rows[0]?.allowed) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-permission-denied',
        title: 'Project approval permission is required',
        status: 403,
        category: 'security',
        code: 'APPROVAL_PERMISSION_DENIED',
        retriable: false,
      });
    }
    const existing = await tx
      .select({
        row: approvals,
        isNotExpired: sql<boolean>`${approvals.expiresAt} > clock_timestamp()`,
      })
      .from(approvals)
      .where(and(eq(approvals.projectId, input.projectId), eq(approvals.id, input.approvalId)))
      .limit(1);

    const found = existing[0];
    if (!found) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Approval record not found',
        status: 404,
        category: 'permanent',
        code: 'APPROVAL_NOT_FOUND',
        retriable: false,
      });
    }

    if (found.row.state !== 'pending') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-not-pending',
        title: `Approval is already in state '${found.row.state}'`,
        status: 409,
        category: 'security',
        code: 'APPROVAL_NOT_PENDING',
        retriable: false,
      });
    }

    if (!found.isNotExpired) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-expired',
        title: 'Approval has expired according to database clock',
        status: 409,
        category: 'security',
        code: 'APPROVAL_EXPIRED',
        retriable: false,
      });
    }

    if (found.row.actionDigest !== input.expectedActionDigest) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-digest-mismatch',
        title: 'Approval actionDigest does not match expected revision/review digest',
        status: 409,
        category: 'security',
        code: 'APPROVAL_DIGEST_MISMATCH',
        retriable: false,
      });
    }

    const [task] = await tx
      .select({ revision: tasks.revision, state: tasks.state, cancelIntent: tasks.cancelIntent })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, found.row.taskId)))
      .for('update');
    if (
      !task ||
      task.revision !== found.row.revision ||
      task.cancelIntent ||
      task.state === 'cancelled' ||
      task.state === 'cancel_requested' ||
      (input.expectedTaskId !== undefined && input.expectedTaskId !== found.row.taskId) ||
      (input.expectedRevision !== undefined && input.expectedRevision !== found.row.revision)
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-stale',
        title: 'Approval does not match the current task revision',
        status: 409,
        category: 'security',
        code: 'APPROVAL_REVISION_MISMATCH',
        retriable: false,
      });
    }
    if (input.device) {
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.id, input.device.id),
            eq(devices.principalId, approverActor.principalId),
            isNull(devices.revokedAt),
            sql`clock_timestamp() < to_timestamp(${input.device.expiresAtSeconds})`,
          ),
        )
        .for('share');
      if (!device) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:approval-device-denied',
          title: 'Device grant is no longer valid',
          status: 403,
          category: 'security',
          code: 'APPROVAL_DEVICE_DENIED',
          retriable: false,
        });
      }
    }

    const updated = await tx
      .update(approvals)
      .set({
        state: input.decision,
        approverId: approverActor.principalId,
      })
      .where(
        and(
          eq(approvals.id, found.row.id),
          eq(approvals.projectId, input.projectId),
          eq(approvals.taskId, found.row.taskId),
          eq(approvals.revision, found.row.revision),
          eq(approvals.actionDigest, input.expectedActionDigest),
          eq(approvals.state, 'pending'),
          sql`${approvals.expiresAt} > clock_timestamp()`,
          canDecideProjectApproval(input.projectId),
          input.device
            ? sql`clock_timestamp() < to_timestamp(${input.device.expiresAtSeconds})`
            : undefined,
        ),
      )
      .returning();

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:approval-changed',
        title: 'Approval changed before the decision could be recorded',
        status: 409,
        category: 'security',
        code: 'APPROVAL_CONCURRENT_RESOLUTION',
        retriable: false,
      });
    }
    await recordAuditEvent(tx, input.projectId, approverActor, `approval.${input.decision}`, {
      approvalId: row.id,
      taskId: row.taskId,
      revision: row.revision,
      actionDigest: row.actionDigest,
    });

    return approvalRecord(row);
  });
}

/**
 * Delivers a reviewed task (`ready_for_delivery -> completed`) enforcing `all_gates_current`:
 * 1. Task is in `ready_for_delivery`, `cancel_intent = false`, matching `revision` & `sourceDigest`.
 * 2. `task_revisions.base_commit_sha === currentTargetBranchHeadSha` (blocks stale-base delivery).
 * 3. Passing `eng.evidence` exists for `(projectId, taskId, revision)`.
 * 4. Approved independent `eng.reviews` row exists (`reviewer_id` not in `revision_authors`) matching `sourceDigest` & `evidenceDigest`.
 * 5. Approved, non-expired (`expires_at > now()`) human `eng.approvals` row exists with exact `actionDigest`.
 * 6. Persists immutable `eng.deliveries` + transitions task to `completed` + audit event atomically.
 */
export async function deliverReviewedTask(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly revision: number;
    readonly sourceDigest: string;
    readonly currentTargetBranchHeadSha: string;
    readonly reviewId: string;
    readonly approvalId: string;
  },
): Promise<DeliveryRecord> {
  assertUuid(input.projectId, 'projectId');
  assertUuid(input.taskId, 'taskId');
  assertUuid(input.reviewId, 'reviewId');
  assertUuid(input.approvalId, 'approvalId');
  assertSha256Hex(input.sourceDigest, 'sourceDigest');
  assertGitCommitSha(input.currentTargetBranchHeadSha, 'currentTargetBranchHeadSha');

  return withActorTransaction(db, actor, async (tx) => {
    const taskRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = taskRows[0];
    if (
      task?.state !== 'ready_for_delivery' ||
      task.cancelIntent ||
      task.revision !== input.revision ||
      task.sourceDigest !== input.sourceDigest
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:delivery-gate-failed',
        title: 'Task is not ready_for_delivery at the specified revision/sourceDigest',
        status: 409,
        category: 'security',
        code: 'DELIVERY_GATE_FAILED',
        retriable: false,
      });
    }

    const revRows = await tx
      .select()
      .from(taskRevisions)
      .where(
        and(
          eq(taskRevisions.projectId, input.projectId),
          eq(taskRevisions.taskId, input.taskId),
          eq(taskRevisions.revision, input.revision),
        ),
      )
      .limit(1);

    const rev = revRows[0];
    if (!rev || rev.sourceDigest !== input.sourceDigest) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:revision-mismatch',
        title: 'Immutable task_revisions record missing or digest mismatch',
        status: 409,
        category: 'security',
        code: 'REVISION_DIGEST_MISMATCH',
        retriable: false,
      });
    }

    if (rev.baseCommitSha !== input.currentTargetBranchHeadSha) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-base-commit',
        title:
          'Target branch HEAD advanced since revision creation; re-verify new revision before delivery',
        status: 409,
        category: 'security',
        code: 'STALE_BASE_COMMIT',
        retriable: false,
      });
    }

    const reviewRows = await tx
      .select()
      .from(reviews)
      .where(
        and(
          eq(reviews.projectId, input.projectId),
          eq(reviews.taskId, input.taskId),
          eq(reviews.id, input.reviewId),
          eq(reviews.revision, input.revision),
          eq(reviews.sourceDigest, input.sourceDigest),
          eq(reviews.outcome, 'approved'),
        ),
      )
      .limit(1);

    const review = reviewRows[0];
    if (!review) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:missing-approved-review',
        title: 'Approved independent Tech Lead review is missing for this revision',
        status: 409,
        category: 'security',
        code: 'MISSING_APPROVED_REVIEW',
        retriable: false,
      });
    }

    const passingQaRows = await tx
      .select()
      .from(evidence)
      .where(
        and(
          eq(evidence.projectId, input.projectId),
          eq(evidence.taskId, input.taskId),
          eq(evidence.revision, input.revision),
          eq(evidence.digest, review.evidenceDigest),
          eq(evidence.passed, true),
        ),
      )
      .orderBy(desc(evidence.createdAt))
      .limit(1);

    if (!passingQaRows[0]) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:missing-qa-evidence',
        title: 'Passing QA evidence for reviewed digest is missing',
        status: 409,
        category: 'security',
        code: 'MISSING_QA_EVIDENCE',
        retriable: false,
      });
    }

    const expectedActionDigest = computeDeliveryActionDigest({
      projectId: input.projectId,
      taskId: input.taskId,
      revision: input.revision,
      sourceDigest: input.sourceDigest,
      reviewId: review.id,
      evidenceDigest: review.evidenceDigest,
    });

    const approvalRows = await tx
      .select({
        row: approvals,
        isNotExpired: sql<boolean>`${approvals.expiresAt} > now()`,
      })
      .from(approvals)
      .where(
        and(
          eq(approvals.projectId, input.projectId),
          eq(approvals.taskId, input.taskId),
          eq(approvals.id, input.approvalId),
          eq(approvals.revision, input.revision),
          eq(approvals.state, 'approved'),
        ),
      )
      .limit(1);

    const approvalMatch = approvalRows[0];
    if (
      !approvalMatch?.isNotExpired ||
      !approvalMatch.row.approverId ||
      approvalMatch.row.actionDigest !== expectedActionDigest
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:missing-human-approval',
        title: 'Current non-expired human approval with matching actionDigest is required',
        status: 409,
        category: 'security',
        code: 'MISSING_OR_STALE_APPROVAL',
        retriable: false,
      });
    }

    const manifestDigest = sha256Hex(
      JSON.stringify({
        approvalId: approvalMatch.row.id,
        baseCommitSha: rev.baseCommitSha,
        evidenceDigest: review.evidenceDigest,
        projectId: input.projectId,
        reviewId: review.id,
        revision: input.revision,
        sourceDigest: input.sourceDigest,
        taskId: input.taskId,
      }),
    );

    const insertedDelivery = await tx
      .insert(deliveries)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        revision: input.revision,
        reviewId: review.id,
        reviewOutcome: 'approved',
        manifestDigest,
      })
      .returning();

    const deliveryRow = insertedDelivery[0];
    if (!deliveryRow) {
      throw new Error('Failed to persist delivery attestation');
    }

    const updatedTasks = await tx
      .update(tasks)
      .set({
        state: 'completed',
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, task.stateVersion),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const updatedTask = updatedTasks[0];
    if (!updatedTask) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent task state mutation detected during delivery',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    await recordAuditEvent(tx, input.projectId, actor, 'task.delivered', {
      deliveryId: deliveryRow.id,
      taskId: input.taskId,
      revision: input.revision,
      reviewId: review.id,
      approvalId: approvalMatch.row.id,
      manifestDigest: deliveryRow.manifestDigest,
    });

    return {
      id: deliveryRow.id,
      projectId: deliveryRow.projectId,
      taskId: deliveryRow.taskId,
      revision: deliveryRow.revision,
      reviewId: deliveryRow.reviewId,
      manifestDigest: deliveryRow.manifestDigest,
      taskState: 'completed',
      stateVersion: updatedTask.stateVersion,
      createdAt: deliveryRow.createdAt.toISOString(),
    };
  });
}
