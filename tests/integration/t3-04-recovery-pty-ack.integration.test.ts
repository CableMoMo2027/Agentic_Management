import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDurableTask,
  createScopedWorktree,
  generateDeviceKeyPair,
  registerDevice,
  removeScopedWorktree,
  revokeDevice,
  runHardenedGit,
  signDeviceGrant,
  startLocalRunnerServer,
} from '../../apps/runner/dist/index.js';
import { createLocalEditorClient } from '../../apps/web/dist/index.js';
import {
  computeWorktreeDigest,
  PINNED_POSTGRES_IMAGE,
  reconcileRestoredWorktrees,
} from '../../packages/config/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const ISSUER = 'https://local.agentic.test/auth/v1';

const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /sk-[a-zA-Z0-9]{16,}/,
  /ghp_[a-zA-Z0-9]{20,}/,
  /LOCAL_POSTGRES_PASSWORD\s*=\s*\S+/,
  /LOCAL_PG_URL\s*=\s*postgres(?:ql)?:\/\/\S+/i,
  /Authorization:\s*Bearer\s+\S+/i,
  /agentic-local-dev-change-me/i,
];

function sendRawHttpPost(options: {
  readonly port: number;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(options.body)),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.write(options.body);
    req.end();
  });
}

async function waitForCondition<T>(
  probe: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue = await probe();
  while (!predicate(lastValue) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    lastValue = await probe();
  }
  return lastValue;
}

describe('T3-04: REC-11 Worktree Digest Reconciliation, OS Service Templates & PTY Flow-Control pty.ack', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REC-11: reconciles restored worktrees, passes matching tasks, and marks divergent/missing/escaping tasks blocked', async () => {
    const root = makeTempDir('t3-04-rec11-');
    const worktreesRoot = join(root, 'worktrees');
    const escapeDir = join(root, 'outside-escape');
    const matchingDir = join(worktreesRoot, 'wt-matching');
    const divergentDir = join(worktreesRoot, 'wt-divergent');
    const missingDir = join(worktreesRoot, 'wt-missing');

    mkdirSync(join(matchingDir, 'src'), { recursive: true });
    mkdirSync(join(matchingDir, '.git'), { recursive: true });
    mkdirSync(join(divergentDir, 'src'), { recursive: true });
    mkdirSync(escapeDir, { recursive: true });

    writeFileSync(join(matchingDir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(matchingDir, '.git', 'index'), 'git-index-v1', 'utf8');
    writeFileSync(join(divergentDir, 'src', 'app.ts'), 'export const rev = 1;\n', 'utf8');
    writeFileSync(join(escapeDir, 'secret.txt'), 'outside-root', 'utf8');

    const matchingDigest = computeWorktreeDigest(matchingDir, { allowedBaseDir: worktreesRoot });
    const divergentOriginalDigest = computeWorktreeDigest(divergentDir, {
      allowedBaseDir: worktreesRoot,
    });
    expect(matchingDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Mutating `.git` metadata does NOT change working-tree digest
    writeFileSync(join(matchingDir, '.git', 'index'), 'git-index-v2-changed-timestamp', 'utf8');
    expect(computeWorktreeDigest(matchingDir, { allowedBaseDir: worktreesRoot })).toBe(
      matchingDigest,
    );

    // Mutate divergent worktree file after DB snapshot restore
    writeFileSync(join(divergentDir, 'src', 'app.ts'), 'export const rev = 2;\n', 'utf8');

    // Direct containment guard rejects path escaping allowedBaseDir
    expect(() =>
      computeWorktreeDigest(join(worktreesRoot, '..', 'outside-escape'), {
        allowedBaseDir: worktreesRoot,
      }),
    ).toThrow(/PATH_CONTAINMENT_VIOLATION/);

    // Reconcile mixed set of restored tasks (supports raw 64-hex and sha256:-prefixed digests)
    const report = await reconcileRestoredWorktrees(
      [
        {
          taskId: 'task-matching',
          state: 'implementing',
          sourceDigest: matchingDigest,
        },
        {
          taskId: 'task-matching-raw-hex',
          state: 'in_review',
          sourceDigest: matchingDigest.slice(7),
        },
        {
          taskId: 'task-divergent',
          state: 'verifying',
          sourceDigest: divergentOriginalDigest,
        },
        {
          taskId: 'task-missing-dir',
          state: 'implementing',
          sourceDigest: matchingDigest,
        },
        {
          taskId: 'task-path-escape',
          state: 'implementing',
          sourceDigest: matchingDigest,
        },
        {
          taskId: 'task-draft-no-digest',
          state: 'draft',
          sourceDigest: null,
        },
        {
          taskId: 'task-active-no-digest',
          state: 'implementing',
          sourceDigest: null,
        },
      ],
      (task) => {
        switch (task.taskId) {
          case 'task-matching':
          case 'task-matching-raw-hex':
            return matchingDir;
          case 'task-divergent':
            return divergentDir;
          case 'task-missing-dir':
            return missingDir;
          case 'task-path-escape':
            return escapeDir;
          default:
            return null;
        }
      },
      { allowedWorktreeRoot: worktreesRoot },
    );

    expect(report.allMatched).toBe(false);
    expect(report.totalTasks).toBe(7);
    expect(report.matchedCount).toBe(3);
    expect(report.blockedCount).toBe(4);
    expect(report.blockedTaskIds).toEqual([
      'task-divergent',
      'task-missing-dir',
      'task-path-escape',
      'task-active-no-digest',
    ]);

    const byId = new Map(report.results.map((r) => [r.taskId, r]));
    expect(byId.get('task-matching')).toMatchObject({
      status: 'matched',
      resultingState: 'implementing',
      matched: true,
      reason: null,
    });
    expect(byId.get('task-matching-raw-hex')).toMatchObject({
      status: 'matched',
      resultingState: 'in_review',
      matched: true,
      reason: null,
    });
    expect(byId.get('task-divergent')).toMatchObject({
      status: 'divergent',
      previousState: 'verifying',
      resultingState: 'blocked',
      matched: false,
      reason: 'post_restore_divergence',
    });
    expect(byId.get('task-divergent')?.actualDigest).not.toBe(divergentOriginalDigest);
    expect(byId.get('task-missing-dir')).toMatchObject({
      status: 'missing_worktree',
      resultingState: 'blocked',
      matched: false,
      reason: 'post_restore_divergence',
    });
    expect(byId.get('task-path-escape')).toMatchObject({
      status: 'path_violation',
      resultingState: 'blocked',
      matched: false,
      reason: 'post_restore_divergence',
    });
    expect(byId.get('task-draft-no-digest')).toMatchObject({
      status: 'skipped_no_digest',
      resultingState: 'draft',
      matched: true,
      reason: null,
    });
    expect(byId.get('task-active-no-digest')).toMatchObject({
      status: 'missing_expected_digest',
      resultingState: 'blocked',
      matched: false,
      reason: 'post_restore_divergence',
    });

    // Zod rejects malformed restored task digests
    await expect(
      reconcileRestoredWorktrees(
        [{ taskId: 'bad-digest-task', state: 'implementing', sourceDigest: 'not-a-sha256' }],
        () => matchingDir,
      ),
    ).rejects.toThrow();
  });

  it('DEPLOYMENT.md: verifies Linux systemd & Windows Task Scheduler service templates with zero plaintext secrets', () => {
    const systemdPath = join(ROOT, 'infra', 'service', 'agentic-local-runner.service');
    const windowsScriptPath = join(ROOT, 'infra', 'service', 'install-windows-service.ps1');

    const systemdUnit = readFileSync(systemdPath, 'utf8');
    const windowsScript = readFileSync(windowsScriptPath, 'utf8');

    // Linux systemd template assertions
    expect(systemdUnit).toContain('LOCAL_RUNNER_HOST=127.0.0.1');
    expect(systemdUnit).not.toContain('0.0.0.0');
    expect(systemdUnit).toContain('EnvironmentFile=');
    expect(systemdUnit).toContain('MemoryHigh=');
    expect(systemdUnit).toContain('MemoryMax=');
    expect(systemdUnit).toContain('CPUQuota=');
    expect(systemdUnit).toContain('TasksMax=');
    expect(systemdUnit).toContain('NoNewPrivileges=true');
    expect(systemdUnit).toContain('UMask=0077');
    expect(systemdUnit).toContain('--runner-only');

    // Windows 11 x64 Task Scheduler script assertions
    expect(windowsScript).toContain('Register-ScheduledTask');
    expect(windowsScript).toContain('New-ScheduledTaskSettingsSet');
    expect(windowsScript).toContain('DontStopIfGoingOnBatteries');
    expect(windowsScript).toContain('ExecutionTimeLimit');
    expect(windowsScript).toContain('127.0.0.1');
    expect(windowsScript).toContain('LOCAL_RUNNER_HOST');
    expect(windowsScript).toContain('--runner-only');
    expect(windowsScript).toContain('SupportsShouldProcess');
    expect(windowsScript).toContain('$Uninstall');

    // Zero plaintext secrets in either OS service artifact
    for (const pattern of SECRET_LEAK_PATTERNS) {
      expect(systemdUnit).not.toMatch(pattern);
      expect(windowsScript).not.toMatch(pattern);
    }

    // Parse-check the PowerShell script AST on Windows
    if (process.platform === 'win32') {
      const parseCheck = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${windowsScriptPath.replace(/'/g, "''")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }; Write-Output 'PS_AST_OK'`,
        ],
        { encoding: 'utf8' },
      );
      expect(parseCheck.trim()).toBe('PS_AST_OK');
    }
  });

  describe('API_SPECIFICATION.md:22: Real POST /v1/pty/:sessionId/ack over startLocalRunnerServer + createLocalEditorClient', () => {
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
    const bearerToken = `tok-t3-04-${randomUUID()}`;
    const reviewerBearerToken = `tok-t3-04-rev-${randomUUID()}`;
    let deviceGrant = '';
    let reviewerDeviceGrant = '';
    let taskId = '';

    beforeAll(async () => {
      tempRoot = mkdtempSync(join(tmpdir(), 'agentic-t3-04-pty-'));
      repoDir = join(tempRoot, 'pty-ack-repo');
      mkdirSync(repoDir, { recursive: true });
      runHardenedGit(repoDir, ['init', '-b', 'main']);
      runHardenedGit(repoDir, ['config', 'user.email', 't3-04@example.test']);
      runHardenedGit(repoDir, ['config', 'user.name', 'T3-04']);
      writeFileSync(join(repoDir, 'README.md'), '# PTY Ack Test\n', 'utf8');
      writeFileSync(
        join(repoDir, 'emit-burst.js'),
        "process.stdout.write('X'.repeat(72000) + '\\nT3_04_BURST_DONE\\n');\n",
        'utf8',
      );
      runHardenedGit(repoDir, ['add', '.']);
      runHardenedGit(repoDir, ['commit', '-m', 'init']);

      const wt = createScopedWorktree(repoDir, join(tempRoot, 'wt-pty-ack'));
      worktreePath = wt.worktreePath;

      container = await startEphemeralContainer({
        image: PINNED_POSTGRES_IMAGE,
        exposedPorts: [5432],
        env: {
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 't3_04_ephemeral_admin_pw',
          POSTGRES_DB: 'agentic_t3_04',
        },
      });

      const host = container.getHost();
      const port = container.getMappedPort(5432);

      adminPool = createPgPool({
        connectionString: `postgresql://postgres:t3_04_ephemeral_admin_pw@${host}:${port}/agentic_t3_04`,
      });
      await applyLocalMigrations(adminPool);
      await adminPool.query(
        "alter role agentic_runtime login password 't3_04_runtime_pw' nobypassrls",
      );

      runtimePool = createPgPool({
        connectionString: `postgresql://agentic_runtime:t3_04_runtime_pw@${host}:${port}/agentic_t3_04`,
      });
      engDb = createEngDb(runtimePool);

      await adminPool.query(
        `insert into eng.principals (id, issuer, subject, actor_kind) values
          ($1, $3, 'owner:t3-04', 'human'),
          ($2, $3, 'reviewer:t3-04', 'human')`,
        [ownerId, reviewerId, ISSUER],
      );
      await adminPool.query(
        `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'T3-04 WS')`,
        [workspaceId, ownerId],
      );
      await adminPool.query(
        `insert into eng.projects (id, workspace_id, name, repo_ref) values ($1, $2, 'T3-04 Project', 'local://pty-ack')`,
        [projectId, workspaceId],
      );
      await adminPool.query(
        `insert into eng.project_members (id, project_id, principal_id, permission) values
          ($1, $2, $3, 'admin'),
          ($4, $2, $5, 'write')`,
        [randomUUID(), projectId, ownerId, randomUUID(), reviewerId],
      );

      const ownerKp = generateDeviceKeyPair();
      const ownerDevice = await registerDevice(engDb, ownerActor, ownerKp.publicKeyPem);
      deviceGrant = signDeviceGrant(
        {
          deviceId: ownerDevice.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        ownerKp.privateKeyPem,
      );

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

      const task = await createDurableTask(engDb, ownerActor, projectId, {
        requirement: 'T3-04 PTY flow-control ack task',
        controlMode: 'copilot',
      });
      taskId = task.id;

      runnerServer = await startLocalRunnerServer({
        db: engDb,
        allowedOrigins: ['http://127.0.0.1:3000'],
        verifyBearer: async (authHeader) => {
          if (authHeader === `Bearer ${bearerToken}`) return ownerActor;
          if (authHeader === `Bearer ${reviewerBearerToken}`) return reviewerActor;
          throw new Error('Unauthorized');
        },
        resolveTaskWorktree: async (reqTaskId, actor) =>
          reqTaskId === taskId &&
          (actor.principalId === ownerId || actor.principalId === reviewerId)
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

    it('enforces SEC-14/Zod on POST /v1/pty/:sessionId/ack and drives high-water pause to low-water resume', async () => {
      const ownerClient = createLocalEditorClient({
        runnerBaseUrl: runnerServer.baseUrl,
        getAccessToken: () => bearerToken,
        getDeviceGrant: () => deviceGrant,
      });
      const reviewerClient = createLocalEditorClient({
        runnerBaseUrl: runnerServer.baseUrl,
        getAccessToken: () => reviewerBearerToken,
        getDeviceGrant: () => reviewerDeviceGrant,
      });

      const session = await ownerClient.openPty(taskId, {
        interactiveGrant: 'write',
        transportMode: 'local_direct',
      });
      expect(session.state).toBe('open');

      try {
        // 1. Zod validation: bytesConsumed <= 0, float, and extra fields rejected with 400 INVALID_PTY_ACK
        await expect(ownerClient.ackPtyOutput(session.sessionId, 0)).rejects.toMatchObject({
          problem: { code: 'INVALID_PTY_ACK', status: 400 },
        });
        await expect(ownerClient.ackPtyOutput(session.sessionId, -42)).rejects.toMatchObject({
          problem: { code: 'INVALID_PTY_ACK', status: 400 },
        });
        await expect(ownerClient.ackPtyOutput(session.sessionId, 12.5)).rejects.toMatchObject({
          problem: { code: 'INVALID_PTY_ACK', status: 400 },
        });

        const extraFieldRes = await fetch(
          `${runnerServer.baseUrl}/v1/pty/${session.sessionId}/ack`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${bearerToken}`,
              'x-device-grant': deviceGrant,
            },
            body: JSON.stringify({ bytesConsumed: 10, unexpected: true }),
          },
        );
        expect(extraFieldRes.status).toBe(400);
        const extraFieldBody = (await extraFieldRes.json()) as { code: string };
        expect(extraFieldBody.code).toBe('INVALID_PTY_ACK');

        // 2. SEC-14 guards on POST /v1/pty/:sessionId/ack: Host, Origin, Bearer, Ed25519 grant, and owner isolation
        const badHost = await sendRawHttpPost({
          port: runnerServer.port,
          path: `/v1/pty/${session.sessionId}/ack`,
          headers: {
            host: 'evil.rebind.example:4100',
            authorization: `Bearer ${bearerToken}`,
            'x-device-grant': deviceGrant,
          },
          body: JSON.stringify({ bytesConsumed: 16 }),
        });
        expect(badHost.status).toBe(403);
        expect(JSON.parse(badHost.body).code).toBe('HOST_NOT_ALLOWED');

        const badOriginRes = await fetch(
          `${runnerServer.baseUrl}/v1/pty/${session.sessionId}/ack`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: 'https://evil.csrf.example',
              authorization: `Bearer ${bearerToken}`,
              'x-device-grant': deviceGrant,
            },
            body: JSON.stringify({ bytesConsumed: 16 }),
          },
        );
        expect(badOriginRes.status).toBe(403);
        expect(((await badOriginRes.json()) as { code: string }).code).toBe('ORIGIN_NOT_ALLOWED');

        const unauthRes = await fetch(`${runnerServer.baseUrl}/v1/pty/${session.sessionId}/ack`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ bytesConsumed: 16 }),
        });
        expect(unauthRes.status).toBe(401);

        // Cross-principal isolation: reviewer cannot ack owner's PTY session
        await expect(reviewerClient.ackPtyOutput(session.sessionId, 16)).rejects.toMatchObject({
          problem: { code: 'PTY_SESSION_NOT_FOUND', status: 404 },
        });

        // 3. Real PTY output burst (> 64 KiB HIGH_WATER) triggers pause, then pty.ack resumes below 16 KiB LOW_WATER
        await ownerClient.writePtyInput(session.sessionId, `"${process.execPath}" emit-burst.js\r`);

        const pausedSnap = await waitForCondition(
          () => ownerClient.readPtyOutput(session.sessionId),
          (snap) => (snap.unackedBytes ?? 0) >= 64 * 1024 && snap.paused === true,
          12_000,
        );
        expect(pausedSnap.paused).toBe(true);
        expect(pausedSnap.unackedBytes ?? 0).toBeGreaterThanOrEqual(64 * 1024);

        // Partial ack leaves unackedBytes above LOW_WATER (16 KiB) -> stays paused
        const partialAck = await ownerClient.ackPtyOutput(session.sessionId, 1024);
        expect(partialAck.bytesConsumed).toBe(1024);
        expect(partialAck.highWaterBytes).toBe(64 * 1024);
        expect(partialAck.lowWaterBytes).toBe(16 * 1024);
        expect(partialAck.paused).toBe(true);
        expect(partialAck.resumed).toBe(false);

        // Drain unackedBytes down to <= LOW_WATER -> resumes PTY cleanly
        const drainBytes = partialAck.unackedBytes;
        const resumeAck = await ownerClient.ackPtyOutput(session.sessionId, drainBytes);
        expect(resumeAck.bytesConsumed).toBe(drainBytes);
        expect(resumeAck.unackedBytes).toBe(0);
        expect(resumeAck.totalBytesAcked).toBe(1024 + drainBytes);
        expect(resumeAck.paused).toBe(false);
        expect(resumeAck.resumed).toBe(true);

        const finalSnap = await waitForCondition(
          () => ownerClient.readPtyOutput(session.sessionId),
          (snap) => snap.output.includes('T3_04_BURST_DONE'),
          12_000,
        );
        expect(finalSnap.truncated).toBe(true);
        expect(finalSnap.output).toContain('[OUTPUT_TRUNCATED]');
      } finally {
        await ownerClient.cancelPty(session.sessionId);
      }
    }, 30_000);

    it('stops an open PTY when its device grant is revoked', async () => {
      const keys = generateDeviceKeyPair();
      const device = await registerDevice(engDb, ownerActor, keys.publicKeyPem);
      const temporaryGrant = signDeviceGrant(
        {
          deviceId: device.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        keys.privateKeyPem,
      );
      const clientFor = (grant: string) =>
        createLocalEditorClient({
          runnerBaseUrl: runnerServer.baseUrl,
          getAccessToken: () => bearerToken,
          getDeviceGrant: () => grant,
        });
      const temporary = clientFor(temporaryGrant);
      const owner = clientFor(deviceGrant);
      const input = { interactiveGrant: 'write', transportMode: 'local_direct' } as const;
      const session = await temporary.openPty(taskId, input);
      const heartbeat = join(worktreePath, 'temporary-pty-heartbeat');
      writeFileSync(heartbeat, '');
      writeFileSync(
        join(worktreePath, 'temporary-pty-tick.cjs'),
        "setInterval(() => require('node:fs').appendFileSync('temporary-pty-heartbeat', 'x'), 70);\n",
        'utf8',
      );
      try {
        await expect(owner.openPty(taskId, input)).rejects.toMatchObject({
          problem: { code: 'PTY_ALREADY_OPEN', status: 409 },
        });
        await expect(owner.readPtyOutput(session.sessionId)).rejects.toMatchObject({
          problem: { code: 'PTY_SESSION_NOT_FOUND', status: 404 },
        });
        await temporary.writePtyInput(
          session.sessionId,
          `"${process.execPath}" temporary-pty-tick.cjs\r`,
        );
        await waitForCondition(
          () => Promise.resolve(statSync(heartbeat).size),
          (size) => size > 0,
          6000,
        );
        await revokeDevice(engDb, ownerActor, device.id);
        await expect(temporary.readPtyOutput(session.sessionId)).rejects.toMatchObject({
          problem: { code: 'DEVICE_REVOKED', status: 403 },
        });
        await delay(2200);
        const stoppedSize = statSync(heartbeat).size;
        await delay(450);
        expect(statSync(heartbeat).size).toBe(stoppedSize);
        const replacement = await owner.openPty(taskId, input);
        expect(replacement.state).toBe('open');
        await owner.cancelPty(replacement.sessionId);
      } finally {
        await temporary.cancelPty(session.sessionId).catch(() => undefined);
      }
    }, 20_000);
  });
});
