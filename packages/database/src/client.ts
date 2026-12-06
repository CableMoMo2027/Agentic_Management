import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import { engTables } from './schema/eng.js';

export interface DbActorContext {
  readonly principalId: string;
  readonly issuer: string;
}

export type EngDatabase = NodePgDatabase<typeof engTables>;
export type EngTransaction = Parameters<Parameters<EngDatabase['transaction']>[0]>[0];

export function createPgPool(config: PoolConfig): Pool {
  return new Pool(config);
}

export function createEngDb(pool: Pool): EngDatabase {
  return drizzle(pool, { schema: engTables });
}

/**
 * Transaction-scoped RLS actor context (PgBouncer/Supavisor pooling safe):
 * - NEVER uses session-level SET.
 * - Opens an explicit transaction and binds server-verified `app.principal_id` and `app.issuer`
 *   with `set_config(..., true)` (`SET LOCAL`), which resets automatically on COMMIT/ROLLBACK.
 */
export async function withActorTransaction<T>(
  db: EngDatabase,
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
