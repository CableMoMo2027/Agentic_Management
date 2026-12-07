import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';

export type DeploymentModeKind = 'local' | 'hybrid' | 'cloud-office-only';

export const PINNED_POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';

export interface DeploymentModeProfile {
  readonly mode: DeploymentModeKind;
  readonly requiresCloud: boolean;
  readonly requiresLocalInstall: boolean;
  readonly localRunnerService: boolean;
  readonly browserClosureStopsRunner: false;
  readonly privateDataLocalOnly: true;
  readonly pinnedImages: readonly string[];
}

export const DEPLOYMENT_MODE_PROFILES: Readonly<Record<DeploymentModeKind, DeploymentModeProfile>> =
  {
    local: {
      mode: 'local',
      requiresCloud: false,
      requiresLocalInstall: true,
      localRunnerService: true,
      browserClosureStopsRunner: false,
      privateDataLocalOnly: true,
      pinnedImages: [PINNED_POSTGRES_IMAGE],
    },
    hybrid: {
      mode: 'hybrid',
      requiresCloud: true,
      requiresLocalInstall: true,
      localRunnerService: true,
      browserClosureStopsRunner: false,
      privateDataLocalOnly: true,
      pinnedImages: [PINNED_POSTGRES_IMAGE],
    },
    'cloud-office-only': {
      mode: 'cloud-office-only',
      requiresCloud: true,
      requiresLocalInstall: false,
      localRunnerService: false,
      browserClosureStopsRunner: false,
      privateDataLocalOnly: true,
      pinnedImages: [],
    },
  };

const PINNED_DIGEST_REGEX = /@sha256:[0-9a-f]{64}$/i;

export function assertPinnedContainerImages(images: readonly string[]): void {
  for (const img of images) {
    if (!PINNED_DIGEST_REGEX.test(img)) {
      throw new Error(
        `UNSUPPORTED_FLOATING_IMAGE: Container image '${img}' must be pinned by @sha256 digest`,
      );
    }
  }
}

export function validateDeploymentModeConfig(input: {
  readonly mode: DeploymentModeKind;
  readonly cloudEndpointUrl?: string;
  readonly localRunnerInstalled: boolean;
  readonly containerImages: readonly string[];
}):
  | { readonly valid: true; readonly profile: DeploymentModeProfile }
  | {
      readonly valid: false;
      readonly errors: readonly string[];
    } {
  const profile = DEPLOYMENT_MODE_PROFILES[input.mode];
  const errors: string[] = [];

  for (const img of input.containerImages) {
    if (!PINNED_DIGEST_REGEX.test(img)) {
      errors.push(`UNSUPPORTED_FLOATING_IMAGE:${img}`);
    }
  }

  if (input.mode === 'local' && input.cloudEndpointUrl) {
    errors.push('LOCAL_MODE_MUST_NOT_REQUIRE_CLOUD');
  }
  if (profile.requiresCloud && !input.cloudEndpointUrl) {
    errors.push(`MODE_${input.mode.toUpperCase()}_REQUIRES_CLOUD_ENDPOINT`);
  }
  if (profile.requiresLocalInstall && !input.localRunnerInstalled) {
    errors.push(`MODE_${input.mode.toUpperCase()}_REQUIRES_LOCAL_RUNNER`);
  }
  if (input.mode === 'cloud-office-only' && input.localRunnerInstalled) {
    // Cloud office-only works with zero local install; flag if caller claimed it was mandatory
    errors.push('CLOUD_OFFICE_ONLY_REQUIRES_ZERO_LOCAL_INSTALL');
  }

  return errors.length === 0 ? { valid: true, profile } : { valid: false, errors };
}

export const BackupArtifactEntrySchema = z
  .object({
    relativePath: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    sizeBytes: z.number().int().min(0),
  })
  .strict();

export const BackupManifestSchema = z
  .object({
    revision: z.string().min(1),
    authorityEpoch: z.number().int().min(0),
    createdAt: z.string().min(1),
    artifacts: z.array(BackupArtifactEntrySchema),
  })
  .strict();

export type BackupArtifactEntry = z.infer<typeof BackupArtifactEntrySchema>;

export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export interface BackupRestoreVerificationResult {
  readonly coherent: boolean;
  readonly revision: string;
  readonly authorityEpoch: number;
  readonly verifiedFiles: number;
  readonly restoreDurationMs: number;
  readonly mismatches: readonly string[];
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function resolveContainedPath(baseDir: string, relativePath: string): string {
  if (
    relativePath.length === 0 ||
    isAbsolute(relativePath) ||
    /^[a-zA-Z]:/.test(relativePath) ||
    relativePath.includes('\0')
  ) {
    throw new Error(`PATH_TRAVERSAL_FORBIDDEN:${relativePath}`);
  }
  const root = resolve(baseDir);
  const candidate = resolve(root, relativePath);
  const rel = relative(root, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`PATH_TRAVERSAL_FORBIDDEN:${relativePath}`);
  }
  return candidate;
}

/**
 * Creates a disposable backup bundle with SHA-256 artifact manifest (`REC-09`).
 */
export function createVerifiedBackupBundle(input: {
  readonly sourceDir: string;
  readonly backupDir: string;
  readonly relativeFiles: readonly string[];
  readonly revision: string;
  readonly authorityEpoch: number;
}): BackupManifest {
  mkdirSync(input.backupDir, { recursive: true });
  const artifacts: BackupArtifactEntry[] = [];

  for (const rel of input.relativeFiles) {
    const src = resolveContainedPath(input.sourceDir, rel);
    const dst = resolveContainedPath(input.backupDir, rel);
    const data = readFileSync(src);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, data);
    artifacts.push({
      relativePath: rel,
      sha256: sha256Buffer(data),
      sizeBytes: data.byteLength,
    });
  }

  const manifest: BackupManifest = {
    revision: input.revision,
    authorityEpoch: input.authorityEpoch,
    createdAt: new Date().toISOString(),
    artifacts,
  };
  writeFileSync(join(input.backupDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Restores a backup bundle into a disposable target directory and verifies SHA-256 hash
 * & revision coherence (`REC-09`). Measures actual `restoreDurationMs` without asserting
 * unagreed RPO/RTO thresholds.
 */
export function restoreAndVerifyBackupBundle(input: {
  readonly backupDir: string;
  readonly restoreTargetDir: string;
}): BackupRestoreVerificationResult {
  const startMs = performance.now();
  const manifestPath = join(input.backupDir, 'backup-manifest.json');
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return {
      coherent: false,
      revision: '',
      authorityEpoch: 0,
      verifiedFiles: 0,
      restoreDurationMs: Math.round((performance.now() - startMs) * 100) / 100,
      mismatches: ['INVALID_BACKUP_MANIFEST_JSON'],
    };
  }
  const parsed = BackupManifestSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      coherent: false,
      revision: '',
      authorityEpoch: 0,
      verifiedFiles: 0,
      restoreDurationMs: Math.round((performance.now() - startMs) * 100) / 100,
      mismatches: ['INVALID_BACKUP_MANIFEST_SCHEMA'],
    };
  }
  const manifest = parsed.data;
  const mismatches: string[] = [];
  let verifiedFiles = 0;

  mkdirSync(input.restoreTargetDir, { recursive: true });
  for (const entry of manifest.artifacts) {
    let backedUp: string;
    let restoredPath: string;
    try {
      backedUp = resolveContainedPath(input.backupDir, entry.relativePath);
      restoredPath = resolveContainedPath(input.restoreTargetDir, entry.relativePath);
    } catch {
      mismatches.push(`PATH_TRAVERSAL_FORBIDDEN:${entry.relativePath}`);
      continue;
    }
    if (!existsSync(backedUp)) {
      mismatches.push(`MISSING_BACKUP_FILE:${entry.relativePath}`);
      continue;
    }
    const data = readFileSync(backedUp);
    const actualHash = sha256Buffer(data);
    if (actualHash !== entry.sha256) {
      mismatches.push(`HASH_MISMATCH:${entry.relativePath}`);
      continue;
    }
    mkdirSync(dirname(restoredPath), { recursive: true });
    writeFileSync(restoredPath, data);
    verifiedFiles += 1;
  }

  const restoreDurationMs = Math.round((performance.now() - startMs) * 100) / 100;
  return {
    coherent: mismatches.length === 0 && verifiedFiles === manifest.artifacts.length,
    revision: manifest.revision,
    authorityEpoch: manifest.authorityEpoch,
    verifiedFiles,
    restoreDurationMs,
    mismatches,
  };
}

export interface ReleaseRollbackManifest {
  readonly revision: string;
  readonly lockfileSha256: string;
  readonly pinnedImages: readonly string[];
  readonly rollbackSteps: readonly string[];
}

export function buildReleaseRollbackManifest(input: {
  readonly revision: string;
  readonly lockfilePath: string;
  readonly pinnedImages: readonly string[];
}): ReleaseRollbackManifest {
  assertPinnedContainerImages(input.pinnedImages);
  const lockfileSha256 = sha256Buffer(readFileSync(input.lockfilePath)).toUpperCase();
  return {
    revision: input.revision,
    lockfileSha256,
    pinnedImages: [...input.pinnedImages],
    rollbackSteps: [
      `git checkout ${input.revision}`,
      'bun install --frozen-lockfile',
      'Restore local PostgreSQL backup and bump runner_leases.epoch via Owner-confirmed REC-11 procedure',
      'Restart local runner service and verify /v1/healthz',
    ],
  };
}

const APPROVED_OSS_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Project-Original-MIT',
]);

export function verifyApprovedLicenses(
  entries: readonly { readonly name: string; readonly license: string }[],
): { readonly compliant: boolean; readonly unapproved: readonly string[] } {
  const unapproved: string[] = [];
  for (const item of entries) {
    if (!APPROVED_OSS_LICENSES.has(item.license)) {
      unapproved.push(`${item.name}:${item.license}`);
    }
  }
  return { compliant: unapproved.length === 0, unapproved };
}
