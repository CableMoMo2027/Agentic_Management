import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type DispatchedRelayCommand,
  decryptRelayE2eeFrame,
  deriveRelayE2eeSessionKey,
  deriveRelayKeyForGeneration,
  encryptRelayE2eeFrame,
  generateRelayX25519KeyPair,
  OutboundRemoteRelayController,
  type RemoteRelayCommandEnvelope,
  ratchetRelaySessionKey,
} from '../../apps/runner/src/remote-relay.js';
import {
  OutboundRemoteRelayClient,
  type RelayCommandAckPayload,
  RemoteRelayPgPersistence,
} from '../../apps/runner/src/remote-relay-transport.js';
import { createPgPool } from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const RELAY_STORAGE_SECRET = 'local-runner-relay-storage-master-secret-32b';

interface LoopbackRelayServerHandle {
  readonly baseUrl: string;
  readonly acks: RelayCommandAckPayload[];
  readonly rawAckBodies: string[];
  pushSseCommand(sessionId: string, envelope: RemoteRelayCommandEnvelope): void;
  enqueuePollCommand(sessionId: string, envelope: RemoteRelayCommandEnvelope): void;
  waitForAckCount(expectedCount: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function startLoopbackRelayServer(): Promise<LoopbackRelayServerHandle> {
  const sseClients = new Map<string, Set<ServerResponse>>();
  const pollQueues = new Map<string, RemoteRelayCommandEnvelope[]>();
  const acks: RelayCommandAckPayload[] = [];
  const rawAckBodies: string[] = [];
  const ackWaiters: Array<{ readonly target: number; readonly resolve: () => void }> = [];

  const notifyAckWaiters = (): void => {
    for (let i = ackWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = ackWaiters[i];
      if (waiter && acks.length >= waiter.target) {
        ackWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  const readJsonBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const sseMatch = /^\/v1\/relay\/sessions\/([^/]+)\/events$/.exec(reqUrl.pathname);
    if (req.method === 'GET' && sseMatch?.[1]) {
      const sessionId = decodeURIComponent(sseMatch[1]);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      let set = sseClients.get(sessionId);
      if (!set) {
        set = new Set<ServerResponse>();
        sseClients.set(sessionId, set);
      }
      set.add(res);
      req.on('close', () => {
        set?.delete(res);
      });
      return;
    }

    const pollMatch = /^\/v1\/relay\/sessions\/([^/]+)\/commands$/.exec(reqUrl.pathname);
    if (req.method === 'GET' && pollMatch?.[1]) {
      const sessionId = decodeURIComponent(pollMatch[1]);
      const afterSeq = Number(reqUrl.searchParams.get('afterSeq') ?? '0');
      const queue = pollQueues.get(sessionId) ?? [];
      const commands = queue.slice(afterSeq);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ commands, nextSeq: queue.length }));
      return;
    }

    const ackMatch = /^\/v1\/relay\/sessions\/([^/]+)\/acks$/.exec(reqUrl.pathname);
    if (req.method === 'POST' && ackMatch?.[1]) {
      void readJsonBody(req)
        .then((raw) => {
          rawAckBodies.push(raw);
          const parsed = JSON.parse(raw) as RelayCommandAckPayload;
          acks.push(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          notifyAckWaiters();
        })
        .catch(() => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
        });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    acks,
    rawAckBodies,
    pushSseCommand(sessionId: string, envelope: RemoteRelayCommandEnvelope): void {
      const clients = sseClients.get(sessionId);
      if (!clients || clients.size === 0) {
        throw new Error(`No outbound SSE runner connected for session ${sessionId}`);
      }
      const frame = `event: command\ndata: ${JSON.stringify(envelope)}\n\n`;
      for (const clientRes of clients) {
        clientRes.write(frame);
      }
    },
    enqueuePollCommand(sessionId: string, envelope: RemoteRelayCommandEnvelope): void {
      let queue = pollQueues.get(sessionId);
      if (!queue) {
        queue = [];
        pollQueues.set(sessionId, queue);
      }
      queue.push(envelope);
    },
    waitForAckCount(expectedCount: number, timeoutMs = 10_000): Promise<void> {
      if (acks.length >= expectedCount) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for ${expectedCount} relay acks (received ${acks.length})`,
            ),
          );
        }, timeoutMs);
        ackWaiters.push({
          target: expectedCount,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    async close(): Promise<void> {
      for (const clients of sseClients.values()) {
        for (const clientRes of clients) {
          clientRes.end();
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

describe('T3-03 (P08-02 / API_SPECIFICATION.md / SEC-13): Remote relay forward-secrecy rotation, outbound transport, command dispatch & PostgreSQL persistence', () => {
  let pgContainer: StartedTestContainer;
  let pool: ReturnType<typeof createPgPool>;
  let relayServer: LoopbackRelayServerHandle;

  beforeAll(async () => {
    [pgContainer, relayServer] = await Promise.all([
      startEphemeralContainer({
        image: POSTGRES_IMAGE,
        exposedPorts: [5432],
        env: {
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 't3_03_relay_pg_password',
          POSTGRES_DB: 'agentic_relay_test',
        },
      }),
      startLoopbackRelayServer(),
    ]);

    pool = createPgPool({
      host: pgContainer.getHost(),
      port: pgContainer.getMappedPort(5432),
      user: 'postgres',
      password: 't3_03_relay_pg_password',
      database: 'agentic_relay_test',
    });
  });

  afterAll(async () => {
    if (relayServer) await relayServer.close();
    if (pool) await pool.end();
    if (pgContainer) await pgContainer.stop();
  });

  it('rotates AES-256-GCM keys every N frames via HKDF-SHA256 ratchet so pre-rotation keys cannot decrypt post-rotation frames', () => {
    let fakeNowMs = 1_750_000_000_000;
    const controller = new OutboundRemoteRelayController({
      rotateEveryNFrames: 3,
      now: () => fakeNowMs,
      maxCommandLifetimeMs: 120_000,
    });

    const runnerKp = generateRelayX25519KeyPair();
    const clientKp = generateRelayX25519KeyPair();
    const session = controller.createPairedSession({
      relayUrl: 'wss://relay.agentic.example',
      deviceId: 'dev-ratchet-1',
      ownerUserId: 'user-owner',
      runnerKeyPair: runnerKp,
      remoteClientPublicKey: clientKp.publicKey,
      ttlMs: 60_000,
    });

    const clientDerived = deriveRelayE2eeSessionKey({
      localPrivateKey: clientKp.privateKey,
      remotePublicKey: runnerKp.publicKey,
      sessionId: session.sessionId,
    });
    expect(controller.confirmSasPairing(session.sessionId, clientDerived.sasCode)).toBe(true);
    expect(session.keyGeneration).toBe(0);

    const gen0Key = Buffer.from(clientDerived.aesKey);

    // Send frames 1 and 2 under generation 0 -> still generation 0
    for (let i = 1; i <= 2; i += 1) {
      const frame = encryptRelayE2eeFrame(
        gen0Key,
        `gen0-payload-${i}`,
        `${session.sessionId}:${i}`,
      );
      const entry = controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: `cmd-rot-${i}`,
        nonce: `nonce-rot-${i}`,
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: frame,
        expiresAtMs: fakeNowMs + 30_000,
      });
      expect(entry.decryptedPreview).toBe(`gen0-payload-${i}`);
      expect(entry.keyGeneration).toBe(0);
      expect(entry.keyRotated).toBeUndefined();
      expect(session.keyGeneration).toBe(0);
    }

    // Tampered frame must NOT advance frame counter or trigger premature rotation
    const badFrame = encryptRelayE2eeFrame(gen0Key, 'tampered', `${session.sessionId}:bad`);
    expect(() =>
      controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-rot-bad',
        nonce: 'nonce-rot-bad',
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: { ...badFrame, aad: 'wrong-aad' },
        expiresAtMs: fakeNowMs + 30_000,
      }),
    ).toThrowError(/Failed to authenticate or decrypt/i);
    expect(session.keyGeneration).toBe(0);
    expect(session.e2eeFrameCount).toBe(2);

    // Frame 3 triggers HKDF-SHA256 ratchet rotation from generation 0 -> 1
    const frame3 = encryptRelayE2eeFrame(gen0Key, 'gen0-payload-3', `${session.sessionId}:3`);
    const entry3 = controller.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-rot-3',
      nonce: 'nonce-rot-3',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: frame3,
      expiresAtMs: fakeNowMs + 30_000,
    });
    expect(entry3.decryptedPreview).toBe('gen0-payload-3');
    expect(entry3.keyGeneration).toBe(0);
    expect(entry3.keyRotated).toBe(true);
    expect(session.keyGeneration).toBe(1);
    expect(session.framesSinceLastRotation).toBe(0);

    // Client ratchets independently to generation 1
    const gen1Key = ratchetRelaySessionKey({
      currentKey: gen0Key,
      sessionId: session.sessionId,
      nextGeneration: 1,
    });
    const gen1Derived = deriveRelayKeyForGeneration({
      initialKey: gen0Key,
      sessionId: session.sessionId,
      targetGeneration: 1,
    });
    expect(gen1Key.equals(gen1Derived)).toBe(true);
    expect(gen1Key.equals(gen0Key)).toBe(false);
    expect(gen1Key.equals(session.sharedAesKey)).toBe(true);

    // Old gen0Key CANNOT decrypt a post-rotation gen1 frame
    const gen1Frame = encryptRelayE2eeFrame(
      gen1Key,
      'gen1-secret-payload',
      `${session.sessionId}:4`,
    );
    expect(() => decryptRelayE2eeFrame(gen0Key, gen1Frame)).toThrowError(
      /Failed to authenticate or decrypt/i,
    );

    // Runner REJECTS a post-rotation frame encrypted with stale gen0Key
    const staleGen0Frame = encryptRelayE2eeFrame(
      gen0Key,
      'stale-frame',
      `${session.sessionId}:stale`,
    );
    expect(() =>
      controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-stale-gen0',
        nonce: 'nonce-stale-gen0',
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: staleGen0Frame,
        expiresAtMs: fakeNowMs + 30_000,
      }),
    ).toThrowError(/Failed to authenticate or decrypt/i);

    // Frames 4, 5, 6 under gen1Key succeed and rotate to generation 2 on frame 6
    const entry4 = controller.handleIncomingCommand({
      sessionId: session.sessionId,
      commandId: 'cmd-rot-4',
      nonce: 'nonce-rot-4',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: gen1Frame,
      expiresAtMs: fakeNowMs + 30_000,
    });
    expect(entry4.decryptedPreview).toBe('gen1-secret-payload');
    expect(entry4.keyGeneration).toBe(1);

    for (let i = 5; i <= 6; i += 1) {
      const f = encryptRelayE2eeFrame(gen1Key, `gen1-payload-${i}`, `${session.sessionId}:${i}`);
      const e = controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: `cmd-rot-${i}`,
        nonce: `nonce-rot-${i}`,
        kind: 'sensitive_stream_e2ee',
        e2eeFrame: f,
        expiresAtMs: fakeNowMs + 30_000,
      });
      expect(e.keyGeneration).toBe(1);
      if (i === 6) {
        expect(e.keyRotated).toBe(true);
      }
    }
    expect(session.keyGeneration).toBe(2);

    // Server-monotonic clock rejects forged far-future command TTL and resists clock rewind
    expect(() =>
      controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-far-future',
        nonce: 'nonce-far-future',
        kind: 'read_status',
        expiresAtMs: fakeNowMs + 999_999,
      }),
    ).toThrowError(/exceeds allowed server TTL horizon/i);

    fakeNowMs += 70_000; // Past session TTL (60_000)
    expect(() =>
      controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-after-expiry',
        nonce: 'nonce-after-expiry',
        kind: 'read_status',
        expiresAtMs: fakeNowMs + 10_000,
      }),
    ).toThrowError(/expired/i);

    // Rewinding injected wall-clock MUST NOT revive expired session
    fakeNowMs -= 50_000;
    expect(() =>
      controller.handleIncomingCommand({
        sessionId: session.sessionId,
        commandId: 'cmd-clock-rewind',
        nonce: 'nonce-clock-rewind',
        kind: 'read_status',
        expiresAtMs: fakeNowMs + 10_000,
      }),
    ).toThrowError(/expired/i);
  });

  it('connects outbound-only over loopback HTTP/SSE + poll with zero inbound runner port, dispatches real commands, and persists anti-replay & rotated key generation in PostgreSQL 16 across runner restart', async () => {
    const persistence1 = new RemoteRelayPgPersistence({
      pool,
      schema: 'runner_relay',
      keyEncryptionSecret: RELAY_STORAGE_SECRET,
    });
    await persistence1.ensureSchema();

    const dispatchedEvents: DispatchedRelayCommand[] = [];
    const taskStates = new Map<string, string>([
      ['task-101', 'ready_for_delivery'],
      ['task-102', 'implementing'],
    ]);

    const onDispatchCommand = async (
      cmd: DispatchedRelayCommand,
    ): Promise<Record<string, unknown>> => {
      dispatchedEvents.push(cmd);
      if (cmd.kind === 'approve_delivery' && cmd.taskId) {
        taskStates.set(cmd.taskId, 'completed');
        return { taskId: cmd.taskId, newState: 'completed', revision: cmd.revision ?? 0 };
      }
      if (cmd.kind === 'pause_task' && cmd.taskId) {
        taskStates.set(cmd.taskId, 'paused');
        return { taskId: cmd.taskId, newState: 'paused' };
      }
      if (cmd.kind === 'resume_task' && cmd.taskId) {
        taskStates.set(cmd.taskId, 'implementing');
        return { taskId: cmd.taskId, newState: 'implementing' };
      }
      if (cmd.kind === 'cancel_task' && cmd.taskId) {
        taskStates.set(cmd.taskId, 'cancelled');
        return { taskId: cmd.taskId, newState: 'cancelled' };
      }
      if (cmd.kind === 'sensitive_stream_e2ee') {
        return {
          receivedBytes: cmd.decryptedPayload?.length ?? 0,
          keyGeneration: cmd.keyGeneration,
        };
      }
      return { ok: true };
    };

    const controller1 = new OutboundRemoteRelayController({
      rotateEveryNFrames: 2,
      persistence: persistence1,
      onDispatchCommand,
    });

    // Reject non-TLS external relay URL & non-HTTP/WS schemes at client construction (SEC-13)
    expect(() => controller1.assertRelayEndpointSecure('file://localhost/etc/passwd')).toThrowError(
      /must use https/i,
    );
    expect(
      () =>
        new OutboundRemoteRelayClient({
          relayBaseUrl: 'http://relay.untrusted.example',
          sessionId: 'relay-bad',
          deviceId: 'dev-1',
          controller: controller1,
        }),
    ).toThrowError(/requires TLS/i);

    // Sync handleIncomingCommand fails closed if given an async onDispatchCommand (no swallowed promises)
    const asyncGuardController = new OutboundRemoteRelayController({
      onDispatchCommand: async () => ({ async: true }),
    });
    const asyncGuardRunnerKp = generateRelayX25519KeyPair();
    const asyncGuardClientKp = generateRelayX25519KeyPair();
    const asyncGuardSession = asyncGuardController.createPairedSession({
      relayUrl: relayServer.baseUrl,
      deviceId: 'dev-sync-guard',
      ownerUserId: 'owner-t3-03',
      runnerKeyPair: asyncGuardRunnerKp,
      remoteClientPublicKey: asyncGuardClientKp.publicKey,
    });
    expect(() =>
      asyncGuardController.handleIncomingCommand({
        sessionId: asyncGuardSession.sessionId,
        commandId: 'cmd-sync-guard',
        nonce: 'nonce-sync-guard',
        kind: 'read_status',
        expiresAtMs: Date.now() + 60_000,
      }),
    ).toThrowError(/handleIncomingCommandAsync/i);

    const runnerKp = generateRelayX25519KeyPair();
    const clientKp = generateRelayX25519KeyPair();
    const session = await controller1.createPairedSessionAsync({
      relayUrl: relayServer.baseUrl,
      deviceId: 'dev-outbound-runner-1',
      ownerUserId: 'owner-t3-03',
      runnerKeyPair: runnerKp,
      remoteClientPublicKey: clientKp.publicKey,
      ttlMs: 300_000,
    });

    const clientDerived = deriveRelayE2eeSessionKey({
      localPrivateKey: clientKp.privateKey,
      remotePublicKey: runnerKp.publicKey,
      sessionId: session.sessionId,
    });
    expect(await controller1.confirmSasPairingAsync(session.sessionId, clientDerived.sasCode)).toBe(
      true,
    );

    const gen0Key = Buffer.from(clientDerived.aesKey);
    const transportErrors: Error[] = [];
    const client1 = new OutboundRemoteRelayClient({
      relayBaseUrl: relayServer.baseUrl,
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      controller: controller1,
      mode: 'sse',
      onError: (err) => transportErrors.push(err),
    });

    expect(client1.outboundOnly).toBe(true);
    expect(client1.inboundPort).toBeNull();

    await client1.start();
    expect(client1.isConnected()).toBe(true);

    const futureExpiry = Date.now() + 120_000;
    const secretPayload1 = 'SUPER_SECRET_TERMINAL_DIFF_TOKEN_98765_FRAME_1';
    const secretPayload2 = 'SUPER_SECRET_TERMINAL_DIFF_TOKEN_98765_FRAME_2';

    // Push real authorized commands + forbidden shell + 2 E2EE frames over outbound SSE tunnel
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-approve-1',
      nonce: 'nonce-approve-1',
      kind: 'approve_delivery',
      taskId: 'task-101',
      revision: 3,
      actionDigest: 'sha256-delivery-101',
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-pause-1',
      nonce: 'nonce-pause-1',
      kind: 'pause_task',
      taskId: 'task-102',
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-resume-1',
      nonce: 'nonce-resume-1',
      kind: 'resume_task',
      taskId: 'task-102',
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-cancel-1',
      nonce: 'nonce-cancel-1',
      kind: 'cancel_task',
      taskId: 'task-102',
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-forbidden-shell',
      nonce: 'nonce-forbidden-shell',
      kind: 'shell_exec',
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-e2ee-1',
      nonce: 'nonce-e2ee-1',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: encryptRelayE2eeFrame(gen0Key, secretPayload1, `${session.sessionId}:e2ee:1`),
      expiresAtMs: futureExpiry,
    });
    relayServer.pushSseCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-e2ee-2',
      nonce: 'nonce-e2ee-2',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: encryptRelayE2eeFrame(gen0Key, secretPayload2, `${session.sessionId}:e2ee:2`),
      expiresAtMs: futureExpiry,
    });

    await relayServer.waitForAckCount(7);
    await client1.stop();
    expect(client1.isConnected()).toBe(false);
    expect(transportErrors).toHaveLength(0);

    // Verify real command dispatch side effects occurred locally
    expect(taskStates.get('task-101')).toBe('completed');
    expect(taskStates.get('task-102')).toBe('cancelled');
    expect(dispatchedEvents.map((d) => d.kind)).toEqual([
      'approve_delivery',
      'pause_task',
      'resume_task',
      'cancel_task',
      'sensitive_stream_e2ee',
      'sensitive_stream_e2ee',
    ]);
    expect(dispatchedEvents[4]?.decryptedPayload).toBe(secretPayload1);
    expect(dispatchedEvents[5]?.decryptedPayload).toBe(secretPayload2);

    // Verify forbidden shell was rejected with RFC 9457 error code
    const shellAck = relayServer.acks.find((a) => a.commandId === 'cmd-forbidden-shell');
    expect(shellAck?.status).toBe('rejected');
    expect(shellAck?.error?.code).toBe('UNRESTRICTED_REMOTE_SHELL_FORBIDDEN');

    // Verify E2EE frame #2 rotated session key to generation 1
    const e2ee2Ack = relayServer.acks.find((a) => a.commandId === 'cmd-e2ee-2');
    expect(e2ee2Ack?.status).toBe('executed');
    expect(e2ee2Ack?.keyGeneration).toBe(0);
    expect(e2ee2Ack?.keyRotated).toBe(true);
    expect(controller1.getSession(session.sessionId)?.keyGeneration).toBe(1);

    // Verify untrusted relay server NEVER received E2EE plaintext or raw key bytes in any ack
    const allAckText = relayServer.rawAckBodies.join('\n');
    expect(allAckText).not.toContain('SUPER_SECRET_TERMINAL_DIFF_TOKEN_98765');
    expect(allAckText).not.toContain(gen0Key.toString('base64'));
    expect(allAckText).not.toContain(gen0Key.toString('hex'));

    // Verify PostgreSQL does NOT store raw AES key bytes in plaintext
    const dbRow = await pool.query<{
      readonly shared_aes_key_enc: string;
      readonly key_generation: number;
    }>(
      'SELECT shared_aes_key_enc, key_generation FROM runner_relay.relay_sessions WHERE session_id = $1',
      [session.sessionId],
    );
    expect(dbRow.rows[0]?.key_generation).toBe(1);
    const storedEnc = dbRow.rows[0]?.shared_aes_key_enc ?? '';
    const gen1Key = ratchetRelaySessionKey({
      currentKey: gen0Key,
      sessionId: session.sessionId,
      nextGeneration: 1,
    });
    expect(storedEnc).not.toContain(gen0Key.toString('base64'));
    expect(storedEnc).not.toContain(gen0Key.toString('hex'));
    expect(storedEnc).not.toContain(gen1Key.toString('base64'));
    expect(storedEnc).not.toContain(gen1Key.toString('hex'));

    // Wrong keyEncryptionSecret fails closed when attempting to unwrap persisted session keys
    const wrongSecretPersistence = new RemoteRelayPgPersistence({
      pool,
      schema: 'runner_relay',
      keyEncryptionSecret: 'wrong-runner-master-secret-must-fail-unwrap',
    });
    await expect(wrongSecretPersistence.loadAllSessions()).rejects.toThrowError(
      /Failed to authenticate or unwrap persisted relay session key/i,
    );

    // === SIMULATE FRESH RUNNER RESTART (new persistence & controller instances, empty memory) ===
    const persistence2 = new RemoteRelayPgPersistence({
      pool,
      schema: 'runner_relay',
      keyEncryptionSecret: RELAY_STORAGE_SECRET,
    });
    const postRestartDispatched: DispatchedRelayCommand[] = [];
    const controller2 = new OutboundRemoteRelayController({
      rotateEveryNFrames: 2,
      persistence: persistence2,
      onDispatchCommand: async (cmd) => {
        postRestartDispatched.push(cmd);
        return { restarted: true, kind: cmd.kind };
      },
    });

    const hydratedCount = await controller2.hydrateFromPersistence();
    expect(hydratedCount).toBe(1);
    const hydratedSession = controller2.getSession(session.sessionId);
    expect(hydratedSession?.sasVerified).toBe(true);
    expect(hydratedSession?.revoked).toBe(false);
    expect(hydratedSession?.keyGeneration).toBe(1);
    expect(hydratedSession?.e2eeFrameCount).toBe(2);

    // Connect fresh outbound poll client after restart
    const client2 = new OutboundRemoteRelayClient({
      relayBaseUrl: relayServer.baseUrl,
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      controller: controller2,
      mode: 'poll',
    });

    // 1. Replay of pre-restart commandId with fresh nonce -> MUST BE REJECTED via PostgreSQL!
    relayServer.enqueuePollCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-approve-1',
      nonce: 'nonce-fresh-after-restart-1',
      kind: 'read_status',
      expiresAtMs: futureExpiry,
    });
    // 2. Replay of pre-restart nonce with fresh commandId -> MUST BE REJECTED via PostgreSQL!
    relayServer.enqueuePollCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-fresh-after-restart-2',
      nonce: 'nonce-pause-1',
      kind: 'read_status',
      expiresAtMs: futureExpiry,
    });
    // 3. Stale gen0Key E2EE frame after restart -> MUST BE REJECTED (controller2 resumed at gen 1!)
    relayServer.enqueuePollCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-stale-gen0-after-restart',
      nonce: 'nonce-stale-gen0-after-restart',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: encryptRelayE2eeFrame(
        gen0Key,
        'old-key-payload',
        `${session.sessionId}:stale-restart`,
      ),
      expiresAtMs: futureExpiry,
    });
    // 4. Fresh gen1Key E2EE frame after restart -> MUST SUCCEED and decrypt cleanly!
    relayServer.enqueuePollCommand(session.sessionId, {
      sessionId: session.sessionId,
      commandId: 'cmd-gen1-after-restart',
      nonce: 'nonce-gen1-after-restart',
      kind: 'sensitive_stream_e2ee',
      e2eeFrame: encryptRelayE2eeFrame(
        gen1Key,
        'post-restart-gen1-decrypted',
        `${session.sessionId}:gen1-restart`,
      ),
      expiresAtMs: futureExpiry,
    });

    const batch = await client2.pollOnce();
    expect(batch.rejected).toBe(3);
    expect(batch.processed).toBe(1);
    expect(batch.acks[0]?.error?.code).toBe('RELAY_REPLAY_DETECTED');
    expect(batch.acks[1]?.error?.code).toBe('RELAY_REPLAY_DETECTED');
    expect(batch.acks[2]?.error?.code).toBe('RELAY_E2EE_DECRYPT_FAILED');
    expect(batch.acks[3]?.status).toBe('executed');
    expect(batch.acks[3]?.keyGeneration).toBe(1);
    expect(postRestartDispatched).toHaveLength(1);
    expect(postRestartDispatched[0]?.decryptedPayload).toBe('post-restart-gen1-decrypted');

    // Durable reconnect journal spans across the runner restart
    const durableJournal = await controller2.listJournalSinceAsync(session.sessionId, 0);
    expect(durableJournal.map((j) => j.commandId)).toEqual([
      'cmd-approve-1',
      'cmd-pause-1',
      'cmd-resume-1',
      'cmd-cancel-1',
      'cmd-e2ee-1',
      'cmd-e2ee-2',
      'cmd-gen1-after-restart',
    ]);

    // Revocation persists across restart and shreds stored encrypted key in PostgreSQL
    await controller2.revokeSessionAsync(session.sessionId);
    const revokedDbRow = await pool.query<{
      readonly revoked: boolean;
      readonly shared_aes_key_enc: string;
    }>(
      'SELECT revoked, shared_aes_key_enc FROM runner_relay.relay_sessions WHERE session_id = $1',
      [session.sessionId],
    );
    expect(revokedDbRow.rows[0]?.revoked).toBe(true);
    expect(revokedDbRow.rows[0]?.shared_aes_key_enc).toBe('REVOKED');

    const controller3 = new OutboundRemoteRelayController({
      persistence: new RemoteRelayPgPersistence({
        pool,
        schema: 'runner_relay',
        keyEncryptionSecret: RELAY_STORAGE_SECRET,
      }),
    });
    await controller3.hydrateFromPersistence();
    await expect(
      controller3.handleIncomingCommandAsync({
        sessionId: session.sessionId,
        commandId: 'cmd-after-persisted-revoke',
        nonce: 'nonce-after-persisted-revoke',
        kind: 'read_status',
        expiresAtMs: futureExpiry,
      }),
    ).rejects.toThrowError(/revoked/i);
  });
});
