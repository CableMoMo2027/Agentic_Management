import { describe, expect, it } from 'vitest';
import {
  ProblemException,
  ResilientAuthorityController,
  SelectiveSyncInbox,
  SelectiveSyncOutbox,
  validateAllowlistedSyncPayload,
} from '../../apps/api/dist/index.js';

describe('P08-01 (AC-11 & REC-06): Selective sync outbox/inbox, dedup, gap snapshot, revocation & single authority', () => {
  it('enforces allowlisted metadata only and rejects private engineering fields (no private data in cloud)', () => {
    const valid = validateAllowlistedSyncPayload({
      projectId: 'proj-1',
      aggregateId: 'task-1',
      taskState: 'in_review',
      revision: 2,
      summaryTitle: 'Add selective sync',
      updatedAt: '2026-12-07T14:00:00.000Z',
    });
    expect(valid.taskState).toBe('in_review');

    // Private fields (sourceCode, diffText, rawLogs, apiKey, privateMemory) MUST be rejected
    for (const badField of [
      { sourceCode: 'console.log(1)' },
      { diffText: '--- a/file' },
      { rawLogs: 'secret log' },
      { apiKey: 'sk-123456' },
      { privateMemory: 'private note' },
      { extraUnknownField: 'nope' },
    ]) {
      expect(() =>
        validateAllowlistedSyncPayload({
          projectId: 'proj-1',
          aggregateId: 'task-1',
          taskState: 'implementing',
          revision: 1,
          summaryTitle: 'Attempt leak',
          updatedAt: '2026-12-07T14:00:00.000Z',
          ...badField,
        }),
      ).toThrowError(ProblemException);
    }
  });

  it('handles REC-06 outbox drain/retry, inbox dedup, digest conflict alert, gap snapshot convergence, watermark 410, and revocation', () => {
    const outbox = new SelectiveSyncOutbox();
    const inbox = new SelectiveSyncInbox();

    const ev1 = outbox.enqueue({
      eventId: 'ev-1',
      scopeId: 'scope-proj-1',
      authorityEpoch: 1,
      sequence: 1,
      rawPayload: {
        projectId: 'proj-1',
        aggregateId: 'task-1',
        taskState: 'implementing',
        revision: 1,
        summaryTitle: 'Build feature',
        updatedAt: '2026-12-07T14:00:00.000Z',
      },
    });
    const ev2 = outbox.enqueue({
      eventId: 'ev-2',
      scopeId: 'scope-proj-1',
      authorityEpoch: 1,
      sequence: 2,
      rawPayload: {
        projectId: 'proj-1',
        aggregateId: 'task-1',
        taskState: 'in_review',
        revision: 2,
        summaryTitle: 'Build feature',
        updatedAt: '2026-12-07T14:01:00.000Z',
      },
    });
    const ev4 = outbox.enqueue({
      eventId: 'ev-4',
      scopeId: 'scope-proj-1',
      authorityEpoch: 1,
      sequence: 4,
      rawPayload: {
        projectId: 'proj-1',
        aggregateId: 'task-1',
        taskState: 'completed',
        revision: 3,
        summaryTitle: 'Build feature',
        updatedAt: '2026-12-07T14:03:00.000Z',
      },
    });

    // Outbox bounded retry backoff on publish failure
    expect(outbox.drainUnpublished('scope-proj-1', 1000)).toHaveLength(3);
    expect(outbox.recordPublishFailure('ev-1', 1000, 500)).toBe(1);
    expect(outbox.drainUnpublished('scope-proj-1', 1200).map((e) => e.eventId)).not.toContain(
      'ev-1',
    );
    expect(outbox.drainUnpublished('scope-proj-1', 1600).map((e) => e.eventId)).toContain('ev-1');

    // Apply ev1 -> ack outbox
    expect(inbox.applyIncomingEvent(ev1).status).toBe('applied');
    outbox.ackPublished(ev1.eventId);

    // 1. Duplicate ev1 with identical digest -> idempotent_noop
    expect(inbox.applyIncomingEvent(ev1).status).toBe('idempotent_noop');

    // 2. Duplicate ev1 with TAMPERED digest -> digest_conflict_security_alert (never applied)
    expect(
      inbox.applyIncomingEvent({
        ...ev1,
        eventDigest: 'tampered-digest-0000',
      }).status,
    ).toBe('digest_conflict_security_alert');

    // 3. Apply ev2 cleanly
    expect(inbox.applyIncomingEvent(ev2).status).toBe('applied');

    // 4. Sequence gap (2 -> 4) -> gap_snapshot_required
    const gapRes = inbox.applyIncomingEvent(ev4);
    expect(gapRes).toEqual({
      status: 'gap_snapshot_required',
      expectedNextSequence: 3,
    });

    // 5. Authorized snapshot converges cleanly to sequence 4
    inbox.applyAuthorizedSnapshot({
      scopeId: 'scope-proj-1',
      authorityEpoch: 1,
      sequence: 4,
      projections: [ev4.payload],
    });
    expect(inbox.getProjection('proj-1', 'task-1')?.taskState).toBe('completed');

    // 6. Stale epoch event rejected by monotonic upsert guard
    const staleEpochEvent = outbox.enqueue({
      eventId: 'ev-stale-epoch',
      scopeId: 'scope-proj-1',
      authorityEpoch: 0,
      sequence: 99,
      rawPayload: {
        projectId: 'proj-1',
        aggregateId: 'task-1',
        taskState: 'draft',
        revision: 1,
        summaryTitle: 'Stale overwrite attempt',
        updatedAt: '2026-12-07T14:04:00.000Z',
      },
    });
    expect(inbox.applyIncomingEvent(staleEpochEvent).status).toBe(
      'stale_epoch_or_sequence_rejected',
    );
    expect(inbox.getProjection('proj-1', 'task-1')?.taskState).toBe('completed');

    // 7. Pruned retention watermark rejects old events with 410 SYNC_WATERMARK_PRUNED
    inbox.advanceRetentionWatermark('scope-proj-1', 1, 5);
    const oldEvent = outbox.enqueue({
      eventId: 'ev-before-watermark',
      scopeId: 'scope-proj-1',
      authorityEpoch: 1,
      sequence: 3,
      rawPayload: ev2.payload as unknown as Record<string, unknown>,
    });
    expect(() => inbox.applyIncomingEvent(oldEvent)).toThrowError(ProblemException);

    // 8. Revoking scope stops all future replay immediately
    inbox.revokeScope('scope-proj-1');
    const postRevoke = outbox.enqueue({
      eventId: 'ev-after-revoke',
      scopeId: 'scope-proj-1',
      authorityEpoch: 2,
      sequence: 1,
      rawPayload: ev4.payload as unknown as Record<string, unknown>,
    });
    expect(() => inbox.applyIncomingEvent(postRevoke)).toThrowError(ProblemException);
  });

  it('enforces single host/runner authority, independent transfers (no auto-failover), and REC-11 post-restore epoch bump', () => {
    const auth = new ResilientAuthorityController({
      hostOwnerId: 'user-owner-1',
      runnerAuthorityId: 'runner-device-a',
      initialEpoch: 3,
    });
    expect(auth.autoFailoverEnabled).toBe(false);
    expect(auth.hostAndRunnerTransferIndependent).toBe(true);

    // Unauthorized or automatic transfer denied
    expect(() =>
      auth.transferHostAuthority({
        actorUserId: 'user-owner-1',
        newHostOwnerId: 'user-owner-2',
        explicitAuthorization: false,
      }),
    ).toThrowError(ProblemException);

    // Runner transfer is independent of host transfer (own epoch & own runnerOwnerId)
    const epochAfterRunner = auth.transferRunnerAuthority({
      actorUserId: 'user-owner-1',
      newRunnerAuthorityId: 'runner-device-b',
      newRunnerOwnerId: 'user-runner-ops',
      explicitAuthorization: true,
    });
    expect(epochAfterRunner).toBe(4);
    expect(auth.getState().hostOwnerId).toBe('user-owner-1');
    expect(auth.getState().hostAuthorityEpoch).toBe(3);
    expect(auth.getState().runnerOwnerId).toBe('user-runner-ops');
    expect(auth.getState().runnerAuthorityEpoch).toBe(4);
    expect(auth.getState().runnerAuthorityId).toBe('runner-device-b');
    expect(auth.getState().leaseHistoryCount).toBe(3);

    // Host owner can no longer transfer runner authority once runnerOwnerId is independent
    expect(() =>
      auth.transferRunnerAuthority({
        actorUserId: 'user-owner-1',
        newRunnerAuthorityId: 'runner-device-c',
        explicitAuthorization: true,
      }),
    ).toThrowError(ProblemException);

    // REC-11: Post-restore epoch bump requires Owner confirmation and bumps above max(local, cloud)
    expect(() =>
      auth.bumpEpochAfterRestore({
        localEpoch: 2,
        cloudKnownEpoch: 9,
        ownerConfirmed: false,
        divergentTaskIds: ['task-div-1'],
      }),
    ).toThrowError(ProblemException);

    const bumped = auth.bumpEpochAfterRestore({
      localEpoch: 2,
      cloudKnownEpoch: 9,
      ownerConfirmed: true,
      divergentTaskIds: ['task-div-1'],
    });
    expect(bumped.newAuthorityEpoch).toBe(10);
    expect(bumped.flaggedBlockedTaskIds).toEqual(['task-div-1']);
    expect(auth.getState().leaseHistoryCount).toBe(4);
  });
});
