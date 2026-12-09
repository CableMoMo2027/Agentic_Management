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

export const LocalExecutionRequestSchema = z
  .object({
    action: z.enum(['start', 'cancel']),
    expectedRevision: z.number().int().min(0),
    mode: z.literal('local-model').optional(),
  })
  .strict()
  .refine((request) => request.action === 'start' || !request.mode);

const LocalRunStateSchema = z.enum([
  'running',
  'stopping',
  'succeeded',
  'failed',
  'cancelled',
  'uncertain',
]);

export const LocalExecutionStatusSchema = z
  .object({
    taskState: TaskStateSchema,
    revision: z.number().int().min(0),
    localModel: z
      .object({
        modelId: z.string(),
        sourceFile: z.string(),
        testFile: z.string(),
      })
      .strict()
      .nullable()
      .optional(),
    run: z
      .object({
        id: UuidSchema,
        state: LocalRunStateSchema,
        changedFiles: z.string().array(),
        sourceDigest: z.string().nullable(),
        sandboxCheck: z.enum(['passed', 'failed']).nullable(),
        modelEvidence: z
          .object({
            modelId: z.string(),
            totalTokens: z.number().int().nonnegative().nullable(),
            estimatedCostUsd: z.number().nonnegative().nullable(),
            failureCode: z.string().nullable(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type LocalExecutionRequest = z.infer<typeof LocalExecutionRequestSchema>;
export type LocalExecutionStatus = z.infer<typeof LocalExecutionStatusSchema>;

export const LocalRepositorySummarySchema = z
  .object({
    id: UuidSchema,
    name: z.string().trim().min(1).max(128),
  })
  .strict();

export const LocalRepositorySelectionSchema = z
  .object({
    binding: LocalRepositorySummarySchema.nullable(),
    repositories: LocalRepositorySummarySchema.array(),
  })
  .strict();

export const BindLocalRepositorySchema = z.object({ repositoryId: UuidSchema }).strict();

const LocalModelFileSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\.(?:js|cjs|mjs)$/);
export const LocalModelRepositoryScopeSchema = z
  .object({
    sourceFile: LocalModelFileSchema,
    testFile: LocalModelFileSchema,
  })
  .strict()
  .refine(({ sourceFile, testFile }) => sourceFile.toLowerCase() !== testFile.toLowerCase());

export const LocalModelOperatorConfigSchema = z
  .object({
    verifiedOfflineInference: z.literal(true),
    baseUrl: z
      .string()
      .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/)
      .refine(
        (value) => Number(value.replace(/^http:\/\/127\.0\.0\.1:/, '').replace(/\/$/, '')) <= 65535,
      ),
    modelId: z.string().trim().min(1).max(150),
    nodeImage: z.string().regex(/^node(?::[a-zA-Z0-9_.-]+)?@sha256:[a-f0-9]{64}$/),
  })
  .strict();

export type LocalModelRepositoryScope = z.infer<typeof LocalModelRepositoryScopeSchema>;
export type LocalModelOperatorConfig = z.infer<typeof LocalModelOperatorConfigSchema>;

export const LocalRepositoryRegistrySchema = z
  .array(
    LocalRepositorySummarySchema.extend({
      path: z.string().min(1).max(4096),
      localModelScope: LocalModelRepositoryScopeSchema.optional(),
    }),
  )
  .max(128);

export const LocalRunDiffSchema = z
  .object({
    changedFiles: z.string().array(),
    unifiedDiff: z.string(),
    sourceDigest: z.string(),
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

export const LOCAL_OFFICE_DESK_LIMIT = 24;
export const LocalOfficeActivityVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const LocalApprovalDecisionSchema = z.union([
  z
    .object({
      expectedActionDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/i),
      decision: z.enum(['approved', 'rejected']),
      expectedTaskId: UuidSchema,
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      expectedActionDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/i),
      decision: z.enum(['approved', 'rejected']),
    })
    .strict(),
]);

export const LocalApprovalRecordSchema = z
  .object({
    id: UuidSchema,
    projectId: UuidSchema,
    taskId: UuidSchema,
    revision: z.number().int().nonnegative(),
    actionDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/i),
    state: z.enum(['pending', 'approved', 'rejected', 'expired', 'revoked']),
    approverId: UuidSchema.nullable(),
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
  })
  .strict();

export const LocalApprovalInboxSchema = z
  .object({
    items: LocalApprovalRecordSchema.extend({ actionable: z.boolean() }).strict().array().max(100),
    hasMore: z.boolean(),
  })
  .strict();

export type LocalApprovalDecision = z.infer<typeof LocalApprovalDecisionSchema>;
export type LocalApprovalInbox = z.infer<typeof LocalApprovalInboxSchema>;

export const LocalOfficeActivitySchema = z
  .object({
    projectId: UuidSchema,
    version: LocalOfficeActivityVersionSchema,
    hasMore: z.boolean(),
    desks: z
      .array(
        z
          .object({
            role: AgentRoleSchema,
            agentId: UuidSchema,
            taskId: UuidSchema,
            taskState: TaskStateSchema,
            revision: z.number().int().nonnegative(),
            runId: UuidSchema,
            runState: LocalRunStateSchema,
            pendingApproval: z.boolean(),
            approvalId: UuidSchema.nullable().optional(),
          })
          .strict(),
      )
      .max(LOCAL_OFFICE_DESK_LIMIT),
  })
  .strict();

export type LocalOfficeActivity = z.infer<typeof LocalOfficeActivitySchema>;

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
