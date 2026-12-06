import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ControlMode } from '@agentic-management/contracts';
import {
  and,
  auditEvents,
  type DbActorContext,
  type EngDatabase,
  eq,
  sql,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import { runAgentToolLoop } from './agent-tool-loop.js';
import {
  computeDeliveryActionDigest,
  decideHumanApproval,
  deliverReviewedTask,
  recordQaEvidence,
  requestHumanApproval,
  submitIndependentReview,
  submitTaskRevision,
  writeArtifactAtomically,
} from './delivery-workflow.js';
import { createDurableTask } from './durable-store.js';
import { RunnerProblemError } from './errors.js';
import { inspectAndValidateWorktreeDiff } from './git-worktree.js';
import type { ModelAdapter } from './model-adapter.js';
import {
  acceptTaskPlan,
  enqueuePlannedTask,
  type ResourceSnapshot,
  requestTaskRepair,
  scheduleReadyTasks,
  startTaskDiscovery,
} from './orchestration.js';

export interface IndependentReviewCallbackInput {
  readonly taskId: string;
  readonly revision: number;
  readonly sourceDigest: string;
  readonly evidenceDigest: string;
  readonly changedFiles: readonly string[];
  readonly testPassed: boolean;
}

export interface IndependentReviewCallbackResult {
  readonly outcome: 'approved' | 'changes_requested';
  readonly findings: Record<string, unknown>;
}

export interface BoundedProjectDeliveryOptions {
  readonly db: EngDatabase;
  readonly authorActor: DbActorContext;
  readonly reviewerActor: DbActorContext;
  readonly approverActor: DbActorContext;
  readonly projectId: string;
  readonly deviceId: string;
  readonly leaseEpoch: number;
  readonly requirement: string;
  readonly controlMode: ControlMode;
  readonly acceptance: Record<string, unknown>;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly artifactDir: string;
  readonly maxRepairCount: number;
  readonly resources: ResourceSnapshot;
  /** Supplies the model adapter for attempt `1..maxRepairCount+1`. */
  readonly createAdapterForAttempt: (attempt: number, feedback: string | null) => ModelAdapter;
  /** Independent reviewer callback invoked under `reviewerActor` (distinct from author). */
  readonly evaluateIndependentReview: (
    input: IndependentReviewCallbackInput,
  ) => Promise<IndependentReviewCallbackResult>;
}

export interface BoundedProjectDeliveryResult {
  readonly status: 'completed' | 'escalated_blocked';
  readonly taskId: string;
  readonly finalRevision: number;
  readonly repairCount: number;
  readonly deliveryId: string | null;
  readonly reviewId: string | null;
  readonly changedFiles: readonly string[];
  readonly escalationReason: string | null;
  readonly gitPushExecuted: false;
  readonly deployExecuted: false;
}

/**
 * Enforces `AC-03`: high-risk external side effects (`git_push`, `deploy`) are never
 * implicitly executed — even in `autopilot` — without explicit human approval.
 */
export function assertExplicitHumanApprovalForExternalAction(
  action: 'git_push' | 'deploy',
  controlMode: ControlMode,
  explicitHumanApprovalId: string | null,
): void {
  if (!explicitHumanApprovalId) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:human-approval-required',
      title: `Action '${action}' requires explicit human approval even in '${controlMode}' mode (no implicit push/deploy)`,
      status: 403,
      category: 'security',
      code: 'HUMAN_APPROVAL_REQUIRED',
      retriable: false,
    });
  }
}

async function escalateTaskToBlocked(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
  taskId: string,
  reason: string,
): Promise<void> {
  await withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({
        state: 'blocked',
        resumeTargetState: 'changes_requested',
        pauseOrBlockReason: reason.slice(0, 200),
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(tasks.projectId, projectId),
          eq(tasks.id, taskId),
          eq(tasks.state, 'changes_requested'),
          eq(tasks.cancelIntent, false),
        ),
      )
      .returning({ stateVersion: tasks.stateVersion });

    if (updated[0]) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        projectId,
        actorRef: `principal:${actor.principalId}`,
        action: 'task.escalated_blocked',
        correlationId: randomUUID(),
        safeDetails: {
          taskId,
          reason: reason.slice(0, 200),
          stateVersion: updated[0].stateVersion,
        },
      });
    }
  });
}

/**
 * Executes an end-to-end reviewed project delivery (`AC-01`, `AC-02`, `REC-04`):
 * - Strict lifecycle: `draft -> discovery -> planned -> queued -> implementing -> verifying -> in_review -> ready_for_delivery -> completed`.
 * - On QA failure or `changes_requested` review, runs bounded `requestTaskRepair` (`tasks.repair_count`)
 *   with fresh retest & independent re-review — never weakening checks.
 * - On repair budget exhaustion, escalates cleanly to `blocked` (`repair_budget_exhausted`) without completing delivery.
 * - Never executes implicit `git push` or deployment.
 */
export async function executeBoundedProjectDelivery(
  options: BoundedProjectDeliveryOptions,
): Promise<BoundedProjectDeliveryResult> {
  const task = await createDurableTask(options.db, options.authorActor, options.projectId, {
    requirement: options.requirement,
    controlMode: options.controlMode,
  });

  const disc = await startTaskDiscovery(options.db, options.authorActor, {
    projectId: options.projectId,
    taskId: task.id,
    expectedStateVersion: task.stateVersion,
  });

  const planned = await acceptTaskPlan(options.db, options.authorActor, {
    projectId: options.projectId,
    taskId: task.id,
    expectedStateVersion: disc.stateVersion,
    acceptance: options.acceptance,
  });

  await enqueuePlannedTask(options.db, options.authorActor, {
    projectId: options.projectId,
    taskId: task.id,
    expectedStateVersion: planned.stateVersion,
  });

  let repairCount = 0;
  let lastRevision = 0;
  let lastChangedFiles: readonly string[] = [];
  let feedback: string | null = null;

  for (let attempt = 1; attempt <= options.maxRepairCount + 1; attempt += 1) {
    const sched = await scheduleReadyTasks(options.db, options.authorActor, {
      projectId: options.projectId,
      deviceId: options.deviceId,
      leaseEpoch: options.leaseEpoch,
      resources: options.resources,
    });
    if (!sched.admittedTaskIds.includes(task.id)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:scheduler-not-admitted',
        title: `Task '${task.id}' was not admitted by resource scheduler`,
        status: 503,
        category: 'resource',
        code: 'SCHEDULER_NOT_ADMITTED',
        retriable: true,
      });
    }

    const adapter = options.createAdapterForAttempt(attempt, feedback);
    const loopResult = await runAgentToolLoop({
      adapter,
      worktreePath: options.worktreePath,
      requirement: feedback
        ? `${options.requirement}\n\nRepair feedback: ${feedback}`
        : options.requirement,
      controlMode: options.controlMode,
    });

    const diffInspection = inspectAndValidateWorktreeDiff(options.worktreePath);
    lastChangedFiles = diffInspection.changedFiles;

    const rev = await submitTaskRevision(options.db, options.authorActor, {
      projectId: options.projectId,
      taskId: task.id,
      leaseEpoch: options.leaseEpoch,
      baseCommitSha: options.baseCommitSha,
      sourceDigest: diffInspection.sourceDigest,
      authorPrincipalIds: [options.authorActor.principalId],
    });
    lastRevision = rev.revision;

    const qaPath = join(options.artifactDir, `qa-${task.id}-r${rev.revision}.json`);
    const qaBytes = Buffer.from(
      JSON.stringify({
        attempt,
        changedFiles: diffInspection.changedFiles,
        evidenceKind: loopResult.evidenceKind,
        passed: loopResult.testPassed,
        revision: rev.revision,
        taskId: task.id,
        toolAudit: loopResult.toolAudit,
      }),
      'utf8',
    );
    const qaDigest = writeArtifactAtomically(qaPath, qaBytes);

    const qaRecord = await recordQaEvidence(options.db, options.authorActor, {
      projectId: options.projectId,
      taskId: task.id,
      revision: rev.revision,
      kind: 'automated_test',
      artifactPath: qaPath,
      expectedDigest: qaDigest,
      passed: loopResult.testPassed,
    });

    if (!qaRecord.passed) {
      feedback = `Automated QA failed on revision ${rev.revision}; fix failing tests without weakening assertions.`;
      try {
        const repair = await requestTaskRepair(options.db, options.authorActor, {
          projectId: options.projectId,
          taskId: task.id,
          maxRepairCount: options.maxRepairCount,
        });
        repairCount = repair.repairCount;
        continue;
      } catch (err) {
        if (err instanceof RunnerProblemError && err.problem.code === 'REPAIR_BUDGET_EXHAUSTED') {
          await escalateTaskToBlocked(
            options.db,
            options.authorActor,
            options.projectId,
            task.id,
            'repair_budget_exhausted',
          );
          return {
            status: 'escalated_blocked',
            taskId: task.id,
            finalRevision: lastRevision,
            repairCount,
            deliveryId: null,
            reviewId: null,
            changedFiles: lastChangedFiles,
            escalationReason: 'repair_budget_exhausted',
            gitPushExecuted: false,
            deployExecuted: false,
          };
        }
        throw err;
      }
    }

    const reviewDecision = await options.evaluateIndependentReview({
      taskId: task.id,
      revision: rev.revision,
      sourceDigest: diffInspection.sourceDigest,
      evidenceDigest: qaDigest,
      changedFiles: diffInspection.changedFiles,
      testPassed: loopResult.testPassed,
    });

    const reviewRecord = await submitIndependentReview(options.db, options.reviewerActor, {
      projectId: options.projectId,
      taskId: task.id,
      revision: rev.revision,
      sourceDigest: diffInspection.sourceDigest,
      evidenceDigest: qaDigest,
      outcome: reviewDecision.outcome,
      findings: reviewDecision.findings,
    });

    if (reviewRecord.outcome === 'changes_requested') {
      feedback = `Tech Lead requested changes on revision ${rev.revision}: ${JSON.stringify(reviewDecision.findings)}`;
      try {
        const repair = await requestTaskRepair(options.db, options.authorActor, {
          projectId: options.projectId,
          taskId: task.id,
          maxRepairCount: options.maxRepairCount,
        });
        repairCount = repair.repairCount;
        continue;
      } catch (err) {
        if (err instanceof RunnerProblemError && err.problem.code === 'REPAIR_BUDGET_EXHAUSTED') {
          await escalateTaskToBlocked(
            options.db,
            options.authorActor,
            options.projectId,
            task.id,
            'repair_budget_exhausted',
          );
          return {
            status: 'escalated_blocked',
            taskId: task.id,
            finalRevision: lastRevision,
            repairCount,
            deliveryId: null,
            reviewId: reviewRecord.id,
            changedFiles: lastChangedFiles,
            escalationReason: 'repair_budget_exhausted',
            gitPushExecuted: false,
            deployExecuted: false,
          };
        }
        throw err;
      }
    }

    // Approved by distinct Independent Tech Lead -> request & decide human approval -> deliver
    const actionDigest = computeDeliveryActionDigest({
      projectId: options.projectId,
      taskId: task.id,
      revision: rev.revision,
      sourceDigest: diffInspection.sourceDigest,
      reviewId: reviewRecord.id,
      evidenceDigest: qaDigest,
    });

    const pendingApproval = await requestHumanApproval(options.db, options.authorActor, {
      projectId: options.projectId,
      taskId: task.id,
      revision: rev.revision,
      actionDigest,
    });

    const approved = await decideHumanApproval(options.db, options.approverActor, {
      projectId: options.projectId,
      approvalId: pendingApproval.id,
      expectedActionDigest: actionDigest,
      decision: 'approved',
    });

    const delivery = await deliverReviewedTask(options.db, options.authorActor, {
      projectId: options.projectId,
      taskId: task.id,
      revision: rev.revision,
      sourceDigest: diffInspection.sourceDigest,
      currentTargetBranchHeadSha: options.baseCommitSha,
      reviewId: reviewRecord.id,
      approvalId: approved.id,
    });

    return {
      status: 'completed',
      taskId: task.id,
      finalRevision: delivery.revision,
      repairCount,
      deliveryId: delivery.id,
      reviewId: reviewRecord.id,
      changedFiles: lastChangedFiles,
      escalationReason: null,
      gitPushExecuted: false,
      deployExecuted: false,
    };
  }

  throw new Error('Unreachable bounded delivery loop termination');
}
