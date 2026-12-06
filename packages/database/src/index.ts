/**
 * Privileged server-only database boundary scaffold (P00-01).
 * Drizzle schemas and custom SQL migrations (RLS/triggers/xid8) are implemented in P01-01/P01-04.
 * Strictly forbidden from apps/web imports.
 */
export interface DbActorContext {
  readonly principalId: string;
  readonly issuer: string;
}

export const DATABASE_SCHEMAS = ['collab', 'eng'] as const;
