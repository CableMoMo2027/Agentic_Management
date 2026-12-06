import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  generateDeviceKeyPair,
  getDurableCheckpoint,
  persistRunCheckpoint,
  registerDevice,
  revokeDevice,
  signDeviceGrant,
  startLocalRunnerServer,
  transferLease,
} from '../../apps/runner/dist/index.js';
import { createEngDb, createPgPool } from '../../packages/database/dist/index.js';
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

    await adminPool.query('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
    await adminPool.query(
      readFileSync(resolve(ROOT, 'database/local/001_engineering.draft.sql'), 'utf8'),
    );
    await adminPool.query(
      readFileSync(
        resolve(ROOT, 'packages/database/src/migrations/001_p01_01_rls_and_roles.sql'),
        'utf8',
      ),
    );
    await adminPool.query(
      readFileSync(
        resolve(ROOT, 'packages/database/src/migrations/002_p01_02_device_lease_rls.sql'),
        'utf8',
      ),
    );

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

      const cmdRes = await sendRawHttp({
        port: runner1.port,
        method: 'POST',
        path: `/v1/runners/${deviceA.id}/commands`,
        headers: {
          host: `127.0.0.1:${runner1.port}`,
          'content-type': 'application/json',
          'idempotency-key': `cmd-start-${randomUUID()}`,
          authorization: `Bearer ${validBearerToken}`,
          'x-device-grant': grantA,
        },
        body: JSON.stringify({
          projectId,
          taskId,
          action: 'start',
          expectedRevision: 0,
          leaseEpoch: 1,
        }),
      });
      expect(cmdRes.status).toBe(202);
      const commandId = String(cmdRes.json.id);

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
