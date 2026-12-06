/**
 * Privileged server-only database boundary (P01-01 + P01-02 + P01-03).
 * Strictly forbidden from apps/web and packages/contracts imports (enforced by eslint.config.mjs).
 */
export const DATABASE_SCHEMAS = ['collab', 'eng'] as const;

export { and, asc, eq, isNull, sql } from 'drizzle-orm';
export {
  type CollabActorContext,
  type CollabDatabase,
  type CollabTransaction,
  createCollabDb,
  createEngDb,
  createPgPool,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  withActorTransaction,
  withCollabActorTransaction,
} from './client.js';
export {
  applyCloudMigrations,
  applyLocalMigrations,
  applyMigrationChain,
  getCloudMigrationChain,
  getLocalMigrationChain,
  type MigrationResult,
  type MigrationStep,
} from './migrator.js';
export {
  collabAuditEvents,
  collabProfiles,
  collabSchema,
  collabTables,
  projectGrants,
  runnerRegistry,
  sharedProjects,
  statusProjections,
} from './schema/collab.js';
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
