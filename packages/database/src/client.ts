import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import { collabTables } from './schema/collab.js';
import { engTables, principals, projectMembers } from './schema/eng.js';

export interface DbActorContext {
  readonly principalId: string;
  readonly issuer: string;
}

export interface CollabActorContext {
  readonly profileId: string;
  readonly issuer: string;
}

export type EngDatabase = NodePgDatabase<typeof engTables>;
export type EngTransaction = Parameters<Parameters<EngDatabase['transaction']>[0]>[0];
export type CollabDatabase = NodePgDatabase<typeof collabTables>;
export type CollabTransaction = Parameters<Parameters<CollabDatabase['transaction']>[0]>[0];

export function createPgPool(config: PoolConfig): Pool {
  return new Pool(config);
}

export function createEngDb(pool: Pool): EngDatabase {
  return drizzle(pool, { schema: engTables });
}

export function createCollabDb(pool: Pool): CollabDatabase {
  return drizzle(pool, { schema: collabTables });
}

/** Project approval authority for the current transaction actor, independent of Office membership. */
export function canDecideProjectApproval(projectId: string) {
  return sql<boolean>`exists (
    select 1 from ${principals}
    where ${principals.id} = eng.current_principal_id() and ${principals.actorKind} = 'human'
  ) and (
    eng.is_project_workspace_owner(${projectId}::uuid) or exists (
      select 1 from ${projectMembers} where ${projectMembers.projectId} = ${projectId}::uuid
        and ${projectMembers.principalId} = eng.current_principal_id()
        and ${projectMembers.revokedAt} is null and ${projectMembers.permission} in ('owner', 'approver')
    )
  )`;
}

/**
 * Transaction-scoped RLS actor context for local `eng` authority (PgBouncer/Supavisor pooling safe):
 * - NEVER uses session-level SET.
 * - Opens an explicit transaction and binds server-verified `app.principal_id` and `app.issuer`
 *   with `set_config(..., true)` (`SET LOCAL`), which resets automatically on COMMIT/ROLLBACK.
 */
export async function withActorTransaction<T>(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  fn: (tx: EngTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.principal_id', ${actor.principalId}, true), set_config('app.issuer', ${actor.issuer}, true)`,
    );
    return fn(tx);
  });
}

/**
 * Transaction-scoped RLS actor context for cloud `collab` authority.
 * Strictly separate from local `eng` principal context (`app.profile_id` vs `app.principal_id`).
 */
export async function withCollabActorTransaction<T>(
  db: CollabDatabase,
  actor: CollabActorContext,
  fn: (tx: CollabTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.profile_id', ${actor.profileId}, true), set_config('app.issuer', ${actor.issuer}, true)`,
    );
    return fn(tx);
  });
}
