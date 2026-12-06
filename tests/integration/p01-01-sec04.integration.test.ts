import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../../apps/api/dist/index.js';
import { ApiProblemError, createWorkspaceApiClient } from '../../apps/web/dist/index.js';
import {
  createEngDb,
  createPgPool,
  withActorTransaction,
  workspaces,
} from '../../packages/database/dist/index.js';
import { createLogger, REDACTED } from '../../packages/observability/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const JWT_ISSUER = 'https://local.agentic.test/auth/v1';
const JWT_AUDIENCE = 'authenticated';
const JWT_SECRET = new TextEncoder().encode('p01-01-test-only-hmac-secret-32-bytes-minimum');

function mintJwt(opts: {
  sub: string;
  issuer?: string;
  audience?: string;
  expOffsetSeconds?: number;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      role: 'authenticated',
      sub: opts.sub,
      iss: opts.issuer ?? JWT_ISSUER,
      aud: opts.audience ?? JWT_AUDIENCE,
      iat: now,
      exp: now + (opts.expOffsetSeconds ?? 300),
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('P01-01 & SEC-04: Authenticated workspace vertical slice on real PostgreSQL 16', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let app: Awaited<ReturnType<typeof createApiApp>>;
  let baseUrl: string;
  const logLines: string[] = [];

  const aliceId = randomUUID();
  const bobId = randomUUID();
  const charlieOfficeOnlyId = randomUUID();

  let aliceToken: string;
  let bobToken: string;
  let charlieToken: string;

  beforeAll(async () => {
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p01_01_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p01_01',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      host,
      port,
      user: 'postgres',
      password: 'p01_01_ephemeral_admin_pw',
      database: 'agentic_p01_01',
    });

    // Apply prerequisite roles + cloud/local draft schemas + P01-01 RLS & runtime role migration
    await adminPool.query('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
    await adminPool.query(
      readFileSync(resolve(ROOT, 'database/cloud/001_collaboration.draft.sql'), 'utf8'),
    );
    await adminPool.query(
      readFileSync(resolve(ROOT, 'database/local/001_engineering.draft.sql'), 'utf8'),
    );
    await adminPool.query(
      readFileSync(
        resolve(ROOT, 'packages/database/src/migrations/001_p01_01_rls_and_roles.sql'),
        'utf8',
      ),
    );

    // Seed Charlie as an admitted Human Virtual Office member in `collab` (NO engineering workspace grant)
    const officeId = randomUUID();
    const roleId = randomUUID();
    await adminPool.query(
      `INSERT INTO collab.profiles (id, issuer, subject, display_name) VALUES ($1, $2, $3, 'Charlie OfficeOnly');`,
      [charlieOfficeOnlyId, JWT_ISSUER, charlieOfficeOnlyId],
    );
    await adminPool.query(
      `INSERT INTO collab.offices (id, owner_id, host_id, host_kind, host_epoch) VALUES ($1, $2, $3, 'local', 1);`,
      [officeId, charlieOfficeOnlyId, randomUUID()],
    );
    await adminPool.query(
      `INSERT INTO collab.office_roles (id, office_id, role_key, display_name, is_builtin, permissions) VALUES ($1, $2, 'member', 'Member', true, '{"can_chat":true}'::jsonb);`,
      [roleId, officeId],
    );
    await adminPool.query(
      `INSERT INTO collab.office_memberships (id, office_id, profile_id, role_key, status, admitted_at) VALUES ($1, $2, $3, 'member', 'admitted', now());`,
      [randomUUID(), officeId, charlieOfficeOnlyId],
    );

    // Grant ephemeral runtime login password outside the committed migration file (no hardcoded credentials in SQL)
    const ephemeralRuntimePassword = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `ALTER ROLE agentic_runtime LOGIN PASSWORD '${ephemeralRuntimePassword}';`,
    );

    // Single-connection pool (`max: 1`) as NON-SUPERUSER `agentic_runtime` to prove zero pool context leak (SEC-04)
    runtimePool = createPgPool({
      host,
      port,
      user: 'agentic_runtime',
      password: ephemeralRuntimePassword,
      database: 'agentic_p01_01',
      max: 1,
    });

    const sink = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const logger = createLogger({ service: 'p01-01-api-test', destination: sink });

    app = await createApiApp({
      db: createEngDb(runtimePool),
      auth: {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        hmacSecret: JWT_SECRET,
      },
      logger,
    });

    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral HTTP port');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    aliceToken = mintJwt({ sub: aliceId });
    bobToken = mintJwt({ sub: bobId });
    charlieToken = mintJwt({ sub: charlieOfficeOnlyId });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (runtimePool) await runtimePool.end();
    if (adminPool) await adminPool.end();
    if (container) await container.stop();
  });

  it('denies missing, expired, wrong-issuer, and wrong-audience tokens without logging raw tokens', async () => {
    const expiredToken = mintJwt({
      sub: aliceId,
      expOffsetSeconds: -60,
    });
    const wrongIssuerToken = mintJwt({
      sub: aliceId,
      issuer: 'https://evil.attacker.invalid/auth',
    });
    const wrongAudienceToken = mintJwt({
      sub: aliceId,
      audience: 'wrong-aud',
    });

    for (const token of [null, expiredToken, wrongIssuerToken, wrongAudienceToken]) {
      const client = createWorkspaceApiClient({
        baseUrl,
        getAccessToken: () => token,
      });
      await expect(client.listWorkspaces()).rejects.toThrow(ApiProblemError);
      try {
        await client.listWorkspaces();
      } catch (err) {
        expect(err).toBeInstanceOf(ApiProblemError);
        const problem = (err as ApiProblemError).problem;
        expect(problem.status).toBe(401);
        expect(problem.category).toBe('security');
      }
    }

    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain(expiredToken);
    expect(joinedLogs).not.toContain(wrongIssuerToken);
    expect(joinedLogs).not.toContain(wrongAudienceToken);
    expect(joinedLogs).toContain(REDACTED);
  });

  it('isolates Alice, Bob, and office-only Charlie across API, direct SQL, and pooled requests (SEC-04)', async () => {
    const aliceClient = createWorkspaceApiClient({
      baseUrl,
      getAccessToken: () => aliceToken,
    });
    const bobClient = createWorkspaceApiClient({
      baseUrl,
      getAccessToken: () => bobToken,
    });
    const charlieClient = createWorkspaceApiClient({
      baseUrl,
      getAccessToken: () => charlieToken,
    });

    // Alice creates her personal workspace and a project
    const wsKey = `ws-create-${randomUUID()}`;
    const aliceWs = await aliceClient.createWorkspace(
      { name: 'Alice Private AI Co', kind: 'personal' },
      wsKey,
    );
    expect(aliceWs.ownerId).toBe(aliceId);
    expect(aliceWs.kind).toBe('personal');

    // Idempotency replay with same key & payload returns identical workspace without duplicate
    const replayedWs = await aliceClient.createWorkspace(
      { name: 'Alice Private AI Co', kind: 'personal' },
      wsKey,
    );
    expect(replayedWs.id).toBe(aliceWs.id);

    // Idempotency reuse with different payload returns 409 Conflict
    await expect(
      aliceClient.createWorkspace({ name: 'Different Name', kind: 'personal' }, wsKey),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'IDEMPOTENCY_KEY_MISMATCH' },
    });

    const aliceProj = await aliceClient.createProject(
      { workspaceId: aliceWs.id, name: 'Secret SaaS App' },
      `proj-create-${randomUUID()}`,
    );
    expect(aliceProj.workspaceId).toBe(aliceWs.id);
    expect(aliceProj.hasRepository).toBe(false);

    // Alice sees her workspace and project
    const aliceWorkspaces = await aliceClient.listWorkspaces();
    expect(aliceWorkspaces.map((w) => w.id)).toEqual([aliceWs.id]);
    const aliceProjects = await aliceClient.listProjects(aliceWs.id);
    expect(aliceProjects.map((p) => p.id)).toEqual([aliceProj.id]);

    // Bob sees 0 workspaces and is denied reading or creating inside Alice's workspace
    expect(await bobClient.listWorkspaces()).toEqual([]);
    await expect(bobClient.listProjects(aliceWs.id)).rejects.toMatchObject({
      problem: { status: 403, code: 'WORKSPACE_ACCESS_DENIED' },
    });
    await expect(
      bobClient.createProject(
        { workspaceId: aliceWs.id, name: 'Unauthorized Injection' },
        `bob-bad-${randomUUID()}`,
      ),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'WORKSPACE_ACCESS_DENIED' },
    });

    // Office-only Charlie (admitted in collab.office_memberships) sees 0 engineering workspaces and is denied
    expect(await charlieClient.listWorkspaces()).toEqual([]);
    await expect(charlieClient.listProjects(aliceWs.id)).rejects.toMatchObject({
      problem: { status: 403, code: 'WORKSPACE_ACCESS_DENIED' },
    });

    // Direct SQL client as non-superuser `agentic_runtime` with NO `SET LOCAL` context fails closed (0 rows)
    const directWs = await runtimePool.query('SELECT id FROM eng.workspaces');
    const directProj = await runtimePool.query('SELECT id FROM eng.projects');
    expect(directWs.rows).toHaveLength(0);
    expect(directProj.rows).toHaveLength(0);

    // Pooled sequential requests (`max: 1` pool): Alice -> Bob -> unset direct SQL -> zero context leak
    const engDb = createEngDb(runtimePool);
    const aliceRows = await withActorTransaction(
      engDb,
      { principalId: aliceId, issuer: JWT_ISSUER },
      (tx) => tx.select().from(workspaces),
    );
    expect(aliceRows).toHaveLength(1);

    const bobRows = await withActorTransaction(
      engDb,
      { principalId: bobId, issuer: JWT_ISSUER },
      (tx) => tx.select().from(workspaces),
    );
    expect(bobRows).toHaveLength(0);

    const afterPoolReuseDirect = await runtimePool.query('SELECT id FROM eng.workspaces');
    expect(afterPoolReuseDirect.rows).toHaveLength(0);

    // Non-owner workspace member (Dave, role='member') cannot create projects or self-escalate into project_members
    const daveMemberId = randomUUID();
    const daveToken = mintJwt({ sub: daveMemberId });
    await adminPool.query(
      `INSERT INTO eng.principals (id, issuer, subject, actor_kind) VALUES ($1, $2, $3, 'human');`,
      [daveMemberId, JWT_ISSUER, daveMemberId],
    );
    await adminPool.query(
      `INSERT INTO eng.workspace_members (id, workspace_id, principal_id, role) VALUES ($1, $2, $3, 'member');`,
      [randomUUID(), aliceWs.id, daveMemberId],
    );

    const daveClient = createWorkspaceApiClient({
      baseUrl,
      getAccessToken: () => daveToken,
    });
    // Dave can see the workspace he is a member of, but CANNOT create projects in it
    expect((await daveClient.listWorkspaces()).map((w) => w.id)).toEqual([aliceWs.id]);
    await expect(
      daveClient.createProject(
        { workspaceId: aliceWs.id, name: 'Member Escalation Project' },
        `dave-escalate-${randomUUID()}`,
      ),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'WORKSPACE_ACCESS_DENIED' },
    });

    // Direct SQL privilege escalation attempt by Dave (inserting himself as 'owner' into eng.project_members) MUST be rejected by RLS
    let daveEscalationErr: unknown;
    try {
      await withActorTransaction(
        engDb,
        { principalId: daveMemberId, issuer: JWT_ISSUER },
        async (tx) => {
          await tx.execute(
            `INSERT INTO eng.project_members (id, project_id, principal_id, permission) VALUES ('${randomUUID()}', '${aliceProj.id}', '${daveMemberId}', 'owner')`,
          );
        },
      );
    } catch (err) {
      daveEscalationErr = err;
    }
    expect(daveEscalationErr).toBeDefined();
    const pgCause = (daveEscalationErr as { cause?: { code?: string; message?: string } }).cause;
    expect(pgCause?.code).toBe('42501');
    expect(pgCause?.message).toMatch(/row-level security policy/i);

    // Append-only audit log enforcement: runtime role cannot UPDATE or DELETE eng.audit_events
    const auditCheck = await adminPool.query(
      'SELECT action, safe_details FROM eng.audit_events WHERE project_id = $1',
      [aliceProj.id],
    );
    expect(auditCheck.rows).toHaveLength(1);
    expect(auditCheck.rows[0]?.action).toBe('project.created');

    await expect(
      runtimePool.query('DELETE FROM eng.audit_events WHERE project_id = $1', [aliceProj.id]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runtimePool.query("UPDATE eng.audit_events SET action = 'tampered' WHERE project_id = $1", [
        aliceProj.id,
      ]),
    ).rejects.toThrow(/permission denied/i);
  });
});
