import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CreateTaskRequestSchema,
  IdempotencyKeySchema,
  ProblemSchema,
  SubmitCommandRequestSchema,
  UuidSchema,
} from '@agentic-management/contracts';
import type { DbActorContext, EngDatabase } from '@agentic-management/database';
import { createLogger, type Logger } from '@agentic-management/observability';
import { verifyDeviceGrant } from './device-trust.js';
import {
  createDurableTask,
  getDurableCommand,
  listDurableTasks,
  submitDurableCommand,
} from './durable-store.js';
import { RunnerProblemError } from './errors.js';

export interface LocalRunnerServerOptions {
  readonly db: EngDatabase;
  readonly allowedOrigins: readonly string[];
  readonly verifyBearer: (authorizationHeader: string | undefined) => Promise<DbActorContext>;
  readonly logger?: Logger;
}

export interface RunningLocalRunnerServer {
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendProblem(res: ServerResponse, err: RunnerProblemError): void {
  const payload = JSON.stringify(err.problem);
  res.writeHead(err.problem.status, {
    'content-type': 'application/problem+json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:payload-too-large',
        title: 'Request body exceeds local runner limit',
        status: 413,
        category: 'permanent',
        code: 'PAYLOAD_TOO_LARGE',
        retriable: false,
      });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-json',
      title: 'Malformed JSON body',
      status: 400,
      category: 'permanent',
      code: 'INVALID_JSON',
      retriable: false,
    });
  }
}

/**
 * Starts the local runner HTTP server strictly bound to loopback (`127.0.0.1`)
 * with SEC-14 (TH-17) protections:
 * - Strict `Host` allowlist rejecting DNS rebinding (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`)
 * - Strict `Origin` allowlist rejecting cross-origin browser CSRF
 * - Rejects cookie-only ambient auth; requires explicit `Authorization: Bearer` + `X-Device-Grant`
 */
export async function startLocalRunnerServer(
  options: LocalRunnerServerOptions,
): Promise<RunningLocalRunnerServer> {
  const logger = options.logger ?? createLogger({ service: 'agentic-runner-http' });
  const allowedOriginSet = new Set(options.allowedOrigins);
  let boundPort = 0;

  const server = createServer(async (req, res) => {
    try {
      // 1. SEC-14 Host header allowlist (blocks DNS rebinding)
      const hostHeader = req.headers.host?.toLowerCase();
      const allowedHosts = new Set([
        `127.0.0.1:${boundPort}`,
        `localhost:${boundPort}`,
        `[::1]:${boundPort}`,
      ]);
      if (!hostHeader || !allowedHosts.has(hostHeader)) {
        logger.warn(
          { event: 'runner.host_rejected', host: hostHeader },
          'Rejected disallowed Host header',
        );
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:host-not-allowed',
          title: 'Host header is not on the loopback allowlist',
          status: 403,
          category: 'security',
          code: 'HOST_NOT_ALLOWED',
          retriable: false,
        });
      }

      // 2. SEC-14 Origin header allowlist (blocks cross-origin CSRF)
      const originHeader = req.headers.origin;
      if (originHeader !== undefined && !allowedOriginSet.has(originHeader)) {
        logger.warn(
          { event: 'runner.origin_rejected', origin: originHeader },
          'Rejected disallowed Origin header',
        );
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:origin-not-allowed',
          title: 'Origin header is not on the local runner allowlist',
          status: 403,
          category: 'security',
          code: 'ORIGIN_NOT_ALLOWED',
          retriable: false,
        });
      }

      // 3. SEC-01 + SEC-14 Explicit bearer auth + Ed25519 device grant (never cookie-only)
      let actor: DbActorContext;
      try {
        actor = await options.verifyBearer(req.headers.authorization);
      } catch (err) {
        logger.warn(
          {
            event: 'runner.auth_denied',
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
          },
          'Rejected unauthorized local runner request',
        );
        if (err instanceof RunnerProblemError) {
          throw err;
        }
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:unauthorized',
          title: 'Authentication required',
          status: 401,
          category: 'security',
          code: 'AUTH_INVALID_TOKEN',
          retriable: false,
        });
      }

      const rawGrant = req.headers['x-device-grant'];
      const grantHeader = Array.isArray(rawGrant) ? rawGrant[0] : rawGrant;
      let grant: Awaited<ReturnType<typeof verifyDeviceGrant>>;
      try {
        grant = await verifyDeviceGrant(options.db, actor, grantHeader, 'runner:local');
      } catch (err) {
        logger.warn(
          {
            event: 'runner.device_denied',
            token: grantHeader,
            actorId: actor.principalId,
          },
          'Rejected untrusted local device grant',
        );
        throw err;
      }

      const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      // Route: GET/POST /v1/projects/:projectId/tasks
      const projectTasksMatch = /^\/v1\/projects\/([^/]+)\/tasks$/.exec(pathname);
      if (projectTasksMatch?.[1]) {
        const projectId = UuidSchema.safeParse(projectTasksMatch[1]);
        if (!projectId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid projectId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_PROJECT_ID',
            retriable: false,
          });
        }
        if (method === 'GET') {
          const items = await listDurableTasks(options.db, actor, projectId.data);
          sendJson(res, 200, { items, nextCursor: null });
          return;
        }
        if (method === 'POST') {
          const body = CreateTaskRequestSchema.safeParse(await readJsonBody(req));
          if (!body.success) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:validation-error',
              title: 'Invalid task payload',
              status: 400,
              category: 'permanent',
              code: 'TASK_VALIDATION_FAILED',
              retriable: false,
            });
          }
          const created = await createDurableTask(options.db, actor, projectId.data, body.data);
          sendJson(res, 201, created);
          return;
        }
      }

      // Route: POST /v1/runners/:runnerId/commands
      const submitCmdMatch = /^\/v1\/runners\/([^/]+)\/commands$/.exec(pathname);
      if (submitCmdMatch?.[1] && method === 'POST') {
        const runnerId = UuidSchema.safeParse(submitCmdMatch[1]);
        if (!runnerId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid runnerId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_RUNNER_ID',
            retriable: false,
          });
        }
        if (runnerId.data !== grant.deviceId) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:runner-mismatch',
            title: 'Authenticated device grant does not match target runnerId',
            status: 403,
            category: 'security',
            code: 'RUNNER_ID_MISMATCH',
            retriable: false,
          });
        }
        const rawKey = req.headers['idempotency-key'];
        const keyParsed = IdempotencyKeySchema.safeParse(
          Array.isArray(rawKey) ? rawKey[0] : rawKey,
        );
        if (!keyParsed.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:invalid-idempotency-key',
            title: 'Missing or invalid Idempotency-Key header',
            status: 400,
            category: 'permanent',
            code: 'IDEMPOTENCY_KEY_INVALID',
            retriable: false,
          });
        }
        const bodyParsed = SubmitCommandRequestSchema.safeParse(await readJsonBody(req));
        if (!bodyParsed.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid command payload',
            status: 400,
            category: 'permanent',
            code: 'COMMAND_VALIDATION_FAILED',
            retriable: false,
          });
        }
        const receipt = await submitDurableCommand(
          options.db,
          actor,
          grant.deviceId,
          keyParsed.data,
          bodyParsed.data,
        );
        sendJson(res, 202, receipt);
        return;
      }

      // Route: GET /v1/runners/:runnerId/commands/:commandId
      const getCmdMatch = /^\/v1\/runners\/([^/]+)\/commands\/([^/]+)$/.exec(pathname);
      if (getCmdMatch?.[1] && getCmdMatch[2] && method === 'GET') {
        const runnerId = UuidSchema.safeParse(getCmdMatch[1]);
        if (!runnerId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid runnerId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_RUNNER_ID',
            retriable: false,
          });
        }
        if (runnerId.data !== grant.deviceId) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:runner-mismatch',
            title: 'Authenticated device grant does not match target runnerId',
            status: 403,
            category: 'security',
            code: 'RUNNER_ID_MISMATCH',
            retriable: false,
          });
        }
        const commandId = UuidSchema.safeParse(getCmdMatch[2]);
        if (!commandId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid commandId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_COMMAND_ID',
            retriable: false,
          });
        }
        const receipt = await getDurableCommand(options.db, actor, commandId.data);
        if (!receipt) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:not-found',
            title: 'Command not found',
            status: 404,
            category: 'permanent',
            code: 'COMMAND_NOT_FOUND',
            retriable: false,
          });
        }
        sendJson(res, 200, receipt);
        return;
      }

      throw new RunnerProblemError({
        type: 'urn:agentic:problem:not-found',
        title: 'Route not found',
        status: 404,
        category: 'permanent',
        code: 'ROUTE_NOT_FOUND',
        retriable: false,
      });
    } catch (err) {
      if (err instanceof RunnerProblemError) {
        sendProblem(res, err);
        return;
      }
      logger.error({ err }, 'Unhandled local runner error');
      const fallback = ProblemSchema.parse({
        type: 'urn:agentic:problem:internal-error',
        title: 'Internal runner error',
        status: 500,
        category: 'transient',
        code: 'RUNNER_INTERNAL_ERROR',
        correlationId: randomUUID(),
        retriable: true,
      });
      res.writeHead(500, { 'content-type': 'application/problem+json' });
      res.end(JSON.stringify(fallback));
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback runner HTTP server');
  }
  boundPort = addr.port;

  return {
    server,
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
