import { createHash, randomUUID } from 'node:crypto';
import { availableParallelism, freemem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type CommandReceipt,
  LOCAL_OFFICE_DESK_LIMIT,
  type LocalExecutionRequest,
  LocalExecutionStatusSchema,
  type LocalModelOperatorConfig,
  type LocalModelRepositoryScope,
  LocalOfficeActivitySchema,
} from '@agentic-management/contracts';
import {
  agents,
  and,
  approvals,
  checkpoints,
  commandJournal,
  type DbActorContext,
  desc,
  devices,
  type EngDatabase,
  type EngTransaction,
  eq,
  inArray,
  isNull,
  projects,
  runnerLeases,
  runs,
  sql,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import type { Logger } from '@agentic-management/observability';
import { type AgentRunResult, runAgentToolLoop } from './agent-tool-loop.js';
import { runInDockerSandbox } from './docker-sandbox.js';
import { submitDurableCommand } from './durable-store.js';
import { RunnerProblemError } from './errors.js';
import { verifyContainerAbsent } from './fault-resilience.js';
import {
  createImportedWorktree,
  createScopedWorktree,
  inspectAndReadWorktreeDiff,
  inspectAndValidateWorktreeDiff,
  runHardenedGit,
} from './git-worktree.js';
import { acquireOrRenewLease } from './lease-manager.js';
import {
  proposeLocalModelEdit,
  readLocalModelSource,
  verifyLocalModelEdit,
  writeLocalModelEdit,
} from './local-node-model.js';
import { createDeterministicFixtureProvider } from './model-adapter.js';
import {
  acceptTaskPlan,
  enqueuePlannedTask,
  registerProjectAgent,
  scheduleReadyTasks,
  startTaskDiscovery,
} from './orchestration.js';

export interface LocalExecutionFixtureOptions {
  readonly projectId: string;
  readonly repoRoot: string;
  readonly worktreesRoot: string;
  readonly gitConfigFile: string;
  readonly sandboxedRepository?: boolean;
  readonly localModel?: {
    readonly config: LocalModelOperatorConfig;
    readonly scope: LocalModelRepositoryScope;
  };
}

const fixtureAgent = 'deterministic-fixture';
const sandboxImage =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const fixtureMarker = 'Local deterministic execution fixture';
type FixtureEvidence = AgentRunResult & { baseCommitSha: string };
type RunDiffEvidence = Pick<FixtureEvidence, 'baseCommitSha' | 'changedFiles' | 'sourceDigest'>;
type LocalModelEvidence = {
  modelId: string;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  failureCode: string | null;
};
const activeStates = ['running', 'stopping'];
const executionTimeouts = sql`select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`;

function failure(code: string, title: string, status = 409, retriable = false) {
  return new RunnerProblemError({
    type: `urn:agentic:problem:${code.toLowerCase().replaceAll('_', '-')}`,
    title,
    status,
    code,
    category: status === 404 ? 'security' : retriable ? 'transient' : 'permanent',
    retriable,
  });
}

export class LocalTaskExecution {
  private readonly workers = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly admissions = new Set<Promise<CommandReceipt>>();
  private readonly officeWaiters = new Set<() => void>();
  private officeGeneration = 0;
  private closed = false;

  constructor(
    private readonly db: EngDatabase,
    private readonly config: LocalExecutionFixtureOptions,
    private readonly logger: Logger,
  ) {}

  accepts(projectId: string) {
    return this.config.projectId === projectId;
  }

  get officeActivityGeneration() {
    return this.officeGeneration;
  }

  async waitForOfficeActivity(generation: number, signal: AbortSignal): Promise<void> {
    if (this.officeGeneration !== generation || signal.aborted || this.closed) return;
    if (this.officeWaiters.size >= 16) {
      throw failure('OFFICE_ACTIVITY_BUSY', 'Too many pending Office activity requests', 429, true);
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        this.officeWaiters.delete(finish);
        signal.removeEventListener('abort', finish);
        clearTimeout(deadline);
        resolve();
      };
      const deadline = setTimeout(finish, 5_000);
      this.officeWaiters.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private notifyOfficeActivity(): void {
    this.officeGeneration += 1;
    for (const finish of this.officeWaiters) finish();
  }

  private async getTask(tx: EngTransaction, taskId: string) {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, this.config.projectId), eq(tasks.id, taskId)));
    if (!task) throw failure('TASK_NOT_FOUND', 'Task not found in the selected project', 404);
    return task;
  }

  async officeActivity(actor: DbActorContext) {
    const { projectId } = this.config;
    return withActorTransaction(this.db, actor, async (tx) => {
      await tx.execute(executionTimeouts);
      const [visible] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!visible) throw failure('EXECUTION_UNAVAILABLE', 'Local execution is unavailable', 404);

      const active = inArray(runs.state, activeStates);
      const live = sql<boolean>`exists (
        select 1 from ${runnerLeases} where ${runnerLeases.projectId} = ${runs.projectId}
          and ${runnerLeases.epoch} = ${runs.leaseEpoch}
          and ${runnerLeases.expiresAt} > statement_timestamp()
      )`;
      const approvalId = sql<string | null>`(
          select ${approvals.id} from ${approvals} where ${approvals.projectId} = ${runs.projectId}
            and ${approvals.taskId} = ${tasks.id} and ${approvals.revision} = ${tasks.revision}
            and ${approvals.state} = 'pending' and ${approvals.expiresAt} > statement_timestamp()
            and not ${tasks.cancelIntent} and ${tasks.state} not in ('cancelled', 'cancel_requested')
          order by ${approvals.createdAt}, ${approvals.id} limit 1
        )`;
      const pendingApproval = sql<boolean>`${approvalId} is not null`;
      const activeLease = sql<boolean>`${active} and ${live}`;
      const recentRuns = tx
        .selectDistinctOn([agents.id], {
          role: agents.role,
          agentId: sql<string>`${agents.id}`.as('agent_id'),
          taskId: sql<string>`${tasks.id}`.as('task_id'),
          taskState: tasks.state,
          revision: tasks.revision,
          runId: sql<string>`${runs.id}`.as('run_id'),
          runState:
            sql<string>`case when ${active} and not ${live} then 'uncertain' else ${runs.state} end`.as(
              'run_state',
            ),
          pendingApproval: pendingApproval.as('pending_approval'),
          approvalId: approvalId.as('approval_id'),
          activeLease: activeLease.as('active_lease'),
          createdAt: runs.createdAt,
        })
        .from(runs)
        .innerJoin(agents, and(eq(agents.id, runs.agentId), eq(agents.projectId, runs.projectId)))
        .innerJoin(
          tasks,
          and(
            eq(tasks.id, runs.taskId),
            eq(tasks.projectId, runs.projectId),
            eq(tasks.revision, runs.revision),
          ),
        )
        .innerJoin(
          commandJournal,
          and(
            eq(commandJournal.id, runs.id),
            eq(commandJournal.projectId, runs.projectId),
            eq(commandJournal.taskId, runs.taskId),
            eq(commandJournal.principalId, actor.principalId),
            eq(commandJournal.action, 'start'),
          ),
        )
        .where(eq(runs.projectId, projectId))
        .orderBy(
          agents.id,
          desc(activeLease),
          desc(pendingApproval),
          desc(runs.createdAt),
          desc(runs.id),
        )
        .as('recent_agent_runs');
      const desks = await tx
        .select({
          role: recentRuns.role,
          agentId: recentRuns.agentId,
          taskId: recentRuns.taskId,
          taskState: recentRuns.taskState,
          revision: recentRuns.revision,
          runId: recentRuns.runId,
          runState: recentRuns.runState,
          pendingApproval: recentRuns.pendingApproval,
          approvalId: recentRuns.approvalId,
        })
        .from(recentRuns)
        .orderBy(
          desc(recentRuns.activeLease),
          desc(recentRuns.pendingApproval),
          desc(recentRuns.createdAt),
          desc(recentRuns.runId),
        )
        .limit(LOCAL_OFFICE_DESK_LIMIT + 1);

      const snapshot = {
        projectId,
        desks: desks.slice(0, LOCAL_OFFICE_DESK_LIMIT),
        hasMore: desks.length > LOCAL_OFFICE_DESK_LIMIT,
      };
      return LocalOfficeActivitySchema.parse({
        ...snapshot,
        version: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
      });
    });
  }

  async status(actor: DbActorContext, taskId: string) {
    return withActorTransaction(this.db, actor, async (tx) => {
      await tx.execute(executionTimeouts);
      let task = await this.getTask(tx, taskId);
      const [row] = await tx
        .select({
          id: runs.id,
          state: runs.state,
          leaseEpoch: runs.leaseEpoch,
          result: checkpoints.state,
          liveLease: sql<boolean>`exists (
            select 1 from ${runnerLeases} where ${runnerLeases.projectId} = ${runs.projectId}
              and ${runnerLeases.epoch} = ${runs.leaseEpoch}
              and ${runnerLeases.expiresAt} > clock_timestamp()
          )`,
        })
        .from(runs)
        .innerJoin(commandJournal, eq(commandJournal.id, runs.id))
        .leftJoin(checkpoints, eq(checkpoints.runId, runs.id))
        .where(
          and(
            eq(runs.projectId, this.config.projectId),
            eq(runs.taskId, task.id),
            eq(commandJournal.principalId, actor.principalId),
          ),
        )
        .orderBy(desc(runs.createdAt), desc(checkpoints.createdAt))
        .limit(1);
      if (row && activeStates.includes(row.state) && !row.liveLease) {
        const [lease] = await tx
          .select({
            epoch: runnerLeases.epoch,
            live: sql<boolean>`${runnerLeases.expiresAt} > clock_timestamp()`,
          })
          .from(runnerLeases)
          .where(eq(runnerLeases.projectId, this.config.projectId))
          .for('share');
        if (!lease || lease.epoch !== row.leaseEpoch || !lease.live) {
          const [abandoned] = await tx
            .update(runs)
            .set({ state: 'uncertain' })
            .where(and(eq(runs.id, row.id), inArray(runs.state, activeStates)))
            .returning({ id: runs.id });
          if (abandoned) {
            await this.finishCommands(tx, row.id, task.id, 'uncertain');
            const [updated] = await tx
              .update(tasks)
              .set({
                state: 'blocked',
                resumeTargetState: task.cancelIntent ? null : 'queued',
                pauseOrBlockReason: 'fixture_reconciliation_required',
                stateVersion: sql`${tasks.stateVersion} + 1`,
                updatedAt: sql`now()`,
              })
              .where(
                and(
                  eq(tasks.projectId, this.config.projectId),
                  eq(tasks.id, task.id),
                  eq(tasks.stateVersion, task.stateVersion),
                  inArray(tasks.state, ['implementing', 'cancel_requested']),
                ),
              )
              .returning();
            row.state = 'uncertain';
            task = updated ?? (await this.getTask(tx, taskId));
          }
        }
      }
      return LocalExecutionStatusSchema.parse({
        taskState: task.state,
        revision: task.revision,
        ...(this.config.localModel
          ? {
              localModel: {
                modelId: this.config.localModel.config.modelId,
                ...this.config.localModel.scope,
              },
            }
          : {}),
        run: row
          ? {
              id: row.id,
              state: row.state,
              changedFiles: row.result?.changedFiles ?? [],
              sourceDigest: row.result?.sourceDigest ?? null,
              sandboxCheck: row.result?.sandboxCheck ?? null,
              ...(row.result?.modelEvidence ? { modelEvidence: row.result.modelEvidence } : {}),
            }
          : null,
      });
    });
  }

  async diff(actor: DbActorContext, taskId: string) {
    const { run } = await this.status(actor, taskId);
    if (!run?.sourceDigest)
      throw failure('RUN_DIFF_UNAVAILABLE', 'No verified worktree diff is available', 404);
    const options = this.gitOptions();
    const path = this.worktreePath(run.id);
    const diff = inspectAndReadWorktreeDiff(path, options);
    if (diff.sourceDigest !== run.sourceDigest) {
      throw failure('RUN_DIFF_CHANGED', 'The worktree no longer matches the recorded run');
    }
    return diff;
  }

  submit(
    actor: DbActorContext,
    deviceId: string,
    taskId: string,
    idempotencyKey: string,
    request: LocalExecutionRequest,
    assertAuthority: () => Promise<unknown>,
  ): Promise<CommandReceipt> {
    const admission = this.admit(actor, deviceId, taskId, idempotencyKey, request, assertAuthority);
    this.admissions.add(admission);
    return admission.finally(() => this.admissions.delete(admission));
  }

  private async admit(
    actor: DbActorContext,
    deviceId: string,
    taskId: string,
    idempotencyKey: string,
    request: LocalExecutionRequest,
    assertAuthority: () => Promise<unknown>,
  ): Promise<CommandReceipt> {
    if (this.closed) throw failure('EXECUTION_STOPPING', 'Runner is shutting down', 503, true);
    const liveModel = request.mode === 'local-model' ? this.config.localModel : undefined;
    if (request.mode && !liveModel) {
      throw failure(
        'LOCAL_MODEL_NOT_CONFIGURED',
        'Local model execution is unavailable for this repository',
      );
    }
    const projectId = this.config.projectId;
    const result = await withActorTransaction(this.db, actor, async (tx) => {
      await tx.execute(executionTimeouts);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`fixture-execution:${actor.principalId}`}, 0))`,
      );
      if (this.closed) throw failure('EXECUTION_STOPPING', 'Runner is shutting down', 503, true);
      const lease = await acquireOrRenewLease(tx, actor, projectId, deviceId, 120);
      await this.lockLease(tx, lease.epoch, deviceId);
      const receipt = await submitDurableCommand(
        tx,
        actor,
        deviceId,
        idempotencyKey,
        {
          projectId,
          taskId,
          leaseEpoch: lease.epoch,
          action: request.action,
          expectedRevision: request.expectedRevision,
        },
        request.mode,
      );
      if (receipt.state !== 'accepted') return { receipt };
      if (request.action === 'cancel') {
        const runId = await this.requestStop(tx, taskId, lease.epoch, receipt.id);
        return { receipt, stopRunId: runId };
      }
      const task = await this.getTask(tx, taskId);
      if (task.state !== 'draft' || task.controlMode !== 'copilot') {
        throw failure('TASK_START_REJECTED', 'Local execution requires a Copilot draft');
      }
      const [active] = await tx
        .select({ id: runs.id })
        .from(runs)
        .innerJoin(commandJournal, eq(commandJournal.id, runs.id))
        .innerJoin(runnerLeases, eq(runnerLeases.projectId, runs.projectId))
        .where(
          and(
            eq(commandJournal.principalId, actor.principalId),
            eq(runs.leaseEpoch, runnerLeases.epoch),
            sql`${runnerLeases.expiresAt} > clock_timestamp()`,
            inArray(runs.state, activeStates),
          ),
        )
        .limit(1);
      if (active)
        throw failure('RUNNER_BUSY', 'The local runner is already executing a task', 409, true);
      const scope = { projectId, taskId };
      const discovery = await startTaskDiscovery(tx, actor, {
        ...scope,
        expectedStateVersion: task.stateVersion,
      });
      const plan = await acceptTaskPlan(tx, actor, {
        ...scope,
        expectedStateVersion: discovery.stateVersion,
        acceptance: liveModel
          ? {
              localModel: liveModel.config.modelId,
              sourceFile: liveModel.scope.sourceFile,
              testFile: liveModel.scope.testFile,
            }
          : {
              fixture: 'Write a fixture marker in a detached worktree and verify its Git diff',
            },
      });
      await enqueuePlannedTask(tx, actor, { ...scope, expectedStateVersion: plan.stateVersion });
      const admitted = await scheduleReadyTasks(tx, actor, {
        projectId,
        deviceId,
        leaseEpoch: lease.epoch,
        taskId,
        resources: {
          availableMemoryMb: freemem() / (1024 * 1024),
          minHeadroomMb: 512,
          perWorkerMemoryMb: 128,
          availableCpuCores: availableParallelism(),
          perWorkerCpuCores: 1,
          availablePids: 1,
          perWorkerPids: 1,
          activeWorkers: 0,
          policyMaxConcurrent: 1,
        },
      });
      if (!admitted.admittedTaskIds.includes(taskId)) {
        if (admitted.waitingOnDependencies.includes(taskId)) {
          throw failure(
            'TASK_DEPENDENCIES_PENDING',
            'Task prerequisites must complete before starting',
          );
        }
        throw failure(
          'RUNNER_RESOURCES_UNAVAILABLE',
          'Runner has insufficient resources',
          409,
          true,
        );
      }
      const agent = await registerProjectAgent(tx, actor, {
        projectId,
        role: 'backend',
        modelRef: liveModel ? `local-openai-compatible:${liveModel.config.modelId}` : fixtureAgent,
      });
      await tx.insert(runs).values({
        id: receipt.id,
        projectId,
        taskId,
        agentId: agent.id,
        state: 'running',
        attempt: 1,
        leaseEpoch: lease.epoch,
        revision: task.revision,
      });
      await tx
        .update(commandJournal)
        .set({ state: 'running' })
        .where(eq(commandJournal.id, receipt.id));
      if (this.closed) throw failure('EXECUTION_STOPPING', 'Runner is shutting down', 503, true);
      return { receipt, requirement: task.requirement };
    });
    if (result.stopRunId || result.requirement) this.notifyOfficeActivity();
    if (result.stopRunId) this.workers.get(result.stopRunId)?.abort.abort();
    if (result.requirement) {
      const abort = new AbortController();
      if (this.closed) abort.abort();
      const done = this.execute(
        actor,
        deviceId,
        result.receipt,
        result.requirement,
        assertAuthority,
        abort.signal,
        liveModel,
      )
        .catch(() =>
          this.logger.error({ runId: result.receipt.id }, 'Could not finalize local fixture run'),
        )
        .finally(() => this.workers.delete(result.receipt.id));
      this.workers.set(result.receipt.id, { abort, done });
    }
    return result.receipt;
  }

  private async lockLease(tx: EngTransaction, epoch: number, deviceId: string) {
    const [lease] = await tx
      .select({ id: runnerLeases.id })
      .from(runnerLeases)
      .where(
        and(
          eq(runnerLeases.projectId, this.config.projectId),
          eq(runnerLeases.deviceId, deviceId),
          eq(runnerLeases.epoch, epoch),
          sql`${runnerLeases.expiresAt} > clock_timestamp()`,
        ),
      )
      .for('update');
    if (!lease) throw failure('STALE_LEASE_EPOCH', 'Runner lease is missing, expired, or stale');
  }

  private async requestStop(tx: EngTransaction, taskId: string, epoch: number, commandId: string) {
    const projectId = this.config.projectId;
    const [run] = await tx
      .update(runs)
      .set({ state: 'stopping' })
      .where(
        and(
          eq(runs.projectId, projectId),
          eq(runs.taskId, taskId),
          eq(runs.leaseEpoch, epoch),
          inArray(runs.state, activeStates),
        ),
      )
      .returning({ id: runs.id });
    if (!run) throw failure('RUN_NOT_ACTIVE', 'No active fixture run to cancel');
    await tx
      .update(tasks)
      .set({
        state: 'cancel_requested',
        cancelIntent: true,
        stateVersion: sql`${tasks.stateVersion} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(tasks.projectId, projectId), eq(tasks.id, taskId), eq(tasks.state, 'implementing')),
      );
    await tx
      .update(commandJournal)
      .set({ state: 'running', receipt: { runId: run.id } })
      .where(eq(commandJournal.id, commandId));
    return run.id;
  }

  private async execute(
    actor: DbActorContext,
    deviceId: string,
    receipt: CommandReceipt,
    requirement: string,
    assertAuthority: () => Promise<unknown>,
    signal: AbortSignal,
    liveModel?: NonNullable<LocalExecutionFixtureOptions['localModel']>,
  ) {
    // Yield during start so the UI can observe the run and request cancellation.
    await delay(2200, undefined, { signal }).catch(() => undefined);
    const authorized = <T>(work: () => T | Promise<T>) =>
      this.underRunAuthority(actor, deviceId, receipt, assertAuthority, signal, work);
    const dispatch = <T>(start: () => Promise<T>) =>
      authorized(() => {
        const pending = start();
        void pending.catch(() => undefined);
        // Release the authority rows while the authorized request runs.
        return { pending };
      });
    let evidence: RunDiffEvidence | undefined;
    let remainingTokens: number | undefined;
    let modelEvidence: LocalModelEvidence | undefined;
    let sandboxCheck: 'passed' | 'failed' | null = null;
    let sandboxStopped = true;
    if (liveModel && !signal.aborted) {
      const { config, scope } = liveModel;
      modelEvidence = {
        modelId: config.modelId,
        totalTokens: null,
        estimatedCostUsd: null,
        failureCode: null,
      };
      try {
        const worktree = this.worktreePath(receipt.id);
        const prepared = await authorized(() => {
          const { baseCommitSha } = createImportedWorktree(
            this.config.repoRoot,
            join(this.config.worktreesRoot, receipt.id),
            this.gitOptions(),
          );
          return { baseCommitSha, source: readLocalModelSource(worktree, scope) };
        });
        const turn =
          prepared &&
          (await dispatch(() =>
            proposeLocalModelEdit(config, scope, requirement, prepared.source, signal),
          ));
        if (prepared && turn) {
          const edit = await turn.pending;
          modelEvidence = edit.evidence;
          const content = edit.content;
          if (content !== null)
            evidence = await authorized(() => {
              writeLocalModelEdit(worktree, scope, content);
              const options = this.gitOptions();
              if (runHardenedGit(worktree, ['add', '--', scope.sourceFile], options).status !== 0) {
                throw failure(
                  'MODEL_EDIT_DIFF_FAILED',
                  'Could not stage the authorized model edit',
                );
              }
              const diff = inspectAndValidateWorktreeDiff(worktree, options);
              if (diff.changedFiles.length !== 1 || diff.changedFiles[0] !== scope.sourceFile) {
                throw failure(
                  'MODEL_EDIT_SCOPE_DENIED',
                  'The diff did not match the authorized source file',
                );
              }
              return { ...diff, baseCommitSha: prepared.baseCommitSha };
            });
          if (evidence && !signal.aborted) {
            const approvedDigest = evidence.sourceDigest;
            const test = await dispatch(() => {
              if (
                inspectAndValidateWorktreeDiff(worktree, this.gitOptions()).sourceDigest !==
                approvedDigest
              ) {
                throw failure('MODEL_DIFF_CHANGED', 'The model diff changed before the test');
              }
              return verifyLocalModelEdit(config, scope, worktree, signal);
            });
            if (test) {
              const check = await test.pending;
              sandboxStopped = check.stopped;
              if (!sandboxStopped) modelEvidence.failureCode = 'MODEL_TEST_STOP_UNCONFIRMED';
              if (!signal.aborted && sandboxStopped) {
                const unchanged = await authorized(
                  () =>
                    inspectAndValidateWorktreeDiff(worktree, this.gitOptions()).sourceDigest ===
                    approvedDigest,
                );
                if (unchanged === false) {
                  evidence = undefined;
                  modelEvidence.failureCode = 'MODEL_DIFF_CHANGED';
                }
                if (unchanged) {
                  sandboxCheck = check.passed ? 'passed' : 'failed';
                  if (!check.passed) modelEvidence.failureCode = check.failureCode;
                }
              }
            }
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          modelEvidence.failureCode =
            error instanceof RunnerProblemError
              ? error.problem.code
              : 'LOCAL_MODEL_EXECUTION_FAILED';
          if (modelEvidence.failureCode === 'MODEL_DIFF_CHANGED') evidence = undefined;
        }
      }
    } else if (!liveModel) {
      try {
        const fixture = await authorized(() => this.applyFixture(receipt, requirement, signal));
        evidence = fixture;
        if (fixture) remainingTokens = 200 - fixture.usage.totalTokens;
      } catch {
        this.logger.warn({ runId: receipt.id }, 'Fixture evidence could not be confirmed');
      }
    }
    if (!liveModel && evidence && this.config.sandboxedRepository && !signal.aborted) {
      try {
        const check = await runInDockerSandbox({
          profile: 'inspect',
          image: sandboxImage,
          requireLocalImage: true,
          workspacePath: this.worktreePath(receipt.id),
          command: [
            '/bin/sh',
            '-ec',
            'test "$(cat -- "$1")" = "$2"',
            'fixture-check',
            this.markerName(receipt.id),
            fixtureMarker,
          ],
          signal,
          timeoutMs: 6000,
          maxOutputBytes: 8192,
        });
        sandboxStopped = verifyContainerAbsent(check.containerName, check.dockerHost);
        if (!check.cancelled)
          sandboxCheck = check.exitCode === 0 && !check.timedOut ? 'passed' : 'failed';
      } catch {
        sandboxCheck = 'failed';
      }
    }
    await withActorTransaction(this.db, actor, async (tx) => {
      await tx.execute(executionTimeouts);
      await this.lockLease(tx, receipt.leaseEpoch, deviceId);
      const [run] = await tx
        .select({ state: runs.state })
        .from(runs)
        .where(and(eq(runs.projectId, receipt.projectId), eq(runs.id, receipt.id)))
        .for('update');
      if (!run || !activeStates.includes(run.state)) return;
      const cancelled = run.state === 'stopping' && sandboxStopped;
      let state = cancelled ? 'cancelled' : 'uncertain';
      if (modelEvidence?.failureCode && !signal.aborted && sandboxStopped && !cancelled)
        state = 'failed';
      else if (evidence && !signal.aborted && sandboxStopped && !cancelled) {
        if (sandboxCheck === 'failed') state = 'failed';
        if (!this.config.sandboxedRepository || sandboxCheck === 'passed') state = 'succeeded';
      }
      if ((evidence && sandboxStopped) || modelEvidence) {
        const checkpoint = {
          evidenceKind: liveModel ? 'live-provider' : 'deterministic-fixture',
          ...(evidence && sandboxStopped
            ? {
                baseCommitSha: evidence.baseCommitSha,
                changedFiles: evidence.changedFiles,
                sourceDigest: evidence.sourceDigest,
              }
            : {}),
          ...(remainingTokens === undefined ? {} : { remainingTokens }),
          ...(modelEvidence ? { modelEvidence } : {}),
          sandboxCheck,
        };
        await tx.insert(checkpoints).values({
          id: randomUUID(),
          projectId: receipt.projectId,
          runId: receipt.id,
          revision: receipt.revision,
          artifactRef: `local://${evidence && sandboxStopped ? 'execution-worktrees' : 'run-evidence'}/${receipt.id}`,
          artifactDigest: createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex'),
          state: checkpoint,
        });
      }
      await tx.update(runs).set({ state }).where(eq(runs.id, receipt.id));
      await this.finishCommands(tx, receipt.id, receipt.taskId, state);
      await tx
        .update(tasks)
        .set({
          state: cancelled ? 'cancelled' : 'blocked',
          resumeTargetState: cancelled || run.state === 'stopping' ? null : 'queued',
          pauseOrBlockReason: cancelled
            ? null
            : state === 'succeeded'
              ? 'local_execution_evidence_ready'
              : state === 'failed'
                ? (modelEvidence?.failureCode?.toLowerCase() ?? 'sandbox_check_failed')
                : 'fixture_reconciliation_required',
          stateVersion: sql`${tasks.stateVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(tasks.projectId, receipt.projectId),
            eq(tasks.id, receipt.taskId),
            eq(tasks.revision, receipt.revision),
            inArray(tasks.state, ['implementing', 'cancel_requested']),
          ),
        );
    });
    this.notifyOfficeActivity();
  }

  private async underRunAuthority<T>(
    actor: DbActorContext,
    deviceId: string,
    receipt: CommandReceipt,
    assertAuthority: () => Promise<unknown>,
    signal: AbortSignal,
    work: () => T | Promise<T>,
  ): Promise<T | undefined> {
    if (signal.aborted) return undefined;
    return withActorTransaction(this.db, actor, async (tx) => {
      await tx.execute(executionTimeouts);
      await this.lockLease(tx, receipt.leaseEpoch, deviceId);
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.id, deviceId),
            eq(devices.principalId, actor.principalId),
            isNull(devices.revokedAt),
          ),
        )
        .for('share');
      const [run] = await tx
        .select({ state: runs.state })
        .from(runs)
        .where(and(eq(runs.projectId, receipt.projectId), eq(runs.id, receipt.id)))
        .for('update');
      if (run?.state === 'running' && !signal.aborted && device) {
        // Hold the lease and device fences during the source snapshot and fixture write.
        const deadline = new AbortController();
        const authority = await Promise.race([
          assertAuthority().then(
            () => true,
            () => false,
          ),
          delay(2500, false, { signal: deadline.signal }),
        ]).finally(() => deadline.abort());
        const [budget] = await tx
          .select({
            available: sql<boolean>`${runnerLeases.expiresAt} > clock_timestamp() + interval '55 seconds'`,
          })
          .from(runnerLeases)
          .where(eq(runnerLeases.projectId, receipt.projectId));
        if (authority && budget?.available && !signal.aborted) {
          return await work();
        }
      }
    });
  }

  private async finishCommands(tx: EngTransaction, runId: string, taskId: string, state: string) {
    await tx
      .update(commandJournal)
      .set({ state })
      .where(
        and(
          eq(commandJournal.projectId, this.config.projectId),
          eq(commandJournal.taskId, taskId),
          sql`(${commandJournal.id} = ${runId} or ${commandJournal.receipt}->>'runId' = ${runId})`,
        ),
      );
  }

  private async applyFixture(receipt: CommandReceipt, requirement: string, signal: AbortSignal) {
    const gitOptions = this.gitOptions();
    const worktreePath = this.worktreePath(receipt.id);
    const { baseCommitSha } = this.config.sandboxedRepository
      ? createImportedWorktree(
          this.config.repoRoot,
          join(this.config.worktreesRoot, receipt.id),
          gitOptions,
        )
      : createScopedWorktree(this.config.repoRoot, worktreePath, gitOptions);
    const file = this.markerName(receipt.id);
    const result = await runAgentToolLoop({
      adapter: createDeterministicFixtureProvider(
        [
          {
            rawToolCall: {
              tool: 'file_write',
              path: file,
              content: `${fixtureMarker}\n`,
            },
          },
          {
            rawToolCall: {
              tool: 'finish',
              summary: 'Wrote fixture marker in an isolated worktree',
            },
          },
        ],
        { authorizedProviders: [fixtureAgent], localOnly: true },
      ),
      requirement,
      worktreePath,
      controlMode: 'copilot',
      maxSteps: 2,
      maxTotalTokens: 200,
      gitOptions,
      signal,
    });
    if (
      result.stopReason !== 'completed' ||
      signal.aborted ||
      result.changedFiles.length !== 1 ||
      result.changedFiles[0] !== file ||
      runHardenedGit(worktreePath, ['add', '--', file], gitOptions).status !== 0
    )
      return undefined;
    const diff = inspectAndValidateWorktreeDiff(worktreePath, gitOptions);
    return { ...result, ...diff, baseCommitSha };
  }

  private gitOptions() {
    return { timeoutMs: 4000, isolatedConfigFile: this.config.gitConfigFile };
  }

  private markerName(runId: string) {
    return `agentic-fixture-${runId}.txt`;
  }

  private worktreePath(runId: string) {
    const root = join(this.config.worktreesRoot, runId);
    return this.config.sandboxedRepository ? join(root, 'checkout') : root;
  }

  async close() {
    this.closed = true;
    this.notifyOfficeActivity();
    for (const worker of this.workers.values()) worker.abort.abort();
    await Promise.allSettled(this.admissions);
    const workers = [...this.workers.values()];
    for (const worker of workers) worker.abort.abort();
    await Promise.all(workers.map((worker) => worker.done));
  }
}
