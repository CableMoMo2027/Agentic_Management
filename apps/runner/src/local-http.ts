import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PtyAckRequestSchema } from '@agentic-management/config';
import {
  BindLocalRepositorySchema,
  CreateTaskRequestSchema,
  IdempotencyKeySchema,
  LocalApprovalDecisionSchema,
  LocalExecutionRequestSchema,
  LocalOfficeActivityVersionSchema,
  ProblemSchema,
  SubmitCommandRequestSchema,
  UuidSchema,
} from '@agentic-management/contracts';
import type { DbActorContext, EngDatabase } from '@agentic-management/database';
import { createLogger, type Logger } from '@agentic-management/observability';
import { decideHumanApproval, listLocalApprovalInbox } from './delivery-workflow.js';
import { verifyDeviceGrant } from './device-trust.js';
import {
  createDurableTask,
  getDurableCommand,
  listDurableTasks,
  submitDurableCommand,
} from './durable-store.js';
import { RunnerProblemError } from './errors.js';
import {
  getScopedWorktreeDiff,
  listScopedWorktreeTree,
  readScopedWorktreeFile,
  saveScopedWorktreeFile,
} from './local-editor-api.js';
import {
  getTaskQualityReport,
  type PtyInteractiveGrant,
  type PtyTransportMode,
  ScopedPtySessionManager,
} from './local-pty-session.js';
import {
  LocalRepositoryExecution,
  type LocalRepositoryExecutionOptions,
} from './local-repository-execution.js';
import { type LocalExecutionFixtureOptions, LocalTaskExecution } from './local-task-execution.js';

export interface LocalRunnerServerOptions {
  readonly db: EngDatabase;
  readonly port?: number;
  readonly allowedOrigins: readonly string[];
  readonly verifyBearer: (authorizationHeader: string | undefined) => Promise<DbActorContext>;
  readonly executionFixture?: LocalExecutionFixtureOptions;
  readonly executionRepositories?: LocalRepositoryExecutionOptions;
  readonly resolveTaskWorktree?: (taskId: string, actor: DbActorContext) => Promise<string | null>;
  /** Server-side PTY interactive grant resolver (never trusted from client request body). */
  readonly resolvePtyGrant?: (
    taskId: string,
    actor: DbActorContext,
  ) => Promise<PtyInteractiveGrant | null>;
  /** Server-side remote E2EE transport verifier (defaults to false / fail-closed). */
  readonly verifyRemoteE2ee?: (req: IncomingMessage, actor: DbActorContext) => Promise<boolean>;
  readonly logger?: Logger;
}

export interface RunningLocalRunnerServer {
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_EDITOR_FILE_BODY_BYTES = 640 * 1024;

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

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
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
  const ptyManager = new ScopedPtySessionManager();
  const execution = options.executionFixture
    ? new LocalTaskExecution(options.db, options.executionFixture, logger)
    : null;
  const repositories = options.executionRepositories
    ? new LocalRepositoryExecution(options.db, options.executionRepositories, logger)
    : null;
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

      // 2. SEC-14 Origin header allowlist (blocks cross-origin CSRF) + strict CORS headers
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
      if (originHeader !== undefined) {
        res.setHeader('access-control-allow-origin', originHeader);
        res.setHeader('vary', 'Origin');
      }

      // Handle CORS preflight after Host & Origin allowlist checks (never returns '*')
      if ((req.method ?? 'GET') === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
          'access-control-allow-headers':
            'Authorization, Content-Type, Idempotency-Key, X-Device-Grant',
          'access-control-max-age': '600',
        });
        res.end();
        return;
      }

      // Loopback health probe (after SEC-14 Host & Origin validation; exposes no private workspace data)
      if ((req.method ?? 'GET') === 'GET' && req.url === '/v1/healthz') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'agentic-local-runner',
          browserIndependent: true,
        });
        return;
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

      const repositoryMatch = /^\/v1\/projects\/([^/]+)\/repository$/.exec(pathname);
      if (repositoryMatch && (method === 'GET' || method === 'PUT')) {
        res.setHeader('cache-control', 'no-store');
        const projectId = UuidSchema.safeParse(repositoryMatch[1]);
        if (repositories && projectId.success) {
          const binding =
            method === 'PUT' ? BindLocalRepositorySchema.safeParse(await readJsonBody(req)) : null;
          if (binding && !binding.success) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:invalid-repository-binding',
              title: 'A registered repository ID is required',
              status: 400,
              category: 'permanent',
              code: 'INVALID_REPOSITORY_BINDING',
              retriable: false,
            });
          }
          sendJson(
            res,
            200,
            await repositories.selection(actor, projectId.data, binding?.data.repositoryId),
          );
          return;
        }
      }

      const officeMatch = /^\/v1\/projects\/([^/]+)\/office-activity$/.exec(pathname);
      if (officeMatch && method === 'GET') {
        res.setHeader('cache-control', 'no-store');
        const projectId = UuidSchema.safeParse(officeMatch[1]);
        const executor =
          projectId.success &&
          (execution?.accepts(projectId.data)
            ? execution
            : await repositories?.executor(actor, projectId.data));
        if (!projectId.success || !executor) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:execution-unavailable',
            title: 'Local execution is unavailable for this project',
            status: 404,
            category: 'security',
            code: 'EXECUTION_UNAVAILABLE',
            retriable: false,
          });
        }
        const after = LocalOfficeActivityVersionSchema.safeParse(url.searchParams.get('after'));
        const generation = executor.officeActivityGeneration;
        let snapshot = await executor.officeActivity(actor);
        if (after.success && snapshot.version === after.data) {
          const closed = new AbortController();
          const cancelWait = () => closed.abort();
          res.once('close', cancelWait);
          if (res.destroyed) cancelWait();
          try {
            await executor.waitForOfficeActivity(generation, closed.signal);
          } finally {
            res.off('close', cancelWait);
          }
          if (closed.signal.aborted) return;
          const current = await options.verifyBearer(req.headers.authorization).catch(() => null);
          if (current?.principalId !== actor.principalId || current.issuer !== actor.issuer) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:unauthorized',
              title: 'Authentication required',
              status: 401,
              category: 'security',
              code: 'AUTH_INVALID_TOKEN',
              retriable: false,
            });
          }
          await verifyDeviceGrant(options.db, actor, grantHeader, 'runner:local');
          if (!execution?.accepts(projectId.data))
            await repositories?.executor(actor, projectId.data);
          snapshot = await executor.officeActivity(actor);
        }
        if (!res.destroyed) sendJson(res, 200, snapshot);
        return;
      }

      const executionMatch = /^\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/execution(\/diff)?$/.exec(
        pathname,
      );
      if (executionMatch && (method === 'GET' || (method === 'POST' && !executionMatch[3]))) {
        res.setHeader('cache-control', 'no-store');
        const projectId = UuidSchema.safeParse(executionMatch[1]);
        const taskId = UuidSchema.safeParse(executionMatch[2]);
        const executor =
          projectId.success &&
          (execution?.accepts(projectId.data)
            ? execution
            : await repositories?.executor(actor, projectId.data));
        if (!taskId.success || !executor) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:execution-unavailable',
            title: 'Local execution is unavailable for this project',
            status: 404,
            category: 'security',
            code: 'EXECUTION_UNAVAILABLE',
            retriable: false,
          });
        }
        if (method === 'GET') {
          sendJson(
            res,
            200,
            executionMatch[3]
              ? await executor.diff(actor, taskId.data)
              : await executor.status(actor, taskId.data),
          );
          return;
        }
        const input = LocalExecutionRequestSchema.safeParse(await readJsonBody(req));
        const key = IdempotencyKeySchema.safeParse(req.headers['idempotency-key']);
        if (!input.success || !key.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:invalid-execution-request',
            title: 'Execution requires an action, revision and idempotency key',
            status: 400,
            category: 'permanent',
            code: 'INVALID_EXECUTION_REQUEST',
            retriable: false,
          });
        }
        const assertAuthority = async () => {
          const currentActor = await options.verifyBearer(req.headers.authorization);
          if (
            currentActor.principalId !== actor.principalId ||
            currentActor.issuer !== actor.issuer ||
            Date.now() >= grant.exp * 1000
          )
            throw new Error('Local execution grant expired or changed');
        };
        const receipt = await executor.submit(
          actor,
          grant.deviceId,
          taskId.data,
          key.data,
          input.data,
          assertAuthority,
        );
        sendJson(res, 202, receipt);
        return;
      }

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

      // Route: P04-01 Scoped local editor & diff endpoints
      // GET  /v1/runner/tasks/:taskId/tree
      // GET  /v1/runner/tasks/:taskId/file?path=<relPath>
      // PUT  /v1/runner/tasks/:taskId/file
      // GET  /v1/runner/tasks/:taskId/diff
      const editorMatch = /^\/v1\/runner\/tasks\/([^/]+)\/(tree|file|diff)$/.exec(pathname);
      if (editorMatch?.[1] && editorMatch[2]) {
        const taskId = UuidSchema.safeParse(editorMatch[1]);
        if (!taskId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid taskId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_TASK_ID',
            retriable: false,
          });
        }
        const worktreePath = options.resolveTaskWorktree
          ? await options.resolveTaskWorktree(taskId.data, actor)
          : null;
        if (!worktreePath) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:worktree-denied',
            title: 'Authorized local worktree not found for task',
            status: 403,
            category: 'security',
            code: 'WORKTREE_ACCESS_DENIED',
            retriable: false,
          });
        }

        const subRoute = editorMatch[2];
        if (subRoute === 'tree' && method === 'GET') {
          sendJson(res, 200, { items: listScopedWorktreeTree(worktreePath) });
          return;
        }
        if (subRoute === 'diff' && method === 'GET') {
          sendJson(res, 200, getScopedWorktreeDiff(worktreePath));
          return;
        }
        if (subRoute === 'file' && method === 'GET') {
          const relPath = url.searchParams.get('path') ?? '';
          sendJson(res, 200, readScopedWorktreeFile(worktreePath, relPath));
          return;
        }
        if (subRoute === 'file' && method === 'PUT') {
          const rawBody = (await readJsonBody(req, MAX_EDITOR_FILE_BODY_BYTES)) as Record<
            string,
            unknown
          >;
          if (
            typeof rawBody.relativePath !== 'string' ||
            typeof rawBody.content !== 'string' ||
            (rawBody.expectedDigest !== null && typeof rawBody.expectedDigest !== 'string')
          ) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:validation-error',
              title:
                'Invalid file save payload; requires relativePath, content, and expectedDigest',
              status: 400,
              category: 'permanent',
              code: 'INVALID_FILE_SAVE_PAYLOAD',
              retriable: false,
            });
          }
          const saved = saveScopedWorktreeFile(worktreePath, {
            relativePath: rawBody.relativePath,
            content: rawBody.content,
            expectedDigest: rawBody.expectedDigest,
          });
          sendJson(res, 200, saved);
          return;
        }
      }

      // Route: P04-02 Scoped local PTY, QA/review report & approval endpoints
      // POST /v1/runner/tasks/:taskId/pty
      const openPtyMatch = /^\/v1\/runner\/tasks\/([^/]+)\/pty$/.exec(pathname);
      if (openPtyMatch?.[1] && method === 'POST') {
        const taskId = UuidSchema.safeParse(openPtyMatch[1]);
        if (!taskId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid taskId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_TASK_ID',
            retriable: false,
          });
        }
        const worktreePath = options.resolveTaskWorktree
          ? await options.resolveTaskWorktree(taskId.data, actor)
          : null;
        if (!worktreePath) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:worktree-denied',
            title: 'Authorized local worktree not found for PTY',
            status: 403,
            category: 'security',
            code: 'WORKTREE_ACCESS_DENIED',
            retriable: false,
          });
        }
        const rawBody = (await readJsonBody(req)) as Record<string, unknown>;
        const requestedGrant: PtyInteractiveGrant =
          rawBody.interactiveGrant === 'write' ? 'write' : 'read_only';
        const authorizedGrant: PtyInteractiveGrant | null = options.resolvePtyGrant
          ? await options.resolvePtyGrant(taskId.data, actor)
          : 'read_only';
        if (!authorizedGrant) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:worktree-denied',
            title: 'Actor is not authorized to attach a PTY to this task',
            status: 403,
            category: 'security',
            code: 'WORKTREE_ACCESS_DENIED',
            retriable: false,
          });
        }
        if (requestedGrant === 'write' && authorizedGrant !== 'write') {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:pty-write-denied',
            title: 'Server policy denies interactive write PTY grant for this actor',
            status: 403,
            category: 'security',
            code: 'PTY_WRITE_GRANT_DENIED',
            retriable: false,
          });
        }
        const transportMode: PtyTransportMode =
          rawBody.transportMode === 'remote_relay' ? 'remote_relay' : 'local_direct';
        // Never trust client-supplied e2eeVerified; derive strictly from server-side transport verifier.
        const serverE2eeVerified =
          transportMode === 'remote_relay' && options.verifyRemoteE2ee
            ? await options.verifyRemoteE2ee(req, actor)
            : false;
        const session = ptyManager.openSession({
          taskId: taskId.data,
          worktreeRoot: worktreePath,
          principalId: actor.principalId,
          deviceId: grant.deviceId,
          verifyAuthority: () => verifyDeviceGrant(options.db, actor, grantHeader),
          interactiveGrant: requestedGrant,
          transportMode,
          e2eeVerified: serverE2eeVerified,
        });
        sendJson(res, 201, session);
        return;
      }

      // POST /v1/runner/pty/:sessionId/input | GET /v1/runner/pty/:sessionId/output | POST /v1/runner/pty/:sessionId/cancel
      const ptyOpMatch = /^\/v1\/runner\/pty\/([^/]+)\/(input|output|cancel)$/.exec(pathname);
      if (ptyOpMatch?.[1] && ptyOpMatch[2]) {
        const sessionId = UuidSchema.safeParse(ptyOpMatch[1]);
        if (!sessionId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid PTY sessionId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_SESSION_ID',
            retriable: false,
          });
        }
        const op = ptyOpMatch[2];
        if (op === 'input' && method === 'POST') {
          const rawBody = (await readJsonBody(req)) as Record<string, unknown>;
          if (typeof rawBody.data !== 'string') {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:validation-error',
              title: 'PTY input requires string data',
              status: 400,
              category: 'permanent',
              code: 'INVALID_PTY_INPUT',
              retriable: false,
            });
          }
          ptyManager.writeInput(sessionId.data, actor.principalId, rawBody.data, grant.deviceId);
          sendJson(res, 202, { accepted: true });
          return;
        }
        if (op === 'output' && method === 'GET') {
          sendJson(
            res,
            200,
            ptyManager.readOutput(sessionId.data, actor.principalId, grant.deviceId),
          );
          return;
        }
        if (op === 'cancel' && method === 'POST') {
          sendJson(
            res,
            200,
            await ptyManager.cancelSession(sessionId.data, actor.principalId, grant.deviceId),
          );
          return;
        }
      }

      // POST /v1/pty/:sessionId/ack (and /v1/runner/pty/:sessionId/ack alias) — credit-based flow control
      const ptyAckMatch = /^\/v1\/(?:runner\/)?pty\/([^/]+)\/ack$/.exec(pathname);
      if (ptyAckMatch?.[1] && method === 'POST') {
        const sessionId = UuidSchema.safeParse(ptyAckMatch[1]);
        if (!sessionId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid PTY sessionId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_SESSION_ID',
            retriable: false,
          });
        }
        const parsedBody = PtyAckRequestSchema.safeParse(await readJsonBody(req));
        if (!parsedBody.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'PTY ack requires positive integer bytesConsumed',
            status: 400,
            category: 'permanent',
            code: 'INVALID_PTY_ACK',
            retriable: false,
          });
        }
        const ackResult = ptyManager.ackPtyOutput(
          sessionId.data,
          actor,
          parsedBody.data.bytesConsumed,
          grant.deviceId,
        );
        sendJson(res, 200, ackResult);
        return;
      }

      // GET /v1/runner/projects/:projectId/tasks/:taskId/report
      const reportMatch = /^\/v1\/runner\/projects\/([^/]+)\/tasks\/([^/]+)\/report$/.exec(
        pathname,
      );
      if (reportMatch?.[1] && reportMatch[2] && method === 'GET') {
        const projectId = UuidSchema.safeParse(reportMatch[1]);
        const taskId = UuidSchema.safeParse(reportMatch[2]);
        if (!projectId.success || !taskId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid projectId or taskId for report',
            status: 400,
            category: 'permanent',
            code: 'INVALID_REPORT_PARAMS',
            retriable: false,
          });
        }
        const report = await getTaskQualityReport(options.db, actor, projectId.data, taskId.data);
        sendJson(res, 200, report);
        return;
      }

      const inboxMatch = /^\/v1\/runner\/projects\/([^/]+)\/approvals$/.exec(pathname);
      if (inboxMatch && method === 'GET') {
        const projectId = UuidSchema.safeParse(inboxMatch[1]);
        const rawApprovalId = url.searchParams.get('approvalId');
        const approvalId = UuidSchema.optional().safeParse(rawApprovalId ?? undefined);
        if (!projectId.success || !approvalId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid project or approval ID',
            status: 400,
            category: 'permanent',
            code: 'INVALID_APPROVAL_PARAMS',
            retriable: false,
          });
        }
        res.setHeader('cache-control', 'no-store');
        sendJson(
          res,
          200,
          await listLocalApprovalInbox(options.db, actor, projectId.data, approvalId.data),
        );
        return;
      }

      // POST /v1/runner/projects/:projectId/approvals/:approvalId/decide
      const approvalMatch = /^\/v1\/runner\/projects\/([^/]+)\/approvals\/([^/]+)\/decide$/.exec(
        pathname,
      );
      if (approvalMatch?.[1] && approvalMatch[2] && method === 'POST') {
        const projectId = UuidSchema.safeParse(approvalMatch[1]);
        const approvalId = UuidSchema.safeParse(approvalMatch[2]);
        if (!projectId.success || !approvalId.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title: 'Invalid projectId or approvalId',
            status: 400,
            category: 'permanent',
            code: 'INVALID_APPROVAL_PARAMS',
            retriable: false,
          });
        }
        const input = LocalApprovalDecisionSchema.safeParse(await readJsonBody(req));
        if (!input.success) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:validation-error',
            title:
              'Approval decision requires expectedActionDigest and decision (approved|rejected)',
            status: 400,
            category: 'permanent',
            code: 'INVALID_APPROVAL_DECISION',
            retriable: false,
          });
        }
        const decided = await decideHumanApproval(options.db, actor, {
          projectId: projectId.data,
          approvalId: approvalId.data,
          ...input.data,
          device: { id: grant.deviceId, expiresAtSeconds: grant.exp },
        });
        res.setHeader('cache-control', 'no-store');
        sendJson(res, 200, decided);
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
    server.listen(options.port ?? 0, '127.0.0.1', () => {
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
    close: async () => {
      const httpClosed = new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections?.();
      });
      await Promise.all([
        httpClosed,
        ptyManager.closeAll(),
        execution?.close(),
        repositories?.close(),
      ]);
    },
  };
}
