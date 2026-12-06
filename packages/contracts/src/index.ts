import { z } from 'zod';

/**
 * Browser-safe contract baseline scaffold (P00-01).
 * Full OpenAPI/AsyncAPI codegen and parity tests are wired in P00-04.
 */
export const UuidSchema = z.string().uuid();

export const TaskStateSchema = z.enum([
  'blocked',
  'cancel_requested',
  'cancelled',
  'changes_requested',
  'completed',
  'discovery',
  'draft',
  'failed',
  'implementing',
  'in_review',
  'pause_requested',
  'paused',
  'planned',
  'queued',
  'ready_for_delivery',
  'verifying',
]);

export const ProblemCategorySchema = z.enum([
  'transient',
  'permanent',
  'resource',
  'quality',
  'security',
  'uncertain',
]);

export const ProblemSchema = z
  .object({
    type: z.string(),
    title: z.string().min(1).max(256),
    status: z.number().int().min(400).max(599),
    category: ProblemCategorySchema,
    code: z.string().min(1).max(256),
    correlationId: UuidSchema,
    retriable: z.boolean(),
    retryAfter: z.number().int().min(0).optional(),
    instance: z.string().optional(),
    detail: z.string().max(1024).optional(),
  })
  .strict();

export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const WorkspaceKindSchema = z.enum(['personal', 'shared']);

export const CreateWorkspaceRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    kind: WorkspaceKindSchema,
  })
  .strict();

export const WorkspaceSummarySchema = z
  .object({
    id: UuidSchema,
    ownerId: UuidSchema,
    kind: WorkspaceKindSchema,
    name: z.string().min(1).max(128),
    createdAt: z.string(),
  })
  .strict();

export const CreateProjectRequestSchema = z
  .object({
    workspaceId: UuidSchema,
    name: z.string().trim().min(1).max(128),
  })
  .strict();

export const ProjectSummarySchema = z
  .object({
    id: UuidSchema,
    workspaceId: UuidSchema,
    name: z.string().min(1).max(128),
    hasRepository: z.boolean(),
    revision: z.number().int().min(0),
    createdAt: z.string(),
  })
  .strict();

export const ControlModeSchema = z.enum(['autopilot', 'copilot', 'manual']);

export const CommandActionSchema = z.enum([
  'start',
  'pause',
  'resume',
  'unblock',
  'repair',
  'deliver',
  'cancel',
  'reconcile',
]);

export const CreateTaskRequestSchema = z
  .object({
    requirement: z.string().trim().min(1).max(4000),
    controlMode: ControlModeSchema.default('copilot'),
  })
  .strict();

export const TaskSummarySchema = z
  .object({
    id: UuidSchema,
    projectId: UuidSchema,
    requirement: z.string().min(1),
    controlMode: ControlModeSchema,
    state: TaskStateSchema,
    revision: z.number().int().min(0),
    stateVersion: z.number().int().min(0),
    createdAt: z.string(),
  })
  .strict();

export const SubmitCommandRequestSchema = z
  .object({
    projectId: UuidSchema,
    taskId: UuidSchema,
    action: CommandActionSchema,
    expectedRevision: z.number().int().min(0),
    leaseEpoch: z.number().int().min(1),
  })
  .strict();

export const CommandReceiptSchema = z
  .object({
    id: UuidSchema,
    projectId: UuidSchema,
    taskId: UuidSchema,
    action: CommandActionSchema,
    state: z.enum(['accepted', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled']),
    revision: z.number().int().min(0),
    leaseEpoch: z.number().int().min(1),
    createdAt: z.string(),
  })
  .strict();

export const DeviceGrantPayloadSchema = z
  .object({
    deviceId: UuidSchema,
    principalId: UuidSchema,
    issuer: z.string().min(1),
    scope: z.string().min(1),
    exp: z.number().int().positive(),
  })
  .strict();

export type DeviceGrantPayload = z.infer<typeof DeviceGrantPayloadSchema>;
export type TaskState = z.infer<typeof TaskStateSchema>;
export type Problem = z.infer<typeof ProblemSchema>;
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type ControlMode = z.infer<typeof ControlModeSchema>;
export type CommandAction = z.infer<typeof CommandActionSchema>;
export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;
export type TaskSummary = z.infer<typeof TaskSummarySchema>;
export type SubmitCommandRequest = z.infer<typeof SubmitCommandRequestSchema>;
export type CommandReceipt = z.infer<typeof CommandReceiptSchema>;
export type * as OpenApiContract from './generated/openapi.types.js';
