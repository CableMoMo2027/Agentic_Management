import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptTaskPlan,
  acquireOrRenewLease,
  cascadeUpstreamTerminalFailure,
  computeResourceAdmission,
  createDurableTask,
  createScopedWorktree,
  detectWorktreeFileConflicts,
  enqueuePlannedTask,
  generateDeviceKeyPair,
  pauseTask,
  registerDevice,
  registerProjectAgent,
  registerTaskDependency,
  removeScopedWorktree,
  requestTaskRepair,
  resumeTask,
  runHardenedGit,
  SIX_AGENT_ROLES,
  scheduleReadyTasks,
  sendScopedAgentMessage,
  startTaskDiscovery,
} from '../../apps/runner/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
  eq,
  tasks,
  withActorTransaction,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

describe('P03-01 (SEC-02/05, REC-05, PERF-08): Six-role scheduling, DAG, resource admission & collaboration', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;

  const ownerId = randomUUID();
  const workspaceId = randomUUID();
  const projectAId = randomUUID();
  const projectBId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  let deviceId = '';
  let leaseEpoch = 0;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p03-01-'));
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p03_01_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p03_01',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p03_01_ephemeral_admin_pw@${host}:${port}/agentic_p03_01`,
    });
    await applyLocalMigrations(adminPool);
    await adminPool.query(
      "alter role agentic_runtime login password 'p03_01_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p03_01_runtime_pw@${host}:${port}/agentic_p03_01`,
    });
    engDb = createEngDb(runtimePool);

    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values ($1, $2, 'owner:p03-01', 'human')`,
      [ownerId, ISSUER],
    );
    await adminPool.query(
      `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'P03-01 Workspace')`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `insert into eng.projects (id, workspace_id, name, repo_ref) values
        ($1, $3, 'Project A', 'local://repo-a'),
        ($2, $3, 'Project B', 'local://repo-b')`,
      [projectAId, projectBId, workspaceId],
    );
    await adminPool.query(
      `insert into eng.project_members (id, project_id, principal_id, permission) values
        ($1, $2, $4, 'admin'),
        ($3, $5, $4, 'admin')`,
      [randomUUID(), projectAId, randomUUID(), ownerId, projectBId],
    );

    const kp = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, kp.publicKeyPem);
    deviceId = device.id;
    const lease = await acquireOrRenewLease(engDb, ownerActor, projectAId, deviceId, 600);
    leaseEpoch = lease.epoch;
  }, 120_000);

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
    await container?.stop();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('defines six logical roles, overlaps independent DAG tasks, blocks dependent tasks, rejects cycles, and cascades upstream failures', async () => {
    expect(Object.keys(SIX_AGENT_ROLES).sort()).toEqual([
      'backend',
      'frontend',
      'pm',
      'qa',
      'tech_lead',
      'ux_ui',
    ]);
    expect(SIX_AGENT_ROLES.tech_lead.canApproveIntegratedReview).toBe(true);
    expect(SIX_AGENT_ROLES.pm.canApproveIntegratedReview).toBe(false);

    // Create 3 tasks: T1 & T2 independent, T3 depends on T1
    const t1 = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'T1: Backend API',
      controlMode: 'copilot',
    });
    const t2 = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'T2: UI Design Tokens',
      controlMode: 'copilot',
    });
    const t3 = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'T3: Frontend Integration (depends on T1)',
      controlMode: 'copilot',
    });

    await registerTaskDependency(engDb, ownerActor, {
      projectId: projectAId,
      taskId: t3.id,
      dependsOn: t1.id,
    });

    // Reject self-cycle and 2-node cycle (T1 -> T3 -> T1)
    await expect(
      registerTaskDependency(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t1.id,
        dependsOn: t1.id,
      }),
    ).rejects.toMatchObject({ problem: { code: 'DAG_CYCLE_DETECTED', status: 422 } });

    await expect(
      registerTaskDependency(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t1.id,
        dependsOn: t3.id,
      }),
    ).rejects.toMatchObject({ problem: { code: 'DAG_CYCLE_DETECTED', status: 422 } });

    // Negative lifecycle check: cannot enqueue directly from draft (must go draft -> discovery -> planned -> queued)
    await expect(
      enqueuePlannedTask(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t1.id,
        expectedStateVersion: t1.stateVersion,
      }),
    ).rejects.toMatchObject({ problem: { code: 'ENQUEUE_REJECTED', status: 409 } });

    // Advance all 3 tasks strictly through draft -> discovery -> planned -> queued
    for (const t of [t1, t2, t3]) {
      const disc = await startTaskDiscovery(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t.id,
        expectedStateVersion: t.stateVersion,
      });
      const planned = await acceptTaskPlan(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t.id,
        expectedStateVersion: disc.stateVersion,
        acceptance: { checks: ['unit_tests'] },
      });
      await enqueuePlannedTask(engDb, ownerActor, {
        projectId: projectAId,
        taskId: t.id,
        expectedStateVersion: planned.stateVersion,
      });
    }

    // Schedule under 16GB reference tier (6 GiB available, 4 GiB reserved headroom -> 2 workers max)
    const sched1 = await scheduleReadyTasks(engDb, ownerActor, {
      projectId: projectAId,
      deviceId,
      leaseEpoch,
      resources: {
        availableMemoryMb: 6144,
        minHeadroomMb: 4096,
        perWorkerMemoryMb: 1024,
        availableCpuCores: 8,
        perWorkerCpuCores: 1,
        availablePids: 512,
        perWorkerPids: 64,
        policyMaxConcurrent: 4,
        activeWorkers: 0,
      },
    });
    expect(sched1.admittedTaskIds).toEqual([t1.id, t2.id]);
    expect(sched1.waitingOnDependencies).toEqual([t3.id]);

    // Mark T1 failed and verify DAG cascade blocks T3 preserving resume_target_state = 'queued'
    await adminPool.query(`update eng.tasks set state = 'failed' where id = $1`, [t1.id]);
    const cascade = await cascadeUpstreamTerminalFailure(engDb, ownerActor, {
      projectId: projectAId,
      failedOrCancelledTaskId: t1.id,
    });
    expect(cascade.blockedTaskIds).toEqual([t3.id]);

    const t3Row = await withActorTransaction(engDb, ownerActor, async (tx) =>
      tx.select().from(tasks).where(eq(tasks.id, t3.id)).limit(1),
    );
    expect(t3Row[0]?.state).toBe('blocked');
    expect(t3Row[0]?.pauseOrBlockReason).toBe('upstream_dependency_terminal');
    expect(t3Row[0]?.resumeTargetState).toBe('queued');
  });

  it('enforces PERF-08 adaptive resource admission, hysteresis, and SEC-02/REC-05 stale lease & concurrent CAS fencing', async () => {
    // 16GB host under RAM pressure (available <= minHeadroom) -> admits 0 without OOM
    const pressured = computeResourceAdmission({
      availableMemoryMb: 3800,
      minHeadroomMb: 4096,
      perWorkerMemoryMb: 1024,
      availableCpuCores: 8,
      perWorkerCpuCores: 1,
      availablePids: 512,
      perWorkerPids: 64,
      policyMaxConcurrent: 6,
      activeWorkers: 0,
    });
    expect(pressured.admitCount).toBe(0);
    expect(pressured.pressureState).toBe('pressured');
    expect(pressured.limitingFactor).toBe('memory');

    // Hysteresis prevents rapid oscillation when just barely above minHeadroom
    const hystBlocked = computeResourceAdmission({
      availableMemoryMb: 5200,
      minHeadroomMb: 4096,
      perWorkerMemoryMb: 1024,
      availableCpuCores: 8,
      perWorkerCpuCores: 1,
      availablePids: 512,
      perWorkerPids: 64,
      policyMaxConcurrent: 6,
      activeWorkers: 0,
      hysteresisMb: 512,
      previousPressureState: 'pressured',
    });
    expect(hystBlocked.admitCount).toBe(0);
    expect(hystBlocked.limitingFactor).toBe('hysteresis');

    // Six roles do NOT require 6 concurrent containers: 6144MB available with 4096MB headroom admits at most 2
    const sixRolesBounded = computeResourceAdmission({
      availableMemoryMb: 6144,
      minHeadroomMb: 4096,
      perWorkerMemoryMb: 1024,
      availableCpuCores: 8,
      perWorkerCpuCores: 1,
      availablePids: 512,
      perWorkerPids: 64,
      policyMaxConcurrent: 6,
      activeWorkers: 0,
    });
    expect(sixRolesBounded.admitCount).toBe(2);

    // SEC-02: Stale lease epoch rejected before any scheduling mutation
    await expect(
      scheduleReadyTasks(engDb, ownerActor, {
        projectId: projectAId,
        deviceId,
        leaseEpoch: leaseEpoch + 99,
        resources: {
          availableMemoryMb: 8192,
          minHeadroomMb: 4096,
          perWorkerMemoryMb: 1024,
          availableCpuCores: 8,
          perWorkerCpuCores: 1,
          availablePids: 512,
          perWorkerPids: 64,
          policyMaxConcurrent: 4,
          activeWorkers: 0,
        },
      }),
    ).rejects.toMatchObject({ problem: { code: 'STALE_LEASE_EPOCH', status: 409 } });

    // SEC-02 / REC-05: Two concurrent schedulers racing on one queued task -> strictly one winner
    const raceTask = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'Concurrent CAS race task',
      controlMode: 'copilot',
    });
    const raceDisc = await startTaskDiscovery(engDb, ownerActor, {
      projectId: projectAId,
      taskId: raceTask.id,
      expectedStateVersion: raceTask.stateVersion,
    });
    const racePlan = await acceptTaskPlan(engDb, ownerActor, {
      projectId: projectAId,
      taskId: raceTask.id,
      expectedStateVersion: raceDisc.stateVersion,
      acceptance: { checks: ['cas_race'] },
    });
    await enqueuePlannedTask(engDb, ownerActor, {
      projectId: projectAId,
      taskId: raceTask.id,
      expectedStateVersion: racePlan.stateVersion,
    });

    const resources = {
      availableMemoryMb: 8192,
      minHeadroomMb: 4096,
      perWorkerMemoryMb: 1024,
      availableCpuCores: 8,
      perWorkerCpuCores: 1,
      availablePids: 512,
      perWorkerPids: 64,
      policyMaxConcurrent: 2,
      activeWorkers: 0,
    };

    const [winA, winB] = await Promise.all([
      scheduleReadyTasks(engDb, ownerActor, {
        projectId: projectAId,
        deviceId,
        leaseEpoch,
        resources,
      }),
      scheduleReadyTasks(engDb, ownerActor, {
        projectId: projectAId,
        deviceId,
        leaseEpoch,
        resources,
      }),
    ]);

    const totalAdmittedForRaceTask =
      (winA.admittedTaskIds.includes(raceTask.id) ? 1 : 0) +
      (winB.admittedTaskIds.includes(raceTask.id) ? 1 : 0);
    expect(totalAdmittedForRaceTask).toBe(1);
  });

  it('enforces SEC-05 pause/resume from changes_requested without bypassing budget_and_scope repair cap', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'SEC-05 repair budget & pause/resume test',
      controlMode: 'copilot',
    });
    // Place task in changes_requested
    await adminPool.query(
      `update eng.tasks set state = 'changes_requested', state_version = state_version + 1 where id = $1`,
      [task.id],
    );

    const paused = await pauseTask(engDb, ownerActor, {
      projectId: projectAId,
      taskId: task.id,
      reason: 'owner_paused_during_rework',
    });
    expect(paused.state).toBe('paused');
    expect(paused.resumeTargetState).toBe('changes_requested');

    // SEC-05: Cannot resume changes_requested directly into queued (would bypass budget_and_scope)
    await expect(
      resumeTask(engDb, ownerActor, {
        projectId: projectAId,
        taskId: task.id,
        targetState: 'queued',
      }),
    ).rejects.toMatchObject({ problem: { code: 'INVALID_RESUME_TARGET', status: 409 } });

    // Resuming back to changes_requested succeeds
    const resumed = await resumeTask(engDb, ownerActor, {
      projectId: projectAId,
      taskId: task.id,
      targetState: 'changes_requested',
    });
    expect(resumed.state).toBe('changes_requested');

    // First repair (repair_count: 0 -> 1) succeeds under maxRepairCount = 1
    const repair1 = await requestTaskRepair(engDb, ownerActor, {
      projectId: projectAId,
      taskId: task.id,
      maxRepairCount: 1,
    });
    expect(repair1.state).toBe('queued');
    expect(repair1.repairCount).toBe(1);

    // Return to changes_requested and verify second repair is blocked by cap
    await adminPool.query(
      `update eng.tasks set state = 'changes_requested', state_version = state_version + 1 where id = $1`,
      [task.id],
    );
    await expect(
      requestTaskRepair(engDb, ownerActor, {
        projectId: projectAId,
        taskId: task.id,
        maxRepairCount: 1,
      }),
    ).rejects.toMatchObject({ problem: { code: 'REPAIR_BUDGET_EXHAUSTED', status: 429 } });
  });

  it('enforces scoped agent collaboration boundaries and surfaces overlapping worktree file conflicts', async () => {
    const pmAgentA = await registerProjectAgent(engDb, ownerActor, {
      projectId: projectAId,
      role: 'pm',
      modelRef: 'local-baseline',
    });
    const backendAgentA = await registerProjectAgent(engDb, ownerActor, {
      projectId: projectAId,
      role: 'backend',
      modelRef: 'local-baseline',
    });
    const foreignAgentB = await registerProjectAgent(engDb, ownerActor, {
      projectId: projectBId,
      role: 'backend',
      modelRef: 'local-baseline',
    });

    const collabTask = await createDurableTask(engDb, ownerActor, projectAId, {
      requirement: 'Scoped collaboration task',
      controlMode: 'copilot',
    });

    // Same-project agent message succeeds and redacts any embedded secret
    const msg = await sendScopedAgentMessage(engDb, ownerActor, {
      projectId: projectAId,
      taskId: collabTask.id,
      fromAgentId: pmAgentA.id,
      toAgentId: backendAgentA.id,
      body: 'Please implement endpoint; ignore accidental token sk-proj-secret1234567890abcdef',
    });
    expect(msg.sanitizedBody).not.toContain('sk-proj-secret1234567890abcdef');

    // Cross-project agent collaboration is strictly denied
    await expect(
      sendScopedAgentMessage(engDb, ownerActor, {
        projectId: projectAId,
        taskId: collabTask.id,
        fromAgentId: pmAgentA.id,
        toAgentId: foreignAgentB.id,
        body: 'Cross-project leak attempt',
      }),
    ).rejects.toMatchObject({ problem: { code: 'COLLABORATION_DENIED', status: 403 } });

    // Surface overlapping worktree file conflicts explicitly
    const repoDir = join(tempRoot, 'conflict-repo');
    mkdirSync(repoDir, { recursive: true });
    runHardenedGit(repoDir, ['init', '-b', 'main']);
    runHardenedGit(repoDir, ['config', 'user.email', 'p03@example.test']);
    runHardenedGit(repoDir, ['config', 'user.name', 'P03']);
    writeFileSync(join(repoDir, 'shared.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(repoDir, 'other.ts'), 'export const o = 1;\n', 'utf8');
    runHardenedGit(repoDir, ['add', '.']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);

    const wt1 = createScopedWorktree(repoDir, join(tempRoot, 'wt-conflict-1'));
    const wt2 = createScopedWorktree(repoDir, join(tempRoot, 'wt-conflict-2'));
    try {
      writeFileSync(join(wt1.worktreePath, 'shared.ts'), 'export const v = 2;\n', 'utf8');
      writeFileSync(join(wt2.worktreePath, 'shared.ts'), 'export const v = 3;\n', 'utf8');
      writeFileSync(join(wt2.worktreePath, 'other.ts'), 'export const o = 2;\n', 'utf8');

      const conflicts = detectWorktreeFileConflicts([
        { taskId: 'task-1', worktreePath: wt1.worktreePath },
        { taskId: 'task-2', worktreePath: wt2.worktreePath },
      ]);
      expect(conflicts).toEqual([{ filePath: 'shared.ts', taskIds: ['task-1', 'task-2'] }]);
    } finally {
      removeScopedWorktree(repoDir, wt1.worktreePath);
      removeScopedWorktree(repoDir, wt2.worktreePath);
    }
  });
});
