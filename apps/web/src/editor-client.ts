import { type Problem, ProblemSchema } from '@agentic-management/contracts';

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
}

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

  async function requestJson<T>(path: string, init: RequestInit): Promise<T> {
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
    if (!res.ok) {
      throw new LocalEditorProblemError(ProblemSchema.parse(payload));
    }
    return payload as T;
  }

  return {
    async listTree(taskId: string): Promise<readonly LocalTreeEntry[]> {
      const data = await requestJson<{ items: LocalTreeEntry[] }>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/tree`,
        { method: 'GET' },
      );
      return data.items;
    },

    async readFile(taskId: string, relativePath: string): Promise<LocalFileDocument> {
      return requestJson<LocalFileDocument>(
        `/v1/runner/tasks/${encodeURIComponent(taskId)}/file?path=${encodeURIComponent(relativePath)}`,
        { method: 'GET' },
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

    async getDiff(taskId: string): Promise<LocalWorktreeDiff> {
      return requestJson<LocalWorktreeDiff>(`/v1/runner/tasks/${encodeURIComponent(taskId)}/diff`, {
        method: 'GET',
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
      return requestJson<LocalPtySession>(`/v1/runner/tasks/${encodeURIComponent(taskId)}/pty`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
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
      );
    },

    async getTaskReport(projectId: string, taskId: string): Promise<LocalTaskQualityReport> {
      return requestJson<LocalTaskQualityReport>(
        `/v1/runner/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/report`,
        { method: 'GET' },
      );
    },

    async decideApproval(
      projectId: string,
      approvalId: string,
      input: {
        readonly expectedActionDigest: string;
        readonly decision: 'approved' | 'rejected';
      },
    ): Promise<LocalApprovalDecisionResult> {
      return requestJson<LocalApprovalDecisionResult>(
        `/v1/runner/projects/${encodeURIComponent(projectId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
    },
  };
}
