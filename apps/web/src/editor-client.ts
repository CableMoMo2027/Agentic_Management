import {
  CommandReceiptSchema,
  type LocalApprovalDecision,
  LocalApprovalInboxSchema,
  LocalApprovalRecordSchema,
  type LocalExecutionRequest,
  LocalExecutionStatusSchema,
  LocalOfficeActivitySchema,
  LocalRepositorySelectionSchema,
  LocalRunDiffSchema,
  type Problem,
  ProblemSchema,
} from '@agentic-management/contracts';

export interface LocalTreeEntry {
  readonly relativePath: string;
  readonly kind: 'file' | 'directory';
  readonly sizeBytes?: number;
}

export interface LocalFileDocument {
  readonly relativePath: string;
  readonly content: string;
  readonly digest: string;
  readonly language: string;
}

export interface LocalFileSaveResult {
  readonly relativePath: string;
  readonly digest: string;
  readonly changedFiles: readonly string[];
  readonly sourceDigest: string;
}

export interface LocalWorktreeDiff {
  readonly changedFiles: readonly string[];
  readonly unifiedDiff: string;
  readonly sourceDigest: string;
}

export interface LocalPtySession {
  readonly sessionId: string;
  readonly taskId: string;
  readonly interactiveGrant: 'read_only' | 'write';
  readonly state: 'open' | 'closed' | 'offline';
  readonly exitCode: number | null;
}

export interface LocalPtyOutput {
  readonly sessionId: string;
  readonly state: 'open' | 'closed' | 'offline';
  readonly exitCode: number | null;
  readonly output: string;
  readonly truncated: boolean;
  readonly unackedBytes?: number;
  readonly paused?: boolean;
}

export interface LocalPtyAckResult {
  readonly sessionId: string;
  readonly state: 'open' | 'closed' | 'offline';
  readonly bytesConsumed: number;
  readonly unackedBytes: number;
  readonly totalBytesAcked: number;
  readonly paused: boolean;
  readonly resumed: boolean;
  readonly highWaterBytes: number;
  readonly lowWaterBytes: number;
  readonly spilledBytes: number;
}

export interface LocalTaskQualityReport {
  readonly taskId: string;
  readonly evidence: readonly {
    readonly id: string;
    readonly revision: number;
    readonly kind: string;
    readonly digest: string;
    readonly passed: boolean;
    readonly createdAt: string;
  }[];
  readonly reviews: readonly {
    readonly id: string;
    readonly reviewerId: string;
    readonly revision: number;
    readonly sourceDigest: string;
    readonly evidenceDigest: string;
    readonly outcome: string;
    readonly findings: Record<string, unknown>;
    readonly createdAt: string;
  }[];
  readonly approvals: readonly {
    readonly id: string;
    readonly approverId: string | null;
    readonly actionDigest: string;
    readonly revision: number;
    readonly state: string;
    readonly expiresAt: string;
    readonly createdAt: string;
  }[];
}

export interface LocalApprovalDecisionResult {
  readonly id: string;
  readonly state: 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
  readonly approverId: string | null;
  readonly actionDigest: string;
  readonly revision: number;
}

export interface LocalEditorClientOptions {
  readonly runnerBaseUrl: string;
  readonly getAccessToken: () => string | null;
  readonly getDeviceGrant: () => string | null;
  readonly fetchImpl?: typeof fetch;
  readonly onSessionRejected?: () => void;
  readonly isCurrentSession?: () => boolean;
}

const SESSION_REJECTION_CODES = new Set([
  'AUTH_INVALID_TOKEN',
  'DEVICE_GRANT_MISSING',
  'DEVICE_GRANT_MALFORMED',
  'DEVICE_GRANT_INVALID',
  'DEVICE_GRANT_SCOPE_MISMATCH',
  'DEVICE_UNPAIRED',
  'DEVICE_REVOKED',
  'DEVICE_GRANT_EXPIRED',
  'DEVICE_SIGNATURE_INVALID',
]);

export class LocalEditorProblemError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(`${problem.code}: ${problem.title}`);
    this.name = 'LocalEditorProblemError';
    this.problem = problem;
  }
}

/**
 * Browser-safe client for the local runner's scoped file tree, editor, and diff API (`P04-01`).
 * Never transmits cookies or raw host paths; authenticates with Bearer + X-Device-Grant.
 */
export function createLocalEditorClient(options: LocalEditorClientOptions) {
  const fetchFn = options.fetchImpl ?? fetch;

  async function requestJson<T>(
    path: string,
    init: RequestInit,
    lifecycle: 'scoped' | 'attach' | 'cancel' = 'scoped',
  ): Promise<T> {
    if (lifecycle !== 'cancel' && options.isCurrentSession && !options.isCurrentSession()) {
      throw new Error('Local Runner session changed.');
    }
    const headers = new Headers(init.headers);
    headers.set('accept', 'application/json');
    const token = options.getAccessToken();
    const grant = options.getDeviceGrant();
    if (token) {
      headers.set('authorization', `Bearer ${token}`);
    }
    if (grant) {
      headers.set('x-device-grant', grant);
    }

    const res = await fetchFn(`${options.runnerBaseUrl.replace(/\/$/, '')}${path}`, {
      ...init,
      headers,
      credentials: 'omit',
    });

    const payload: unknown = await res.json();
    if (lifecycle === 'scoped' && options.isCurrentSession && !options.isCurrentSession()) {
      throw new Error('Local Runner session changed.');
    }
    if (!res.ok) {
      const problem = ProblemSchema.parse(payload);
      if (SESSION_REJECTION_CODES.has(problem.code)) options.onSessionRejected?.();
      throw new LocalEditorProblemError(problem);
    }
    return payload as T;
  }

  return {
    async repositorySelection(projectId: string, signal: AbortSignal, repositoryId?: string) {
      return LocalRepositorySelectionSchema.parse(
        await requestJson(`/v1/projects/${projectId}/repository`, {
          method: repositoryId ? 'PUT' : 'GET',
          signal,
          cache: 'no-store',
          ...(repositoryId
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ repositoryId }),
              }
            : {}),
        }),
      );
    },

    async getOfficeActivity(projectId: string, signal: AbortSignal, after?: string) {
      const cursor = after ? `?after=${encodeURIComponent(after)}` : '';
      return LocalOfficeActivitySchema.parse(
        await requestJson(`/v1/projects/${projectId}/office-activity${cursor}`, {
          method: 'GET',
          signal,
          cache: 'no-store',
        }),
      );
    },

    async getExecutionDiff(projectId: string, taskId: string, signal: AbortSignal) {
      return LocalRunDiffSchema.parse(
        await requestJson(`/v1/projects/${projectId}/tasks/${taskId}/execution/diff`, {
          method: 'GET',
          signal,
          cache: 'no-store',
        }),
      );
    },

    async getExecution(projectId: string, taskId: string, signal: AbortSignal) {
      return LocalExecutionStatusSchema.parse(
        await requestJson(`/v1/projects/${projectId}/tasks/${taskId}/execution`, {
          method: 'GET',
          signal,
          cache: 'no-store',
        }),
      );
    },

    async submitExecution(
      projectId: string,
      taskId: string,
      request: LocalExecutionRequest,
      key: string,
      signal: AbortSignal,
    ) {
      return CommandReceiptSchema.parse(
        await requestJson(`/v1/projects/${projectId}/tasks/${taskId}/execution`, {
          method: 'POST',
          signal,
          cache: 'no-store',
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify(request),
        }),
      );
    },

    async listTree(taskId: string, signal?: AbortSignal): Promise<readonly LocalTreeEntry[]> {
      const data = await requestJson<{ items: LocalTreeEntry[] }>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/tree`,
        { method: 'GET', ...(signal ? { signal } : {}) },
      );
      return data.items;
    },

    async readFile(
      taskId: string,
      relativePath: string,
      signal?: AbortSignal,
    ): Promise<LocalFileDocument> {
      return requestJson<LocalFileDocument>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/file?path=${encodeURIComponent(relativePath)}`,
        { method: 'GET', ...(signal ? { signal } : {}) },
      );
    },

    async saveFile(
      taskId: string,
      input: {
        readonly relativePath: string;
        readonly content: string;
        readonly expectedDigest: string | null;
      },
    ): Promise<LocalFileSaveResult> {
      return requestJson<LocalFileSaveResult>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/file`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
    },

    async getDiff(taskId: string, signal?: AbortSignal): Promise<LocalWorktreeDiff> {
      return requestJson<LocalWorktreeDiff>(`/v1/runner/tasks/${encodeURIComponent(taskId)}/diff`, {
        method: 'GET',
        ...(signal ? { signal } : {}),
      });
    },

    async openPty(
      taskId: string,
      input: {
        readonly interactiveGrant: 'read_only' | 'write';
        readonly transportMode?: 'local_direct' | 'remote_relay';
        readonly e2eeVerified?: boolean;
      },
    ): Promise<LocalPtySession> {
      return requestJson<LocalPtySession>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/pty`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
        'attach',
      );
    },

    async writePtyInput(sessionId: string, data: string): Promise<{ readonly accepted: boolean }> {
      return requestJson<{ readonly accepted: boolean }>(
        `/v1/runner/pty/${encodeURIComponent(sessionId)}/input`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data }),
        },
      );
    },

    async readPtyOutput(sessionId: string): Promise<LocalPtyOutput> {
      return requestJson<LocalPtyOutput>(`/v1/runner/pty/${encodeURIComponent(sessionId)}/output`, {
        method: 'GET',
      });
    },

    async ackPtyOutput(sessionId: string, bytesConsumed: number): Promise<LocalPtyAckResult> {
      return requestJson<LocalPtyAckResult>(`/v1/pty/${encodeURIComponent(sessionId)}/ack`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bytesConsumed }),
      });
    },

    async cancelPty(sessionId: string): Promise<LocalPtySession> {
      return requestJson<LocalPtySession>(
        `/v1/runner/pty/${encodeURIComponent(sessionId)}/cancel`,
        { method: 'POST' },
        'cancel',
      );
    },

    async getTaskReport(projectId: string, taskId: string): Promise<LocalTaskQualityReport> {
      return requestJson<LocalTaskQualityReport>(
        `/v1/runner/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/report`,
        { method: 'GET' },
      );
    },

    async getApprovalInbox(projectId: string, signal: AbortSignal, approvalId?: string) {
      const query = approvalId ? `?approvalId=${encodeURIComponent(approvalId)}` : '';
      return LocalApprovalInboxSchema.parse(
        await requestJson(
          `/v1/runner/projects/${encodeURIComponent(projectId)}/approvals${query}`,
          {
            method: 'GET',
            signal,
            cache: 'no-store',
          },
        ),
      );
    },

    async decideApproval(
      projectId: string,
      approvalId: string,
      input: LocalApprovalDecision,
      signal?: AbortSignal,
    ) {
      return LocalApprovalRecordSchema.parse(
        await requestJson(
          `/v1/runner/projects/${encodeURIComponent(projectId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input),
            ...(signal ? { signal } : {}),
          },
        ),
      );
    },
  };
}
