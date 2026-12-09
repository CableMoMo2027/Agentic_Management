/**
 * Privileged server-only database boundary (P01-01 + P01-02 + P01-03).
 * Strictly forbidden from apps/web and packages/contracts imports (enforced by eslint.config.mjs).
 */
export const DATABASE_SCHEMAS = ['collab', 'eng'] as const;

export { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
export {
  type CollabActorContext,
  type CollabDatabase,
  type CollabTransaction,
  canDecideProjectApproval,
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
  approvals,
  auditEvents,
  checkpoints,
  commandJournal,
  deliveries,
  devices,
  engSchema,
  engTables,
  evidence,
  idempotencyKeys,
  memory,
  principals,
  projectMembers,
  projects,
  reviews,
  revisionAuthors,
  runnerLeases,
  runs,
  taskDependencies,
  taskRevisions,
  tasks,
  workspaceMembers,
  workspaces,
} from './schema/eng.js';
