import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AdapterPolicyGuards,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createScopedWorktree,
  RunnerProblemError,
  runHardenedGit,
} from '../../apps/runner/src/index.js';

const DEFAULT_POLICY: AdapterPolicyGuards = {
  requireControlledEgress: true,
  allowHostFallback: false,
  allowHomeMount: false,
  allowToolPermissionBypass: false,
  allowedTools: ['read_file', 'edit_file'],
  allowUnapprovedMcp: false,
  maxExecutionMs: 10_000,
};

describe('P06-02 (SB-06 partial): Codex and Claude Code policy-controlled CLI adapters', () => {
  let tempRoot: string;
  let repoDir: string;
  let worktreeBaseDir: string;
  let fakeCodexScript: string;
  let fakeClaudeScript: string;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p06-02-'));
    repoDir = join(tempRoot, 'repo');
    worktreeBaseDir = join(tempRoot, 'worktrees');
    await runHardenedGit(tempRoot, ['init', repoDir]);
    await runHardenedGit(repoDir, ['config', 'user.email', 'test@agentic.local']);
    await runHardenedGit(repoDir, ['config', 'user.name', 'Agentic Test']);
    writeFileSync(join(repoDir, 'app.txt'), 'initial\n', 'utf8');
    await runHardenedGit(repoDir, ['add', 'app.txt']);
    await runHardenedGit(repoDir, ['commit', '-m', 'init']);

    // Real Node.js headless CLI fixture emitting Codex JSONL protocol
    const hostHome = JSON.stringify(homedir());
    fakeCodexScript = join(tempRoot, 'fake-codex.mjs');
    writeFileSync(
      fakeCodexScript,
      `
import { writeFileSync } from 'node:fs';
const prompt = process.argv[process.argv.length - 1] ?? '';
const hostHome = ${hostHome};
if (process.env.HOME === hostHome || process.env.USERPROFILE === hostHome || process.env.DOCKER_HOST) {
  console.error('ENV_LEAK_DETECTED');
  process.exit(99);
}
if (prompt.includes('MODE:DENY_TOOL')) {
  console.log(JSON.stringify({ type: 'item.tool_call', tool: 'shell_exec', message: 'Attempt shell' }));
  setTimeout(() => process.exit(0), 2000);
} else if (prompt.includes('MODE:DENY_MCP')) {
  console.log(JSON.stringify({ type: 'item.tool_call', tool: 'mcp:unapproved-db', message: 'Attempt MCP' }));
  setTimeout(() => process.exit(0), 2000);
} else if (prompt.includes('MODE:AUTH_FAIL')) {
  console.log(JSON.stringify({ type: 'error', message: '401 Unauthorized for token ' + (process.env.OPENAI_API_KEY ?? '') }));
  process.exit(1);
} else if (prompt.includes('MODE:HANG')) {
  console.log(JSON.stringify({ type: 'output', message: 'Working slowly...' }));
  setTimeout(() => process.exit(0), 15000);
} else {
  console.log(JSON.stringify({ type: 'item.tool_call', tool: 'edit_file', message: 'Editing app.txt' }));
  writeFileSync('app.txt', 'initial\\ncodex-change\\n', 'utf8');
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 90, output_tokens: 30 } }));
  process.exit(0);
}
`,
      'utf8',
    );

    // Real Node.js headless CLI fixture emitting Claude Code stream-json protocol
    fakeClaudeScript = join(tempRoot, 'fake-claude.mjs');
    writeFileSync(
      fakeClaudeScript,
      `
import { writeFileSync } from 'node:fs';
const pIdx = process.argv.indexOf('-p');
const prompt = pIdx >= 0 ? (process.argv[pIdx + 1] ?? '') : '';
const hostHome = ${hostHome};
if (process.env.HOME === hostHome || process.env.USERPROFILE === hostHome || process.env.DOCKER_HOST) {
  console.error('ENV_LEAK_DETECTED');
  process.exit(99);
}
if (prompt.includes('MODE:DENY_TOOL')) {
  console.log(JSON.stringify({ type: 'tool_use', name: 'bash_unrestricted' }));
  setTimeout(() => process.exit(0), 2000);
} else if (prompt.includes('MODE:AUTH_FAIL')) {
  console.log(JSON.stringify({ type: 'error', is_error: true, error: '401 invalid api key ' + (process.env.ANTHROPIC_API_KEY ?? '') }));
  process.exit(1);
} else if (prompt.includes('MODE:HANG')) {
  console.log(JSON.stringify({ type: 'assistant', message: 'Long task...' }));
  setTimeout(() => process.exit(0), 15000);
} else {
  console.log(JSON.stringify({ type: 'tool_use', name: 'edit_file' }));
  writeFileSync('app.txt', 'initial\\nclaude-change\\n', 'utf8');
  console.log(JSON.stringify({ type: 'result', usage: { input_tokens: 140, output_tokens: 60 } }));
  process.exit(0);
}
`,
      'utf8',
    );
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('executes scoped tasks for both Codex and Claude Code with scrubbed env, real diff, usage, and pending review gate', async () => {
    const wtCodex = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-codex-1'));
    const codex = createCodexAdapter({
      command: process.execPath,
      extraArgs: [fakeCodexScript],
    });
    const codexCaps = await codex.probeCapabilities();
    expect(codexCaps.sandboxSupported).toBe(true);
    expect(codexCaps.controlledEgressSupported).toBe(true);

    const codexHandle = await codex.start({
      taskId: 'task-codex-1',
      worktreePath: wtCodex.worktreePath,
      prompt: 'Add codex line',
      modelId: 'gpt-5-codex',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-codex-12345',
        egressProxyBaseUrl: 'http://127.0.0.1:49001',
      },
      policy: DEFAULT_POLICY,
    });
    const codexRes = await codexHandle.collectResult();
    await codexHandle.dispose();

    expect(codexRes.errorCode).toBeNull();
    expect(codexRes.state).toBe('completed');
    expect(codexRes.exitCode).toBe(0);
    // CLI exit 0 NEVER substitutes for QA + Independent Tech Lead review
    expect(codexRes.deliveryStatus).toBe('pending_qa_and_independent_review');
    expect(codexRes.changedFiles).toContain('app.txt');
    expect(codexRes.diffText).toContain('codex-change');
    expect(codexRes.usage?.totalTokens).toBe(120);

    const wtClaude = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-claude-1'));
    const claude = createClaudeCodeAdapter({
      command: process.execPath,
      extraArgs: [fakeClaudeScript],
    });
    const claudeHandle = await claude.start({
      taskId: 'task-claude-1',
      worktreePath: wtClaude.worktreePath,
      prompt: 'Add claude line',
      modelId: 'claude-sonnet-4-5',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-claude-67890',
        egressProxyBaseUrl: 'http://127.0.0.1:49002',
      },
      policy: DEFAULT_POLICY,
    });
    const claudeRes = await claudeHandle.collectResult();
    await claudeHandle.dispose();

    expect(claudeRes.state).toBe('completed');
    expect(claudeRes.deliveryStatus).toBe('pending_qa_and_independent_review');
    expect(claudeRes.changedFiles).toContain('app.txt');
    expect(claudeRes.diffText).toContain('claude-change');
    expect(claudeRes.usage?.totalTokens).toBe(200);
  });

  it('enforces tool/MCP permission denial, auth failure secret redaction, and AbortSignal cancellation on both adapters', async () => {
    const wt = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-neg-1'));
    const codex = createCodexAdapter({ command: process.execPath, extraArgs: [fakeCodexScript] });
    const claude = createClaudeCodeAdapter({
      command: process.execPath,
      extraArgs: [fakeClaudeScript],
    });

    // 1. Codex unauthorized tool denied
    const hDenyTool = await codex.start({
      taskId: 'task-neg-1',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:DENY_TOOL',
      modelId: 'gpt-5-codex',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-deny-1111',
        egressProxyBaseUrl: 'http://127.0.0.1:49001',
      },
      policy: DEFAULT_POLICY,
    });
    const rDenyTool = await hDenyTool.collectResult();
    expect(rDenyTool.state).toBe('permission_denied');
    expect(rDenyTool.errorCode).toBe('TOOL_PERMISSION_DENIED');
    expect(rDenyTool.deliveryStatus).toBe('not_deliverable');

    // 2. Codex unapproved MCP denied (SEC-09)
    const hDenyMcp = await codex.start({
      taskId: 'task-neg-1',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:DENY_MCP',
      modelId: 'gpt-5-codex',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-mcp-2222',
        egressProxyBaseUrl: 'http://127.0.0.1:49001',
      },
      policy: DEFAULT_POLICY,
    });
    const rDenyMcp = await hDenyMcp.collectResult();
    expect(rDenyMcp.state).toBe('permission_denied');
    expect(rDenyMcp.errorCode).toBe('UNAPPROVED_MCP_DENIED');

    // 3. Claude Code auth failure redacts ephemeral proxy token
    const hAuth = await claude.start({
      taskId: 'task-neg-1',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:AUTH_FAIL',
      modelId: 'claude-sonnet-4-5',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-secret-3333',
        egressProxyBaseUrl: 'http://127.0.0.1:49002',
      },
      policy: DEFAULT_POLICY,
    });
    const rAuth = await hAuth.collectResult();
    expect(rAuth.state).toBe('auth_failed');
    expect(rAuth.errorCode).toBe('ADAPTER_AUTH_FAILED');
    expect(rAuth.events.every((e) => !e.message.includes('proxy-tok-secret-3333'))).toBe(true);

    // 4. Claude Code AbortSignal cancellation
    const ac = new AbortController();
    const hCancel = await claude.start({
      taskId: 'task-neg-1',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:HANG',
      modelId: 'claude-sonnet-4-5',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-cancel-4444',
        egressProxyBaseUrl: 'http://127.0.0.1:49002',
      },
      policy: DEFAULT_POLICY,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 60);
    const rCancel = await hCancel.collectResult();
    expect(rCancel.state).toBe('cancelled');
    expect(rCancel.errorCode).toBe('RUN_CANCELLED');
    expect(rCancel.deliveryStatus).toBe('not_deliverable');
  });

  it('blocks unsafe adapters, raw BYOK keys in Tier 1, unproxied egress, bypass flags, and unconsented Tier 2 OAuth', async () => {
    const unsafeCodex = createCodexAdapter({
      command: process.execPath,
      extraArgs: [fakeCodexScript],
      capabilitiesOverride: { sandboxSupported: false },
    });

    await expect(
      unsafeCodex.start({
        taskId: 'task-unsafe',
        worktreePath: repoDir,
        prompt: 'hello',
        modelId: 'gpt-5-codex',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'proxy-tok-safe-5555',
          egressProxyBaseUrl: 'http://127.0.0.1:49001',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });

    const bypassClaude = createClaudeCodeAdapter({
      command: process.execPath,
      extraArgs: [fakeClaudeScript, '--dangerously-skip-permissions'],
    });
    await expect(
      bypassClaude.start({
        taskId: 'task-unsafe',
        worktreePath: repoDir,
        prompt: 'hello',
        modelId: 'claude-sonnet-4-5',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'proxy-tok-safe-5555',
          egressProxyBaseUrl: 'http://127.0.0.1:49002',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toBeInstanceOf(RunnerProblemError);

    const safeCodex = createCodexAdapter({
      command: process.execPath,
      extraArgs: [fakeCodexScript],
    });

    // Reject raw real API key passed into Tier 1 sandbox env
    await expect(
      safeCodex.start({
        taskId: 'task-unsafe',
        worktreePath: repoDir,
        prompt: 'hello',
        modelId: 'gpt-5-codex',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'sk-real-provider-key-leaked',
          egressProxyBaseUrl: 'http://127.0.0.1:49001',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });

    // Reject non-loopback / unproxied egress
    await expect(
      safeCodex.start({
        taskId: 'task-unsafe',
        worktreePath: repoDir,
        prompt: 'hello',
        modelId: 'gpt-5-codex',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'proxy-tok-safe-5555',
          egressProxyBaseUrl: 'https://api.openai.com',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });

    // Reject Tier 2 OAuth without explicit opt-in consent
    await expect(
      safeCodex.start({
        taskId: 'task-unsafe',
        worktreePath: repoDir,
        prompt: 'hello',
        modelId: 'gpt-5-codex',
        auth: {
          tier: 'tier2_opt_in_oauth',
          egressProxyBaseUrl: 'http://127.0.0.1:49001',
          optInOauthConsent: false,
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });
  });
});
