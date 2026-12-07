import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';

/**
 * Maximum single `pty.ack` bytesConsumed value (16 MiB upper bound against bogus/overflow inputs).
 */
export const PTY_ACK_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Zod schema validating `POST /v1/pty/:sessionId/ack` payloads (API_SPECIFICATION.md:22).
 */
export const PtyAckRequestSchema = z
  .object({
    bytesConsumed: z.number().int().positive().max(PTY_ACK_MAX_BYTES),
  })
  .strict();

export type PtyAckRequest = z.infer<typeof PtyAckRequestSchema>;

const NonEmptySafePathSchema = z
  .string()
  .min(1, 'Path must be a non-empty string')
  .refine((value) => !value.includes('\0'), 'Path must not contain null bytes');

/**
 * Accepts a 64-char hex SHA-256 digest with or without a leading `sha256:` prefix.
 */
export const SourceDigestSchema = z
  .string()
  .regex(
    /^(?:sha256:)?[0-9a-f]{64}$/i,
    'sourceDigest must be a 64-character hex SHA-256 digest (optional sha256: prefix)',
  );

export const RestoredTaskRecordSchema = z
  .object({
    taskId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    state: z.string().min(1),
    sourceDigest: SourceDigestSchema.nullable(),
    worktreeRef: z.string().min(1).optional(),
  })
  .strict();

export type RestoredTaskRecord = z.infer<typeof RestoredTaskRecordSchema>;

export const ReconcileWorktreesOptionsSchema = z
  .object({
    allowedWorktreeRoot: NonEmptySafePathSchema.optional(),
  })
  .strict();

export type ReconcileWorktreesOptions = z.infer<typeof ReconcileWorktreesOptionsSchema>;

export type WorktreeDirResolver = (
  task: RestoredTaskRecord,
) => string | null | undefined | Promise<string | null | undefined>;

export type TaskReconciliationStatus =
  | 'matched'
  | 'divergent'
  | 'missing_worktree'
  | 'path_violation'
  | 'missing_expected_digest'
  | 'skipped_no_digest';

export interface TaskReconciliationOutcome {
  readonly taskId: string;
  readonly projectId?: string;
  readonly previousState: string;
  readonly resultingState: string;
  readonly status: TaskReconciliationStatus;
  readonly matched: boolean;
  readonly expectedDigest: string | null;
  readonly actualDigest: string | null;
  readonly reason: 'post_restore_divergence' | null;
  readonly detail: string | null;
}

export interface WorktreeReconciliationReport {
  readonly allMatched: boolean;
  readonly totalTasks: number;
  readonly matchedCount: number;
  readonly blockedCount: number;
  readonly blockedTaskIds: readonly string[];
  readonly results: readonly TaskReconciliationOutcome[];
}

export interface ComputeWorktreeDigestOptions {
  readonly allowedBaseDir?: string;
}

const PRE_WORKTREE_STATES = new Set(['draft', 'discovery', 'planned', 'queued']);
const SKIPPED_WORKTREE_ENTRIES = new Set(['.git']);

/**
 * Normalizes a validated SHA-256 digest to canonical lowercase `sha256:<64-hex>` form.
 */
export function normalizeSourceDigest(digest: string): string {
  const parsed = SourceDigestSchema.parse(digest);
  const hex = parsed.toLowerCase().startsWith('sha256:') ? parsed.slice(7) : parsed;
  return `sha256:${hex.toLowerCase()}`;
}

function isContainedInRoot(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function assertWorktreeContainment(dirPath: string, allowedBaseDir?: string): string {
  const validatedDir = NonEmptySafePathSchema.parse(dirPath);

  if (allowedBaseDir !== undefined) {
    const validatedBase = NonEmptySafePathSchema.parse(allowedBaseDir);
    if (!existsSync(validatedBase) || !statSync(validatedBase).isDirectory()) {
      throw new Error('PATH_CONTAINMENT_VIOLATION: Allowed base directory does not exist');
    }
    const canonicalBase = realpathSync(validatedBase);
    const lexicalCandidate = resolve(canonicalBase, validatedDir);
    if (!isContainedInRoot(canonicalBase, lexicalCandidate)) {
      throw new Error(
        'PATH_CONTAINMENT_VIOLATION: Resolved worktree path escapes allowed base directory',
      );
    }
    if (!existsSync(lexicalCandidate)) {
      throw new Error('WORKTREE_NOT_FOUND: Worktree directory does not exist on disk');
    }
    const canonicalTarget = realpathSync(lexicalCandidate);
    if (!isContainedInRoot(canonicalBase, canonicalTarget)) {
      throw new Error(
        'PATH_CONTAINMENT_VIOLATION: Canonical worktree path escapes allowed base directory',
      );
    }
    if (!statSync(canonicalTarget).isDirectory()) {
      throw new Error('WORKTREE_NOT_DIRECTORY: Resolved worktree path is not a directory');
    }
    return canonicalTarget;
  }

  const resolvedDir = resolve(validatedDir);
  if (!existsSync(resolvedDir)) {
    throw new Error('WORKTREE_NOT_FOUND: Worktree directory does not exist on disk');
  }
  const canonicalTarget = realpathSync(resolvedDir);
  if (!statSync(canonicalTarget).isDirectory()) {
    throw new Error('WORKTREE_NOT_DIRECTORY: Resolved worktree path is not a directory');
  }
  return canonicalTarget;
}

/**
 * Deterministically computes a SHA-256 `source_digest` (`sha256:<64-hex>`) over all files
 * inside a local task worktree directory (`RECOVERY_PROTOCOL.md:11` / `REC-11`).
 *
 * - Skips `.git` metadata so index/timestamp noise does not cause false divergence.
 * - Rejects null bytes, missing/non-directory paths, base-dir escapes, and symlinks
 *   whose resolved targets escape the worktree root.
 * - Sorts entries by UTF-16 code units with forward-slash relative paths for cross-OS determinism.
 */
export function computeWorktreeDigest(
  dirPath: string,
  options?: ComputeWorktreeDigestOptions,
): string {
  const canonicalRoot = assertWorktreeContainment(dirPath, options?.allowedBaseDir);
  const outerHash = createHash('sha256');

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    for (const entry of entries) {
      if (SKIPPED_WORKTREE_ENTRIES.has(entry.name)) {
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);
      const lstat = lstatSync(absPath);

      if (lstat.isSymbolicLink()) {
        let resolvedLink: string;
        try {
          resolvedLink = realpathSync(absPath);
        } catch {
          throw new Error(
            `SYMLINK_ESCAPE_FORBIDDEN: Broken or unreadable symlink inside worktree (${relPath})`,
          );
        }
        if (!isContainedInRoot(canonicalRoot, resolvedLink)) {
          throw new Error(
            `SYMLINK_ESCAPE_FORBIDDEN: Symlink target escapes worktree root (${relPath})`,
          );
        }
        const linkTarget = readlinkSync(absPath);
        outerHash.update(`L\0${relPath}\0${linkTarget}\0`, 'utf8');
        continue;
      }

      const realEntry = realpathSync(absPath);
      if (!isContainedInRoot(canonicalRoot, realEntry)) {
        throw new Error(
          `PATH_CONTAINMENT_VIOLATION: Entry resolves outside worktree root (${relPath})`,
        );
      }

      if (lstat.isDirectory()) {
        outerHash.update(`D\0${relPath}\0`, 'utf8');
        walk(absPath, relPath);
      } else if (lstat.isFile()) {
        const fileBytes = readFileSync(absPath);
        const fileHash = createHash('sha256').update(fileBytes).digest('hex');
        outerHash.update(`F\0${relPath}\0${fileBytes.byteLength}\0${fileHash}\0`, 'utf8');
      }
    }
  };

  walk(canonicalRoot, '');
  return `sha256:${outerHash.digest('hex')}`;
}

/**
 * Post-restore worktree reconciliation (`RECOVERY_PROTOCOL.md:11` / `REC-11`):
 * Compares each restored DB task's expected `source_digest` against the actual SHA-256 digest
 * computed from its local working tree. Any task whose worktree is missing, escapes path
 * containment, or diverges from the restored DB digest is marked `blocked` with explicit
 * reason `post_restore_divergence`.
 */
export async function reconcileRestoredWorktrees(
  restoredTasks: readonly RestoredTaskRecord[],
  worktreeDirResolver: WorktreeDirResolver,
  options?: ReconcileWorktreesOptions,
): Promise<WorktreeReconciliationReport> {
  const validatedTasks = z.array(RestoredTaskRecordSchema).parse(restoredTasks);
  const validatedOptions =
    options === undefined ? undefined : ReconcileWorktreesOptionsSchema.parse(options);

  const results: TaskReconciliationOutcome[] = [];
  const blockedTaskIds: string[] = [];
  let matchedCount = 0;

  for (const task of validatedTasks) {
    if (task.sourceDigest === null) {
      if (PRE_WORKTREE_STATES.has(task.state)) {
        matchedCount += 1;
        results.push({
          taskId: task.taskId,
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          previousState: task.state,
          resultingState: task.state,
          status: 'skipped_no_digest',
          matched: true,
          expectedDigest: null,
          actualDigest: null,
          reason: null,
          detail: null,
        });
      } else {
        blockedTaskIds.push(task.taskId);
        results.push({
          taskId: task.taskId,
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          previousState: task.state,
          resultingState: 'blocked',
          status: 'missing_expected_digest',
          matched: false,
          expectedDigest: null,
          actualDigest: null,
          reason: 'post_restore_divergence',
          detail: `Active restored task '${task.taskId}' is missing an expected source_digest`,
        });
      }
      continue;
    }

    const expectedDigest = normalizeSourceDigest(task.sourceDigest);
    const resolvedDir = await worktreeDirResolver(task);

    if (!resolvedDir) {
      blockedTaskIds.push(task.taskId);
      results.push({
        taskId: task.taskId,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        previousState: task.state,
        resultingState: 'blocked',
        status: 'missing_worktree',
        matched: false,
        expectedDigest,
        actualDigest: null,
        reason: 'post_restore_divergence',
        detail: `No local worktree path could be resolved for restored task '${task.taskId}'`,
      });
      continue;
    }

    let actualDigest: string;
    try {
      actualDigest = computeWorktreeDigest(
        resolvedDir,
        validatedOptions?.allowedWorktreeRoot !== undefined
          ? { allowedBaseDir: validatedOptions.allowedWorktreeRoot }
          : undefined,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isMissing =
        message.startsWith('WORKTREE_NOT_FOUND:') || message.startsWith('WORKTREE_NOT_DIRECTORY:');
      blockedTaskIds.push(task.taskId);
      results.push({
        taskId: task.taskId,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        previousState: task.state,
        resultingState: 'blocked',
        status: isMissing ? 'missing_worktree' : 'path_violation',
        matched: false,
        expectedDigest,
        actualDigest: null,
        reason: 'post_restore_divergence',
        detail: isMissing
          ? `Local worktree is missing or not a directory for restored task '${task.taskId}'`
          : `Path containment or symlink safety check failed for restored task '${task.taskId}'`,
      });
      continue;
    }

    if (actualDigest === expectedDigest) {
      matchedCount += 1;
      results.push({
        taskId: task.taskId,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        previousState: task.state,
        resultingState: task.state,
        status: 'matched',
        matched: true,
        expectedDigest,
        actualDigest,
        reason: null,
        detail: null,
      });
    } else {
      blockedTaskIds.push(task.taskId);
      results.push({
        taskId: task.taskId,
        ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
        previousState: task.state,
        resultingState: 'blocked',
        status: 'divergent',
        matched: false,
        expectedDigest,
        actualDigest,
        reason: 'post_restore_divergence',
        detail: `Working-tree source_digest diverged for restored task '${task.taskId}' (expected=${expectedDigest}, actual=${actualDigest})`,
      });
    }
  }

  return {
    allMatched: blockedTaskIds.length === 0,
    totalTasks: validatedTasks.length,
    matchedCount,
    blockedCount: blockedTaskIds.length,
    blockedTaskIds,
    results,
  };
}
