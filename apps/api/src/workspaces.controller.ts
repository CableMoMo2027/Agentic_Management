import { createHash, randomUUID } from 'node:crypto';
import {
  CreateProjectRequestSchema,
  CreateWorkspaceRequestSchema,
  IdempotencyKeySchema,
  type ProjectSummary,
  ProjectSummarySchema,
  UuidSchema,
  type WorkspaceSummary,
  WorkspaceSummarySchema,
} from '@agentic-management/contracts';
import {
  and,
  asc,
  auditEvents,
  type EngDatabase,
  eq,
  idempotencyKeys,
  principals,
  projectMembers,
  projects,
  withActorTransaction,
  workspaceMembers,
  workspaces,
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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  API_LOGGER_TOKEN,
  type AuthenticatedFastifyRequest,
  type AuthenticatedPrincipal,
  JwtAuthGuard,
} from './auth.js';
import { ProblemException } from './problem.js';

export const ENG_DB_TOKEN = Symbol('ENG_DB_TOKEN');

const WORKSPACE_CREATE_SCOPE = '00000000-0000-4000-8000-000000000001';

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function requirePrincipal(req: AuthenticatedFastifyRequest): AuthenticatedPrincipal {
  if (!req.principal) {
    throw new ProblemException({
      type: 'urn:agentic:problem:unauthorized',
      title: 'Authentication required',
      status: 401,
      category: 'security',
      code: 'AUTH_MISSING_PRINCIPAL',
      retriable: false,
    });
  }
  return req.principal;
}

function requireIdempotencyKey(raw: string | undefined): string {
  const parsed = IdempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-idempotency-key',
      title: 'Missing or invalid Idempotency-Key header',
      status: 400,
      category: 'permanent',
      code: 'IDEMPOTENCY_KEY_INVALID',
      retriable: false,
    });
  }
  return parsed.data;
}

@Controller('v1')
@UseGuards(JwtAuthGuard)
export class WorkspacesController {
  constructor(
    @Inject(ENG_DB_TOKEN) private readonly db: EngDatabase,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  @Get('workspaces')
  async listWorkspaces(
    @Req() req: AuthenticatedFastifyRequest,
  ): Promise<{ items: WorkspaceSummary[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const rows = await withActorTransaction(this.db, actor, async (tx) =>
      tx.select().from(workspaces).orderBy(asc(workspaces.createdAt), asc(workspaces.id)),
    );

    return {
      items: rows.map((row) =>
        WorkspaceSummarySchema.parse({
          id: row.id,
          ownerId: row.ownerId,
          kind: row.kind,
          name: row.name,
          createdAt: row.createdAt.toISOString(),
        }),
      ),
      nextCursor: null,
    };
  }

  @Post('workspaces')
  @HttpCode(201)
  async createWorkspace(
    @Req() req: AuthenticatedFastifyRequest,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<WorkspaceSummary> {
    const actor = requirePrincipal(req);
    const idempotencyKey = requireIdempotencyKey(rawIdempotencyKey);
    const bodyResult = CreateWorkspaceRequestSchema.safeParse(rawBody);
    if (!bodyResult.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid workspace payload',
        status: 400,
        category: 'permanent',
        code: 'WORKSPACE_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const requestDigest = sha256Hex(bodyResult.data);
    const created = await withActorTransaction(this.db, actor, async (tx) => {
      // Ensure authenticated human principal exists (self-insert enforced by RLS)
      await tx
        .insert(principals)
        .values({
          id: actor.principalId,
          issuer: actor.issuer,
          subject: actor.subject,
          actorKind: 'human',
        })
        .onConflictDoNothing();

      // Check scoped idempotency record
      const existing = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.scopeId, WORKSPACE_CREATE_SCOPE),
            eq(idempotencyKeys.principalId, actor.principalId),
            eq(idempotencyKeys.operation, 'createWorkspace'),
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
          return WorkspaceSummarySchema.parse(prior.responseBody);
        }
        throw new ProblemException({
          type: 'urn:agentic:problem:idempotency-in-flight',
          title: 'Request with this Idempotency-Key is already in progress',
          status: 409,
          category: 'transient',
          code: 'IDEMPOTENCY_IN_FLIGHT',
          retriable: true,
        });
      }

      const workspaceId = randomUUID();
      const insertedRows = await tx
        .insert(workspaces)
        .values({
          id: workspaceId,
          ownerId: actor.principalId,
          kind: bodyResult.data.kind,
          name: bodyResult.data.name,
        })
        .returning();

      const ws = insertedRows[0];
      if (!ws) {
        throw new Error('Failed to insert workspace');
      }

      await tx.insert(workspaceMembers).values({
        id: randomUUID(),
        workspaceId: ws.id,
        principalId: actor.principalId,
        role: 'owner',
      });

      const response = WorkspaceSummarySchema.parse({
        id: ws.id,
        ownerId: ws.ownerId,
        kind: ws.kind,
        name: ws.name,
        createdAt: ws.createdAt.toISOString(),
      });

      await tx.insert(idempotencyKeys).values({
        id: randomUUID(),
        scopeId: WORKSPACE_CREATE_SCOPE,
        principalId: actor.principalId,
        operation: 'createWorkspace',
        idempotencyKey,
        requestDigest,
        state: 'completed',
        statusCode: 201,
        responseBody: response,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      return response;
    });

    this.logger.info(
      { event: 'workspace.created', workspaceId: created.id, actorId: actor.principalId },
      'Workspace created',
    );
    return created;
  }

  @Get('workspaces/:workspaceId/projects')
  async listProjects(
    @Req() req: AuthenticatedFastifyRequest,
    @Param('workspaceId') rawWorkspaceId: string,
  ): Promise<{ items: ProjectSummary[]; nextCursor: string | null }> {
    const actor = requirePrincipal(req);
    const parsedId = UuidSchema.safeParse(rawWorkspaceId);
    if (!parsedId.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid workspaceId parameter',
        status: 400,
        category: 'permanent',
        code: 'INVALID_WORKSPACE_ID',
        retriable: false,
      });
    }

    const rows = await withActorTransaction(this.db, actor, async (tx) => {
      const wsRows = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, parsedId.data))
        .limit(1);

      if (wsRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Workspace not found or access denied',
          status: 403,
          category: 'security',
          code: 'WORKSPACE_ACCESS_DENIED',
          retriable: false,
        });
      }

      return tx
        .select()
        .from(projects)
        .where(eq(projects.workspaceId, parsedId.data))
        .orderBy(asc(projects.createdAt), asc(projects.id));
    });

    return {
      items: rows.map((row) =>
        ProjectSummarySchema.parse({
          id: row.id,
          workspaceId: row.workspaceId,
          name: row.name,
          hasRepository: row.repoRef !== null,
          revision: row.revision,
          createdAt: row.createdAt.toISOString(),
        }),
      ),
      nextCursor: null,
    };
  }

  @Post('projects')
  @HttpCode(201)
  async createProject(
    @Req() req: AuthenticatedFastifyRequest,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ): Promise<ProjectSummary> {
    const actor = requirePrincipal(req);
    const idempotencyKey = requireIdempotencyKey(rawIdempotencyKey);
    const bodyResult = CreateProjectRequestSchema.safeParse(rawBody);
    if (!bodyResult.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: 'Invalid project payload',
        status: 400,
        category: 'permanent',
        code: 'PROJECT_VALIDATION_FAILED',
        retriable: false,
      });
    }

    const requestDigest = sha256Hex(bodyResult.data);
    const correlationId = randomUUID();

    const created = await withActorTransaction(this.db, actor, async (tx) => {
      // Backend authorization + RLS check: caller must own target workspace to create projects
      const wsRows = await tx
        .select({ id: workspaces.id, ownerId: workspaces.ownerId })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, bodyResult.data.workspaceId),
            eq(workspaces.ownerId, actor.principalId),
          ),
        )
        .limit(1);

      if (wsRows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:forbidden',
          title: 'Workspace not found or owner authorization required',
          status: 403,
          category: 'security',
          code: 'WORKSPACE_ACCESS_DENIED',
          retriable: false,
        });
      }

      const existing = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.scopeId, bodyResult.data.workspaceId),
            eq(idempotencyKeys.principalId, actor.principalId),
            eq(idempotencyKeys.operation, 'createProject'),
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
          return ProjectSummarySchema.parse(prior.responseBody);
        }
        throw new ProblemException({
          type: 'urn:agentic:problem:idempotency-in-flight',
          title: 'Request with this Idempotency-Key is already in progress',
          status: 409,
          category: 'transient',
          code: 'IDEMPOTENCY_IN_FLIGHT',
          retriable: true,
        });
      }

      const projectId = randomUUID();
      const insertedRows = await tx
        .insert(projects)
        .values({
          id: projectId,
          workspaceId: bodyResult.data.workspaceId,
          name: bodyResult.data.name,
          repoRef: null,
        })
        .returning();

      const proj = insertedRows[0];
      if (!proj) {
        throw new Error('Failed to insert project');
      }

      await tx.insert(projectMembers).values({
        id: randomUUID(),
        projectId: proj.id,
        principalId: actor.principalId,
        permission: 'owner',
      });

      await tx.insert(auditEvents).values({
        id: randomUUID(),
        projectId: proj.id,
        actorRef: actor.principalId,
        action: 'project.created',
        correlationId,
        safeDetails: {
          workspaceId: proj.workspaceId,
          hasRepository: false,
        },
      });

      const response = ProjectSummarySchema.parse({
        id: proj.id,
        workspaceId: proj.workspaceId,
        name: proj.name,
        hasRepository: proj.repoRef !== null,
        revision: proj.revision,
        createdAt: proj.createdAt.toISOString(),
      });

      await tx.insert(idempotencyKeys).values({
        id: randomUUID(),
        scopeId: bodyResult.data.workspaceId,
        principalId: actor.principalId,
        operation: 'createProject',
        idempotencyKey,
        requestDigest,
        state: 'completed',
        statusCode: 201,
        responseBody: response,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      return response;
    });

    this.logger.info(
      { event: 'project.created', projectId: created.id, workspaceId: created.workspaceId },
      'Project created',
    );
    return created;
  }
}
