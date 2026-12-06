import { bigint, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Drizzle schema for local engineering authority (`eng` schema, P01-01 vertical slice).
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

export const engTables = {
  principals,
  workspaces,
  workspaceMembers,
  projects,
  projectMembers,
  idempotencyKeys,
  auditEvents,
};
