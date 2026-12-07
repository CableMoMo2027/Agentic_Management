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

export const AgentRoleSchema = z.enum([
  'pm',
  'tech_lead',
  'ux_ui',
  'frontend',
  'backend',
  'qa',
  'specialist',
]);

const FORBIDDEN_CLOUD_METADATA_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\/,
  /(^|\s)\/(Users|home|var|etc|root|opt|tmp)\//i,
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bpostgres(?:ql)?:\/\//i,
  /[\r\n]/,
];

export const SafeCloudLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (val) => !FORBIDDEN_CLOUD_METADATA_PATTERNS.some((pattern) => pattern.test(val)),
    'Cloud metadata label must not contain local paths, secrets, or multiline logs',
  );

export const AllowedStatusProjectionSummarySchema = z
  .object({
    taskState: TaskStateSchema,
    activeAgentRole: z.union([AgentRoleSchema, z.literal('none')]),
    label: SafeCloudLabelSchema,
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export const PublishStatusProjectionRequestSchema = z
  .object({
    projectId: UuidSchema,
    aggregateId: UuidSchema,
    authorityEpoch: z.number().int().min(1),
    sequence: z.number().int().min(0),
    summary: AllowedStatusProjectionSummarySchema,
  })
  .strict();

export const AccountLinkChallengeSchema = z
  .object({
    jti: UuidSchema,
    linkNonce: z.string().min(16).max(128),
    cloudProfileId: UuidSchema,
    cloudIssuer: z.string().min(1),
    exp: z.number().int().positive(),
  })
  .strict();

export const SignedAccountLinkProofSchema = z
  .object({
    jti: UuidSchema,
    linkNonce: z.string().min(16).max(128),
    localPrincipalId: UuidSchema,
    localIssuer: z.string().min(1),
    devicePublicKeyPem: z.string().min(32),
    signature: z.string().min(16),
  })
  .strict();

export const ModelProviderKindSchema = z.enum([
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'local-openai-compatible',
  'deterministic-fixture',
]);

export const ModelUsageSchema = z
  .object({
    promptTokens: z.number().int().min(0),
    completionTokens: z.number().int().min(0),
    totalTokens: z.number().int().min(0),
  })
  .strict();

export const AgentToolCallSchema = z.discriminatedUnion('tool', [
  z
    .object({
      tool: z.literal('file_read'),
      path: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      tool: z.literal('file_write'),
      path: z.string().min(1).max(512),
      content: z.string().max(256 * 1024),
    })
    .strict(),
  z
    .object({
      tool: z.literal('run_test'),
      testFile: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      tool: z.literal('finish'),
      summary: z.string().min(1).max(2000),
    })
    .strict(),
]);

export const SelectiveSyncMetadataPayloadSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    aggregateId: z.string().min(1).max(128),
    taskState: z.string().min(1).max(64),
    revision: z.number().int().min(0),
    summaryTitle: z.string().min(1).max(512),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export const E2eeEncryptedFrameSchema = z
  .object({
    ivBase64: z.string().min(1),
    authTagBase64: z.string().min(1),
    ciphertextBase64: z.string().min(1),
    aad: z.string().min(1),
  })
  .strict();

export const RemoteRelayCommandEnvelopeSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    commandId: z.string().min(1).max(128),
    nonce: z.string().min(1).max(128),
    kind: z.string().min(1).max(64),
    taskId: z.string().min(1).max(128).optional(),
    revision: z.number().int().min(0).optional(),
    actionDigest: z.string().min(1).max(256).optional(),
    e2eeFrame: E2eeEncryptedFrameSchema.optional(),
    expiresAtMs: z.number().finite(),
  })
  .strict();

export type ModelProviderKind = z.infer<typeof ModelProviderKindSchema>;
export type ModelUsage = z.infer<typeof ModelUsageSchema>;
export type AgentToolCall = z.infer<typeof AgentToolCallSchema>;
export type AllowedStatusProjectionSummary = z.infer<typeof AllowedStatusProjectionSummarySchema>;
export type PublishStatusProjectionRequest = z.infer<typeof PublishStatusProjectionRequestSchema>;
export type AccountLinkChallenge = z.infer<typeof AccountLinkChallengeSchema>;
export type SignedAccountLinkProof = z.infer<typeof SignedAccountLinkProofSchema>;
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
