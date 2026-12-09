import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import type { ControlMode } from '@agentic-management/contracts';
import { redactSecretString } from '@agentic-management/observability';
import { RunnerProblemError } from './errors.js';

const FORBIDDEN_TOOLS = new Set([
  'host_shell',
  'raw_docker',
  'credential_read',
  'host_fs_unscoped',
  'network_raw',
]);

const HIGH_RISK_TOOLS = new Set(['git_push', 'deploy', 'install_untrusted_script', 'db_drop']);

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export interface ToolAuthorizationRequest {
  readonly tool: string;
  readonly controlMode: ControlMode;
  readonly hasHumanApproval: boolean;
  readonly workspaceRoot?: string;
  readonly targetPath?: string;
}

/**
 * Validates that a relative path stays strictly inside `workspaceRoot` (SB-01 & SB-09):
 * - Rejects absolute paths, null bytes, NTFS ADS (`:`), Windows reserved names,
 *   case-insensitive `.git` / `.gitmodules` segments, traversal (`..`), and symlink escapes.
 */
export function resolveScopedPath(workspaceRoot: string, targetPath: string): string {
  if (!targetPath || targetPath.includes('\0')) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:path-denied',
      title: 'Invalid or empty target path',
      status: 403,
      category: 'security',
      code: 'PATH_TRAVERSAL_DENIED',
      retriable: false,
    });
  }

  // Reject NTFS Alternate Data Streams (`file.txt:stream`) or drive-prefixed paths
  if (targetPath.includes(':') || isAbsolute(targetPath)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:path-denied',
      title: 'Absolute paths, drive letters, and NTFS ADS are forbidden',
      status: 403,
      category: 'security',
      code: 'PATH_TRAVERSAL_DENIED',
      retriable: false,
    });
  }

  const normalized = normalize(targetPath);
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (segment === '..') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:path-denied',
        title: 'Directory traversal outside scoped checkout is forbidden',
        status: 403,
        category: 'security',
        code: 'PATH_TRAVERSAL_DENIED',
        retriable: false,
      });
    }
    if (segment.toLowerCase() === '.git' || segment.toLowerCase() === '.gitmodules') {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:git-tamper-denied',
        title: 'Direct access to .git or .gitmodules is forbidden',
        status: 403,
        category: 'security',
        code: 'GIT_METADATA_DENIED',
        retriable: false,
      });
    }
    if (WINDOWS_RESERVED_NAMES.test(segment)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:path-denied',
        title: 'Reserved OS device name in path is forbidden',
        status: 403,
        category: 'security',
        code: 'RESERVED_FILENAME_DENIED',
        retriable: false,
      });
    }
  }

  const canonicalRoot = realpathSync(workspaceRoot);
  const candidate = resolve(canonicalRoot, normalized);

  // Verify lexical containment first
  const rel = relative(canonicalRoot, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:path-denied',
      title: 'Resolved path escapes scoped checkout',
      status: 403,
      category: 'security',
      code: 'PATH_TRAVERSAL_DENIED',
      retriable: false,
    });
  }

  // Verify symlink/junction containment via realpath on target or nearest existing ancestor
  let probe = candidate;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const canonicalProbe = realpathSync(probe);
  const relCanonical = relative(canonicalRoot, canonicalProbe);
  if (
    relCanonical.startsWith('..') ||
    isAbsolute(relCanonical) ||
    (canonicalProbe !== canonicalRoot && !canonicalProbe.startsWith(`${canonicalRoot}${sep}`))
  ) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:symlink-escape',
      title: 'Symlink or junction target escapes scoped checkout',
      status: 403,
      category: 'security',
      code: 'SYMLINK_ESCAPE_DENIED',
      retriable: false,
    });
  }

  return candidate;
}

/**
 * Risk-based tool policy broker (SEC-06):
 * - Forbidden tools are ALWAYS denied regardless of control mode (even Autopilot).
 * - High-risk tools always require explicit human approval even in Autopilot.
 * - Manual mode requires explicit human approval for all mutating tools.
 */
export function authorizeToolInvocation(req: ToolAuthorizationRequest): {
  readonly allowed: true;
  readonly resolvedPath?: string;
} {
  if (FORBIDDEN_TOOLS.has(req.tool)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:tool-forbidden',
      title: `Tool '${req.tool}' is forbidden by security policy`,
      status: 403,
      category: 'security',
      code: 'TOOL_FORBIDDEN',
      retriable: false,
    });
  }

  if (HIGH_RISK_TOOLS.has(req.tool) && !req.hasHumanApproval) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:approval-required',
      title: `High-risk tool '${req.tool}' requires explicit human approval`,
      status: 403,
      category: 'security',
      code: 'HUMAN_APPROVAL_REQUIRED',
      retriable: false,
    });
  }

  if (req.controlMode === 'manual' && !req.hasHumanApproval) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:approval-required',
      title: 'Manual control mode requires explicit human approval',
      status: 403,
      category: 'security',
      code: 'HUMAN_APPROVAL_REQUIRED',
      retriable: false,
    });
  }

  if (req.workspaceRoot && req.targetPath !== undefined) {
    return {
      allowed: true,
      resolvedPath: resolveScopedPath(req.workspaceRoot, req.targetPath),
    };
  }

  return { allowed: true };
}

/**
 * Redacts secrets and enforces inline byte cap on tool output (SEC-08).
 */
export function sanitizeToolOutput(
  raw: string,
  maxInlineBytes = 32 * 1024,
  retain: 'start' | 'end' = 'start',
): { readonly text: string; readonly truncated: boolean } {
  const redacted = redactSecretString(raw);
  const buf = Buffer.from(redacted, 'utf8');
  if (buf.length <= maxInlineBytes) {
    return { text: redacted, truncated: false };
  }
  const text =
    retain === 'end'
      ? `[OUTPUT_TRUNCATED]\n${buf.subarray(buf.length - maxInlineBytes).toString('utf8')}`
      : `${buf.subarray(0, maxInlineBytes).toString('utf8')}\n[OUTPUT_TRUNCATED]`;
  return {
    text,
    truncated: true,
  };
}
