import 'reflect-metadata';
import type { EngDatabase } from '@agentic-management/database';
import { createLogger, type Logger } from '@agentic-management/observability';
import { Module, type OnModuleDestroy } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { API_LOGGER_TOKEN, AUTH_CONFIG_TOKEN, type JwtAuthConfig, JwtAuthGuard } from './auth.js';
import { ApprovalsController } from './controllers/approvals.controller.js';
import { ConsultationHttpController } from './controllers/consultation.controller.js';
import {
  CONSULTATION_CONTROLLER_TOKEN,
  OFFICE_AUTHORITY_TOKEN,
  OFFICE_COLLAB_TOKEN,
  SPATIAL_MEDIA_TOKEN,
  SYNC_INBOX_TOKEN,
  SYNC_OUTBOX_TOKEN,
} from './controllers/http-utils.js';
import { SelectiveSyncHttpController } from './controllers/selective-sync.controller.js';
import { SpatialMediaHttpController } from './controllers/spatial-media.controller.js';
import { TasksController } from './controllers/tasks.controller.js';
import { VirtualOfficeController } from './controllers/virtual-office.controller.js';
import { HumanAiConsultationController } from './human-ai-consultation.js';
import { ProblemExceptionFilter } from './problem.js';
import { SelectiveSyncInbox, SelectiveSyncOutbox } from './selective-sync.js';
import type { SpatialMediaController } from './spatial-media-controller.js';
import { VirtualOfficeCollaborationService } from './virtual-office-collaboration.js';
import { VirtualOfficeAuthority } from './virtual-office-gateway.js';
import { ENG_DB_TOKEN, WorkspacesController } from './workspaces.controller.js';

export interface CreateApiAppOptions {
  readonly db: EngDatabase;
  readonly auth: JwtAuthConfig;
  readonly logger?: Logger;
  readonly checkReadiness?: () => Promise<void>;
  readonly officeAuthority?: VirtualOfficeAuthority;
  readonly officeCollaboration?: VirtualOfficeCollaborationService;
  readonly spatialMedia?: SpatialMediaController | null;
  readonly consultation?: HumanAiConsultationController;
  readonly syncOutbox?: SelectiveSyncOutbox;
  readonly syncInbox?: SelectiveSyncInbox;
}

export async function createApiApp(options: CreateApiAppOptions): Promise<NestFastifyApplication> {
  const logger = options.logger ?? createLogger({ service: 'agentic-api' });
  const officeAuthority = options.officeAuthority ?? new VirtualOfficeAuthority();
  const officeCollaboration =
    options.officeCollaboration ?? new VirtualOfficeCollaborationService(officeAuthority);
  const ownsConsultation = !options.consultation;
  const consultation = options.consultation ?? new HumanAiConsultationController(officeAuthority);
  const spatialMedia = options.spatialMedia ?? null;
  const syncOutbox = options.syncOutbox ?? new SelectiveSyncOutbox();
  const syncInbox = options.syncInbox ?? new SelectiveSyncInbox();

  @Module({
    controllers: [
      WorkspacesController,
      TasksController,
      ApprovalsController,
      VirtualOfficeController,
      SpatialMediaHttpController,
      ConsultationHttpController,
      SelectiveSyncHttpController,
    ],
    providers: [
      { provide: ENG_DB_TOKEN, useValue: options.db },
      { provide: AUTH_CONFIG_TOKEN, useValue: options.auth },
      { provide: API_LOGGER_TOKEN, useValue: logger },
      { provide: OFFICE_AUTHORITY_TOKEN, useValue: officeAuthority },
      { provide: OFFICE_COLLAB_TOKEN, useValue: officeCollaboration },
      { provide: SPATIAL_MEDIA_TOKEN, useValue: spatialMedia },
      { provide: CONSULTATION_CONTROLLER_TOKEN, useValue: consultation },
      { provide: SYNC_OUTBOX_TOKEN, useValue: syncOutbox },
      { provide: SYNC_INBOX_TOKEN, useValue: syncInbox },
      JwtAuthGuard,
    ],
  })
  class ApiAppModule implements OnModuleDestroy {
    onModuleDestroy(): void {
      if (ownsConsultation) {
        consultation.dispose();
      }
    }
  }

  const app = await NestFactory.create<NestFastifyApplication>(ApiAppModule, new FastifyAdapter(), {
    logger: false,
  });
  app.useGlobalFilters(new ProblemExceptionFilter());
  if (options.checkReadiness) {
    const checkReadiness = options.checkReadiness;
    app
      .getHttpAdapter()
      .getInstance()
      .get('/v1/healthz', async (_request, reply) => {
        reply.header('cache-control', 'no-store');
        try {
          await checkReadiness();
          return { status: 'ok', service: 'agentic-core-api' };
        } catch {
          return reply.code(503).type('application/problem+json').send({
            type: 'urn:agentic:problem:api-unavailable',
            title: 'Core API database is unavailable',
            status: 503,
            category: 'transient',
            code: 'CORE_API_UNAVAILABLE',
            correlationId: crypto.randomUUID(),
            retriable: true,
          });
        }
      });
  }
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
