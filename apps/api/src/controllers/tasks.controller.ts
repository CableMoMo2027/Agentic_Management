import { randomUUID } from 'node:crypto';
import {
  CreateTaskRequestSchema,
  type ProjectSummary,
  ProjectSummarySchema,
} from '@agentic-management/contracts';
import {
  and,
  asc,
  auditEvents,
  deliveries,
  desc,
  type EngDatabase,
  eq,
  evidence,
  idempotencyKeys,
  projects,
  reviews,
  tasks,
  withActorTransaction,
} from '@agentic-management/database';
import type { Logger } from '@agentic-management/observability';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { API_LOGGER_TOKEN, type AuthenticatedFastifyRequest, JwtAuthGuard } from '../auth.js';
import { ProblemException } from '../problem.js';
import { ENG_DB_TOKEN } from '../workspaces.controller.js';
import {
  assertStrictObject,
  getPgErrorCode,
  parseBoundedStringField,
  parseNonNegIntField,
  parsePaginationLimit,
  parseSha256HexField,
  parseUuidParam,
  requireIdempotencyKey,
  requirePrincipal,
  sha256Hex,
} from './http-utils.js';

export interface OpenApiTaskSummary {
  readonly id: string;
  readonly projectId: string;
  readonly controlMode: string;
  readonly revision: number;
  readonly stateVersion: number;
  readonly state: string;
  readonly cancelIntent: boolean;
  readonly resumeTargetState: string | null;
  readonly repairCount: number;
  readonly updatedAt: string;
}

export interface OpenApiTaskDetail extends OpenApiTaskSummary {
  readonly requirement: string;
  readonly pauseOrBlockReason: string | null;
  readonly workflowVersion: number;
  readonly sourceDigest: string | null;
  readonly createdAt: string;
}

export interface OpenApiReviewSummary {
  readonly id: string;
  readonly taskId: string;
  readonly reviewerId: string;
  readonly revision: number;
  readonly sourceDigest: string;
  readonly evidenceDigest: string;
  readonly outcome: 'approved' | 'changes_requested';
  readonly createdAt: string;
}

export interface OpenApiEvidenceSummary {
  readonly id: string;
  readonly taskId: string;
  readonly revision: number;
  readonly kind: string;
  readonly digest: string;
  readonly passed: boolean;
  readonly createdAt: string;
}

export interface OpenApiDeliveryManifest {
  readonly taskId: string;
  readonly revision: number;
  readonly manifestDigest: string;
  readonly reviewId: string;
}

export interface OpenApiProjectSnapshot {
  readonly projectId: string;
  readonly revision: number;
  readonly cursor: string;
  readonly tasks: readonly OpenApiTaskSummary[];
  readonly nextPageCursor: string | null;
}

export interface OpenApiProjectEventEnvelope {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly type:
    | 'agent.state'
    | 'task.status'
    | 'approval.requested'
    | 'approval.resolved'
    | 'review.recorded'
    | 'command.receipt';
  readonly scopeId: string;
  readonly aggregateId: string;
  readonly sequence: number;
  readonly correlationId: string;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
  readonly authorityEpoch: number;
}

const RECORD_REVIEW_KEYS = new Set<string>([
  'revision',
  'sourceDigest',
  'evidenceDigest',
  'outcome',
  'summary',
]);

interface EncodedCursorPayload {
  readonly v: 1;
  readonly scopeId: string;
  readonly seq: number;
}

function encodeOpaqueCursor(scopeId: string, seq: number): string {
  const payload: EncodedCursorPayload = { v: 1, scopeId, seq };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeOpaqueCursor(raw: string, expectedScopeId: string): EncodedCursorPayload {
  if (!raw || raw.length > 2048) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-cursor',
      title: 'Invalid pagination or replay cursor',
      status: 400,
      category: 'permanent',
      code: 'INVALID_CURSOR',
      retriable: false,
    });
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as { v?: unknown }).v !== 1 ||
      (parsed as { scopeId?: unknown }).scopeId !== expectedScopeId ||
      typeof (parsed as { seq?: unknown }).seq !== 'number' ||
      !Number.isInteger((parsed as { seq: number }).seq) ||
      (parsed as { seq: number }).seq < 0
    ) {
      throw new Error('Cursor mismatch');
    }
    return parsed as EncodedCursorPayload;
  } catch {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-cursor',
      title: 'Malformed or out-of-scope cursor',
      status: 400,
      category: 'permanent',
      code: 'INVALID_CURSOR',
      retriable: false,
    });
  }
}

function mapTaskSummary(row: typeof tasks.$inferSelect): OpenApiTaskSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    controlMode: row.controlMode,
    revision: row.revision,
    stateVersion: row.stateVersion,
    state: row.state,
    cancelIntent: row.cancelIntent,
    resumeTargetState: row.resumeTargetState,
    repairCount: row.repairCount,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapTaskDetail(row: typeof tasks.$inferSelect): OpenApiTaskDetail {
  return {
    ...mapTaskSummary(row),
    requirement: row.requirement,
    pauseOrBlockReason: row.pauseOrBlockReason,
    workflowVersion: row.workflowVersion,
    sourceDigest: row.sourceDigest,
    createdAt: row.createdAt.toISOString(),
  };
}

@Controller('v1')
@UseGuards(JwtAuthGuard)
export class TasksController {
  constructor(
    @Inject(ENG_DB_TOKEN) private readonly db: EngDatabase,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  @Get('projects/:projectId')
  async getProject(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
  ): Promise<ProjectSummary> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');

    const row = await withActorTransaction(this.db, actor, async (tx) => {
      const found = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      return found[0] ?? null;
    });

    if (!row) {
      throw new ProblemException({
        type: 'urn:agentic:problem:forbidden',
        title: 'Project not found or access denied',
        status: 403,
        category: 'security',
        code: 'PROJECT_ACCESS_DENIED',
        retriable: false,
      });
    }

    return ProjectSummarySchema.parse({
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      hasRepository: row.repoRef !== null,
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
    });
  }

  @Get('projects/:projectId/tasks')
  async listTasks(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: OpenApiTaskSummary[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');
    const limit = parsePaginationLimit(rawLimit);

    const rows = await withActorTransaction(this.db, actor, async (tx) => {
      const proj = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);

      if (proj.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Project not found or access denied',
          status: 403,
          category: 'security',
          code: 'PROJECT_ACCESS_DENIED',
          retriable: false,
        });
      }

      return tx
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .orderBy(asc(tasks.createdAt), asc(tasks.id))
        .limit(limit);
    });

    return {
      items: rows.map(mapTaskSummary),
      nextCursor: null,
    };
  }

  @Post('projects/:projectId/tasks')
  @HttpCode(201)
  async createTask(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<OpenApiTaskDetail> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');
    const idempotencyKey = requireIdempotencyKey(rawIdempotencyKey);

    const parsedBody = CreateTaskRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid task payload',
        status: 400,
        category: 'permanent',
        code: 'TASK_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const requestDigest = sha256Hex({ projectId, ...parsedBody.data });
    const correlationId = randomUUID();

    const created = await withActorTransaction(this.db, actor, async (tx) => {
      const proj = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);

      if (proj.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Project not found or access denied',
          status: 403,
          category: 'security',
          code: 'PROJECT_ACCESS_DENIED',
          retriable: false,
        });
      }

      const existing = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.scopeId, projectId),
            eq(idempotencyKeys.principalId, actor.principalId),
            eq(idempotencyKeys.operation, 'createTask'),
            eq(idempotencyKeys.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);

      const prior = existing[0];
      if (prior) {
        if (prior.requestDigest !== requestDigest) {
          throw new ProblemException({
            type: 'urn:agentic:problem:idempotency-conflict',
            title: 'Idempotency-Key reused with different request payload',
            status: 409,
            category: 'permanent',
            code: 'IDEMPOTENCY_KEY_MISMATCH',
            retriable: false,
          });
        }
        if (prior.state === 'completed' && prior.responseBody) {
          return prior.responseBody as unknown as OpenApiTaskDetail;
        }
        throw new ProblemException({
          type: 'urn:agentic:problem:idempotency-in-flight',
          title: 'Request with this Idempotency-Key is already in progress',
          status: 409,
          category: 'transient',
          code: 'IDEMPOTENCY_IN_FLIGHT',
          retriable: true,
          retryAfter: 1,
        });
      }

      const taskId = randomUUID();
      const inserted = await tx
        .insert(tasks)
        .values({
          id: taskId,
          projectId,
          requirement: parsedBody.data.requirement,
          controlMode: parsedBody.data.controlMode,
          state: 'draft',
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to insert task');
      }

      await tx.insert(auditEvents).values({
        id: randomUUID(),
        projectId,
        actorRef: actor.principalId,
        action: 'task.created',
        correlationId,
        safeDetails: {
          taskId: row.id,
          controlMode: row.controlMode,
          state: row.state,
        },
      });

      const response = mapTaskDetail(row);

      await tx.insert(idempotencyKeys).values({
        id: randomUUID(),
        scopeId: projectId,
        principalId: actor.principalId,
        operation: 'createTask',
        idempotencyKey,
        requestDigest,
        state: 'completed',
        statusCode: 201,
        responseBody: response as unknown as Record<string, unknown>,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      return response;
    });

    this.logger.info(
      { event: 'task.created', taskId: created.id, projectId: created.projectId },
      'Task created',
    );
    return created;
  }

  @Get('tasks/:taskId')
  async getTask(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
  ): Promise<OpenApiTaskDetail> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');

    const row = await withActorTransaction(this.db, actor, async (tx) => {
      const found = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      return found[0] ?? null;
    });

    if (!row) {
      throw new ProblemException({
        type: 'urn:agentic:problem:forbidden',
        title: 'Task not found or access denied',
        status: 403,
        category: 'security',
        code: 'TASK_ACCESS_DENIED',
        retriable: false,
      });
    }

    return mapTaskDetail(row);
  }

  @Get('tasks/:taskId/reviews')
  async listTaskReviews(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: OpenApiReviewSummary[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');
    const limit = parsePaginationLimit(rawLimit);

    const rows = await withActorTransaction(this.db, actor, async (tx) => {
      const taskRows = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);

      if (taskRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Task not found or access denied',
          status: 403,
          category: 'security',
          code: 'TASK_ACCESS_DENIED',
          retriable: false,
        });
      }

      return tx
        .select()
        .from(reviews)
        .where(eq(reviews.taskId, taskId))
        .orderBy(asc(reviews.createdAt), asc(reviews.id))
        .limit(limit);
    });

    return {
      items: rows.map((row) => ({
        id: row.id,
        taskId: row.taskId,
        reviewerId: row.reviewerId,
        revision: row.revision,
        sourceDigest: row.sourceDigest,
        evidenceDigest: row.evidenceDigest,
        outcome: row.outcome as 'approved' | 'changes_requested',
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: null,
    };
  }

  @Post('tasks/:taskId/reviews')
  @HttpCode(201)
  async recordReview(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<OpenApiReviewSummary> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');
    const idempotencyKey = requireIdempotencyKey(rawIdempotencyKey);

    const body = assertStrictObject(
      rawBody,
      RECORD_REVIEW_KEYS,
      'REVIEW_VALIDATION_FAILED',
      'Invalid review payload',
    );
    const revision = parseNonNegIntField(body.revision, 'revision', 'REVIEW_VALIDATION_FAILED');
    const sourceDigest = parseSha256HexField(
      body.sourceDigest,
      'sourceDigest',
      'REVIEW_VALIDATION_FAILED',
    );
    const evidenceDigest = parseSha256HexField(
      body.evidenceDigest,
      'evidenceDigest',
      'REVIEW_VALIDATION_FAILED',
    );
    const outcome = body.outcome;
    if (outcome !== 'approved' && outcome !== 'changes_requested') {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'outcome' must be 'approved' or 'changes_requested'",
        status: 400,
        category: 'permanent',
        code: 'REVIEW_VALIDATION_FAILED',
        retriable: false,
      });
    }
    const summary = parseBoundedStringField(
      body.summary,
      'summary',
      1,
      512,
      'REVIEW_VALIDATION_FAILED',
    );

    const requestDigest = sha256Hex({
      taskId,
      revision,
      sourceDigest,
      evidenceDigest,
      outcome,
      summary,
    });
    const correlationId = randomUUID();

    try {
      const recorded = await withActorTransaction(this.db, actor, async (tx) => {
        const taskRows = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
        const task = taskRows[0];
        if (!task) {
          throw new ProblemException({
            type: 'urn:agentic:problem:forbidden',
            title: 'Task not found or access denied',
            status: 403,
            category: 'security',
            code: 'TASK_ACCESS_DENIED',
            retriable: false,
          });
        }

        const existing = await tx
          .select()
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.scopeId, task.projectId),
              eq(idempotencyKeys.principalId, actor.principalId),
              eq(idempotencyKeys.operation, 'recordReview'),
              eq(idempotencyKeys.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);

        const prior = existing[0];
        if (prior) {
          if (prior.requestDigest !== requestDigest) {
            throw new ProblemException({
              type: 'urn:agentic:problem:idempotency-conflict',
              title: 'Idempotency-Key reused with different request payload',
              status: 409,
              category: 'permanent',
              code: 'IDEMPOTENCY_KEY_MISMATCH',
              retriable: false,
            });
          }
          if (prior.state === 'completed' && prior.responseBody) {
            return prior.responseBody as unknown as OpenApiReviewSummary;
          }
          throw new ProblemException({
            type: 'urn:agentic:problem:idempotency-in-flight',
            title: 'Request with this Idempotency-Key is already in progress',
            status: 409,
            category: 'transient',
            code: 'IDEMPOTENCY_IN_FLIGHT',
            retriable: true,
            retryAfter: 1,
          });
        }

        const inserted = await tx
          .insert(reviews)
          .values({
            id: randomUUID(),
            projectId: task.projectId,
            taskId: task.id,
            reviewerId: actor.principalId,
            revision,
            sourceDigest,
            evidenceDigest,
            outcome,
            findings: { summary },
          })
          .returning();

        const row = inserted[0];
        if (!row) {
          throw new Error('Failed to record review');
        }

        await tx.insert(auditEvents).values({
          id: randomUUID(),
          projectId: task.projectId,
          actorRef: actor.principalId,
          action: 'review.recorded',
          correlationId,
          safeDetails: {
            reviewId: row.id,
            taskId: row.taskId,
            revision: row.revision,
            outcome: row.outcome,
          },
        });

        const response: OpenApiReviewSummary = {
          id: row.id,
          taskId: row.taskId,
          reviewerId: row.reviewerId,
          revision: row.revision,
          sourceDigest: row.sourceDigest,
          evidenceDigest: row.evidenceDigest,
          outcome: row.outcome as 'approved' | 'changes_requested',
          createdAt: row.createdAt.toISOString(),
        };

        await tx.insert(idempotencyKeys).values({
          id: randomUUID(),
          scopeId: task.projectId,
          principalId: actor.principalId,
          operation: 'recordReview',
          idempotencyKey,
          requestDigest,
          state: 'completed',
          statusCode: 201,
          responseBody: response as unknown as Record<string, unknown>,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        });

        return response;
      });

      this.logger.info(
        {
          event: 'review.recorded',
          reviewId: recorded.id,
          taskId: recorded.taskId,
          outcome: recorded.outcome,
        },
        'Independent Tech Lead review recorded',
      );
      return recorded;
    } catch (err) {
      if (err instanceof ProblemException) {
        throw err;
      }
      if (getPgErrorCode(err) === 'P0001') {
        throw new ProblemException({
          type: 'urn:agentic:problem:self-review-forbidden',
          title: 'Reviewer cannot review a task revision they authored',
          status: 403,
          category: 'security',
          code: 'SELF_REVIEW_FORBIDDEN',
          retriable: false,
        });
      }
      throw err;
    }
  }

  @Get('tasks/:taskId/evidence')
  async listTaskEvidence(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: OpenApiEvidenceSummary[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');
    const limit = parsePaginationLimit(rawLimit);

    const rows = await withActorTransaction(this.db, actor, async (tx) => {
      const taskRows = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);

      if (taskRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Task not found or access denied',
          status: 403,
          category: 'security',
          code: 'TASK_ACCESS_DENIED',
          retriable: false,
        });
      }

      return tx
        .select()
        .from(evidence)
        .where(eq(evidence.taskId, taskId))
        .orderBy(asc(evidence.createdAt), asc(evidence.id))
        .limit(limit);
    });

    // Explicitly omit `artifactRef` so raw local filesystem paths are never exposed over HTTP
    return {
      items: rows.map((row) => ({
        id: row.id,
        taskId: row.taskId,
        revision: row.revision,
        kind: row.kind,
        digest: row.digest,
        passed: row.passed,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: null,
    };
  }

  @Get('tasks/:taskId/delivery')
  async getDelivery(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
  ): Promise<OpenApiDeliveryManifest> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');

    const delivery = await withActorTransaction(this.db, actor, async (tx) => {
      const taskRows = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);

      if (taskRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Task not found or access denied',
          status: 403,
          category: 'security',
          code: 'TASK_ACCESS_DENIED',
          retriable: false,
        });
      }

      const found = await tx
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.taskId, taskId), eq(deliveries.reviewOutcome, 'approved')))
        .orderBy(desc(deliveries.revision), desc(deliveries.createdAt))
        .limit(1);

      return found[0] ?? null;
    });

    if (!delivery) {
      throw new ProblemException({
        type: 'urn:agentic:problem:delivery-not-found',
        title: 'No reviewed delivery manifest found for this task',
        status: 404,
        category: 'permanent',
        code: 'DELIVERY_NOT_FOUND',
        retriable: false,
      });
    }

    return {
      taskId: delivery.taskId,
      revision: delivery.revision,
      manifestDigest: delivery.manifestDigest,
      reviewId: delivery.reviewId,
    };
  }

  @Get('projects/:projectId/snapshot')
  async projectSnapshot(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
    @Query('pageCursor') rawPageCursor?: string,
    @Query('limit') rawLimit?: string,
  ): Promise<OpenApiProjectSnapshot> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');
    const limit = parsePaginationLimit(rawLimit);
    const offset = rawPageCursor ? decodeOpaqueCursor(rawPageCursor, projectId).seq : 0;

    return withActorTransaction(this.db, actor, async (tx) => {
      const projRows = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);

      const proj = projRows[0];
      if (!proj) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Project not found or access denied',
          status: 403,
          category: 'security',
          code: 'PROJECT_ACCESS_DENIED',
          retriable: false,
        });
      }

      const allTasks = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, projectId))
        .orderBy(asc(tasks.createdAt), asc(tasks.id));

      const projectEvents = await tx
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .where(eq(auditEvents.projectId, projectId));

      let replayEventSeq = 0;
      for (const ev of projectEvents) {
        if (ev.action === 'review.recorded' || ev.action === 'approval.resolved') {
          replayEventSeq += 1;
        }
      }

      const page = allTasks.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      const hasMore = nextOffset < allTasks.length;

      return {
        projectId: proj.id,
        revision: proj.revision,
        cursor: encodeOpaqueCursor(proj.id, replayEventSeq),
        tasks: page.map(mapTaskSummary),
        nextPageCursor: hasMore ? encodeOpaqueCursor(proj.id, nextOffset) : null,
      };
    });
  }

  @Get('projects/:projectId/events')
  async replayProjectEvents(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
    @Query('cursor') rawCursor?: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: OpenApiProjectEventEnvelope[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');
    if (!rawCursor) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Query parameter cursor is required for project event replay',
        status: 400,
        category: 'permanent',
        code: 'CURSOR_REQUIRED',
        retriable: false,
      });
    }
    const decoded = decodeOpaqueCursor(rawCursor, projectId);
    const limit = parsePaginationLimit(rawLimit);

    return withActorTransaction(this.db, actor, async (tx) => {
      const projRows = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);

      if (projRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Project not found or access denied',
          status: 403,
          category: 'security',
          code: 'PROJECT_ACCESS_DENIED',
          retriable: false,
        });
      }

      const events = await tx
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.projectId, projectId))
        .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));

      const mapped: OpenApiProjectEventEnvelope[] = [];
      let seq = 0;
      for (const ev of events) {
        if (ev.action === 'review.recorded' || ev.action === 'approval.resolved') {
          seq += 1;
          if (seq <= decoded.seq) {
            continue;
          }
          const details = ev.safeDetails;
          const aggregateId =
            typeof details.taskId === 'string'
              ? details.taskId
              : typeof details.approvalId === 'string'
                ? details.approvalId
                : ev.projectId;
          mapped.push({
            schemaVersion: 1,
            eventId: ev.id,
            type: ev.action,
            scopeId: ev.projectId,
            aggregateId,
            sequence: seq,
            correlationId: ev.correlationId,
            occurredAt: ev.createdAt.toISOString(),
            payload: details,
            authorityEpoch: 1,
          });
          if (mapped.length >= limit) {
            break;
          }
        }
      }

      const lastSeq =
        mapped.length > 0 ? (mapped[mapped.length - 1]?.sequence ?? decoded.seq) : decoded.seq;
      return {
        items: mapped,
        nextCursor: mapped.length > 0 ? encodeOpaqueCursor(projectId, lastSeq) : null,
      };
    });
  }
}
