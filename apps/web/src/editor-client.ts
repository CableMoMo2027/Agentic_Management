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
  };
}
