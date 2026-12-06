import {
  type ModelProviderKind,
  ModelProviderKindSchema,
  type ModelUsage,
  ModelUsageSchema,
} from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';

export type ModelEvidenceKind = 'live-provider' | 'deterministic-fixture';

export interface ProviderAuthorizationPolicy {
  readonly authorizedProviders: readonly ModelProviderKind[];
  readonly localOnly: boolean;
}

export interface ModelTurnInput {
  readonly systemPrompt: string;
  readonly messages: ReadonlyArray<{
    readonly role: 'user' | 'assistant' | 'tool';
    readonly content: string;
  }>;
  readonly signal?: AbortSignal;
}

export interface ModelTurnOutput {
  readonly rawToolCall: unknown;
  readonly usage: ModelUsage;
  readonly attempts: number;
  readonly evidenceKind: ModelEvidenceKind;
  readonly provider: ModelProviderKind;
  readonly modelId: string;
}

export interface ModelAdapter {
  readonly provider: ModelProviderKind;
  readonly modelId: string;
  readonly evidenceKind: ModelEvidenceKind;
  invokeTurn(input: ModelTurnInput): Promise<ModelTurnOutput>;
}

const EXTERNAL_PROVIDERS = new Set<ModelProviderKind>([
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
]);

/**
 * Enforces explicit provider authorization and `localOnly` isolation (007-A, 007-B, REC-01).
 * NEVER silently falls back from a local provider to an external cloud provider.
 */
export function assertProviderAuthorized(
  policy: ProviderAuthorizationPolicy,
  provider: ModelProviderKind,
): void {
  const validProvider = ModelProviderKindSchema.parse(provider);
  if (policy.localOnly && EXTERNAL_PROVIDERS.has(validProvider)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:unauthorized-fallback',
      title: `External provider '${validProvider}' is forbidden under local-only policy`,
      status: 403,
      category: 'security',
      code: 'UNAUTHORIZED_PROVIDER_FALLBACK',
      retriable: false,
    });
  }
  if (!policy.authorizedProviders.includes(validProvider)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:provider-not-authorized',
      title: `Provider '${validProvider}' is not in the authorized provider allowlist`,
      status: 403,
      category: 'security',
      code: 'UNAUTHORIZED_PROVIDER_FALLBACK',
      retriable: false,
    });
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep, rejectSleep) => {
    const cancelErr = () =>
      new RunnerProblemError({
        type: 'urn:agentic:problem:cancelled',
        title: 'Model retry sleep cancelled by AbortSignal',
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

export interface OpenAiCompatibleProviderOptions {
  readonly provider: Exclude<ModelProviderKind, 'deterministic-fixture'>;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly policy: ProviderAuthorizationPolicy;
}

/**
 * Real OpenAI-compatible HTTP provider adapter (supports OpenAI, OpenRouter, Ollama/LM Studio)
 * with REC-01 coordinated retry (`Retry-After` + exponential backoff + jitter) and AbortSignal support.
 */
export function createOpenAiCompatibleProvider(
  options: OpenAiCompatibleProviderOptions,
): ModelAdapter {
  assertProviderAuthorized(options.policy, options.provider);
  const maxRetries = options.maxRetries ?? 3;
  const baseBackoffMs = options.baseBackoffMs ?? 50;

  return {
    provider: options.provider,
    modelId: options.modelId,
    evidenceKind: 'live-provider',

    async invokeTurn(input: ModelTurnInput): Promise<ModelTurnOutput> {
      let attempt = 0;

      while (true) {
        if (input.signal?.aborted) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:cancelled',
            title: 'Model invocation cancelled by AbortSignal',
            status: 499,
            category: 'transient',
            code: 'RUN_CANCELLED',
            retriable: false,
          });
        }

        attempt += 1;
        const headers: Record<string, string> = {
          'content-type': 'application/json',
        };
        if (options.apiKey) {
          headers.authorization = `Bearer ${options.apiKey}`;
        }

        const fetchInit: RequestInit = {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: options.modelId,
            messages: [
              { role: 'system', content: input.systemPrompt },
              ...input.messages.map((m) => ({
                role: m.role === 'tool' ? 'user' : m.role,
                content: m.content,
              })),
            ],
            response_format: { type: 'json_object' },
          }),
        };
        if (input.signal) {
          fetchInit.signal = input.signal;
        }

        const res = await fetch(
          `${options.baseUrl.replace(/\/$/, '')}/v1/chat/completions`,
          fetchInit,
        );

        if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
          if (attempt > maxRetries) {
            throw new RunnerProblemError({
              type: 'urn:agentic:problem:provider-transient-exhausted',
              title: `Provider transient error (${res.status}) persisted after ${maxRetries} retries`,
              status: 503,
              category: 'transient',
              code: 'PROVIDER_RETRY_EXHAUSTED',
              retriable: true,
            });
          }

          const retryAfterRaw = res.headers.get('retry-after');
          const retryAfterSec =
            retryAfterRaw !== null ? Number.parseInt(retryAfterRaw, 10) : Number.NaN;
          const jitter = Math.floor(Math.random() * 15);
          const delayMs = !Number.isNaN(retryAfterSec)
            ? Math.min(30_000, Math.max(0, retryAfterSec * 1000))
            : Math.min(30_000, baseBackoffMs * 2 ** (attempt - 1) + jitter);

          await sleepAbortable(delayMs, input.signal);
          continue;
        }

        if (!res.ok) {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:provider-permanent-error',
            title: `Provider rejected request with status ${res.status}`,
            status: res.status >= 400 && res.status <= 599 ? res.status : 502,
            category: 'permanent',
            code: 'PROVIDER_REQUEST_FAILED',
            retriable: false,
          });
        }

        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        const content = json.choices?.[0]?.message?.content ?? '{}';
        let parsedToolCall: unknown;
        try {
          parsedToolCall = JSON.parse(content);
        } catch {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:invalid-model-output',
            title: 'Model returned non-JSON tool payload',
            status: 422,
            category: 'quality',
            code: 'INVALID_TOOL_CALL_JSON',
            retriable: false,
          });
        }

        const promptTokens = json.usage?.prompt_tokens ?? 0;
        const completionTokens = json.usage?.completion_tokens ?? 0;
        const totalTokens = json.usage?.total_tokens ?? promptTokens + completionTokens;

        return {
          rawToolCall: parsedToolCall,
          usage: ModelUsageSchema.parse({ promptTokens, completionTokens, totalTokens }),
          attempts: attempt,
          evidenceKind: 'live-provider',
          provider: options.provider,
          modelId: options.modelId,
        };
      }
    },
  };
}

export interface DeterministicFixtureStep {
  readonly rawToolCall: unknown;
  readonly usage?: ModelUsage;
}

/**
 * Deterministic fixture provider explicitly labeled `evidenceKind: 'deterministic-fixture'`
 * for CI & offline verification (never presented as live provider integration).
 */
export function createDeterministicFixtureProvider(
  steps: readonly DeterministicFixtureStep[],
  policy: ProviderAuthorizationPolicy,
): ModelAdapter {
  assertProviderAuthorized(policy, 'deterministic-fixture');
  let cursor = 0;

  return {
    provider: 'deterministic-fixture',
    modelId: 'fixture-v1',
    evidenceKind: 'deterministic-fixture',

    async invokeTurn(input: ModelTurnInput): Promise<ModelTurnOutput> {
      if (input.signal?.aborted) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:cancelled',
          title: 'Fixture run cancelled by AbortSignal',
          status: 499,
          category: 'transient',
          code: 'RUN_CANCELLED',
          retriable: false,
        });
      }
      const step = steps[cursor];
      cursor += 1;
      if (!step) {
        return {
          rawToolCall: { tool: 'finish', summary: 'Fixture completed' },
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          attempts: 1,
          evidenceKind: 'deterministic-fixture',
          provider: 'deterministic-fixture',
          modelId: 'fixture-v1',
        };
      }
      return {
        rawToolCall: step.rawToolCall,
        usage: step.usage ?? { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        attempts: 1,
        evidenceKind: 'deterministic-fixture',
        provider: 'deterministic-fixture',
        modelId: 'fixture-v1',
      };
    },
  };
}
