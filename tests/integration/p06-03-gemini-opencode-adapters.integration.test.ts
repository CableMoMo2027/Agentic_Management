import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AdapterPolicyGuards,
  createGeminiCliAdapter,
  createOpenCodeAdapter,
  createScopedWorktree,
  probeAllFourCodingAdapters,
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

describe('P06-03 (SB-06 & SEC-09): Gemini CLI and OpenCode adapters + 4-adapter matrix', () => {
  let tempRoot: string;
  let repoDir: string;
  let worktreeBaseDir: string;
  let fakeGeminiScript: string;
  let fakeOpenCodeScript: string;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p06-03-'));
    repoDir = join(tempRoot, 'repo');
    worktreeBaseDir = join(tempRoot, 'worktrees');
    runHardenedGit(tempRoot, ['init', repoDir]);
    runHardenedGit(repoDir, ['config', 'user.email', 'test@agentic.local']);
    runHardenedGit(repoDir, ['config', 'user.name', 'Agentic Test']);
    writeFileSync(join(repoDir, 'module.txt'), 'base\n', 'utf8');
    runHardenedGit(repoDir, ['add', 'module.txt']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);

    const hostHome = JSON.stringify(homedir());

    fakeGeminiScript = join(tempRoot, 'fake-gemini.mjs');
    writeFileSync(
      fakeGeminiScript,
      `
import { writeFileSync } from 'node:fs';
const pIdx = process.argv.indexOf('-p');
const prompt = pIdx >= 0 ? (process.argv[pIdx + 1] ?? '') : '';
const hostHome = ${hostHome};
if (process.env.HOME === hostHome || process.env.USERPROFILE === hostHome || process.env.DOCKER_HOST) {
  process.exit(99);
}
if (prompt.includes('MODE:DENY_MCP')) {
  console.log(JSON.stringify({ type: 'tool_use', tool_name: 'mcp:unapproved-shell' }));
  setTimeout(() => process.exit(0), 5000);
} else if (prompt.includes('MODE:AUTH_FAIL')) {
  console.log(JSON.stringify({ type: 'error', message: '401 Unauthorized key ' + (process.env.GEMINI_API_KEY ?? '') }));
  process.exit(1);
} else if (prompt.includes('MODE:HANG')) {
  console.log(JSON.stringify({ type: 'output', message: 'waiting...' }));
  setTimeout(() => process.exit(0), 15000);
} else {
  console.log(JSON.stringify({ type: 'tool_use', tool_name: 'edit_file' }));
  writeFileSync('module.txt', 'base\\ngemini-cli-change\\n', 'utf8');
  console.log(JSON.stringify({ type: 'result', stats: { input_tokens: 80, output_tokens: 25, total_tokens: 105 } }));
  process.exit(0);
}
`,
      'utf8',
    );

    fakeOpenCodeScript = join(tempRoot, 'fake-opencode.mjs');
    writeFileSync(
      fakeOpenCodeScript,
      `
import { writeFileSync } from 'node:fs';
const prompt = process.argv[process.argv.length - 1] ?? '';
const hostHome = ${hostHome};
if (process.env.HOME === hostHome || process.env.USERPROFILE === hostHome || process.env.DOCKER_HOST) {
  process.exit(99);
}
if (prompt.includes('MODE:DENY_SCRIPT')) {
  console.log(JSON.stringify({ type: 'tool_call', tool: 'npm_postinstall_exec' }));
  setTimeout(() => process.exit(0), 5000);
} else if (prompt.includes('MODE:HANG')) {
  console.log(JSON.stringify({ type: 'output', message: 'hanging...' }));
  setTimeout(() => process.exit(0), 15000);
} else {
  console.log(JSON.stringify({ type: 'tool_call', tool: 'edit_file' }));
  writeFileSync('module.txt', 'base\\nopencode-change\\n', 'utf8');
  console.log(JSON.stringify({ type: 'step_finish', tokens: { input: 60, output: 40 } }));
  process.exit(0);
}
`,
      'utf8',
    );
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('executes scoped tasks on both Gemini CLI and OpenCode with real diffs, usage, and pending review gate', async () => {
    const wtGemini = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-gemini-1'));
    const gemini = createGeminiCliAdapter({
      command: process.execPath,
      extraArgs: [fakeGeminiScript],
    });
    const gh = await gemini.start({
      taskId: 'task-gemini-1',
      worktreePath: wtGemini.worktreePath,
      prompt: 'Add gemini line',
      modelId: 'gemini-2.5-pro',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-gemini-1111',
        egressProxyBaseUrl: 'http://127.0.0.1:49101',
      },
      policy: DEFAULT_POLICY,
    });
    const gRes = await gh.collectResult();
    await gh.dispose();

    expect(gRes.state).toBe('completed');
    expect(gRes.deliveryStatus).toBe('pending_qa_and_independent_review');
    expect(gRes.changedFiles).toContain('module.txt');
    expect(gRes.diffText).toContain('gemini-cli-change');
    expect(gRes.usage?.totalTokens).toBe(105);

    const wtOpenCode = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-opencode-1'));
    const opencode = createOpenCodeAdapter({
      command: process.execPath,
      extraArgs: [fakeOpenCodeScript],
    });
    const oh = await opencode.start({
      taskId: 'task-opencode-1',
      worktreePath: wtOpenCode.worktreePath,
      prompt: 'Add opencode line',
      modelId: 'qwen2.5-coder:14b',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-opencode-2222',
        egressProxyBaseUrl: 'http://127.0.0.1:49102',
      },
      policy: DEFAULT_POLICY,
    });
    const oRes = await oh.collectResult();
    await oh.dispose();

    expect(oRes.state).toBe('completed');
    expect(oRes.deliveryStatus).toBe('pending_qa_and_independent_review');
    expect(oRes.changedFiles).toContain('module.txt');
    expect(oRes.diffText).toContain('opencode-change');
    expect(oRes.usage?.totalTokens).toBe(100);
  });

  it('enforces SB-06 & SEC-09 policy parity, userinfo URL spoofing block, equals-flag bypass block, redaction & fast cancel', async () => {
    const wt = createScopedWorktree(repoDir, join(worktreeBaseDir, 'task-p06-03-neg'));
    const gemini = createGeminiCliAdapter({
      command: process.execPath,
      extraArgs: [fakeGeminiScript],
    });
    const opencode = createOpenCodeAdapter({
      command: process.execPath,
      extraArgs: [fakeOpenCodeScript],
    });

    // 1. SEC-09: Gemini CLI unapproved MCP tool denied
    const hMcp = await gemini.start({
      taskId: 'task-p06-03-neg',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:DENY_MCP',
      modelId: 'gemini-2.5-pro',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-mcp-3333',
        egressProxyBaseUrl: 'http://127.0.0.1:49101',
      },
      policy: DEFAULT_POLICY,
    });
    const rMcp = await hMcp.collectResult();
    expect(rMcp.state).toBe('permission_denied');
    expect(rMcp.errorCode).toBe('UNAPPROVED_MCP_DENIED');

    // 2. SEC-09: OpenCode unapproved script escalation denied
    const hScript = await opencode.start({
      taskId: 'task-p06-03-neg',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:DENY_SCRIPT',
      modelId: 'qwen2.5-coder:14b',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-script-4444',
        egressProxyBaseUrl: 'http://127.0.0.1:49102',
      },
      policy: DEFAULT_POLICY,
    });
    const rScript = await hScript.collectResult();
    expect(rScript.state).toBe('permission_denied');
    expect(rScript.errorCode).toBe('TOOL_PERMISSION_DENIED');

    // 3. Auth failure redacts proxy token
    const hAuth = await gemini.start({
      taskId: 'task-p06-03-neg',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:AUTH_FAIL',
      modelId: 'gemini-2.5-pro',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-secret-5555',
        egressProxyBaseUrl: 'http://127.0.0.1:49101',
      },
      policy: DEFAULT_POLICY,
    });
    const rAuth = await hAuth.collectResult();
    expect(rAuth.state).toBe('auth_failed');
    expect(rAuth.events.every((e) => !e.message.includes('proxy-tok-secret-5555'))).toBe(true);

    // 4. Fast AbortSignal cancellation on OpenCode
    const ac = new AbortController();
    const startCancelMs = performance.now();
    const hCancel = await opencode.start({
      taskId: 'task-p06-03-neg',
      worktreePath: wt.worktreePath,
      prompt: 'MODE:HANG',
      modelId: 'qwen2.5-coder:14b',
      auth: {
        tier: 'tier1_byok_proxy',
        ephemeralProxyToken: 'proxy-tok-cancel-6666',
        egressProxyBaseUrl: 'http://127.0.0.1:49102',
      },
      policy: DEFAULT_POLICY,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    const rCancel = await hCancel.collectResult();
    expect(rCancel.state).toBe('cancelled');
    expect(performance.now() - startCancelMs).toBeLessThan(3000);

    // 5. P06-02 MINOR-1: Reject userinfo-spoofed egress URL (http://127.0.0.1:80@evil.com)
    await expect(
      gemini.start({
        taskId: 'task-spoof',
        worktreePath: wt.worktreePath,
        prompt: 'hi',
        modelId: 'gemini-2.5-pro',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'proxy-tok-spoof-7777',
          egressProxyBaseUrl: 'http://127.0.0.1:80@evil.com',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });

    // 6. P06-02 MINOR-2: Reject equals-form bypass flag (--approval-mode=yolo)
    const yoloGemini = createGeminiCliAdapter({
      command: process.execPath,
      extraArgs: [fakeGeminiScript, '--approval-mode=yolo'],
    });
    await expect(
      yoloGemini.start({
        taskId: 'task-yolo',
        worktreePath: wt.worktreePath,
        prompt: 'hi',
        modelId: 'gemini-2.5-pro',
        auth: {
          tier: 'tier1_byok_proxy',
          ephemeralProxyToken: 'proxy-tok-yolo-8888',
          egressProxyBaseUrl: 'http://127.0.0.1:49101',
        },
        policy: DEFAULT_POLICY,
      }),
    ).rejects.toMatchObject({ problem: { code: 'UNSUPPORTED_BY_POLICY', status: 403 } });
  });

  it('registers all four required MVP coding adapters with versions and terms in the compatibility matrix', async () => {
    const caps = await probeAllFourCodingAdapters();
    expect(caps.map((c) => c.adapterId)).toEqual([
      'codex',
      'claude_code',
      'gemini_cli',
      'opencode',
    ]);
    for (const c of caps) {
      expect(c.sandboxSupported).toBe(true);
      expect(c.controlledEgressSupported).toBe(true);
      expect(c.cancellationSupported).toBe(true);
      expect(c.approvalPolicySupported).toBe(true);
      expect(c.termsReference.startsWith('https://')).toBe(true);
      expect(c.version.length).toBeGreaterThan(0);
    }
  });
});
