'use client';

import { CreateTaskRequestSchema, ProblemSchema } from '@agentic-management/contracts';
import { type FormEvent, useLayoutEffect, useRef, useState } from 'react';
import { coreTask } from '../core-catalog.js';

type DraftSubmission =
  | { state: 'submitting' | 'retry'; key: string; message?: string }
  | { state: 'idle' | 'created'; message?: string };

interface TaskDraft {
  readonly requirement: string;
  readonly submission: DraftSubmission;
}

const emptyDraft: TaskDraft = { requirement: '', submission: { state: 'idle' } };

interface TaskDraftFormProps {
  readonly projectId: string | null;
  readonly token: string;
  readonly isCurrentSession: () => boolean;
  readonly onSessionRejected: () => void;
  readonly onCreated: () => void;
}

export function TaskDraftForm({
  projectId,
  token,
  isCurrentSession,
  onSessionRejected,
  onCreated,
}: TaskDraftFormProps) {
  const [drafts, setDrafts] = useState<Record<string, TaskDraft>>({});
  const pending = useRef(new Map<string, AbortController>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: abort and clear private drafts on any bearer or device session change.
  useLayoutEffect(() => {
    const requests = pending.current;
    setDrafts({});
    return () => {
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, [token, isCurrentSession]);

  if (!projectId) return null;
  const { requirement, submission } = drafts[projectId] ?? emptyDraft;
  const update = (next: TaskDraft) => setDrafts((previous) => ({ ...previous, [projectId]: next }));
  const setSubmission = (next: DraftSubmission) => update({ requirement, submission: next });

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending.current.has(projectId) || !isCurrentSession()) return;
    const input = CreateTaskRequestSchema.safeParse({ requirement, controlMode: 'copilot' });
    if (!input.success) return;

    const key = submission.state === 'retry' ? submission.key : crypto.randomUUID();
    const request = new AbortController();
    pending.current.set(projectId, request);
    setSubmission({ state: 'submitting', key });
    const isCurrent = () => !request.signal.aborted && isCurrentSession();
    try {
      const response = await fetch(`/api/catalog?projectId=${encodeURIComponent(projectId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(input.data),
        credentials: 'omit',
        cache: 'no-store',
        signal: request.signal,
      });
      if (!isCurrent()) return;
      if (response.status === 401) {
        onSessionRejected();
        return;
      }
      const payload: unknown = await response.json();
      if (!isCurrent()) return;
      if (!response.ok) {
        const problem = ProblemSchema.safeParse(payload);
        const message = problem.success ? problem.data.title : 'The task could not be created.';
        setSubmission(
          response.status >= 500 || (problem.success && problem.data.retriable)
            ? {
                state: 'retry',
                key,
                message: `${message} Retry to check whether the draft was saved.`,
              }
            : { state: 'idle', message },
        );
        return;
      }
      const task = coreTask.parse(payload);
      if (task.projectId !== projectId || task.state !== 'draft') {
        throw new Error('Unexpected task creation response');
      }
      update({
        requirement: '',
        submission: {
          state: 'created',
          message: `Task ${task.id.slice(0, 8)} created as a draft.`,
        },
      });
      onCreated();
    } catch {
      if (isCurrent()) {
        setSubmission({
          state: 'retry',
          key,
          message:
            'The server did not confirm creation. Retry to check whether the draft was saved.',
        });
      }
    } finally {
      if (pending.current.get(projectId) === request) pending.current.delete(projectId);
    }
  };

  const busy = submission.state === 'submitting';
  const retry = submission.state === 'retry';
  return (
    <form
      className="ew-task-draft"
      onSubmit={(event) => void create(event)}
      aria-label="New task draft"
    >
      <label htmlFor="task-requirement">Task requirement</label>
      <textarea
        className="ew-select"
        id="task-requirement"
        maxLength={4000}
        rows={2}
        required
        disabled={busy || retry}
        value={requirement}
        onChange={(event) =>
          update({ requirement: event.target.value, submission: { state: 'idle' } })
        }
      />
      <button className="ew-tab ew-tab-active" type="submit" disabled={busy || !requirement.trim()}>
        {busy ? 'Creating draft…' : retry ? 'Retry task creation' : 'Create task draft'}
      </button>
      {submission.message ? (
        <p role={submission.state === 'created' ? 'status' : 'alert'}>{submission.message}</p>
      ) : null}
    </form>
  );
}
