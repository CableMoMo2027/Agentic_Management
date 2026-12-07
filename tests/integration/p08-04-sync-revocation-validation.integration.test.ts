import { describe, expect, it } from 'vitest';
import {
  ProblemException,
  ResilientAuthorityController,
  SelectiveSyncInbox,
  SelectiveSyncOutbox,
} from '../../apps/api/dist/index.js';
import {
  deriveRelayE2eeSessionKey,
  encryptRelayE2eeFrame,
  evaluateOfflineProjectPolicy,
  generateRelayX25519KeyPair,
  OutboundRemoteRelayController,
} from '../../apps/runner/src/index.js';

describe('P08-04 (REC-06, SEC-13, AC-11, AC-12): Cross-layer selective sync, revocation & offline validation', () => {
  it('verifies monotonic snapshot cursor protection (P08-01 MINOR-1), independent commandId/nonce replay (P08-02 MINOR-2) & coordinated revocation', () => {
    const outbox = new SelectiveSyncOutbox();
    const inbox = new SelectiveSyncInbox();
    const authority = new ResilientAuthorityController({
      hostOwnerId: 'owner-1',
      runnerAuthorityId: 'runner-1',
      initialEpoch: 2,
    });
    const relay = new OutboundRemoteRelayController();

    // 1. Apply sequence 1..2 at epoch 2, then test delayed older snapshot at epoch 1
    const e1 = outbox.enqueue({
      eventId: 'ev-1',
      scopeId: 'scope-shared-1',
      authorityEpoch: 2,
      sequence: 1,
      rawPayload: {
        projectId: 'proj-s1',
        aggregateId: 'task-s1',
        taskState: 'implementing',
        revision: 1,
        summaryTitle: 'Sync task',
        updatedAt: '2026-12-07T14:10:00.000Z',
      },
    });
    const e2 = outbox.enqueue({
      eventId: 'ev-2',
      scopeId: 'scope-shared-1',
      authorityEpoch: 2,
      sequence: 2,
      rawPayload: {
        projectId: 'proj-s1',
        aggregateId: 'task-s1',
        taskState: 'in_review',
        revision: 2,
        summaryTitle: 'Sync task',
        updatedAt: '2026-12-07T14:11:00.000Z',
      },
    });
    expect(inbox.applyIncomingEvent(e1).status).toBe('applied');
    expect(inbox.applyIncomingEvent(e2).status).toBe('applied');

    // Delayed older snapshot (epoch 1, seq 1) MUST NOT roll back projection or scope cursor
    inbox.applyAuthorizedSnapshot({
      scopeId: 'scope-shared-1',
      authorityEpoch: 1,
      sequence: 1,
      projections: [e1.payload],
    });
    expect(inbox.getProjection('proj-s1', 'task-s1')?.taskState).toBe('in_review');

    // Next legitimate event (epoch 2, seq 3) applies cleanly without false gap
    const e3 = outbox.enqueue({
      eventId: 'ev-3',
      scopeId: 'scope-shared-1',
      authorityEpoch: 2,
      sequence: 3,
      rawPayload: {
        projectId: 'proj-s1',
        aggregateId: 'task-s1',
        taskState: 'completed',
        revision: 3,
        summaryTitle: 'Sync task',
        updatedAt: '2026-12-07T14:12:00.000Z',
      },
    });
    expect(inbox.applyIncomingEvent(e3).status).toBe('applied');

    // 2. Pair remote relay with X25519 + timing-safe SAS & verify independent commandId/nonce replay rejection
    const runnerKp = generateRelayX25519KeyPair();
    const clientKp = generateRelayX25519KeyPair();
    const session = relay.createPairedSession({
      relayUrl: 'wss://relay.agentic.example',
      deviceId: 'dev-1',
      ownerUserId: 'owner-1',
      runnerKeyPair: runnerKp,
      remoteClientPublicKey: clientKp.publicKey,
    });
    const clientKey = deriveRelayE2eeSessionKey({
      localPrivateKey: clientKp.privateKey,
      remotePublicKey: runnerKp.publicKey,
      sessionId: session.sessionId,
    });
    expect(relay.confirmSasPairing(session.sessionId, clientKey.sasCode)).toBe(true);

    const frame = encryptRelayE2eeFrame(clientKey.aesKey, 'status-ok', `${session.sessionId}:1`);
    relay.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-unique-1',
      nonce: 'nonce-unique-1',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: frame,
      expiresAtMs: Date.now() + 60_000,
    });

    // Reusing commandId with a fresh nonce -> REJECTED
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-unique-1',
        nonce: 'nonce-fresh-2',
        kind: 'read_status',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/Replayed remote command/i);

    // Reusing nonce with a fresh commandId -> REJECTED
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-fresh-2',
        nonce: 'nonce-unique-1',
        kind: 'read_status',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/Replayed remote command/i);

    // 3. Coordinated revocation halts BOTH remote relay and cloud selective sync immediately
    relay.revokeSession(session.sessionId);
    inbox.revokeScope('scope-shared-1');
    const newEpoch = authority.transferRunnerAuthority({
      actorUserId: 'owner-1',
      newRunnerAuthorityId: 'runner-2',
      explicitAuthorization: true,
    });
    expect(newEpoch).toBe(3);

    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-after-revoke',
        nonce: 'nonce-after-revoke',
        kind: 'read_status',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/revoked/i);

    const e4 = outbox.enqueue({
      eventId: 'ev-4',
      scopeId: 'scope-shared-1',
      authorityEpoch: 3,
      sequence: 1,
      rawPayload: e3.payload as unknown as Record<string, unknown>,
    });
    expect(() => inbox.applyIncomingEvent(e4)).toThrowError(ProblemException);
  });

  it('enforces permitted offline mode: personal local indefinite vs shared cached grant TTL fail-closed', () => {
    expect(
      evaluateOfflineProjectPolicy({
        projectKind: 'personal_local',
        nowMs: 9_999_999_999_999,
      }),
    ).toEqual({ allowed: true, reason: 'personal_local_indefinite' });

    expect(
      evaluateOfflineProjectPolicy({
        projectKind: 'shared',
        cachedGrantExpiresAtMs: 5000,
        nowMs: 4000,
      }),
    ).toEqual({ allowed: true, reason: 'shared_within_cached_grant_ttl' });

    expect(
      evaluateOfflineProjectPolicy({
        projectKind: 'shared',
        cachedGrantExpiresAtMs: 5000,
        nowMs: 6000,
      }),
    ).toEqual({ allowed: false, reason: 'SHARED_GRANT_TTL_EXPIRED_OFFLINE' });
  });
});
