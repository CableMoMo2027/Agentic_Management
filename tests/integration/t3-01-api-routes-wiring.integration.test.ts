import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApiApp,
  type LiveKitRoomServerPort,
  SpatialMediaController,
  VirtualOfficeAuthority,
} from '../../apps/api/dist/index.js';
import { parseApiServerConfig, startApiServer } from '../../apps/api/dist/main.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { createLogger, REDACTED } from '../../packages/observability/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const JWT_ISSUER = 'https://local.agentic.test/auth/v1';
const JWT_AUDIENCE = 'authenticated';
const JWT_SECRET_RAW = 't3-01-api-wiring-test-hmac-secret-at-least-32-bytes';
const JWT_SECRET = new TextEncoder().encode(JWT_SECRET_RAW);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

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
      exp: now + (opts.expOffsetSeconds ?? 600),
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

async function httpJson(
  baseUrl: string,
  path: string,
  opts?: {
    method?: string;
    token?: string | null;
    idempotencyKey?: string;
    body?: unknown;
  },
): Promise<{ status: number; contentType: string | null; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (opts?.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  if (opts?.idempotencyKey) {
    headers['idempotency-key'] = opts.idempotencyKey;
  }
  if (opts?.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts?.method ?? 'GET',
    headers,
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe('T3-01: API Route Wiring & Executable Server Entrypoint (Real PostgreSQL 16)', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let runtimeDbUrl: string;
  let app: Awaited<ReturnType<typeof createApiApp>>;
  let baseUrl: string;
  let spatialMedia: SpatialMediaController;
  const liveKitCalls: Array<{ op: string; roomName: string; identity: string }> = [];
  const logLines: string[] = [];

  const aliceId = randomUUID();
  const bobId = randomUUID();
  const charlieId = randomUUID();
  const techLeadId = randomUUID();

  const aliceToken = mintJwt({ sub: aliceId });
  const bobToken = mintJwt({ sub: bobId });
  const charlieToken = mintJwt({ sub: charlieId });
  const techLeadToken = mintJwt({ sub: techLeadId });

  let workspaceId = '';
  let projectId = '';
  let taskId = '';

  beforeAll(async () => {
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 't3_01_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_t3_01',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      host,
      port,
      user: 'postgres',
      password: 't3_01_ephemeral_admin_pw',
      database: 'agentic_t3_01',
    });

    await applyLocalMigrations(adminPool);

    const ephemeralRuntimePassword = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `ALTER ROLE agentic_runtime LOGIN PASSWORD '${ephemeralRuntimePassword}';`,
    );

    runtimeDbUrl = `postgresql://agentic_runtime:${encodeURIComponent(ephemeralRuntimePassword)}@${host}:${port}/agentic_t3_01`;
    runtimePool = createPgPool({
      host,
      port,
      user: 'agentic_runtime',
      password: ephemeralRuntimePassword,
      database: 'agentic_t3_01',
      max: 4,
    });

    const sink = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const logger = createLogger({ service: 't3-01-api-test', destination: sink });

    const authority = new VirtualOfficeAuthority();
    const serverPort: LiveKitRoomServerPort = {
      async updateSubscriptions(roomName, identity) {
        liveKitCalls.push({ op: 'updateSubscriptions', roomName, identity });
      },
      async removeParticipant(roomName, identity) {
        liveKitCalls.push({ op: 'removeParticipant', roomName, identity });
      },
    };
    spatialMedia = new SpatialMediaController({
      authority,
      config: {
        mode: 'self_hosted',
        localOnly: true,
        selfHostedUrl: 'http://127.0.0.1:7880',
        apiKey: 't3_dev_lk_key',
        apiSecret: 't3_dev_lk_secret_minimum_length_32_bytes',
      },
      serverPort,
    });

    app = await createApiApp({
      db: createEngDb(runtimePool),
      auth: {
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        hmacSecret: JWT_SECRET,
      },
      logger,
      officeAuthority: authority,
      spatialMedia,
    });

    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral HTTP port');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Seed workspace + project for Alice via existing WorkspacesController routes
    const wsRes = await httpJson(baseUrl, '/v1/workspaces', {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `ws-${randomUUID()}`,
      body: { name: 'Alice Tier3 Studio', kind: 'shared' },
    });
    expect(wsRes.status).toBe(201);
    workspaceId = String(wsRes.json.id);

    const projRes = await httpJson(baseUrl, '/v1/projects', {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `proj-${randomUUID()}`,
      body: { workspaceId, name: 'Tier3 Wiring Project' },
    });
    expect(projRes.status).toBe(201);
    projectId = String(projRes.json.id);

    // Seed Tech Lead as an independent project member (distinct from Alice)
    await adminPool.query(
      `INSERT INTO eng.principals (id, issuer, subject, actor_kind) VALUES ($1, $2, $3, 'human') ON CONFLICT DO NOTHING;`,
      [techLeadId, JWT_ISSUER, techLeadId],
    );
    await adminPool.query(
      `INSERT INTO eng.project_members (id, project_id, principal_id, permission) VALUES ($1, $2, $3, 'tech_lead');`,
      [randomUUID(), projectId, techLeadId],
    );
  });

  afterAll(async () => {
    spatialMedia?.dispose();
    if (app) await app.close();
    if (runtimePool) await runtimePool.end();
    if (adminPool) await adminPool.end();
    if (container) await container.stop();
  });

  it('denies unauthenticated requests (401 RFC 9457) across all mounted controller groups without leaking tokens', async () => {
    const fakeToken = mintJwt({ sub: aliceId, issuer: 'https://evil.invalid/auth' });
    const dummyId = randomUUID();
    const probes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: `/v1/projects/${projectId}` },
      { method: 'GET', path: `/v1/projects/${projectId}/tasks` },
      { method: 'GET', path: `/v1/tasks/${dummyId}/approvals` },
      { method: 'GET', path: '/v1/offices/templates' },
      { method: 'POST', path: `/v1/offices/${dummyId}/media/token`, body: {} },
      {
        method: 'POST',
        path: `/v1/offices/${dummyId}/consultations/invite`,
        body: { zoneId: 'z', agentId: 'a', mode: 'text' },
      },
      { method: 'GET', path: `/v1/sync/outbox/${projectId}` },
    ];

    for (const probe of probes) {
      const noAuth = await httpJson(baseUrl, probe.path, {
        method: probe.method,
        ...(probe.body ? { body: probe.body } : {}),
      });
      expect(noAuth.status).toBe(401);
      expect(noAuth.contentType).toContain('application/problem+json');
      expect(noAuth.json.category).toBe('security');

      const badAuth = await httpJson(baseUrl, probe.path, {
        method: probe.method,
        token: fakeToken,
        ...(probe.body ? { body: probe.body } : {}),
      });
      expect(badAuth.status).toBe(401);
    }

    const logs = logLines.join('\n');
    expect(logs).not.toContain(fakeToken);
    expect(logs).toContain(REDACTED);
  });

  it('wires Projects, Tasks, Reviews (self-review trigger 403), Evidence (no host path leak), Delivery, Snapshot & Events', async () => {
    // Project read: Alice allowed, Bob denied, bad UUID -> 400
    const badProj = await httpJson(baseUrl, '/v1/projects/not-a-uuid', { token: aliceToken });
    expect(badProj.status).toBe(400);
    expect(badProj.json.code).toBe('INVALID_PROJECT_ID');

    const aliceProj = await httpJson(baseUrl, `/v1/projects/${projectId}`, { token: aliceToken });
    expect(aliceProj.status).toBe(200);
    expect(aliceProj.json.hasRepository).toBe(false);

    const bobProj = await httpJson(baseUrl, `/v1/projects/${projectId}`, { token: bobToken });
    expect(bobProj.status).toBe(403);
    expect(bobProj.json.code).toBe('PROJECT_ACCESS_DENIED');

    // Task create: validation 400, missing Idempotency-Key 400, Bob 403, Alice 201 + idempotent replay + 409 mismatch
    const noKeyTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: aliceToken,
      body: { requirement: 'Build API routes', controlMode: 'copilot' },
    });
    expect(noKeyTask.status).toBe(400);
    expect(noKeyTask.json.code).toBe('IDEMPOTENCY_KEY_INVALID');

    const invalidTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `task-bad-${randomUUID()}`,
      body: { requirement: '', unexpectedField: true },
    });
    expect(invalidTask.status).toBe(400);
    expect(invalidTask.json.code).toBe('TASK_VALIDATION_FAILED');

    const bobTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: bobToken,
      idempotencyKey: `task-bob-${randomUUID()}`,
      body: { requirement: 'Unauthorized task' },
    });
    expect(bobTask.status).toBe(403);

    const taskKey = `task-create-${randomUUID()}`;
    const createdTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: taskKey,
      body: { requirement: 'Wire NestJS controllers', controlMode: 'copilot' },
    });
    expect(createdTask.status).toBe(201);
    taskId = String(createdTask.json.id);

    const replayedTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: taskKey,
      body: { requirement: 'Wire NestJS controllers', controlMode: 'copilot' },
    });
    expect(replayedTask.status).toBe(201);
    expect(replayedTask.json.id).toBe(taskId);

    const conflictTask = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: taskKey,
      body: { requirement: 'Different requirement', controlMode: 'manual' },
    });
    expect(conflictTask.status).toBe(409);
    expect(conflictTask.json.code).toBe('IDEMPOTENCY_KEY_MISMATCH');

    const listedTasks = await httpJson(baseUrl, `/v1/projects/${projectId}/tasks`, {
      token: aliceToken,
    });
    expect(listedTasks.status).toBe(200);
    expect((listedTasks.json.items as Array<{ id: string }>).map((t) => t.id)).toEqual([taskId]);

    const taskDetail = await httpJson(baseUrl, `/v1/tasks/${taskId}`, { token: aliceToken });
    expect(taskDetail.status).toBe(200);
    expect(taskDetail.json.requirement).toBe('Wire NestJS controllers');
    expect((await httpJson(baseUrl, `/v1/tasks/${taskId}`, { token: bobToken })).status).toBe(403);

    // Capture snapshot cursor BEFORE any review/approval events exist (1 task, 0 replayable events)
    const preEventSnapRes = await httpJson(baseUrl, `/v1/projects/${projectId}/snapshot`, {
      token: aliceToken,
    });
    expect(preEventSnapRes.status).toBe(200);
    expect(preEventSnapRes.json.projectId).toBe(projectId);
    expect((preEventSnapRes.json.tasks as Array<{ id: string }>).map((t) => t.id)).toEqual([
      taskId,
    ]);
    const preEventSnapshotCursor = String(preEventSnapRes.json.cursor);

    // Seed task revision authored by Alice + evidence with host path
    const revId = randomUUID();
    const sourceDigest = sha256('rev-1-source');
    const evidenceDigest = sha256('rev-1-evidence');
    await adminPool.query(
      `INSERT INTO eng.task_revisions (id, project_id, task_id, revision, base_commit_sha, source_digest)
       VALUES ($1, $2, $3, 1, '0123456789abcdef0123456789abcdef01234567', $4);`,
      [revId, projectId, taskId, sourceDigest],
    );
    await adminPool.query(
      `INSERT INTO eng.revision_authors (id, project_id, revision_id, principal_id) VALUES ($1, $2, $3, $4);`,
      [randomUUID(), projectId, revId, aliceId],
    );
    await adminPool.query(
      `INSERT INTO eng.evidence (id, project_id, task_id, revision, kind, artifact_ref, digest, passed)
       VALUES ($1, $2, $3, 1, 'vitest', '/private/host/worktree/secret.log', $4, true);`,
      [randomUUID(), projectId, taskId, evidenceDigest],
    );

    // Reviews: bad digest 400, Alice self-review 403 via DB trigger, Tech Lead 201
    const badReview = await httpJson(baseUrl, `/v1/tasks/${taskId}/reviews`, {
      method: 'POST',
      token: techLeadToken,
      idempotencyKey: `rev-bad-${randomUUID()}`,
      body: {
        revision: 1,
        sourceDigest: 'not-sha256',
        evidenceDigest,
        outcome: 'approved',
        summary: 'Bad digest',
      },
    });
    expect(badReview.status).toBe(400);

    const selfReview = await httpJson(baseUrl, `/v1/tasks/${taskId}/reviews`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `rev-self-${randomUUID()}`,
      body: {
        revision: 1,
        sourceDigest,
        evidenceDigest,
        outcome: 'approved',
        summary: 'Attempted self-review',
      },
    });
    expect(selfReview.status).toBe(403);
    expect(selfReview.json.code).toBe('SELF_REVIEW_FORBIDDEN');

    const tlReview = await httpJson(baseUrl, `/v1/tasks/${taskId}/reviews`, {
      method: 'POST',
      token: techLeadToken,
      idempotencyKey: `rev-tl-${randomUUID()}`,
      body: {
        revision: 1,
        sourceDigest,
        evidenceDigest,
        outcome: 'approved',
        summary: 'Independent Tech Lead verification passed',
      },
    });
    expect(tlReview.status).toBe(201);
    const reviewId = String(tlReview.json.id);

    const reviewList = await httpJson(baseUrl, `/v1/tasks/${taskId}/reviews`, {
      token: aliceToken,
    });
    expect(reviewList.status).toBe(200);
    expect((reviewList.json.items as Array<{ id: string }>).map((r) => r.id)).toEqual([reviewId]);

    // Evidence: host path omitted
    const evidenceRes = await httpJson(baseUrl, `/v1/tasks/${taskId}/evidence`, {
      token: aliceToken,
    });
    expect(evidenceRes.status).toBe(200);
    expect(JSON.stringify(evidenceRes.json)).not.toContain('/private/host/worktree');
    expect((evidenceRes.json.items as Array<{ digest: string }>)[0]?.digest).toBe(evidenceDigest);

    // Delivery: 404 before delivery, 200 after approved delivery inserted
    expect(
      (await httpJson(baseUrl, `/v1/tasks/${taskId}/delivery`, { token: aliceToken })).status,
    ).toBe(404);
    const manifestDigest = sha256('delivery-manifest-1');
    await adminPool.query(
      `INSERT INTO eng.deliveries (id, project_id, task_id, revision, review_id, review_outcome, manifest_digest)
       VALUES ($1, $2, $3, 1, $4, 'approved', $5);`,
      [randomUUID(), projectId, taskId, reviewId, manifestDigest],
    );
    const deliveryRes = await httpJson(baseUrl, `/v1/tasks/${taskId}/delivery`, {
      token: aliceToken,
    });
    expect(deliveryRes.status).toBe(200);
    expect(deliveryRes.json).toEqual({
      taskId,
      revision: 1,
      manifestDigest,
      reviewId,
    });

    // Missing cursor -> 400; invalid cursor -> 400; snapshot cursor -> event replay continuity
    expect(
      (await httpJson(baseUrl, `/v1/projects/${projectId}/events`, { token: aliceToken })).status,
    ).toBe(400);
    expect(
      (
        await httpJson(baseUrl, `/v1/projects/${projectId}/events?cursor=invalid-cursor`, {
          token: aliceToken,
        })
      ).status,
    ).toBe(400);

    // Replay from the snapshot cursor captured BEFORE the review (1 task, 0 events): must NOT drop review.recorded!
    const replayRes = await httpJson(
      baseUrl,
      `/v1/projects/${projectId}/events?cursor=${encodeURIComponent(preEventSnapshotCursor)}`,
      { token: aliceToken },
    );
    expect(replayRes.status).toBe(200);
    const replayItems = replayRes.json.items as Array<{ type: string; sequence: number }>;
    expect(replayItems.some((e) => e.type === 'review.recorded' && e.sequence === 1)).toBe(true);

    // Snapshot taken AFTER review returns a cursor positioned past review.recorded (0 subsequent events)
    const postEventSnapRes = await httpJson(baseUrl, `/v1/projects/${projectId}/snapshot`, {
      token: aliceToken,
    });
    expect(postEventSnapRes.status).toBe(200);
    const postReplayRes = await httpJson(
      baseUrl,
      `/v1/projects/${projectId}/events?cursor=${encodeURIComponent(String(postEventSnapRes.json.cursor))}`,
      { token: aliceToken },
    );
    expect(postReplayRes.status).toBe(200);
    expect(postReplayRes.json.items).toEqual([]);
  });

  it('wires Approvals list and decision routes with digest/revision guards and idempotency', async () => {
    const approvalId = randomUUID();
    const actionDigest = sha256('deploy-release-v1');
    await adminPool.query('update eng.tasks set revision = 1 where id = $1', [taskId]);
    await adminPool.query(
      `INSERT INTO eng.approvals (id, project_id, task_id, action_digest, revision, state, expires_at)
       VALUES ($1, $2, $3, $4, 1, 'pending', now() + interval '1 hour');`,
      [approvalId, projectId, taskId, actionDigest],
    );

    const listRes = await httpJson(baseUrl, `/v1/tasks/${taskId}/approvals`, { token: aliceToken });
    expect(listRes.status).toBe(200);
    expect((listRes.json.items as Array<{ id: string }>).map((a) => a.id)).toEqual([approvalId]);
    expect(
      (await httpJson(baseUrl, `/v1/tasks/${taskId}/approvals`, { token: bobToken })).status,
    ).toBe(403);

    const readGrant = randomUUID();
    await adminPool.query(
      "insert into eng.principals (id, issuer, subject, actor_kind) select $1, issuer, $2, 'human' from eng.principals where id = $3 on conflict (id) do nothing",
      [bobId, bobId, aliceId],
    );
    await adminPool.query(
      "insert into eng.project_members (id, project_id, principal_id, permission) values ($1,$2,$3,'read')",
      [readGrant, projectId, bobId],
    );
    expect(
      (await httpJson(baseUrl, `/v1/tasks/${taskId}/approvals`, { token: bobToken })).status,
    ).toBe(200);
    const readOnlyDecision = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        token: bobToken,
        idempotencyKey: `apr-read-${randomUUID()}`,
        body: { actionDigest, revision: 1, decision: 'approved' },
      },
    );
    expect(readOnlyDecision.status).toBe(403);
    expect(readOnlyDecision.json.code).toBe('APPROVAL_PERMISSION_DENIED');
    await adminPool.query('update eng.project_members set revoked_at = now() where id = $1', [
      readGrant,
    ]);

    // Invalid body -> 400
    const badRes = await httpJson(baseUrl, `/v1/tasks/${taskId}/approvals/${approvalId}/decision`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `apr-bad-${randomUUID()}`,
      body: { actionDigest: 'bad', revision: 1, decision: 'approved' },
    });
    expect(badRes.status).toBe(400);

    // Wrong digest -> 409
    const wrongDigestRes = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        token: aliceToken,
        idempotencyKey: `apr-wrong-${randomUUID()}`,
        body: { actionDigest: sha256('tampered-action'), revision: 1, decision: 'approved' },
      },
    );
    expect(wrongDigestRes.status).toBe(409);
    expect(wrongDigestRes.json.code).toBe('APPROVAL_ACTION_DIGEST_MISMATCH');

    // Authorized resolution -> 200 + idempotent replay + already-resolved 409
    const decisionKey = `apr-ok-${randomUUID()}`;
    const okRes = await httpJson(baseUrl, `/v1/tasks/${taskId}/approvals/${approvalId}/decision`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: decisionKey,
      body: { actionDigest, revision: 1, decision: 'approved' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.json.state).toBe('approved');

    const replayRes = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        token: aliceToken,
        idempotencyKey: decisionKey,
        body: { actionDigest, revision: 1, decision: 'approved' },
      },
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.json.state).toBe('approved');

    const repeatRes = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        token: aliceToken,
        idempotencyKey: `apr-repeat-${randomUUID()}`,
        body: { actionDigest, revision: 1, decision: 'rejected' },
      },
    );
    expect(repeatRes.status).toBe(409);
    expect(repeatRes.json.code).toBe('APPROVAL_ALREADY_RESOLVED');

    // Expired approval evaluated against PostgreSQL server now() -> 409 APPROVAL_EXPIRED
    const expiredApprovalId = randomUUID();
    const expiredDigest = sha256('expired-release-action');
    await adminPool.query(
      `INSERT INTO eng.approvals (id, project_id, task_id, action_digest, revision, state, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 1, 'pending', now() - interval '2 minutes', now() - interval '1 minute');`,
      [expiredApprovalId, projectId, taskId, expiredDigest],
    );
    const expiredRes = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${expiredApprovalId}/decision`,
      {
        method: 'POST',
        token: aliceToken,
        idempotencyKey: `apr-exp-${randomUUID()}`,
        body: { actionDigest: expiredDigest, revision: 1, decision: 'approved' },
      },
    );
    expect(expiredRes.status).toBe(409);
    expect(expiredRes.json.code).toBe('APPROVAL_EXPIRED');

    const staleApprovalId = randomUUID();
    await adminPool.query(
      `INSERT INTO eng.approvals (id, project_id, task_id, action_digest, revision, state, expires_at)
       VALUES ($1, $2, $3, $4, 0, 'pending', now() + interval '1 hour');`,
      [staleApprovalId, projectId, taskId, actionDigest],
    );
    const staleRes = await httpJson(
      baseUrl,
      `/v1/tasks/${taskId}/approvals/${staleApprovalId}/decision`,
      {
        method: 'POST',
        token: aliceToken,
        idempotencyKey: `apr-stale-${randomUUID()}`,
        body: { actionDigest, revision: 0, decision: 'approved' },
      },
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.json.code).toBe('APPROVAL_REVISION_MISMATCH');
  });

  it('wires Virtual Office, Collaboration Chat/Presence/Notifications, Spatial Media LiveKit, and Human-AI Consultation', async () => {
    // Templates
    const templatesRes = await httpJson(baseUrl, '/v1/offices/templates', { token: aliceToken });
    expect(templatesRes.status).toBe(200);
    expect((templatesRes.json.items as unknown[]).length).toBeGreaterThanOrEqual(2);

    // Create office (invalid template 400 -> valid 201)
    const badOffice = await httpJson(baseUrl, '/v1/offices', {
      method: 'POST',
      token: aliceToken,
      body: { templateId: 'nonexistent', displayName: 'Alice' },
    });
    expect(badOffice.status).toBe(400);

    const createdOffice = await httpJson(baseUrl, '/v1/offices', {
      method: 'POST',
      token: aliceToken,
      body: { templateId: 'studio-open-v1', displayName: 'Alice Host' },
    });
    expect(createdOffice.status).toBe(201);
    const officeId = String(createdOffice.json.officeId);

    // Non-host invite denied -> host invite succeeds -> Bob joins
    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/invites`, {
          method: 'POST',
          token: bobToken,
          body: {},
        })
      ).status,
    ).toBe(403);

    const inviteRes = await httpJson(baseUrl, `/v1/offices/${officeId}/invites`, {
      method: 'POST',
      token: aliceToken,
      body: { allowedRole: 'member', maxUses: 2 },
    });
    expect(inviteRes.status).toBe(201);
    const inviteCode = String(inviteRes.json.code);

    const joinRes = await httpJson(baseUrl, `/v1/offices/${officeId}/join`, {
      method: 'POST',
      token: bobToken,
      idempotencyKey: `join-${randomUUID()}`,
      body: { invitationProof: inviteCode, displayName: 'Bob Member' },
    });
    expect(joinRes.status).toBe(202);
    expect(joinRes.json.status).toBe('admitted');

    // Snapshot: Bob allowed, uninvited Charlie denied
    expect(
      (await httpJson(baseUrl, `/v1/offices/${officeId}/snapshot`, { token: bobToken })).status,
    ).toBe(200);
    expect(
      (await httpJson(baseUrl, `/v1/offices/${officeId}/snapshot`, { token: charlieToken })).status,
    ).toBe(403);

    // Presence (Bob sets DND) + Move validation
    const dndRes = await httpJson(baseUrl, `/v1/offices/${officeId}/presence`, {
      method: 'POST',
      token: bobToken,
      body: { presence: 'dnd' },
    });
    expect(dndRes.status).toBe(200);
    expect(dndRes.json.presence).toBe('dnd');

    const moveOk = await httpJson(baseUrl, `/v1/offices/${officeId}/move`, {
      method: 'POST',
      token: aliceToken,
      body: { tileX: 3, tileY: 2 },
    });
    expect(moveOk.status).toBe(200);
    expect(moveOk.json.accepted).toBe(true);

    // Chat: mutually exclusive roomId/recipientId & roomId/peerId 400, Room & DM happy paths
    const badTargetMsg = await httpJson(baseUrl, `/v1/offices/${officeId}/messages`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `msg-bad-${randomUUID()}`,
      body: { roomId: 'zone-open-eng', recipientId: bobId, body: 'Both targets invalid' },
    });
    expect(badTargetMsg.status).toBe(400);

    const roomMsg = await httpJson(baseUrl, `/v1/offices/${officeId}/messages`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `msg-room-${randomUUID()}`,
      body: { roomId: 'zone-open-eng', body: 'Hello studio team' },
    });
    expect(roomMsg.status).toBe(201);

    const dmMsg = await httpJson(baseUrl, `/v1/offices/${officeId}/messages`, {
      method: 'POST',
      token: aliceToken,
      idempotencyKey: `msg-dm-${randomUUID()}`,
      body: { recipientId: bobId, body: 'Private check-in' },
    });
    expect(dmMsg.status).toBe(201);

    const badFilter = await httpJson(
      baseUrl,
      `/v1/offices/${officeId}/messages?roomId=zone-open-eng&peerId=${bobId}`,
      { token: bobToken },
    );
    expect(badFilter.status).toBe(400);

    const bobDmHistory = await httpJson(
      baseUrl,
      `/v1/offices/${officeId}/messages?peerId=${aliceId}`,
      { token: bobToken },
    );
    expect(bobDmHistory.status).toBe(200);
    expect((bobDmHistory.json.items as Array<{ body: string }>).map((m) => m.body)).toEqual([
      'Private check-in',
    ]);

    // Notifications: DND suppresses realtime while NEVER auto-approving
    const notifRes = await httpJson(baseUrl, `/v1/offices/${officeId}/notifications`, {
      method: 'POST',
      token: aliceToken,
      body: {
        recipientUserId: bobId,
        kind: 'approval_required',
        title: 'Approval Needed',
        body: 'Review release manifest',
      },
    });
    expect(notifRes.status).toBe(201);
    expect(notifRes.json.suppressedByDnd).toBe(true);
    expect(notifRes.json.autoApproved).toBe(false);
    const notifId = String(notifRes.json.id);

    const bobNotifs = await httpJson(baseUrl, '/v1/notifications', { token: bobToken });
    expect(bobNotifs.status).toBe(200);
    expect((bobNotifs.json.items as Array<{ id: string }>).some((n) => n.id === notifId)).toBe(
      true,
    );

    const readNotif = await httpJson(baseUrl, `/v1/notifications/${notifId}/read`, {
      method: 'POST',
      token: bobToken,
      idempotencyKey: `notif-read-${randomUUID()}`,
    });
    expect(readNotif.status).toBe(200);
    expect(readNotif.json.read).toBe(true);

    // Spatial Media (LiveKit): uninvited Charlie 403, missing consent 403, valid token 201 + reconcile
    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/media/token`, {
          method: 'POST',
          token: charlieToken,
          body: {},
        })
      ).status,
    ).toBe(403);

    const noConsentRes = await httpJson(baseUrl, `/v1/offices/${officeId}/media/token`, {
      method: 'POST',
      token: aliceToken,
      body: { allowScreenShare: true, screenShareConsentGranted: false },
    });
    expect(noConsentRes.status).toBe(403);
    expect(noConsentRes.json.code).toBe('SCREEN_SHARE_CONSENT_REQUIRED');

    const mediaTokenRes = await httpJson(baseUrl, `/v1/offices/${officeId}/media/token`, {
      method: 'POST',
      token: aliceToken,
      body: { allowScreenShare: true, screenShareConsentGranted: true, ttlSeconds: 300 },
    });
    expect(mediaTokenRes.status).toBe(201);
    expect(mediaTokenRes.json.canPublishScreenShare).toBe(true);
    expect(mediaTokenRes.json.liveOnlyDefault).toBe(true);
    const issuedLkToken = String(mediaTokenRes.json.token);
    const verifiedClaims = await spatialMedia.verifyIssuedToken(issuedLkToken);
    expect(verifiedClaims.sub).toBe(aliceId);
    expect(logLines.join('\n')).not.toContain(issuedLkToken);

    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/media/audio-track`, {
          method: 'POST',
          token: aliceToken,
          body: { trackSid: 'TR_audio_alice' },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/media/screen-share/start`, {
          method: 'POST',
          token: aliceToken,
          body: { trackSid: 'TR_screen_alice', consentGranted: true },
        })
      ).status,
    ).toBe(201);

    const reconcileRes = await httpJson(baseUrl, `/v1/offices/${officeId}/media/reconcile`, {
      method: 'POST',
      token: aliceToken,
      body: { rangeMode: 'normal' },
    });
    expect(reconcileRes.status).toBe(200);
    expect(liveKitCalls.some((c) => c.op === 'updateSubscriptions')).toBe(true);

    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/media/screen-share/stop`, {
          method: 'POST',
          token: aliceToken,
        })
      ).status,
    ).toBe(200);

    // Human-AI Consultation: zero passive listening 403, voice consent 403, invite 201, utterance, private leak 403, barge-in, dismiss
    const passiveRes = await httpJson(baseUrl, `/v1/offices/${officeId}/consultations/utterance`, {
      method: 'POST',
      token: aliceToken,
      body: { zoneId: 'zone-ai-consult', agentId: 'agent-arch-1', message: 'Are you listening?' },
    });
    expect(passiveRes.status).toBe(403);
    expect(passiveRes.json.code).toBe('AI_NOT_INVITED_NO_PASSIVE_LISTENING');

    const voiceNoConsent = await httpJson(baseUrl, `/v1/offices/${officeId}/consultations/invite`, {
      method: 'POST',
      token: aliceToken,
      body: { zoneId: 'zone-ai-consult', agentId: 'agent-arch-1', mode: 'voice' },
    });
    expect(voiceNoConsent.status).toBe(403);
    expect(voiceNoConsent.json.code).toBe('SPEECH_CONSENT_REQUIRED');

    const consultInvite = await httpJson(baseUrl, `/v1/offices/${officeId}/consultations/invite`, {
      method: 'POST',
      token: aliceToken,
      body: { zoneId: 'zone-ai-consult', agentId: 'agent-arch-1', mode: 'text' },
    });
    expect(consultInvite.status).toBe(201);
    expect(consultInvite.json.passiveListening).toBe(false);
    expect(consultInvite.json.grantsProjectTaskAccess).toBe(false);
    const sessionId = String(consultInvite.json.sessionId);

    const leakRes = await httpJson(baseUrl, `/v1/offices/${officeId}/consultations/utterance`, {
      method: 'POST',
      token: aliceToken,
      body: {
        zoneId: 'zone-ai-consult',
        agentId: 'agent-arch-1',
        message: 'Read private repo',
        attachedPrivateWorkspaceId: workspaceId,
      },
    });
    expect(leakRes.status).toBe(403);
    expect(leakRes.json.code).toBe('PRIVATE_CONTEXT_LEAK_DENIED');

    const utteranceRes = await httpJson(
      baseUrl,
      `/v1/offices/${officeId}/consultations/utterance`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          zoneId: 'zone-ai-consult',
          agentId: 'agent-arch-1',
          message: 'Summarize architecture options',
        },
      },
    );
    expect(utteranceRes.status).toBe(200);
    expect(String(utteranceRes.json.replyText)).toContain('agent-arch-1');

    expect(
      (
        await httpJson(baseUrl, `/v1/offices/${officeId}/consultations/${sessionId}/barge-in`, {
          method: 'POST',
          token: aliceToken,
        })
      ).status,
    ).toBe(200);

    const dismissRes = await httpJson(
      baseUrl,
      `/v1/offices/${officeId}/consultations/${sessionId}/dismiss`,
      { method: 'POST', token: aliceToken },
    );
    expect(dismissRes.status).toBe(200);
    expect(dismissRes.json.active).toBe(false);
    expect(dismissRes.json.returnedToWorkspace).toBe(true);
  });

  it('wires Selective Sync outbox/inbox/snapshot/projections/revoke with RLS and allowlist enforcement', async () => {
    // Reject private engineering fields (403)
    const leakOutbox = await httpJson(baseUrl, '/v1/sync/outbox', {
      method: 'POST',
      token: aliceToken,
      body: {
        scopeId: projectId,
        authorityEpoch: 1,
        sequence: 1,
        payload: {
          projectId,
          aggregateId: taskId,
          taskState: 'implementing',
          revision: 1,
          summaryTitle: 'Leak attempt',
          updatedAt: '2026-12-07T16:00:00.000Z',
          sourceCode: 'const secret = 1;',
        },
      },
    });
    expect(leakOutbox.status).toBe(403);
    expect(leakOutbox.json.code).toBe('PRIVATE_DATA_UPLOAD_FORBIDDEN');

    // Unauthorized Bob cannot enqueue for Alice's project (403)
    const bobSync = await httpJson(baseUrl, '/v1/sync/outbox', {
      method: 'POST',
      token: bobToken,
      body: {
        scopeId: projectId,
        authorityEpoch: 1,
        sequence: 1,
        payload: {
          projectId,
          aggregateId: taskId,
          taskState: 'in_review',
          revision: 1,
          summaryTitle: 'Bob unauthorized sync',
          updatedAt: '2026-12-07T16:00:00.000Z',
        },
      },
    });
    expect(bobSync.status).toBe(403);

    // Alice enqueues allowlisted projection -> drains -> applies to inbox -> reads projection -> revokes
    const enqRes = await httpJson(baseUrl, '/v1/sync/outbox', {
      method: 'POST',
      token: aliceToken,
      body: {
        scopeId: projectId,
        authorityEpoch: 1,
        sequence: 1,
        payload: {
          projectId,
          aggregateId: taskId,
          taskState: 'in_review',
          revision: 1,
          summaryTitle: 'API routes wired',
          updatedAt: '2026-12-07T16:00:00.000Z',
        },
      },
    });
    expect(enqRes.status).toBe(201);
    const outboxEvent = enqRes.json;

    const drainRes = await httpJson(baseUrl, `/v1/sync/outbox/${projectId}`, {
      token: aliceToken,
    });
    expect(drainRes.status).toBe(200);
    expect((drainRes.json.items as unknown[]).length).toBe(1);

    const applyRes = await httpJson(baseUrl, '/v1/sync/inbox/events', {
      method: 'POST',
      token: aliceToken,
      body: {
        eventId: outboxEvent.eventId,
        scopeId: outboxEvent.scopeId,
        streamPosition: outboxEvent.streamPosition,
        authorityEpoch: outboxEvent.authorityEpoch,
        sequence: outboxEvent.sequence,
        payload: outboxEvent.payload,
        eventDigest: outboxEvent.eventDigest,
      },
    });
    expect(applyRes.status).toBe(200);
    expect(applyRes.json.status).toBe('applied');

    const dupRes = await httpJson(baseUrl, '/v1/sync/inbox/events', {
      method: 'POST',
      token: aliceToken,
      body: {
        eventId: outboxEvent.eventId,
        scopeId: outboxEvent.scopeId,
        streamPosition: outboxEvent.streamPosition,
        authorityEpoch: outboxEvent.authorityEpoch,
        sequence: outboxEvent.sequence,
        payload: outboxEvent.payload,
        eventDigest: outboxEvent.eventDigest,
      },
    });
    expect(dupRes.status).toBe(200);
    expect(dupRes.json.status).toBe('idempotent_noop');

    const projRead = await httpJson(baseUrl, `/v1/sync/projections/${projectId}/${taskId}`, {
      token: aliceToken,
    });
    expect(projRead.status).toBe(200);
    expect(projRead.json.taskState).toBe('in_review');
    expect(
      (await httpJson(baseUrl, `/v1/sync/projections/${projectId}/${taskId}`, { token: bobToken }))
        .status,
    ).toBe(403);

    const revokeRes = await httpJson(baseUrl, `/v1/sync/scopes/${projectId}/revoke`, {
      method: 'POST',
      token: aliceToken,
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.json.revoked).toBe(true);

    const postRevoke = await httpJson(baseUrl, '/v1/sync/inbox/events', {
      method: 'POST',
      token: aliceToken,
      body: {
        eventId: 'ev-post-revoke',
        scopeId: projectId,
        authorityEpoch: 1,
        sequence: 2,
        payload: outboxEvent.payload,
        eventDigest: sha256('post-revoke'),
      },
    });
    expect(postRevoke.status).toBe(403);
    expect(postRevoke.json.code).toBe('SYNC_GRANT_REVOKED');
  });

  it('exports and boots apps/api/dist/main.js cleanly on loopback 127.0.0.1 with optional Socket.IO Virtual Office', async () => {
    // Fail-closed config checks
    expect(() => parseApiServerConfig({})).toThrow(/DATABASE_URL/i);
    expect(() =>
      parseApiServerConfig({
        DATABASE_URL: runtimeDbUrl,
        JWT_ISSUER,
        JWT_SECRET: 'short',
      }),
    ).toThrow(/JWT_SECRET/i);
    expect(() =>
      parseApiServerConfig({
        DATABASE_URL: runtimeDbUrl,
        JWT_ISSUER,
        JWT_SECRET: JWT_SECRET_RAW,
        API_HOST: '0.0.0.0',
      }),
    ).toThrow(/non-loopback/i);

    const config = parseApiServerConfig({
      DATABASE_URL: runtimeDbUrl,
      JWT_ISSUER,
      JWT_AUDIENCE,
      JWT_SECRET: JWT_SECRET_RAW,
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      ENABLE_VIRTUAL_OFFICE: 'true',
      OFFICE_PORT: '0',
    });

    const running = await startApiServer(config);
    try {
      expect(running.apiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(running.officeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Verify NestJS API responds cleanly (401 unauthenticated, 200 authenticated, 503 media unconfigured)
      const health = await httpJson(running.apiUrl, '/v1/healthz');
      expect(health.status).toBe(200);
      expect(health.json).toMatchObject({ status: 'ok' });

      const unauth = await httpJson(running.apiUrl, '/v1/workspaces');
      expect(unauth.status).toBe(401);

      const authWs = await httpJson(running.apiUrl, '/v1/workspaces', { token: aliceToken });
      expect(authWs.status).toBe(200);
      expect((authWs.json.items as Array<{ id: string }>).map((w) => w.id)).toEqual([workspaceId]);

      const unconfiguredMedia = await httpJson(
        running.apiUrl,
        `/v1/offices/${randomUUID()}/media/token`,
        { method: 'POST', token: aliceToken, body: {} },
      );
      expect(unconfiguredMedia.status).toBe(503);
      expect(unconfiguredMedia.json.code).toBe('SPATIAL_MEDIA_UNCONFIGURED');

      // Verify Socket.IO Virtual Office loopback server is up
      const officeHealth = await fetch(running.officeUrl as string);
      expect(officeHealth.status).toBe(200);
      const officeJson = (await officeHealth.json()) as { status?: string };
      expect(officeJson.status).toBe('ok');
    } finally {
      await running.close();
    }
  });
});
