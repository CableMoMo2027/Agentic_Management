import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AgentToolCallSchema,
  type ControlMode,
  type ModelUsage,
} from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';
import { inspectAndValidateWorktreeDiff } from './git-worktree.js';
import type { ModelAdapter, ModelEvidenceKind } from './model-adapter.js';
import { authorizeToolInvocation, sanitizeToolOutput } from './policy-broker.js';

export interface AgentToolLoopOptions {
  readonly adapter: ModelAdapter;
  readonly worktreePath: string;
  readonly requirement: string;
  readonly controlMode: ControlMode;
  readonly hasHumanApproval?: boolean;
  readonly maxSteps?: number;
  readonly maxTotalTokens?: number;
  readonly signal?: AbortSignal;
  readonly gitOptions?: Parameters<typeof inspectAndValidateWorktreeDiff>[1];
}

export interface ToolAuditEntry {
  readonly step: number;
  readonly tool: string;
  readonly allowed: boolean;
  readonly detail: string;
}

export interface AgentRunResult {
  readonly stopReason: 'completed' | 'budget_exhausted' | 'cancelled';
  readonly evidenceKind: ModelEvidenceKind;
  readonly provider: string;
  readonly modelId: string;
  readonly summary: string;
  readonly modelCalls: number;
  readonly totalAttempts: number;
  readonly usage: ModelUsage;
  readonly testPassed: boolean;
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
  readonly toolAudit: readonly ToolAuditEntry[];
}

/**
 * Structured, Zod-validated agent model-to-tool execution loop (P02-02):
 * - Enforces pre-call budget (`maxSteps`, `maxTotalTokens`) and `AbortSignal` cancellation.
 * - Validates every tool call via `AgentToolCallSchema` + `authorizeToolInvocation` (fail closed).
 * - Executes only scoped file read/write and allowlisted `node --test` inside `worktreePath`.
 * - Produces immutable Git diff & `sourceDigest` via hardened Git.
 */
export async function runAgentToolLoop(options: AgentToolLoopOptions): Promise<AgentRunResult> {
  const maxSteps = options.maxSteps ?? 8;
  const maxTotalTokens = options.maxTotalTokens ?? 8000;
  const hasHumanApproval = options.hasHumanApproval ?? false;

  const messages: Array<{ role: 'user' | 'assistant' | 'tool'; content: string }> = [
    { role: 'user', content: `Task requirement: ${options.requirement}` },
  ];
  const toolAudit: ToolAuditEntry[] = [];

  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let modelCalls = 0;
  let totalAttempts = 0;
  let testPassed = false;
  let finalSummary = '';
  let stopReason: AgentRunResult['stopReason'] = 'budget_exhausted';

  for (let step = 1; step <= maxSteps; step += 1) {
    if (options.signal?.aborted) {
      stopReason = 'cancelled';
      finalSummary = 'Run cancelled before model call';
      break;
    }

    if (totalTokens >= maxTotalTokens) {
      stopReason = 'budget_exhausted';
      finalSummary = `Token budget exhausted (${totalTokens}/${maxTotalTokens})`;
      break;
    }

    const turn = await options.adapter.invokeTurn({
      systemPrompt:
        'Respond strictly with a JSON tool call: file_read, file_write, run_test, or finish.',
      messages,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    modelCalls += 1;
    totalAttempts += turn.attempts;
    promptTokens += turn.usage.promptTokens;
    completionTokens += turn.usage.completionTokens;
    totalTokens += turn.usage.totalTokens;

    // First check raw tool name against policy broker so explicitly forbidden tools surface TOOL_FORBIDDEN
    const rawObj = turn.rawToolCall as { tool?: unknown } | null;
    if (rawObj && typeof rawObj === 'object' && typeof rawObj.tool === 'string') {
      authorizeToolInvocation({
        tool: rawObj.tool,
        controlMode: options.controlMode,
        hasHumanApproval,
      });
    }

    const parsedCall = AgentToolCallSchema.safeParse(turn.rawToolCall);
    if (!parsedCall.success) {
      toolAudit.push({
        step,
        tool: String(rawObj?.tool ?? 'unknown'),
        allowed: false,
        detail: 'Rejected invalid structured tool call schema',
      });
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-tool-call',
        title: 'Model proposed an invalid or unsupported tool call',
        status: 400,
        category: 'security',
        code: 'INVALID_TOOL_CALL',
        retriable: false,
      });
    }

    const call = parsedCall.data;
    if (call.tool === 'finish') {
      toolAudit.push({ step, tool: 'finish', allowed: true, detail: call.summary });
      finalSummary = call.summary;
      stopReason = 'completed';
      break;
    }

    if (call.tool === 'file_read') {
      const auth = authorizeToolInvocation({
        tool: 'file_read',
        controlMode: options.controlMode,
        hasHumanApproval,
        workspaceRoot: options.worktreePath,
        targetPath: call.path,
      });
      const content = sanitizeToolOutput(readFileSync(auth.resolvedPath ?? '', 'utf8')).text;
      toolAudit.push({ step, tool: 'file_read', allowed: true, detail: call.path });
      messages.push({ role: 'tool', content: `file_read(${call.path}):\n${content}` });
      continue;
    }

    if (call.tool === 'file_write') {
      const auth = authorizeToolInvocation({
        tool: 'file_write',
        controlMode: options.controlMode,
        hasHumanApproval,
        workspaceRoot: options.worktreePath,
        targetPath: call.path,
      });
      const dest = auth.resolvedPath ?? '';
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, call.content, 'utf8');
      toolAudit.push({ step, tool: 'file_write', allowed: true, detail: call.path });
      messages.push({ role: 'tool', content: `file_write(${call.path}): OK` });
      continue;
    }

    if (call.tool === 'run_test') {
      const auth = authorizeToolInvocation({
        tool: 'run_test',
        controlMode: options.controlMode,
        hasHumanApproval,
        workspaceRoot: options.worktreePath,
        targetPath: call.testFile,
      });
      const testRes = spawnSync(process.execPath, ['--test', auth.resolvedPath ?? ''], {
        cwd: options.worktreePath,
        encoding: 'utf8',
        timeout: 15000,
        // Strictly allowlisted minimal env: never inherit host API keys or DB secrets into agent-written code
        env: {
          PATH: process.env.PATH ?? '',
          SYSTEMROOT: process.env.SYSTEMROOT ?? '',
          COMSPEC: process.env.COMSPEC ?? '',
          NODE_ENV: 'test',
        },
      });
      testPassed = testRes.status === 0;
      const sanitizedOut = sanitizeToolOutput(
        `${testRes.stdout ?? ''}\n${testRes.stderr ?? ''}`,
      ).text;
      toolAudit.push({
        step,
        tool: 'run_test',
        allowed: true,
        detail: `${call.testFile} (exit=${testRes.status ?? 1})`,
      });
      messages.push({
        role: 'tool',
        content: `run_test(${call.testFile}) exit=${testRes.status ?? 1}:\n${sanitizedOut}`,
      });
    }
  }

  const diff = inspectAndValidateWorktreeDiff(options.worktreePath, options.gitOptions);

  return {
    stopReason,
    evidenceKind: options.adapter.evidenceKind,
    provider: options.adapter.provider,
    modelId: options.adapter.modelId,
    summary: finalSummary || 'Reached step budget',
    modelCalls,
    totalAttempts,
    usage: { promptTokens, completionTokens, totalTokens },
    testPassed,
    changedFiles: diff.changedFiles,
    sourceDigest: diff.sourceDigest,
    toolAudit,
  };
}
