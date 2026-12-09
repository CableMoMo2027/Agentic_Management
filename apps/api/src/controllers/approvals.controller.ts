import { randomUUID } from 'node:crypto';
import {
  and,
  approvals,
  asc,
  auditEvents,
  canDecideProjectApproval,
  type EngDatabase,
  eq,
  idempotencyKeys,
  principals,
  sql,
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
  parseNonNegIntField,
  parsePaginationLimit,
  parseSha256HexField,
  parseUuidParam,
  requireIdempotencyKey,
  requirePrincipal,
  sha256Hex,
} from './http-utils.js';

export interface OpenApiApprovalSummary {
  readonly id: string;
  readonly taskId: string;
  readonly actionDigest: string;
  readonly revision: number;
  readonly state: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
  readonly expiresAt: string;
}

const RESOLVE_APPROVAL_KEYS = new Set<string>(['actionDigest', 'revision', 'decision']);

function mapApprovalSummary(row: typeof approvals.$inferSelect): OpenApiApprovalSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    actionDigest: row.actionDigest,
    revision: row.revision,
    state: row.state as OpenApiApprovalSummary['state'],
    expiresAt: row.expiresAt.toISOString(),
  };
}

@Controller('v1/tasks')
@UseGuards(JwtAuthGuard)
export class ApprovalsController {
  constructor(
    @Inject(ENG_DB_TOKEN) private readonly db: EngDatabase,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  @Get(':taskId/approvals')
  async listTaskApprovals(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: OpenApiApprovalSummary[]; nextCursor: string | null }> {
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
        .from(approvals)
        .where(eq(approvals.taskId, taskId))
        .orderBy(asc(approvals.createdAt), asc(approvals.id))
        .limit(limit);
    });

    return {
      items: rows.map(mapApprovalSummary),
      nextCursor: null,
    };
  }

  @Post(':taskId/approvals/:approvalId/decision')
  @HttpCode(200)
  async resolveApproval(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('taskId') rawTaskId: string,
    @Param('approvalId') rawApprovalId: string,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<OpenApiApprovalSummary> {
    const actor = requirePrincipal(req);
    const taskId = parseUuidParam(rawTaskId, 'INVALID_TASK_ID', 'taskId');
    const approvalId = parseUuidParam(rawApprovalId, 'INVALID_APPROVAL_ID', 'approvalId');
    const idempotencyKey = requireIdempotencyKey(rawIdempotencyKey);

    const body = assertStrictObject(
      rawBody,
      RESOLVE_APPROVAL_KEYS,
      'APPROVAL_VALIDATION_FAILED',
      'Invalid approval decision payload',
    );
    const actionDigest = parseSha256HexField(
      body.actionDigest,
      'actionDigest',
      'APPROVAL_VALIDATION_FAILED',
    );
    const revision = parseNonNegIntField(body.revision, 'revision', 'APPROVAL_VALIDATION_FAILED');
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: "Field 'decision' must be 'approved' or 'rejected'",
        status: 400,
        category: 'permanent',
        code: 'APPROVAL_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const requestDigest = sha256Hex({ taskId, approvalId, actionDigest, revision, decision });
    const correlationId = randomUUID();

    const resolved = await withActorTransaction(this.db, actor, async (tx) => {
      const [principal] = await tx
        .select({ kind: principals.actorKind })
        .from(principals)
        .where(eq(principals.id, actor.principalId));
      if (principal?.kind !== 'human') {
        throw new ProblemException({
          type: 'urn:agentic:problem:human-approver-required',
          title: 'An authenticated human is required',
          status: 403,
          category: 'security',
          code: 'HUMAN_APPROVER_REQUIRED',
          retriable: false,
        });
      }
      const taskRows = await tx
        .select({
          id: tasks.id,
          projectId: tasks.projectId,
          revision: tasks.revision,
          state: tasks.state,
          cancelIntent: tasks.cancelIntent,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for('update');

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
      const permission = await tx.execute<{ allowed: boolean }>(
        sql`select (${canDecideProjectApproval(task.projectId)}) as allowed`,
      );
      if (!permission.rows[0]?.allowed) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-permission-denied',
          title: 'Project approval permission is required',
          status: 403,
          category: 'security',
          code: 'APPROVAL_PERMISSION_DENIED',
          retriable: false,
        });
      }

      const existingKey = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.scopeId, task.projectId),
            eq(idempotencyKeys.principalId, actor.principalId),
            eq(idempotencyKeys.operation, 'resolveApproval'),
            eq(idempotencyKeys.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);

      const prior = existingKey[0];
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
          return prior.responseBody as unknown as OpenApiApprovalSummary;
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

      const approvalRows = await tx
        .select({
          id: approvals.id,
          taskId: approvals.taskId,
          actionDigest: approvals.actionDigest,
          revision: approvals.revision,
          state: approvals.state,
          expiresAt: approvals.expiresAt,
          isExpired: sql<boolean>`${approvals.expiresAt} <= clock_timestamp()`,
        })
        .from(approvals)
        .where(
          and(
            eq(approvals.id, approvalId),
            eq(approvals.taskId, taskId),
            eq(approvals.projectId, task.projectId),
          ),
        )
        .limit(1);

      const current = approvalRows[0];
      if (!current) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-not-found',
          title: 'Approval request not found for this task',
          status: 404,
          category: 'permanent',
          code: 'APPROVAL_NOT_FOUND',
          retriable: false,
        });
      }

      if (current.state !== 'pending') {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-conflict',
          title: `Approval is already in state '${current.state}'`,
          status: 409,
          category: 'permanent',
          code: 'APPROVAL_ALREADY_RESOLVED',
          retriable: false,
        });
      }

      if (current.isExpired) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-expired',
          title: 'Approval request has expired',
          status: 409,
          category: 'permanent',
          code: 'APPROVAL_EXPIRED',
          retriable: false,
        });
      }

      if (current.actionDigest !== actionDigest) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-digest-mismatch',
          title: 'Approval actionDigest does not match current pending action',
          status: 409,
          category: 'security',
          code: 'APPROVAL_ACTION_DIGEST_MISMATCH',
          retriable: false,
        });
      }

      if (
        current.revision !== revision ||
        task.revision !== revision ||
        task.cancelIntent ||
        task.state === 'cancelled' ||
        task.state === 'cancel_requested'
      ) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-revision-mismatch',
          title: 'Approval revision does not match current pending revision',
          status: 409,
          category: 'permanent',
          code: 'APPROVAL_REVISION_MISMATCH',
          retriable: false,
        });
      }

      const updatedRows = await tx
        .update(approvals)
        .set({
          state: decision,
          approverId: actor.principalId,
        })
        .where(
          and(
            eq(approvals.id, approvalId),
            eq(approvals.taskId, task.id),
            eq(approvals.projectId, task.projectId),
            eq(approvals.revision, revision),
            eq(approvals.actionDigest, actionDigest),
            eq(approvals.state, 'pending'),
            sql`${approvals.expiresAt} > clock_timestamp()`,
            canDecideProjectApproval(task.projectId),
          ),
        )
        .returning();

      const updated = updatedRows[0];
      if (!updated) {
        throw new ProblemException({
          type: 'urn:agentic:problem:approval-conflict',
          title: 'Approval was resolved concurrently',
          status: 409,
          category: 'transient',
          code: 'APPROVAL_CONCURRENT_RESOLUTION',
          retriable: true,
        });
      }

      await tx.insert(auditEvents).values({
        id: randomUUID(),
        projectId: task.projectId,
        actorRef: actor.principalId,
        action: 'approval.resolved',
        correlationId,
        safeDetails: {
          approvalId: updated.id,
          taskId: updated.taskId,
          state: updated.state,
          revision: updated.revision,
        },
      });

      const response = mapApprovalSummary(updated);

      await tx.insert(idempotencyKeys).values({
        id: randomUUID(),
        scopeId: task.projectId,
        principalId: actor.principalId,
        operation: 'resolveApproval',
        idempotencyKey,
        requestDigest,
        state: 'completed',
        statusCode: 200,
        responseBody: response as unknown as Record<string, unknown>,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      return response;
    });

    this.logger.info(
      {
        event: 'approval.resolved',
        approvalId: resolved.id,
        taskId: resolved.taskId,
        state: resolved.state,
      },
      'Task approval resolved',
    );
    return resolved;
  }
}
