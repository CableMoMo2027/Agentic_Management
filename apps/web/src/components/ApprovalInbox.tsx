'use client';

import type { LocalApprovalInbox } from '@agentic-management/contracts';
import { useLayoutEffect, useRef, useState } from 'react';
import { type createLocalEditorClient, LocalEditorProblemError } from '../editor-client.js';

type Approval = LocalApprovalInbox['items'][number];
export type ApprovalTarget = Pick<Approval, 'id' | 'taskId' | 'revision'>;

interface ApprovalInboxProps {
  readonly projectId: string;
  readonly client: ReturnType<typeof createLocalEditorClient>;
  readonly target: ApprovalTarget | null;
  readonly onSelect: (target: ApprovalTarget | null) => void;
  readonly onClose: () => void;
}

export function ApprovalInbox({
  projectId,
  client,
  target,
  onSelect,
  onClose,
}: ApprovalInboxProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const scope = useRef<AbortController | null>(null);
  const deciding = useRef(false);
  const [snapshot, setSnapshot] = useState<LocalApprovalInbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const selected = snapshot?.items.find(
    (item) =>
      target &&
      item.id === target.id &&
      item.taskId === target.taskId &&
      item.revision === target.revision,
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh invalidates the current snapshot.
  useLayoutEffect(() => {
    const active = new AbortController();
    scope.current = active;
    setSnapshot(null);
    setError(null);
    setSaving(false);
    deciding.current = false;
    heading.current?.focus();
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]);
    void client
      .getApprovalInbox(projectId, signal, target?.id)
      .then((result) => {
        if (!active.signal.aborted)
          setSnapshot({
            ...result,
            items: result.items.filter((item) => item.projectId === projectId),
          });
      })
      .catch((cause: unknown) => {
        if (!active.signal.aborted)
          setError(
            cause instanceof LocalEditorProblemError
              ? cause.problem.title
              : 'Approval requests are unavailable.',
          );
      });
    return () => active.abort();
  }, [projectId, client, target, refresh]);

  const decide = async (decision: 'approved' | 'rejected') => {
    const active = scope.current;
    if (!active || !selected?.actionable || deciding.current || active.signal.aborted) return;
    deciding.current = true;
    setSaving(true);
    setError(null);
    try {
      const signal = AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]);
      const confirmed = await client.decideApproval(
        projectId,
        selected.id,
        {
          expectedTaskId: selected.taskId,
          expectedRevision: selected.revision,
          expectedActionDigest: selected.actionDigest,
          decision,
        },
        signal,
      );
      if (active.signal.aborted) return;
      if (
        confirmed.id !== selected.id ||
        confirmed.projectId !== projectId ||
        confirmed.taskId !== selected.taskId ||
        confirmed.revision !== selected.revision ||
        confirmed.actionDigest !== selected.actionDigest ||
        confirmed.state !== decision
      ) {
        throw new Error('Unexpected approval confirmation');
      }
      setSnapshot({ hasMore: false, items: [{ ...confirmed, actionable: false }] });
    } catch (cause) {
      if (active.signal.aborted) return;
      setSnapshot(null);
      setError(
        cause instanceof LocalEditorProblemError
          ? cause.problem.title
          : 'Could not confirm the decision. Refresh to check its status.',
      );
    } finally {
      if (!active.signal.aborted) {
        deciding.current = false;
        setSaving(false);
      }
    }
  };

  return (
    <section className="ew-execution" aria-label="Approval inbox">
      <div className="ew-file-header">
        <h2 className="ew-heading" ref={heading} tabIndex={-1}>
          {target ? 'Approval request' : 'Approval inbox'}
        </h2>
        <button type="button" className="ew-tab" onClick={onClose}>
          Close approval inbox
        </button>
      </div>
      {target ? (
        <button type="button" className="ew-tab" onClick={() => onSelect(null)}>
          Back to approval inbox
        </button>
      ) : null}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button type="button" className="ew-tab" onClick={() => setRefresh((value) => value + 1)}>
            Refresh approvals
          </button>
        </div>
      ) : !snapshot ? (
        <p role="status">Loading approval requests…</p>
      ) : target ? (
        selected ? (
          <div>
            <p>
              Task {selected.taskId.slice(0, 8)} · Revision {selected.revision}
            </p>
            <p className="ew-approval-digest">
              Action digest <code>{selected.actionDigest}</code>
            </p>
            <p>
              Expires{' '}
              <time dateTime={selected.expiresAt}>
                {new Date(selected.expiresAt).toLocaleString()}
              </time>
            </p>
            <p role="status">{saving ? 'Saving decision…' : `Approval ${selected.state}`}</p>
            {selected.actionable ? (
              <div className="ew-inline-toggle">
                <button
                  type="button"
                  className="ew-primary-btn"
                  disabled={saving}
                  onClick={() => void decide('approved')}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="ew-tab"
                  disabled={saving}
                  onClick={() => void decide('rejected')}
                >
                  Reject
                </button>
              </div>
            ) : selected.state === 'pending' ? (
              <p>This request is no longer available for decision.</p>
            ) : null}
          </div>
        ) : (
          <p role="status">This approval request is unavailable in the selected scope.</p>
        )
      ) : snapshot.items.length ? (
        <>
          <ul>
            {snapshot.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="ew-tab"
                  onClick={() =>
                    onSelect({ id: item.id, taskId: item.taskId, revision: item.revision })
                  }
                >
                  Task {item.taskId.slice(0, 8)} · Revision {item.revision} · Request{' '}
                  {item.id.slice(0, 8)}
                </button>
              </li>
            ))}
          </ul>
          {snapshot.hasMore ? <p>Showing the first 100 pending requests by expiry.</p> : null}
        </>
      ) : (
        <p role="status">No pending approvals for this project.</p>
      )}
    </section>
  );
}
