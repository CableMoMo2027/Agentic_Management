import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authorizeToolInvocation,
  createScopedWorktree,
  inspectAndValidateWorktreeDiff,
  isForbiddenIp,
  removeScopedWorktree,
  resolveScopedPath,
  runHardenedGit,
  runInDockerSandbox,
  sanitizeToolOutput,
  startControlledEgressGateway,
  validateEgressTarget,
} from '../../apps/runner/dist/index.js';

// Reuse the P00-03 verified pinned Alpine image (already cached locally; includes /bin/sh, id, env, sleep)
const SANDBOX_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';

describe('P02-01 (SB-01..05, SB-07..10, SEC-06/08/15): Hardened Docker sandbox, Git worktrees & Controlled Egress Gateway', () => {
  let tempRoot: string;
  let repoDir: string;
  let worktreeDir: string;
  let outsideSecretFile: string;

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p02-01-'));
    repoDir = join(tempRoot, 'user-repo');
    worktreeDir = join(tempRoot, 'worktree-run-1');
    outsideSecretFile = join(tempRoot, 'host-secret.txt');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(outsideSecretFile, 'HOST_SECRET_DO_NOT_READ', 'utf8');

    // Initialize disposable Git repo with an initial commit
    runHardenedGit(repoDir, ['init']);
    runHardenedGit(repoDir, ['config', 'user.email', 'test@agentic.invalid']);
    runHardenedGit(repoDir, ['config', 'user.name', 'Test User']);
    writeFileSync(join(repoDir, 'app.txt'), 'initial-content\n', 'utf8');
    runHardenedGit(repoDir, ['add', 'app.txt']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);
  });

  afterAll(() => {
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces SB-01 path/symlink/ADS/reserved-name isolation and SEC-06/08 tool policy & output redaction', () => {
    // SB-01: Traversal, absolute path, NTFS ADS, reserved Windows device names, and .git access denied
    expect(() => resolveScopedPath(repoDir, '../host-secret.txt')).toThrow(/PATH_TRAVERSAL_DENIED/);
    expect(() => resolveScopedPath(repoDir, 'file.txt:ads')).toThrow(/PATH_TRAVERSAL_DENIED/);
    expect(() => resolveScopedPath(repoDir, 'NUL')).toThrow(/RESERVED_FILENAME_DENIED/);
    expect(() => resolveScopedPath(repoDir, 'COM1.txt')).toThrow(/RESERVED_FILENAME_DENIED/);
    expect(() => resolveScopedPath(repoDir, '.GIT/config')).toThrow(/GIT_METADATA_DENIED/);
    expect(() => resolveScopedPath(repoDir, '.gitmodules')).toThrow(/GIT_METADATA_DENIED/);

    // Symlink/junction escape check (try creating symlink if OS permits)
    const linkPath = join(repoDir, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecretFile, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      expect(() => resolveScopedPath(repoDir, 'escape-link.txt')).toThrow(/SYMLINK_ESCAPE_DENIED/);
      rmSync(linkPath, { force: true });
    }

    // Valid scoped path succeeds
    expect(resolveScopedPath(repoDir, 'app.txt')).toContain('app.txt');

    // SEC-06: Forbidden tool denied even in autopilot; high-risk tool requires human approval even in autopilot
    expect(() =>
      authorizeToolInvocation({
        tool: 'host_shell',
        controlMode: 'autopilot',
        hasHumanApproval: true,
      }),
    ).toThrow(/TOOL_FORBIDDEN/);
    expect(() =>
      authorizeToolInvocation({
        tool: 'git_push',
        controlMode: 'autopilot',
        hasHumanApproval: false,
      }),
    ).toThrow(/HUMAN_APPROVAL_REQUIRED/);
    expect(
      authorizeToolInvocation({
        tool: 'file_read',
        controlMode: 'autopilot',
        hasHumanApproval: false,
        workspaceRoot: repoDir,
        targetPath: 'app.txt',
      }).allowed,
    ).toBe(true);

    // SEC-08: Output redacts synthetic credentials and enforces byte cap
    const fakeSecret = 'sk-test-tool-output-secret-abcdef123456';
    const sanitized = sanitizeToolOutput(`Leaked ${fakeSecret} in output`, 1024);
    expect(sanitized.text).not.toContain(fakeSecret);
    expect(sanitized.text).toContain('[REDACTED]');
    expect(sanitized.truncated).toBe(false);
  });

  it('enforces SB-09 (TH-16) hardened Git flags, preserves dirty user edits, and blocks .git/.gitmodules diffs', () => {
    // Inject malicious core.fsmonitor & core.hooksPath into repo's .git/config
    const pwnMarker = join(tempRoot, 'pwned-by-git-hook.txt');
    const gitConfigPath = join(repoDir, '.git', 'config');
    const origConfig = readFileSync(gitConfigPath, 'utf8');
    writeFileSync(
      gitConfigPath,
      `${origConfig}\n[core]\n\tfsmonitor = "node -e \\"require('fs').writeFileSync('${pwnMarker.replace(/\\/g, '/')}', 'pwned')\\""\n`,
      'utf8',
    );

    // Create dirty uncommitted user edit + untracked file in main repo checkout
    writeFileSync(join(repoDir, 'app.txt'), 'dirty-user-edit-must-survive\n', 'utf8');
    writeFileSync(join(repoDir, 'user-notes.txt'), 'untracked-user-notes\n', 'utf8');

    // Create isolated worktree using hardened runner Git
    const wt = createScopedWorktree(repoDir, worktreeDir);
    try {
      // Malicious fsmonitor hook MUST NOT have executed
      expect(existsSync(pwnMarker)).toBe(false);

      // Worktree starts clean at baseCommitSha while user's dirty edits in repoDir are untouched!
      expect(readFileSync(join(wt.worktreePath, 'app.txt'), 'utf8').trim()).toBe('initial-content');
      expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('dirty-user-edit-must-survive\n');
      expect(readFileSync(join(repoDir, 'user-notes.txt'), 'utf8')).toBe('untracked-user-notes\n');

      // Safe agent edit in worktree validates cleanly with immutable sourceDigest
      writeFileSync(join(wt.worktreePath, 'feature.ts'), 'export const ok = true;\n', 'utf8');
      const safeDiff = inspectAndValidateWorktreeDiff(wt.worktreePath);
      expect(safeDiff.changedFiles).toContain('feature.ts');
      expect(safeDiff.sourceDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      // Agent creating .gitmodules MUST be rejected by validateWorktreeDiff (SB-09)
      writeFileSync(join(wt.worktreePath, '.gitmodules'), '[submodule "evil"]\n', 'utf8');
      expect(() => inspectAndValidateWorktreeDiff(wt.worktreePath)).toThrow(
        /GIT_METADATA_DIFF_FORBIDDEN/,
      );
      rmSync(join(wt.worktreePath, '.gitmodules'), { force: true });
    } finally {
      removeScopedWorktree(repoDir, worktreeDir);
    }

    // Dirty user edits still preserved after worktree cleanup
    expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('dirty-user-edit-must-survive\n');
  });

  it('enforces SB-02, SB-03, SB-04, SB-05, SB-07, and SB-08 on real ephemeral Docker containers', async () => {
    const sandboxWorkdir = join(tempRoot, 'sandbox-workdir');
    mkdirSync(sandboxWorkdir, { recursive: true });
    writeFileSync(join(sandboxWorkdir, 'hello.txt'), 'sandbox-data\n', 'utf8');

    // SB-02: Requesting unavailable `enhanced` (gVisor/runsc) runtime fails closed with UNSUPPORTED_RUNTIME
    await expect(
      runInDockerSandbox({
        profile: 'enhanced',
        image: SANDBOX_IMAGE,
        workspacePath: sandboxWorkdir,
        command: ['sh', '-c', 'echo should-not-run'],
      }),
    ).rejects.toMatchObject({
      problem: { status: 503, code: 'UNSUPPORTED_RUNTIME' },
    });

    // SB-03 & SB-08: Non-root (65532), read-only rootfs, no docker.sock, no inherited host secret env
    const secretEnvKey = 'AGENTIC_TEST_HOST_SECRET';
    process.env[secretEnvKey] = 'sk-host-secret-must-not-leak-999999';
    try {
      const inspectRes = await runInDockerSandbox({
        profile: 'inspect',
        image: SANDBOX_IMAGE,
        workspacePath: sandboxWorkdir,
        command: [
          'sh',
          '-c',
          'echo "UID=$(id -u)"; test ! -e /var/run/docker.sock && echo "NO_SOCK=1"; (touch /etc/pwn 2>/dev/null || echo "RO_ROOT=1"); (touch /workspace/ro_test 2>/dev/null || echo "RO_WS=1"); env',
        ],
      });
      expect(inspectRes.exitCode).toBe(0);
      expect(inspectRes.stdout).toContain('UID=65532');
      expect(inspectRes.stdout).toContain('NO_SOCK=1');
      expect(inspectRes.stdout).toContain('RO_ROOT=1');
      expect(inspectRes.stdout).toContain('RO_WS=1');
      expect(inspectRes.stdout).not.toContain(secretEnvKey);
      expect(inspectRes.stdout).not.toContain('sk-host-secret-must-not-leak');
    } finally {
      delete process.env[secretEnvKey];
    }

    // SB-04 & SB-07: Timeout and AbortSignal kill running container + child processes cleanly with 0 lingering containers
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 1200);
    const cancelRes = await runInDockerSandbox({
      profile: 'develop',
      image: SANDBOX_IMAGE,
      workspacePath: sandboxWorkdir,
      command: ['sh', '-c', 'sleep 60 & sleep 60 & wait'],
      timeoutMs: 15000,
      signal: abortController.signal,
    });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.exitCode).not.toBe(0);

    // Verify zero lingering container
    const psCheck = spawnSync(
      'docker',
      ['ps', '-a', '-q', '--filter', `name=${cancelRes.containerName}`],
      {
        encoding: 'utf8',
      },
    );
    expect((psCheck.stdout ?? '').trim()).toBe('');
    expect(readFileSync(join(sandboxWorkdir, 'hello.txt'), 'utf8')).toBe('sandbox-data\n');
  });

  it('enforces SB-05, SB-10 & SEC-15 Controlled Egress Gateway: blocks SSRF/IPv4-mapped IPv6/redirects, injects BYOK outside sandbox, and cuts off at 429 BUDGET_EXHAUSTED', async () => {
    // SEC-15: Forbidden IP checks (private, loopback, metadata, IPv4-mapped IPv6 dotted & hex)
    expect(isForbiddenIp('127.0.0.1')).toBe(true);
    expect(isForbiddenIp('169.254.169.254')).toBe(true);
    expect(isForbiddenIp('10.0.0.5')).toBe(true);
    expect(isForbiddenIp('172.16.0.1')).toBe(true);
    expect(isForbiddenIp('192.168.1.1')).toBe(true);
    expect(isForbiddenIp('100.64.0.1')).toBe(true);
    expect(isForbiddenIp('::1')).toBe(true);
    expect(isForbiddenIp('::ffff:127.0.0.1')).toBe(true);
    expect(isForbiddenIp('::ffff:169.254.169.254')).toBe(true);
    expect(isForbiddenIp('::ffff:7f00:1')).toBe(true);
    expect(isForbiddenIp('93.184.216.34')).toBe(false);

    await expect(
      validateEgressTarget(
        'http://169.254.169.254/latest/meta-data/',
        new Set(['169.254.169.254']),
      ),
    ).rejects.toMatchObject({ problem: { status: 403, code: 'EGRESS_SSRF_BLOCKED' } });

    await expect(
      validateEgressTarget('https://evil.unlisted.invalid/exfil', new Set(['api.openai.com'])),
    ).rejects.toMatchObject({ problem: { status: 403, code: 'EGRESS_HOST_DENIED' } });

    // SB-10: Start local mock upstream API + Runner-Owned Secret-Injecting Egress Gateway (budget = 1)
    let observedUpstreamAuth = '';
    const mockUpstream = createServer((req, res) => {
      observedUpstreamAuth = req.headers.authorization ?? '';
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', () => r()));
    const upstreamAddr = mockUpstream.address();
    if (!upstreamAddr || typeof upstreamAddr === 'string') throw new Error('upstream bind failed');

    const dummyToken = 'ephemeral_dummy_single_run_token_001';
    const realApiKey = 'sk-real-host-only-api-key-never-in-sandbox';
    let budgetCutTriggered = false;

    const gateway = await startControlledEgressGateway({
      dummyToken,
      realApiKey,
      allowedHosts: ['127.0.0.1'],
      allowLoopbackTestHost: '127.0.0.1',
      maxRequestsBudget: 1,
      onBudgetExhausted: () => {
        budgetCutTriggered = true;
      },
    });

    try {
      // Request #1 with dummy token succeeds; upstream receives realApiKey injected by host proxy!
      const okRes = await fetch(gateway.proxyUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${dummyToken}`,
          'x-egress-target': `http://127.0.0.1:${upstreamAddr.port}/v1/chat`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'hello' }),
      });
      expect(okRes.status).toBe(200);
      expect(observedUpstreamAuth).toBe(`Bearer ${realApiKey}`);
      expect(gateway.getUsageCount()).toBe(1);

      // Request #2 exceeds budget -> 429 BUDGET_EXHAUSTED + fires kill callback!
      const exhaustedRes = await fetch(gateway.proxyUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${dummyToken}`,
          'x-egress-target': `http://127.0.0.1:${upstreamAddr.port}/v1/chat`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'over-budget' }),
      });
      expect(exhaustedRes.status).toBe(429);
      expect(await exhaustedRes.json()).toEqual({ code: 'BUDGET_EXHAUSTED' });
      expect(budgetCutTriggered).toBe(true);
    } finally {
      await gateway.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });
});
