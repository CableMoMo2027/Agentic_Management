import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';

export interface MigrationStep {
  readonly version: string;
  readonly scope: 'local' | 'cloud';
  readonly absolutePath: string;
}

export interface MigrationResult {
  readonly scope: 'local' | 'cloud';
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

function repoRootFromModule(): string {
  return resolve(import.meta.dirname, '../../..');
}

export function getLocalMigrationChain(root = repoRootFromModule()): readonly MigrationStep[] {
  return [
    {
      version: 'local-000-eng-base',
      scope: 'local',
      absolutePath: resolve(root, 'database/local/001_engineering.draft.sql'),
    },
    {
      version: 'local-001-p01-01-rls-roles',
      scope: 'local',
      absolutePath: resolve(root, 'packages/database/src/migrations/001_p01_01_rls_and_roles.sql'),
    },
    {
      version: 'local-002-p01-02-device-lease-rls',
      scope: 'local',
      absolutePath: resolve(
        root,
        'packages/database/src/migrations/002_p01_02_device_lease_rls.sql',
      ),
    },
    {
      version: 'local-004-p01-04-quality-gates-triggers',
      scope: 'local',
      absolutePath: resolve(
        root,
        'packages/database/src/migrations/004_p01_04_quality_gates_and_triggers.sql',
      ),
    },
    {
      version: 'local-005-p03-01-task-dependencies-rls',
      scope: 'local',
      absolutePath: resolve(
        root,
        'packages/database/src/migrations/005_p03_01_task_dependencies_rls.sql',
      ),
    },
    {
      version: 'local-006-p03-02-memory-rls',
      scope: 'local',
      absolutePath: resolve(root, 'packages/database/src/migrations/006_p03_02_memory_rls.sql'),
    },
    {
      version: 'local-007-pi06-repository-binding',
      scope: 'local',
      absolutePath: resolve(
        root,
        'packages/database/src/migrations/007_pi06_repository_binding.sql',
      ),
    },
  ];
}

export function getCloudMigrationChain(root = repoRootFromModule()): readonly MigrationStep[] {
  return [
    {
      version: 'cloud-000-collab-base',
      scope: 'cloud',
      absolutePath: resolve(root, 'database/cloud/001_collaboration.draft.sql'),
    },
    {
      version: 'cloud-003-p01-03-collab-admission-rls',
      scope: 'cloud',
      absolutePath: resolve(
        root,
        'packages/database/src/migrations/003_p01_03_collab_admission_rls.sql',
      ),
    },
  ];
}

/**
 * Applies an ordered, checksum-verified migration chain to an isolated PostgreSQL instance.
 * - Supports fresh installs and incremental upgrades.
 * - Fails closed if an already-applied migration's SHA-256 checksum has been tampered with.
 */
export async function applyMigrationChain(
  adminPool: Pool,
  scope: 'local' | 'cloud',
  steps: readonly MigrationStep[],
): Promise<MigrationResult> {
  // Wait briefly if PostgreSQL is still transitioning out of initdb startup (SQLSTATE 57P03).
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    try {
      await adminPool.query('select 1');
      break;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : '';
      if (attempt < 15 && (code === '57P03' || /starting up|ECONNRESET/i.test(msg))) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      throw err;
    }
  }

  await adminPool.query(`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated nologin;
      end if;
    end
    $$;
  `);

  await adminPool.query(`
    create table if not exists public.agentic_schema_migrations (
      version text primary key,
      scope text not null check (scope in ('local', 'cloud')),
      checksum_sha256 text not null,
      applied_at timestamptz not null default now()
    );
  `);

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const step of steps) {
    if (step.scope !== scope) {
      throw new Error(`Migration scope mismatch: expected ${scope}, got ${step.scope}`);
    }
    const sqlText = readFileSync(step.absolutePath, 'utf8');
    const checksum = createHash('sha256').update(sqlText, 'utf8').digest('hex');

    const existing = await adminPool.query<{ checksum_sha256: string }>(
      'select checksum_sha256 from public.agentic_schema_migrations where version = $1',
      [step.version],
    );

    if (existing.rows.length > 0) {
      const recorded = existing.rows[0]?.checksum_sha256;
      if (recorded !== checksum) {
        throw new Error(
          `MIGRATION_CHECKSUM_MISMATCH for ${step.version}: expected ${recorded}, got ${checksum}`,
        );
      }
      skipped.push(step.version);
      continue;
    }

    await adminPool.query(sqlText);
    await adminPool.query(
      'insert into public.agentic_schema_migrations (version, scope, checksum_sha256) values ($1, $2, $3)',
      [step.version, step.scope, checksum],
    );
    applied.push(step.version);
  }

  return { scope, applied, skipped };
}

export async function applyLocalMigrations(
  adminPool: Pool,
  root = repoRootFromModule(),
): Promise<MigrationResult> {
  return applyMigrationChain(adminPool, 'local', getLocalMigrationChain(root));
}

export async function applyCloudMigrations(
  adminPool: Pool,
  root = repoRootFromModule(),
): Promise<MigrationResult> {
  return applyMigrationChain(adminPool, 'cloud', getCloudMigrationChain(root));
}
