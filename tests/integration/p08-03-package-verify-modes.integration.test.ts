import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
});
