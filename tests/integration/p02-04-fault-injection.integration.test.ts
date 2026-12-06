import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  beginSideEffectCommand,
  createDurableTask,
  executeWithCoordinatedRetry,
  generateDeviceKeyPair,
  HostSleepGuard,
  loadAndVerifyCheckpoint,
  markCommandUncertain,
  RunnerProblemError,
  reconcileSideEffectCommand,
  registerDevice,
  requestTaskCancellation,
  runInDockerSandbox,
  ScopedCircuitBreaker,
  transitionTaskToImplementing,
  verifyContainerAbsent,
  writeVerifiedCheckpoint,
} from '../../apps/runner/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

describe('P02-04 Fault Injection (REC-01/02/03/07/10, SB-07 & sandbox hardening)', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;

  const ownerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  let deviceId = '';
  let leaseEpoch = 0;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p02-04-'));
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p02_04_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p02_04',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p02_04_ephemeral_admin_pw@${host}:${port}/agentic_p02_04`,
    });
    await applyLocalMigrations(adminPool);
    await adminPool.query(
      "alter role agentic_runtime login password 'p02_04_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p02_04_runtime_pw@${host}:${port}/agentic_p02_04`,
    });
    engDb = createEngDb(runtimePool);

    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values ($1, $2, 'owner:p02-04', 'human')`,
      [ownerId, ISSUER],
    );
    await adminPool.query(
      `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'P02-04 Workspace')`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `insert into eng.projects (id, workspace_id, name, repo_ref) values ($1, $2, 'P02-04 Project', 'local://repo')`,
      [projectId, workspaceId],
    );
    await adminPool.query(
      `insert into eng.project_members (id, project_id, principal_id, permission) values ($1, $2, $3, 'admin')`,
      [randomUUID(), projectId, ownerId],
    );

    const kp = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, kp.publicKeyPem);
    deviceId = device.id;
    const lease = await acquireOrRenewLease(engDb, ownerActor, projectId, deviceId, 600);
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

  it('enforces REC-01 circuit breaker open/half-open/closed transitions and pauses when Retry-After exceeds deadline', async () => {
    let monoNow = 1000;
    const breaker = new ScopedCircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5000,
      nowMs: () => monoNow,
    });
    const scope = 'openai-compat:local:chat';

    // Persistent 503 trips breaker open after 2 consecutive transient failures
    await expect(
      executeWithCoordinatedRetry({
        scopeKey: scope,
        breaker,
        maxRetries: 3,
        totalDeadlineMs: 10_000,
        baseBackoffMs: 10,
        nowMs: () => monoNow,
        sleepMs: async (ms) => {
          monoNow += ms;
        },
        operation: async () => {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:provider-503',
            title: 'Upstream 503',
            status: 503,
            category: 'transient',
            code: 'PROVIDER_UNAVAILABLE',
            retriable: true,
          });
        },
      }),
    ).rejects.toMatchObject({ problem: { code: 'CIRCUIT_OPEN', status: 503 } });

    expect(breaker.getState(scope)).toBe('open');

    // Immediate call while open is blocked without executing operation
    let invokedWhileOpen = false;
    await expect(
      breaker.execute(scope, async () => {
        invokedWhileOpen = true;
        return 'nope';
      }),
    ).rejects.toMatchObject({ problem: { code: 'CIRCUIT_OPEN', status: 503 } });
    expect(invokedWhileOpen).toBe(false);

    // Advance monotonic clock past cooldown -> half_open probe succeeds -> closes circuit
    monoNow += 5000;
    expect(breaker.getState(scope)).toBe('half_open');
    const recovered = await breaker.execute(scope, async () => 'ok-after-cooldown');
    expect(recovered).toBe('ok-after-cooldown');
    expect(breaker.getState(scope)).toBe('closed');

    // Retry-After exceeding remaining deadline pauses immediately instead of shortening wait
    const freshBreaker = new ScopedCircuitBreaker({
      failureThreshold: 5,
      cooldownMs: 5000,
      nowMs: () => monoNow,
    });
    await expect(
      executeWithCoordinatedRetry({
        scopeKey: 'openai-compat:local:rate-limit',
        breaker: freshBreaker,
        maxRetries: 2,
        totalDeadlineMs: 2000,
        nowMs: () => monoNow,
        sleepMs: async () => {
          throw new Error('Should not shorten Retry-After sleep');
        },
        operation: async () => {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:rate-limited',
            title: 'Rate limited for 10s',
            status: 429,
            category: 'transient',
            code: 'PROVIDER_RATE_LIMITED',
            retriable: true,
            retryAfter: 10,
          });
        },
      }),
    ).rejects.toMatchObject({ problem: { code: 'RETRY_AFTER_EXCEEDS_DEADLINE', status: 429 } });
  });

  it('enforces REC-10 host-sleep / wall-clock jump detection and PostgreSQL now() lease revalidation', async () => {
    let wallMs = 1_700_000_000_000;
    let monoMs = 10_000;

    const guard = new HostSleepGuard({
      heartbeatIntervalMs: 5_000,
      maxClockSkewMs: 5_000,
      wallClockMs: () => wallMs,
      monotonicClockMs: () => monoMs,
    });

    // Normal heartbeat tick passes
    wallMs += 2_000;
    monoMs += 2_000;
    expect(guard.checkHeartbeat()).toEqual({ ok: true, reason: null });

    // Simulate host sleep / wall-clock jump (+60s wall jump, +1s mono)
    wallMs += 60_000;
    monoMs += 1_000;
    expect(() => guard.assertReadyForToolEffect()).toThrow(
      /REVALIDATION_REQUIRED_AFTER_CLOCK_JUMP/,
    );
    expect(guard.requiresRevalidation).toBe(true);
    expect(guard.reason).toBe('wall_clock_jump_detected');

    // Revalidating with stale epoch fails closed against PostgreSQL now()
    await expect(
      guard.revalidateLeaseAgainstDb(engDb, ownerActor, projectId, leaseEpoch + 99),
    ).rejects.toMatchObject({ problem: { code: 'STALE_LEASE_EPOCH', status: 409 } });
    expect(guard.requiresRevalidation).toBe(true);

    // Revalidating with active lease against PostgreSQL now() clears pause latch
    const revalidated = await guard.revalidateLeaseAgainstDb(
      engDb,
      ownerActor,
      projectId,
      leaseEpoch,
    );
    expect(revalidated).toEqual({ revalidated: true, epoch: leaseEpoch });
    expect(guard.requiresRevalidation).toBe(false);
    expect(() => guard.assertReadyForToolEffect()).not.toThrow();
  });

  it('verifies REC-02 not_applied retry path, REC-03 corruption block, and REC-07 cancel non-resume under fault injection', async () => {
    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'P02-04 combined REC-02/03/07 fault injection',
      controlMode: 'copilot',
    });
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    // REC-02: crash -> uncertain -> blocks blind replay -> not_applied reconciliation -> fresh retry succeeds
    const key1 = `p02-04-k1-${randomUUID()}`;
    const cmd1 = await beginSideEffectCommand(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      deviceId,
      idempotencyKey: key1,
      action: 'git.stage_patch',
      payload: { patch: 'v1' },
      expectedRevision: 0,
      leaseEpoch,
    });
    await markCommandUncertain(engDb, ownerActor, {
      projectId,
      commandId: cmd1.command.id,
      reason: 'injected_sigkill_before_receipt',
    });
    await expect(
      beginSideEffectCommand(engDb, ownerActor, {
        projectId,
        taskId: task.id,
        deviceId,
        idempotencyKey: key1,
        action: 'git.stage_patch',
        payload: { patch: 'v1' },
        expectedRevision: 0,
        leaseEpoch,
      }),
    ).rejects.toMatchObject({
      problem: { code: 'UNCERTAIN_EFFECT_REQUIRES_RECONCILIATION', status: 409 },
    });

    const reconNotApplied = await reconcileSideEffectCommand(engDb, ownerActor, {
      projectId,
      commandId: cmd1.command.id,
      leaseEpoch,
      observedOutcome: 'not_applied',
    });
    expect(reconNotApplied.command.state).toBe('failed');
    expect(reconNotApplied.taskBlocked).toBe(false);

    // REC-03: corrupted checkpoint digest blocks restore
    const cpPath = join(tempRoot, `cp-${task.id}.json`);
    const cp = await writeVerifiedCheckpoint(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      leaseEpoch,
      revision: 0,
      artifactPath: cpPath,
      checkpointState: { step: 'before_fault' },
    });
    writeFileSync(cpPath, '{"step":"tampered"}', 'utf8');
    await expect(loadAndVerifyCheckpoint(engDb, ownerActor, cp.id)).rejects.toMatchObject({
      problem: { code: 'CHECKPOINT_CORRUPTED', status: 422 },
    });

    // REC-07: cancel blocks resume permanently
    await requestTaskCancellation(engDb, ownerActor, {
      projectId,
      taskId: task.id,
      reason: 'fault_injection_cancel',
    });
    await expect(loadAndVerifyCheckpoint(engDb, ownerActor, cp.id)).rejects.toMatchObject({
      problem: { code: 'CANCEL_INTENT_BLOCKS_RESUME', status: 409 },
    });
  });

  it('enforces SB-07 verified termination, @sha256 image pinning, and streaming output cap on real Docker', async () => {
    const workdir = join(tempRoot, 'docker-sb07');
    mkdirSync(workdir, { recursive: true });

    // P02-01 MINOR-1 hardening: unpinned mutable tag rejected fail-closed
    await expect(
      runInDockerSandbox({
        profile: 'inspect',
        image: 'postgres:16-alpine',
        workspacePath: workdir,
        command: ['sh', '-c', 'echo should-not-run'],
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNPINNED_SANDBOX_IMAGE', status: 400 } });

    // Streaming output byte cap bounds runaway stdout without exhausting RAM
    const capRes = await runInDockerSandbox({
      profile: 'inspect',
      image: POSTGRES_IMAGE,
      workspacePath: workdir,
      command: ['sh', '-c', 'yes 0123456789abcdef | head -n 5000'],
      maxOutputBytes: 4096,
      timeoutMs: 10_000,
    });
    expect(capRes.outputTruncated).toBe(true);
    expect(Buffer.byteLength(capRes.stdout, 'utf8')).toBeLessThanOrEqual(4096);

    // SB-07: AbortSignal kills container + child process tree with verified container absence
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1200);
    const killRes = await runInDockerSandbox({
      profile: 'develop',
      image: POSTGRES_IMAGE,
      workspacePath: workdir,
      command: ['sh', '-c', 'sleep 120 & sleep 120 & wait'],
      timeoutMs: 15_000,
      signal: ac.signal,
    });
    expect(killRes.cancelled).toBe(true);
    expect(verifyContainerAbsent(killRes.containerName)).toBe(true);
  });
});
