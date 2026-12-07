import { z } from 'zod';

/**
 * Server-only runtime configuration scaffold (P00-01).
 * Forbidden from browser imports (enforced by eslint.config.mjs).
 */
export const ServerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEPLOYMENT_MODE: z.enum(['local', 'cloud-office-only', 'hybrid']).default('local'),
});

export type ServerEnv = z.infer<typeof ServerEnvSchema>;

export {
  assertPinnedContainerImages,
  type BackupArtifactEntry,
  type BackupManifest,
  type BackupRestoreVerificationResult,
  buildReleaseRollbackManifest,
  createVerifiedBackupBundle,
  DEPLOYMENT_MODE_PROFILES,
  type DeploymentModeKind,
  type DeploymentModeProfile,
  PINNED_POSTGRES_IMAGE,
  type ReleaseRollbackManifest,
  restoreAndVerifyBackupBundle,
  validateDeploymentModeConfig,
  verifyApprovedLicenses,
} from './deployment-modes.js';

export {
  type ComputeWorktreeDigestOptions,
  computeWorktreeDigest,
  normalizeSourceDigest,
  PTY_ACK_MAX_BYTES,
  type PtyAckRequest,
  PtyAckRequestSchema,
  type ReconcileWorktreesOptions,
  ReconcileWorktreesOptionsSchema,
  type RestoredTaskRecord,
  RestoredTaskRecordSchema,
  reconcileRestoredWorktrees,
  SourceDigestSchema,
  type TaskReconciliationOutcome,
  type TaskReconciliationStatus,
  type WorktreeDirResolver,
  type WorktreeReconciliationReport,
} from './recovery-reconciler.js';

export function parseServerEnv(raw: Record<string, string | undefined>): ServerEnv {
  return ServerEnvSchema.parse(raw);
}
