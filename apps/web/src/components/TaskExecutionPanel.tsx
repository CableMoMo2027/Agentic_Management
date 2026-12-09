'use client';

import type { LocalExecutionRequest, LocalExecutionStatus } from '@agentic-management/contracts';
import { useEffect, useRef, useState } from 'react';
import { type createLocalEditorClient, LocalEditorProblemError } from '../editor-client.js';

interface TaskExecutionPanelProps {
  readonly taskId: string;
  readonly projectId: string;
  readonly client: ReturnType<typeof createLocalEditorClient>;
  readonly onTaskChanged: () => void;
  readonly onRunStatus: (status: LocalExecutionStatus | null) => void;
  readonly sandboxed?: boolean;
}

export function TaskExecutionPanel({
  taskId,
  projectId,
  client,
  onTaskChanged,
  onRunStatus,
  sandboxed = false,
}: TaskExecutionPanelProps) {
  const [status, setStatus] = useState<LocalExecutionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const diffRequest = useRef<AbortController | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const retry = useRef<{ key: string; request: LocalExecutionRequest } | null>(null);
  const lastTaskState = useRef<string | null>(null);

  useEffect(
    () => () => {
      pending.current?.abort();
      diffRequest.current?.abort();
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh invalidates the current snapshot.
  useEffect(() => {
    const scope = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failedReads = 0;
    const load = async () => {
      try {
        const readSignal = AbortSignal.any([scope.signal, AbortSignal.timeout(5_000)]);
        const next = await client.getExecution(projectId, taskId, readSignal);
        if (scope.signal.aborted) return;
        failedReads = 0;
        setStatus(next);
        setStatusError(null);
        onRunStatus(next);
        if (lastTaskState.current && lastTaskState.current !== next.taskState) onTaskChanged();
        lastTaskState.current = next.taskState;
        if (next.run?.state === 'running' || next.run?.state === 'stopping') {
          timer = setTimeout(() => void load(), 500);
        }
      } catch (cause) {
        if (scope.signal.aborted) return;
        setStatus(null);
        diffRequest.current?.abort();
        setDiff(null);
        onRunStatus(null);
        if (!(cause instanceof LocalEditorProblemError) || cause.problem.retriable) {
          failedReads += 1;
          if (failedReads <= 3) timer = setTimeout(() => void load(), failedReads * 1000);
        }
        setStatusError(
          cause instanceof LocalEditorProblemError
            ? cause.problem.title
            : 'Unable to load run status.',
        );
      }
    };
    void load();
    return () => {
      scope.abort();
      clearTimeout(timer);
    };
  }, [client, projectId, taskId, refresh, onTaskChanged, onRunStatus]);

  useEffect(() => {
    const resync = () => setRefresh((value) => value + 1);
    window.addEventListener('online', resync);
    return () => window.removeEventListener('online', resync);
  }, []);

  const submit = async (
    action: LocalExecutionRequest['action'],
    mode?: LocalExecutionRequest['mode'],
  ) => {
    if (!status || pending.current) return;
    const request =
      retry.current?.request.action === action && retry.current.request.mode === mode
        ? retry.current
        : {
            key: crypto.randomUUID(),
            request: { action, expectedRevision: status.revision, ...(mode ? { mode } : {}) },
          };
    retry.current = request;
    const controller = new AbortController();
    pending.current = controller;
    setSubmitting(true);
    setError(null);
    try {
      await client.submitExecution(
        projectId,
        taskId,
        request.request,
        request.key,
        controller.signal,
      );
      if (!controller.signal.aborted) retry.current = null;
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof LocalEditorProblemError && !cause.problem.retriable)
          retry.current = null;
        setError(
          cause instanceof LocalEditorProblemError
            ? cause.problem.title
            : 'Runner did not confirm the command. Retry to check the same request.',
        );
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) {
        setSubmitting(false);
        setRefresh((value) => value + 1);
      }
    }
  };

  const run = status?.run;
  const showDiff = async () => {
    diffRequest.current?.abort();
    const request = new AbortController();
    diffRequest.current = request;
    try {
      const result = await client.getExecutionDiff(projectId, taskId, request.signal);
      if (!request.signal.aborted) setDiff(result.unifiedDiff);
    } catch (cause) {
      if (!request.signal.aborted)
        setError(
          cause instanceof LocalEditorProblemError
            ? cause.problem.title
            : 'Unable to read the verified Git diff.',
        );
    }
  };
  return (
    <section id="task-execution" className="ew-execution" aria-label="Local task execution">
      <div>
        <strong>Task {taskId.slice(0, 8)}</strong>
        <p>
          {sandboxed
            ? 'Fixture execution checks a test marker in a read-only sandbox.'
            : 'Fixture execution writes a test marker in an isolated Git worktree.'}
        </p>
      </div>
      <div role="status" aria-live="polite">
        {run
          ? `Run ${run.id.slice(0, 8)} · ${run.state}`
          : status
            ? 'No run yet'
            : statusError
              ? 'Run status unavailable'
              : 'Loading run status…'}
      </div>
      {status?.taskState === 'draft' && !run ? (
        <button
          type="button"
          className="ew-tab ew-tab-active"
          disabled={submitting}
          onClick={() => void submit('start')}
        >
          Start fixture run
        </button>
      ) : null}
      {status?.taskState === 'draft' && !run && status.localModel ? (
        <div>
          <p>Local model · {status.localModel.modelId}</p>
          <p>Editable file · {status.localModel.sourceFile}</p>
          <p>Verification · {status.localModel.testFile}</p>
          <button
            type="button"
            className="ew-tab ew-tab-active"
            disabled={submitting}
            onClick={() => void submit('start', 'local-model')}
          >
            Start local model run
          </button>
        </div>
      ) : null}
      {run?.state === 'running' ? (
        <button
          type="button"
          className="ew-tab"
          disabled={submitting}
          onClick={() => void submit('cancel')}
        >
          Cancel run
        </button>
      ) : null}
      {run?.changedFiles.length ? <p>Changed files · {run.changedFiles.join(', ')}</p> : null}
      {run?.sandboxCheck ? <p>Sandbox check · {run.sandboxCheck}</p> : null}
      {run?.modelEvidence ? (
        <div>
          <p>Model · {run.modelEvidence.modelId}</p>
          <p>Tokens · {run.modelEvidence.totalTokens ?? 'Unavailable'}</p>
          <p>
            Estimated provider cost ·{' '}
            {run.modelEvidence.estimatedCostUsd === null
              ? 'Unavailable'
              : `USD ${run.modelEvidence.estimatedCostUsd}`}
          </p>
          {run.modelEvidence.failureCode ? (
            <p role="alert">{run.modelEvidence.failureCode}</p>
          ) : null}
        </div>
      ) : null}
      {run?.sourceDigest ? (
        <button
          type="button"
          className="ew-tab"
          aria-expanded={diff !== null}
          onClick={() => {
            if (diff !== null) setDiff(null);
            else void showDiff();
          }}
        >
          {diff === null ? 'View run diff' : 'Hide run diff'}
        </button>
      ) : null}
      {diff !== null ? (
        <section className="ew-run-diff" aria-label="Run Git diff">
          <pre>{diff}</pre>
        </section>
      ) : null}
      {statusError || error ? (
        <div role="alert">
          {statusError ?? error}{' '}
          <button
            type="button"
            className="ew-tab"
            onClick={() => {
              setError(null);
              setRefresh((value) => value + 1);
            }}
          >
            Refresh run status
          </button>
        </div>
      ) : null}
    </section>
  );
}
