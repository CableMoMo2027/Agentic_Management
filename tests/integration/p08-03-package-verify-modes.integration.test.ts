import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertPinnedContainerImages,
  buildReleaseRollbackManifest,
  createVerifiedBackupBundle,
  DEPLOYMENT_MODE_PROFILES,
  PINNED_POSTGRES_IMAGE,
  restoreAndVerifyBackupBundle,
  validateDeploymentModeConfig,
  verifyApprovedLicenses,
} from '../../packages/config/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const ROOT = resolve(import.meta.dirname, '../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('P08-03 — Package and verify deployment modes, Dev CLI, REC-09 backup/restore & licensing', () => {
  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-13: verifies all 3 deployment modes (local, hybrid, cloud-office-only) and rejects floating container tags', () => {
    expect(DEPLOYMENT_MODE_PROFILES.local.requiresCloud).toBe(false);
    expect(DEPLOYMENT_MODE_PROFILES.local.browserClosureStopsRunner).toBe(false);
    expect(DEPLOYMENT_MODE_PROFILES.local.privateDataLocalOnly).toBe(true);

    expect(DEPLOYMENT_MODE_PROFILES['cloud-office-only'].requiresLocalInstall).toBe(false);
    expect(DEPLOYMENT_MODE_PROFILES['cloud-office-only'].localRunnerService).toBe(false);

    // 1. Valid local mode (zero mandatory cloud)
    const localValid = validateDeploymentModeConfig({
      mode: 'local',
      localRunnerInstalled: true,
      containerImages: [PINNED_POSTGRES_IMAGE],
    });
    expect(localValid.valid).toBe(true);

    // 2. Valid hybrid mode (private data stays local; cloud endpoint explicitly configured)
    const hybridValid = validateDeploymentModeConfig({
      mode: 'hybrid',
      cloudEndpointUrl: 'https://office.agentic.example',
      localRunnerInstalled: true,
      containerImages: [PINNED_POSTGRES_IMAGE],
    });
    expect(hybridValid.valid).toBe(true);

    // 3. Valid cloud-office-only mode (zero local install required)
    const cloudOnlyValid = validateDeploymentModeConfig({
      mode: 'cloud-office-only',
      cloudEndpointUrl: 'https://office.agentic.example',
      localRunnerInstalled: false,
      containerImages: [],
    });
    expect(cloudOnlyValid.valid).toBe(true);

    // 4. Reject floating container image tag
    const floatingTag = validateDeploymentModeConfig({
      mode: 'local',
      localRunnerInstalled: true,
      containerImages: ['postgres:16-alpine'],
    });
    expect(floatingTag.valid).toBe(false);
    if (!floatingTag.valid) {
      expect(floatingTag.errors.some((e) => e.startsWith('UNSUPPORTED_FLOATING_IMAGE:'))).toBe(
        true,
      );
    }
    expect(() => assertPinnedContainerImages(['postgres:latest'])).toThrow(
      /UNSUPPORTED_FLOATING_IMAGE/,
    );
    // Reject truncated 63-hex sha256 digest (scrutinize BLOCKER-2 regression)
    expect(() =>
      assertPinnedContainerImages([
        'postgres:16-alpine@sha256:f2f98726820d342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d',
      ]),
    ).toThrow(/UNSUPPORTED_FLOATING_IMAGE/);
    expect(PINNED_POSTGRES_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);

    // 5. Reject local mode claiming mandatory cloud or hybrid missing cloud endpoint
    const localWithCloud = validateDeploymentModeConfig({
      mode: 'local',
      cloudEndpointUrl: 'https://cloud.forbidden.example',
      localRunnerInstalled: true,
      containerImages: [PINNED_POSTGRES_IMAGE],
    });
    expect(localWithCloud.valid).toBe(false);

    const hybridNoCloud = validateDeploymentModeConfig({
      mode: 'hybrid',
      localRunnerInstalled: true,
      containerImages: [PINNED_POSTGRES_IMAGE],
    });
    expect(hybridNoCloud.valid).toBe(false);
  });

  it('AC-13: runs reproducible Dev CLI preflight and verifies pinned full-local Compose profile', () => {
    const raw = execFileSync(
      process.execPath,
      [join(ROOT, 'scripts', 'dev-launcher.mjs'), '--preflight-json'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    const report = JSON.parse(raw) as {
      os: string;
      nodeVersion: string;
      nodeSupported: boolean;
      lockfileSha256: string | null;
      composeFilePresent: boolean;
      modes: Record<
        string,
        {
          requiresCloud: boolean;
          requiresLocalInstall: boolean;
          browserClosureStopsRunner: boolean;
        }
      >;
    };

    const expectedLockfileSha = createHash('sha256')
      .update(readFileSync(join(ROOT, 'bun.lock')))
      .digest('hex')
      .toUpperCase();

    expect(report.nodeSupported).toBe(true);
    expect(report.lockfileSha256).toBe(expectedLockfileSha);
    expect(report.composeFilePresent).toBe(true);
    expect(report.modes.local?.requiresCloud).toBe(false);
    expect(report.modes.local?.browserClosureStopsRunner).toBe(false);
    expect(report.modes['cloud-office-only']?.requiresLocalInstall).toBe(false);

    const composeYml = readFileSync(
      join(ROOT, 'infra', 'compose', 'docker-compose.full-local.yml'),
      'utf8',
    );
    expect(composeYml).toContain(PINNED_POSTGRES_IMAGE);
    expect(composeYml).toContain('127.0.0.1:54322:5432');
    expect(composeYml).toContain('memory: 512M');
    expect(composeYml).toContain(':?LOCAL_POSTGRES_PASSWORD');
    expect(composeYml).not.toContain('agentic-local-dev-change-me');
  });

  it('REC-09: creates disposable backup bundle, verifies restore coherence & catches tampered backup artifacts', () => {
    const srcDir = makeTempDir('p08-03-src-');
    const backupDir = makeTempDir('p08-03-backup-');
    const restoreDir = makeTempDir('p08-03-restore-');

    writeFileSync(join(srcDir, 'pg-dump.sql'), '-- local postgres logical snapshot\nSELECT 1;\n');
    writeFileSync(
      join(srcDir, 'authority-epoch.json'),
      JSON.stringify({ epoch: 4, scope: 'local-runner' }),
    );

    const manifest = createVerifiedBackupBundle({
      sourceDir: srcDir,
      backupDir,
      relativeFiles: ['pg-dump.sql', 'authority-epoch.json'],
      revision: 'p08-03-test-rev',
      authorityEpoch: 4,
    });
    expect(manifest.artifacts).toHaveLength(2);
    expect(manifest.authorityEpoch).toBe(4);

    // Clean restore passes SHA-256 verification and measures actual duration
    const restored = restoreAndVerifyBackupBundle({
      backupDir,
      restoreTargetDir: restoreDir,
    });
    expect(restored.coherent).toBe(true);
    expect(restored.verifiedFiles).toBe(2);
    expect(restored.mismatches).toEqual([]);
    expect(restored.restoreDurationMs).toBeGreaterThanOrEqual(0);
    expect(readFileSync(join(restoreDir, 'pg-dump.sql'), 'utf8')).toContain('SELECT 1;');

    // Tampered backup artifact fails closed with HASH_MISMATCH
    writeFileSync(join(backupDir, 'pg-dump.sql'), '-- tampered payload\nDROP TABLE users;\n');
    const tamperedRestore = restoreAndVerifyBackupBundle({
      backupDir,
      restoreTargetDir: makeTempDir('p08-03-tampered-'),
    });
    expect(tamperedRestore.coherent).toBe(false);
    expect(tamperedRestore.mismatches).toContain('HASH_MISMATCH:pg-dump.sql');

    // Malformed backup-manifest.json fails closed via Zod schema validation
    const badSchemaBackup = makeTempDir('p08-03-bad-schema-');
    writeFileSync(
      join(badSchemaBackup, 'backup-manifest.json'),
      JSON.stringify({ revision: 123, artifacts: 'not-an-array' }),
    );
    const badSchemaRestore = restoreAndVerifyBackupBundle({
      backupDir: badSchemaBackup,
      restoreTargetDir: makeTempDir('p08-03-bad-schema-res-'),
    });
    expect(badSchemaRestore.coherent).toBe(false);
    expect(badSchemaRestore.mismatches).toContain('INVALID_BACKUP_MANIFEST_SCHEMA');
  });

  it('AC-13: generates deterministic rollback manifest and enforces approved OSS licenses', () => {
    const rollback = buildReleaseRollbackManifest({
      revision: '2611a91589f898bbdd15a97807608125e83feba4',
      lockfilePath: join(ROOT, 'bun.lock'),
      pinnedImages: [PINNED_POSTGRES_IMAGE],
    });
    expect(rollback.lockfileSha256).toMatch(/^[0-9A-F]{64}$/);
    expect(rollback.pinnedImages).toEqual([PINNED_POSTGRES_IMAGE]);
    expect(rollback.rollbackSteps.some((s) => s.includes('bun install --frozen-lockfile'))).toBe(
      true,
    );
    expect(rollback.rollbackSteps.some((s) => s.includes('REC-11'))).toBe(true);

    const okLicenses = verifyApprovedLicenses([
      { name: 'phaser', license: 'MIT' },
      { name: 'socket.io', license: 'MIT' },
      { name: 'livekit-server-sdk', license: 'Apache-2.0' },
      { name: 'office-tileset', license: 'Project-Original-MIT' },
    ]);
    expect(okLicenses.compliant).toBe(true);
    expect(okLicenses.unapproved).toEqual([]);

    const badLicenses = verifyApprovedLicenses([
      { name: 'phaser', license: 'MIT' },
      { name: 'unknown-asset', license: 'UNLICENSED' },
    ]);
    expect(badLicenses.compliant).toBe(false);
    expect(badLicenses.unapproved).toEqual(['unknown-asset:UNLICENSED']);
  });

  it.each([
    'postgresql://postgres@127.0.0.1:54322/local?application_name=fixture',
    'postgresql://postgres:fixture-secret@[malformed/local',
  ])('rejects unsupported database settings without logging credentials', (databaseUrl) => {
    const child = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts', 'dev-launcher.mjs'), '--runner-only'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          LOCAL_PG_URL: databaseUrl,
        },
        timeout: 6000,
      },
    );
    expect(child.status).toBe(2);
    expect(child.stderr).toContain('loopback PostgreSQL URI without query options or fragments');
    expect(child.stderr).not.toContain('fixture-secret');
  });

  it('AC-13 E2E: launches real dev-launcher --runner-only wired to PostgreSQL 16, real runner HTTP & Socket.IO office', async () => {
    let container: StartedTestContainer | undefined;
    const childProcs: ReturnType<typeof spawn>[] = [];
    try {
      container = await startEphemeralContainer({
        image: PINNED_POSTGRES_IMAGE,
        exposedPorts: [5432],
        env: {
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 'p08_03_launcher_pw',
          POSTGRES_DB: 'agentic_launcher_test',
        },
      });
      const pgUrl = `postgresql://postgres:p08_03_launcher_pw@${container.getHost()}:${container.getMappedPort(5432)}/agentic_launcher_test`;

      const child = spawn(
        process.execPath,
        [join(ROOT, 'scripts', 'dev-launcher.mjs'), '--runner-only'],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            LOCAL_PG_URL: pgUrl,
            LOCAL_RUNNER_PORT: '0',
            OFFICE_PORT: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      childProcs.push(child);

      const ready = await new Promise<{
        runnerUrl: string;
        officeUrl: string;
        taskId: string;
        browserClosureStopsRunner: boolean;
      }>((resolveReady, rejectReady) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(
          () => rejectReady(new Error(`dev-launcher timeout. stderr=${stderrBuf}`)),
          20_000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          for (const line of stdoutBuf.split(/\r?\n/)) {
            if (line.includes('"dev_stack_ready"')) {
              clearTimeout(timer);
              resolveReady(JSON.parse(line));
              return;
            }
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`dev-launcher exited early (${code}): ${stderrBuf}`));
        });
      });

      expect(ready.browserClosureStopsRunner).toBe(false);

      // 1. Real runner loopback healthz returns 200 OK
      const healthRes = await fetch(`${ready.runnerUrl}/v1/healthz`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { status: string; service: string };
      expect(healthBody.status).toBe('ok');
      expect(healthBody.service).toBe('agentic-local-runner');

      // 2. Unauthenticated engineering endpoint fails closed 401
      const unauthTree = await fetch(`${ready.runnerUrl}/v1/tasks/${ready.taskId}/tree`);
      expect(unauthTree.status).toBe(401);

      // 3. Real Socket.IO office endpoint responds 200 OK
      const officeRes = await fetch(ready.officeUrl);
      expect(officeRes.status).toBe(200);
    } finally {
      for (const proc of childProcs) {
        if (!proc.killed) {
          proc.kill();
        }
      }
      await container?.stop();
    }
  }, 60_000);
});
