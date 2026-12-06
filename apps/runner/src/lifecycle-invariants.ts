import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TaskState } from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';

export interface LifecycleTransitionSpec {
  readonly from: TaskState;
  readonly to: TaskState;
  readonly event: string;
  readonly guard: string;
}

export interface LifecycleContractSpec {
  readonly version: number;
  readonly taskStates: readonly TaskState[];
  readonly terminalTaskStates: readonly TaskState[];
  readonly resumeTargetPolicy: Readonly<Record<string, readonly TaskState[]>>;
  readonly taskTransitions: readonly LifecycleTransitionSpec[];
}

let cachedLifecycleSpec: LifecycleContractSpec | null = null;

/**
 * Loads the authoritative task lifecycle matrix directly from `contracts/schemas/lifecycle.json`.
 */
export function loadLifecycleContract(
  repoRoot = resolve(import.meta.dirname, '../../..'),
): LifecycleContractSpec {
  if (cachedLifecycleSpec) {
    return cachedLifecycleSpec;
  }
  const raw = readFileSync(resolve(repoRoot, 'contracts/schemas/lifecycle.json'), 'utf8');
  cachedLifecycleSpec = JSON.parse(raw) as LifecycleContractSpec;
  return cachedLifecycleSpec;
}

/**
 * Checks whether `(from, to, event)` is an explicitly permitted transition in `lifecycle.json`.
 */
export function isTaskTransitionAllowed(
  from: TaskState,
  to: TaskState,
  event: string,
  spec: LifecycleContractSpec = loadLifecycleContract(),
): boolean {
  if (spec.terminalTaskStates.includes(from)) {
    return false;
  }
  return spec.taskTransitions.some((t) => t.from === from && t.to === to && t.event === event);
}

/**
 * Asserts `(from, to, event)` is permitted by `lifecycle.json`, throwing `409 FORBIDDEN_STATE_TRANSITION`
 * for any unknown, shortcut, or terminal-exit transition.
 */
export function assertValidTaskTransition(
  from: TaskState,
  to: TaskState,
  event: string,
  spec: LifecycleContractSpec = loadLifecycleContract(),
): LifecycleTransitionSpec {
  if (spec.terminalTaskStates.includes(from)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:forbidden-transition',
      title: `Terminal state '${from}' has zero outgoing transitions (attempted '${event}' -> '${to}')`,
      status: 409,
      category: 'security',
      code: 'FORBIDDEN_STATE_TRANSITION',
      retriable: false,
    });
  }

  const match = spec.taskTransitions.find(
    (t) => t.from === from && t.to === to && t.event === event,
  );
  if (!match) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:forbidden-transition',
      title: `Transition '${from}' --(${event})--> '${to}' is forbidden by lifecycle contract`,
      status: 409,
      category: 'security',
      code: 'FORBIDDEN_STATE_TRANSITION',
      retriable: false,
    });
  }
  return match;
}

/**
 * Validates resume destination against `resumeTargetPolicy` and `cancel_intent = false` (`SEC-05`, `REC-07`).
 */
export function assertValidResumeTarget(
  pausedFromState: TaskState,
  resumeTargetState: TaskState,
  cancelIntent: boolean,
  spec: LifecycleContractSpec = loadLifecycleContract(),
): void {
  if (cancelIntent) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:cancel-active',
      title: 'Cancelled task (cancel_intent=true) can never resume into active execution',
      status: 409,
      category: 'security',
      code: 'CANCEL_INTENT_BLOCKS_RESUME',
      retriable: false,
    });
  }

  const allowedTargets = spec.resumeTargetPolicy[pausedFromState];
  if (!allowedTargets?.includes(resumeTargetState)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-resume-target',
      title: `State '${pausedFromState}' cannot resume to '${resumeTargetState}'`,
      status: 409,
      category: 'security',
      code: 'INVALID_RESUME_TARGET',
      retriable: false,
    });
  }
}

/**
 * Pure DAG acyclicity verifier: throws `422 DAG_CYCLE_DETECTED` if adding `(taskId -> dependsOn)`
 * introduces a self-loop or multi-hop cycle in `existingEdges`.
 */
export function assertNoCycleInDag(
  existingEdges: readonly { readonly taskId: string; readonly dependsOn: string }[],
  candidate: { readonly taskId: string; readonly dependsOn: string },
): void {
  if (candidate.taskId === candidate.dependsOn) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:dag-cycle',
      title: 'Self-dependency cycle detected',
      status: 422,
      category: 'permanent',
      code: 'DAG_CYCLE_DETECTED',
      retriable: false,
    });
  }

  const adj = new Map<string, string[]>();
  for (const edge of existingEdges) {
    const list = adj.get(edge.taskId) ?? [];
    list.push(edge.dependsOn);
    adj.set(edge.taskId, list);
  }

  const visited = new Set<string>();
  const stack = [candidate.dependsOn];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) continue;
    if (current === candidate.taskId) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:dag-cycle',
        title: `Cycle detected when adding ${candidate.taskId} -> ${candidate.dependsOn}`,
        status: 422,
        category: 'permanent',
        code: 'DAG_CYCLE_DETECTED',
        retriable: false,
      });
    }
    visited.add(current);
    for (const next of adj.get(current) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
}
