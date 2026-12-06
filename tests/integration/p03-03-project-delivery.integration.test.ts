import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireOrRenewLease,
  assertExplicitHumanApprovalForExternalAction,
  createDeterministicFixtureProvider,
  createScopedWorktree,
  executeBoundedProjectDelivery,
  generateDeviceKeyPair,
  registerDevice,
  removeScopedWorktree,
  runHardenedGit,
} from '../../apps/runner/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
  deliveries,
  eq,
  tasks,
  withActorTransaction,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

const DEFAULT_RESOURCES = {
  availableMemoryMb: 8192,
  minHeadroomMb: 4096,
  perWorkerMemoryMb: 1024,
  availableCpuCores: 8,
  perWorkerCpuCores: 1,
  availablePids: 512,
  perWorkerPids: 64,
  policyMaxConcurrent: 4,
  activeWorkers: 0,
};

function initRepo(repoDir: string, initialFiles: Record<string, string>): string {
  mkdirSync(repoDir, { recursive: true });
  runHardenedGit(repoDir, ['init', '-b', 'main']);
  runHardenedGit(repoDir, ['config', 'user.email', 'p03-03@example.test']);
  runHardenedGit(repoDir, ['config', 'user.name', 'P03-03']);
  for (const [relPath, content] of Object.entries(initialFiles)) {
    writeFileSync(join(repoDir, relPath), content, 'utf8');
  }
  runHardenedGit(repoDir, ['add', '.']);
  runHardenedGit(repoDir, ['commit', '-m', 'initial commit']);
  return runHardenedGit(repoDir, ['rev-parse', 'HEAD']).stdout.trim();
}

describe('P03-03 (AC-01/02/03, REC-04): Greenfield web project, existing dirty repo repair & escalation', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;

  const ownerId = randomUUID();
  const reviewerId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  const reviewerActor = { principalId: reviewerId, issuer: ISSUER };
  let deviceId = '';
  let leaseEpoch = 0;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p03-03-'));
    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p03_03_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p03_03',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p03_03_ephemeral_admin_pw@${host}:${port}/agentic_p03_03`,
    });
    await applyLocalMigrations(adminPool);
    await adminPool.query(
      "alter role agentic_runtime login password 'p03_03_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p03_03_runtime_pw@${host}:${port}/agentic_p03_03`,
    });
    engDb = createEngDb(runtimePool);

    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values
        ($1, $3, 'owner:p03-03', 'human'),
        ($2, $3, 'tech-lead:p03-03', 'human')`,
      [ownerId, reviewerId, ISSUER],
    );
    await adminPool.query(
      `insert into eng.workspaces (id, owner_id, kind, name) values ($1, $2, 'personal', 'P03-03 WS')`,
      [workspaceId, ownerId],
    );
    await adminPool.query(
      `insert into eng.projects (id, workspace_id, name, repo_ref) values ($1, $2, 'P03-03 Project', 'local://p03-03')`,
      [projectId, workspaceId],
    );
    await adminPool.query(
      `insert into eng.project_members (id, project_id, principal_id, permission) values
        ($1, $2, $3, 'admin'),
        ($4, $2, $5, 'write')`,
      [randomUUID(), projectId, ownerId, randomUUID(), reviewerId],
    );

    const kp = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, kp.publicKeyPem);
    deviceId = device.id;
    const lease = await acquireOrRenewLease(engDb, ownerActor, projectId, deviceId, 600);
    leaseEpoch = lease.epoch;
  }, 120_000);

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
    await container?.stop();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('delivers AC-01 greenfield small full-stack web project with actual runnable HTTP server, QA, and independent review', async () => {
    const repoDir = join(tempRoot, 'greenfield-web');
    const wtPath = join(tempRoot, 'wt-greenfield');
    const artifactDir = join(tempRoot, 'artifacts-greenfield');
    const baseCommitSha = initRepo(repoDir, { 'README.md': '# Greenfield Web App\n' });
    const wt = createScopedWorktree(repoDir, wtPath);

    try {
      const serverSource = [
        "import { createServer } from 'node:http';",
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'export function createAppServer(rootDir) {',
        '  return createServer((req, res) => {',
        "    if (req.url === '/api/health') {",
        "      res.writeHead(200, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ status: 'ok' }));",
        '      return;',
        '    }',
        "    const html = readFileSync(join(rootDir, 'index.html'), 'utf8');",
        "    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });",
        '    res.end(html);',
        '  });',
        '}',
        '',
      ].join('\n');

      const indexHtml =
        '<!doctype html><html><body><h1>Virtual AI Company</h1><p>Greenfield Web App</p></body></html>\n';

      const appTestSource = [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { dirname } from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        "import { createAppServer } from './server.mjs';",
        "test('greenfield web app serves HTML and /api/health', async () => {",
        '  const rootDir = dirname(fileURLToPath(import.meta.url));',
        '  const server = createAppServer(rootDir);',
        "  await new Promise((r) => server.listen(0, '127.0.0.1', r));",
        '  const { port } = server.address();',
        '  try {',
        "    const health = await fetch('http://127.0.0.1:' + port + '/api/health');",
        '    assert.equal(health.status, 200);',
        '    assert.deepEqual(await health.json(), { status: "ok" });',
        "    const page = await fetch('http://127.0.0.1:' + port + '/');",
        '    assert.equal(page.status, 200);',
        '    assert.match(await page.text(), /Greenfield Web App/);',
        '  } finally {',
        '    await new Promise((r) => server.close(r));',
        '  }',
        '});',
        '',
      ].join('\n');

      const result = await executeBoundedProjectDelivery({
        db: engDb,
        authorActor: ownerActor,
        reviewerActor,
        approverActor: ownerActor,
        projectId,
        deviceId,
        leaseEpoch,
        requirement: 'Create small full-stack web app with /api/health and index.html',
        controlMode: 'copilot',
        acceptance: { endpoints: ['/api/health', '/'], automatedTests: true },
        worktreePath: wt.worktreePath,
        baseCommitSha,
        artifactDir,
        maxRepairCount: 2,
        resources: DEFAULT_RESOURCES,
        createAdapterForAttempt: () =>
          createDeterministicFixtureProvider(
            [
              { rawToolCall: { tool: 'file_write', path: 'server.mjs', content: serverSource } },
              { rawToolCall: { tool: 'file_write', path: 'index.html', content: indexHtml } },
              { rawToolCall: { tool: 'file_write', path: 'app.test.mjs', content: appTestSource } },
              { rawToolCall: { tool: 'run_test', testFile: 'app.test.mjs' } },
              {
                rawToolCall: {
                  tool: 'finish',
                  summary:
                    'Built runnable web server, HTML page, and passing HTTP integration test.',
                },
              },
            ],
            { authorizedProviders: ['deterministic-fixture'], localOnly: true },
          ),
        evaluateIndependentReview: async (input) => ({
          outcome:
            input.testPassed && input.changedFiles.includes('server.mjs')
              ? 'approved'
              : 'changes_requested',
          findings: { verdict: 'APPROVED', verifiedArtifact: 'server.mjs + index.html' },
        }),
      });

      expect(result.status).toBe('completed');
      expect(result.finalRevision).toBe(1);
      expect(result.repairCount).toBe(0);
      expect(result.deliveryId).toBeTruthy();
      expect(result.changedFiles).toContain('server.mjs');
      expect(result.changedFiles).toContain('index.html');
      expect(result.gitPushExecuted).toBe(false);
      expect(result.deployExecuted).toBe(false);
    } finally {
      removeScopedWorktree(repoDir, wtPath);
    }
  });

  it('delivers AC-02 & REC-04 existing dirty repo bug-fix with QA fail -> bounded repair -> real retest & dirty edits preserved', async () => {
    const repoDir = join(tempRoot, 'existing-dirty-repo');
    const wtPath = join(tempRoot, 'wt-existing');
    const artifactDir = join(tempRoot, 'artifacts-existing');
    const baseCommitSha = initRepo(repoDir, {
      'calc.mjs': 'export function divide(a, b) {\n  return a - b;\n}\n',
      'calc.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { divide } from './calc.mjs';",
        "test('divide returns quotient and rejects zero divisor', () => {",
        '  assert.equal(divide(20, 4), 5);',
        '  assert.throws(() => divide(10, 0), /division by zero/i);',
        '});',
        '',
      ].join('\n'),
      'user-notes.txt': 'committed-baseline\n',
    });

    // Unrelated dirty user edit in main repo MUST be preserved (AC-02)
    writeFileSync(join(repoDir, 'user-notes.txt'), 'dirty-owner-edit-do-not-clobber\n', 'utf8');

    const wt = createScopedWorktree(repoDir, wtPath);
    try {
      const result = await executeBoundedProjectDelivery({
        db: engDb,
        authorActor: ownerActor,
        reviewerActor,
        approverActor: ownerActor,
        projectId,
        deviceId,
        leaseEpoch,
        requirement: 'Fix divide(a, b) and guard division by zero',
        controlMode: 'copilot',
        acceptance: { regressionTest: 'calc.test.mjs' },
        worktreePath: wt.worktreePath,
        baseCommitSha,
        artifactDir,
        maxRepairCount: 2,
        resources: DEFAULT_RESOURCES,
        createAdapterForAttempt: (attempt) => {
          if (attempt === 1) {
            // Attempt 1 forgets division-by-zero guard -> real node --test fails -> triggers REC-04 repair!
            return createDeterministicFixtureProvider(
              [
                {
                  rawToolCall: {
                    tool: 'file_write',
                    path: 'calc.mjs',
                    content: 'export function divide(a, b) {\n  return a / b;\n}\n',
                  },
                },
                { rawToolCall: { tool: 'run_test', testFile: 'calc.test.mjs' } },
                { rawToolCall: { tool: 'finish', summary: 'Attempt 1 submitted' } },
              ],
              { authorizedProviders: ['deterministic-fixture'], localOnly: true },
            );
          }
          // Attempt 2 fixes the zero-divisor guard -> real node --test passes!
          return createDeterministicFixtureProvider(
            [
              {
                rawToolCall: {
                  tool: 'file_write',
                  path: 'calc.mjs',
                  content:
                    "export function divide(a, b) {\n  if (b === 0) throw new Error('Division by zero');\n  return a / b;\n}\n",
                },
              },
              { rawToolCall: { tool: 'run_test', testFile: 'calc.test.mjs' } },
              {
                rawToolCall: {
                  tool: 'finish',
                  summary: 'Attempt 2 added zero-divisor guard and passed calc.test.mjs.',
                },
              },
            ],
            { authorizedProviders: ['deterministic-fixture'], localOnly: true },
          );
        },
        evaluateIndependentReview: async (input) => ({
          outcome: input.testPassed ? 'approved' : 'changes_requested',
          findings: { verdict: 'APPROVED', revision: input.revision },
        }),
      });

      expect(result.status).toBe('completed');
      expect(result.finalRevision).toBe(2);
      expect(result.repairCount).toBe(1);
      expect(result.deliveryId).toBeTruthy();
      expect(result.gitPushExecuted).toBe(false);
    } finally {
      removeScopedWorktree(repoDir, wtPath);
    }

    // Verify unrelated dirty user edits in main repo survived intact (AC-02)
    expect(readFileSync(join(repoDir, 'user-notes.txt'), 'utf8')).toBe(
      'dirty-owner-edit-do-not-clobber\n',
    );
  });

  it('escalates to blocked when REC-04 repair budget is exhausted and denies AC-03 implicit push/deploy', async () => {
    const repoDir = join(tempRoot, 'exhaust-repo');
    const wtPath = join(tempRoot, 'wt-exhaust');
    const artifactDir = join(tempRoot, 'artifacts-exhaust');
    const baseCommitSha = initRepo(repoDir, {
      'broken.mjs': 'export const ok = false;\n',
      'broken.test.mjs':
        "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { ok } from './broken.mjs';\ntest('must be true', () => { assert.equal(ok, true); });\n",
    });
    const wt = createScopedWorktree(repoDir, wtPath);

    try {
      const result = await executeBoundedProjectDelivery({
        db: engDb,
        authorActor: ownerActor,
        reviewerActor,
        approverActor: ownerActor,
        projectId,
        deviceId,
        leaseEpoch,
        requirement: 'Fix broken.mjs (persistent failure exhaustion test)',
        controlMode: 'autopilot',
        acceptance: { test: 'broken.test.mjs' },
        worktreePath: wt.worktreePath,
        baseCommitSha,
        artifactDir,
        maxRepairCount: 1,
        resources: DEFAULT_RESOURCES,
        createAdapterForAttempt: (attempt) =>
          createDeterministicFixtureProvider(
            [
              {
                rawToolCall: {
                  tool: 'file_write',
                  path: 'broken.mjs',
                  content: `export const ok = false; // still failing attempt ${attempt}\n`,
                },
              },
              { rawToolCall: { tool: 'run_test', testFile: 'broken.test.mjs' } },
              { rawToolCall: { tool: 'finish', summary: `Attempt ${attempt}` } },
            ],
            { authorizedProviders: ['deterministic-fixture'], localOnly: true },
          ),
        evaluateIndependentReview: async () => ({
          outcome: 'changes_requested',
          findings: { reason: 'Should not reach review when QA fails' },
        }),
      });

      expect(result.status).toBe('escalated_blocked');
      expect(result.escalationReason).toBe('repair_budget_exhausted');
      expect(result.repairCount).toBe(1);
      expect(result.deliveryId).toBeNull();

      // Confirm DB task state is blocked and ZERO delivery rows exist for this task
      const taskRow = await withActorTransaction(engDb, ownerActor, async (tx) =>
        tx.select().from(tasks).where(eq(tasks.id, result.taskId)).limit(1),
      );
      expect(taskRow[0]?.state).toBe('blocked');
      expect(taskRow[0]?.pauseOrBlockReason).toBe('repair_budget_exhausted');

      const deliveryRows = await withActorTransaction(engDb, ownerActor, async (tx) =>
        tx.select().from(deliveries).where(eq(deliveries.taskId, result.taskId)),
      );
      expect(deliveryRows).toHaveLength(0);

      // AC-03: Even in autopilot, implicit git_push / deploy without explicit human approval is denied
      expect(() =>
        assertExplicitHumanApprovalForExternalAction('git_push', 'autopilot', null),
      ).toThrow(/HUMAN_APPROVAL_REQUIRED/);
      expect(() =>
        assertExplicitHumanApprovalForExternalAction('deploy', 'autopilot', null),
      ).toThrow(/HUMAN_APPROVAL_REQUIRED/);
    } finally {
      removeScopedWorktree(repoDir, wtPath);
    }
  });
});
