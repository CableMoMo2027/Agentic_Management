import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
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

interface GitInvocationOptions {
  readonly timeoutMs?: number;
  readonly isolatedConfigFile?: string;
}

export function runHardenedGit(
  cwd: string,
  args: readonly string[],
  options?: GitInvocationOptions,
): HardenedGitResult {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: options?.timeoutMs,
    env: {
      ...(options?.isolatedConfigFile
        ? {
            PATH: process.env.PATH,
            SYSTEMROOT: process.env.SYSTEMROOT,
            COMSPEC: process.env.COMSPEC,
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
            GIT_CONFIG_GLOBAL: options.isolatedConfigFile,
          }
        : process.env),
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

export function isLocalRepositoryRoot(path: string): boolean {
  try {
    const metadata = resolve(path, '.git');
    return (
      realpathSync(path) === path &&
      lstatSync(metadata).isDirectory() &&
      !existsSync(resolve(metadata, 'commondir')) &&
      !existsSync(resolve(metadata, 'objects/info/alternates')) &&
      !existsSync(resolve(metadata, 'objects/info/http-alternates'))
    );
  } catch {
    return false;
  }
}

/** Copies committed Git objects into Runner-owned storage before checkout. */
export function createImportedWorktree(
  source: string,
  runDirectory: string,
  options: GitInvocationOptions,
): ScopedWorktree {
  if (!isLocalRepositoryRoot(source))
    throw new Error('Authorized Git root changed or is unavailable');
  mkdirSync(resolve(runDirectory, '..'), { recursive: true });
  mkdirSync(runDirectory);
  const snapshot = resolve(runDirectory, 'snapshot');
  const clone = runHardenedGit(
    runDirectory,
    [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.file.allow=always',
      'clone',
      '--local',
      '--no-hardlinks',
      '--no-checkout',
      '--template=',
      '--',
      resolve(source, '.git'),
      snapshot,
    ],
    options,
  );
  if (clone.status !== 0) throw new Error('Could not copy the authorized Git repository');
  const head = runHardenedGit(snapshot, ['rev-parse', '--verify', 'HEAD'], options);
  if (head.status !== 0) {
    const refs = runHardenedGit(
      snapshot,
      ['for-each-ref', '--count=1', '--format=%(refname)'],
      options,
    );
    if (refs.status !== 0 || refs.stdout.trim()) throw new Error('Repository HEAD is unavailable');
    const baseline = runHardenedGit(
      snapshot,
      [
        '-c',
        'user.name=Local fixture',
        '-c',
        'user.email=fixture@agentic.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'Private greenfield baseline',
      ],
      options,
    );
    if (baseline.status !== 0) throw new Error('Could not create a private greenfield baseline');
  }
  return createScopedWorktree(snapshot, resolve(runDirectory, 'checkout'), options);
}

/**
 * Creates a detached, isolated Git worktree for a run without touching dirty user edits
 * in `repoRoot`.
 */
export function createScopedWorktree(
  repoRoot: string,
  worktreePath: string,
  options?: GitInvocationOptions,
): ScopedWorktree {
  const head = runHardenedGit(repoRoot, ['rev-parse', 'HEAD'], options);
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
  const add = runHardenedGit(
    repoRoot,
    ['worktree', 'add', '--detach', worktreePath, baseCommitSha],
    options,
  );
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
export function inspectAndValidateWorktreeDiff(
  worktreePath: string,
  options?: GitInvocationOptions,
): {
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
} {
  const { changedFiles, sourceDigest } = inspectAndReadWorktreeDiff(worktreePath, options);
  return { changedFiles, sourceDigest };
}

export function inspectAndReadWorktreeDiff(
  worktreePath: string,
  options?: GitInvocationOptions,
): {
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
  readonly unifiedDiff: string;
} {
  const statusRes = runHardenedGit(worktreePath, ['status', '--porcelain=v1', '-uall'], options);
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

  const diffRes = runHardenedGit(
    worktreePath,
    ['diff', '--no-ext-diff', '--no-textconv', 'HEAD'],
    options,
  );
  if (diffRes.status !== 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:git-error',
      title: 'Failed to read worktree diff',
      status: 500,
      category: 'transient',
      code: 'GIT_DIFF_FAILED',
      retriable: true,
    });
  }
  const digest = createHash('sha256')
    .update(statusRes.stdout, 'utf8')
    .update('\0')
    .update(diffRes.stdout, 'utf8')
    .digest('hex');

  return {
    changedFiles,
    sourceDigest: `sha256:${digest}`,
    unifiedDiff: diffRes.stdout,
  };
}
