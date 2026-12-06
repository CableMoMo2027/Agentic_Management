import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * P00-02 V2.0 Negative CI Gate Verification:
 * Proves the CI pipeline rejects (with expected diagnostic output):
 *   1. Deliberately failing tests
 *   2. Fake-green tests (0 assertions)
 *   3. Deliberately invalid schemas (ZodError)
 *   4. Unapproved DONE task (per-task governance check)
 *   5. Forbidden package/browser imports (4 boundary probes)
 * All temporary probes run in os.tmpdir() so the repository working tree is never mutated.
 */
const root = resolve(import.meta.dirname, '..');
const vitestBin = resolve(root, 'node_modules/vitest/vitest.mjs');
const probeDir = mkdtempSync(join(tmpdir(), 'agentic-ci-gates-'));

function assertMustFail(label, args, expectedPattern, cwd = root) {
  const res = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true' },
  });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (res.status === 0) {
    console.error(`FAIL: Gate '${label}' unexpectedly exited 0!`);
    console.error(combined);
    process.exit(1);
  }
  if (!expectedPattern.test(combined)) {
    console.error(
      `FAIL: Gate '${label}' exited ${res.status}, but output did not match expected pattern ${expectedPattern}:`,
    );
    console.error(combined);
    process.exit(1);
  }
  console.log(
    `PASS: Negative gate '${label}' blocked pipeline with expected diagnostic (exit ${res.status}).`,
  );
}

function assertMustPass(label, args) {
  const res = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true' },
  });
  if (res.status !== 0) {
    console.error(`FAIL: Positive gate '${label}' failed (exit ${res.status}):`);
    console.error(res.stdout, res.stderr);
    process.exit(1);
  }
  console.log(`PASS: Gate '${label}' succeeded.`);
}

try {
  const probeConfig = join(probeDir, 'vitest.probe.config.mjs');
  writeFileSync(
    probeConfig,
    `export default {
      test: {
        root: ${JSON.stringify(probeDir)},
        environment: 'node',
        passWithNoTests: false,
        expect: { requireAssertions: true },
      },
    };\n`,
    'utf8',
  );

  // 1. Failing test must block pipeline with assertion error
  const failingTest = join(probeDir, 'failing.test.mjs');
  writeFileSync(
    failingTest,
    `import { describe, expect, it } from 'vitest';
    describe('synthetic failing fixture', () => {
      it('deliberately fails', () => {
        expect(1).toBe(2);
      });
    });\n`,
    'utf8',
  );
  assertMustFail(
    'deliberately failing test',
    [vitestBin, 'run', '--config', probeConfig, 'failing.test.mjs'],
    /expected 1 to be 2|AssertionError/i,
  );

  // 2. Fake-green test (0 assertions) must block pipeline with requireAssertions error
  const fakeGreenTest = join(probeDir, 'fake-green.test.mjs');
  writeFileSync(
    fakeGreenTest,
    `import { describe, it } from 'vitest';
    describe('synthetic fake-green fixture', () => {
      it('has zero assertions and must fail requireAssertions', () => {
        const noop = 42;
        void noop;
      });
    });\n`,
    'utf8',
  );
  assertMustFail(
    'fake-green test (0 assertions)',
    [vitestBin, 'run', '--config', probeConfig, 'fake-green.test.mjs'],
    /expected any number of assertion/i,
  );

  // 3. Deliberately invalid schema must fail CI with ZodError (POSIX & Windows safe URL)
  const invalidSchemaProbe = join(probeDir, 'invalid-schema.mjs');
  const contractsUrl = pathToFileURL(resolve(root, 'packages/contracts/dist/index.js')).href;
  writeFileSync(
    invalidSchemaProbe,
    `import { ProblemSchema } from ${JSON.stringify(contractsUrl)};
    ProblemSchema.parse({ status: 200, category: 'bogus', retriable: 'nope' });\n`,
    'utf8',
  );
  assertMustFail('deliberately invalid schema', [invalidSchemaProbe], /ZodError/i);

  // 4. Unapproved DONE task must fail per-task governance check even when another task is APPROVED
  const fakeTasksDir = join(probeDir, 'tasks');
  mkdirSync(fakeTasksDir, { recursive: true });
  writeFileSync(
    join(fakeTasksDir, 'PHASE_00.md'),
    `# Phase 00\n\n## P00-01 — Approved task\n\n- Status: DONE\n\n## P00-99 — Unapproved task\n\n- Status: DONE\n`,
    'utf8',
  );
  const fakeProgress = join(probeDir, 'PROGRESS.md');
  writeFileSync(
    fakeProgress,
    `# Progress\n\n## Session 2026-12-06 — P00-01 (DONE)\n- Independent Tech Lead Reviewer issued VERDICT: APPROVED\n\n## Session 2026-12-06 — P00-99 (NEEDS_REVIEW)\n- Awaiting review\n`,
    'utf8',
  );
  assertMustFail(
    'unapproved DONE task governance check',
    [
      resolve(root, 'scripts/check-task-governance.mjs'),
      '--tasks-dir',
      fakeTasksDir,
      '--progress',
      fakeProgress,
    ],
    /P00-99 is DONE without a latest-session Independent Tech Lead VERDICT: APPROVED/i,
  );

  // 5. Deliberately invalid OpenAPI & AsyncAPI fixtures must fail official contract validators
  const badOpenApi = join(probeDir, 'invalid-openapi.yaml');
  writeFileSync(
    badOpenApi,
    `openapi: 3.1.0\ninfo:\n  title: Broken\npaths:\n  /v1/broken:\n    get:\n      responses:\n        '200':\n          $ref: '#/components/responses/DoesNotExist'\n`,
    'utf8',
  );
  assertMustFail(
    'invalid OpenAPI 3.1 contract fixture',
    [resolve(root, 'scripts/validate-contracts.mjs'), '--openapi', badOpenApi],
    /Official Redocly OpenAPI 3\.1 validation failed/i,
  );

  const badAsyncApi = join(probeDir, 'invalid-asyncapi.yaml');
  writeFileSync(
    badAsyncApi,
    `asyncapi: 3.0.0\ninfo:\n  title: Broken\nchannels:\n  broken:\n    messages:\n      bad:\n        $ref: '#/components/messages/DoesNotExist'\n`,
    'utf8',
  );
  assertMustFail(
    'invalid AsyncAPI 3.0 contract fixture',
    [resolve(root, 'scripts/validate-contracts.mjs'), '--asyncapi', badAsyncApi],
    /Official @asyncapi\/parser validation failed/i,
  );

  // 6. Forbidden imports must fail ESLint boundary checks
  assertMustPass('forbidden imports negative probe (4/4)', [
    resolve(root, 'scripts/test-boundary-negative.mjs'),
  ]);

  // 7. Real repository task governance check must pass
  assertMustPass('task governance check', [resolve(root, 'scripts/check-task-governance.mjs')]);

  console.log('PASS: All P00-02/P00-04 CI negative and governance gates verified.');
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
