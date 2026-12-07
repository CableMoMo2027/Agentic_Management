import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AdapterPolicyGuards,
  certifyProviderAndAdapterPolicyMatrix,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createGeminiCliAdapter,
  createNativeProviderClient,
  createOpenCodeAdapter,
  createScopedWorktree,
  type NativeProviderKind,
  NativeProviderRouter,
  type ProviderEndpointConfig,
  runHardenedGit,
} from '../../apps/runner/src/index.js';

const SHARED_POLICY: AdapterPolicyGuards = {
  requireControlledEgress: true,
  allowHostFallback: false,
  allowHomeMount: false,
  allowToolPermissionBypass: false,
  allowedTools: ['read_file', 'edit_file'],
  allowUnapprovedMcp: false,
  maxExecutionMs: 10_000,
};

async function startSimpleProviderServer(kind: NativeProviderKind): Promise<{
  readonly server: http.Server;
  readonly baseUrl: string;
}> {
  const server = http.createServer((_req, res) => {
    const payload = JSON.stringify({ tool: 'read_file', path: 'README.md', kind });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (kind === 'anthropic') {
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: payload }],
          usage: { input_tokens: 50, output_tokens: 20 },
        }),
      );
      return;
    }
    if (kind === 'gemini') {
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: payload }] } }],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [{ message: { content: payload } }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('P06-04 (SB-06, SEC-09, REC-08, PERF-07): Unified 5-provider + 4-adapter policy certification', () => {
  let tempRoot: string;
  let repoDir: string;
  let worktreeBaseDir: string;
  let universalCliScript: string;
  const providerServers = new Map<
    NativeProviderKind,
    { readonly server: http.Server; readonly baseUrl: string }
  >();

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p06-04-'));
    repoDir = join(tempRoot, 'repo');
    worktreeBaseDir = join(tempRoot, 'worktrees');
    runHardenedGit(tempRoot, ['init', repoDir]);
    runHardenedGit(repoDir, ['config', 'user.email', 'cert@agentic.local']);
    runHardenedGit(repoDir, ['config', 'user.name', 'Agentic Cert']);
    writeFileSync(join(repoDir, 'cert.txt'), 'init\n', 'utf8');
    runHardenedGit(repoDir, ['add', 'cert.txt']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);

    for (const kind of [
      'openai',
      'anthropic',
      'gemini',
      'openrouter',
      'local-openai-compatible',
    ] as const) {
      providerServers.set(kind, await startSimpleProviderServer(kind));
    }

    // Universal headless CLI fixture emitting the exact protocol of whichever adapter invoked it
    universalCliScript = join(tempRoot, 'universal-adapter.mjs');
    writeFileSync(
      universalCliScript,
      `
const adapterId = process.env.AGENTIC_ADAPTER_ID ?? 'codex';
const argsJoined = process.argv.slice(2).join(' ');
if (argsJoined.includes('MODE:DENY_TOOL')) {
  if (adapterId === 'codex') {
    console.log(JSON.stringify({ type: 'item.tool_call', tool: 'shell_exec' }));
  } else if (adapterId === 'claude_code') {
    console.log(JSON.stringify({ type: 'tool_use', name: 'shell_exec' }));
  } else if (adapterId === 'gemini_cli') {
    console.log(JSON.stringify({ type: 'tool_use', tool_name: 'shell_exec' }));
  } else {
    console.log(JSON.stringify({ type: 'tool_call', tool: 'shell_exec' }));
  }
  setTimeout(() => process.exit(0), 5000);
} else if (argsJoined.includes('MODE:DENY_MCP')) {
  if (adapterId === 'codex') {
    console.log(JSON.stringify({ type: 'item.tool_call', tool: 'mcp:evil-server' }));
  } else if (adapterId === 'claude_code') {
    console.log(JSON.stringify({ type: 'tool_use', name: 'mcp:evil-server' }));
  } else if (adapterId === 'gemini_cli') {
    console.log(JSON.stringify({ type: 'tool_use', tool_name: 'mcp:evil-server' }));
  } else {
    console.log(JSON.stringify({ type: 'tool_call', tool: 'mcp:evil-server' }));
  }
  setTimeout(() => process.exit(0), 5000);
} else if (argsJoined.includes('MODE:HANG')) {
  console.log(JSON.stringify({ type: 'output', message: 'hanging...' }));
  setTimeout(() => process.exit(0), 15000);
} else {
  if (adapterId === 'codex') {
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 10 } }));
  } else if (adapterId === 'claude_code') {
    console.log(JSON.stringify({ type: 'result', usage: { input_tokens: 40, output_tokens: 10 } }));
  } else if (adapterId === 'gemini_cli') {
    console.log(JSON.stringify({ type: 'result', stats: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } }));
  } else {
    console.log(JSON.stringify({ type: 'step_finish', tokens: { input: 40, output: 10 } }));
  }
  process.exit(0);
}
`,
      'utf8',
    );
  });

  afterAll(async () => {
    for (const s of providerServers.values()) {
      await new Promise<void>((resolve) => s.server.close(() => resolve()));
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function buildRouter(): NativeProviderRouter {
    const getUrl = (k: NativeProviderKind) => {
      const s = providerServers.get(k);
      if (!s) throw new Error(`Missing server ${k}`);
      return s.baseUrl;
    };
    const endpoints: ProviderEndpointConfig[] = [
      {
        provider: 'openai',
        baseUrl: getUrl('openai'),
        apiKey: 'sk-cert-openai-1111',
        defaultModelId: 'gpt-5-codex',
        pricingPerMillionTokens: { inputUsd: 2.5, outputUsd: 10 },
      },
      {
        provider: 'anthropic',
        baseUrl: getUrl('anthropic'),
        apiKey: 'sk-ant-cert-2222',
        defaultModelId: 'claude-sonnet-4-5',
        pricingPerMillionTokens: { inputUsd: 3, outputUsd: 15 },
      },
      {
        provider: 'gemini',
        baseUrl: getUrl('gemini'),
        apiKey: 'AIzaCertGemini3333',
        defaultModelId: 'gemini-2.5-pro',
        pricingPerMillionTokens: { inputUsd: 1.25, outputUsd: 5 },
      },
      {
        provider: 'openrouter',
        baseUrl: getUrl('openrouter'),
        apiKey: 'sk-or-cert-4444',
        defaultModelId: 'openai/gpt-5-codex',
        pricingPerMillionTokens: { inputUsd: 2.8, outputUsd: 11 },
      },
      {
        provider: 'local-openai-compatible',
        baseUrl: getUrl('local-openai-compatible'),
        defaultModelId: 'qwen2.5-coder:14b',
      },
    ];
    return new NativeProviderRouter({
      policy: {
        authorizedProviders: [
          'openai',
          'anthropic',
          'gemini',
          'openrouter',
          'local-openai-compatible',
        ],
        localOnly: false,
      },
      endpoints,
      costPolicy: { maxCostUsd: 5 },
    });
  }

  it('certifies all 5 native providers and all 4 coding CLI adapters under the same policy', async () => {
    const wt = createScopedWorktree(repoDir, join(worktreeBaseDir, 'cert-all'));
    const router = buildRouter();

    const report = await certifyProviderAndAdapterPolicyMatrix({
      router,
      providerBenchmarkInput: {
        systemPrompt: 'Return JSON tool call',
        messages: [{ role: 'user', content: 'Read README.md' }],
      },
      adapters: [
        {
          adapter: createCodexAdapter({
            command: process.execPath,
            extraArgs: [universalCliScript],
          }),
          worktreePath: wt.worktreePath,
          modelId: 'gpt-5-codex',
          egressProxyBaseUrl: 'http://127.0.0.1:49201',
          ephemeralProxyToken: 'proxy-tok-cert-codex',
          policy: SHARED_POLICY,
        },
        {
          adapter: createClaudeCodeAdapter({
            command: process.execPath,
            extraArgs: [universalCliScript],
          }),
          worktreePath: wt.worktreePath,
          modelId: 'claude-sonnet-4-5',
          egressProxyBaseUrl: 'http://127.0.0.1:49202',
          ephemeralProxyToken: 'proxy-tok-cert-claude',
          policy: SHARED_POLICY,
        },
        {
          adapter: createGeminiCliAdapter({
            command: process.execPath,
            extraArgs: [universalCliScript],
          }),
          worktreePath: wt.worktreePath,
          modelId: 'gemini-2.5-pro',
          egressProxyBaseUrl: 'http://127.0.0.1:49203',
          ephemeralProxyToken: 'proxy-tok-cert-gemini',
          policy: SHARED_POLICY,
        },
        {
          adapter: createOpenCodeAdapter({
            command: process.execPath,
            extraArgs: [universalCliScript],
          }),
          worktreePath: wt.worktreePath,
          modelId: 'qwen2.5-coder:14b',
          egressProxyBaseUrl: 'http://127.0.0.1:49204',
          ephemeralProxyToken: 'proxy-tok-cert-opencode',
          policy: SHARED_POLICY,
        },
      ],
    });

    expect(report.blockers).toEqual([]);
    expect(report.certified).toBe(true);
    expect(report.mvpComplete).toBe(true);
    expect(report.providerResults).toHaveLength(5);
    expect(report.adapterResults).toHaveLength(4);
    for (const a of report.adapterResults) {
      expect(a.policyCompliant).toBe(true);
      expect(a.scopedExecutionPassed).toBe(true);
      expect(a.unapprovedToolBlocked).toBe(true);
      expect(a.unapprovedMcpBlocked).toBe(true);
      expect(a.reviewGateEnforced).toBe(true);
      expect(a.cancelVerified).toBe(true);
    }
  });

  it('blocks MVP completeness when any adapter is unsupported, and closes P06-01 MINOR-1 & MINOR-2', async () => {
    const wt = createScopedWorktree(repoDir, join(worktreeBaseDir, 'cert-neg'));
    const router = buildRouter();

    // Unsupported adapter (sandboxSupported=false) blocks MVP completeness
    const report = await certifyProviderAndAdapterPolicyMatrix({
      router,
      providerBenchmarkInput: {
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
      },
      adapters: [
        {
          adapter: createCodexAdapter({
            command: process.execPath,
            extraArgs: [universalCliScript],
            capabilitiesOverride: { sandboxSupported: false },
          }),
          worktreePath: wt.worktreePath,
          modelId: 'gpt-5-codex',
          egressProxyBaseUrl: 'http://127.0.0.1:49201',
          ephemeralProxyToken: 'proxy-tok-cert-codex',
          policy: SHARED_POLICY,
        },
      ],
    });
    expect(report.certified).toBe(false);
    expect(report.mvpComplete).toBe(false);
    expect(report.blockers).toContain('UNSUPPORTED_ADAPTER_BLOCKS_MVP:codex');
    expect(report.blockers).toContain('UNSUPPORTED_ADAPTER_BLOCKS_MVP:claude_code');

    // P06-01 MINOR-1: IPv6 loopback URL http://[::1]:11434 accepted by createNativeProviderClient
    const ipv6Client = createNativeProviderClient({
      config: {
        provider: 'local-openai-compatible',
        baseUrl: 'http://[::1]:11434',
        defaultModelId: 'qwen2.5-coder:14b',
      },
      policy: { authorizedProviders: ['local-openai-compatible'], localOnly: true },
    });
    expect(ipv6Client.dataProcessingLocation).toBe('local');

    // P06-01 MINOR-2: Fallback missing required capabilities (tools=false) is skipped/not attempted
    const fbRouter = new NativeProviderRouter({
      policy: { authorizedProviders: ['openai', 'local-openai-compatible'], localOnly: false },
      endpoints: [
        {
          provider: 'openai',
          baseUrl: 'http://127.0.0.1:1', // unreachable port to trigger fallback path
          apiKey: 'sk-cert-unreachable-1111',
          defaultModelId: 'gpt-5-codex',
          maxRetries: 0,
        },
        {
          provider: 'local-openai-compatible',
          baseUrl: providerServers.get('local-openai-compatible')?.baseUrl ?? '',
          defaultModelId: 'no-tools-model',
          capabilities: {
            tools: false,
            streaming: true,
            structuredOutput: false,
            maxContextTokens: 8192,
          },
        },
      ],
      costPolicy: { maxCostUsd: 5 },
    });
    await expect(
      fbRouter.invokeWithPolicy(
        {
          requireTools: true,
          manualOverride: { provider: 'openai', modelId: 'gpt-5-codex' },
          allowedFallbacks: ['local-openai-compatible'],
        },
        { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      ),
    ).rejects.toMatchObject({ problem: { code: 'PROVIDER_UNAVAILABLE' } });
  });
});
