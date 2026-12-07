'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createLocalEditorClient,
  LocalEditorProblemError,
  type LocalPtySession,
  type LocalTaskQualityReport,
} from '../editor-client.js';

export interface TerminalAndApprovalsPanelProps {
  readonly runnerBaseUrl: string;
  readonly accessToken: string | null;
  readonly deviceGrant: string | null;
  readonly projectId: string;
  readonly taskId: string;
  readonly interactiveGrant: 'read_only' | 'write';
}

export function TerminalAndApprovalsPanel({
  runnerBaseUrl,
  accessToken,
  deviceGrant,
  projectId,
  taskId,
  interactiveGrant,
}: TerminalAndApprovalsPanelProps) {
  const [session, setSession] = useState<LocalPtySession | null>(null);
  const [output, setOutput] = useState('');
  const [cmdInput, setCmdInput] = useState('');
  const [report, setReport] = useState<LocalTaskQualityReport | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const termContainerRef = useRef<HTMLElement | null>(null);
  const termInstanceRef = useRef<{
    write: (data: string, callback?: () => void) => void;
    writeln: (data: string) => void;
    dispose: () => void;
  } | null>(null);
  const sessionRef = useRef<LocalPtySession | null>(null);
  sessionRef.current = session;
  const lastWrittenLenRef = useRef(0);

  const client = useMemo(
    () =>
      createLocalEditorClient({
        runnerBaseUrl,
        getAccessToken: () => accessToken,
        getDeviceGrant: () => deviceGrant,
      }),
    [runnerBaseUrl, accessToken, deviceGrant],
  );

  const appendPtyOutputDelta = useCallback(
    (
      fullOutput: string,
      targetTerm?: { write: (data: string, callback?: () => void) => void } | null,
      sessionIdOverride?: string,
    ) => {
      setOutput(fullOutput);
      const startOffset =
        fullOutput.length < lastWrittenLenRef.current ? 0 : lastWrittenLenRef.current;
      const delta = fullOutput.slice(startOffset);
      if (!delta) return;

      lastWrittenLenRef.current = fullOutput.length;
      const bytesConsumed = new TextEncoder().encode(delta).byteLength;
      const activeSessionId = sessionIdOverride ?? sessionRef.current?.sessionId;
      const sendAck = () => {
        if (!activeSessionId || bytesConsumed <= 0) return;
        void client.ackPtyOutput(activeSessionId, bytesConsumed).catch((err: unknown) => {
          setStatusError(
            err instanceof LocalEditorProblemError
              ? `${err.problem.code}: ${err.problem.title}`
              : 'Failed to acknowledge PTY output',
          );
        });
      };

      const term = targetTerm ?? termInstanceRef.current;
      if (term) {
        term.write(delta, sendAck);
      } else {
        sendAck();
      }
    },
    [client],
  );

  useEffect(() => {
    let active = true;
    let term: {
      write: (data: string, callback?: () => void) => void;
      writeln: (data: string) => void;
      dispose: () => void;
    } | null = null;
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
        instance.writeln('Scoped Local Terminal ready (click Attach PTY to connect).');
        if (interactiveGrant === 'write') {
          instance.onData((data) => {
            const activeSession = sessionRef.current;
            if (activeSession?.state !== 'open') return;
            void client
              .writePtyInput(activeSession.sessionId, data)
              .then(() => client.readPtyOutput(activeSession.sessionId))
              .then((snap) => appendPtyOutputDelta(snap.output, instance, activeSession.sessionId))
              .catch((err: unknown) => {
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
      lastWrittenLenRef.current = 0;
      term?.dispose();
    };
  }, [interactiveGrant, client, appendPtyOutputDelta]);

  const handleOpenPty = async () => {
    setStatusError(null);
    lastWrittenLenRef.current = 0;
    try {
      const opened = await client.openPty(taskId, {
        interactiveGrant,
        transportMode: 'local_direct',
      });
      setSession(opened);
      termInstanceRef.current?.writeln(`\r\n[PTY ${opened.sessionId} attached (${opened.state})]`);
    } catch (err) {
      setStatusError(
        err instanceof LocalEditorProblemError
          ? `${err.problem.code}: ${err.problem.title}`
          : 'Runner offline — cannot open PTY',
      );
    }
  };

  const handleSendInput = async () => {
    if (!session || !cmdInput.trim()) return;
    setStatusError(null);
    try {
      await client.writePtyInput(session.sessionId, `${cmdInput}\r`);
      setCmdInput('');
      const snap = await client.readPtyOutput(session.sessionId);
      appendPtyOutputDelta(snap.output, undefined, session.sessionId);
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
    setStatusError(null);
    try {
      const rep = await client.getTaskReport(projectId, taskId);
      setReport(rep);
    } catch (err) {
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
    <div className="ew-editor-panel" data-testid="terminal-approvals-panel">
      <div className="ew-file-header">
        <span>
          Scoped Local Terminal · Grant: <strong>{interactiveGrant}</strong> · State:{' '}
          <strong>{session?.state ?? 'offline'}</strong>
        </span>
        <div className="ew-actions">
          <button type="button" className="ew-tab" onClick={() => void handleOpenPty()}>
            Attach PTY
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

      {statusError ? (
        <div role="alert" className="ew-banner ew-banner-error">
          {statusError}
        </div>
      ) : null}

      <section ref={termContainerRef} aria-label="Interactive xterm terminal" />
      <pre role="log" className="ew-diff-pre" aria-label="Redacted terminal output">
        {output || 'No terminal output captured yet.'}
      </pre>

      <div className="ew-file-header">
        <input
          type="text"
          aria-label="Terminal command input"
          disabled={interactiveGrant !== 'write' || session?.state !== 'open'}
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
          disabled={interactiveGrant !== 'write' || session?.state !== 'open'}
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
