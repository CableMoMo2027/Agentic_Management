import {
  ProblemSchema,
  ProjectSummarySchema,
  TaskSummarySchema,
  WorkspaceSummarySchema,
} from '@agentic-management/contracts';
import { useEffect, useMemo, useState } from 'react';

export const coreWorkspaces = WorkspaceSummarySchema.array();
export const coreProjects = ProjectSummarySchema.array();
export const coreTask = TaskSummarySchema.pick({
  id: true,
  projectId: true,
  state: true,
  revision: true,
}).strip();
export const coreTasks = coreTask.array();

type Collection<T> =
  | { state: 'idle' | 'loading' }
  | { state: 'ready'; items: readonly T[]; refreshError?: string }
  | { state: 'error'; message: string };

export function useCoreCollection<T>(
  token: string | null,
  path: string | null,
  schema: { parse: (value: unknown) => readonly T[] },
  retry: number,
  onSessionRejected: () => void,
): Collection<T> {
  const scope = useMemo(() => (token && path ? { path } : null), [token, path]);
  const request = useMemo(() => (scope ? { scope, retry } : null), [scope, retry]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    data: Collection<T>;
  } | null>(null);

  useEffect(() => {
    setResult((previous) => (previous?.request.scope === scope ? previous : null));
    if (!request || !token) return;
    const controller = new AbortController();
    const publish = (data: Collection<T>, retainOnFailure = false) => {
      if (controller.signal.aborted) return;
      setResult((previous) => ({
        request,
        data:
          retainOnFailure &&
          data.state === 'error' &&
          previous?.data.state === 'ready' &&
          previous.request.scope === request.scope
            ? { ...previous.data, refreshError: data.message }
            : data,
      }));
    };
    const load = async () => {
      try {
        const response = await fetch(request.scope.path, {
          headers: { authorization: `Bearer ${token}` },
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (response.status === 401) {
          if (!controller.signal.aborted) onSessionRejected();
          return;
        }
        const payload = await response.json();
        if (!response.ok) {
          const problem = ProblemSchema.safeParse(payload);
          publish(
            {
              state: 'error',
              message: problem.success
                ? problem.data.title
                : 'Unable to load the Core API catalog.',
            },
            response.status >= 500,
          );
          return;
        }
        publish({ state: 'ready', items: schema.parse(payload.items) });
      } catch {
        publish({ state: 'error', message: 'Unable to load the Core API catalog.' }, true);
      }
    };
    void load();
    return () => controller.abort();
  }, [request, scope, token, schema, onSessionRejected]);

  if (!request) return { state: 'idle' };
  if (result?.data.state === 'ready' && result.request.scope === request.scope) {
    return result.data;
  }
  return result?.request === request ? result.data : { state: 'loading' };
}
