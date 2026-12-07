import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RunnerProblemError } from './errors.js';
import { inspectAndValidateWorktreeDiff, runHardenedGit } from './git-worktree.js';
import { redactProviderSecrets } from './provider-matrix.js';

export type CodingAdapterId = 'codex' | 'claude_code' | 'gemini_cli' | 'opencode';

export type AdapterAuthTier = 'tier1_byok_proxy' | 'tier2_opt_in_oauth';

export type AdapterRunState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'permission_denied'
  | 'auth_failed';

export interface AdapterCapabilities {
  readonly adapterId: CodingAdapterId;
  readonly version: string;
  readonly termsReference: string;
  readonly sandboxSupported: boolean;
  readonly controlledEgressSupported: boolean;
  readonly cancellationSupported: boolean;
  readonly approvalPolicySupported: boolean;
  readonly structuredOutputSupported: boolean;
  readonly resumeSupported: boolean;
  readonly supportedAuthTiers: readonly AdapterAuthTier[];
}

export interface AdapterAuthConfig {
  readonly tier: AdapterAuthTier;
  /** Tier 1: short-lived runner egress proxy token (never the real provider API key). */
  readonly ephemeralProxyToken?: string;
  /** Controlled Egress Gateway base URL (required for all internet-enabled adapters). */
  readonly egressProxyBaseUrl?: string;
  /** Tier 2: explicit Owner opt-in consent + scoped read-only credential file. */
  readonly optInOauthConsent?: boolean;
  readonly scopedCredentialPath?: string;
  /** Explicit secrets to scrub from any stdout/stderr diagnostic lines. */
  readonly redactSecrets?: readonly string[];
}

export interface AdapterPolicyGuards {
  readonly requireControlledEgress: boolean;
  readonly allowHostFallback: false;
  readonly allowHomeMount: false;
  readonly allowToolPermissionBypass: false;
  readonly allowedTools: readonly string[];
  readonly allowUnapprovedMcp: boolean;
  readonly maxExecutionMs: number;
}

export interface AdapterStartInput {
  readonly taskId: string;
  readonly worktreePath: string;
  readonly prompt: string;
  readonly modelId: string;
  readonly auth: AdapterAuthConfig;
  readonly policy: AdapterPolicyGuards;
  readonly signal?: AbortSignal;
}

export interface NormalizedAdapterEvent {
  readonly runId: string;
  readonly adapterId: CodingAdapterId;
  readonly seq: number;
  readonly type:
    | 'started'
    | 'tool_call'
    | 'tool_denied'
    | 'output'
    | 'usage'
    | 'error'
    | 'cancelled'
    | 'completed';
  readonly message: string;
  readonly toolName?: string;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
  readonly timestamp: string;
}

export interface AdapterExecutionResult {
  readonly runId: string;
  readonly adapterId: CodingAdapterId;
  readonly taskId: string;
  readonly state: AdapterRunState;
  readonly exitCode: number | null;
  readonly trustTierAuditLabel: AdapterAuthTier;
  /**
   * CLI exit 0 NEVER substitutes for QA + Independent Tech Lead review (`P06-02`).
   */
  readonly deliveryStatus: 'pending_qa_and_independent_review' | 'not_deliverable';
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  } | null;
  readonly events: readonly NormalizedAdapterEvent[];
  readonly errorCode: string | null;
}

export interface CodingAgentAdapter {
  readonly adapterId: CodingAdapterId;
  probeCapabilities(): Promise<AdapterCapabilities>;
  start(input: AdapterStartInput): Promise<AdapterRunHandle>;
}

export interface AdapterRunHandle {
  readonly runId: string;
  readonly adapterId: CodingAdapterId;
  cancel(reason?: string): Promise<void>;
  collectResult(): Promise<AdapterExecutionResult>;
  dispose(): Promise<void>;
}

const FORBIDDEN_BYPASS_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '--no-sandbox',
  '-y',
]);

const FORBIDDEN_BYPASS_VALUES = new Set([
  'danger-full-access',
  'bypassPermissions',
  'bypass-permissions',
  'yolo',
]);

function assertLoopbackEgressUrl(rawUrl: string | undefined, adapterId: CodingAdapterId): void {
  if (!rawUrl) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:controlled-egress-required',
      title: `Adapter '${adapterId}' requires a Runner-owned loopback Controlled Egress Gateway URL`,
      status: 403,
      category: 'security',
      code: 'UNSUPPORTED_BY_POLICY',
      retriable: false,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:controlled-egress-required',
      title: `Invalid egress proxy URL for adapter '${adapterId}'`,
      status: 403,
      category: 'security',
      code: 'UNSUPPORTED_BY_POLICY',
      retriable: false,
    });
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  if (parsed.protocol !== 'http:' || !isLoopback || parsed.username || parsed.password) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:controlled-egress-required',
      title: `Adapter '${adapterId}' requires a clean loopback HTTP Controlled Egress Gateway URL`,
      status: 403,
      category: 'security',
      code: 'UNSUPPORTED_BY_POLICY',
      retriable: false,
    });
  }
}

/**
 * Validates that an adapter and its launch request strictly satisfy `SB-06`, `SEC-09`, and
 * `CODING_ADAPTERS.md` policy constraints. Fails closed with `UNSUPPORTED_BY_POLICY`.
 */
export function assertAdapterPolicyCompliant(
  caps: AdapterCapabilities,
  input: AdapterStartInput,
  cliArgs: readonly string[],
): void {
  if (
    !caps.sandboxSupported ||
    !caps.controlledEgressSupported ||
    !caps.cancellationSupported ||
    !caps.approvalPolicySupported
  ) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:unsupported-adapter-policy',
      title: `Adapter '${caps.adapterId}' lacks mandatory sandbox/egress/cancel/approval capabilities`,
      status: 403,
      category: 'security',
      code: 'UNSUPPORTED_BY_POLICY',
      retriable: false,
    });
  }

  for (const arg of cliArgs) {
    const [flagName, flagVal] = arg.split('=', 2);
    if (
      FORBIDDEN_BYPASS_FLAGS.has(arg) ||
      (flagName && FORBIDDEN_BYPASS_FLAGS.has(flagName)) ||
      FORBIDDEN_BYPASS_VALUES.has(arg) ||
      (flagVal && FORBIDDEN_BYPASS_VALUES.has(flagVal))
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:tool-permission-bypass',
        title: `Forbidden permission-bypass CLI argument '${arg}' rejected for '${caps.adapterId}'`,
        status: 403,
        category: 'security',
        code: 'UNSUPPORTED_BY_POLICY',
        retriable: false,
      });
    }
  }

  if (!caps.supportedAuthTiers.includes(input.auth.tier)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:unsupported-auth-tier',
      title: `Auth tier '${input.auth.tier}' is not supported by adapter '${caps.adapterId}'`,
      status: 403,
      category: 'security',
      code: 'UNSUPPORTED_BY_POLICY',
      retriable: false,
    });
  }

  if (input.policy.requireControlledEgress) {
    assertLoopbackEgressUrl(input.auth.egressProxyBaseUrl, caps.adapterId);
  }

  if (input.auth.tier === 'tier1_byok_proxy') {
    if (!input.auth.ephemeralProxyToken || input.auth.ephemeralProxyToken.trim().length < 8) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:missing-proxy-token',
        title: `Tier 1 BYOK adapter '${caps.adapterId}' requires an ephemeral proxy token`,
        status: 401,
        category: 'security',
        code: 'ADAPTER_AUTH_FAILED',
        retriable: false,
      });
    }
    // Reject real provider keys being passed directly into the adapter subprocess env (SB-10)
    if (
      input.auth.ephemeralProxyToken.startsWith('sk-') ||
      input.auth.ephemeralProxyToken.startsWith('AIza')
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:raw-secret-in-sandbox',
        title: `Real API key must never be passed into Tier 1 adapter '${caps.adapterId}'; use ephemeral proxy token`,
        status: 403,
        category: 'security',
        code: 'UNSUPPORTED_BY_POLICY',
        retriable: false,
      });
    }
  } else if (input.auth.tier === 'tier2_opt_in_oauth') {
    if (!input.auth.optInOauthConsent || !input.auth.scopedCredentialPath) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:tier2-oauth-consent-required',
        title: `Tier 2 OAuth for '${caps.adapterId}' requires explicit opt-in consent and scoped credential path`,
        status: 403,
        category: 'security',
        code: 'UNSUPPORTED_BY_POLICY',
        retriable: false,
      });
    }
  }
}

/**
 * Builds a minimal scrubbed environment for a coding adapter subprocess:
 * strips host `$HOME`, `USERPROFILE`, `DOCKER_HOST`, real API keys, and ambient tokens.
 */
export function buildScrubbedAdapterEnv(
  adapterId: CodingAdapterId,
  input: AdapterStartInput,
): NodeJS.ProcessEnv {
  // Isolate HOME / USERPROFILE to a worktree-local subdir so CLIs never read host ~/.ssh or ~/.aws
  const isolatedHome = join(input.worktreePath, '.agentic-home');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    AGENTIC_TASK_ID: input.taskId,
    AGENTIC_ADAPTER_ID: adapterId,
    AGENTIC_TRUST_TIER: input.auth.tier,
    AGENTIC_ALLOW_UNAPPROVED_MCP: input.policy.allowUnapprovedMcp ? '1' : '0',
    AGENTIC_ALLOWED_TOOLS: input.policy.allowedTools.join(','),
  };

  if (input.auth.egressProxyBaseUrl) {
    env.HTTP_PROXY = input.auth.egressProxyBaseUrl;
    env.HTTPS_PROXY = input.auth.egressProxyBaseUrl;
    env.NO_PROXY = '127.0.0.1,localhost';
    if (adapterId === 'codex') {
      env.OPENAI_BASE_URL = input.auth.egressProxyBaseUrl;
      env.OPENAI_API_KEY = input.auth.ephemeralProxyToken ?? '';
    } else if (adapterId === 'claude_code') {
      env.ANTHROPIC_BASE_URL = input.auth.egressProxyBaseUrl;
      env.ANTHROPIC_API_KEY = input.auth.ephemeralProxyToken ?? '';
    } else if (adapterId === 'gemini_cli') {
      env.GEMINI_API_BASE_URL = input.auth.egressProxyBaseUrl;
      env.GEMINI_API_KEY = input.auth.ephemeralProxyToken ?? '';
    } else if (adapterId === 'opencode') {
      env.OPENCODE_BASE_URL = input.auth.egressProxyBaseUrl;
      env.OPENCODE_API_KEY = input.auth.ephemeralProxyToken ?? '';
    }
  }

  if (input.auth.tier === 'tier2_opt_in_oauth' && input.auth.scopedCredentialPath) {
    env.AGENTIC_SCOPED_CREDENTIAL_PATH = input.auth.scopedCredentialPath;
  }

  return env;
}

export interface HeadlessCliAdapterSpec {
  readonly adapterId: CodingAdapterId;
  readonly command: string;
  readonly capabilities: AdapterCapabilities;
  readonly buildArgs: (input: AdapterStartInput) => readonly string[];
  readonly parseJsonLine: (
    line: string,
    ctx: { readonly runId: string; readonly adapterId: CodingAdapterId; readonly seq: number },
  ) => NormalizedAdapterEvent | null;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  }
}

/**
 * Shared policy-controlled headless CLI adapter runner used by Codex, Claude Code,
 * Gemini CLI, and OpenCode adapters (`P06-02` & `P06-03`).
 */
export function createHeadlessCliAdapter(spec: HeadlessCliAdapterSpec): CodingAgentAdapter {
  return {
    adapterId: spec.adapterId,

    async probeCapabilities(): Promise<AdapterCapabilities> {
      return spec.capabilities;
    },

    async start(input: AdapterStartInput): Promise<AdapterRunHandle> {
      const args = spec.buildArgs(input);
      assertAdapterPolicyCompliant(spec.capabilities, input, args);

      const runId = `run-${spec.adapterId}-${randomUUID().slice(0, 8)}`;
      const events: NormalizedAdapterEvent[] = [];
      let seq = 0;
      let cancelled = false;
      let permissionDenied = false;
      let authFailed = false;
      let errorCode: string | null = null;
      let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;

      const secrets = [
        ...(input.auth.redactSecrets ?? []),
        ...(input.auth.ephemeralProxyToken ? [input.auth.ephemeralProxyToken] : []),
      ];

      const pushEvent = (
        partial: Omit<NormalizedAdapterEvent, 'runId' | 'adapterId' | 'seq' | 'timestamp'>,
      ) => {
        seq += 1;
        events.push({
          runId,
          adapterId: spec.adapterId,
          seq,
          timestamp: new Date().toISOString(),
          ...partial,
          message: redactProviderSecrets(partial.message, secrets),
        });
      };

      pushEvent({
        type: 'started',
        message: `Started ${spec.adapterId} for task ${input.taskId} under ${input.auth.tier}`,
      });

      const env = buildScrubbedAdapterEnv(spec.adapterId, input);
      const child = spawn(spec.command, [...args], {
        cwd: input.worktreePath,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });

      const handleLine = (rawLine: string) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        const parsed = spec.parseJsonLine(trimmed, {
          runId,
          adapterId: spec.adapterId,
          seq: seq + 1,
        });
        if (!parsed) {
          pushEvent({ type: 'output', message: trimmed });
          return;
        }

        // Enforce tool/MCP permission allowlist on normalized tool calls (SB-06 / SEC-09)
        if (parsed.type === 'tool_call' && parsed.toolName) {
          const isMcp = parsed.toolName.startsWith('mcp:');
          const allowed = isMcp
            ? input.policy.allowUnapprovedMcp
            : input.policy.allowedTools.includes(parsed.toolName);
          if (!allowed) {
            permissionDenied = true;
            errorCode = isMcp ? 'UNAPPROVED_MCP_DENIED' : 'TOOL_PERMISSION_DENIED';
            pushEvent({
              type: 'tool_denied',
              toolName: parsed.toolName,
              message: `Denied unauthorized tool '${parsed.toolName}'`,
            });
            killProcessTree(child);
            return;
          }
        }

        if (parsed.type === 'tool_denied') {
          permissionDenied = true;
          errorCode = 'TOOL_PERMISSION_DENIED';
        }
        if (parsed.type === 'error' && /auth|401|unauthorized|invalid.*key/i.test(parsed.message)) {
          authFailed = true;
          errorCode = 'ADAPTER_AUTH_FAILED';
        }
        if (parsed.usage) {
          usage = parsed.usage;
        }

        seq += 1;
        events.push({
          ...parsed,
          seq,
          message: redactProviderSecrets(parsed.message, secrets),
        });
      };

      let stdoutBuf = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });

      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          const clean = line.trim();
          if (clean) {
            if (/auth|401|unauthorized|invalid.*key/i.test(clean)) {
              authFailed = true;
              errorCode = 'ADAPTER_AUTH_FAILED';
            }
            pushEvent({ type: 'error', message: clean });
          }
        }
      });

      const cancelImpl = async (reason?: string): Promise<void> => {
        if (cancelled) return;
        cancelled = true;
        errorCode = 'RUN_CANCELLED';
        pushEvent({
          type: 'cancelled',
          message: reason ?? 'Adapter execution cancelled by AbortSignal/Owner',
        });
        killProcessTree(child);
      };

      const onAbort = () => {
        void cancelImpl('Aborted via AbortSignal');
      };
      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timeoutTimer = setTimeout(() => {
        void cancelImpl(`Execution timeout (${input.policy.maxExecutionMs}ms) exceeded`);
      }, input.policy.maxExecutionMs);

      const completionPromise = new Promise<AdapterExecutionResult>((resolve) => {
        child.on('error', (err) => {
          clearTimeout(timeoutTimer);
          input.signal?.removeEventListener('abort', onAbort);
          errorCode = 'ADAPTER_SPAWN_FAILED';
          pushEvent({ type: 'error', message: err.message });
          resolve({
            runId,
            adapterId: spec.adapterId,
            taskId: input.taskId,
            state: 'failed',
            exitCode: null,
            trustTierAuditLabel: input.auth.tier,
            deliveryStatus: 'not_deliverable',
            changedFiles: [],
            diffText: '',
            usage,
            events,
            errorCode,
          });
        });

        child.on('close', async (code) => {
          clearTimeout(timeoutTimer);
          input.signal?.removeEventListener('abort', onAbort);
          if (stdoutBuf.trim()) handleLine(stdoutBuf);
          if (stderrBuf.trim()) pushEvent({ type: 'error', message: stderrBuf.trim() });

          let state: AdapterRunState;
          if (permissionDenied) {
            state = 'permission_denied';
          } else if (authFailed) {
            state = 'auth_failed';
          } else if (cancelled) {
            state = 'cancelled';
          } else if (code === 0) {
            state = 'completed';
            pushEvent({ type: 'completed', message: `${spec.adapterId} finished (exit 0)` });
          } else {
            state = 'failed';
            errorCode = errorCode ?? `ADAPTER_EXIT_${code ?? 'NULL'}`;
          }

          let changedFiles: readonly string[] = [];
          let diffText = '';
          try {
            const diffInfo = await inspectAndValidateWorktreeDiff(input.worktreePath);
            changedFiles = diffInfo.changedFiles;
            const diffCmd = await runHardenedGit(input.worktreePath, ['diff']);
            diffText = diffCmd.stdout;
          } catch {
            // Worktree may not be a Git checkout in minimal negative probes
          }

          resolve({
            runId,
            adapterId: spec.adapterId,
            taskId: input.taskId,
            state,
            exitCode: code,
            trustTierAuditLabel: input.auth.tier,
            // Even exit 0 is NEVER delivered until QA + Independent Tech Lead review pass!
            deliveryStatus:
              state === 'completed' ? 'pending_qa_and_independent_review' : 'not_deliverable',
            changedFiles,
            diffText,
            usage,
            events,
            errorCode,
          });
        });
      });

      return {
        runId,
        adapterId: spec.adapterId,
        cancel: cancelImpl,
        collectResult: () => completionPromise,
        async dispose(): Promise<void> {
          clearTimeout(timeoutTimer);
          input.signal?.removeEventListener('abort', onAbort);
          if (child.exitCode === null) {
            killProcessTree(child);
          }
        },
      };
    },
  };
}

export interface AdapterFactoryOptions {
  readonly command?: string;
  readonly extraArgs?: readonly string[];
  readonly capabilitiesOverride?: Partial<AdapterCapabilities>;
}

/**
 * Codex headless programmatic CLI adapter (`codex exec --json`, `P06-02`).
 */
export function createCodexAdapter(options?: AdapterFactoryOptions): CodingAgentAdapter {
  const capabilities: AdapterCapabilities = {
    adapterId: 'codex',
    version: 'codex-cli-headless-v1',
    termsReference: 'https://openai.com/policies/terms-of-use',
    sandboxSupported: true,
    controlledEgressSupported: true,
    cancellationSupported: true,
    approvalPolicySupported: true,
    structuredOutputSupported: true,
    resumeSupported: true,
    supportedAuthTiers: ['tier1_byok_proxy', 'tier2_opt_in_oauth'],
    ...options?.capabilitiesOverride,
  };

  return createHeadlessCliAdapter({
    adapterId: 'codex',
    command: options?.command ?? 'codex',
    capabilities,
    buildArgs(input) {
      return [
        ...(options?.extraArgs ?? []),
        'exec',
        '--json',
        '--model',
        input.modelId,
        '--sandbox',
        'workspace-write',
        input.prompt,
      ];
    },
    parseJsonLine(line, ctx) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      const evType = typeof obj.type === 'string' ? obj.type : '';
      if (evType === 'item.tool_call' || evType === 'tool_call') {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'tool_call',
          ...(typeof obj.tool === 'string' ? { toolName: obj.tool } : {}),
          message:
            typeof obj.message === 'string' ? obj.message : `Tool call ${String(obj.tool ?? '')}`,
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
        const u = obj.usage as { input_tokens?: number; output_tokens?: number };
        const inputTokens = u.input_tokens ?? 0;
        const outputTokens = u.output_tokens ?? 0;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'usage',
          message: 'Codex turn usage recorded',
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'error') {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'error',
          message: typeof obj.message === 'string' ? obj.message : 'Codex error',
          timestamp: new Date().toISOString(),
        };
      }
      return {
        runId: ctx.runId,
        adapterId: ctx.adapterId,
        seq: ctx.seq,
        type: 'output',
        message: typeof obj.message === 'string' ? obj.message : line,
        timestamp: new Date().toISOString(),
      };
    },
  });
}

/**
 * Claude Code headless programmatic CLI adapter (`claude -p --output-format stream-json`, `P06-02`).
 */
export function createClaudeCodeAdapter(options?: AdapterFactoryOptions): CodingAgentAdapter {
  const capabilities: AdapterCapabilities = {
    adapterId: 'claude_code',
    version: 'claude-code-headless-v1',
    termsReference: 'https://www.anthropic.com/legal/consumer-terms',
    sandboxSupported: true,
    controlledEgressSupported: true,
    cancellationSupported: true,
    approvalPolicySupported: true,
    structuredOutputSupported: true,
    resumeSupported: true,
    supportedAuthTiers: ['tier1_byok_proxy', 'tier2_opt_in_oauth'],
    ...options?.capabilitiesOverride,
  };

  return createHeadlessCliAdapter({
    adapterId: 'claude_code',
    command: options?.command ?? 'claude',
    capabilities,
    buildArgs(input) {
      return [
        ...(options?.extraArgs ?? []),
        '-p',
        input.prompt,
        '--output-format',
        'stream-json',
        '--model',
        input.modelId,
        '--permission-mode',
        'default',
      ];
    },
    parseJsonLine(line, ctx) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      const evType = typeof obj.type === 'string' ? obj.type : '';
      if (evType === 'tool_use') {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'tool_call',
          ...(typeof obj.name === 'string' ? { toolName: obj.name } : {}),
          message: `Claude Code tool_use: ${String(obj.name ?? 'unknown')}`,
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'result' && obj.usage && typeof obj.usage === 'object') {
        const u = obj.usage as { input_tokens?: number; output_tokens?: number };
        const inputTokens = u.input_tokens ?? 0;
        const outputTokens = u.output_tokens ?? 0;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'usage',
          message: 'Claude Code result usage recorded',
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'error' || obj.is_error === true) {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'error',
          message:
            typeof obj.error === 'string' ? obj.error : String(obj.message ?? 'Claude Code error'),
          timestamp: new Date().toISOString(),
        };
      }
      return {
        runId: ctx.runId,
        adapterId: ctx.adapterId,
        seq: ctx.seq,
        type: 'output',
        message: typeof obj.message === 'string' ? obj.message : line,
        timestamp: new Date().toISOString(),
      };
    },
  });
}

/**
 * Gemini CLI headless structured adapter (`gemini --output-format stream-json`, `P06-03`).
 */
export function createGeminiCliAdapter(options?: AdapterFactoryOptions): CodingAgentAdapter {
  const capabilities: AdapterCapabilities = {
    adapterId: 'gemini_cli',
    version: 'gemini-cli-headless-v1',
    termsReference: 'https://ai.google.dev/gemini-api/terms',
    sandboxSupported: true,
    controlledEgressSupported: true,
    cancellationSupported: true,
    approvalPolicySupported: true,
    structuredOutputSupported: true,
    resumeSupported: false,
    supportedAuthTiers: ['tier1_byok_proxy', 'tier2_opt_in_oauth'],
    ...options?.capabilitiesOverride,
  };

  return createHeadlessCliAdapter({
    adapterId: 'gemini_cli',
    command: options?.command ?? 'gemini',
    capabilities,
    buildArgs(input) {
      return [
        ...(options?.extraArgs ?? []),
        '--output-format',
        'stream-json',
        '--model',
        input.modelId,
        '-p',
        input.prompt,
      ];
    },
    parseJsonLine(line, ctx) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      const evType = typeof obj.type === 'string' ? obj.type : '';
      if (evType === 'tool_use' || evType === 'function_call') {
        const toolName =
          typeof obj.tool_name === 'string'
            ? obj.tool_name
            : typeof obj.name === 'string'
              ? obj.name
              : undefined;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'tool_call',
          ...(toolName ? { toolName } : {}),
          message: `Gemini CLI tool_use: ${toolName ?? 'unknown'}`,
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'result' && obj.stats && typeof obj.stats === 'object') {
        const s = obj.stats as {
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
        };
        const inputTokens = s.input_tokens ?? 0;
        const outputTokens = s.output_tokens ?? 0;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'usage',
          message: 'Gemini CLI usage recorded',
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: s.total_tokens ?? inputTokens + outputTokens,
          },
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'error') {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'error',
          message: typeof obj.message === 'string' ? obj.message : 'Gemini CLI error',
          timestamp: new Date().toISOString(),
        };
      }
      return {
        runId: ctx.runId,
        adapterId: ctx.adapterId,
        seq: ctx.seq,
        type: 'output',
        message: typeof obj.message === 'string' ? obj.message : line,
        timestamp: new Date().toISOString(),
      };
    },
  });
}

/**
 * OpenCode noninteractive CLI/SDK adapter (`opencode run --format json`, `P06-03`).
 */
export function createOpenCodeAdapter(options?: AdapterFactoryOptions): CodingAgentAdapter {
  const capabilities: AdapterCapabilities = {
    adapterId: 'opencode',
    version: 'opencode-cli-headless-v1',
    termsReference: 'https://opencode.ai/docs',
    sandboxSupported: true,
    controlledEgressSupported: true,
    cancellationSupported: true,
    approvalPolicySupported: true,
    structuredOutputSupported: true,
    resumeSupported: true,
    supportedAuthTiers: ['tier1_byok_proxy', 'tier2_opt_in_oauth'],
    ...options?.capabilitiesOverride,
  };

  return createHeadlessCliAdapter({
    adapterId: 'opencode',
    command: options?.command ?? 'opencode',
    capabilities,
    buildArgs(input) {
      return [
        ...(options?.extraArgs ?? []),
        'run',
        '--format',
        'json',
        '--model',
        input.modelId,
        input.prompt,
      ];
    },
    parseJsonLine(line, ctx) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      const evType = typeof obj.type === 'string' ? obj.type : '';
      if (evType === 'tool_use' || evType === 'tool_call') {
        const toolName =
          typeof obj.tool === 'string'
            ? obj.tool
            : typeof obj.name === 'string'
              ? obj.name
              : undefined;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'tool_call',
          ...(toolName ? { toolName } : {}),
          message: `OpenCode tool: ${toolName ?? 'unknown'}`,
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'step_finish' && obj.tokens && typeof obj.tokens === 'object') {
        const t = obj.tokens as { input?: number; output?: number };
        const inputTokens = t.input ?? 0;
        const outputTokens = t.output ?? 0;
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'usage',
          message: 'OpenCode usage recorded',
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          timestamp: new Date().toISOString(),
        };
      }
      if (evType === 'error') {
        return {
          runId: ctx.runId,
          adapterId: ctx.adapterId,
          seq: ctx.seq,
          type: 'error',
          message: typeof obj.message === 'string' ? obj.message : 'OpenCode error',
          timestamp: new Date().toISOString(),
        };
      }
      return {
        runId: ctx.runId,
        adapterId: ctx.adapterId,
        seq: ctx.seq,
        type: 'output',
        message: typeof obj.message === 'string' ? obj.message : line,
        timestamp: new Date().toISOString(),
      };
    },
  });
}

/**
 * Probes capabilities across all four required MVP coding agent adapters (`P06-03`).
 */
export async function probeAllFourCodingAdapters(): Promise<readonly AdapterCapabilities[]> {
  const adapters = [
    createCodexAdapter(),
    createClaudeCodeAdapter(),
    createGeminiCliAdapter(),
    createOpenCodeAdapter(),
  ];
  return Promise.all(adapters.map((a) => a.probeCapabilities()));
}
