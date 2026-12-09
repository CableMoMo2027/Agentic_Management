'use client';

import {
  type LocalRepositorySelectionSchema,
  ProblemSchema,
  ProjectSummarySchema,
} from '@agentic-management/contracts';
import { type FormEvent, useLayoutEffect, useRef, useState } from 'react';
import { type createLocalEditorClient, LocalEditorProblemError } from '../editor-client.js';

type RepositorySelection = ReturnType<typeof LocalRepositorySelectionSchema.parse>;

export function LocalRepositoryPanel({
  projectId,
  client,
  onSelection,
  onBound,
}: {
  readonly projectId: string;
  readonly client: ReturnType<typeof createLocalEditorClient>;
  readonly onSelection: (projectId: string, bound: boolean) => void;
  readonly onBound: () => void;
}) {
  const [data, setData] = useState<RepositorySelection | null>(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const scope = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    setData(null);
    setSelected('');
    setError('');
    setBusy(false);
    void client
      .repositorySelection(projectId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setData(result);
        onSelection(projectId, result.binding !== null);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(
            cause instanceof LocalEditorProblemError
              ? cause.problem.title
              : 'Unable to read the local repository registry.',
          );
      });
    return () => controller.abort();
  }, [client, projectId, onSelection]);

  const bind = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const signal = scope.current?.signal;
    if (!signal || signal.aborted || !selected || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await client.repositorySelection(projectId, signal, selected);
      if (signal.aborted) return;
      setData(result);
      onSelection(projectId, result.binding !== null);
      onBound();
    } catch (cause) {
      if (!signal.aborted)
        setError(
          cause instanceof LocalEditorProblemError
            ? cause.problem.title
            : 'Unable to confirm the repository link. Retry to check the same link.',
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  if (data?.binding) return <p className="ew-execution">Local repository · {data.binding.name}</p>;
  return (
    <form
      className="ew-execution"
      aria-label="Local repository"
      onSubmit={(event) => void bind(event)}
    >
      {data?.repositories.length ? (
        <>
          <label htmlFor="local-repository">Local repository</label>
          <select
            id="local-repository"
            className="ew-select"
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
            disabled={busy}
          >
            <option value="">Choose a registered repository</option>
            {data.repositories.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <button type="submit" className="ew-tab" disabled={busy || !selected}>
            Link repository
          </button>
        </>
      ) : (
        <p>
          {data
            ? 'No registered repository is available for this project.'
            : 'Loading local repositories…'}
        </p>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}

export function LocalProjectForm({
  workspaceId,
  token,
  onCreated,
  onSessionRejected,
  attempts,
}: {
  readonly workspaceId: string;
  readonly token: string;
  readonly onCreated: (workspaceId: string, projectId: string) => void;
  readonly onSessionRejected: () => void;
  readonly attempts: Map<string, string>;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim() || pending.current) return;
    const label = name.trim();
    const attempt = `${workspaceId}:${label}`;
    const key = attempts.get(attempt) ?? crypto.randomUUID();
    attempts.set(attempt, key);
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/catalog?workspaceId=${encodeURIComponent(workspaceId)}`, {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify({ workspaceId, name: label }),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        onSessionRejected();
        return;
      }
      const payload: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const problem = ProblemSchema.safeParse(payload);
        if (response.status < 500 && problem.success && !problem.data.retriable)
          attempts.delete(attempt);
        setError(problem.success ? problem.data.title : 'Project creation could not be confirmed.');
        return;
      }
      const project = ProjectSummarySchema.parse(payload);
      if (project.workspaceId !== workspaceId) throw new Error('Unexpected project scope');
      attempts.delete(attempt);
      setName('');
      onCreated(workspaceId, project.id);
    } catch {
      if (!controller.signal.aborted)
        setError('Unable to confirm project creation. Submit the same name to retry.');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <form
      className="ew-execution"
      aria-label="New project"
      onSubmit={(event) => void create(event)}
    >
      <label htmlFor="local-project-name">Project name</label>
      <input
        id="local-project-name"
        className="ew-select"
        value={name}
        required
        maxLength={128}
        disabled={busy}
        onChange={(event) => setName(event.target.value)}
      />
      <button type="submit" className="ew-tab" disabled={busy || !name.trim()}>
        Create project
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}
