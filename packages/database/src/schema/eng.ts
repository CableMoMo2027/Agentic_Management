import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Drizzle schema for local engineering authority (`eng` schema, P01-01 + P01-02).
 * Matches `database/local/001_engineering.draft.sql`.
 * Custom SQL migrations own RLS, FORCE RLS, roles, grants, triggers, and xid8 defaults.
 */
export const engSchema = pgSchema('eng');

export const principals = engSchema.table('principals', {
  id: uuid('id').primaryKey(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  actorKind: text('actor_kind').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const devices = engSchema.table('devices', {
  id: uuid('id').primaryKey(),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  publicKeyRef: text('public_key_ref').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workspaces = engSchema.table('workspaces', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => principals.id),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workspaceMembers = engSchema.table('workspace_members', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  role: text('role').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projects = engSchema.table('projects', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  name: text('name').notNull(),
  repoRef: text('repo_ref'),
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projectMembers = engSchema.table('project_members', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  permission: text('permission').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runnerLeases = engSchema.table('runner_leases', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  deviceId: uuid('device_id')
    .notNull()
    .references(() => devices.id),
  epoch: bigint('epoch', { mode: 'number' }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const agents = engSchema.table('agents', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  principalId: uuid('principal_id').notNull(),
  actorKind: text('actor_kind').notNull().default('agent'),
  role: text('role').notNull(),
  modelRef: text('model_ref').notNull(),
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const tasks = engSchema.table('tasks', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  requirement: text('requirement').notNull(),
  controlMode: text('control_mode').notNull().default('copilot'),
  state: text('state').notNull(),
  cancelIntent: boolean('cancel_intent').notNull().default(false),
  resumeTargetState: text('resume_target_state'),
  pauseOrBlockReason: text('pause_or_block_reason'),
  repairCount: integer('repair_count').notNull().default(0),
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  sourceDigest: text('source_digest'),
  stateVersion: bigint('state_version', { mode: 'number' }).notNull().default(0),
  workflowVersion: integer('workflow_version').notNull().default(1),
  acceptance: jsonb('acceptance').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const taskDependencies = engSchema.table('task_dependencies', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  dependsOn: uuid('depends_on').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runs = engSchema.table('runs', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  state: text('state').notNull(),
  attempt: integer('attempt').notNull(),
  leaseEpoch: bigint('lease_epoch', { mode: 'number' }).notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const checkpoints = engSchema.table('checkpoints', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  runId: uuid('run_id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  artifactRef: text('artifact_ref').notNull(),
  artifactDigest: text('artifact_digest').notNull(),
  state: jsonb('state').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const commandJournal = engSchema.table('command_journal', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  idempotencyKey: text('idempotency_key').notNull(),
  action: text('action').notNull(),
  requestDigest: text('request_digest').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  leaseEpoch: bigint('lease_epoch', { mode: 'number' }).notNull(),
  state: text('state').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  receipt: jsonb('receipt').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const idempotencyKeys = engSchema.table('idempotency_keys', {
  id: uuid('id').primaryKey(),
  scopeId: uuid('scope_id').notNull(),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  operation: text('operation').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestDigest: text('request_digest').notNull(),
  state: text('state').notNull(),
  statusCode: integer('status_code'),
  responseBody: jsonb('response_body').$type<Record<string, unknown> | null>(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditEvents = engSchema.table('audit_events', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  actorRef: text('actor_ref').notNull(),
  action: text('action').notNull(),
  correlationId: uuid('correlation_id').notNull(),
  safeDetails: jsonb('safe_details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const taskRevisions = engSchema.table('task_revisions', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  baseCommitSha: text('base_commit_sha').notNull(),
  sourceDigest: text('source_digest').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const revisionAuthors = engSchema.table('revision_authors', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  revisionId: uuid('revision_id').notNull(),
  principalId: uuid('principal_id')
    .notNull()
    .references(() => principals.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const evidence = engSchema.table('evidence', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  kind: text('kind').notNull(),
  artifactRef: text('artifact_ref').notNull(),
  digest: text('digest').notNull(),
  passed: boolean('passed').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const reviews = engSchema.table('reviews', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  reviewerId: uuid('reviewer_id')
    .notNull()
    .references(() => principals.id),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  sourceDigest: text('source_digest').notNull(),
  evidenceDigest: text('evidence_digest').notNull(),
  outcome: text('outcome').notNull(),
  findings: jsonb('findings').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const approvals = engSchema.table('approvals', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  approverId: uuid('approver_id').references(() => principals.id),
  actionDigest: text('action_digest').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  state: text('state').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const memory = engSchema.table('memory', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  agentId: uuid('agent_id'),
  scope: text('scope').notNull(),
  trustTier: text('trust_tier').notNull(),
  supersededBy: uuid('superseded_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  provenance: jsonb('provenance').$type<Record<string, unknown>>().notNull().default({}),
  content: text('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const deliveries = engSchema.table('deliveries', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  taskId: uuid('task_id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  reviewId: uuid('review_id').notNull(),
  reviewOutcome: text('review_outcome').notNull().default('approved'),
  manifestDigest: text('manifest_digest').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const engTables = {
  principals,
  devices,
  workspaces,
  workspaceMembers,
  projects,
  projectMembers,
  runnerLeases,
  agents,
  tasks,
  taskDependencies,
  runs,
  checkpoints,
  commandJournal,
  idempotencyKeys,
  auditEvents,
  taskRevisions,
  revisionAuthors,
  evidence,
  reviews,
  approvals,
  memory,
  deliveries,
};
