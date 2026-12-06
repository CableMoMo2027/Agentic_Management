import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { sha256Hex, writeArtifactAtomically } from './delivery-workflow.js';
import { RunnerProblemError } from './errors.js';
import { inspectAndValidateWorktreeDiff, runHardenedGit } from './git-worktree.js';
import { resolveScopedPath } from './policy-broker.js';

export interface ScopedTreeEntry {
  readonly relativePath: string;
  readonly kind: 'file' | 'directory';
  readonly sizeBytes?: number;
}

export interface ScopedFileDocument {
  readonly relativePath: string;
  readonly content: string;
  readonly digest: string;
  readonly language: string;
}

export interface ScopedFileSaveResult {
  readonly relativePath: string;
  readonly digest: string;
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
}

export interface ScopedWorktreeDiffResponse {
  readonly changedFiles: readonly string[];
  readonly unifiedDiff: string;
  readonly sourceDigest: string;
}

const MAX_EDITABLE_FILE_BYTES = 512 * 1024;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', '.turbo']);

function inferMonacoLanguage(relativePath: string): string {
  switch (extname(relativePath).toLowerCase()) {
    case '.ts':
    case '.tsx':
    case '.mts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.json':
      return 'json';
    case '.md':
      return 'markdown';
    case '.css':
      return 'css';
    case '.html':
      return 'html';
    case '.sql':
      return 'sql';
    case '.yaml':
    case '.yml':
      return 'yaml';
    default:
      return 'plaintext';
  }
}

function isLikelyBinary(bytes: Buffer): boolean {
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * Lists relative-only file tree entries inside an authorized task worktree (`P04-01`).
 * Never exposes host absolute paths or `.git` internals.
 */
export function listScopedWorktreeTree(
  worktreeRoot: string,
  maxEntries = 500,
): readonly ScopedTreeEntry[] {
  const results: ScopedTreeEntry[] = [];

  const walk = (absDir: string, relPrefix: string): void => {
    if (results.length >= maxEntries) return;
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (results.length >= maxEntries) return;
      if (SKIPPED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        results.push({ relativePath: relPath, kind: 'directory' });
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        const st = statSync(absPath);
        results.push({ relativePath: relPath, kind: 'file', sizeBytes: st.size });
      }
    }
  };

  walk(worktreeRoot, '');
  return results;
}

/**
 * Reads a single authorized text file from the scoped worktree with SHA-256 digest (`P04-01`).
 * Denies path traversal, `.git/`, symlinks escaping scope, binary blobs, and oversized files.
 */
export function readScopedWorktreeFile(
  worktreeRoot: string,
  relativePath: string,
): ScopedFileDocument {
  const resolvedPath = resolveScopedPath(worktreeRoot, relativePath);
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolvedPath);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:file-not-found',
      title: `Scoped file '${relativePath}' not found`,
      status: 404,
      category: 'permanent',
      code: 'FILE_NOT_FOUND',
      retriable: false,
    });
  }

  if (bytes.length > MAX_EDITABLE_FILE_BYTES) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:file-too-large',
      title: 'File exceeds inline editor size limit',
      status: 413,
      category: 'resource',
      code: 'FILE_TOO_LARGE',
      retriable: false,
    });
  }

  if (isLikelyBinary(bytes)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:binary-file-rejected',
      title: 'Binary files cannot be opened in the inline text editor',
      status: 415,
      category: 'permanent',
      code: 'BINARY_FILE_REJECTED',
      retriable: false,
    });
  }

  const normalizedRel = relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return {
    relativePath: normalizedRel,
    content: bytes.toString('utf8'),
    digest: sha256Hex(bytes),
    language: inferMonacoLanguage(normalizedRel),
  };
}

/**
 * Saves an edited file with optimistic concurrency (`expectedDigest`) (`P04-01`).
 * - If the file on disk was modified concurrently (`currentDigest !== expectedDigest`),
 *   fails closed with `409 FILE_REVISION_CONFLICT` without clobbering disk edits!
 * - Writes atomically via `fsync` + rename.
 */
export function saveScopedWorktreeFile(
  worktreeRoot: string,
  input: {
    readonly relativePath: string;
    readonly content: string;
    readonly expectedDigest: string | null;
  },
): ScopedFileSaveResult {
  const resolvedPath = resolveScopedPath(worktreeRoot, input.relativePath);
  const contentBytes = Buffer.from(input.content, 'utf8');
  if (contentBytes.length > MAX_EDITABLE_FILE_BYTES) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:file-too-large',
      title: 'Edited content exceeds inline editor size limit',
      status: 413,
      category: 'resource',
      code: 'FILE_TOO_LARGE',
      retriable: false,
    });
  }

  let currentDigest: string | null = null;
  try {
    const existingBytes = readFileSync(resolvedPath);
    currentDigest = sha256Hex(existingBytes);
  } catch {
    currentDigest = null;
  }

  if (currentDigest !== input.expectedDigest) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:file-revision-conflict',
      title: 'File changed on disk since last read; reload or merge to preserve concurrent edits',
      status: 409,
      category: 'permanent',
      code: 'FILE_REVISION_CONFLICT',
      retriable: false,
      detail: `expected=${input.expectedDigest ?? 'null'} current=${currentDigest ?? 'null'}`,
    });
  }

  const newDigest = writeArtifactAtomically(resolvedPath, contentBytes);
  const diffCheck = inspectAndValidateWorktreeDiff(worktreeRoot);
  const normalizedRel = input.relativePath.replaceAll('\\', '/').replace(/^\.\//, '');

  return {
    relativePath: normalizedRel,
    digest: newDigest,
    changedFiles: diffCheck.changedFiles,
    sourceDigest: diffCheck.sourceDigest,
  };
}

/**
 * Produces the relative-only unified Git diff and `sourceDigest` for an authorized worktree (`P04-01`).
 */
export function getScopedWorktreeDiff(worktreeRoot: string): ScopedWorktreeDiffResponse {
  const inspection = inspectAndValidateWorktreeDiff(worktreeRoot);
  const diffRes = runHardenedGit(worktreeRoot, ['diff', '--no-ext-diff', '--unified=3', 'HEAD']);
  return {
    changedFiles: inspection.changedFiles,
    unifiedDiff: diffRes.stdout,
    sourceDigest: inspection.sourceDigest,
  };
}
