import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccountLinkService,
  publishAllowedCloudProjection,
  readSharedProjectStatus,
  signAccountLinkChallenge,
} from '../../apps/api/dist/index.js';
import { generateDeviceKeyPair } from '../../apps/runner/dist/index.js';
import { createCollabDb, createPgPool } from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const CLOUD_ISSUER = 'https://cloud.supabase.test/auth/v1';
const LOCAL_ISSUER = 'https://local.agentic.test/auth/v1';

describe('P01-03: Shared cloud admission, metadata allowlist, account linking & outage handling', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let collabPool: ReturnType<typeof createPgPool>;
  let collabDb: ReturnType<typeof createCollabDb>;

  const ownerProfileId = randomUUID();
  const officeOnlyProfileId = randomUUID();
  const outsiderProfileId = randomUUID();
  const sharedProjectId = randomUUID();
  const aggregateId = randomUUID();

  beforeAll(async () => {
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p01_03_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p01_03_cloud',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      host,
      port,
      user: 'postgres',
      password: 'p01_03_ephemeral_admin_pw',
      database: 'agentic_p01_03_cloud',
    });

    await adminPool.query('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
    await adminPool.query(
      readFileSync(resolve(ROOT, 'database/cloud/001_collaboration.draft.sql'), 'utf8'),
    );
    await adminPool.query(
      readFileSync(
        resolve(ROOT, 'packages/database/src/migrations/003_p01_03_collab_admission_rls.sql'),
        'utf8',
      ),
    );

    const ephemeralCollabPassword = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `ALTER ROLE agentic_collab_runtime LOGIN PASSWORD '${ephemeralCollabPassword}';`,
    );

    // Seed cloud profiles
    for (const [id, name] of [
      [ownerProfileId, 'Owner Cloud'],
      [officeOnlyProfileId, 'OfficeOnly Member'],
      [outsiderProfileId, 'Outsider Cloud'],
    ] as const) {
      await adminPool.query(
        `INSERT INTO collab.profiles (id, issuer, subject, display_name) VALUES ($1, $2, $3, $4);`,
        [id, CLOUD_ISSUER, id, name],
      );
    }

    // Seed office + admitted office membership for officeOnlyProfileId (NO project_grants row!)
    const officeId = randomUUID();
    await adminPool.query(
      `INSERT INTO collab.offices (id, owner_id, host_id, host_kind, host_epoch) VALUES ($1, $2, $3, 'local', 1);`,
      [officeId, ownerProfileId, randomUUID()],
    );
    await adminPool.query(
      `INSERT INTO collab.office_roles (id, office_id, role_key, display_name, is_builtin) VALUES ($1, $2, 'member', 'Member', true);`,
      [randomUUID(), officeId],
    );
    await adminPool.query(
      `INSERT INTO collab.office_memberships (id, office_id, profile_id, role_key, status, admitted_at) VALUES ($1, $2, $3, 'member', 'admitted', now());`,
      [randomUUID(), officeId, officeOnlyProfileId],
    );

    // Seed registered runner, shared project, and explicit project_grant ONLY for ownerProfileId
    const runnerRegId = randomUUID();
    await adminPool.query(
      `INSERT INTO collab.runner_registry (id, device_id, public_label) VALUES ($1, $2, 'Owner Laptop');`,
      [runnerRegId, randomUUID()],
    );
    await adminPool.query(
      `INSERT INTO collab.shared_projects (id, display_name, runner_id, authority_epoch, revision) VALUES ($1, 'Shared Web App', $2, 1, 0);`,
      [sharedProjectId, runnerRegId],
    );
    await adminPool.query(
      `INSERT INTO collab.project_grants (id, project_id, profile_id, permission) VALUES ($1, $2, $3, 'owner');`,
      [randomUUID(), sharedProjectId, ownerProfileId],
    );

    collabPool = createPgPool({
      host,
      port,
      user: 'agentic_collab_runtime',
      password: ephemeralCollabPassword,
      database: 'agentic_p01_03_cloud',
      max: 2,
    });
    collabDb = createCollabDb(collabPool);
  });

  afterAll(async () => {
    if (collabPool) await collabPool.end().catch(() => undefined);
    if (adminPool) await adminPool.end();
    if (container) await container.stop();
  });

  it('verifies Ed25519 challenge-response account linking with separate issuers and single-use jti replay protection', () => {
    const linkService = new AccountLinkService();
    const cloudActor = { profileId: ownerProfileId, issuer: CLOUD_ISSUER };
    const localKeys = generateDeviceKeyPair();
    const localPrincipalId = randomUUID();

    const challenge = linkService.issueChallenge(cloudActor, 120);
    const proof = signAccountLinkChallenge(challenge, {
      localPrincipalId,
      localIssuer: LOCAL_ISSUER,
      devicePublicKeyPem: localKeys.publicKeyPem,
      devicePrivateKeyPem: localKeys.privateKeyPem,
    });

    const linked = linkService.verifyLinkProof(cloudActor, proof);
    expect(linked.cloudProfileId).toBe(ownerProfileId);
    expect(linked.localPrincipalId).toBe(localPrincipalId);
    expect(linked.cloudIssuer).not.toBe(linked.localIssuer);

    // Replay of same single-use jti MUST be rejected
    let replayErr: unknown;
    try {
      linkService.verifyLinkProof(cloudActor, proof);
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toMatchObject({ problem: { status: 409, code: 'ACCOUNT_LINK_REPLAY' } });

    // Shared issuer between local & cloud MUST be rejected (no assumption of shared tokens)
    const challenge2 = linkService.issueChallenge(cloudActor, 120);
    const sameIssuerProof = signAccountLinkChallenge(challenge2, {
      localPrincipalId,
      localIssuer: CLOUD_ISSUER,
      devicePublicKeyPem: localKeys.publicKeyPem,
      devicePrivateKeyPem: localKeys.privateKeyPem,
    });
    let sharedIssuerErr: unknown;
    try {
      linkService.verifyLinkProof(cloudActor, sameIssuerProof);
    } catch (err) {
      sharedIssuerErr = err;
    }
    expect(sharedIssuerErr).toMatchObject({
      problem: { status: 400, code: 'SHARED_ISSUER_FORBIDDEN' },
    });
  });

  it('blocks private repo paths/keys/logs, enforces monotonic projections, denies ungranted/office-only users, and degrades gracefully on cloud outage', async () => {
    const ownerActor = { profileId: ownerProfileId, issuer: CLOUD_ISSUER };
    const officeOnlyActor = { profileId: officeOnlyProfileId, issuer: CLOUD_ISSUER };
    const outsiderActor = { profileId: outsiderProfileId, issuer: CLOUD_ISSUER };

    // 1. Disallowed private metadata MUST be rejected before DB write
    const badPayloads = [
      {
        projectId: sharedProjectId,
        aggregateId,
        authorityEpoch: 1,
        sequence: 1,
        summary: {
          taskState: 'implementing',
          activeAgentRole: 'backend',
          label: 'Coding API',
          updatedAt: new Date().toISOString(),
          repoRef: 'C:\\Users\\Cable\\secret-repo',
        },
      },
      {
        projectId: sharedProjectId,
        aggregateId,
        authorityEpoch: 1,
        sequence: 1,
        summary: {
          taskState: 'implementing',
          activeAgentRole: 'backend',
          label: 'Working in C:\\Users\\Cable\\secret-repo',
          updatedAt: new Date().toISOString(),
        },
      },
      {
        projectId: sharedProjectId,
        aggregateId,
        authorityEpoch: 1,
        sequence: 1,
        summary: {
          taskState: 'implementing',
          activeAgentRole: 'backend',
          label: 'Using sk-test-leaked-api-key-123456',
          updatedAt: new Date().toISOString(),
        },
      },
      {
        projectId: sharedProjectId,
        aggregateId,
        authorityEpoch: 1,
        sequence: 1,
        summary: {
          taskState: 'implementing',
          activeAgentRole: 'backend',
          label: 'Line1\nRaw stack trace log dump',
          updatedAt: new Date().toISOString(),
        },
      },
    ];

    for (const payload of badPayloads) {
      await expect(
        publishAllowedCloudProjection(collabDb, ownerActor, payload),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'DISALLOWED_CLOUD_METADATA' },
      });
    }

    // Confirm 0 rows leaked into collab.status_projections
    const countAfterRejected = await adminPool.query(
      'SELECT count(*)::int AS cnt FROM collab.status_projections WHERE project_id = $1',
      [sharedProjectId],
    );
    expect(countAfterRejected.rows[0]?.cnt).toBe(0);

    // 2. Valid allowlisted summary succeeds & monotonic (authority_epoch, sequence) guard prevents stale overwrite
    const pub1 = await publishAllowedCloudProjection(collabDb, ownerActor, {
      projectId: sharedProjectId,
      aggregateId,
      authorityEpoch: 1,
      sequence: 5,
      summary: {
        taskState: 'verifying',
        activeAgentRole: 'qa',
        label: 'Running QA suite',
        updatedAt: '2026-12-07T00:00:00Z',
      },
    });
    expect(pub1.applied).toBe(true);

    // Out-of-order stale (epoch=1, seq=3) must NOT overwrite (1, 5)
    const stalePub = await publishAllowedCloudProjection(collabDb, ownerActor, {
      projectId: sharedProjectId,
      aggregateId,
      authorityEpoch: 1,
      sequence: 3,
      summary: {
        taskState: 'implementing',
        activeAgentRole: 'backend',
        label: 'Stale earlier step',
        updatedAt: '2026-12-06T23:59:00Z',
      },
    });
    expect(stalePub.applied).toBe(false);

    // Granted owner reads exact latest projection (1, 5)
    const ownerRead = await readSharedProjectStatus(collabDb, ownerActor, sharedProjectId);
    expect(ownerRead.availability).toBe('online');
    expect(ownerRead.stale).toBe(false);
    expect(ownerRead.projections).toHaveLength(1);
    expect(ownerRead.projections[0]?.sequence).toBe(5);
    expect(ownerRead.projections[0]?.summary.taskState).toBe('verifying');

    // 3. Admitted office-only member & outsider without project grant MUST be denied (403)
    await expect(
      readSharedProjectStatus(collabDb, officeOnlyActor, sharedProjectId),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'PROJECT_GRANT_REQUIRED' },
    });
    await expect(
      readSharedProjectStatus(collabDb, outsiderActor, sharedProjectId),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'PROJECT_GRANT_REQUIRED' },
    });

    // Direct SQL as agentic_collab_runtime without SET LOCAL returns 0 rows
    const directRows = await collabPool.query('SELECT id FROM collab.status_projections');
    expect(directRows.rows).toHaveLength(0);

    // 4. Cloud outage degrades gracefully to { availability: 'unavailable', stale: true } with last-known safe state
    await collabPool.end();
    const outageRead = await readSharedProjectStatus(
      collabDb,
      ownerActor,
      sharedProjectId,
      ownerRead.projections,
    );
    expect(outageRead.availability).toBe('unavailable');
    expect(outageRead.stale).toBe(true);
    expect(outageRead.projections).toEqual(ownerRead.projections);
  });
});
