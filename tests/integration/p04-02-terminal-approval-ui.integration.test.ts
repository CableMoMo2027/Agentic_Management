import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  computeDeliveryActionDigest,
  createDurableTask,
  createScopedWorktree,
  generateDeviceKeyPair,
  recordQaEvidence,
  registerDevice,
  removeScopedWorktree,
  requestHumanApproval,
  runHardenedGit,
  sha256Hex,
  signDeviceGrant,
  startLocalRunnerServer,
  submitIndependentReview,
  submitTaskRevision,
  transitionTaskToImplementing,
  writeArtifactAtomically,
} from '../../apps/runner/dist/index.js';
import { createLocalEditorClient } from '../../apps/web/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

async function waitForOutputContains(
  fetchOutput: () => Promise<{ readonly output: string }>,
  needle: string,
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await fetchOutput();
    if (snap.output.includes(needle)) {
      return snap.output;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  const finalSnap = await fetchOutput();
  return finalSnap.output;
}

describe('P04-02: Scoped local PTY (node-pty), E2EE remote block, redaction, cancel & approval inbox report', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;
  let repoDir: string;
  let worktreePath: string;
  let runnerServer: Awaited<ReturnType<typeof startLocalRunnerServer>>;

  const ownerId = randomUUID();
  const reviewerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  const reviewerActor = { principalId: reviewerId, issuer: ISSUER };
  const bearerToken = `tok-p04-02-${randomUUID()}`;
  const reviewerBearerToken = `tok-p04-02-ro-${randomUUID()}`;
  let deviceId = '';
  let deviceGrant = '';
  let reviewerDeviceGrant = '';
  let leaseEpoch = 0;
  let taskId = '';

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p04-02-'));
    repoDir = join(tempRoot, 'pty-repo');
    mkdirSync(repoDir, { recursive: true });
    runHardenedGit(repoDir, ['init', '-b', 'main']);
    runHardenedGit(repoDir, ['config', 'user.email', 'p04-02@example.test']);
    runHardenedGit(repoDir, ['config', 'user.name', 'P04-02']);
    writeFileSync(join(repoDir, 'README.md'), '# PTY Test\n', 'utf8');
    runHardenedGit(repoDir, ['add', '.']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);

    const wt = createScopedWorktree(repoDir, join(tempRoot, 'wt-pty'));
    worktreePath = wt.worktreePath;

    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p04_02_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p04_02',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p04_02_ephemeral_admin_pw@${host}:${port}/agentic_p04_02`,
    });
    await applyLocalMigrations(adminPool);
    await adminPool.query(
      "alter role agentic_runtime login password 'p04_02_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p04_02_runtime_pw@${host}:${port}/agentic_p04_02`,
    });
    engDb = createEngDb(runtimePool);

    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values
        ($1, $3, 'owner:p04-02', 'human'),
        ($2, $3, 'reviewer:p04-02', 'human')`,
      [ownerId, reviewerId, ISSUER],
    );
    await adminPool.query(
      `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'P04-02 WS')`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `insert into eng.projects (id, workspace_id, name, repo_ref) values ($1, $2, 'P04-02 Project', 'local://pty')`,
      [projectId, workspaceId],
    );
    await adminPool.query(
      `insert into eng.project_members (id, project_id, principal_id, permission) values
        ($1, $2, $3, 'admin'),
        ($4, $2, $5, 'write')`,
      [randomUUID(), projectId, ownerId, randomUUID(), reviewerId],
    );

    const kp = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, kp.publicKeyPem);
    deviceId = device.id;
    deviceGrant = signDeviceGrant(
      {
        deviceId,
        principalId: ownerId,
        issuer: ISSUER,
        scope: 'runner:local',
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      kp.privateKeyPem,
    );
    const lease = await acquireOrRenewLease(engDb, ownerActor, projectId, deviceId, 600);
    leaseEpoch = lease.epoch;

    const task = await createDurableTask(engDb, ownerActor, projectId, {
      requirement: 'P04-02 PTY and approval inbox task',
      controlMode: 'copilot',
    });
    taskId = task.id;
    await transitionTaskToImplementing(engDb, ownerActor, {
      projectId,
      taskId,
      leaseEpoch,
      expectedStateVersion: task.stateVersion,
    });

    const revKp = generateDeviceKeyPair();
    const revDevice = await registerDevice(engDb, reviewerActor, revKp.publicKeyPem);
    reviewerDeviceGrant = signDeviceGrant(
      {
        deviceId: revDevice.id,
        principalId: reviewerId,
        issuer: ISSUER,
        scope: 'runner:local',
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      revKp.privateKeyPem,
    );

    runnerServer = await startLocalRunnerServer({
      db: engDb,
      allowedOrigins: ['http://127.0.0.1:3000'],
      verifyBearer: async (authHeader) => {
        if (authHeader === `Bearer ${bearerToken}`) return ownerActor;
        if (authHeader === `Bearer ${reviewerBearerToken}`) return reviewerActor;
        throw new Error('Unauthorized');
      },
      resolveTaskWorktree: async (reqTaskId, actor) =>
        reqTaskId === taskId && (actor.principalId === ownerId || actor.principalId === reviewerId)
          ? worktreePath
          : null,
      resolvePtyGrant: async (reqTaskId, actor) => {
        if (reqTaskId !== taskId) return null;
        return actor.principalId === ownerId ? 'write' : 'read_only';
      },
    });
  }, 120_000);

  afterAll(async () => {
    await runnerServer?.close();
    if (repoDir && worktreePath) {
      removeScopedWorktree(repoDir, worktreePath);
    }
    await runtimePool?.end();
    await adminPool?.end();
    await container?.stop();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces read_only PTY denial, remote E2EE block, redacted real node-pty execution & cancel, and revision-bound approval inbox', async () => {
    const client = createLocalEditorClient({
      runnerBaseUrl: runnerServer.baseUrl,
      getAccessToken: () => bearerToken,
      getDeviceGrant: () => deviceGrant,
    });

    // 1. Remote sensitive terminal stream blocked until server-side E2EE is validated (even if client spoofs e2eeVerified: true!)
    await expect(
      client.openPty(taskId, {
        interactiveGrant: 'read_only',
        transportMode: 'remote_relay',
        e2eeVerified: true,
      }),
    ).rejects.toMatchObject({ problem: { code: 'REMOTE_E2EE_REQUIRED', status: 403 } });

    // 1b. Read-only actor cannot self-escalate by requesting interactiveGrant: 'write'
    const readOnlyClient = createLocalEditorClient({
      runnerBaseUrl: runnerServer.baseUrl,
      getAccessToken: () => reviewerBearerToken,
      getDeviceGrant: () => reviewerDeviceGrant,
    });
    await expect(
      readOnlyClient.openPty(taskId, {
        interactiveGrant: 'write',
        transportMode: 'local_direct',
      }),
    ).rejects.toMatchObject({ problem: { code: 'PTY_WRITE_GRANT_DENIED', status: 403 } });

    // 2. Read-only PTY user cannot type
    const roSession = await client.openPty(taskId, {
      interactiveGrant: 'read_only',
      transportMode: 'local_direct',
    });
    expect(roSession.state).toBe('open');
    await expect(client.writePtyInput(roSession.sessionId, 'echo nope\r')).rejects.toMatchObject({
      problem: { code: 'PTY_READ_ONLY_DENIED', status: 403 },
    });
    const roClosed = await client.cancelPty(roSession.sessionId);
    expect(roClosed.state).toBe('closed');

    // 3. Write-granted real node-pty runs command, scrubs host secrets, redacts output secrets, and cancels cleanly
    const hostSecretKey = 'AGENTIC_PTY_HOST_SECRET';
    process.env[hostSecretKey] = 'sk-host-pty-secret-must-not-appear-999999';
    try {
      const rwSession = await client.openPty(taskId, {
        interactiveGrant: 'write',
        transportMode: 'local_direct',
      });
      expect(rwSession.state).toBe('open');

      await client.writePtyInput(
        rwSession.sessionId,
        'echo P04_02_PTY_OK sk-proj-secret1234567890abcdef\r',
      );
      const output = await waitForOutputContains(
        () => client.readPtyOutput(rwSession.sessionId),
        'P04_02_PTY_OK',
      );
      expect(output).toContain('P04_02_PTY_OK');
      expect(output).not.toContain('sk-proj-secret1234567890abcdef');
      expect(output).not.toContain('sk-host-pty-secret-must-not-appear-999999');

      const cancelled = await client.cancelPty(rwSession.sessionId);
      expect(cancelled.state).toBe('closed');

      await expect(client.writePtyInput(rwSession.sessionId, 'echo after\r')).rejects.toMatchObject(
        { problem: { code: 'PTY_SESSION_CLOSED', status: 409 } },
      );
    } finally {
      delete process.env[hostSecretKey];
    }

    // 4. Real QA evidence + Independent Tech Lead review + Approval Inbox bound to actionDigest
    const baseSha = 'f'.repeat(40);
    const srcDigest = sha256Hex('p04-02-diff');
    await submitTaskRevision(engDb, ownerActor, {
      projectId,
      taskId,
      leaseEpoch,
      baseCommitSha: baseSha,
      sourceDigest: srcDigest,
      authorPrincipalIds: [ownerId],
    });
    const qaPath = join(tempRoot, 'qa-p04-02.txt');
    const qaDigest = writeArtifactAtomically(qaPath, Buffer.from('pty-and-ui-checks-pass', 'utf8'));
    await recordQaEvidence(engDb, ownerActor, {
      projectId,
      taskId,
      revision: 1,
      kind: 'integration_test',
      artifactPath: qaPath,
      expectedDigest: qaDigest,
      passed: true,
    });
    const review = await submitIndependentReview(engDb, reviewerActor, {
      projectId,
      taskId,
      revision: 1,
      sourceDigest: srcDigest,
      evidenceDigest: qaDigest,
      outcome: 'approved',
      findings: { verdict: 'APPROVED' },
    });
    const actionDigest = computeDeliveryActionDigest({
      projectId,
      taskId,
      revision: 1,
      sourceDigest: srcDigest,
      reviewId: review.id,
      evidenceDigest: qaDigest,
    });
    const pendingApproval = await requestHumanApproval(engDb, ownerActor, {
      projectId,
      taskId,
      revision: 1,
      actionDigest,
    });

    const report = await client.getTaskReport(projectId, taskId);
    expect(report.evidence).toHaveLength(1);
    expect(report.reviews).toHaveLength(1);
    expect(report.approvals).toHaveLength(1);
    expect(report.approvals[0]?.state).toBe('pending');

    // Tampered expectedActionDigest rejected (409 APPROVAL_DIGEST_MISMATCH)
    await expect(
      client.decideApproval(projectId, pendingApproval.id, {
        expectedActionDigest: '0'.repeat(64),
        decision: 'approved',
      }),
    ).rejects.toMatchObject({ problem: { code: 'APPROVAL_DIGEST_MISMATCH', status: 409 } });

    // Matching actionDigest approves cleanly
    const decided = await client.decideApproval(projectId, pendingApproval.id, {
      expectedActionDigest: actionDigest,
      decision: 'approved',
    });
    expect(decided.state).toBe('approved');
  });
});
