/**
 * Privileged server-only database boundary (P01-01 + P01-02).
 * Strictly forbidden from apps/web and packages/contracts imports (enforced by eslint.config.mjs).
 */
export const DATABASE_SCHEMAS = ['collab', 'eng'] as const;

export { and, asc, eq, isNull, sql } from 'drizzle-orm';
export {
  createEngDb,
  createPgPool,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  withActorTransaction,
} from './client.js';
export {
  agents,
  auditEvents,
  checkpoints,
  commandJournal,
  devices,
  engSchema,
  engTables,
  idempotencyKeys,
  principals,
  projectMembers,
  projects,
  runnerLeases,
  runs,
  tasks,
  workspaceMembers,
  workspaces,
} from './schema/eng.js';
