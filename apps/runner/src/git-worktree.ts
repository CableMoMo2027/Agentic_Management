import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { RunnerProblemError } from './errors.js';

/**
 * Hardened Git flags (TH-16 / SB-09):
 * Disables repository-controlled hooks, fsmonitor, ext protocol, and recursive submodules
 * so untrusted imported repositories cannot achieve RCE during runner Git operations.
 */
export const HARDENED_GIT_FLAGS: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'submodule.recurse=false',
];

export interface HardenedGitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runHardenedGit(cwd: string, args: readonly string[]): HardenedGitResult {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export interface ScopedWorktree {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
}

/**
 * Creates a detached, isolated Git worktree for a run without touching dirty user edits
 * in `repoRoot`.
 */
export function createScopedWorktree(repoRoot: string, worktreePath: string): ScopedWorktree {
  const head = runHardenedGit(repoRoot, ['rev-parse', 'HEAD']);
  if (head.status !== 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:git-error',
      title: 'Failed to resolve repository HEAD commit',
      status: 400,
      category: 'permanent',
      code: 'GIT_HEAD_UNAVAILABLE',
      retriable: false,
    });
  }
  const baseCommitSha = head.stdout.trim();

  mkdirSync(resolve(worktreePath, '..'), { recursive: true });
  const add = runHardenedGit(repoRoot, [
    'worktree',
    'add',
    '--detach',
    worktreePath,
    baseCommitSha,
  ]);
  if (add.status !== 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:git-error',
      title: 'Failed to create isolated Git worktree',
      status: 500,
      category: 'transient',
      code: 'GIT_WORKTREE_ADD_FAILED',
      retriable: true,
    });
  }

  return { repoRoot, worktreePath, baseCommitSha };
}

export function removeScopedWorktree(repoRoot: string, worktreePath: string): void {
  runHardenedGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
  if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
  runHardenedGit(repoRoot, ['worktree', 'prune']);
}

/**
 * Validates that no modified, staged, or untracked path in the worktree touches
 * `.git/` or `.gitmodules` (case-insensitive, SB-09) and returns an immutable source digest.
 */
export function inspectAndValidateWorktreeDiff(worktreePath: string): {
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
} {
  const statusRes = runHardenedGit(worktreePath, ['status', '--porcelain=v1', '-uall']);
  if (statusRes.status !== 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:git-error',
      title: 'Failed to inspect worktree status',
      status: 500,
      category: 'transient',
      code: 'GIT_STATUS_FAILED',
      retriable: true,
    });
  }

  const changedFiles: string[] = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rawPath = line.slice(3).trim();
    const parts = rawPath.split(' -> ');
    for (const candidate of parts) {
      const cleaned = candidate.replace(/^"|"$/g, '');
      const segments = cleaned.split(/[\\/]+/);
      for (const seg of segments) {
        const lower = seg.toLowerCase();
        if (lower === '.git' || lower === '.gitmodules') {
          throw new RunnerProblemError({
            type: 'urn:agentic:problem:git-tamper-denied',
            title: `Worktree diff touches forbidden Git metadata path: ${cleaned}`,
            status: 403,
            category: 'security',
            code: 'GIT_METADATA_DIFF_FORBIDDEN',
            retriable: false,
          });
        }
      }
      changedFiles.push(cleaned);
    }
  }

  const diffRes = runHardenedGit(worktreePath, ['diff', 'HEAD']);
  const digest = createHash('sha256')
    .update(statusRes.stdout, 'utf8')
    .update('\0')
    .update(diffRes.stdout, 'utf8')
    .digest('hex');

  return {
    changedFiles,
    sourceDigest: `sha256:${digest}`,
  };
}
