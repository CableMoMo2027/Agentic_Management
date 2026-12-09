import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseServerEnv } from '@agentic-management/config';
import { createEngDb, createPgPool } from '@agentic-management/database';
import { createLogger, type Logger } from '@agentic-management/observability';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApiApp } from './app.js';
import { type JwtAuthConfig, verifyBearerJwt } from './auth.js';
import { HumanAiConsultationController } from './human-ai-consultation.js';
import { SelectiveSyncInbox, SelectiveSyncOutbox } from './selective-sync.js';
import { type LiveKitEndpointConfig, SpatialMediaController } from './spatial-media-controller.js';
import {
  attachOfficeCollaborationHandlers,
  VirtualOfficeCollaborationService,
} from './virtual-office-collaboration.js';
import {
  type RunningVirtualOfficeServer,
  startVirtualOfficeRealtimeServer,
  VirtualOfficeAuthority,
} from './virtual-office-gateway.js';

export interface ApiServerConfig {
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly auth: JwtAuthConfig;
  readonly enableVirtualOffice: boolean;
  readonly officePort: number;
  readonly liveKitConfig?: LiveKitEndpointConfig;
}

export interface RunningApiServer {
  readonly apiUrl: string;
  readonly officeUrl: string | null;
  readonly app: NestFastifyApplication;
  readonly officeServer: RunningVirtualOfficeServer | null;
  readonly close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', '::1', 'localhost']);

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}: must be an integer between 0 and 65535`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < 0 || value > 65535) {
    throw new Error(`Invalid ${name}: must be between 0 and 65535`);
  }
  return value;
}

/**
 * Parses and validates API server runtime configuration fail-closed.
 * Never supplies default plaintext database passwords or JWT signing secrets.
 */
export function parseApiServerConfig(env: Record<string, string | undefined>): ApiServerConfig {
  const serverEnv = parseServerEnv(env);
  const host = (env.API_HOST ?? '127.0.0.1').trim();
  const allowNonLoopback = env.ALLOW_NON_LOOPBACK === 'true';
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Fail-closed: API_HOST '${host}' is non-loopback; bind to 127.0.0.1 or set ALLOW_NON_LOOPBACK=true`,
    );
  }

  const port = parsePort(env.API_PORT, 4000, 'API_PORT');

  const databaseUrl = env.DATABASE_URL?.trim() ?? '';
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new Error('Fail-closed: DATABASE_URL must be set to a valid PostgreSQL connection URI');
  }

  const jwtSecretRaw = env.JWT_SECRET ?? '';
  const hmacSecret = new TextEncoder().encode(jwtSecretRaw);
  if (hmacSecret.byteLength < 32) {
    throw new Error('Fail-closed: JWT_SECRET must be set and at least 32 bytes long');
  }

  const issuer = env.JWT_ISSUER?.trim() ?? '';
  if (!issuer) {
    throw new Error('Fail-closed: JWT_ISSUER must be configured');
  }
  const audience = env.JWT_AUDIENCE?.trim() || 'authenticated';

  const enableVirtualOffice =
    env.ENABLE_VIRTUAL_OFFICE === 'true' ||
    (env.OFFICE_PORT !== undefined && env.OFFICE_PORT.trim() !== '');
  const officePort = parsePort(env.OFFICE_PORT, 4200, 'OFFICE_PORT');

  let liveKitConfig: LiveKitEndpointConfig | undefined;
  const lkMode = env.LIVEKIT_MODE?.trim();
  if (lkMode) {
    if (lkMode !== 'self_hosted' && lkMode !== 'cloud') {
      throw new Error("Invalid LIVEKIT_MODE: must be 'self_hosted' or 'cloud'");
    }
    const apiKey = env.LIVEKIT_API_KEY?.trim() ?? '';
    const apiSecret = env.LIVEKIT_API_SECRET?.trim() ?? '';
    if (!apiKey || !apiSecret) {
      throw new Error(
        'Fail-closed: LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required when LIVEKIT_MODE is set',
      );
    }
    liveKitConfig = {
      mode: lkMode,
      localOnly: env.LIVEKIT_LOCAL_ONLY !== 'false' && serverEnv.DEPLOYMENT_MODE === 'local',
      ...(env.LIVEKIT_SELF_HOSTED_URL ? { selfHostedUrl: env.LIVEKIT_SELF_HOSTED_URL.trim() } : {}),
      ...(env.LIVEKIT_CLOUD_URL ? { cloudUrl: env.LIVEKIT_CLOUD_URL.trim() } : {}),
      apiKey,
      apiSecret,
    };
  }

  return {
    host,
    port,
    databaseUrl,
    auth: {
      issuer,
      audience,
      hmacSecret,
    },
    enableVirtualOffice,
    officePort,
    ...(liveKitConfig ? { liveKitConfig } : {}),
  };
}

/**
 * Boots the NestJS Fastify API server and optional Socket.IO Virtual Office server
 * on loopback `127.0.0.1` with fail-closed PostgreSQL verification and graceful shutdown.
 */
export async function startApiServer(
  config: ApiServerConfig,
  options?: { readonly logger?: Logger },
): Promise<RunningApiServer> {
  const logger = options?.logger ?? createLogger({ service: 'agentic-api' });
  const pool = createPgPool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
  });
  const checkReadiness = async () => {
    await pool.query('SELECT 1');
  };

  try {
    await checkReadiness();
  } catch (err) {
    await pool.end().catch((closeErr) => {
      logger.error({ event: 'api.pg_pool_close_failed', err: closeErr }, 'Failed closing PG pool');
    });
    throw err;
  }

  const db = createEngDb(pool);
  const officeAuthority = new VirtualOfficeAuthority();
  const officeCollaboration = new VirtualOfficeCollaborationService(officeAuthority);
  const consultation = new HumanAiConsultationController(officeAuthority);
  const spatialMedia = config.liveKitConfig
    ? new SpatialMediaController({ authority: officeAuthority, config: config.liveKitConfig })
    : null;
  const syncOutbox = new SelectiveSyncOutbox();
  const syncInbox = new SelectiveSyncInbox();

  let app: NestFastifyApplication | null = null;
  let officeServer: RunningVirtualOfficeServer | null = null;

  try {
    app = await createApiApp({
      db,
      auth: config.auth,
      logger,
      checkReadiness,
      officeAuthority,
      officeCollaboration,
      spatialMedia,
      consultation,
      syncOutbox,
      syncInbox,
    });

    await app.listen(config.port, config.host);
    const addr = app.getHttpServer().address() as AddressInfo | string | null;
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to resolve bound HTTP address for API server');
    }
    const apiHost = config.host.includes(':') ? `[${config.host}]` : config.host;
    const apiUrl = `http://${apiHost}:${addr.port}`;

    if (config.enableVirtualOffice) {
      officeServer = await startVirtualOfficeRealtimeServer({
        authority: officeAuthority,
        port: config.officePort,
        verifySessionToken: async (token) => {
          try {
            const principal = await verifyBearerJwt(`Bearer ${token}`, config.auth);
            return { userId: principal.principalId };
          } catch {
            return null;
          }
        },
      });
      attachOfficeCollaborationHandlers({
        io: officeServer.io,
        authority: officeAuthority,
        collaboration: officeCollaboration,
      });
    }

    logger.info(
      {
        event: 'api.server_ready',
        apiUrl,
        officeUrl: officeServer?.url ?? null,
        spatialMediaEnabled: spatialMedia !== null,
      },
      'Agentic API server listening',
    );

    const startedApp = app;
    const startedOffice = officeServer;
    let closed = false;

    return {
      apiUrl,
      officeUrl: startedOffice?.url ?? null,
      app: startedApp,
      officeServer: startedOffice,
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        const errors: unknown[] = [];

        if (startedOffice) {
          try {
            await startedOffice.close();
          } catch (err) {
            errors.push(err);
            logger.error({ event: 'api.office_close_failed', err }, 'Failed closing office server');
          }
        }

        try {
          spatialMedia?.dispose();
          consultation.dispose();
        } catch (err) {
          errors.push(err);
          logger.error(
            { event: 'api.controller_dispose_failed', err },
            'Failed disposing controllers',
          );
        }

        try {
          await startedApp.close();
        } catch (err) {
          errors.push(err);
          logger.error({ event: 'api.http_close_failed', err }, 'Failed closing NestJS HTTP app');
        }

        try {
          await pool.end();
        } catch (err) {
          errors.push(err);
          logger.error(
            { event: 'api.pg_pool_close_failed', err },
            'Failed closing PostgreSQL pool',
          );
        }

        if (errors.length > 0) {
          throw new AggregateError(errors, 'Errors occurred during API server shutdown');
        }
      },
    };
  } catch (err) {
    if (officeServer) {
      await officeServer.close().catch((closeErr) => {
        logger.error({ event: 'api.office_cleanup_failed', err: closeErr }, 'Office cleanup error');
      });
    }
    spatialMedia?.dispose();
    consultation.dispose();
    if (app) {
      await app.close().catch((closeErr) => {
        logger.error({ event: 'api.app_cleanup_failed', err: closeErr }, 'App cleanup error');
      });
    }
    await pool.end().catch((closeErr) => {
      logger.error({ event: 'api.pool_cleanup_failed', err: closeErr }, 'Pool cleanup error');
    });
    throw err;
  }
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  return resolve(fileURLToPath(import.meta.url)) === resolve(entryArg);
}

if (isExecutedDirectly()) {
  const logger = createLogger({ service: 'agentic-api' });
  try {
    const config = parseApiServerConfig(process.env);
    const running = await startApiServer(config, { logger });

    let shuttingDown = false;
    const handleSignal = (signal: string): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      logger.info({ event: 'api.shutdown_signal', signal }, 'Shutting down API server');
      void running
        .close()
        .then(() => {
          process.exit(0);
        })
        .catch((err) => {
          logger.error({ event: 'api.shutdown_error', err }, 'API server shutdown failed');
          process.exit(1);
        });
    };

    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
  } catch (err) {
    logger.error({ event: 'api.boot_failed', err }, 'Failed to start Agentic API server');
    process.exit(1);
  }
}
