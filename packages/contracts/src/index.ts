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

export type TaskState = z.infer<typeof TaskStateSchema>;
export type Problem = z.infer<typeof ProblemSchema>;
export type * as OpenApiContract from './generated/openapi.types.js';
