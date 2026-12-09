import {
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  IdempotencyKeySchema,
  UuidSchema,
} from '@agentic-management/contracts';

export const runtime = 'nodejs';

function problem(status: number, type: string, title: string, code: string) {
  return Response.json(
    {
      type: `urn:agentic:problem:${type}`,
      title,
      status,
      category: status === 503 ? 'transient' : 'permanent',
      code,
      correlationId: crypto.randomUUID(),
      retriable: status === 503,
    },
    {
      status,
      headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' },
    },
  );
}

function unavailable() {
  return problem(503, 'api-unavailable', 'Core API is unavailable', 'CORE_API_UNAVAILABLE');
}

function invalidScope() {
  return problem(400, 'invalid-catalog-scope', 'Invalid catalog scope', 'INVALID_CATALOG_SCOPE');
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const workspace = UuidSchema.safeParse(params.get('workspaceId'));
  const project = UuidSchema.safeParse(params.get('projectId'));
  let path: string;
  if (workspace.success && params.size === 1) {
    path = `/v1/workspaces/${workspace.data}/projects`;
  } else if (project.success && params.size === 1) {
    path = `/v1/projects/${project.data}/tasks?limit=100`;
  } else if (!params.size) {
    path = '/v1/workspaces';
  } else {
    return invalidScope();
  }
  return forward(request, path);
}

async function forward(request: Request, path: string, init?: RequestInit): Promise<Response> {
  try {
    const core = new URL(process.env.AGENTIC_CORE_API_URL ?? 'http://127.0.0.1:4000');
    if (
      core.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(core.hostname) ||
      core.username ||
      core.password
    ) {
      return unavailable();
    }
    const headers = new Headers(init?.headers);
    const bearer = request.headers.get('authorization');
    if (bearer) headers.set('authorization', bearer);
    const upstream = await fetch(new URL(path, core.origin), {
      ...init,
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(6000)]),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'cache-control': 'no-store',
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      },
    });
  } catch {
    return unavailable();
  }
}

export async function POST(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const project = UuidSchema.safeParse(params.get('projectId'));
  const workspace = UuidSchema.safeParse(params.get('workspaceId'));
  if ((!project.success && !workspace.success) || params.size !== 1) return invalidScope();

  const key = IdempotencyKeySchema.safeParse(request.headers.get('idempotency-key'));
  if (!key.success) {
    return problem(
      400,
      'invalid-idempotency-key',
      'Missing or invalid Idempotency-Key',
      'IDEMPOTENCY_KEY_INVALID',
    );
  }

  const reader = request.body?.getReader();
  if (!reader) return problem(400, 'invalid-json', 'JSON body is required', 'INVALID_JSON');
  // Each escaped UTF-16 code unit can use up to six bytes in serialized JSON.
  const maxBodyBytes = 25_000;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let body = '';
  let payload: unknown;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        return problem(413, 'payload-too-large', 'Task payload is too large', 'PAYLOAD_TOO_LARGE');
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    payload = JSON.parse(body + decoder.decode());
  } catch {
    return problem(400, 'invalid-json', 'Malformed JSON body', 'INVALID_JSON');
  } finally {
    reader.releaseLock();
  }

  const input = project.success
    ? CreateTaskRequestSchema.safeParse(payload)
    : CreateProjectRequestSchema.safeParse(payload);
  if (
    !input.success ||
    (workspace.success &&
      (!('workspaceId' in input.data) || input.data.workspaceId !== workspace.data))
  ) {
    return project.success
      ? problem(400, 'validation-error', 'Invalid task payload', 'TASK_VALIDATION_FAILED')
      : problem(400, 'validation-error', 'Invalid project payload', 'PROJECT_VALIDATION_FAILED');
  }
  return forward(request, project.success ? `/v1/projects/${project.data}/tasks` : '/v1/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key.data },
    body: JSON.stringify(input.data),
  });
}
