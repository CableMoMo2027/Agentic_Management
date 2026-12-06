import 'reflect-metadata';
import type { EngDatabase } from '@agentic-management/database';
import { createLogger, type Logger } from '@agentic-management/observability';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { API_LOGGER_TOKEN, AUTH_CONFIG_TOKEN, type JwtAuthConfig, JwtAuthGuard } from './auth.js';
import { ProblemExceptionFilter } from './problem.js';
import { ENG_DB_TOKEN, WorkspacesController } from './workspaces.controller.js';

export interface CreateApiAppOptions {
  readonly db: EngDatabase;
  readonly auth: JwtAuthConfig;
  readonly logger?: Logger;
}

export async function createApiApp(options: CreateApiAppOptions): Promise<NestFastifyApplication> {
  const logger = options.logger ?? createLogger({ service: 'agentic-api' });

  @Module({
    controllers: [WorkspacesController],
    providers: [
      { provide: ENG_DB_TOKEN, useValue: options.db },
      { provide: AUTH_CONFIG_TOKEN, useValue: options.auth },
      { provide: API_LOGGER_TOKEN, useValue: logger },
      JwtAuthGuard,
    ],
  })
  class ApiAppModule {}

  const app = await NestFactory.create<NestFastifyApplication>(ApiAppModule, new FastifyAdapter(), {
    logger: false,
  });
  app.useGlobalFilters(new ProblemExceptionFilter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
