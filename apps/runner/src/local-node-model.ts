import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import {
  AgentToolCallSchema,
  type LocalModelOperatorConfig,
  type LocalModelRepositoryScope,
} from '@agentic-management/contracts';
import { runInDockerSandbox } from './docker-sandbox.js';
import { RunnerProblemError } from './errors.js';
import { verifyContainerAbsent } from './fault-resilience.js';
import { authorizeToolInvocation, sanitizeToolOutput } from './policy-broker.js';
import { createNativeProviderClient, NativeProviderToolOutputError } from './provider-matrix.js';

const maxSourceBytes = 8192;
const provider = 'local-openai-compatible';

function modelProblem(code: string, title: string) {
  return new RunnerProblemError({
    type: `urn:agentic:problem:${code.toLowerCase().replaceAll('_', '-')}`,
    title,
    status: 422,
    category: 'quality',
    code,
    retriable: false,
  });
}

function resolveScopedFiles(worktree: string, { sourceFile, testFile }: LocalModelRepositoryScope) {
  const [source, test] = [sourceFile, testFile].map((targetPath) => {
    const { resolvedPath } = authorizeToolInvocation({
      tool: 'file_read',
      controlMode: 'copilot',
      hasHumanApproval: false,
      workspaceRoot: worktree,
      targetPath,
    });
    if (
      !resolvedPath ||
      !lstatSync(resolvedPath).isFile() ||
      realpathSync(resolvedPath) !== resolvedPath
    ) {
      throw modelProblem(
        'MODEL_FILE_SCOPE_DENIED',
        'Model scope requires regular files in the checkout',
      );
    }
    return resolvedPath;
  });
  if (!source || !test || source.toLowerCase() === test.toLowerCase()) {
    throw modelProblem('MODEL_FILE_SCOPE_DENIED', 'The source and test must be separate files');
  }
  return source;
}

export function readLocalModelSource(worktree: string, scope: LocalModelRepositoryScope): string {
  const source = resolveScopedFiles(worktree, scope);
  if (lstatSync(source).size > maxSourceBytes) {
    throw modelProblem(
      'MODEL_SOURCE_TOO_LARGE',
      'The authorized source file exceeds the local model input limit',
    );
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(source));
  const safe = sanitizeToolOutput(text, maxSourceBytes);
  if (safe.truncated || safe.text !== text) {
    throw modelProblem(
      'MODEL_SOURCE_REDACTED',
      'The authorized source contains data that cannot be sent to the model',
    );
  }
  return text;
}

export async function proposeLocalModelEdit(
  config: LocalModelOperatorConfig,
  scope: LocalModelRepositoryScope,
  requirement: string,
  source: string,
  signal: AbortSignal,
) {
  const client = createNativeProviderClient({
    config: {
      provider,
      baseUrl: config.baseUrl,
      defaultModelId: config.modelId,
      maxRetries: 0,
      requestTimeoutMs: 25_000,
      maxOutputTokens: 768,
      directLoopback: true,
    },
    policy: { authorizedProviders: [provider], localOnly: true },
  });
  const response = await client
    .invokeNormalizedTurn({
      systemPrompt: [
        'Edit the given JavaScript file to satisfy the task. Return a JSON object with keys tool, path, and content.',
        `The tool is file_write. The path is ${scope.sourceFile}.`,
        'The content is the full corrected executable JavaScript, not a description.',
      ].join(' '),
      messages: [
        { role: 'user', content: `Task: ${requirement}\nFile ${scope.sourceFile}:\n${source}` },
      ],
      signal,
    })
    .catch((error: unknown) => {
      if (error instanceof NativeProviderToolOutputError) return error;
      throw error;
    });
  if (response instanceof NativeProviderToolOutputError) {
    return {
      content: null,
      evidence: {
        modelId: config.modelId,
        totalTokens: response.totalTokens,
        estimatedCostUsd: response.estimatedCostUsd,
        failureCode: response.problem.code,
      },
    };
  }
  const evidence = {
    modelId: response.modelId,
    totalTokens: response.usageStatus === 'measured' ? response.usage.totalTokens : null,
    estimatedCostUsd: response.estimatedCostUsd,
    failureCode: null as string | null,
  };
  if (response.reportedModelId !== undefined && response.reportedModelId !== config.modelId) {
    return { content: null, evidence: { ...evidence, failureCode: 'MODEL_ID_MISMATCH' } };
  }
  const action = AgentToolCallSchema.safeParse(response.rawToolCall);
  if (
    !action.success ||
    action.data.tool !== 'file_write' ||
    action.data.path !== scope.sourceFile
  ) {
    return { content: null, evidence: { ...evidence, failureCode: 'MODEL_EDIT_SCOPE_DENIED' } };
  }
  if (Buffer.byteLength(action.data.content) > maxSourceBytes || action.data.content === source) {
    return { content: null, evidence: { ...evidence, failureCode: 'MODEL_EDIT_REJECTED' } };
  }
  return {
    content: action.data.content,
    evidence,
  };
}

export function writeLocalModelEdit(
  worktree: string,
  scope: LocalModelRepositoryScope,
  content: string,
) {
  const source = resolveScopedFiles(worktree, scope);
  authorizeToolInvocation({
    tool: 'file_write',
    controlMode: 'copilot',
    hasHumanApproval: false,
    workspaceRoot: worktree,
    targetPath: scope.sourceFile,
  });
  writeFileSync(source, content, 'utf8');
}

export async function verifyLocalModelEdit(
  config: LocalModelOperatorConfig,
  scope: LocalModelRepositoryScope,
  worktree: string,
  signal: AbortSignal,
) {
  resolveScopedFiles(worktree, scope);
  const result = await runInDockerSandbox({
    profile: 'inspect',
    image: config.nodeImage,
    requireLocalImage: true,
    workspacePath: worktree,
    command: ['node', '--test', `/workspace/${scope.testFile}`],
    signal,
    timeoutMs: 10_000,
    maxOutputBytes: 16 * 1024,
  });
  return {
    stopped: verifyContainerAbsent(result.containerName, result.dockerHost),
    passed: result.exitCode === 0 && !result.cancelled && !result.timedOut,
    failureCode: result.timedOut ? 'MODEL_TEST_TIMEOUT' : 'MODEL_TEST_FAILED',
  };
}
