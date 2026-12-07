import { UuidSchema } from '@agentic-management/contracts';
import { type EngDatabase, eq, projects, withActorTransaction } from '@agentic-management/database';
import type { Logger } from '@agentic-management/observability';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  API_LOGGER_TOKEN,
  type AuthenticatedFastifyRequest,
  type AuthenticatedPrincipal,
  JwtAuthGuard,
} from '../auth.js';
import { ProblemException } from '../problem.js';
import {
  type AllowedStatusProjectionPayload,
  type InboxApplyResult,
  type SelectiveSyncInbox,
  type SelectiveSyncOutbox,
  type StoredStatusProjection,
  type SyncOutboxEvent,
  validateAllowlistedSyncPayload,
} from '../selective-sync.js';
import { ENG_DB_TOKEN } from '../workspaces.controller.js';
import {
  assertStrictObject,
  parseBoundedStringField,
  parseNonNegIntField,
  parsePaginationLimit,
  parsePosIntField,
  parseUuidParam,
  requirePrincipal,
  SYNC_INBOX_TOKEN,
  SYNC_OUTBOX_TOKEN,
} from './http-utils.js';

const ENQUEUE_OUTBOX_KEYS = new Set<string>([
  'eventId',
  'scopeId',
  'authorityEpoch',
  'sequence',
  'payload',
]);

const APPLY_INBOX_EVENT_KEYS = new Set<string>([
  'eventId',
  'scopeId',
  'streamPosition',
  'authorityEpoch',
  'sequence',
  'payload',
  'eventDigest',
]);

const APPLY_SNAPSHOT_KEYS = new Set<string>([
  'scopeId',
  'authorityEpoch',
  'sequence',
  'projections',
]);

@Controller('v1/sync')
@UseGuards(JwtAuthGuard)
export class SelectiveSyncHttpController {
  constructor(
    @Inject(ENG_DB_TOKEN) private readonly db: EngDatabase,
    @Inject(SYNC_OUTBOX_TOKEN) private readonly outbox: SelectiveSyncOutbox,
    @Inject(SYNC_INBOX_TOKEN) private readonly inbox: SelectiveSyncInbox,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  private async assertProjectAuthorized(
    actor: AuthenticatedPrincipal,
    projectId: string,
  ): Promise<void> {
    const parsedId = UuidSchema.safeParse(projectId);
    if (!parsedId.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Sync scope/projectId must be a valid UUID',
        status: 400,
        category: 'permanent',
        code: 'INVALID_PROJECT_ID',
        retriable: false,
      });
    }

    const found = await withActorTransaction(this.db, actor, async (tx) =>
      tx.select({ id: projects.id }).from(projects).where(eq(projects.id, parsedId.data)).limit(1),
    );

    if (found.length === 0) {
      throw new ProblemException({
        type: 'urn:agentic:problem:forbidden',
        title: 'Project not found or selective sync access denied',
        status: 403,
        category: 'security',
        code: 'PROJECT_ACCESS_DENIED',
        retriable: false,
      });
    }
  }

  @Post('outbox')
  @HttpCode(201)
  async enqueueOutboxEvent(
    @Req() req: AuthenticatedFastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<SyncOutboxEvent> {
    const actor = requirePrincipal(req);
    const body = assertStrictObject(
      rawBody,
      ENQUEUE_OUTBOX_KEYS,
      'SYNC_VALIDATION_FAILED',
      'Invalid selective sync outbox payload',
    );

    const scopeId = parseUuidParam(String(body.scopeId ?? ''), 'INVALID_SCOPE_ID', 'scopeId');
    const authorityEpoch = parsePosIntField(
      body.authorityEpoch,
      'authorityEpoch',
      'SYNC_VALIDATION_FAILED',
    );
    const sequence = parseNonNegIntField(body.sequence, 'sequence', 'SYNC_VALIDATION_FAILED');
    const eventId =
      body.eventId !== undefined
        ? parseBoundedStringField(body.eventId, 'eventId', 1, 128, 'SYNC_VALIDATION_FAILED')
        : undefined;

    // Enforce allowlist & private-data rejection BEFORE authorizing or storing
    const validatedPayload = validateAllowlistedSyncPayload(body.payload);
    await this.assertProjectAuthorized(actor, scopeId);
    if (validatedPayload.projectId !== scopeId) {
      await this.assertProjectAuthorized(actor, validatedPayload.projectId);
    }

    const row = this.outbox.enqueue({
      ...(eventId ? { eventId } : {}),
      scopeId,
      authorityEpoch,
      sequence,
      rawPayload: validatedPayload as unknown as Record<string, unknown>,
    });

    this.logger.info(
      {
        event: 'sync.outbox_enqueued',
        eventId: row.eventId,
        scopeId: row.scopeId,
        sequence: row.sequence,
      },
      'Allowlisted status projection enqueued for selective sync',
    );
    return row;
  }

  @Get('outbox/:scopeId')
  async drainOutbox(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('scopeId') rawScopeId: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ items: readonly SyncOutboxEvent[] }> {
    const actor = requirePrincipal(req);
    const scopeId = parseUuidParam(rawScopeId, 'INVALID_SCOPE_ID', 'scopeId');
    const limit = parsePaginationLimit(rawLimit, 50);

    await this.assertProjectAuthorized(actor, scopeId);
    return {
      items: this.outbox.drainUnpublished(scopeId, Date.now(), limit),
    };
  }

  @Post('inbox/events')
  @HttpCode(200)
  async applyInboxEvent(
    @Req() req: AuthenticatedFastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<InboxApplyResult> {
    const actor = requirePrincipal(req);
    const body = assertStrictObject(
      rawBody,
      APPLY_INBOX_EVENT_KEYS,
      'SYNC_VALIDATION_FAILED',
      'Invalid selective sync inbox event payload',
    );

    const eventId = parseBoundedStringField(
      body.eventId,
      'eventId',
      1,
      128,
      'SYNC_VALIDATION_FAILED',
    );
    const scopeId = parseUuidParam(String(body.scopeId ?? ''), 'INVALID_SCOPE_ID', 'scopeId');
    const authorityEpoch = parsePosIntField(
      body.authorityEpoch,
      'authorityEpoch',
      'SYNC_VALIDATION_FAILED',
    );
    const sequence = parseNonNegIntField(body.sequence, 'sequence', 'SYNC_VALIDATION_FAILED');
    const streamPosition =
      body.streamPosition !== undefined
        ? parsePosIntField(body.streamPosition, 'streamPosition', 'SYNC_VALIDATION_FAILED')
        : sequence;
    const eventDigest = parseBoundedStringField(
      body.eventDigest,
      'eventDigest',
      1,
      128,
      'SYNC_VALIDATION_FAILED',
    );

    const validatedPayload = validateAllowlistedSyncPayload(body.payload);
    await this.assertProjectAuthorized(actor, scopeId);
    if (validatedPayload.projectId !== scopeId) {
      await this.assertProjectAuthorized(actor, validatedPayload.projectId);
    }

    const event: SyncOutboxEvent = {
      eventId,
      scopeId,
      streamPosition,
      authorityEpoch,
      sequence,
      payload: validatedPayload,
      eventDigest,
      publishedAt: null,
      retryCount: 0,
      nextAttemptAtMs: 0,
      deadLettered: false,
    };

    return this.inbox.applyIncomingEvent(event);
  }

  @Post('inbox/snapshot')
  @HttpCode(200)
  async applyInboxSnapshot(
    @Req() req: AuthenticatedFastifyRequest,
    @Body() rawBody: unknown,
  ): Promise<{
    readonly scopeId: string;
    readonly authorityEpoch: number;
    readonly sequence: number;
    readonly appliedCount: number;
  }> {
    const actor = requirePrincipal(req);
    const body = assertStrictObject(
      rawBody,
      APPLY_SNAPSHOT_KEYS,
      'SYNC_VALIDATION_FAILED',
      'Invalid selective sync snapshot payload',
    );

    const scopeId = parseUuidParam(String(body.scopeId ?? ''), 'INVALID_SCOPE_ID', 'scopeId');
    const authorityEpoch = parsePosIntField(
      body.authorityEpoch,
      'authorityEpoch',
      'SYNC_VALIDATION_FAILED',
    );
    const sequence = parseNonNegIntField(body.sequence, 'sequence', 'SYNC_VALIDATION_FAILED');

    if (!Array.isArray(body.projections) || body.projections.length > 100) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Field projections must be an array of at most 100 allowlisted projections',
        status: 400,
        category: 'permanent',
        code: 'SYNC_VALIDATION_FAILED',
        retriable: false,
      });
    }

    await this.assertProjectAuthorized(actor, scopeId);
    const validated: AllowedStatusProjectionPayload[] = [];
    for (const entry of body.projections) {
      const safe = validateAllowlistedSyncPayload(entry);
      if (safe.projectId !== scopeId) {
        await this.assertProjectAuthorized(actor, safe.projectId);
      }
      validated.push(safe);
    }

    this.inbox.applyAuthorizedSnapshot({
      scopeId,
      authorityEpoch,
      sequence,
      projections: validated,
    });

    return {
      scopeId,
      authorityEpoch,
      sequence,
      appliedCount: validated.length,
    };
  }

  @Get('projections/:projectId/:aggregateId')
  async getProjection(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('projectId') rawProjectId: string,
    @Param('aggregateId') rawAggregateId: string,
  ): Promise<StoredStatusProjection> {
    const actor = requirePrincipal(req);
    const projectId = parseUuidParam(rawProjectId, 'INVALID_PROJECT_ID', 'projectId');
    const aggregateId = parseBoundedStringField(
      rawAggregateId,
      'aggregateId',
      1,
      128,
      'INVALID_AGGREGATE_ID',
    );

    await this.assertProjectAuthorized(actor, projectId);
    const projection = this.inbox.getProjection(projectId, aggregateId);
    if (!projection) {
      throw new ProblemException({
        type: 'urn:agentic:problem:projection-not-found',
        title: 'Status projection not found',
        status: 404,
        category: 'permanent',
        code: 'PROJECTION_NOT_FOUND',
        retriable: false,
      });
    }
    return projection;
  }

  @Post('scopes/:scopeId/revoke')
  @HttpCode(200)
  async revokeSyncScope(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('scopeId') rawScopeId: string,
  ): Promise<{ readonly scopeId: string; readonly revoked: true }> {
    const actor = requirePrincipal(req);
    const scopeId = parseUuidParam(rawScopeId, 'INVALID_SCOPE_ID', 'scopeId');
    await this.assertProjectAuthorized(actor, scopeId);

    this.inbox.revokeScope(scopeId);
    this.logger.info({ event: 'sync.scope_revoked', scopeId }, 'Selective sync scope revoked');
    return { scopeId, revoked: true };
  }
}
