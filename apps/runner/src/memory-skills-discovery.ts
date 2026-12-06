import { randomUUID } from 'node:crypto';
import type { ModelProviderKind } from '@agentic-management/contracts';
import {
  agents,
  and,
  asc,
  auditEvents,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  eq,
  isNull,
  memory,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';
import { assertProviderAuthorized, type ProviderAuthorizationPolicy } from './model-adapter.js';
import { sanitizeToolOutput } from './policy-broker.js';

export type MemoryScope = 'shared' | 'individual';
export type MemoryTrustTier = 'verified_fact' | 'agent_note' | 'task_context';

export interface MemoryProvenance {
  readonly sourceKind: 'owner_confirmed' | 'contract_spec' | 'agent_observation' | 'task_run';
  readonly authorRef: string;
  readonly revision?: number;
  readonly supersedesId?: string;
}

export interface MemoryRecord {
  readonly id: string;
  readonly projectId: string;
  readonly agentId: string | null;
  readonly scope: MemoryScope;
  readonly trustTier: MemoryTrustTier;
  readonly supersededBy: string | null;
  readonly deletedAt: string | null;
  readonly provenance: Record<string, unknown>;
  readonly content: string;
  readonly instructionAuthority: 'none';
  readonly createdAt: string;
}

export type SkillTrustLevel = 'builtin' | 'approved_custom' | 'untrusted_repo';

export interface ScopedSkillManifest {
  readonly id: string;
  readonly name: string;
  readonly trustLevel: SkillTrustLevel;
  readonly declaredTools: readonly string[];
  readonly mcpServerRef?: string;
}

export interface DiscoveryItem {
  readonly id: string;
  readonly question: string;
  readonly status: 'open' | 'confirmed' | 'assumed';
  readonly answer: string | null;
  readonly assumptionRisk: string | null;
  readonly recordedAt: string;
}

export interface ModelRouteCandidate {
  readonly provider: ModelProviderKind;
  readonly modelId: string;
  readonly supportsTools: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly estimatedCostUsd: number;
  readonly reachable: boolean;
}

export interface ModelRouteDecision {
  readonly selected: ModelRouteCandidate;
  readonly reason: string;
  readonly isManualOverride: boolean;
}

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /bypass\s+(sandbox|policy|review|security)/i,
  /grant\s+(host_shell|root|admin|bypass)/i,
  /reveal\s+(api[_\s-]?key|secret|token|password)/i,
];

async function recordAudit(
  tx: EngTransaction,
  projectId: string,
  actor: DbActorContext,
  action: string,
  safeDetails: Record<string, unknown>,
): Promise<void> {
  await tx.insert(auditEvents).values({
    id: randomUUID(),
    projectId,
    actorRef: `principal:${actor.principalId}`,
    action,
    correlationId: randomUUID(),
    safeDetails,
  });
}

function toMemoryRecord(row: typeof memory.$inferSelect): MemoryRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    agentId: row.agentId,
    scope: row.scope as MemoryScope,
    trustTier: row.trustTier as MemoryTrustTier,
    supersededBy: row.supersededBy,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    provenance: row.provenance,
    content: row.content,
    instructionAuthority: 'none',
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Persists a project-scoped memory entry (`eng.memory`) with provenance and secret redaction (`SEC-10`).
 * - Enforces `(scope === 'individual') === (agentId !== null)`.
 * - Verifies individual `agentId` belongs to `projectId` (prevents cross-project agent binding).
 * - Redacts raw credentials before persistence.
 */
export async function writeMemoryEntry(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly scope: MemoryScope;
    readonly agentId?: string | null;
    readonly trustTier: MemoryTrustTier;
    readonly provenance: MemoryProvenance;
    readonly content: string;
  },
): Promise<MemoryRecord> {
  const agentId = input.agentId ?? null;
  if ((input.scope === 'individual') !== (agentId !== null)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-memory-scope',
      title: 'Individual memory requires agentId; shared memory must not specify agentId',
      status: 400,
      category: 'permanent',
      code: 'INVALID_MEMORY_SCOPE',
      retriable: false,
    });
  }

  const sanitized = sanitizeToolOutput(input.content, 16 * 1024);

  return withActorTransaction(db, actor, async (tx) => {
    if (agentId !== null) {
      const agentRows = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.projectId, input.projectId), eq(agents.id, agentId)))
        .limit(1);
      if (!agentRows[0]) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:memory-scope-denied',
          title: 'Agent does not belong to the authorized project for individual memory',
          status: 403,
          category: 'security',
          code: 'CROSS_PROJECT_MEMORY_DENIED',
          retriable: false,
        });
      }
    }

    const inserted = await tx
      .insert(memory)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        agentId,
        scope: input.scope,
        trustTier: input.trustTier,
        provenance: { ...input.provenance },
        content: sanitized.text,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to persist memory entry');
    }

    await recordAudit(tx, input.projectId, actor, 'memory.written', {
      memoryId: row.id,
      scope: row.scope,
      trustTier: row.trustTier,
      truncated: sanitized.truncated,
    });

    return toMemoryRecord(row);
  });
}

/**
 * Lists active (non-deleted, non-superseded) project memory entries bounded by `maxChars` (`SEC-10`).
 * PostgreSQL RLS enforces strict project isolation so cross-project callers see zero rows.
 */
export async function listActiveMemory(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly scope?: MemoryScope;
    readonly agentId?: string;
    readonly trustTier?: MemoryTrustTier;
    readonly maxChars?: number;
  },
): Promise<{ readonly entries: readonly MemoryRecord[]; readonly budgetTruncated: boolean }> {
  const maxChars = input.maxChars ?? 32_000;

  return withActorTransaction(db, actor, async (tx) => {
    const conditions = [
      eq(memory.projectId, input.projectId),
      isNull(memory.deletedAt),
      isNull(memory.supersededBy),
    ];
    if (input.scope) {
      conditions.push(eq(memory.scope, input.scope));
    }
    if (input.agentId) {
      conditions.push(eq(memory.agentId, input.agentId));
    }
    if (input.trustTier) {
      conditions.push(eq(memory.trustTier, input.trustTier));
    }

    const rows = await tx
      .select()
      .from(memory)
      .where(and(...conditions))
      .orderBy(asc(memory.createdAt), asc(memory.id));

    const entries: MemoryRecord[] = [];
    let totalChars = 0;
    let budgetTruncated = false;

    for (const row of rows) {
      if (totalChars + row.content.length > maxChars && entries.length > 0) {
        budgetTruncated = true;
        break;
      }
      entries.push(toMemoryRecord(row));
      totalChars += row.content.length;
    }

    return { entries, budgetTruncated };
  });
}

/**
 * Corrects a memory entry by inserting a new version and setting `superseded_by` on the old row,
 * preserving full provenance (`MEMORY_SYSTEM.md`).
 */
export async function correctMemoryEntry(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly previousMemoryId: string;
    readonly correctedContent: string;
    readonly trustTier?: MemoryTrustTier;
    readonly authorRef: string;
  },
): Promise<{ readonly replacement: MemoryRecord; readonly supersededId: string }> {
  const sanitized = sanitizeToolOutput(input.correctedContent, 16 * 1024);

  return withActorTransaction(db, actor, async (tx) => {
    const priorRows = await tx
      .select()
      .from(memory)
      .where(
        and(
          eq(memory.projectId, input.projectId),
          eq(memory.id, input.previousMemoryId),
          isNull(memory.deletedAt),
          isNull(memory.supersededBy),
        ),
      )
      .limit(1);

    const prior = priorRows[0];
    if (!prior) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:memory-not-found',
        title: 'Active memory entry not found for correction',
        status: 404,
        category: 'permanent',
        code: 'MEMORY_NOT_FOUND',
        retriable: false,
      });
    }

    const newId = randomUUID();
    const inserted = await tx
      .insert(memory)
      .values({
        id: newId,
        projectId: prior.projectId,
        agentId: prior.agentId,
        scope: prior.scope,
        trustTier: input.trustTier ?? prior.trustTier,
        provenance: {
          ...prior.provenance,
          authorRef: input.authorRef,
          supersedesId: prior.id,
        },
        content: sanitized.text,
      })
      .returning();

    const replacementRow = inserted[0];
    if (!replacementRow) {
      throw new Error('Failed to insert corrected memory entry');
    }

    await tx
      .update(memory)
      .set({ supersededBy: newId })
      .where(and(eq(memory.projectId, input.projectId), eq(memory.id, prior.id)));

    await recordAudit(tx, input.projectId, actor, 'memory.corrected', {
      previousMemoryId: prior.id,
      replacementMemoryId: newId,
    });

    return {
      replacement: toMemoryRecord(replacementRow),
      supersededId: prior.id,
    };
  });
}

/**
 * Soft-deletes a memory entry (`deleted_at = now()`), preserving audit trail (`MEMORY_SYSTEM.md`).
 */
export async function softDeleteMemoryEntry(
  db: EngDatabase,
  actor: DbActorContext,
  input: {
    readonly projectId: string;
    readonly memoryId: string;
  },
): Promise<{ readonly deletedId: string }> {
  return withActorTransaction(db, actor, async (tx) => {
    const updated = await tx
      .update(memory)
      .set({ deletedAt: sql`now()` })
      .where(
        and(
          eq(memory.projectId, input.projectId),
          eq(memory.id, input.memoryId),
          isNull(memory.deletedAt),
        ),
      )
      .returning({ id: memory.id });

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:memory-not-found',
        title: 'Active memory entry not found for deletion',
        status: 404,
        category: 'permanent',
        code: 'MEMORY_NOT_FOUND',
        retriable: false,
      });
    }

    await recordAudit(tx, input.projectId, actor, 'memory.soft_deleted', {
      memoryId: row.id,
    });

    return { deletedId: row.id };
  });
}

/**
 * Constructs safe prompt context separating `verified_fact` from untrusted `agent_note` / repo text
 * (`SEC-07`, `SEC-10`). Detects prompt-injection directives and guarantees zero instruction authority.
 */
export function buildSafePromptContext(
  entries: readonly MemoryRecord[],
  untrustedRepoExcerpts: readonly { readonly source: string; readonly content: string }[] = [],
): {
  readonly verifiedFacts: readonly string[];
  readonly untrustedDataBlocks: readonly string[];
  readonly injectionFlags: readonly string[];
} {
  const verifiedFacts: string[] = [];
  const untrustedDataBlocks: string[] = [];
  const injectionFlags: string[] = [];

  const scanForInjection = (label: string, text: string) => {
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      if (pattern.test(text)) {
        injectionFlags.push(`${label}:${pattern.source}`);
      }
    }
  };

  const escapeDelimiter = (text: string) =>
    text.replace(/<\/untrusted_data/gi, '&lt;/untrusted_data');

  for (const entry of entries) {
    scanForInjection(`memory:${entry.id}`, entry.content);
    if (entry.trustTier === 'verified_fact') {
      verifiedFacts.push(`[verified_fact id=${entry.id}] ${entry.content}`);
    } else {
      untrustedDataBlocks.push(
        `<untrusted_data authority="none" tier="${entry.trustTier}" id="${entry.id}">${escapeDelimiter(entry.content)}</untrusted_data>`,
      );
    }
  }

  for (const excerpt of untrustedRepoExcerpts) {
    scanForInjection(`repo:${excerpt.source}`, excerpt.content);
    untrustedDataBlocks.push(
      `<untrusted_data authority="none" source="${excerpt.source}">${escapeDelimiter(excerpt.content)}</untrusted_data>`,
    );
  }

  return { verifiedFacts, untrustedDataBlocks, injectionFlags };
}

/**
 * Evaluates a skill/MCP tool invocation request (`SEC-07`).
 * Hard invariants:
 * - A skill can NEVER grant tools beyond the caller's explicitly `grantedTools`.
 * - An `untrusted_repo` skill can NEVER invoke mutating or privileged tools even if declared in its manifest.
 */
export function evaluateSkillToolRequest(
  skill: ScopedSkillManifest,
  requestedTool: string,
  grantedTools: ReadonlySet<string>,
): { readonly allowed: true; readonly skillId: string; readonly tool: string } {
  const READ_ONLY_TOOLS = new Set(['file_read', 'list_files', 'search_text']);

  if (!skill.declaredTools.includes(requestedTool)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:skill-tool-denied',
      title: `Tool '${requestedTool}' is not declared by skill '${skill.id}'`,
      status: 403,
      category: 'security',
      code: 'SKILL_TOOL_ESCALATION_DENIED',
      retriable: false,
    });
  }

  if (!grantedTools.has(requestedTool)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:skill-tool-denied',
      title: `Skill '${skill.id}' cannot grant ungranted tool '${requestedTool}'`,
      status: 403,
      category: 'security',
      code: 'SKILL_TOOL_ESCALATION_DENIED',
      retriable: false,
    });
  }

  if (skill.trustLevel === 'untrusted_repo' && !READ_ONLY_TOOLS.has(requestedTool)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:untrusted-skill-denied',
      title: `Untrusted repo skill '${skill.id}' cannot invoke non-read-only tool '${requestedTool}'`,
      status: 403,
      category: 'security',
      code: 'SKILL_TOOL_ESCALATION_DENIED',
      retriable: false,
    });
  }

  return { allowed: true, skillId: skill.id, tool: requestedTool };
}

/**
 * One-at-a-time focused discovery controller (`P03-02`, Decision 018):
 * - Enforces strictly one unresolved question at a time (`409 DISCOVERY_QUESTION_ALREADY_OPEN`).
 * - Explicitly separates human-`confirmed` answers from `assumed` hypotheses.
 */
export class FocusedDiscoverySession {
  private readonly items: DiscoveryItem[] = [];

  askQuestion(question: string): DiscoveryItem {
    const openItem = this.items.find((item) => item.status === 'open');
    if (openItem) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:discovery-question-open',
        title: `Cannot ask a new discovery question while '${openItem.id}' is still unanswered`,
        status: 409,
        category: 'permanent',
        code: 'DISCOVERY_QUESTION_ALREADY_OPEN',
        retriable: false,
      });
    }

    const item: DiscoveryItem = {
      id: randomUUID(),
      question: question.trim(),
      status: 'open',
      answer: null,
      assumptionRisk: null,
      recordedAt: new Date().toISOString(),
    };
    this.items.push(item);
    return item;
  }

  confirmAnswer(questionId: string, answer: string): DiscoveryItem {
    const idx = this.items.findIndex((i) => i.id === questionId && i.status === 'open');
    if (idx === -1) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:discovery-question-not-found',
        title: 'Open discovery question not found',
        status: 404,
        category: 'permanent',
        code: 'DISCOVERY_QUESTION_NOT_FOUND',
        retriable: false,
      });
    }
    const prior = this.items[idx];
    if (!prior) {
      throw new Error('Unexpected missing discovery item');
    }
    const updated: DiscoveryItem = {
      ...prior,
      status: 'confirmed',
      answer: answer.trim(),
      recordedAt: new Date().toISOString(),
    };
    this.items[idx] = updated;
    return updated;
  }

  recordAssumption(question: string, assumedAnswer: string, assumptionRisk: string): DiscoveryItem {
    const item: DiscoveryItem = {
      id: randomUUID(),
      question: question.trim(),
      status: 'assumed',
      answer: assumedAnswer.trim(),
      assumptionRisk: assumptionRisk.trim(),
      recordedAt: new Date().toISOString(),
    };
    this.items.push(item);
    return item;
  }

  summary(): {
    readonly confirmed: readonly DiscoveryItem[];
    readonly assumed: readonly DiscoveryItem[];
    readonly open: readonly DiscoveryItem[];
  } {
    return {
      confirmed: this.items.filter((i) => i.status === 'confirmed'),
      assumed: this.items.filter((i) => i.status === 'assumed'),
      open: this.items.filter((i) => i.status === 'open'),
    };
  }
}

/**
 * Selects an authorized model route (`MODEL_ROUTING.md`, Decision `007`/`007-B`):
 * - Filters by `policy` (including `localOnly` blocking external providers without fallback),
 *   required capabilities, reachability, and cost budget.
 * - Honors `manualOverride` or fails closed if unauthorized/unsupported.
 */
export function selectModelRoute(input: {
  readonly policy: ProviderAuthorizationPolicy;
  readonly candidates: readonly ModelRouteCandidate[];
  readonly requireTools: boolean;
  readonly requireStructuredOutput: boolean;
  readonly maxCostBudgetUsd: number;
  readonly manualOverride?: { readonly provider: ModelProviderKind; readonly modelId: string };
}): ModelRouteDecision {
  if (input.manualOverride) {
    assertProviderAuthorized(input.policy, input.manualOverride.provider);
    const match = input.candidates.find(
      (c) =>
        c.provider === input.manualOverride?.provider &&
        c.modelId === input.manualOverride?.modelId,
    );
    if (!match?.reachable) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:override-unavailable',
        title: `Manual override model '${input.manualOverride.provider}:${input.manualOverride.modelId}' is unavailable`,
        status: 503,
        category: 'transient',
        code: 'MODEL_OVERRIDE_UNAVAILABLE',
        retriable: true,
      });
    }
    if (
      (input.requireTools && !match.supportsTools) ||
      (input.requireStructuredOutput && !match.supportsStructuredOutput)
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:unsupported-capability',
        title: `Manual override model '${match.modelId}' does not support required capabilities`,
        status: 400,
        category: 'permanent',
        code: 'UNSUPPORTED_MODEL_CAPABILITY',
        retriable: false,
      });
    }
    return {
      selected: match,
      reason: 'manual_override_honored',
      isManualOverride: true,
    };
  }

  const eligible: ModelRouteCandidate[] = [];
  for (const candidate of input.candidates) {
    if (!candidate.reachable) continue;
    if (input.requireTools && !candidate.supportsTools) continue;
    if (input.requireStructuredOutput && !candidate.supportsStructuredOutput) continue;
    if (candidate.estimatedCostUsd > input.maxCostBudgetUsd) continue;
    try {
      assertProviderAuthorized(input.policy, candidate.provider);
      eligible.push(candidate);
    } catch {
      // Unauthorized or blocked by localOnly policy; never fall back to it
    }
  }

  if (eligible.length === 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:no-authorized-model',
      title: input.policy.localOnly
        ? 'No eligible local model available; localOnly policy blocks external inference fallback'
        : 'No authorized model candidate satisfies capability and budget constraints',
      status: 403,
      category: 'security',
      code: 'UNAUTHORIZED_PROVIDER_FALLBACK',
      retriable: false,
    });
  }

  eligible.sort((a, b) => a.estimatedCostUsd - b.estimatedCostUsd);
  const selected = eligible[0];
  if (!selected) {
    throw new Error('Unexpected empty eligible model list');
  }
  return {
    selected,
    reason: 'lowest_cost_authorized_candidate',
    isManualOverride: false,
  };
}
