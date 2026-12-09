import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  generateDeviceKeyPair,
  getDurableCheckpoint,
  persistRunCheckpoint,
  registerDevice,
  requestHumanApproval,
  revokeDevice,
  runHardenedGit,
  signDeviceGrant,
  startLocalRunnerServer,
  transferLease,
} from '../../apps/runner/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { createLogger, REDACTED } from '../../packages/observability/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

function sendRawHttp(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolvePromise({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (opts.body) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('P01-02, SEC-01 & SEC-14: Local device trust, lease fencing, durable state & loopback hardening', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  const logLines: string[] = [];

  const ownerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  const validBearerToken = `sk-test-owner-bearer-${randomUUID()}`;

  beforeAll(async () => {
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p01_02_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p01_02',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      host,
      port,
      user: 'postgres',
      password: 'p01_02_ephemeral_admin_pw',
      database: 'agentic_p01_02',
    });

    await applyLocalMigrations(adminPool, ROOT);

    const ephemeralRuntimePassword = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `ALTER ROLE agentic_runtime LOGIN PASSWORD '${ephemeralRuntimePassword}';`,
    );

    // Seed owner principal, workspace, and project
    await adminPool.query(
      `INSERT INTO eng.principals (id, issuer, subject, actor_kind) VALUES ($1, $2, $3, 'human');`,
      [ownerId, ISSUER, ownerId],
    );
    await adminPool.query(
      `INSERT INTO eng.workspaces (id, owner_id, kind, name) VALUES ($1, $2, 'personal', 'Local Runner WS');`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `INSERT INTO eng.workspace_members (id, workspace_id, principal_id, role) VALUES ($1, $2, $3, 'owner');`,
      [randomUUID(), workspaceId, ownerId],
    );
    await adminPool.query(
      `INSERT INTO eng.projects (id, workspace_id, name, repo_ref) VALUES ($1, $2, 'Local Runner Proj', null);`,
      [projectId, workspaceId],
    );
    await adminPool.query(
      `INSERT INTO eng.project_members (id, project_id, principal_id, permission) VALUES ($1, $2, $3, 'owner');`,
      [randomUUID(), projectId, ownerId],
    );

    runtimePool = createPgPool({
      host,
      port,
      user: 'agentic_runtime',
      password: ephemeralRuntimePassword,
      database: 'agentic_p01_02',
      max: 2,
    });
    engDb = createEngDb(runtimePool);
  });

  afterAll(async () => {
    if (runtimePool) await runtimePool.end();
    if (adminPool) await adminPool.end();
    if (container) await container.stop();
  });

  it('executes an explicitly accepted fixture in a detached worktree and exposes the persisted run', async () => {
    const project = randomUUID();
    const task = randomUUID();
    const cancelTask = randomUUID();
    const dependentTask = randomUUID();
    const orphanTask = randomUUID();
    await adminPool.query(
      'insert into eng.projects (id, workspace_id, name, repo_ref) values ($1,$2,$3,$4)',
      [project, workspaceId, 'Fixture project', null],
    );
    await adminPool.query(
      'insert into eng.tasks (id, project_id, requirement, state) values ($1,$2,$3,$4)',
      [task, project, 'Verify scoped worktree execution', 'draft'],
    );
    await adminPool.query(
      "insert into eng.tasks (id, project_id, requirement, state) values ($1,$4,'Test cancellation','draft'),($2,$4,'Test dependency gate','draft'),($3,$4,'Test orphan reconciliation','draft')",
      [cancelTask, dependentTask, orphanTask, project],
    );
    await adminPool.query(
      'insert into eng.task_dependencies (id, project_id, task_id, depends_on) values ($1,$2,$3,$4)',
      [randomUUID(), project, dependentTask, task],
    );
    await adminPool.query(
      'insert into eng.project_members (id, project_id, principal_id, permission) values ($1,$2,$3,$4)',
      [randomUUID(), project, ownerId, 'owner'],
    );
    const root = mkdtempSync(join(tmpdir(), 'agentic-pi06-'));
    const repo = join(root, 'repo');
    const worktrees = join(root, 'runs');
    const gitConfigFile = join(root, 'empty.gitconfig');
    writeFileSync(gitConfigFile, '');
    mkdirSync(repo);
    expect(runHardenedGit(repo, ['init']).status).toBe(0);
    writeFileSync(join(repo, 'owner.txt'), 'baseline');
    expect(runHardenedGit(repo, ['add', 'owner.txt']).status).toBe(0);
    expect(
      runHardenedGit(repo, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'baseline',
      ]).status,
    ).toBe(0);
    writeFileSync(join(repo, 'owner.txt'), 'unsaved owner changes');

    const keys = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, keys.publicKeyPem);
    const grant = signDeviceGrant(
      {
        deviceId: device.id,
        principalId: ownerId,
        issuer: ISSUER,
        scope: 'runner:local',
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      keys.privateKeyPem,
    );
    const readonlyId = randomUUID();
    const readonlyActor = { principalId: readonlyId, issuer: ISSUER };
    const readonlyBearer = `fixture-readonly-${randomUUID()}`;
    await adminPool.query(
      "insert into eng.principals (id, issuer, subject, actor_kind) values ($1,$2,$3,'human')",
      [readonlyId, ISSUER, readonlyId],
    );
    await adminPool.query(
      "insert into eng.project_members (id, project_id, principal_id, permission) values ($1,$2,$3,'read')",
      [randomUUID(), project, readonlyId],
    );
    const readonlyKeys = generateDeviceKeyPair();
    const readonlyDevice = await registerDevice(engDb, readonlyActor, readonlyKeys.publicKeyPem);
    const readonlyGrant = signDeviceGrant(
      {
        deviceId: readonlyDevice.id,
        principalId: readonlyId,
        issuer: ISSUER,
        scope: 'runner:local',
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      readonlyKeys.privateKeyPem,
    );
    let remainingBearerChecks = Number.POSITIVE_INFINITY;
    const options = {
      db: engDb,
      allowedOrigins: ['http://127.0.0.1:3000'],
      verifyBearer: async (header: string | undefined) => {
        if (header === `Bearer ${readonlyBearer}`) return readonlyActor;
        if (header !== `Bearer ${validBearerToken}` || remainingBearerChecks-- <= 0) {
          throw new Error('Unauthorized');
        }
        return ownerActor;
      },
      executionRepositories: {
        ownerId,
        entries: [
          {
            id: project,
            name: 'Owner sample',
            path: repo,
            localModelScope: { sourceFile: 'math.mjs', testFile: 'math.test.mjs' },
          },
        ],
        worktreesRoot: worktrees,
        gitConfigFile,
        localModelConfig: {
          baseUrl: 'http://127.0.0.1:11371',
          modelId: 'unverified-model',
          nodeImage: `node@sha256:${'a'.repeat(64)}`,
        },
      },
    };
    const pathFor = (taskId: string) => `/v1/projects/${project}/tasks/${taskId}/execution`;
    const path = pathFor(task);
    const headers = {
      authorization: `Bearer ${validBearerToken}`,
      'x-device-grant': grant,
      'content-type': 'application/json',
      'idempotency-key': `start-${randomUUID()}`,
    };
    const runner = await startLocalRunnerServer(options);
    try {
      const repositoryPath = `/v1/projects/${project}/repository`;
      const listed = await sendRawHttp({
        port: runner.port,
        path: repositoryPath,
        method: 'GET',
        headers,
      });
      expect(listed.status).toBe(200);
      expect(listed.json).toEqual({
        binding: null,
        repositories: [{ id: project, name: 'Owner sample' }],
      });
      const denied = await sendRawHttp({
        port: runner.port,
        path: repositoryPath,
        method: 'PUT',
        headers,
        body: JSON.stringify({ repositoryId: randomUUID() }),
      });
      expect(denied.status).toBe(404);
      const bound = await sendRawHttp({
        port: runner.port,
        path: repositoryPath,
        method: 'PUT',
        headers,
        body: JSON.stringify({ repositoryId: project }),
      });
      expect(bound.status).toBe(200);
      expect(bound.json.binding).toEqual({ id: project, name: 'Owner sample' });
      const officePath = `/v1/projects/${project}/office-activity`;
      const readOffice = (path = officePath, deviceGrant = grant) =>
        sendRawHttp({
          port: runner.port,
          path,
          method: 'GET',
          headers: { ...headers, 'x-device-grant': deviceGrant },
        });
      const emptyOffice = (await readOffice()).json;
      expect(emptyOffice).toEqual({
        projectId: project,
        desks: [],
        hasMore: false,
        version: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect((await readOffice(officePath, 'invalid.')).status).toBe(401);
      expect((await readOffice(`/v1/projects/${randomUUID()}/office-activity`)).status).toBe(404);
      const unverifiedModel = await sendRawHttp({
        port: runner.port,
        path,
        method: 'POST',
        headers: { ...headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ action: 'start', expectedRevision: 0, mode: 'local-model' }),
      });
      expect(unverifiedModel.json.code).toBe('LOCAL_MODEL_NOT_CONFIGURED');
      const submit = (
        taskId: string,
        action: 'start' | 'cancel',
        key: string,
        expectedRevision = 0,
        deviceGrant = grant,
      ) =>
        sendRawHttp({
          port: runner.port,
          path: pathFor(taskId),
          method: 'POST',
          headers: { ...headers, 'idempotency-key': key, 'x-device-grant': deviceGrant },
          body: JSON.stringify({ action, expectedRevision }),
        });
      const invalidGrant = await submit(task, 'start', randomUUID(), 0, 'invalid.');
      expect(invalidGrant.status).toBe(401);
      expect(invalidGrant.json.code).toBe('DEVICE_GRANT_MALFORMED');
      const stale = await submit(task, 'start', randomUUID(), 1);
      expect(stale.json.code).toBe('TASK_REVISION_MISMATCH');
      const dependency = await submit(dependentTask, 'start', randomUUID());
      expect(dependency.json.code).toBe('TASK_DEPENDENCIES_PENDING');
      expect(
        (await adminPool.query('select id from eng.runner_leases where project_id = $1', [project]))
          .rows,
      ).toEqual([]);
      const key = `start-${randomUUID()}`;
      const nextOffice = readOffice(`${officePath}?after=${String(emptyOffice.version)}`);
      const [response, duplicate] = await Promise.all([
        submit(task, 'start', key),
        submit(task, 'start', key),
      ]);
      expect(response.status).toBe(202);
      expect(duplicate.status).toBe(202);
      expect(duplicate.json).toMatchObject({ id: response.json.id });
      expect((await nextOffice).json).toMatchObject({
        version: expect.not.stringMatching(String(emptyOffice.version)),
        desks: [{ role: 'backend', taskId: task, runId: response.json.id }],
      });
      expect((await readOffice()).json).toMatchObject({
        projectId: project,
        desks: [{ role: 'backend', taskId: task, runId: response.json.id }],
      });
      const busy = await submit(cancelTask, 'start', randomUUID());
      expect(busy.status).toBe(409);
      expect(busy.json.code).toBe('RUNNER_BUSY');
      const status = (port: number) => sendRawHttp({ port, path, method: 'GET', headers });
      await expect
        .poll(async () => (await status(runner.port)).json, { timeout: 10_000 })
        .toMatchObject({
          run: {
            id: response.json.id,
            state: 'succeeded',
            sandboxCheck: 'passed',
            changedFiles: [expect.stringMatching(/^agentic-fixture-/)],
            sourceDigest: expect.stringMatching(/^sha256:/),
          },
        });
      expect(readFileSync(join(repo, 'owner.txt'), 'utf8')).toBe('unsaved owner changes');
      expect(runHardenedGit(repo, ['status', '--porcelain']).stdout.trim()).toBe('M owner.txt');
      const diff = await sendRawHttp({
        port: runner.port,
        path: `${path}/diff`,
        method: 'GET',
        headers,
      });
      expect(diff.status).toBe(200);
      expect(diff.json.unifiedDiff).toContain('+Local deterministic execution fixture');
      expect((await readOffice()).json).toMatchObject({
        desks: [
          {
            role: 'backend',
            agentId: expect.any(String),
            taskId: task,
            taskState: 'blocked',
            runId: response.json.id,
            runState: 'succeeded',
            pendingApproval: false,
          },
        ],
      });
      const approvalInput = { projectId: project, taskId: task, actionDigest: 'a'.repeat(64) };
      await requestHumanApproval(engDb, ownerActor, { ...approvalInput, revision: 99 });
      expect((await readOffice()).json).toMatchObject({ desks: [{ pendingApproval: false }] });
      const pendingApproval = await requestHumanApproval(engDb, ownerActor, {
        ...approvalInput,
        revision: 0,
      });
      expect((await readOffice()).json).toMatchObject({
        desks: [{ pendingApproval: true, approvalId: pendingApproval.id }],
      });
      const inboxPath = `/v1/runner/projects/${project}/approvals`;
      const inbox = (approvalId?: string) =>
        sendRawHttp({
          port: runner.port,
          path: approvalId ? `${inboxPath}?approvalId=${approvalId}` : inboxPath,
          method: 'GET',
          headers,
        });
      const decide = (
        id: string,
        decision: 'approved' | 'rejected',
        expectedRevision = 0,
        target = task,
        deviceGrant = grant,
      ) =>
        sendRawHttp({
          port: runner.port,
          path: `${inboxPath}/${id}/decide`,
          method: 'POST',
          headers: { ...headers, 'x-device-grant': deviceGrant },
          body: JSON.stringify({
            decision,
            expectedRevision,
            expectedTaskId: target,
            expectedActionDigest: approvalInput.actionDigest,
          }),
        });
      expect((await inbox()).json.items).toEqual([
        expect.objectContaining({
          id: pendingApproval.id,
          taskId: task,
          revision: 0,
          actionable: true,
        }),
      ]);
      const readonlyHeaders = {
        ...headers,
        authorization: `Bearer ${readonlyBearer}`,
        'x-device-grant': readonlyGrant,
      };
      expect(
        await sendRawHttp({
          port: runner.port,
          path: inboxPath,
          method: 'GET',
          headers: readonlyHeaders,
        }),
      ).toMatchObject({
        status: 200,
        json: { items: [{ id: pendingApproval.id, actionable: false }] },
      });
      expect(
        await sendRawHttp({
          port: runner.port,
          path: `${inboxPath}/${pendingApproval.id}/decide`,
          method: 'POST',
          headers: readonlyHeaders,
          body: JSON.stringify({
            expectedTaskId: task,
            expectedRevision: 0,
            expectedActionDigest: approvalInput.actionDigest,
            decision: 'approved',
          }),
        }),
      ).toMatchObject({ status: 403, json: { code: 'APPROVAL_PERMISSION_DENIED' } });
      expect((await decide(pendingApproval.id, 'approved', 0, cancelTask)).json.code).toBe(
        'APPROVAL_REVISION_MISMATCH',
      );
      expect((await decide(pendingApproval.id, 'approved', 1)).json.code).toBe(
        'APPROVAL_REVISION_MISMATCH',
      );
      expect((await decide(pendingApproval.id, 'approved', 0, task, 'invalid.')).status).toBe(401);
      const competing = await Promise.all([
        decide(pendingApproval.id, 'approved'),
        decide(pendingApproval.id, 'rejected'),
      ]);
      expect(competing.map(({ status }) => status).sort()).toEqual([200, 409]);
      const decision = competing.find(({ status }) => status === 200)?.json.state;
      expect((await inbox(pendingApproval.id)).json).toMatchObject({
        items: [{ id: pendingApproval.id, state: decision, actionable: false }],
      });
      expect((await readOffice()).json).toMatchObject({
        desks: [{ pendingApproval: false, approvalId: null }],
      });
      const rejected = await requestHumanApproval(engDb, ownerActor, {
        ...approvalInput,
        revision: 0,
      });
      expect((await decide(rejected.id, 'rejected')).json.state).toBe('rejected');
      const expired = await requestHumanApproval(engDb, ownerActor, {
        ...approvalInput,
        revision: 0,
      });
      await adminPool.query(
        "update eng.approvals set created_at = clock_timestamp() - interval '2 minutes', expires_at = clock_timestamp() - interval '1 minute' where id = $1",
        [expired.id],
      );
      expect((await decide(expired.id, 'approved')).json.code).toBe('APPROVAL_EXPIRED');
      const revoked = await requestHumanApproval(engDb, ownerActor, {
        ...approvalInput,
        revision: 0,
      });
      await adminPool.query("update eng.approvals set state = 'revoked' where id = $1", [
        revoked.id,
      ]);
      expect((await decide(revoked.id, 'approved')).json.code).toBe('APPROVAL_NOT_PENDING');
      const staleApproval = await requestHumanApproval(engDb, ownerActor, {
        ...approvalInput,
        revision: 0,
      });
      await adminPool.query('update eng.tasks set revision = 1 where id = $1', [task]);
      await requestHumanApproval(engDb, ownerActor, { ...approvalInput, revision: 1 });
      expect((await decide(staleApproval.id, 'approved')).json.code).toBe(
        'APPROVAL_REVISION_MISMATCH',
      );
      expect((await readOffice()).json).toMatchObject({ projectId: project, desks: [] });

      const started = await submit(cancelTask, 'start', randomUUID());
      expect(started.status).toBe(202);
      const cancelled = await submit(cancelTask, 'cancel', randomUUID());
      expect(cancelled.status).toBe(202);
      await expect
        .poll(
          async () =>
            (
              await sendRawHttp({
                port: runner.port,
                path: pathFor(cancelTask),
                method: 'GET',
                headers,
              })
            ).json,
          { timeout: 10_000 },
        )
        .toMatchObject({
          taskState: 'cancelled',
          run: { id: started.json.id, state: 'cancelled', changedFiles: [] },
        });
      expect(existsSync(join(worktrees, project, String(started.json.id)))).toBe(false);

      const orphan = await submit(orphanTask, 'start', randomUUID());
      expect(orphan.status).toBe(202);
      await adminPool.query(
        "update eng.runner_leases set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' where project_id = $1",
        [project],
      );
      await runner.close();
      const restarted = await startLocalRunnerServer(options);
      try {
        expect((await status(restarted.port)).json).toMatchObject({
          run: { id: response.json.id, state: 'succeeded' },
        });
        expect(
          (
            await sendRawHttp({
              port: restarted.port,
              path: pathFor(orphanTask),
              method: 'GET',
              headers,
            })
          ).json,
        ).toMatchObject({
          taskState: 'blocked',
          run: { id: orphan.json.id, state: 'uncertain' },
        });
        expect(
          (await adminPool.query('select state from eng.runs where id = $1', [orphan.json.id]))
            .rows,
        ).toEqual([{ state: 'uncertain' }]);
        const restartedOffice = () =>
          sendRawHttp({ port: restarted.port, path: officePath, method: 'GET', headers });
        const desks = [
          { role: 'backend', taskId: cancelTask, agentId: expect.any(String) },
          { role: 'backend', taskId: orphanTask, agentId: expect.any(String) },
        ];
        const sameRoleOffice = await restartedOffice();
        expect(sameRoleOffice.json.desks).toEqual(
          expect.arrayContaining(desks.map((desk) => expect.objectContaining(desk))),
        );
        await adminPool.query(
          "update eng.agents set role = 'specialist' where id = (select agent_id from eng.runs where id = $1)",
          [orphan.json.id],
        );
        expect((await restartedOffice()).json.desks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ role: 'backend', taskId: cancelTask }),
            expect.objectContaining({ role: 'specialist', taskId: orphanTask }),
          ]),
        );
        const latest = (await restartedOffice()).json;
        remainingBearerChecks = 1;
        const expiredWhileWaiting = await sendRawHttp({
          port: restarted.port,
          path: `${officePath}?after=${String(latest.version)}`,
          method: 'GET',
          headers,
        });
        expect(expiredWhileWaiting).toMatchObject({
          status: 401,
          json: { code: 'AUTH_INVALID_TOKEN' },
        });
        remainingBearerChecks = Number.POSITIVE_INFINITY;
        await revokeDevice(engDb, ownerActor, device.id);
        expect(await restartedOffice()).toMatchObject({
          status: 403,
          json: { code: 'DEVICE_REVOKED' },
        });
        expect(existsSync(join(worktrees, project, String(orphan.json.id)))).toBe(false);
      } finally {
        await restarted.close();
      }
    } finally {
      if (runner.server.listening) await runner.close();
    }
  });

  it('enforces SEC-01 device trust, SEC-14 DNS-rebinding/CSRF guard, lease epoch fencing, and durable restart recovery', async () => {
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const logger = createLogger({ service: 'p01-02-runner-test', destination: sink });

    const verifyBearer = async (authHeader: string | undefined) => {
      if (authHeader !== `Bearer ${validBearerToken}`) {
        throw new Error('Unauthorized');
      }
      return ownerActor;
    };

    const runner1 = await startLocalRunnerServer({
      db: engDb,
      allowedOrigins: ['http://127.0.0.1:3000', 'http://localhost:3000'],
      verifyBearer,
      logger,
    });

    try {
      // Pair Device A and Device B
      const keysA = generateDeviceKeyPair();
      const keysB = generateDeviceKeyPair();
      const deviceA = await registerDevice(engDb, ownerActor, keysA.publicKeyPem);
      const deviceB = await registerDevice(engDb, ownerActor, keysB.publicKeyPem);

      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const grantA = signDeviceGrant(
        {
          deviceId: deviceA.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: futureExp,
        },
        keysA.privateKeyPem,
      );
      const grantB = signDeviceGrant(
        {
          deviceId: deviceB.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: futureExp,
        },
        keysB.privateKeyPem,
      );

      // --- SEC-14: Malicious Host (DNS rebinding), Cross-Origin CSRF, Cookie-only auth ---
      const dnsRebindRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: 'rebind.attacker.invalid',
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
      });
      expect(dnsRebindRes.status).toBe(403);
      expect(dnsRebindRes.json.code).toBe('HOST_NOT_ALLOWED');

      const csrfOriginRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          origin: 'https://evil.attacker.invalid',
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
      });
      expect(csrfOriginRes.status).toBe(403);
      expect(csrfOriginRes.json.code).toBe('ORIGIN_NOT_ALLOWED');

      const cookieOnlyRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          cookie: 'session=ambient-secret-cookie',
        },
      });
      expect(cookieOnlyRes.status).toBe(401);

      // --- SEC-01: Unpaired, expired, bad-signature, and revoked device grants denied ---
      const unpairedGrant = signDeviceGrant(
        {
          deviceId: randomUUID(),
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: futureExp,
        },
        keysA.privateKeyPem,
      );
      const unpairedRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': unpairedGrant,
        },
      });
      expect(unpairedRes.status).toBe(403);
      expect(unpairedRes.json.code).toBe('DEVICE_UNPAIRED');

      const expiredGrant = signDeviceGrant(
        {
          deviceId: deviceA.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: Math.floor(Date.now() / 1000) - 60,
        },
        keysA.privateKeyPem,
      );
      const expiredRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': expiredGrant,
        },
      });
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.json.code).toBe('DEVICE_GRANT_EXPIRED');

      // Wrong key signs for deviceA
      const badSigGrant = signDeviceGrant(
        {
          deviceId: deviceA.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'runner:local',
          exp: futureExp,
        },
        keysB.privateKeyPem,
      );
      const badSigRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': badSigGrant,
        },
      });
      expect(badSigRes.status).toBe(401);
      expect(badSigRes.json.code).toBe('DEVICE_SIGNATURE_INVALID');

      // Wrong scope grant ('read-only' instead of 'runner:local') denied
      const wrongScopeGrant = signDeviceGrant(
        {
          deviceId: deviceA.id,
          principalId: ownerId,
          issuer: ISSUER,
          scope: 'read-only',
          exp: futureExp,
        },
        keysA.privateKeyPem,
      );
      const wrongScopeRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': wrongScopeGrant,
        },
      });
      expect(wrongScopeRes.status).toBe(403);
      expect(wrongScopeRes.json.code).toBe('DEVICE_GRANT_SCOPE_MISMATCH');

      // --- One authorized runner per project + monotonic lease epoch fencing ---
      const lease1 = await acquireOrRenewLease(engDb, ownerActor, projectId, deviceA.id, 300);
      expect(lease1.epoch).toBe(1);
      expect(lease1.deviceId).toBe(deviceA.id);

      // Device B cannot hijack active lease held by Device A
      await expect(
        acquireOrRenewLease(engDb, ownerActor, projectId, deviceB.id, 300),
      ).rejects.toMatchObject({
        problem: { status: 409, code: 'LEASE_HELD' },
      });

      // Runtime role CANNOT DELETE lease rows
      await expect(
        runtimePool.query('DELETE FROM eng.runner_leases WHERE project_id = $1', [projectId]),
      ).rejects.toThrow(/permission denied/i);

      // Create task & submit durable command under active lease epoch 1
      const createTaskRes = await sendRawHttp({
        port: runner1.port,
        method: 'POST',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          'content-type': 'application/json',
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
        body: JSON.stringify({ requirement: 'Build auth module', controlMode: 'copilot' }),
      });
      expect(createTaskRes.status).toBe(201);
      const taskId = String(createTaskRes.json.id);

      const commandKey = `cmd-start-${randomUUID()}`;
      const command = {
        projectId,
        taskId,
        action: 'start',
        expectedRevision: 0,
        leaseEpoch: 1,
      };
      const submit = (idempotencyKey: string, input = command) =>
        sendRawHttp({
          port: runner1.port,
          method: 'POST',
          path: `/v1/runners/${deviceA.id}/commands`,
          headers: {
            host: `127.0.0.1:${runner1.port}`,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
            authorization: `Bearer ${validBearerToken}`,
            'x-device-grant': grantA,
          },
          body: JSON.stringify(input),
        });
      const [cmdRes, duplicate] = await Promise.all([submit(commandKey), submit(commandKey)]);
      expect(cmdRes.status).toBe(202);
      const commandId = String(cmdRes.json.id);
      expect(duplicate.status).toBe(202);
      expect(duplicate.json.id).toBe(commandId);

      const staleRevision = await submit(`cmd-revision-${randomUUID()}`, {
        ...command,
        expectedRevision: 1,
      });
      expect(staleRevision.status).toBe(409);
      expect(staleRevision.json.code).toBe('TASK_REVISION_MISMATCH');

      const conflictingReplay = await submit(commandKey, { ...command, expectedRevision: 1 });
      expect(conflictingReplay.status).toBe(409);
      expect(conflictingReplay.json.code).toBe('IDEMPOTENCY_KEY_MISMATCH');

      const otherProjectId = randomUUID();
      const otherTaskId = randomUUID();
      await adminPool.query(
        'insert into eng.projects (id, workspace_id, name) values ($1, $2, $3)',
        [otherProjectId, workspaceId, 'Other authorized project'],
      );
      await adminPool.query(
        'insert into eng.tasks (id, project_id, requirement, state) values ($1, $2, $3, $4)',
        [otherTaskId, otherProjectId, 'Another scoped task', 'draft'],
      );
      const unscopedTask = await submit(`cmd-task-${randomUUID()}`, {
        ...command,
        taskId: otherTaskId,
      });
      expect(unscopedTask.status).toBe(404);
      expect(unscopedTask.json.code).toBe('TASK_NOT_FOUND');
      const accepted = await adminPool.query(
        'select id from eng.command_journal where project_id = $1',
        [projectId],
      );
      expect(accepted.rows).toEqual([{ id: commandId }]);

      // Mismatched :runnerId path parameter vs authenticated device grant denied
      const mismatchedRunnerRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/runners/${deviceB.id}/commands/${commandId}`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
      });
      expect(mismatchedRunnerRes.status).toBe(403);
      expect(mismatchedRunnerRes.json.code).toBe('RUNNER_ID_MISMATCH');

      // Persist durable checkpoint
      const checkpoint = await persistRunCheckpoint(engDb, ownerActor, {
        projectId,
        taskId,
        leaseEpoch: 1,
        revision: 0,
        artifactRef: 'local://checkpoints/cp-1.json',
        checkpointState: { step: 'planned', budgetRemaining: 100 },
      });

      // Explicit lease transfer to Device B increments epoch to 2; Device A stale epoch 1 is fenced!
      const lease2 = await transferLease(engDb, ownerActor, projectId, 1, deviceB.id, 300);
      expect(lease2.epoch).toBe(2);
      expect(lease2.deviceId).toBe(deviceB.id);

      const staleCmdRes = await sendRawHttp({
        port: runner1.port,
        method: 'POST',
        path: `/v1/runners/${deviceA.id}/commands`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          'content-type': 'application/json',
          'idempotency-key': `cmd-stale-${randomUUID()}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
        body: JSON.stringify({
          projectId,
          taskId,
          action: 'pause',
          expectedRevision: 0,
          leaseEpoch: 1,
        }),
      });
      expect(staleCmdRes.status).toBe(409);
      expect(staleCmdRes.json.code).toBe('STALE_LEASE_EPOCH');

      // Revoke Device A -> immediate denial even with unexpired grantA
      await revokeDevice(engDb, ownerActor, deviceA.id);
      const revokedRes = await sendRawHttp({
        port: runner1.port,
        method: 'GET',
        path: `/v1/projects/${projectId}/tasks`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
      });
      expect(revokedRes.status).toBe(403);
      expect(revokedRes.json.code).toBe('DEVICE_REVOKED');

      // --- Durable state survives runner restart (no cloud needed) ---
      await runner1.close();

      const runner2 = await startLocalRunnerServer({
        db: engDb,
        allowedOrigins: ['http://127.0.0.1:3000'],
        verifyBearer,
        logger,
      });
      try {
        const tasksAfterRestart = await sendRawHttp({
          port: runner2.port,
          method: 'GET',
          path: `/v1/projects/${projectId}/tasks`,
          headers: {
            host: `127.0.0.1:${runner2.port}`,
            authorization: `Bearer ${validBearerToken}`,
            'x-device-grant': grantB,
          },
        });
        expect(tasksAfterRestart.status).toBe(200);
        expect((tasksAfterRestart.json.items as Array<{ id: string }>).map((t) => t.id)).toEqual([
          taskId,
        ]);

        const cmdAfterRestart = await sendRawHttp({
          port: runner2.port,
          method: 'GET',
          path: `/v1/runners/${deviceB.id}/commands/${commandId}`,
          headers: {
            host: `127.0.0.1:${runner2.port}`,
            authorization: `Bearer ${validBearerToken}`,
            'x-device-grant': grantB,
          },
        });
        expect(cmdAfterRestart.status).toBe(200);
        expect(cmdAfterRestart.json.state).toBe('accepted');

        const cpAfterRestart = await getDurableCheckpoint(engDb, ownerActor, checkpoint.id);
        expect(cpAfterRestart?.artifactDigest).toBe(checkpoint.artifactDigest);
      } finally {
        await runner2.close();
      }

      // Audit logs redacted: zero raw bearer tokens, cookies, or device grants leaked
      const logs = logLines.join('\n');
      expect(logs).not.toContain(validBearerToken);
      expect(logs).not.toContain('ambient-secret-cookie');
      expect(logs).not.toContain(unpairedGrant);
      expect(logs).not.toContain(expiredGrant);
      expect(logs).toContain(REDACTED);
    } finally {
      await runner1.close().catch(() => undefined);
    }
  });
});
