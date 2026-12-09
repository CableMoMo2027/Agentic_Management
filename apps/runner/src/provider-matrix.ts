import { Agent, request as requestHttp } from 'node:http';
import { Readable } from 'node:stream';
import {
  type ModelProviderKind,
  type ModelUsage,
  ModelUsageSchema,
} from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';
import {
  assertProviderAuthorized,
  type ModelAdapter,
  type ModelTurnInput,
  type ModelTurnOutput,
  type ProviderAuthorizationPolicy,
} from './model-adapter.js';

export type NativeProviderKind = Exclude<ModelProviderKind, 'deterministic-fixture'>;

export interface ProviderModelCapabilities {
  readonly tools: boolean;
  readonly streaming: boolean;
  readonly structuredOutput: boolean;
  readonly maxContextTokens: number;
}

export interface DiscoveredProviderModel {
  readonly provider: NativeProviderKind;
  readonly modelId: string;
  readonly capabilities: ProviderModelCapabilities;
  readonly pricingPerMillionTokens?: {
    readonly inputUsd: number;
    readonly outputUsd: number;
  };
}

export interface ProviderEndpointConfig {
  readonly provider: NativeProviderKind;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly defaultModelId: string;
  readonly capabilities?: ProviderModelCapabilities;
  readonly pricingPerMillionTokens?: {
    readonly inputUsd: number;
    readonly outputUsd: number;
  };
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly allowNonLoopbackLocal?: boolean;
  readonly requestTimeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly directLoopback?: boolean;
}

export type UsageStatus = 'measured' | 'unknown';

export interface NormalizedProviderTurnResult extends ModelTurnOutput {
  readonly usageStatus: UsageStatus;
  readonly estimatedCostUsd: number | null;
  readonly latencyMs: number;
  readonly dataProcessingLocation: 'local' | 'remote';
  readonly reportedModelId?: string;
}

export class NativeProviderToolOutputError extends RunnerProblemError {
  constructor(
    provider: NativeProviderKind,
    readonly totalTokens: number | null,
    readonly estimatedCostUsd: number | null,
  ) {
    super({
      type: 'urn:agentic:problem:invalid-model-output',
      title: `Provider '${provider}' returned non-JSON tool payload`,
      status: 422,
      category: 'quality',
      code: 'INVALID_TOOL_CALL_JSON',
      retriable: false,
    });
  }
}

export interface CostPolicyGuard {
  readonly maxCostUsd: number;
  readonly maxTotalTokens?: number;
}

export interface ProviderFailureAction {
  readonly action: 'pause_and_notify';
  readonly reason: 'invalid_key' | 'provider_outage' | 'cost_limit' | 'unauthorized_fallback';
  readonly provider: NativeProviderKind;
  readonly detail: string;
}

const DEFAULT_CAPABILITIES: ProviderModelCapabilities = {
  tools: true,
  streaming: true,
  structuredOutput: true,
  maxContextTokens: 128_000,
};

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-or-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
];

/**
 * Scrubs API keys and bearer tokens from diagnostic messages before logging or returning RFC 9457 errors.
 */
export function redactProviderSecrets(input: string, explicitSecrets?: readonly string[]): string {
  let out = input;
  if (explicitSecrets) {
    for (const secret of explicitSecrets) {
      if (secret && secret.length >= 6) {
        out = out.split(secret).join('[REDACTED_KEY]');
      }
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_KEY]');
  }
  return out;
}

function assertLocalEndpointSafe(baseUrl: string, allowNonLoopback?: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-provider-url',
      title: 'Local provider baseUrl must be a valid URL',
      status: 400,
      category: 'permanent',
      code: 'INVALID_PROVIDER_URL',
      retriable: false,
    });
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-provider-url',
      title: 'Local provider requires an HTTP origin without credentials, query, or fragment',
      status: 400,
      category: 'security',
      code: 'INVALID_PROVIDER_URL',
      retriable: false,
    });
  }
  if (allowNonLoopback) return;
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:non-loopback-local-provider',
      title: `Local provider host '${host}' rejected; loopback required unless explicitly allowed`,
      status: 403,
      category: 'security',
      code: 'LOCAL_ENDPOINT_NOT_LOOPBACK',
      retriable: false,
    });
  }
}

async function readBoundedProviderBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return body + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > 256 * 1024) {
        void reader.cancel().catch(() => undefined);
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:provider-response-too-large',
          title: 'Provider response exceeded the local response limit',
          status: 502,
          category: 'permanent',
          code: 'PROVIDER_RESPONSE_TOO_LARGE',
          retriable: false,
        });
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const directLocalAgent = new Agent({ keepAlive: false, proxyEnv: {} });

function requestDirectLoopback(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: string,
): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-local-provider-origin',
      title: 'Direct model transport requires an HTTP loopback address',
      status: 403,
      category: 'security',
      code: 'LOCAL_ENDPOINT_NOT_LOOPBACK',
      retriable: false,
    });
  }
  return new Promise((resolve, reject) => {
    const request = requestHttp(
      target,
      {
        agent: directLocalAgent,
        method: body === undefined ? 'GET' : 'POST',
        headers,
        signal,
      },
      (incoming) => {
        try {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (typeof value === 'string') responseHeaders.set(key, value);
          }
          const status = incoming.statusCode ?? 502;
          const stream = [204, 205, 304].includes(status)
            ? null
            : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
          if (!stream) incoming.resume();
          resolve(new Response(stream, { status, headers: responseHeaders }));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep, rejectSleep) => {
    const cancelErr = () =>
      new RunnerProblemError({
        type: 'urn:agentic:problem:cancelled',
        title: 'Provider retry sleep cancelled by AbortSignal',
        status: 499,
        category: 'transient',
        code: 'RUN_CANCELLED',
        retriable: false,
      });
    if (signal?.aborted) {
      rejectSleep(cancelErr());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(cancelErr());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeCostUsd(
  usage: ModelUsage,
  usageStatus: UsageStatus,
  pricing?: { readonly inputUsd: number; readonly outputUsd: number },
): number | null {
  if (usageStatus !== 'measured' || !pricing) {
    return null;
  }
  const cost =
    (usage.promptTokens / 1_000_000) * pricing.inputUsd +
    (usage.completionTokens / 1_000_000) * pricing.outputUsd;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export interface NativeProviderClient extends ModelAdapter {
  readonly provider: NativeProviderKind;
  readonly dataProcessingLocation: 'local' | 'remote';
  discoverModels(signal?: AbortSignal): Promise<readonly DiscoveredProviderModel[]>;
  invokeNormalizedTurn(input: ModelTurnInput): Promise<NormalizedProviderTurnResult>;
}

/**
 * Creates a protocol-exact native HTTP adapter for any of the 5 confirmed providers:
 * `openai`, `anthropic`, `gemini`, `openrouter`, or `local` (Ollama / LM Studio compatible).
 *
 * Enforces explicit BYOK credentials (no undocumented auth reuse), secret redaction,
 * `localOnly` / allowlist isolation, `AbortSignal` cancellation, and `REC-01`/`REC-08` retry/error codes.
 */
export function createNativeProviderClient(options: {
  readonly config: ProviderEndpointConfig;
  readonly policy: ProviderAuthorizationPolicy;
  readonly modelId?: string;
}): NativeProviderClient {
  const { config, policy } = options;
  assertProviderAuthorized(policy, config.provider);

  if (config.provider === 'local-openai-compatible') {
    assertLocalEndpointSafe(config.baseUrl, config.allowNonLoopbackLocal);
  } else if (!config.apiKey || config.apiKey.trim().length === 0) {
    // External providers require explicit BYOK credential; never reuse undocumented ambient auth
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:provider-auth-missing',
      title: `Explicit BYOK credential required for provider '${config.provider}'`,
      status: 401,
      category: 'security',
      code: 'PROVIDER_AUTH_FAILED',
      retriable: false,
    });
  }
  if (config.directLoopback && config.provider !== 'local-openai-compatible') {
    throw new Error('Direct loopback transport is limited to the local provider');
  }

  const modelId = options.modelId ?? config.defaultModelId;
  const maxRetries = config.maxRetries ?? 2;
  const baseBackoffMs = config.baseBackoffMs ?? 40;
  const baseUrl = config.baseUrl.replace(/\/$/, '');
  const dataProcessingLocation: 'local' | 'remote' =
    config.provider === 'local-openai-compatible' ? 'local' : 'remote';
  const secretsToScrub = config.apiKey ? [config.apiKey] : [];

  function buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (config.provider === 'anthropic') {
      headers['x-api-key'] = config.apiKey ?? '';
      headers['anthropic-version'] = '2023-06-01';
    } else if (config.provider === 'gemini') {
      // Pass Gemini key strictly via header, NEVER in URL query string
      headers['x-goog-api-key'] = config.apiKey ?? '';
    } else if (config.provider === 'openrouter') {
      headers.authorization = `Bearer ${config.apiKey ?? ''}`;
      headers['http-referer'] = 'http://127.0.0.1';
      headers['x-title'] = 'Agentic_Management';
    } else if (config.apiKey) {
      headers.authorization = `Bearer ${config.apiKey}`;
    }
    return headers;
  }

  function buildRequestUrlAndBody(input: ModelTurnInput): {
    readonly url: string;
    readonly body: Record<string, unknown>;
  } {
    if (config.provider === 'anthropic') {
      return {
        url: `${baseUrl}/v1/messages`,
        body: {
          model: modelId,
          max_tokens: 1024,
          system: input.systemPrompt,
          messages: input.messages.map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content,
          })),
        },
      };
    }

    if (config.provider === 'gemini') {
      return {
        url: `${baseUrl}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
        body: {
          systemInstruction: { parts: [{ text: input.systemPrompt }] },
          contents: input.messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { responseMimeType: 'application/json' },
        },
      };
    }

    const path =
      config.provider === 'openrouter' ? '/api/v1/chat/completions' : '/v1/chat/completions';
    return {
      url: `${baseUrl}${path}`,
      body: {
        model: modelId,
        messages: [
          { role: 'system', content: input.systemPrompt },
          ...input.messages.map((m) => ({
            role: m.role === 'tool' ? 'user' : m.role,
            content: m.content,
          })),
        ],
        response_format: { type: 'json_object' },
        ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens, temperature: 0 } : {}),
      },
    };
  }

  function parseProviderResponse(json: Record<string, unknown>): {
    readonly contentText: string;
    readonly usage: ModelUsage;
    readonly usageStatus: UsageStatus;
  } {
    if (config.provider === 'anthropic') {
      const blocks = json.content as Array<{ type?: string; text?: string }> | undefined;
      const contentText = blocks?.find((b) => typeof b.text === 'string')?.text ?? '{}';
      const u = json.usage as { input_tokens?: number; output_tokens?: number } | undefined;
      if (typeof u?.input_tokens === 'number' && typeof u?.output_tokens === 'number') {
        return {
          contentText,
          usage: ModelUsageSchema.parse({
            promptTokens: u.input_tokens,
            completionTokens: u.output_tokens,
            totalTokens: u.input_tokens + u.output_tokens,
          }),
          usageStatus: 'measured',
        };
      }
      return {
        contentText,
        usage: ModelUsageSchema.parse({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
        usageStatus: 'unknown',
      };
    }

    if (config.provider === 'gemini') {
      const candidates = json.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string }> } }>
        | undefined;
      const contentText = candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
      const u = json.usageMetadata as
        | { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number }
        | undefined;
      if (typeof u?.promptTokenCount === 'number' && typeof u?.candidatesTokenCount === 'number') {
        return {
          contentText,
          usage: ModelUsageSchema.parse({
            promptTokens: u.promptTokenCount,
            completionTokens: u.candidatesTokenCount,
            totalTokens: u.totalTokenCount ?? u.promptTokenCount + u.candidatesTokenCount,
          }),
          usageStatus: 'measured',
        };
      }
      return {
        contentText,
        usage: ModelUsageSchema.parse({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
        usageStatus: 'unknown',
      };
    }

    // OpenAI / OpenRouter / compatible local endpoint
    const choices = json.choices as Array<{ message?: { content?: string } }> | undefined;
    const contentText = choices?.[0]?.message?.content ?? '{}';
    const u = json.usage as
      | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
      | undefined;
    if (typeof u?.prompt_tokens === 'number' && typeof u?.completion_tokens === 'number') {
      return {
        contentText,
        usage: ModelUsageSchema.parse({
          promptTokens: u.prompt_tokens,
          completionTokens: u.completion_tokens,
          totalTokens: u.total_tokens ?? u.prompt_tokens + u.completion_tokens,
        }),
        usageStatus: 'measured',
      };
    }
    return {
      contentText,
      usage: ModelUsageSchema.parse({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
      usageStatus: 'unknown',
    };
  }

  async function invokeNormalizedTurn(
    input: ModelTurnInput,
  ): Promise<NormalizedProviderTurnResult> {
    const startMs = performance.now();
    let attempt = 0;

    while (true) {
      if (input.signal?.aborted) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:cancelled',
          title: 'Provider invocation cancelled by AbortSignal',
          status: 499,
          category: 'transient',
          code: 'RUN_CANCELLED',
          retriable: false,
        });
      }

      attempt += 1;
      const { url, body } = buildRequestUrlAndBody(input);
      const deadline = AbortSignal.timeout(config.requestTimeoutMs ?? 30_000);
      const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      const interrupted = () =>
        input.signal?.aborted
          ? new RunnerProblemError({
              type: 'urn:agentic:problem:cancelled',
              title: 'Provider request aborted',
              status: 499,
              category: 'transient',
              code: 'RUN_CANCELLED',
              retriable: false,
            })
          : deadline.aborted
            ? new RunnerProblemError({
                type: 'urn:agentic:problem:provider-timeout',
                title: 'Provider request exceeded its deadline',
                status: 504,
                category: 'transient',
                code: 'PROVIDER_TIMEOUT',
                retriable: true,
              })
            : null;
      const fetchInit: RequestInit = {
        method: 'POST',
        headers: buildAuthHeaders(),
        body: JSON.stringify(body),
        signal,
        redirect: 'manual',
      };

      let res: Response;
      try {
        res = config.directLoopback
          ? await requestDirectLoopback(url, buildAuthHeaders(), signal, JSON.stringify(body))
          : await fetch(url, fetchInit);
      } catch (err) {
        const reason = interrupted();
        if (reason) throw reason;
        if (attempt > maxRetries) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:provider-outage',
            title: redactProviderSecrets(
              `Provider '${config.provider}' unreachable after ${maxRetries} retries: ${
                err instanceof Error ? err.message : String(err)
              }`,
              secretsToScrub,
            ),
            status: 503,
            category: 'transient',
            code: 'PROVIDER_UNAVAILABLE',
            retriable: true,
          });
        }
        await sleepAbortable(baseBackoffMs * 2 ** (attempt - 1), input.signal);
        continue;
      }

      if (res.status >= 300 && res.status < 400) {
        void res.body?.cancel().catch(() => undefined);
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:provider-redirect-denied',
          title: 'The configured provider redirected the request',
          status: 502,
          category: 'security',
          code: 'PROVIDER_REDIRECT_DENIED',
          retriable: false,
        });
      }
      const readBody = async () =>
        readBoundedProviderBody(res).catch((error: unknown) => {
          throw interrupted() ?? error;
        });
      if (res.status === 401 || res.status === 403) {
        const bodyText = redactProviderSecrets(await readBody(), secretsToScrub);
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:provider-auth-failed',
          title: `Provider '${config.provider}' rejected credentials (${res.status})`,
          status: 401,
          detail: bodyText.slice(0, 200),
          category: 'security',
          code: 'PROVIDER_AUTH_FAILED',
          retriable: false,
        });
      }

      if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
        void res.body?.cancel().catch(() => undefined);
        if (attempt > maxRetries) {
          if (res.status === 429) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:provider-rate-limited',
              title: 'The configured provider rate limited the request',
              status: 429,
              category: 'transient',
              code: 'PROVIDER_RATE_LIMITED',
              retriable: true,
            });
          }
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:provider-outage',
            title: `Provider '${config.provider}' transient error (${res.status}) persisted after ${maxRetries} retries`,
            status: 503,
            category: 'transient',
            code: 'PROVIDER_UNAVAILABLE',
            retriable: true,
          });
        }
        const retryAfterRaw = res.headers.get('retry-after');
        const retryAfterSec =
          retryAfterRaw !== null ? Number.parseInt(retryAfterRaw, 10) : Number.NaN;
        const delayMs = !Number.isNaN(retryAfterSec)
          ? Math.min(30_000, Math.max(0, retryAfterSec * 1000))
          : Math.min(30_000, baseBackoffMs * 2 ** (attempt - 1));
        await sleepAbortable(delayMs, input.signal);
        continue;
      }

      if (!res.ok) {
        const bodyText = redactProviderSecrets(await readBody(), secretsToScrub);
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:provider-request-failed',
          title: `Provider '${config.provider}' rejected request (${res.status})`,
          status: res.status >= 400 && res.status <= 599 ? res.status : 502,
          detail: bodyText.slice(0, 200),
          category: 'permanent',
          code: 'PROVIDER_REQUEST_FAILED',
          retriable: false,
        });
      }

      const jsonText = await readBody();
      let json: Record<string, unknown>;
      try {
        const payload: unknown = JSON.parse(jsonText);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload))
          throw new Error('Invalid provider response');
        json = payload as Record<string, unknown>;
      } catch {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:invalid-model-output',
          title: 'The configured provider returned an invalid JSON response',
          status: 422,
          category: 'quality',
          code: 'INVALID_PROVIDER_RESPONSE',
          retriable: false,
        });
      }
      const parsed = parseProviderResponse(json);
      const estimatedCostUsd = computeCostUsd(
        parsed.usage,
        parsed.usageStatus,
        config.pricingPerMillionTokens,
      );
      let rawToolCall: unknown;
      try {
        rawToolCall = JSON.parse(parsed.contentText);
      } catch {
        throw new NativeProviderToolOutputError(
          config.provider,
          parsed.usageStatus === 'measured' ? parsed.usage.totalTokens : null,
          estimatedCostUsd,
        );
      }

      const latencyMs = Math.round((performance.now() - startMs) * 100) / 100;

      return {
        rawToolCall,
        usage: parsed.usage,
        usageStatus: parsed.usageStatus,
        estimatedCostUsd,
        attempts: attempt,
        evidenceKind: 'live-provider',
        provider: config.provider,
        modelId,
        latencyMs,
        dataProcessingLocation,
        ...(typeof json.model === 'string' ? { reportedModelId: json.model } : {}),
      };
    }
  }

  async function discoverModels(signal?: AbortSignal): Promise<readonly DiscoveredProviderModel[]> {
    const path =
      config.provider === 'gemini'
        ? '/v1beta/models'
        : config.provider === 'openrouter'
          ? '/api/v1/models'
          : '/v1/models';
    const fetchInit: RequestInit = {
      method: 'GET',
      headers: buildAuthHeaders(),
      redirect: 'error',
    };
    if (signal) {
      fetchInit.signal = signal;
    }

    const res = config.directLoopback
      ? await requestDirectLoopback(
          `${baseUrl}${path}`,
          buildAuthHeaders(),
          signal ?? AbortSignal.timeout(config.requestTimeoutMs ?? 30_000),
        )
      : await fetch(`${baseUrl}${path}`, fetchInit);
    if (res.status === 401 || res.status === 403) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:provider-auth-failed',
        title: `Model discovery rejected by '${config.provider}' (${res.status})`,
        status: 401,
        category: 'security',
        code: 'PROVIDER_AUTH_FAILED',
        retriable: false,
      });
    }
    if (!res.ok) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:provider-discovery-failed',
        title: `Model discovery failed for '${config.provider}' (${res.status})`,
        status: 502,
        category: 'transient',
        code: 'PROVIDER_DISCOVERY_FAILED',
        retriable: true,
      });
    }

    const json = (await res.json()) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string }>;
    };
    const rawIds: string[] =
      config.provider === 'gemini'
        ? (json.models ?? [])
            .map((m) => (m.name ?? '').replace(/^models\//, ''))
            .filter((id) => id.length > 0)
        : (json.data ?? []).map((m) => m.id ?? '').filter((id) => id.length > 0);

    const caps = config.capabilities ?? DEFAULT_CAPABILITIES;
    return rawIds.map((id) => ({
      provider: config.provider,
      modelId: id,
      capabilities: caps,
      ...(config.pricingPerMillionTokens
        ? { pricingPerMillionTokens: config.pricingPerMillionTokens }
        : {}),
    }));
  }

  return {
    provider: config.provider,
    modelId,
    evidenceKind: 'live-provider',
    dataProcessingLocation,
    discoverModels,
    invokeNormalizedTurn,
    async invokeTurn(input: ModelTurnInput): Promise<ModelTurnOutput> {
      return invokeNormalizedTurn(input);
    },
  };
}

export interface RouteSelectionRequest {
  readonly requireTools?: boolean;
  readonly requireStructuredOutput?: boolean;
  readonly preferLocal?: boolean;
  readonly manualOverride?: {
    readonly provider: NativeProviderKind;
    readonly modelId: string;
  };
  readonly allowedFallbacks?: readonly NativeProviderKind[];
}

export interface RouteSelectionDecision {
  readonly selectedProvider: NativeProviderKind;
  readonly selectedModelId: string;
  readonly dataProcessingLocation: 'local' | 'remote';
  readonly reason: string;
  readonly manualOverrideApplied: boolean;
}

export interface ProviderBenchmarkEntry {
  readonly provider: NativeProviderKind;
  readonly modelId: string;
  readonly status: 'PASS' | 'FAIL';
  readonly latencyMs: number;
  readonly attempts: number;
  readonly usageStatus: UsageStatus;
  readonly usage: ModelUsage | null;
  readonly estimatedCostUsd: number | null;
  readonly dataProcessingLocation: 'local' | 'remote';
  readonly errorCode: string | null;
}

/**
 * Multi-provider router with BYOK isolation, manual override validation, cost budget enforcement
 * (`REC-08`), and explicit no-silent-fallback guarantees.
 */
export class NativeProviderRouter {
  private readonly configs = new Map<NativeProviderKind, ProviderEndpointConfig>();
  private readonly policy: ProviderAuthorizationPolicy;
  private readonly costPolicy: CostPolicyGuard;
  private cumulativeCostUsd = 0;
  private cumulativeTokens = 0;

  constructor(options: {
    readonly policy: ProviderAuthorizationPolicy;
    readonly endpoints: readonly ProviderEndpointConfig[];
    readonly costPolicy: CostPolicyGuard;
  }) {
    this.policy = options.policy;
    this.costPolicy = options.costPolicy;
    for (const ep of options.endpoints) {
      this.configs.set(ep.provider, ep);
    }
  }

  selectRoute(request: RouteSelectionRequest): RouteSelectionDecision {
    const requireTools = request.requireTools ?? true;
    const requireStructured = request.requireStructuredOutput ?? true;

    if (request.manualOverride) {
      assertProviderAuthorized(this.policy, request.manualOverride.provider);
      const ep = this.configs.get(request.manualOverride.provider);
      if (!ep) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:unsupported-override',
          title: `Manual override provider '${request.manualOverride.provider}' is not configured`,
          status: 422,
          category: 'permanent',
          code: 'UNSUPPORTED_MANUAL_OVERRIDE',
          retriable: false,
        });
      }
      const caps = ep.capabilities ?? DEFAULT_CAPABILITIES;
      if ((requireTools && !caps.tools) || (requireStructured && !caps.structuredOutput)) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:unsupported-override',
          title: `Manual override provider '${ep.provider}' lacks required capabilities`,
          status: 422,
          category: 'permanent',
          code: 'UNSUPPORTED_MANUAL_OVERRIDE',
          retriable: false,
        });
      }
      return {
        selectedProvider: ep.provider,
        selectedModelId: request.manualOverride.modelId,
        dataProcessingLocation: ep.provider === 'local-openai-compatible' ? 'local' : 'remote',
        reason: 'manual_override_honored',
        manualOverrideApplied: true,
      };
    }

    const candidates: ProviderEndpointConfig[] = [];
    for (const provider of this.policy.authorizedProviders) {
      if (provider === 'deterministic-fixture') continue;
      if (this.policy.localOnly && provider !== 'local-openai-compatible') continue;
      const ep = this.configs.get(provider);
      if (!ep) continue;
      const caps = ep.capabilities ?? DEFAULT_CAPABILITIES;
      if (requireTools && !caps.tools) continue;
      if (requireStructured && !caps.structuredOutput) continue;
      candidates.push(ep);
    }

    if (candidates.length === 0) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:no-eligible-provider',
        title: 'No authorized provider matches privacy and capability constraints',
        status: 422,
        category: 'security',
        code: 'NO_ELIGIBLE_PROVIDER',
        retriable: false,
      });
    }

    candidates.sort((a, b) => {
      if (request.preferLocal) {
        if (a.provider === 'local-openai-compatible' && b.provider !== 'local-openai-compatible') {
          return -1;
        }
        if (b.provider === 'local-openai-compatible' && a.provider !== 'local-openai-compatible') {
          return 1;
        }
      }
      const costA = a.pricingPerMillionTokens?.inputUsd ?? 0;
      const costB = b.pricingPerMillionTokens?.inputUsd ?? 0;
      return costA - costB;
    });

    const chosen = candidates[0];
    if (!chosen) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:no-eligible-provider',
        title: 'No eligible provider found',
        status: 422,
        category: 'security',
        code: 'NO_ELIGIBLE_PROVIDER',
        retriable: false,
      });
    }

    return {
      selectedProvider: chosen.provider,
      selectedModelId: chosen.defaultModelId,
      dataProcessingLocation: chosen.provider === 'local-openai-compatible' ? 'local' : 'remote',
      reason:
        request.preferLocal && chosen.provider === 'local-openai-compatible'
          ? 'local_preferred'
          : 'smart_cost_capability_route',
      manualOverrideApplied: false,
    };
  }

  /**
   * Executes a turn with strict REC-08 cost limit & no-silent-fallback enforcement.
   * Only falls back to providers listed in `request.allowedFallbacks` that also pass policy.
   */
  async invokeWithPolicy(
    request: RouteSelectionRequest,
    turnInput: ModelTurnInput,
  ): Promise<NormalizedProviderTurnResult> {
    if (this.cumulativeCostUsd >= this.costPolicy.maxCostUsd) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:cost-limit',
        title: `Cost budget exhausted ($${this.cumulativeCostUsd.toFixed(6)} >= $${this.costPolicy.maxCostUsd.toFixed(6)}); pausing and notifying Owner`,
        status: 402,
        category: 'resource',
        code: 'COST_BUDGET_EXHAUSTED',
        retriable: false,
      });
    }
    if (
      this.costPolicy.maxTotalTokens !== undefined &&
      this.cumulativeTokens >= this.costPolicy.maxTotalTokens
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:token-budget',
        title: 'Token budget exhausted; pausing and notifying Owner',
        status: 402,
        category: 'resource',
        code: 'TOKEN_BUDGET_EXHAUSTED',
        retriable: false,
      });
    }

    const decision = this.selectRoute(request);
    const attemptProviders: Array<{
      readonly provider: NativeProviderKind;
      readonly modelId: string;
    }> = [{ provider: decision.selectedProvider, modelId: decision.selectedModelId }];

    if (request.allowedFallbacks) {
      const requireTools = request.requireTools ?? true;
      const requireStructured = request.requireStructuredOutput ?? true;
      for (const fb of request.allowedFallbacks) {
        if (fb === decision.selectedProvider) continue;
        // Validate every explicit fallback against policy AND required capabilities before attempting
        assertProviderAuthorized(this.policy, fb);
        const fbConfig = this.configs.get(fb);
        if (!fbConfig) continue;
        const fbCaps = fbConfig.capabilities ?? DEFAULT_CAPABILITIES;
        if ((requireTools && !fbCaps.tools) || (requireStructured && !fbCaps.structuredOutput)) {
          continue;
        }
        attemptProviders.push({ provider: fb, modelId: fbConfig.defaultModelId });
      }
    }

    let lastErr: unknown;
    for (const target of attemptProviders) {
      const ep = this.configs.get(target.provider);
      if (!ep) continue;
      const client = createNativeProviderClient({
        config: ep,
        policy: this.policy,
        modelId: target.modelId,
      });
      try {
        const result = await client.invokeNormalizedTurn(turnInput);
        this.cumulativeTokens += result.usage.totalTokens;
        if (result.estimatedCostUsd !== null) {
          this.cumulativeCostUsd += result.estimatedCostUsd;
        }
        return result;
      } catch (err) {
        lastErr = err;
        // Auth failure (invalid key) or user cancel NEVER falls back automatically (REC-08)
        if (
          err instanceof RunnerProblemError &&
          (err.problem.code === 'PROVIDER_AUTH_FAILED' || err.problem.code === 'RUN_CANCELLED')
        ) {
          throw err;
        }
      }
    }

    throw lastErr;
  }

  /**
   * Executes a fixed benchmark turn across all authorized configured providers (`PERF-07`).
   */
  async runBenchmarkMatrix(turnInput: ModelTurnInput): Promise<readonly ProviderBenchmarkEntry[]> {
    const results: ProviderBenchmarkEntry[] = [];
    for (const provider of this.policy.authorizedProviders) {
      if (provider === 'deterministic-fixture') continue;
      const ep = this.configs.get(provider);
      if (!ep) continue;

      const startMs = performance.now();
      try {
        const client = createNativeProviderClient({ config: ep, policy: this.policy });
        const out = await client.invokeNormalizedTurn(turnInput);
        results.push({
          provider,
          modelId: out.modelId,
          status: 'PASS',
          latencyMs: out.latencyMs,
          attempts: out.attempts,
          usageStatus: out.usageStatus,
          usage: out.usage,
          estimatedCostUsd: out.estimatedCostUsd,
          dataProcessingLocation: out.dataProcessingLocation,
          errorCode: null,
        });
      } catch (err) {
        const latencyMs = Math.round((performance.now() - startMs) * 100) / 100;
        results.push({
          provider,
          modelId: ep.defaultModelId,
          status: 'FAIL',
          latencyMs,
          attempts: 1,
          usageStatus: 'unknown',
          usage: null,
          estimatedCostUsd: null,
          dataProcessingLocation: provider === 'local-openai-compatible' ? 'local' : 'remote',
          errorCode: err instanceof RunnerProblemError ? err.problem.code : 'UNKNOWN_ERROR',
        });
      }
    }
    return results;
  }

  getUsageSummary(): { readonly cumulativeCostUsd: number; readonly cumulativeTokens: number } {
    return {
      cumulativeCostUsd: Math.round(this.cumulativeCostUsd * 1_000_000) / 1_000_000,
      cumulativeTokens: this.cumulativeTokens,
    };
  }
}
