import { randomUUID } from 'node:crypto';
import {
  agents,
  and,
  asc,
  auditEvents,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  eq,
  principals,
  runnerLeases,
  sql,
  taskDependencies,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';
import { inspectAndValidateWorktreeDiff } from './git-worktree.js';
import { sanitizeToolOutput } from './policy-broker.js';

export type AgentRoleName = 'pm' | 'tech_lead' | 'ux_ui' | 'frontend' | 'backend' | 'qa';

export interface AgentRoleDefinition {
  readonly role: AgentRoleName;
  readonly displayName: string;
  readonly responsibility: string;
  readonly canApproveIntegratedReview: boolean;
  readonly requiresIndependentReviewer: boolean;
}

/**
 * Six confirmed logical roles (Decision 005/006).
 * Logical role count is strictly decoupled from concurrent container/process count.
 */
export const SIX_AGENT_ROLES: Readonly<Record<AgentRoleName, AgentRoleDefinition>> = {
  pm: {
    role: 'pm',
    displayName: 'Project Manager',
    responsibility: 'Requirements, planning, DAG dependencies, and acceptance criteria',
    canApproveIntegratedReview: false,
    requiresIndependentReviewer: false,
  },
  tech_lead: {
    role: 'tech_lead',
    displayName: 'Tech Lead',
    responsibility:
      'Architecture, technical decisions, and mandatory independent integrated review',
    canApproveIntegratedReview: true,
    requiresIndependentReviewer: true,
  },
  ux_ui: {
    role: 'ux_ui',
    displayName: 'UX/UI Designer',
    responsibility: 'User flows, design system, and accessibility acceptance',
    canApproveIntegratedReview: false,
    requiresIndependentReviewer: true,
  },
  frontend: {
    role: 'frontend',
    displayName: 'Frontend Developer',
    responsibility: 'Client UI implementation, state, and checks',
    canApproveIntegratedReview: false,
    requiresIndependentReviewer: true,
  },
  backend: {
    role: 'backend',
    displayName: 'Backend Developer',
    responsibility: 'API, database schema, business logic, and checks',
    canApproveIntegratedReview: false,
    requiresIndependentReviewer: true,
  },
  qa: {
    role: 'qa',
    displayName: 'QA Engineer',
    responsibility: 'Actual behavioral verification, regression evidence, and defect reporting',
    canApproveIntegratedReview: false,
    requiresIndependentReviewer: false,
  },
};

export interface ResourceSnapshot {
  readonly availableMemoryMb: number;
  readonly minHeadroomMb: number;
  readonly perWorkerMemoryMb: number;
  readonly availableCpuCores: number;
  readonly perWorkerCpuCores: number;
  readonly availablePids: number;
  readonly perWorkerPids: number;
  readonly policyMaxConcurrent: number;
  readonly activeWorkers: number;
  readonly hysteresisMb?: number;
  readonly previousPressureState?: 'normal' | 'pressured';
}

export interface ResourceAdmissionDecision {
  readonly admitCount: number;
  readonly pressureState: 'normal' | 'pressured';
  readonly limitingFactor: 'memory' | 'cpu' | 'pids' | 'policy' | 'active_cap' | 'hysteresis';
  readonly maxTotalWorkers: number;
}

export interface RegisteredProjectAgent {
  readonly id: string;
  readonly projectId: string;
  readonly principalId: string;
  readonly role: AgentRoleName;
  readonly modelRef: string;
}

export interface ScopedAgentMessage {
  readonly id: string;
  readonly projectId: string;
  readonly fromAgentId: string;
  readonly toAgentId: string;
  readonly taskId: string;
  readonly sanitizedBody: string;
  readonly truncated: boolean;
  readonly createdAt: string;
}

export interface WorktreeFileConflict {
  readonly filePath: string;
  readonly taskIds: readonly string[];
}

const RESUME_TARGET_MAP: Readonly<Record<string, string>> = {
  discovery: 'discovery',
  planned: 'planned',
  queued: 'queued',
  implementing: 'queued',
  verifying: 'verifying',
  in_review: 'in_review',
  changes_requested: 'changes_requested',
  ready_for_delivery: 'ready_for_delivery',
};

async function recordAudit(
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

async function assertActiveLease(
  tx: EngTransaction,
  projectId: string,
  expectedLeaseEpoch: number,
  expectedDeviceId: string,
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
    lease.deviceId !== expectedDeviceId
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

/**
 * Pure adaptive resource admission calculator (`PERF-08`, `REC-05`, `PERFORMANCE_BUDGET.md`).
 * Uses `min(memory, cpu, pids, policy)` while reserving OS/Owner headroom and applying hysteresis.
 * Never guarantees 6 concurrent containers for 6 logical roles.
 */
export function computeResourceAdmission(snapshot: ResourceSnapshot): ResourceAdmissionDecision {
  const hysteresisMb = snapshot.hysteresisMb ?? 512;
  const effectiveMinHeadroom =
    snapshot.previousPressureState === 'pressured'
      ? snapshot.minHeadroomMb + hysteresisMb
      : snapshot.minHeadroomMb;

  const usableMemoryMb = snapshot.availableMemoryMb - effectiveMinHeadroom;
  if (usableMemoryMb < snapshot.perWorkerMemoryMb) {
    return {
      admitCount: 0,
      pressureState: 'pressured',
      limitingFactor:
        snapshot.previousPressureState === 'pressured' &&
        snapshot.availableMemoryMb - snapshot.minHeadroomMb >= snapshot.perWorkerMemoryMb
          ? 'hysteresis'
          : 'memory',
      maxTotalWorkers: snapshot.activeWorkers,
    };
  }

  const memSlots = Math.floor(usableMemoryMb / snapshot.perWorkerMemoryMb);
  const cpuSlots = Math.floor(snapshot.availableCpuCores / snapshot.perWorkerCpuCores);
  const pidSlots = Math.floor(snapshot.availablePids / snapshot.perWorkerPids);
  const policyRemaining = Math.max(0, snapshot.policyMaxConcurrent - snapshot.activeWorkers);

  const admitCount = Math.max(0, Math.min(memSlots, cpuSlots, pidSlots, policyRemaining));
  const maxTotalWorkers = snapshot.activeWorkers + admitCount;

  let limitingFactor: ResourceAdmissionDecision['limitingFactor'] = 'policy';
  if (admitCount === 0 && policyRemaining === 0) {
    limitingFactor = 'active_cap';
  } else if (admitCount === memSlots) {
    limitingFactor = 'memory';
  } else if (admitCount === cpuSlots) {
    limitingFactor = 'cpu';
  } else if (admitCount === pidSlots) {
    limitingFactor = 'pids';
  }

  return {
    admitCount,
    pressureState: admitCount === 0 && memSlots === 0 ? 'pressured' : 'normal',
    limitingFactor,
    maxTotalWorkers,
  };
}

/**
 * Registers a logical role agent scoped strictly to a single project.
 */
export async function registerProjectAgent(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly role: AgentRoleName;
    readonly modelRef: string;
  },
): Promise<RegisteredProjectAgent> {
  return withActorTransaction(db, actor, async (tx) => {
    const principalId = randomUUID();
    await tx.insert(principals).values({
      id: principalId,
      issuer: actor.issuer,
      subject: `agent:${input.role}:${principalId}`,
      actorKind: 'agent',
    });

    const agentId = randomUUID();
    const inserted = await tx
      .insert(agents)
      .values({
        id: agentId,
        projectId: input.projectId,
        principalId,
        actorKind: 'agent',
        role: input.role,
        modelRef: input.modelRef,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to register project agent');
    }

    return {
      id: row.id,
      projectId: row.projectId,
      principalId: row.principalId,
      role: row.role as AgentRoleName,
      modelRef: row.modelRef,
    };
  });
}

/**
 * Adds a DAG dependency edge (`taskId` depends on `dependsOn`) in `eng.task_dependencies`.
 * Rejects self-edges and any cycle across existing project DAG edges (`422 DAG_CYCLE_DETECTED`).
 */
export async function registerTaskDependency(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly dependsOn: string;
  },
): Promise<{ readonly id: string; readonly taskId: string; readonly dependsOn: string }> {
  if (input.taskId === input.dependsOn) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:dag-cycle',
      title: 'A task cannot depend on itself',
      status: 422,
      category: 'permanent',
      code: 'DAG_CYCLE_DETECTED',
      retriable: false,
    });
  }

  return withActorTransaction(db, actor, async (tx) => {
    const existingEdges = await tx
      .select({
        taskId: taskDependencies.taskId,
        dependsOn: taskDependencies.dependsOn,
      })
      .from(taskDependencies)
      .where(eq(taskDependencies.projectId, input.projectId));

    // Build adjacency list: node -> prerequisites it depends on
    const adj = new Map<string, string[]>();
    for (const edge of existingEdges) {
      const list = adj.get(edge.taskId) ?? [];
      list.push(edge.dependsOn);
      adj.set(edge.taskId, list);
    }

    // Adding edge (taskId -> dependsOn) creates a cycle iff taskId is reachable from dependsOn
    const visited = new Set<string>();
    const stack = [input.dependsOn];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || visited.has(current)) continue;
      if (current === input.taskId) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:dag-cycle',
          title: 'Adding dependency would introduce a cycle in the task DAG',
          status: 422,
          category: 'permanent',
          code: 'DAG_CYCLE_DETECTED',
          retriable: false,
        });
      }
      visited.add(current);
      const nexts = adj.get(current) ?? [];
      for (const n of nexts) {
        if (!visited.has(n)) stack.push(n);
      }
    }

    const inserted = await tx
      .insert(taskDependencies)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: input.taskId,
        dependsOn: input.dependsOn,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to persist task dependency');
    }

    await recordAudit(tx, input.projectId, actor, 'dag.dependency_added', {
      taskId: input.taskId,
      dependsOn: input.dependsOn,
    });

    return { id: row.id, taskId: row.taskId, dependsOn: row.dependsOn };
  });
}

/**
 * Transitions `draft -> discovery` (`start_discovery`, `scope_authorized`) with CAS on `state_version`.
 */
export async function startTaskDiscovery(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly expectedStateVersion: number;
  },
): Promise<{ readonly state: 'discovery'; readonly stateVersion: number }> {
  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({
        state: 'discovery',
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'draft'),
          eq(tasks.stateVersion, input.expectedStateVersion),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:transition-conflict',
        title: 'Task must be in draft state with matching state_version to start discovery',
        status: 409,
        category: 'permanent',
        code: 'DISCOVERY_START_REJECTED',
        retriable: false,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.discovery_started', {
      taskId: input.taskId,
      stateVersion: row.stateVersion,
    });

    return { state: 'discovery', stateVersion: row.stateVersion };
  });
}

/**
 * Transitions `discovery -> planned` (`plan_accepted`, `requirements_acceptance_dag`) with CAS on `state_version`.
 */
export async function acceptTaskPlan(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly expectedStateVersion: number;
    readonly acceptance: Record<string, unknown>;
  },
): Promise<{ readonly state: 'planned'; readonly stateVersion: number }> {
  if (Object.keys(input.acceptance).length === 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:acceptance-required',
      title: 'Plan acceptance requires non-empty testable acceptance criteria',
      status: 400,
      category: 'permanent',
      code: 'ACCEPTANCE_CRITERIA_REQUIRED',
      retriable: false,
    });
  }

  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({
        state: 'planned',
        acceptance: input.acceptance,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'discovery'),
          eq(tasks.stateVersion, input.expectedStateVersion),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:transition-conflict',
        title: 'Task must be in discovery state with matching state_version to accept plan',
        status: 409,
        category: 'permanent',
        code: 'PLAN_ACCEPT_REJECTED',
        retriable: false,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.plan_accepted', {
      taskId: input.taskId,
      stateVersion: row.stateVersion,
    });

    return { state: 'planned', stateVersion: row.stateVersion };
  });
}

/**
 * Transitions strictly `planned -> queued` (`enqueue`, `plan_valid`) with CAS on `state_version`.
 * Rejects `draft` or `discovery` tasks to prevent bypassing `start_discovery` and `plan_accepted`.
 */
export async function enqueuePlannedTask(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly expectedStateVersion: number;
  },
): Promise<{ readonly state: 'queued'; readonly stateVersion: number }> {
  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({
        state: 'queued',
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'planned'),
          eq(tasks.stateVersion, input.expectedStateVersion),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:transition-conflict',
        title: 'Task could not be enqueued due to state or state_version guard',
        status: 409,
        category: 'permanent',
        code: 'ENQUEUE_REJECTED',
        retriable: false,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.enqueued', {
      taskId: input.taskId,
      stateVersion: row.stateVersion,
    });

    return { state: 'queued', stateVersion: row.stateVersion };
  });
}

/**
 * Schedules ready `queued` tasks into `implementing` under active runner lease fencing (`SEC-02`, `REC-05`, `PERF-08`):
 * - Independent tasks whose upstream `task_dependencies` are all `completed` can overlap.
 * - Dependent tasks with incomplete prerequisites wait in `queued`.
 * - Bounded by `computeResourceAdmission(resourceSnapshot)` (never OOMs or requires 6 containers).
 * - Uses CAS on `(state = 'queued', state_version, cancel_intent = false)` so competing workers cannot duplicate-start a task.
 */
export async function scheduleReadyTasks(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly deviceId: string;
    readonly leaseEpoch: number;
    readonly resources: ResourceSnapshot;
    readonly taskId?: string;
  },
): Promise<{
  readonly admittedTaskIds: readonly string[];
  readonly waitingOnDependencies: readonly string[];
  readonly queuedDueToResources: readonly string[];
  readonly admission: ResourceAdmissionDecision;
}> {
  const admission = computeResourceAdmission(input.resources);

  return withActorTransaction(db, actor, async (tx) => {
    await assertActiveLease(tx, input.projectId, input.leaseEpoch, input.deviceId);

    const allTasks = await tx
      .select({
        id: tasks.id,
        state: tasks.state,
        stateVersion: tasks.stateVersion,
        cancelIntent: tasks.cancelIntent,
      })
      .from(tasks)
      .where(eq(tasks.projectId, input.projectId))
      .orderBy(asc(tasks.createdAt), asc(tasks.id));

    const stateById = new Map(allTasks.map((t) => [t.id, t.state]));

    const edges = await tx
      .select({
        taskId: taskDependencies.taskId,
        dependsOn: taskDependencies.dependsOn,
      })
      .from(taskDependencies)
      .where(eq(taskDependencies.projectId, input.projectId));

    const depsByTask = new Map<string, string[]>();
    for (const edge of edges) {
      const list = depsByTask.get(edge.taskId) ?? [];
      list.push(edge.dependsOn);
      depsByTask.set(edge.taskId, list);
    }

    const readyCandidates: { id: string; stateVersion: number }[] = [];
    const waitingOnDependencies: string[] = [];

    for (const t of allTasks) {
      if (input.taskId && t.id !== input.taskId) continue;
      if (t.state !== 'queued' || t.cancelIntent) continue;
      const deps = depsByTask.get(t.id) ?? [];
      const allDepsCompleted = deps.every((depId) => stateById.get(depId) === 'completed');
      if (allDepsCompleted) {
        readyCandidates.push({ id: t.id, stateVersion: t.stateVersion });
      } else {
        waitingOnDependencies.push(t.id);
      }
    }

    const admittedTaskIds: string[] = [];
    const queuedDueToResources: string[] = [];

    for (const candidate of readyCandidates) {
      if (admittedTaskIds.length >= admission.admitCount) {
        queuedDueToResources.push(candidate.id);
        continue;
      }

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
            eq(tasks.id, candidate.id),
            eq(tasks.state, 'queued'),
            eq(tasks.stateVersion, candidate.stateVersion),
            eq(tasks.cancelIntent, false),
          ),
        )
        .returning({ id: tasks.id });

      if (updated[0]) {
        admittedTaskIds.push(updated[0].id);
        await recordAudit(tx, input.projectId, actor, 'scheduler.task_admitted', {
          taskId: updated[0].id,
          leaseEpoch: input.leaseEpoch,
          limitingFactor: admission.limitingFactor,
        });
      }
    }

    return {
      admittedTaskIds,
      waitingOnDependencies,
      queuedDueToResources,
      admission,
    };
  });
}

/**
 * Task DAG cascade (`TRANSITION_GUARDS.md` line 93):
 * When a prerequisite task reaches `failed` or `cancelled`, dependent tasks in `planned` or `queued`
 * transition to `blocked` with reason `upstream_dependency_terminal` and preserved `resume_target_state`.
 */
export async function cascadeUpstreamTerminalFailure(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly failedOrCancelledTaskId: string;
  },
): Promise<{ readonly blockedTaskIds: readonly string[] }> {
  return withActorTransaction(db, actor, async (tx) => {
    const upstreamRows = await tx
      .select({ state: tasks.state })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.failedOrCancelledTaskId)))
      .limit(1);

    const upstreamState = upstreamRows[0]?.state;
    if (upstreamState !== 'failed' && upstreamState !== 'cancelled') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-cascade',
        title: 'Cascade requires upstream task to be in failed or cancelled state',
        status: 409,
        category: 'permanent',
        code: 'UPSTREAM_NOT_TERMINAL',
        retriable: false,
      });
    }

    const depEdges = await tx
      .select({ taskId: taskDependencies.taskId })
      .from(taskDependencies)
      .where(
        and(
          eq(taskDependencies.projectId, input.projectId),
          eq(taskDependencies.dependsOn, input.failedOrCancelledTaskId),
        ),
      );

    const blockedTaskIds: string[] = [];
    for (const edge of depEdges) {
      const targetRows = await tx
        .select({
          id: tasks.id,
          state: tasks.state,
          cancelIntent: tasks.cancelIntent,
        })
        .from(tasks)
        .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, edge.taskId)))
        .limit(1);

      const target = targetRows[0];
      if (!target || target.cancelIntent) continue;
      if (target.state !== 'planned' && target.state !== 'queued') continue;

      const updated = await tx
        .update(tasks)
        .set({
          state: 'blocked',
          resumeTargetState: target.state,
          pauseOrBlockReason: 'upstream_dependency_terminal',
          stateVersion: sql`${tasks.stateVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(tasks.projectId, input.projectId),
            eq(tasks.id, target.id),
            sql`${tasks.state} in ('planned', 'queued')`,
          ),
        )
        .returning({ id: tasks.id });

      if (updated[0]) {
        blockedTaskIds.push(updated[0].id);
        await recordAudit(tx, input.projectId, actor, 'dag.cascade_blocked', {
          taskId: updated[0].id,
          upstreamTaskId: input.failedOrCancelledTaskId,
          resumeTargetState: target.state,
        });
      }
    }

    return { blockedTaskIds };
  });
}

/**
 * Pauses a task while persisting the exact allowed `resume_target_state` per `resumeTargetPolicy` (`SEC-05`).
 */
export async function pauseTask(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly reason: string;
  },
): Promise<{
  readonly state: 'paused';
  readonly resumeTargetState: string;
  readonly stateVersion: number;
}> {
  return withActorTransaction(db, actor, async (tx) => {
    const rows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = rows[0];
    if (!task) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Task not found for pause',
        status: 404,
        category: 'permanent',
        code: 'TASK_NOT_FOUND',
        retriable: false,
      });
    }

    const resumeTarget = RESUME_TARGET_MAP[task.state];
    if (task.cancelIntent || !resumeTarget) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-pause',
        title: `Cannot pause task in state '${task.state}'`,
        status: 409,
        category: 'permanent',
        code: 'INVALID_PAUSE_TRANSITION',
        retriable: false,
      });
    }

    const updated = await tx
      .update(tasks)
      .set({
        state: 'paused',
        resumeTargetState: resumeTarget,
        pauseOrBlockReason: input.reason.slice(0, 200),
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.stateVersion, task.stateVersion),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent state mutation during pause',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.paused', {
      taskId: input.taskId,
      resumeTargetState: resumeTarget,
      reason: input.reason.slice(0, 200),
    });

    return { state: 'paused', resumeTargetState: resumeTarget, stateVersion: row.stateVersion };
  });
}

/**
 * Resumes a paused task (`SEC-05`):
 * Strictly requires `cancel_intent = false` and `targetState === task.resume_target_state`.
 * Prevents `changes_requested` from resuming directly into `queued` (which would bypass `budget_and_scope`).
 */
export async function resumeTask(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly targetState: string;
  },
): Promise<{ readonly state: string; readonly stateVersion: number }> {
  return withActorTransaction(db, actor, async (tx) => {
    const rows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = rows[0];
    if (task?.state !== 'paused') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-resume',
        title: 'Task must be in paused state to resume',
        status: 409,
        category: 'permanent',
        code: 'INVALID_RESUME_STATE',
        retriable: false,
      });
    }

    if (task.cancelIntent) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cancel-active',
        title: 'Cancelled task cannot be resumed',
        status: 409,
        category: 'security',
        code: 'CANCEL_INTENT_BLOCKS_RESUME',
        retriable: false,
      });
    }

    if (task.resumeTargetState !== input.targetState) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-resume-target',
        title: `Resume destination '${input.targetState}' does not match persisted resume_target_state '${task.resumeTargetState ?? 'null'}'`,
        status: 409,
        category: 'security',
        code: 'INVALID_RESUME_TARGET',
        retriable: false,
      });
    }

    const updated = await tx
      .update(tasks)
      .set({
        state: input.targetState,
        resumeTargetState: null,
        pauseOrBlockReason: null,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'paused'),
          eq(tasks.stateVersion, task.stateVersion),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ state: tasks.state, stateVersion: tasks.stateVersion });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:state-conflict',
        title: 'Concurrent state mutation during resume',
        status: 409,
        category: 'transient',
        code: 'STATE_VERSION_CONFLICT',
        retriable: true,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.resumed', {
      taskId: input.taskId,
      targetState: row.state,
    });

    return { state: row.state, stateVersion: row.stateVersion };
  });
}

/**
 * Transitions `changes_requested -> queued` enforcing `budget_and_scope` (`SEC-05`):
 * Persists and increments `tasks.repair_count` atomically; blocks with `429 REPAIR_BUDGET_EXHAUSTED`
 * when `repair_count >= maxRepairCount`.
 */
export async function requestTaskRepair(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly maxRepairCount: number;
  },
): Promise<{
  readonly state: 'queued';
  readonly repairCount: number;
  readonly stateVersion: number;
}> {
  return withActorTransaction(db, actor, async (tx) => {
    const rows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    const task = rows[0];
    if (task?.state !== 'changes_requested' || task.cancelIntent) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-repair',
        title: 'Task must be in changes_requested state without cancel_intent to schedule repair',
        status: 409,
        category: 'permanent',
        code: 'INVALID_REPAIR_STATE',
        retriable: false,
      });
    }

    if (task.repairCount >= input.maxRepairCount) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:repair-budget-exhausted',
        title: `Repair budget exhausted (${task.repairCount}/${input.maxRepairCount})`,
        status: 429,
        category: 'resource',
        code: 'REPAIR_BUDGET_EXHAUSTED',
        retriable: false,
      });
    }

    const updated = await tx
      .update(tasks)
      .set({
        state: 'queued',
        repairCount: sql`${tasks.repairCount} + 1`,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, input.projectId),
          eq(tasks.id, input.taskId),
          eq(tasks.state, 'changes_requested'),
          eq(tasks.stateVersion, task.stateVersion),
          sql`${tasks.repairCount} < ${input.maxRepairCount}`,
        ),
      )
      .returning({
        repairCount: tasks.repairCount,
        stateVersion: tasks.stateVersion,
      });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:repair-budget-exhausted',
        title: 'Repair transition rejected by budget or state_version guard',
        status: 429,
        category: 'resource',
        code: 'REPAIR_BUDGET_EXHAUSTED',
        retriable: false,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'task.repair_scheduled', {
      taskId: input.taskId,
      repairCount: row.repairCount,
      maxRepairCount: input.maxRepairCount,
    });

    return { state: 'queued', repairCount: row.repairCount, stateVersion: row.stateVersion };
  });
}

/**
 * Direct scoped agent-to-agent collaboration message (`P03-01`):
 * - Verifies both sender and recipient belong to the SAME `projectId` in `eng.agents`.
 * - Denies cross-project or unregistered agents (`403 COLLABORATION_DENIED`).
 * - Redacts secrets via `sanitizeToolOutput` and records immutable `eng.audit_events`.
 */
export async function sendScopedAgentMessage(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly fromAgentId: string;
    readonly toAgentId: string;
    readonly body: string;
  },
): Promise<ScopedAgentMessage> {
  return withActorTransaction(db, actor, async (tx) => {
    const taskRows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.projectId, input.projectId), eq(tasks.id, input.taskId)))
      .limit(1);

    if (!taskRows[0]) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:collaboration-denied',
        title: 'Task does not exist within the authorized project scope',
        status: 403,
        category: 'security',
        code: 'COLLABORATION_DENIED',
        retriable: false,
      });
    }

    const agentRows = await tx
      .select({ id: agents.id, role: agents.role })
      .from(agents)
      .where(
        and(
          eq(agents.projectId, input.projectId),
          sql`${agents.id} in (${input.fromAgentId}, ${input.toAgentId})`,
        ),
      );

    const foundIds = new Set(agentRows.map((a) => a.id));
    if (!foundIds.has(input.fromAgentId) || !foundIds.has(input.toAgentId)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:collaboration-denied',
        title: 'Cross-project or unregistered agent collaboration is forbidden',
        status: 403,
        category: 'security',
        code: 'COLLABORATION_DENIED',
        retriable: false,
      });
    }

    const sanitized = sanitizeToolOutput(input.body);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    await recordAudit(tx, input.projectId, actor, 'agent.scoped_message', {
      messageId: id,
      taskId: input.taskId,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      truncated: sanitized.truncated,
    });

    return {
      id,
      projectId: input.projectId,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      taskId: input.taskId,
      sanitizedBody: sanitized.text,
      truncated: sanitized.truncated,
      createdAt,
    };
  });
}

/**
 * Surfaces overlapping file edits across concurrent task worktrees so conflicts
 * are explicitly reported before integration rather than silently clobbered.
 */
export function detectWorktreeFileConflicts(
  assignments: readonly { readonly taskId: string; readonly worktreePath: string }[],
): readonly WorktreeFileConflict[] {
  const ownersByFile = new Map<string, string[]>();

  for (const assignment of assignments) {
    const inspection = inspectAndValidateWorktreeDiff(assignment.worktreePath);
    for (const filePath of inspection.changedFiles) {
      const list = ownersByFile.get(filePath) ?? [];
      list.push(assignment.taskId);
      ownersByFile.set(filePath, list);
    }
  }

  const conflicts: WorktreeFileConflict[] = [];
  for (const [filePath, taskIds] of ownersByFile.entries()) {
    if (taskIds.length > 1) {
      conflicts.push({ filePath, taskIds });
    }
  }
  return conflicts;
}
