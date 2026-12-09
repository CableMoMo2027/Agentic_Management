'use client';

import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createLocalEditorClient,
  LocalEditorProblemError,
  type LocalPtyOutput,
  type LocalPtySession,
  type LocalTaskQualityReport,
} from '../editor-client.js';

export interface TerminalAndApprovalsPanelProps {
  readonly runnerBaseUrl: string;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly onSessionRejected?: () => void;
  readonly isCurrentSession?: () => boolean;
  readonly projectId: string;
  readonly taskId: string;
  readonly interactiveGrant: 'read_only' | 'write';
}

export function TerminalAndApprovalsPanel({
  runnerBaseUrl,
  accessToken,
  deviceGrant,
  onSessionRejected,
  isCurrentSession,
  projectId,
  taskId,
  interactiveGrant,
}: TerminalAndApprovalsPanelProps) {
  const [session, setSession] = useState<LocalPtySession | null>(null);
  const [output, setOutput] = useState('');
  const [outputTruncated, setOutputTruncated] = useState(false);
  const [cmdInput, setCmdInput] = useState('');
  const [report, setReport] = useState<LocalTaskQualityReport | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const termContainerRef = useRef<HTMLElement | null>(null);
  const termInstanceRef = useRef<Terminal | null>(null);
  const [opening, setOpening] = useState(false);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [pollEnabled, setPollEnabled] = useState(true);
  const outputPaused = useRef(false);
  const inputQueue = useRef(Promise.resolve());
  const lifetime = useRef<AbortController | null>(null);
  const sessionRef = useRef<LocalPtySession | null>(null);
  const outputRef = useRef('');

  const client = useMemo(
    () =>
      createLocalEditorClient({
        runnerBaseUrl,
        getAccessToken: () => accessToken,
        getDeviceGrant: () => deviceGrant,
        ...(onSessionRejected ? { onSessionRejected } : {}),
        ...(isCurrentSession ? { isCurrentSession } : {}),
      }),
    [runnerBaseUrl, accessToken, deviceGrant, onSessionRejected, isCurrentSession],
  );

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    setSession(null);
    setOpening(false);
    setReport(null);
    setCmdInput('');
    setStatusError(null);
    setOutputError(null);
    setOutput('');
    setOutputTruncated(false);
    outputRef.current = '';
    inputQueue.current = Promise.resolve();
    return () => {
      scope.abort();
      const active = sessionRef.current;
      sessionRef.current = null;
      if (active?.state === 'open') {
        void client.cancelPty(active.sessionId).catch(() => undefined);
      }
    };
  }, [client]);

  const renderPtyOutput = useCallback(async (snapshot: LocalPtyOutput) => {
    const previous = outputRef.current;
    const appended = snapshot.output.startsWith(previous);
    const delta = appended ? snapshot.output.slice(previous.length) : snapshot.output;
    outputRef.current = snapshot.output;
    setOutput(snapshot.output);
    setOutputTruncated(snapshot.truncated);

    const term = termInstanceRef.current;
    if (!term || !delta) return;
    if (!appended) term.reset();
    await new Promise<void>((resolve) => term.write(delta, resolve));
  }, []);

  useEffect(() => {
    if (!pollEnabled || session?.state !== 'open') return;
    let attempts = 0;
    outputPaused.current = false;
    setOutputError(null);
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const sessionId = session.sessionId;
    const poll = async () => {
      try {
        const snapshot = await client.readPtyOutput(sessionId);
        if (!active) return;
        await renderPtyOutput(snapshot);
        if (!active || sessionRef.current?.sessionId !== sessionId) return;
        // Credit includes bytes the Runner intentionally omitted from the retained display.
        if (snapshot.state === 'open' && snapshot.unackedBytes) {
          await client.ackPtyOutput(sessionId, snapshot.unackedBytes);
          if (!active || sessionRef.current?.sessionId !== sessionId) return;
        }
        attempts = 0;
        outputPaused.current = false;
        setOutputError(null);
        if (snapshot.state !== 'open') {
          const closed = { ...session, state: snapshot.state, exitCode: snapshot.exitCode };
          sessionRef.current = closed;
          setSession(closed);
          return;
        }
        timer = setTimeout(poll, 250);
      } catch (err) {
        if (!active || sessionRef.current?.sessionId !== sessionId) return;
        outputPaused.current = true;
        const retryable = !(err instanceof LocalEditorProblemError) || err.problem.retriable;
        if (retryable && attempts < 3) {
          attempts += 1;
          setOutputError('Reconnecting to terminal output...');
          timer = setTimeout(poll, 250 * 2 ** attempts);
        } else {
          setPollEnabled(false);
          setOutputError(
            err instanceof LocalEditorProblemError
              ? `${err.problem.code}: ${err.problem.title}`
              : 'Unable to read terminal output.',
          );
        }
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [session, client, renderPtyOutput, pollEnabled]);

  useEffect(() => {
    let active = true;
    let term: Terminal | null = null;
    // Lazy-load xterm.js only when Terminal panel is mounted (PERF-09 / PERFORMANCE_BUDGET.md)
    void import('@xterm/xterm')
      .then(({ Terminal }) => {
        if (!active || !termContainerRef.current) return;
        const instance = new Terminal({
          disableStdin: interactiveGrant !== 'write',
          fontSize: 13,
          rows: 16,
          theme: { background: '#0c1017', foreground: '#e6edf7' },
        });
        term = instance;
        termInstanceRef.current = instance;
        instance.open(termContainerRef.current);
        if (sessionRef.current?.state === 'open') {
          instance.write(outputRef.current);
        } else {
          instance.writeln('Attach PTY to start a local terminal.');
        }
        if (interactiveGrant === 'write') {
          instance.onData((data) => {
            const activeSession = sessionRef.current;
            if (activeSession?.state !== 'open' || outputPaused.current) return;
            inputQueue.current = inputQueue.current
              .then(async () => {
                if (
                  sessionRef.current?.sessionId === activeSession.sessionId &&
                  sessionRef.current.state === 'open' &&
                  !outputPaused.current
                ) {
                  await client.writePtyInput(activeSession.sessionId, data);
                }
              })
              .catch((err: unknown) => {
                if (sessionRef.current?.sessionId !== activeSession.sessionId) return;
                setStatusError(
                  err instanceof LocalEditorProblemError
                    ? `${err.problem.code}: ${err.problem.title}`
                    : 'Failed to write PTY input',
                );
              });
          });
        }
      })
      .catch(() => {
        // Fallback <pre> below remains accessible
      });
    return () => {
      active = false;
      termInstanceRef.current = null;
      term?.dispose();
    };
  }, [interactiveGrant, client]);

  const handleOpenPty = async () => {
    const scope = lifetime.current;
    if (!scope || opening || sessionRef.current?.state === 'open') return;
    setOpening(true);
    setStatusError(null);
    setOutput('');
    setOutputTruncated(false);
    outputRef.current = '';
    inputQueue.current = Promise.resolve();
    try {
      const opened = await client.openPty(taskId, {
        interactiveGrant,
        transportMode: 'local_direct',
      });
      if (scope.signal.aborted || (isCurrentSession && !isCurrentSession())) {
        await client.cancelPty(opened.sessionId);
        return;
      }
      setPollEnabled(true);
      sessionRef.current = opened;
      setSession(opened);
      termInstanceRef.current?.clear();
      termInstanceRef.current?.focus();
    } catch (err) {
      if (scope.signal.aborted) return;
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Runner offline — cannot open PTY',
      );
    } finally {
      if (!scope.signal.aborted) setOpening(false);
    }
  };

  const handleSendInput = async () => {
    if (!session || !cmdInput.trim() || outputPaused.current) return;
    setStatusError(null);
    try {
      await client.writePtyInput(session.sessionId, `${cmdInput}\r`);
      setCmdInput('');
    } catch (err) {
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Failed to write PTY input',
      );
    }
  };

  const handleCancelPty = async () => {
    if (!session) return;
    setStatusError(null);
    try {
      const closed = await client.cancelPty(session.sessionId);
      sessionRef.current = closed;
      setSession(closed);
      termInstanceRef.current?.writeln(`\r\n[PTY ${closed.sessionId} closed]`);
    } catch (err) {
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Failed to cancel PTY session',
      );
    }
  };

  const handleLoadReport = async () => {
    const scope = lifetime.current;
    if (!scope || scope.signal.aborted) return;
    setStatusError(null);
    try {
      const rep = await client.getTaskReport(projectId, taskId);
      if (!scope.signal.aborted) setReport(rep);
    } catch (err) {
      if (scope.signal.aborted) return;
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Failed to fetch QA/review report',
      );
    }
  };

  const handleDecide = async (
    approvalId: string,
    expectedActionDigest: string,
    decision: 'approved' | 'rejected',
  ) => {
    setStatusError(null);
    try {
      await client.decideApproval(projectId, approvalId, { expectedActionDigest, decision });
      await handleLoadReport();
    } catch (err) {
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Approval decision failed',
      );
    }
  };

  return (
    <div className="ew-terminal-panel" data-testid="terminal-approvals-panel">
      <div className="ew-file-header">
        <span>
          Scoped Local Terminal · Grant: <strong>{interactiveGrant}</strong> · State:{' '}
          <strong>{session?.state ?? 'offline'}</strong>
        </span>
        <div className="ew-actions">
          <button
            type="button"
            className="ew-tab"
            disabled={opening || session?.state === 'open'}
            onClick={() => void handleOpenPty()}
          >
            {opening ? 'Attaching...' : 'Attach PTY'}
          </button>
          <button
            type="button"
            className="ew-tab"
            disabled={session?.state !== 'open'}
            onClick={() => void handleCancelPty()}
          >
            Cancel Process
          </button>
          <button type="button" className="ew-tab" onClick={() => void handleLoadReport()}>
            Refresh QA & Approvals
          </button>
        </div>
      </div>

      {outputError && session?.state === 'open' ? (
        <div role="alert" className="ew-banner ew-banner-error">
          <span>{outputError}</span>
          {pollEnabled ? null : (
            <button type="button" className="ew-tab" onClick={() => setPollEnabled(true)}>
              Resume output
            </button>
          )}
        </div>
      ) : null}

      {statusError ? (
        <div role="alert" className="ew-banner ew-banner-error">
          {statusError}
        </div>
      ) : null}

      {outputTruncated ? (
        <p className="ew-muted">Showing recent output. Earlier terminal output was truncated.</p>
      ) : null}
      <section
        className="ew-xterm"
        ref={termContainerRef}
        aria-label="Interactive xterm terminal"
      />
      <details className="ew-terminal-output">
        <summary>Text output</summary>
        <pre role="log" className="ew-diff-pre" aria-label="Redacted terminal output">
          {output || 'No terminal output captured yet.'}
        </pre>
      </details>

      <div className="ew-file-header">
        <input
          type="text"
          aria-label="Terminal command input"
          disabled={interactiveGrant !== 'write' || session?.state !== 'open' || !!outputError}
          placeholder={
            interactiveGrant === 'write'
              ? 'Enter scoped command…'
              : 'Read-only grant: keyboard input disabled'
          }
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
        />
        <button
          type="button"
          className="ew-primary-btn"
          disabled={interactiveGrant !== 'write' || session?.state !== 'open' || !!outputError}
          onClick={() => void handleSendInput()}
        >
          Send
        </button>
      </div>

      <section className="ew-panel" aria-label="Approval Inbox and QA Report">
        <h3 className="ew-heading">Approval Inbox & Actual QA / Review Report</h3>
        {!report ? (
          <p className="ew-muted">Click "Refresh QA & Approvals" to load persisted evidence.</p>
        ) : (
          <div className="ew-list">
            <p className="ew-muted">
              QA Evidence: {report.evidence.length} · Independent Reviews: {report.reviews.length} ·
              Approvals: {report.approvals.length}
            </p>
            {report.approvals.map((appr) => (
              <div key={appr.id} className="ew-item">
                <span>
                  Revision r{appr.revision} · State: <strong>{appr.state}</strong> · Digest:{' '}
                  {appr.actionDigest.slice(0, 12)}
                </span>
                {appr.state === 'pending' ? (
                  <div className="ew-actions">
                    <button
                      type="button"
                      className="ew-primary-btn"
                      onClick={() => void handleDecide(appr.id, appr.actionDigest, 'approved')}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="ew-tab"
                      onClick={() => void handleDecide(appr.id, appr.actionDigest, 'rejected')}
                    >
                      Reject
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
