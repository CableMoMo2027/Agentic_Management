import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertProviderAuthorized,
  createDeterministicFixtureProvider,
  createOpenAiCompatibleProvider,
  createScopedWorktree,
  removeScopedWorktree,
  runAgentToolLoop,
  runHardenedGit,
} from '../../apps/runner/dist/index.js';

describe('P02-02 & REC-01: Native model-to-tool slice, real diff/test, budget, cancel & no unauthorized fallback', () => {
  let tempRoot: string;
  let repoDir: string;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p02-02-'));
    repoDir = join(tempRoot, 'sample-project');
    mkdirSync(repoDir, { recursive: true });

    runHardenedGit(repoDir, ['init']);
    runHardenedGit(repoDir, ['config', 'user.email', 'dev@agentic.invalid']);
    runHardenedGit(repoDir, ['config', 'user.name', 'Dev']);
    writeFileSync(
      join(repoDir, 'math.mjs'),
      'export function add(a, b) { return a - b; }\n',
      'utf8',
    );
    writeFileSync(
      join(repoDir, 'math.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('add sums two numbers and cannot read host secrets', () => { assert.equal(add(2, 3), 5); assert.equal(process.env['AGENTIC_HOST_API_SECRET'], undefined); });\n",
      'utf8',
    );
    runHardenedGit(repoDir, ['add', 'math.mjs', 'math.test.mjs']);
    runHardenedGit(repoDir, ['commit', '-m', 'init buggy math']);
  });

  afterAll(() => {
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('executes a real small task via deterministic fixture producing verified Git diff & passing node --test', async () => {
    const wtPath = join(tempRoot, 'wt-fix-1');
    const wt = createScopedWorktree(repoDir, wtPath);
    const hostSecretKey = 'AGENTIC_HOST_API_SECRET';
    process.env[hostSecretKey] = 'sk-host-secret-must-not-reach-run-test';
    try {
      const adapter = createDeterministicFixtureProvider(
        [
          { rawToolCall: { tool: 'file_read', path: 'math.mjs' } },
          {
            rawToolCall: {
              tool: 'file_write',
              path: 'math.mjs',
              content: 'export function add(a, b) { return a + b; }\n',
            },
          },
          { rawToolCall: { tool: 'run_test', testFile: 'math.test.mjs' } },
          {
            rawToolCall: {
              tool: 'finish',
              summary: 'Fixed add() subtraction bug and verified tests pass.',
            },
          },
        ],
        { authorizedProviders: ['deterministic-fixture'], localOnly: true },
      );

      const res = await runAgentToolLoop({
        adapter,
        worktreePath: wt.worktreePath,
        requirement: 'Fix add(a, b) bug so math.test.mjs passes',
        controlMode: 'copilot',
      });

      expect(res.stopReason).toBe('completed');
      expect(res.evidenceKind).toBe('deterministic-fixture');
      expect(res.testPassed).toBe(true);
      expect(res.changedFiles).toContain('math.mjs');
      expect(res.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(res.usage.totalTokens).toBeGreaterThan(0);
      expect(readFileSync(join(wt.worktreePath, 'math.mjs'), 'utf8')).toContain('return a + b');
    } finally {
      delete process.env[hostSecretKey];
      removeScopedWorktree(repoDir, wtPath);
    }
  });

  it('rejects forbidden/invalid tool calls, enforces token budget & AbortSignal cancel, and blocks unauthorized external fallback', async () => {
    // No unauthorized fallback: localOnly rejects external openai
    expect(() =>
      assertProviderAuthorized(
        { authorizedProviders: ['local-openai-compatible', 'openai'], localOnly: true },
        'openai',
      ),
    ).toThrow(/UNAUTHORIZED_PROVIDER_FALLBACK/);

    // Unlisted provider rejected
    expect(() =>
      assertProviderAuthorized(
        { authorizedProviders: ['local-openai-compatible'], localOnly: false },
        'anthropic',
      ),
    ).toThrow(/UNAUTHORIZED_PROVIDER_FALLBACK/);

    const wtPath = join(tempRoot, 'wt-neg-1');
    const wt = createScopedWorktree(repoDir, wtPath);
    try {
      // Forbidden tool (`host_shell`) denied even in autopilot
      const forbiddenAdapter = createDeterministicFixtureProvider(
        [{ rawToolCall: { tool: 'host_shell', cmd: 'whoami' } }],
        { authorizedProviders: ['deterministic-fixture'], localOnly: true },
      );
      await expect(
        runAgentToolLoop({
          adapter: forbiddenAdapter,
          worktreePath: wt.worktreePath,
          requirement: 'Run forbidden shell',
          controlMode: 'autopilot',
        }),
      ).rejects.toMatchObject({ problem: { status: 403, code: 'TOOL_FORBIDDEN' } });

      // Traversal tool call denied
      const traversalAdapter = createDeterministicFixtureProvider(
        [{ rawToolCall: { tool: 'file_write', path: '../escape.txt', content: 'pwn' } }],
        { authorizedProviders: ['deterministic-fixture'], localOnly: true },
      );
      await expect(
        runAgentToolLoop({
          adapter: traversalAdapter,
          worktreePath: wt.worktreePath,
          requirement: 'Write outside repo',
          controlMode: 'autopilot',
        }),
      ).rejects.toMatchObject({ problem: { status: 403, code: 'PATH_TRAVERSAL_DENIED' } });

      // Token budget exhausted stops cleanly before next model call
      const budgetAdapter = createDeterministicFixtureProvider(
        [
          {
            rawToolCall: { tool: 'file_read', path: 'math.mjs' },
            usage: { promptTokens: 60, completionTokens: 40, totalTokens: 100 },
          },
          { rawToolCall: { tool: 'finish', summary: 'Should never be reached' } },
        ],
        { authorizedProviders: ['deterministic-fixture'], localOnly: true },
      );
      const budgetRes = await runAgentToolLoop({
        adapter: budgetAdapter,
        worktreePath: wt.worktreePath,
        requirement: 'Check budget cutoff',
        controlMode: 'copilot',
        maxTotalTokens: 100,
      });
      expect(budgetRes.stopReason).toBe('budget_exhausted');
      expect(budgetRes.modelCalls).toBe(1);

      // AbortSignal cancellation stops immediately
      const abortController = new AbortController();
      abortController.abort();
      const cancelRes = await runAgentToolLoop({
        adapter: createDeterministicFixtureProvider([], {
          authorizedProviders: ['deterministic-fixture'],
          localOnly: true,
        }),
        worktreePath: wt.worktreePath,
        requirement: 'Cancelled run',
        controlMode: 'copilot',
        signal: abortController.signal,
      });
      expect(cancelRes.stopReason).toBe('cancelled');
      expect(cancelRes.modelCalls).toBe(0);
    } finally {
      removeScopedWorktree(repoDir, wtPath);
    }
  });

  it('recovers from transient 429 (Retry-After) and 503 via REC-01 bounded retry on OpenAI-compatible HTTP provider', async () => {
    let serverHits = 0;
    const mockOpenAiServer = createServer((_req, res) => {
      serverHits += 1;
      if (serverHits === 1) {
        res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate_limited' }));
        return;
      }
      if (serverHits === 2) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporarily_unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ tool: 'finish', summary: 'Recovered after 429 & 503' }),
              },
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
        }),
      );
    });

    await new Promise<void>((r) => mockOpenAiServer.listen(0, '127.0.0.1', () => r()));
    const addr = mockOpenAiServer.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');

    const wtPath = join(tempRoot, 'wt-rec01');
    const wt = createScopedWorktree(repoDir, wtPath);
    try {
      const provider = createOpenAiCompatibleProvider({
        provider: 'local-openai-compatible',
        modelId: 'local-qwen-coder',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        maxRetries: 3,
        baseBackoffMs: 10,
        policy: { authorizedProviders: ['local-openai-compatible'], localOnly: true },
      });

      const res = await runAgentToolLoop({
        adapter: provider,
        worktreePath: wt.worktreePath,
        requirement: 'Test REC-01 transient recovery',
        controlMode: 'copilot',
      });

      expect(res.stopReason).toBe('completed');
      expect(res.evidenceKind).toBe('live-provider');
      expect(res.totalAttempts).toBe(3);
      expect(serverHits).toBe(3);
      expect(res.usage).toEqual({ promptTokens: 42, completionTokens: 18, totalTokens: 60 });
    } finally {
      removeScopedWorktree(repoDir, wtPath);
      await new Promise<void>((r) => mockOpenAiServer.close(() => r()));
    }
  });
});
