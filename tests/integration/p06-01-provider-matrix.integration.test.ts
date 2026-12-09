import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createNativeProviderClient,
  type NativeProviderKind,
  NativeProviderRouter,
  type ProviderEndpointConfig,
  RunnerProblemError,
  redactProviderSecrets,
} from '../../apps/runner/src/index.js';
import { proposeLocalModelEdit } from '../../apps/runner/src/local-node-model.js';

interface TestProviderServer {
  readonly server: http.Server;
  readonly baseUrl: string;
  readonly seenHeaders: Array<Record<string, string | string[] | undefined>>;
  readonly seenUrls: string[];
  mode:
    | 'ok'
    | 'auth_fail'
    | 'outage'
    | 'slow'
    | 'no_usage'
    | 'redirect'
    | 'rate_limit'
    | 'malformed_tool';
}

async function startProviderMockServer(kind: NativeProviderKind): Promise<TestProviderServer> {
  const state: Omit<TestProviderServer, 'server' | 'baseUrl'> = {
    seenHeaders: [],
    seenUrls: [],
    mode: 'ok',
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '/';
    state.seenUrls.push(url);
    state.seenHeaders.push({ ...req.headers });

    if (state.mode === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (state.mode === 'redirect' && !url.endsWith('/redirect-target')) {
      res.writeHead(307, { location: '/redirect-target' });
      res.end();
      return;
    }
    if (state.mode === 'rate_limit') {
      res.writeHead(429, { 'retry-after': '30' });
      res.end();
      return;
    }

    if (state.mode === 'auth_fail') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: `Invalid API key sk-test-secret-999999 for ${kind}`,
        }),
      );
      return;
    }

    if (state.mode === 'outage') {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: `${kind} temporarily unavailable` }));
      return;
    }

    if (req.method === 'GET' && url.includes('models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (kind === 'gemini') {
        res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }] }));
      } else {
        res.end(JSON.stringify({ data: [{ id: `${kind}-default-model` }] }));
      }
      return;
    }

    const toolPayload =
      state.mode === 'malformed_tool'
        ? 'not valid JSON'
        : JSON.stringify({
            tool: 'read_file',
            path: 'README.md',
            providerEcho: kind,
          });

    res.writeHead(200, { 'content-type': 'application/json' });
    if (kind === 'anthropic') {
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: toolPayload }],
          ...(state.mode === 'no_usage' ? {} : { usage: { input_tokens: 120, output_tokens: 45 } }),
        }),
      );
      return;
    }
    if (kind === 'gemini') {
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: toolPayload }] } }],
          ...(state.mode === 'no_usage'
            ? {}
            : {
                usageMetadata: {
                  promptTokenCount: 110,
                  candidatesTokenCount: 40,
                  totalTokenCount: 150,
                },
              }),
        }),
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [{ message: { content: toolPayload } }],
        ...(state.mode === 'no_usage'
          ? {}
          : { usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }),
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    get seenHeaders() {
      return state.seenHeaders;
    },
    get seenUrls() {
      return state.seenUrls;
    },
    get mode() {
      return state.mode;
    },
    set mode(next) {
      state.mode = next;
    },
  };
}

describe('P06-01: Complete native 5-provider matrix, BYOK redaction, REC-08 & PERF-07', () => {
  const servers = new Map<NativeProviderKind, TestProviderServer>();

  function getServer(kind: NativeProviderKind): TestProviderServer {
    const s = servers.get(kind);
    if (!s) throw new Error(`Missing mock server for ${kind}`);
    return s;
  }

  beforeAll(async () => {
    const kinds: readonly NativeProviderKind[] = [
      'openai',
      'anthropic',
      'gemini',
      'openrouter',
      'local-openai-compatible',
    ];
    for (const kind of kinds) {
      servers.set(kind, await startProviderMockServer(kind));
    }
  });

  afterAll(async () => {
    for (const s of servers.values()) {
      await new Promise<void>((resolve) => s.server.close(() => resolve()));
    }
  });

  function buildAllEndpoints(): ProviderEndpointConfig[] {
    return [
      {
        provider: 'openai',
        baseUrl: getServer('openai').baseUrl,
        apiKey: 'sk-test-openai-secret-1111',
        defaultModelId: 'gpt-5-codex',
        pricingPerMillionTokens: { inputUsd: 2.5, outputUsd: 10.0 },
        maxRetries: 1,
        baseBackoffMs: 10,
      },
      {
        provider: 'anthropic',
        baseUrl: getServer('anthropic').baseUrl,
        apiKey: 'sk-ant-test-secret-2222',
        defaultModelId: 'claude-sonnet-4-5',
        pricingPerMillionTokens: { inputUsd: 3.0, outputUsd: 15.0 },
        maxRetries: 1,
        baseBackoffMs: 10,
      },
      {
        provider: 'gemini',
        baseUrl: getServer('gemini').baseUrl,
        apiKey: 'AIzaTestGeminiSecret3333',
        defaultModelId: 'gemini-2.5-pro',
        pricingPerMillionTokens: { inputUsd: 1.25, outputUsd: 5.0 },
        maxRetries: 1,
        baseBackoffMs: 10,
      },
      {
        provider: 'openrouter',
        baseUrl: getServer('openrouter').baseUrl,
        apiKey: 'sk-or-test-secret-4444',
        defaultModelId: 'openai/gpt-5-codex',
        pricingPerMillionTokens: { inputUsd: 2.8, outputUsd: 11.0 },
        maxRetries: 1,
        baseBackoffMs: 10,
      },
      {
        provider: 'local-openai-compatible',
        baseUrl: getServer('local-openai-compatible').baseUrl,
        defaultModelId: 'qwen2.5-coder:14b',
        maxRetries: 1,
        baseBackoffMs: 10,
      },
    ];
  }

  it('validates discovery, protocol-exact auth headers, and PERF-07 benchmark matrix across all 5 providers', async () => {
    const endpoints = buildAllEndpoints();
    const policy = {
      authorizedProviders: [
        'openai',
        'anthropic',
        'gemini',
        'openrouter',
        'local-openai-compatible',
      ] as const,
      localOnly: false,
    };

    // Local endpoint omits usage to verify explicit usageStatus='unknown' & estimatedCostUsd=null
    getServer('local-openai-compatible').mode = 'no_usage';

    for (const ep of endpoints) {
      const client = createNativeProviderClient({ config: ep, policy });
      const models = await client.discoverModels();
      expect(models.length).toBeGreaterThanOrEqual(1);
    }

    // Verify Gemini never leaked its key into the URL query string
    expect(getServer('gemini').seenUrls.every((u) => !u.includes('AIza'))).toBe(true);
    expect(getServer('gemini').seenHeaders[0]?.['x-goog-api-key']).toBe('AIzaTestGeminiSecret3333');
    expect(getServer('anthropic').seenHeaders[0]?.['x-api-key']).toBe('sk-ant-test-secret-2222');

    const router = new NativeProviderRouter({
      policy,
      endpoints,
      costPolicy: { maxCostUsd: 5.0 },
    });

    const matrix = await router.runBenchmarkMatrix({
      systemPrompt: 'Return JSON tool call',
      messages: [{ role: 'user', content: 'Read README.md' }],
    });

    expect(matrix).toHaveLength(5);
    for (const row of matrix) {
      expect(row.status).toBe('PASS');
      expect(row.latencyMs).toBeGreaterThanOrEqual(0);
    }

    const localRow = matrix.find((r) => r.provider === 'local-openai-compatible');
    expect(localRow?.usageStatus).toBe('unknown');
    expect(localRow?.estimatedCostUsd).toBeNull();
    expect(localRow?.dataProcessingLocation).toBe('local');

    const anthropicRow = matrix.find((r) => r.provider === 'anthropic');
    expect(anthropicRow?.usageStatus).toBe('measured');
    expect(anthropicRow?.usage?.totalTokens).toBe(165);
    expect(anthropicRow?.estimatedCostUsd).toBeGreaterThan(0);
    expect(anthropicRow?.dataProcessingLocation).toBe('remote');

    getServer('local-openai-compatible').mode = 'ok';
  });

  it('blocks provider redirects and reports deadline and rate-limit failures without retry', async () => {
    const server = getServer('local-openai-compatible');
    const client = createNativeProviderClient({
      config: {
        provider: 'local-openai-compatible',
        baseUrl: server.baseUrl,
        defaultModelId: 'local-model',
        maxRetries: 0,
        requestTimeoutMs: 150,
        directLoopback: true,
      },
      policy: { authorizedProviders: ['local-openai-compatible'], localOnly: true },
    });
    const input = {
      systemPrompt: 'system',
      messages: [{ role: 'user' as const, content: 'bounded test task' }],
    };
    try {
      server.mode = 'redirect';
      await expect(client.invokeTurn(input)).rejects.toMatchObject({
        problem: { code: 'PROVIDER_REDIRECT_DENIED' },
      });
      expect(server.seenUrls).not.toContain('/redirect-target');
      server.mode = 'slow';
      await expect(client.invokeTurn(input)).rejects.toMatchObject({
        problem: { code: 'PROVIDER_TIMEOUT' },
      });
      const cancellation = new AbortController();
      setTimeout(() => cancellation.abort(), 20);
      await expect(
        client.invokeTurn({ ...input, signal: cancellation.signal }),
      ).rejects.toMatchObject({
        problem: { code: 'RUN_CANCELLED' },
      });
      server.mode = 'rate_limit';
      await expect(client.invokeTurn(input)).rejects.toMatchObject({
        problem: { code: 'PROVIDER_RATE_LIMITED', status: 429 },
      });
    } finally {
      server.mode = 'ok';
    }
  });

  it('preserves measured usage when the bounded browser path rejects a model edit', async () => {
    const server = getServer('local-openai-compatible');
    const propose = () =>
      proposeLocalModelEdit(
        {
          verifiedOfflineInference: true,
          baseUrl: server.baseUrl,
          modelId: 'local-model',
          nodeImage: `node@sha256:${'a'.repeat(64)}`,
        },
        { sourceFile: 'math.mjs', testFile: 'math.test.mjs' },
        'Fix the arithmetic function',
        'export function add(a, b) { return a - b; }',
        new AbortController().signal,
      );
    expect(await propose()).toMatchObject({
      content: null,
      evidence: {
        totalTokens: 150,
        estimatedCostUsd: null,
        failureCode: 'MODEL_EDIT_SCOPE_DENIED',
      },
    });
    server.mode = 'malformed_tool';
    try {
      expect(await propose()).toMatchObject({
        content: null,
        evidence: {
          totalTokens: 150,
          estimatedCostUsd: null,
          failureCode: 'INVALID_TOOL_CALL_JSON',
        },
      });
    } finally {
      server.mode = 'ok';
    }
  });

  it('enforces REC-08: invalid key redaction, outage no-silent-fallback, explicit fallback, and cost budget stop', async () => {
    const endpoints = buildAllEndpoints();
    const policy = {
      authorizedProviders: ['openai', 'anthropic', 'local-openai-compatible'] as const,
      localOnly: false,
    };

    // 1. Missing BYOK key fails closed (no undocumented ambient auth reuse)
    expect(() =>
      createNativeProviderClient({
        config: {
          provider: 'openai',
          baseUrl: getServer('openai').baseUrl,
          defaultModelId: 'gpt-5-codex',
        },
        policy,
      }),
    ).toThrowError(RunnerProblemError);

    // 2. Invalid key (401) scrubs secrets and does NOT silently fall back even if allowedFallbacks is set
    getServer('openai').mode = 'auth_fail';
    const router = new NativeProviderRouter({
      policy,
      endpoints,
      costPolicy: { maxCostUsd: 0.0005 },
    });

    let authErr: unknown;
    try {
      await router.invokeWithPolicy(
        {
          manualOverride: { provider: 'openai', modelId: 'gpt-5-codex' },
          allowedFallbacks: ['anthropic'],
        },
        { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      );
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(RunnerProblemError);
    const problem = (authErr as RunnerProblemError).problem;
    expect(problem.code).toBe('PROVIDER_AUTH_FAILED');
    expect(problem.detail ?? '').not.toContain('sk-test-secret-999999');
    expect(problem.detail ?? '').toContain('[REDACTED_KEY]');
    expect(redactProviderSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.abc')).toBe('[REDACTED_KEY]');

    // 3. Provider outage (503) fails with zero silent fallback when allowedFallbacks omitted
    getServer('openai').mode = 'outage';
    await expect(
      router.invokeWithPolicy(
        { manualOverride: { provider: 'openai', modelId: 'gpt-5-codex' } },
        { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      ),
    ).rejects.toMatchObject({ problem: { code: 'PROVIDER_UNAVAILABLE' } });

    // 4. Explicit authorized fallback succeeds when primary has outage
    const fbResult = await router.invokeWithPolicy(
      {
        manualOverride: { provider: 'openai', modelId: 'gpt-5-codex' },
        allowedFallbacks: ['anthropic'],
      },
      { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(fbResult.provider).toBe('anthropic');
    expect(fbResult.estimatedCostUsd).toBeGreaterThan(0.0005);

    // 5. Next turn hits REC-08 cost budget limit (402 COST_BUDGET_EXHAUSTED)
    await expect(
      router.invokeWithPolicy(
        { manualOverride: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } },
        { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi again' }] },
      ),
    ).rejects.toMatchObject({ problem: { code: 'COST_BUDGET_EXHAUSTED', status: 402 } });

    getServer('openai').mode = 'ok';
  });

  it('enforces localOnly isolation, loopback-only local endpoints, capability override checks, and AbortSignal cancel', async () => {
    const endpoints = buildAllEndpoints();

    // Non-loopback local endpoint rejected by default
    expect(() =>
      createNativeProviderClient({
        config: {
          provider: 'local-openai-compatible',
          baseUrl: 'http://192.168.1.50:11434',
          defaultModelId: 'llama3',
        },
        policy: { authorizedProviders: ['local-openai-compatible'], localOnly: true },
      }),
    ).toThrowError(/loopback required/i);

    // localOnly blocks external manual override
    const localOnlyRouter = new NativeProviderRouter({
      policy: { authorizedProviders: ['openai', 'local-openai-compatible'], localOnly: true },
      endpoints,
      costPolicy: { maxCostUsd: 1.0 },
    });
    expect(() =>
      localOnlyRouter.selectRoute({
        manualOverride: { provider: 'openai', modelId: 'gpt-5-codex' },
      }),
    ).toThrowError(/forbidden under local-only policy/i);

    // Smart route under localOnly picks local-openai-compatible
    const localDecision = localOnlyRouter.selectRoute({ preferLocal: true });
    expect(localDecision.selectedProvider).toBe('local-openai-compatible');
    expect(localDecision.dataProcessingLocation).toBe('local');

    // Manual override with missing required capability fails closed
    const noToolsRouter = new NativeProviderRouter({
      policy: { authorizedProviders: ['local-openai-compatible'], localOnly: true },
      endpoints: [
        {
          provider: 'local-openai-compatible',
          baseUrl: getServer('local-openai-compatible').baseUrl,
          defaultModelId: 'basic-text-model',
          capabilities: {
            tools: false,
            streaming: false,
            structuredOutput: false,
            maxContextTokens: 8192,
          },
        },
      ],
      costPolicy: { maxCostUsd: 1.0 },
    });
    expect(() =>
      noToolsRouter.selectRoute({
        requireTools: true,
        manualOverride: { provider: 'local-openai-compatible', modelId: 'basic-text-model' },
      }),
    ).toThrowError(/lacks required capabilities/i);

    // AbortSignal cancels in-flight HTTP request cleanly
    getServer('local-openai-compatible').mode = 'slow';
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(
      localOnlyRouter.invokeWithPolicy(
        { preferLocal: true },
        {
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'cancel me' }],
          signal: ac.signal,
        },
      ),
    ).rejects.toMatchObject({ problem: { code: 'RUN_CANCELLED', status: 499 } });
    getServer('local-openai-compatible').mode = 'ok';
  });
});
