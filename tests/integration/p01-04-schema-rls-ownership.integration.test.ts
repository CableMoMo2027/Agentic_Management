import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyCloudMigrations,
  applyLocalMigrations,
  applyMigrationChain,
  createEngDb,
  createPgPool,
  getLocalMigrationChain,
  sql,
  withActorTransaction,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const LOCAL_ISSUER = 'https://local.agentic.test/auth/v1';

describe('P01-04: Separate-instance migrations, RLS/ownership matrix, prevent_self_review trigger & backup/restore', () => {
  let localContainer: StartedTestContainer;
  let cloudContainer: StartedTestContainer;
  let localAdminPool: ReturnType<typeof createPgPool>;
  let cloudAdminPool: ReturnType<typeof createPgPool>;
  let localRuntimePool: ReturnType<typeof createPgPool>;

  beforeAll(async () => {
    [localContainer, cloudContainer] = await Promise.all([
      startEphemeralContainer({
        image: POSTGRES_IMAGE,
        exposedPorts: [5432],
        env: {
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 'p01_04_local_admin_pw',
          POSTGRES_DB: 'agentic_local',
        },
      }),
      startEphemeralContainer({
        image: POSTGRES_IMAGE,
        exposedPorts: [5432],
        env: {
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 'p01_04_cloud_admin_pw',
          POSTGRES_DB: 'agentic_cloud',
        },
      }),
    ]);

    localAdminPool = createPgPool({
      host: localContainer.getHost(),
      port: localContainer.getMappedPort(5432),
      user: 'postgres',
      password: 'p01_04_local_admin_pw',
      database: 'agentic_local',
    });

    cloudAdminPool = createPgPool({
      host: cloudContainer.getHost(),
      port: cloudContainer.getMappedPort(5432),
      user: 'postgres',
      password: 'p01_04_cloud_admin_pw',
      database: 'agentic_cloud',
    });
  });

  afterAll(async () => {
    if (localRuntimePool) await localRuntimePool.end();
    if (localAdminPool) await localAdminPool.end();
    if (cloudAdminPool) await cloudAdminPool.end();
    await Promise.all([localContainer?.stop(), cloudContainer?.stop()]);
  });

  it('verifies fresh + upgrade migrations on separate instances, 42/42 FORCE RLS, least-privilege roles, prevent_self_review trigger, deliveries FK, and pg_dump/restore', async () => {
    // 1. Fresh + Upgrade migration path on Local instance (apply all-but-last steps, then upgrade to latest, then idempotent re-run)
    const fullLocalChain = getLocalMigrationChain(ROOT);
    const baseSteps = fullLocalChain.slice(0, -1);
    const latestStep = fullLocalChain[fullLocalChain.length - 1];
    const partialRes = await applyMigrationChain(localAdminPool, 'local', baseSteps);
    expect(partialRes.applied).toHaveLength(baseSteps.length);
    expect(partialRes.skipped).toHaveLength(0);

    const upgradeRes = await applyLocalMigrations(localAdminPool, ROOT);
    expect(upgradeRes.applied).toEqual([latestStep?.version]);
    expect(upgradeRes.skipped).toHaveLength(baseSteps.length);

    const idempotentLocalRes = await applyLocalMigrations(localAdminPool, ROOT);
    expect(idempotentLocalRes.applied).toHaveLength(0);
    expect(idempotentLocalRes.skipped).toHaveLength(fullLocalChain.length);

    // Fresh + idempotent migration on separate Cloud instance
    const cloudFreshRes = await applyCloudMigrations(cloudAdminPool, ROOT);
    expect(cloudFreshRes.applied).toHaveLength(2);
    const cloudIdempotentRes = await applyCloudMigrations(cloudAdminPool, ROOT);
    expect(cloudIdempotentRes.applied).toHaveLength(0);
    expect(cloudIdempotentRes.skipped).toHaveLength(2);

    // 2. Verify schema separation & 42/42 FORCE ROW LEVEL SECURITY across both instances
    const localRls = await localAdminPool.query<{
      schema_name: string;
      total: string;
      rls_enabled: string;
      rls_forced: string;
    }>(`
      select n.nspname as schema_name,
             count(*)::text as total,
             count(*) filter (where c.relrowsecurity)::text as rls_enabled,
             count(*) filter (where c.relforcerowsecurity)::text as rls_forced
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r' and n.nspname in ('eng', 'collab')
      group by n.nspname
    `);
    expect(localRls.rows).toEqual([
      { schema_name: 'eng', total: '25', rls_enabled: '25', rls_forced: '25' },
    ]);

    const cloudRls = await cloudAdminPool.query<{
      schema_name: string;
      total: string;
      rls_enabled: string;
      rls_forced: string;
    }>(`
      select n.nspname as schema_name,
             count(*)::text as total,
             count(*) filter (where c.relrowsecurity)::text as rls_enabled,
             count(*) filter (where c.relforcerowsecurity)::text as rls_forced
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r' and n.nspname in ('eng', 'collab')
      group by n.nspname
    `);
    expect(cloudRls.rows).toEqual([
      { schema_name: 'collab', total: '17', rls_enabled: '17', rls_forced: '17' },
    ]);

    // 3. Verify runtime roles are non-superuser, NOBYPASSRLS, and NOLOGIN by default in migrations
    const localRole = await localAdminPool.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(
      "select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = 'agentic_runtime'",
    );
    expect(localRole.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcanlogin: false,
    });

    const cloudRole = await cloudAdminPool.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(
      "select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = 'agentic_collab_runtime'",
    );
    expect(cloudRole.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcanlogin: false,
    });

    // Enable ephemeral login for runtime test on Local instance
    const ephemeralPw = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await localAdminPool.query(`ALTER ROLE agentic_runtime LOGIN PASSWORD '${ephemeralPw}';`);
    localRuntimePool = createPgPool({
      host: localContainer.getHost(),
      port: localContainer.getMappedPort(5432),
      user: 'agentic_runtime',
      password: ephemeralPw,
      database: 'agentic_local',
      max: 2,
    });
    const engDb = createEngDb(localRuntimePool);

    // 4. Positive & negative tests for `eng.prevent_self_review` trigger and `eng.deliveries` approved-review FK
    const authorId = randomUUID();
    const techLeadId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();
    const revisionId = randomUUID();
    const sourceDigest = 'sha256:rev1-immutable-digest';

    await localAdminPool.query(
      `INSERT INTO eng.principals (id, issuer, subject, actor_kind) VALUES
       ($1, $3, $4, 'human'),
       ($2, $3, $5, 'human');`,
      [authorId, techLeadId, LOCAL_ISSUER, authorId, techLeadId],
    );
    await localAdminPool.query(
      `INSERT INTO eng.workspaces (id, owner_id, kind, name) VALUES ($1, $2, 'shared', 'Review Gate WS');`,
      [workspaceId, authorId],
    );
    await localAdminPool.query(
      `INSERT INTO eng.projects (id, workspace_id, name, repo_ref) VALUES ($1, $2, 'Review Gate Proj', null);`,
      [projectId, workspaceId],
    );
    await localAdminPool.query(
      `INSERT INTO eng.project_members (id, project_id, principal_id, permission) VALUES
       ($1, $3, $4, 'owner'),
       ($2, $3, $5, 'tech_lead');`,
      [randomUUID(), randomUUID(), projectId, authorId, techLeadId],
    );
    await localAdminPool.query(
      `INSERT INTO eng.tasks (id, project_id, requirement, state, revision, source_digest) VALUES
       ($1, $2, 'Implement feature X', 'in_review', 1, $3);`,
      [taskId, projectId, sourceDigest],
    );

    // Author records immutable task_revision + revision_authors under non-superuser RLS
    await withActorTransaction(
      engDb,
      { principalId: authorId, issuer: LOCAL_ISSUER },
      async (tx) => {
        await tx.execute(sql`
        insert into eng.task_revisions (id, project_id, task_id, revision, base_commit_sha, source_digest)
        values (${revisionId}::uuid, ${projectId}::uuid, ${taskId}::uuid, 1, '0123456789abcdef0123456789abcdef01234567', ${sourceDigest})
      `);
        await tx.execute(sql`
        insert into eng.revision_authors (id, project_id, revision_id, principal_id)
        values (${randomUUID()}::uuid, ${projectId}::uuid, ${revisionId}::uuid, ${authorId}::uuid)
      `);
      },
    );

    // NEGATIVE: Author attempting self-review MUST be rejected by `trg_prevent_self_review` (SQLSTATE P0001)
    let selfReviewErr: unknown;
    try {
      await withActorTransaction(
        engDb,
        { principalId: authorId, issuer: LOCAL_ISSUER },
        async (tx) => {
          await tx.execute(sql`
            insert into eng.reviews (id, project_id, task_id, reviewer_id, revision, source_digest, evidence_digest, outcome, findings)
            values (${randomUUID()}::uuid, ${projectId}::uuid, ${taskId}::uuid, ${authorId}::uuid, 1, ${sourceDigest}, 'sha256:ev-1', 'approved', '{"note":"Self approved"}'::jsonb)
          `);
        },
      );
    } catch (err) {
      selfReviewErr = err;
    }
    expect(selfReviewErr).toBeDefined();
    const selfCause = (selfReviewErr as { cause?: { code?: string; message?: string } }).cause;
    expect(selfCause?.code).toBe('P0001');
    expect(selfCause?.message).toMatch(/SELF_REVIEW_FORBIDDEN/i);

    // NEGATIVE: Delivery referencing a `changes_requested` (non-approved) review MUST be rejected by DB FK
    const rejectedReviewId = randomUUID();
    await withActorTransaction(
      engDb,
      { principalId: techLeadId, issuer: LOCAL_ISSUER },
      async (tx) => {
        await tx.execute(sql`
          insert into eng.reviews (id, project_id, task_id, reviewer_id, revision, source_digest, evidence_digest, outcome, findings)
          values (${rejectedReviewId}::uuid, ${projectId}::uuid, ${taskId}::uuid, ${techLeadId}::uuid, 1, ${sourceDigest}, 'sha256:ev-1', 'changes_requested', '{"note":"Needs fix"}'::jsonb)
        `);
      },
    );

    let unapprovedDeliveryErr: unknown;
    try {
      await withActorTransaction(
        engDb,
        { principalId: authorId, issuer: LOCAL_ISSUER },
        async (tx) => {
          await tx.execute(sql`
            insert into eng.deliveries (id, project_id, task_id, revision, review_id, review_outcome, manifest_digest)
            values (${randomUUID()}::uuid, ${projectId}::uuid, ${taskId}::uuid, 1, ${rejectedReviewId}::uuid, 'approved', 'sha256:bad-delivery')
          `);
        },
      );
    } catch (err) {
      unapprovedDeliveryErr = err;
    }
    expect(unapprovedDeliveryErr).toBeDefined();
    expect((unapprovedDeliveryErr as { cause?: { code?: string } }).cause?.code).toBe('23503');

    // POSITIVE: Independent Tech Lead records `approved` review -> delivery succeeds
    const approvedReviewId = randomUUID();
    await withActorTransaction(
      engDb,
      { principalId: techLeadId, issuer: LOCAL_ISSUER },
      async (tx) => {
        await tx.execute(sql`
          insert into eng.reviews (id, project_id, task_id, reviewer_id, revision, source_digest, evidence_digest, outcome, findings)
          values (${approvedReviewId}::uuid, ${projectId}::uuid, ${taskId}::uuid, ${techLeadId}::uuid, 1, ${sourceDigest}, 'sha256:ev-1', 'approved', '{"note":"Independent review passed"}'::jsonb)
        `);
      },
    );

    const deliveryId = randomUUID();
    await withActorTransaction(
      engDb,
      { principalId: authorId, issuer: LOCAL_ISSUER },
      async (tx) => {
        await tx.execute(sql`
        insert into eng.deliveries (id, project_id, task_id, revision, review_id, review_outcome, manifest_digest)
        values (${deliveryId}::uuid, ${projectId}::uuid, ${taskId}::uuid, 1, ${approvedReviewId}::uuid, 'approved', 'sha256:verified-delivery')
      `);
      },
    );

    // 5. Real Backup & Restore fixture (pg_dump -> fresh database -> psql restore -> verify data & trigger)
    const dumpRes = await localContainer.exec([
      'sh',
      '-c',
      'pg_dump -U postgres -d agentic_local -f /tmp/p01_04_backup.sql && createdb -U postgres agentic_restore_check && psql -U postgres -d agentic_restore_check -v ON_ERROR_STOP=1 -f /tmp/p01_04_backup.sql',
    ]);
    expect(dumpRes.exitCode).toBe(0);

    const restoredCheck = await localContainer.exec([
      'psql',
      '-U',
      'postgres',
      '-d',
      'agentic_restore_check',
      '-t',
      '-A',
      '-c',
      `SELECT count(*) FROM eng.deliveries WHERE id = '${deliveryId}'::uuid;`,
    ]);
    expect(restoredCheck.exitCode).toBe(0);
    expect(restoredCheck.output.trim()).toBe('1');

    // Verify `trg_prevent_self_review` survived backup/restore
    const restoredTriggerCheck = await localContainer.exec([
      'psql',
      '-U',
      'postgres',
      '-d',
      'agentic_restore_check',
      '-t',
      '-A',
      '-c',
      "SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_prevent_self_review';",
    ]);
    expect(restoredTriggerCheck.exitCode).toBe(0);
    expect(restoredTriggerCheck.output.trim()).toBe('1');
  });
});
