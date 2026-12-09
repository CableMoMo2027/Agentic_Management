import { createHash, randomUUID } from 'node:crypto';
import {
  type CommandReceipt,
  CommandReceiptSchema,
  type CreateTaskRequest,
  CreateTaskRequestSchema,
  IdempotencyKeySchema,
  type SubmitCommandRequest,
  SubmitCommandRequestSchema,
  type TaskSummary,
  TaskSummarySchema,
} from '@agentic-management/contracts';
import {
  agents,
  and,
  asc,
  checkpoints,
  commandJournal,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  eq,
  principals,
  runnerLeases,
  runs,
  sql,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';

export interface PersistedCheckpoint {
  readonly id: string;
  readonly projectId: string;
  readonly runId: string;
  readonly revision: number;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly state: Record<string, unknown>;
  readonly createdAt: string;
}

export async function createDurableTask(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
  input: CreateTaskRequest,
): Promise<TaskSummary> {
  const parsed = CreateTaskRequestSchema.parse(input);
  const row = await withActorTransaction(db, actor, async (tx) => {
    const inserted = await tx
      .insert(tasks)
      .values({
        id: randomUUID(),
        projectId,
        requirement: parsed.requirement,
        controlMode: parsed.controlMode,
        state: 'draft',
      })
      .returning();
    return inserted[0];
  });

  if (!row) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:internal-error',
      title: 'Failed to create task',
      status: 500,
      category: 'transient',
      code: 'TASK_CREATE_FAILED',
      retriable: true,
    });
  }

  return TaskSummarySchema.parse({
    id: row.id,
    projectId: row.projectId,
    requirement: row.requirement,
    controlMode: row.controlMode,
    state: row.state,
    revision: row.revision,
    stateVersion: row.stateVersion,
    createdAt: row.createdAt.toISOString(),
  });
}

export async function listDurableTasks(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
): Promise<TaskSummary[]> {
  const rows = await withActorTransaction(db, actor, async (tx) =>
    tx
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .orderBy(asc(tasks.createdAt), asc(tasks.id)),
  );
  return rows.map((row) =>
    TaskSummarySchema.parse({
      id: row.id,
      projectId: row.projectId,
      requirement: row.requirement,
      controlMode: row.controlMode,
      state: row.state,
      revision: row.revision,
      stateVersion: row.stateVersion,
      createdAt: row.createdAt.toISOString(),
    }),
  );
}

function mapCommandReceipt(row: typeof commandJournal.$inferSelect): CommandReceipt {
  return CommandReceiptSchema.parse({
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    action: row.action,
    state: row.state,
    revision: row.revision,
    leaseEpoch: row.leaseEpoch,
    createdAt: row.createdAt.toISOString(),
  });
}

/** Journals a command against the active lease and current task revision. */
export async function submitDurableCommand(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  deviceId: string,
  rawIdempotencyKey: string,
  input: SubmitCommandRequest,
  executionMode?: 'local-model',
): Promise<CommandReceipt> {
  const idempotencyKey = IdempotencyKeySchema.parse(rawIdempotencyKey);
  const parsed = SubmitCommandRequestSchema.parse(input);

  return withActorTransaction(db, actor, async (tx) => {
    const staleLease = () =>
      new RunnerProblemError({
        type: 'urn:agentic:problem:stale-lease',
        title: 'Runner lease is missing, expired, or stale',
        status: 409,
        category: 'security',
        code: 'STALE_LEASE_EPOCH',
        retriable: false,
      });
    // A valid lease holder is the workspace owner who bound their own device.
    const [lease] = await tx
      .select({
        deviceId: runnerLeases.deviceId,
        epoch: runnerLeases.epoch,
      })
      .from(runnerLeases)
      .where(eq(runnerLeases.projectId, parsed.projectId))
      .for('share');
    if (!lease || lease.deviceId !== deviceId || lease.epoch !== parsed.leaseEpoch) {
      throw staleLease();
    }
    const checkExpiry = async () => {
      const [current] = await tx
        .select({ isActive: sql<boolean>`${runnerLeases.expiresAt} > clock_timestamp()` })
        .from(runnerLeases)
        .where(eq(runnerLeases.projectId, parsed.projectId));
      if (!current?.isActive) throw staleLease();
    };
    await checkExpiry();

    const requestDigest = createHash('sha256')
      .update(JSON.stringify(executionMode ? { ...parsed, executionMode } : parsed))
      .digest('hex');
    const commandScope = and(
      eq(commandJournal.projectId, parsed.projectId),
      eq(commandJournal.principalId, actor.principalId),
      eq(commandJournal.action, parsed.action),
      eq(commandJournal.idempotencyKey, idempotencyKey),
    );
    const getPrior = async (): Promise<CommandReceipt | undefined> => {
      const [prior] = await tx.select().from(commandJournal).where(commandScope).limit(1);
      if (!prior) return undefined;
      if (prior.requestDigest !== requestDigest) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:idempotency-conflict',
          title: 'Idempotency-Key reused with different command payload',
          status: 409,
          category: 'permanent',
          code: 'IDEMPOTENCY_KEY_MISMATCH',
          retriable: false,
        });
      }
      return mapCommandReceipt(prior);
    };
    const prior = await getPrior();
    if (prior) return prior;

    const [task] = await tx
      .select({ revision: tasks.revision })
      .from(tasks)
      .where(and(eq(tasks.projectId, parsed.projectId), eq(tasks.id, parsed.taskId)))
      .for('share');
    if (!task) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:task-not-found',
        title: 'Task not found in the selected project',
        status: 404,
        category: 'security',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }
    if (task.revision !== parsed.expectedRevision) {
      // A concurrent acceptance may have finished while this transaction waited for the task.
      await checkExpiry();
      const concurrent = await getPrior();
      if (concurrent) return concurrent;
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:task-revision-mismatch',
        title: 'Task revision changed before the command was accepted',
        status: 409,
        category: 'permanent',
        code: 'TASK_REVISION_MISMATCH',
        retriable: false,
      });
    }

    const [inserted] = await tx
      .insert(commandJournal)
      .values({
        id: randomUUID(),
        projectId: parsed.projectId,
        taskId: parsed.taskId,
        principalId: actor.principalId,
        action: parsed.action,
        idempotencyKey,
        requestDigest,
        revision: parsed.expectedRevision,
        leaseEpoch: parsed.leaseEpoch,
        state: 'accepted',
        expiresAt: sql`now() + interval '1 hour'`,
        receipt: { acceptedByDeviceId: deviceId },
      })
      .onConflictDoNothing({
        target: [
          commandJournal.projectId,
          commandJournal.principalId,
          commandJournal.action,
          commandJournal.idempotencyKey,
        ],
      })
      .returning();

    await checkExpiry();
    if (inserted) return mapCommandReceipt(inserted);
    const concurrent = await getPrior();
    if (concurrent) return concurrent;
    throw new Error('Could not reconcile the existing command journal entry');
  });
}

export async function getDurableCommand(
  db: EngDatabase,
  actor: DbActorContext,
  commandId: string,
): Promise<CommandReceipt | null> {
  const rows = await withActorTransaction(db, actor, async (tx) =>
    tx.select().from(commandJournal).where(eq(commandJournal.id, commandId)).limit(1),
  );
  const row = rows[0];
  return row ? mapCommandReceipt(row) : null;
}

export async function persistRunCheckpoint(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly leaseEpoch: number;
    readonly revision: number;
    readonly artifactRef: string;
    readonly checkpointState: Record<string, unknown>;
  },
): Promise<PersistedCheckpoint> {
  const artifactDigest = createHash('sha256')
    .update(JSON.stringify(input.checkpointState))
    .digest('hex');

  const row = await withActorTransaction(db, actor, async (tx) => {
    const leaseRows = await tx
      .select({
        epoch: runnerLeases.epoch,
        isActive: sql<boolean>`${runnerLeases.expiresAt} > now()`,
      })
      .from(runnerLeases)
      .where(eq(runnerLeases.projectId, input.projectId))
      .limit(1);

    const lease = leaseRows[0];
    if (!lease?.isActive || lease.epoch !== input.leaseEpoch) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-lease',
        title: 'Cannot persist checkpoint with missing, expired, or stale lease epoch',
        status: 409,
        category: 'security',
        code: 'STALE_LEASE_EPOCH',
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
      role: 'backend',
      modelRef: 'local-baseline',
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
        artifactRef: input.artifactRef,
        artifactDigest,
        state: input.checkpointState,
      })
      .returning();
    return inserted[0];
  });

  if (!row) {
    throw new Error('Failed to persist checkpoint');
  }

  return {
    id: row.id,
    projectId: row.projectId,
    runId: row.runId,
    revision: row.revision,
    artifactRef: row.artifactRef,
    artifactDigest: row.artifactDigest,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getDurableCheckpoint(
  db: EngDatabase,
  actor: DbActorContext,
  checkpointId: string,
): Promise<PersistedCheckpoint | null> {
  const rows = await withActorTransaction(db, actor, async (tx) =>
    tx.select().from(checkpoints).where(eq(checkpoints.id, checkpointId)).limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    runId: row.runId,
    revision: row.revision,
    artifactRef: row.artifactRef,
    artifactDigest: row.artifactDigest,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
  };
}
