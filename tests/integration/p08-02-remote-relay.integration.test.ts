import { describe, expect, it } from 'vitest';
import {
  deriveRelayE2eeSessionKey,
  encryptRelayE2eeFrame,
  generateRelayX25519KeyPair,
  OutboundRemoteRelayController,
} from '../../apps/runner/src/index.js';

describe('P08-02 (AC-12 & SEC-13): Outbound remote relay, X25519 E2EE, anti-replay, revocation & no unrestricted shell', () => {
  it('pairs via X25519 ECDH + HKDF-SHA256 + 6-digit SAS, executes authorized status/approval & E2EE streams, and journals reconnects', () => {
    const relay = new OutboundRemoteRelayController();
    expect(relay.outboundOnly).toBe(true);
    expect(relay.publicRunnerPortRequired).toBe(false);

    // Non-TLS external relay URL rejected
    expect(() => relay.assertRelayEndpointSecure('http://relay.example.com')).toThrowError(
      /requires TLS/i,
    );

    const runnerKp = generateRelayX25519KeyPair();
    const clientKp = generateRelayX25519KeyPair();

    const session = relay.createPairedSession({
      relayUrl: 'wss://relay.agentic.example',
      deviceId: 'dev-mobile-1',
      ownerUserId: 'user-owner',
      runnerKeyPair: runnerKp,
      remoteClientPublicKey: clientKp.publicKey,
    });

    // Client independently derives identical AES key & 6-digit SAS code
    const clientDerived = deriveRelayE2eeSessionKey({
      localPrivateKey: clientKp.privateKey,
      remotePublicKey: runnerKp.publicKey,
      sessionId: session.sessionId,
    });
    expect(clientDerived.sasCode).toBe(session.sasCode);
    expect(clientDerived.aesKey.equals(session.sharedAesKey)).toBe(true);

    // Wrong SAS rejected (guaranteed distinct from derived code)
    const wrongSas = session.sasCode === '000000' ? '111111' : '000000';
    expect(() => relay.confirmSasPairing(session.sessionId, wrongSas)).toThrowError(
      /SAS pairing code mismatch/i,
    );

    // Mutating remote command BEFORE SAS verification is blocked (prevents relay MITM)
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-approve-unverified',
        nonce: 'n-unverified-mut',
        kind: 'approve_delivery',
        taskId: 'task-100',
        revision: 2,
        actionDigest: 'sha256-abc',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/requires SAS-verified/i);

    // Sensitive stream BEFORE SAS verification is blocked (SEC-13)
    const frameBeforeVerify = encryptRelayE2eeFrame(
      clientDerived.aesKey,
      'git diff preview',
      `${session.sessionId}:1:sensitive_stream_e2ee`,
    );
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-unverified',
        nonce: 'n-1',
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: frameBeforeVerify,
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/requires SAS-verified/i);

    // Confirm SAS pairing -> now E2EE sensitive stream succeeds
    expect(relay.confirmSasPairing(session.sessionId, clientDerived.sasCode)).toBe(true);

    // 1. Authorized remote status read & delivery approval (AC-12)
    const statusEntry = relay.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-status-1',
      nonce: 'n-2',
      kind: 'read_status',
      taskId: 'task-100',
      expiresAtMs: Date.now() + 60_000,
    });
    expect(statusEntry.status).toBe('executed');

    const approveEntry = relay.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-approve-1',
      nonce: 'n-3',
      kind: 'approve_delivery',
      taskId: 'task-100',
      revision: 2,
      actionDigest: 'sha256-abc',
      expiresAtMs: Date.now() + 60_000,
    });
    expect(approveEntry.kind).toBe('approve_delivery');

    // 2. Authorized E2EE sensitive stream decrypts cleanly on local runner
    const e2eeEntry = relay.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-e2ee-1',
      nonce: 'n-4',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: frameBeforeVerify,
      expiresAtMs: Date.now() + 60_000,
    });
    expect(e2eeEntry.decryptedPreview).toBe('git diff preview');

    // 3. Reconnect journal replays only entries after last acked seq
    const replayed = relay.listJournalSince(session.sessionId, 1);
    expect(replayed.map((e) => e.commandId)).toEqual(['cmd-approve-1', 'cmd-e2ee-1']);
  });

  it('denies unrestricted remote shell, tampered E2EE ciphertext, replayed commands, expired commands, and revoked sessions', () => {
    const relay = new OutboundRemoteRelayController();
    const runnerKp = generateRelayX25519KeyPair();
    const clientKp = generateRelayX25519KeyPair();
    const session = relay.createPairedSession({
      relayUrl: 'wss://relay.agentic.example',
      deviceId: 'dev-mobile-2',
      ownerUserId: 'user-owner',
      runnerKeyPair: runnerKp,
      remoteClientPublicKey: clientKp.publicKey,
    });
    relay.confirmSasPairing(session.sessionId, session.sasCode);

    // 1. Unrestricted remote shell forbidden (SEC-13)
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-shell',
        nonce: 'n-shell',
        kind: 'shell_exec',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/unrestricted remote shell is not permitted/i);

    // 2. Tampered E2EE ciphertext fails AES-GCM authentication
    const validFrame = encryptRelayE2eeFrame(session.sharedAesKey, 'secret', 'aad-1');
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-tampered',
        nonce: 'n-tamp',
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: { ...validFrame, aad: 'aad-tampered' },
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/Failed to authenticate or decrypt/i);

    // 3. Replay detection
    const first = {
      sessionId: session.sessionId,
      commandId: 'cmd-once',
      nonce: 'n-once',
      kind: 'pause_task',
      expiresAtMs: Date.now() + 60_000,
    };
    relay.handleIncomingCommand(first);
    expect(() => relay.handleIncomingCommand(first)).toThrowError(/Replayed remote command/i);

    // 4. Expired command rejected
    expect(() =>
      relay.handleIncomingCommand(
        {
          sessionId: session.sessionId,
          commandId: 'cmd-exp',
          nonce: 'n-exp',
          kind: 'read_status',
          expiresAtMs: 1000,
        },
        2000,
      ),
    ).toThrowError(/expired/i);

    // 5. Revocation immediately blocks commands and journal reads
    relay.revokeSession(session.sessionId);
    expect(() =>
      relay.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-post-revoke',
        nonce: 'n-rev',
        kind: 'read_status',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/revoked/i);
    expect(() => relay.listJournalSince(session.sessionId)).toThrowError(/revoked/i);
  });
});
