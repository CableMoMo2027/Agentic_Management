import { bigint, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Drizzle schema for shared cloud collaboration authority (`collab` schema, P01-03).
 * Matches `database/cloud/001_collaboration.draft.sql`.
 * Strictly separated from local engineering (`eng` schema) with zero cross-schema FKs.
 */
export const collabSchema = pgSchema('collab');

export const collabProfiles = collabSchema.table('profiles', {
  id: uuid('id').primaryKey(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  displayName: text('display_name').notNull(),
  avatar: jsonb('avatar').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runnerRegistry = collabSchema.table('runner_registry', {
  id: uuid('id').primaryKey(),
  deviceId: uuid('device_id').notNull(),
  publicLabel: text('public_label').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sharedProjects = collabSchema.table('shared_projects', {
  id: uuid('id').primaryKey(),
  displayName: text('display_name').notNull(),
  runnerId: uuid('runner_id')
    .notNull()
    .references(() => runnerRegistry.id),
  authorityEpoch: bigint('authority_epoch', { mode: 'number' }).notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projectGrants = collabSchema.table('project_grants', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => sharedProjects.id),
  profileId: uuid('profile_id')
    .notNull()
    .references(() => collabProfiles.id),
  permission: text('permission').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const statusProjections = collabSchema.table('status_projections', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => sharedProjects.id),
  aggregateId: uuid('aggregate_id').notNull(),
  sequence: bigint('sequence', { mode: 'number' }).notNull(),
  authorityEpoch: bigint('authority_epoch', { mode: 'number' }).notNull(),
  summary: jsonb('summary').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const collabAuditEvents = collabSchema.table('audit_events', {
  id: uuid('id').primaryKey(),
  scopeId: uuid('scope_id').notNull(),
  actorRef: text('actor_ref').notNull(),
  action: text('action').notNull(),
  correlationId: uuid('correlation_id').notNull(),
  safeDetails: jsonb('safe_details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const collabTables = {
  collabProfiles,
  runnerRegistry,
  sharedProjects,
  projectGrants,
  statusProjections,
  collabAuditEvents,
};
