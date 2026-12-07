import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProblemException } from '../../apps/api/dist/problem.js';
import {
  type ScopeRevokedEvent,
  SelectiveSyncPgStore,
  signAccountLinkProofEd25519,
  signAccountLinkProofHmac,
} from '../../apps/api/dist/selective-sync-pg.js';
import { PINNED_POSTGRES_IMAGE } from '../../packages/config/dist/index.js';
import { createPgPool } from '../../packages/database/dist/index.js';
import { createLogger } from '../../packages/observability/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const CLOUD_ISSUER = 'https://cloud.agentic.test/auth/v1';
const LOCAL_ISSUER = 'https://local.agentic.test/auth/v1';

function generateEd25519PemPair(): {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

describe('T3-02 (P08-01): PostgreSQL 16 SelectiveSyncPgStore, cryptographic identity linking, leases & revocation', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let store: SelectiveSyncPgStore;
  const logLines: string[] = [];

  const actor = {
    principalId: randomUUID(),
    issuer: LOCAL_ISSUER,
  };

  beforeAll(async () => {
    container = await startEphemeralContainer({
      image: PINNED_POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 't3_02_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_t3_02_sync',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      host,
      port,
      user: 'postgres',
      password: 't3_02_ephemeral_admin_pw',
      database: 'agentic_t3_02_sync',
      max: 4,
    });

    // Wait briefly if PostgreSQL is still finishing initdb startup (SQLSTATE 57P03).
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      try {
        await adminPool.query('select 1');
        break;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (attempt < 20 && (code === '57P03' || /starting up|ECONNRESET/i.test(String(err)))) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        throw err;
      }
    }

    const ephemeralRuntimePw = `ephemeral_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(
      `CREATE ROLE agentic_sync_runtime LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${ephemeralRuntimePw}';`,
    );

    const bootstrapStore = new SelectiveSyncPgStore({ pool: adminPool, defaultActor: actor });
    await bootstrapStore.ensureSchema({ runtimeRole: 'agentic_sync_runtime' });

    runtimePool = createPgPool({
      host,
      port,
      user: 'agentic_sync_runtime',
      password: ephemeralRuntimePw,
      database: 'agentic_t3_02_sync',
      max: 4,
    });

    const sink = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const logger = createLogger({ service: 't3-02-selective-sync-pg-test', destination: sink });

    store = new SelectiveSyncPgStore({
      pool: runtimePool,
      defaultActor: actor,
      logger,
    });
  });

  afterAll(async () => {
    if (runtimePool) await runtimePool.end();
    if (adminPool) await adminPool.end();
    if (container) await container.stop();
  });

  it('commits state + outbox atomically with txid_current() commit_xid, monotonic per-scope stream_position, rollback safety, MVCC xmin visibility, and bounded retries', async () => {
    const scopeA = `scope-a-${randomUUID().slice(0, 8)}`;
    const scopeB = `scope-b-${randomUUID().slice(0, 8)}`;

    // 1. Forbidden private field rejected before any DB mutation
    await expect(
      store.commitStateAndOutbox({
        scopeId: scopeA,
        authorityEpoch: 1,
        sequence: 1,
        rawPayload: {
          projectId: 'proj-alpha',
          aggregateId: 'task-1',
          taskState: 'implementing',
          revision: 1,
          summaryTitle: 'Leak attempt',
          updatedAt: '2026-12-07T16:00:00.000Z',
          sourceCode: 'const secret = "sk-should-never-sync";',
        },
      }),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'PRIVATE_DATA_UPLOAD_FORBIDDEN' },
    });

    expect(await store.getAggregateState('proj-alpha', 'task-1')).toBeNull();

    // 2. Atomic rollback: failure inside beforeCommit rolls back BOTH state and outbox
    await expect(
      store.commitStateAndOutbox({
        eventId: `ev-abort-${randomUUID().slice(0, 8)}`,
        scopeId: scopeA,
        authorityEpoch: 1,
        sequence: 1,
        rawPayload: {
          projectId: 'proj-alpha',
          aggregateId: 'task-rollback',
          taskState: 'implementing',
          revision: 1,
          summaryTitle: 'Must roll back cleanly',
          updatedAt: '2026-12-07T16:00:00.000Z',
        },
        beforeCommit: async () => {
          throw new Error('simulated crash before commit');
        },
      }),
    ).rejects.toThrow('simulated crash before commit');

    expect(await store.getAggregateState('proj-alpha', 'task-rollback')).toBeNull();
    expect(await store.drainUnpublished(scopeA)).toHaveLength(0);

    // 3. Atomic commit captures real txid_current() commit_xid & monotonic per-scope stream_position
    const c1 = await store.commitStateAndOutbox({
      eventId: `ev-a1-${randomUUID().slice(0, 8)}`,
      scopeId: scopeA,
      authorityEpoch: 1,
      sequence: 1,
      expectedRevision: 0,
      rawPayload: {
        projectId: 'proj-alpha',
        aggregateId: 'task-1',
        taskState: 'implementing',
        revision: 1,
        summaryTitle: 'Implement PG sync store',
        updatedAt: '2026-12-07T16:01:00.000Z',
      },
    });
    expect(c1.outboxEvent.streamPosition).toBe(1);
    expect(BigInt(c1.outboxEvent.commitXid)).toBeGreaterThan(0n);
    expect(c1.state.lastCommitXid).toBe(c1.outboxEvent.commitXid);
    expect(c1.state.stateVersion).toBe(1);

    // Optimistic expectedRevision mismatch returns 409 REVISION_CONFLICT and rolls back cleanly
    await expect(
      store.commitStateAndOutbox({
        scopeId: scopeA,
        authorityEpoch: 1,
        sequence: 2,
        expectedRevision: 0,
        rawPayload: {
          projectId: 'proj-alpha',
          aggregateId: 'task-1',
          taskState: 'in_review',
          revision: 2,
          summaryTitle: 'Stale revision write',
          updatedAt: '2026-12-07T16:01:30.000Z',
        },
      }),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'REVISION_CONFLICT' },
    });

    const c2 = await store.commitStateAndOutbox({
      eventId: `ev-a2-${randomUUID().slice(0, 8)}`,
      scopeId: scopeA,
      authorityEpoch: 1,
      sequence: 2,
      expectedRevision: 1,
      rawPayload: {
        projectId: 'proj-alpha',
        aggregateId: 'task-1',
        taskState: 'in_review',
        revision: 2,
        summaryTitle: 'Implement PG sync store',
        updatedAt: '2026-12-07T16:02:00.000Z',
      },
    });
    expect(c2.outboxEvent.streamPosition).toBe(2);
    expect(BigInt(c2.outboxEvent.commitXid)).toBeGreaterThan(BigInt(c1.outboxEvent.commitXid));
    expect(c2.state.stateVersion).toBe(2);

    // Independent scope B starts its own monotonic stream_position at 1
    const cB1 = await store.commitStateAndOutbox({
      eventId: `ev-b1-${randomUUID().slice(0, 8)}`,
      scopeId: scopeB,
      authorityEpoch: 1,
      sequence: 1,
      rawPayload: {
        projectId: 'proj-beta',
        aggregateId: 'task-b1',
        taskState: 'queued',
        revision: 1,
        summaryTitle: 'Scope B task',
        updatedAt: '2026-12-07T16:02:30.000Z',
      },
    });
    expect(cB1.outboxEvent.streamPosition).toBe(1);

    // 4. MVCC xmin visibility guard: an older uncommitted transaction holds back newer committed outbox rows
    const slowClient = await adminPool.connect();
    try {
      await slowClient.query('BEGIN');
      // Force PostgreSQL to assign a real transaction ID to the slow open tx
      await slowClient.query('SELECT txid_current()');

      const c3 = await store.commitStateAndOutbox({
        eventId: `ev-a3-${randomUUID().slice(0, 8)}`,
        scopeId: scopeA,
        authorityEpoch: 1,
        sequence: 3,
        expectedRevision: 2,
        rawPayload: {
          projectId: 'proj-alpha',
          aggregateId: 'task-1',
          taskState: 'verifying',
          revision: 3,
          summaryTitle: 'Held behind slow tx xmin',
          updatedAt: '2026-12-07T16:03:00.000Z',
        },
      });
      expect(c3.outboxEvent.streamPosition).toBe(3);

      // While slowClient holds an older open xid, c3 MUST NOT be drained yet (c1 & c2 were committed before slowClient)
      const drainedDuringSlowTx = await store.drainUnpublished(scopeA);
      expect(drainedDuringSlowTx.map((e) => e.streamPosition)).toEqual([1, 2]);

      await slowClient.query('ROLLBACK');

      // Once slowClient closes, xmin advances and c3 becomes immediately drainable in order
      const drainedAfterSlowTx = await store.drainUnpublished(scopeA);
      expect(drainedAfterSlowTx.map((e) => e.streamPosition)).toEqual([1, 2, 3]);
    } finally {
      slowClient.release();
    }

    // 5. Bounded retry backoff + dead-lettering + ackPublished
    const nowMs = Date.now();
    const fail1 = await store.recordPublishFailure(c1.outboxEvent.eventId, {
      nowMs,
      baseBackoffMs: 1000,
      maxRetries: 2,
      errorCode: 'CLOUD_TIMEOUT',
    });
    expect(fail1.retryCount).toBe(1);
    expect(fail1.deadLettered).toBe(false);

    // Before nextAttemptAt, c1 is skipped by drainUnpublished
    const drainedBeforeBackoff = await store.drainUnpublished(scopeA, { nowMs: nowMs + 200 });
    expect(drainedBeforeBackoff.map((e) => e.eventId)).not.toContain(c1.outboxEvent.eventId);

    // After nextAttemptAt, c1 is eligible again
    const drainedAfterBackoff = await store.drainUnpublished(scopeA, { nowMs: nowMs + 1500 });
    expect(drainedAfterBackoff.map((e) => e.eventId)).toContain(c1.outboxEvent.eventId);

    // Second failure hits maxRetries=2 -> dead-lettered (no longer drained)
    const fail2 = await store.recordPublishFailure(c1.outboxEvent.eventId, {
      nowMs: nowMs + 1500,
      baseBackoffMs: 1000,
      maxRetries: 2,
      errorCode: 'CLOUD_TIMEOUT',
    });
    expect(fail2.deadLettered).toBe(true);
    const drainedAfterDeadLetter = await store.drainUnpublished(scopeA, { nowMs: nowMs + 99_999 });
    expect(drainedAfterDeadLetter.map((e) => e.eventId)).not.toContain(c1.outboxEvent.eventId);

    // Ack c2 -> no longer returned by drainUnpublished, still available in replayScopeStream
    expect(await store.ackPublished(c2.outboxEvent.eventId)).toBe(true);
    expect(await store.ackPublished(c2.outboxEvent.eventId)).toBe(false);
    const replay = await store.replayScopeStream(scopeA, 1);
    expect(replay.map((e) => e.streamPosition)).toEqual([2, 3]);
  });

  it('persists durable inbox deduplication, digest conflict security alerts, monotonic (epoch, sequence) guard, snapshot convergence & watermark 410 across a brand-new SelectiveSyncPgStore instance', async () => {
    const scopeId = `scope-inbox-${randomUUID().slice(0, 8)}`;
    const projectId = `proj-inbox-${randomUUID().slice(0, 8)}`;
    const aggregateId = `task-inbox-${randomUUID().slice(0, 8)}`;

    const committed1 = await store.commitStateAndOutbox({
      eventId: `ev-in-1-${randomUUID().slice(0, 8)}`,
      scopeId,
      authorityEpoch: 2,
      sequence: 1,
      rawPayload: {
        projectId,
        aggregateId,
        taskState: 'implementing',
        revision: 1,
        summaryTitle: 'Durable inbox test',
        updatedAt: '2026-12-07T16:10:00.000Z',
      },
    });
    const committed2 = await store.commitStateAndOutbox({
      eventId: `ev-in-2-${randomUUID().slice(0, 8)}`,
      scopeId,
      authorityEpoch: 2,
      sequence: 2,
      rawPayload: {
        projectId,
        aggregateId,
        taskState: 'in_review',
        revision: 2,
        summaryTitle: 'Durable inbox test',
        updatedAt: '2026-12-07T16:11:00.000Z',
      },
    });
    const committed4 = await store.commitStateAndOutbox({
      eventId: `ev-in-4-${randomUUID().slice(0, 8)}`,
      scopeId,
      authorityEpoch: 2,
      sequence: 4,
      rawPayload: {
        projectId,
        aggregateId,
        taskState: 'completed',
        revision: 4,
        summaryTitle: 'Durable inbox test',
        updatedAt: '2026-12-07T16:13:00.000Z',
      },
    });

    // Apply ev1 and ev2 using the initial store instance
    const res1 = await store.applyIncomingEvent(committed1.outboxEvent);
    expect(res1.status).toBe('applied');
    expect(res1.projection?.taskState).toBe('implementing');

    const res2 = await store.applyIncomingEvent(committed2.outboxEvent);
    expect(res2.status).toBe('applied');
    expect(res2.projection?.taskState).toBe('in_review');

    // Simulate process restart: instantiate a BRAND-NEW SelectiveSyncPgStore against the SAME PostgreSQL DB
    const restartedStore = new SelectiveSyncPgStore({
      pool: runtimePool,
      defaultActor: actor,
    });

    // 1. Exact duplicate of ev1 survives restart -> idempotent_noop
    const dupRes = await restartedStore.applyIncomingEvent(committed1.outboxEvent);
    expect(dupRes.status).toBe('idempotent_noop');

    // 2. Tampered digest for ev1 survives restart -> digest_conflict_security_alert + durable security alert
    const conflictRes = await restartedStore.applyIncomingEvent({
      ...committed1.outboxEvent,
      eventDigest: 'tampered-digest-deadbeef',
    });
    expect(conflictRes.status).toBe('digest_conflict_security_alert');
    expect(conflictRes.securityAlertId).toBeDefined();

    const alerts = await restartedStore.listSecurityAlerts(scopeId);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.eventId).toBe(committed1.outboxEvent.eventId);
    expect(alerts[0]?.expectedDigest).toBe(committed1.outboxEvent.eventDigest);
    expect(alerts[0]?.receivedDigest).toBe('tampered-digest-deadbeef');

    // Projection MUST remain untouched at ev2 ('in_review')
    expect((await restartedStore.getProjection(projectId, aggregateId))?.taskState).toBe(
      'in_review',
    );

    // 3. Sequence gap (2 -> 4) detected durably after restart
    const gapRes = await restartedStore.applyIncomingEvent(committed4.outboxEvent);
    expect(gapRes).toEqual({
      status: 'gap_snapshot_required',
      expectedNextSequence: 3,
    });

    // 4. Authorized snapshot converges cleanly to (epoch 2, seq 4)
    await restartedStore.applyAuthorizedSnapshot({
      scopeId,
      authorityEpoch: 2,
      sequence: 4,
      projections: [committed4.outboxEvent.payload as unknown as Record<string, unknown>],
    });
    const afterSnap = await restartedStore.getProjection(projectId, aggregateId);
    expect(afterSnap?.taskState).toBe('completed');
    expect(afterSnap?.sequence).toBe(4);

    // 5. Monotonic (authority_epoch, sequence) guard rejects stale epoch & stale sequence after restart
    const staleEpochRes = await restartedStore.applyIncomingEvent({
      eventId: `ev-stale-epoch-${randomUUID().slice(0, 8)}`,
      scopeId,
      authorityEpoch: 1,
      sequence: 99,
      payload: {
        projectId,
        aggregateId,
        taskState: 'draft',
        revision: 1,
        summaryTitle: 'Stale epoch overwrite',
        updatedAt: '2026-12-07T16:14:00.000Z',
      },
      eventDigest: 'digest-stale-epoch',
    });
    expect(staleEpochRes.status).toBe('stale_epoch_or_sequence_rejected');

    const staleSeqRes = await restartedStore.applyIncomingEvent({
      eventId: `ev-stale-seq-${randomUUID().slice(0, 8)}`,
      scopeId,
      authorityEpoch: 2,
      sequence: 3,
      payload: {
        projectId,
        aggregateId,
        taskState: 'verifying',
        revision: 3,
        summaryTitle: 'Stale seq overwrite',
        updatedAt: '2026-12-07T16:14:30.000Z',
      },
      eventDigest: 'digest-stale-seq',
    });
    expect(staleSeqRes.status).toBe('stale_epoch_or_sequence_rejected');
    expect((await restartedStore.getProjection(projectId, aggregateId))?.taskState).toBe(
      'completed',
    );

    // 6. Advancing retention watermark atomically prunes older inbox_dedup rows and forces 410 Gone
    const pruneResult = await restartedStore.advanceRetentionWatermark(scopeId, 2, 5);
    expect(pruneResult.prunedDedupRows).toBe(2);

    const thirdInstance = new SelectiveSyncPgStore({ pool: runtimePool, defaultActor: actor });
    await expect(
      thirdInstance.applyIncomingEvent({
        ...committed1.outboxEvent,
        eventId: `ev-before-wm-${randomUUID().slice(0, 8)}`,
      }),
    ).rejects.toMatchObject({
      problem: { status: 410, code: 'SYNC_WATERMARK_PRUNED' },
    });
  });

  it('verifies cryptographic Local<->Cloud identity linking (Ed25519 + HMAC-SHA256) and rejects invalid, expired, shared-issuer, and replayed link_nonce proofs across restart', async () => {
    const cloudProfileId = randomUUID();
    const localPrincipalId = randomUUID();
    const deviceKey = generateEd25519PemPair();
    const attackerKey = generateEd25519PemPair();
    const baseNow = Math.floor(Date.now() / 1000);

    const challenge = await store.issueAccountLinkChallenge({
      cloudProfileId,
      cloudIssuer: CLOUD_ISSUER,
      ttlSeconds: 120,
      nowEpochSeconds: baseNow,
    });

    // 1. Wrong signature (signed by attacker's key instead of declared devicePublicKeyPem) -> 401
    const forgedProof = signAccountLinkProofEd25519(challenge, {
      localPrincipalId,
      localIssuer: LOCAL_ISSUER,
      devicePublicKeyPem: deviceKey.publicKeyPem,
      devicePrivateKeyPem: attackerKey.privateKeyPem,
    });
    await expect(
      store.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: forgedProof,
        nowEpochSeconds: baseNow + 10,
      }),
    ).rejects.toMatchObject({
      problem: { status: 401, code: 'ACCOUNT_LINK_SIGNATURE_INVALID' },
    });

    // 2. Tampered link_nonce -> 403 ACCOUNT_LINK_CHALLENGE_MISMATCH
    const validProof = signAccountLinkProofEd25519(challenge, {
      localPrincipalId,
      localIssuer: LOCAL_ISSUER,
      devicePublicKeyPem: deviceKey.publicKeyPem,
      devicePrivateKeyPem: deviceKey.privateKeyPem,
    });
    await expect(
      store.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: {
          ...validProof,
          linkNonce: `${challenge.linkNonce.slice(0, -4)}AAAA`,
        },
        nowEpochSeconds: baseNow + 10,
      }),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'ACCOUNT_LINK_CHALLENGE_MISMATCH' },
    });

    // 3. Shared local & cloud issuer -> 400 SHARED_ISSUER_FORBIDDEN
    const sharedIssuerProof = signAccountLinkProofEd25519(challenge, {
      localPrincipalId,
      localIssuer: CLOUD_ISSUER,
      devicePublicKeyPem: deviceKey.publicKeyPem,
      devicePrivateKeyPem: deviceKey.privateKeyPem,
    });
    await expect(
      store.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: sharedIssuerProof,
        nowEpochSeconds: baseNow + 10,
      }),
    ).rejects.toMatchObject({
      problem: { status: 400, code: 'SHARED_ISSUER_FORBIDDEN' },
    });

    // 4. Expired challenge -> 401 ACCOUNT_LINK_EXPIRED
    await expect(
      store.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: validProof,
        nowEpochSeconds: baseNow + 125,
      }),
    ).rejects.toMatchObject({
      problem: { status: 401, code: 'ACCOUNT_LINK_EXPIRED' },
    });

    // 5. Valid Ed25519 proof within TTL succeeds and persists durably
    const linked = await store.verifyAndPersistAccountLink({
      cloudProfileId,
      cloudIssuer: CLOUD_ISSUER,
      rawProof: validProof,
      nowEpochSeconds: baseNow + 30,
    });
    expect(linked.cloudProfileId).toBe(cloudProfileId);
    expect(linked.localPrincipalId).toBe(localPrincipalId);
    expect(linked.devicePublicKeyPem).toBe(deviceKey.publicKeyPem);
    expect(linked.proofAlgorithm).toBe('ed25519');

    // 6. Replay of the SAME proof against a BRAND-NEW store instance -> 409 ACCOUNT_LINK_REPLAY
    const restartedStore = new SelectiveSyncPgStore({ pool: runtimePool, defaultActor: actor });
    await expect(
      restartedStore.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: validProof,
        nowEpochSeconds: baseNow + 35,
      }),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'ACCOUNT_LINK_REPLAY' },
    });

    const persistedLinks = await restartedStore.getLinkedIdentities(cloudProfileId, CLOUD_ISSUER);
    expect(persistedLinks).toHaveLength(1);
    expect(persistedLinks[0]?.jti).toBe(challenge.jti);

    // 7. HMAC-SHA256 verification path (valid + tampered secret rejection)
    const hmacSecret = randomBytes(32);
    const wrongHmacSecret = randomBytes(32);
    const hmacChallenge = await restartedStore.issueAccountLinkChallenge({
      cloudProfileId,
      cloudIssuer: CLOUD_ISSUER,
      ttlSeconds: 120,
      nowEpochSeconds: baseNow,
    });
    const hmacProof = signAccountLinkProofHmac(hmacChallenge, {
      localPrincipalId: randomUUID(),
      localIssuer: LOCAL_ISSUER,
      devicePublicKeyPem: attackerKey.publicKeyPem,
      hmacSecret,
    });

    await expect(
      restartedStore.verifyAndPersistAccountLink({
        cloudProfileId,
        cloudIssuer: CLOUD_ISSUER,
        rawProof: hmacProof,
        algorithm: 'hmac-sha256',
        hmacSecret: wrongHmacSecret,
        nowEpochSeconds: baseNow + 5,
      }),
    ).rejects.toMatchObject({
      problem: { status: 401, code: 'ACCOUNT_LINK_SIGNATURE_INVALID' },
    });

    const hmacLinked = await restartedStore.verifyAndPersistAccountLink({
      cloudProfileId,
      cloudIssuer: CLOUD_ISSUER,
      rawProof: hmacProof,
      algorithm: 'hmac-sha256',
      hmacSecret,
      nowEpochSeconds: baseNow + 10,
    });
    expect(hmacLinked.proofAlgorithm).toBe('hmac-sha256');

    // 8. Verify zero plaintext private keys, HMAC secrets, or link_nonces appeared in logs
    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain(deviceKey.privateKeyPem);
    expect(joinedLogs).not.toContain(challenge.linkNonce);
    expect(joinedLogs).not.toContain(hmacSecret.toString('hex'));
  });

  it('persists independent host & runner leases durably (no DELETE, no auto-failover, post-restore bump) and fires onScopeRevoked hook on revocation', async () => {
    const scopeId = `scope-lease-${randomUUID().slice(0, 8)}`;
    const revokedEvents: ScopeRevokedEvent[] = [];

    const hookedStore = new SelectiveSyncPgStore({
      pool: runtimePool,
      defaultActor: actor,
      onScopeRevoked: async (event) => {
        revokedEvents.push(event);
      },
    });

    const init = await hookedStore.initializeAuthorityLeases({
      scopeId,
      hostOwnerId: 'owner-alice',
      runnerAuthorityId: 'runner-device-1',
      initialEpoch: 3,
    });
    expect(init.autoFailoverEnabled).toBe(false);
    expect(init.hostAndRunnerTransferIndependent).toBe(true);
    expect(init.hostAuthorityEpoch).toBe(3);
    expect(init.runnerAuthorityEpoch).toBe(3);
    expect(init.leaseHistoryCount).toBe(2);

    // Unapproved / automatic transfer is denied (403 AUTHORITY_TRANSFER_DENIED)
    await expect(
      hookedStore.transferHostAuthority({
        scopeId,
        actorUserId: 'owner-alice',
        newHostOwnerId: 'owner-bob',
        explicitAuthorization: false,
      }),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'AUTHORITY_TRANSFER_DENIED' },
    });

    // Runner transfer is strictly independent of host lease
    const afterRunnerTransfer = await hookedStore.transferRunnerAuthority({
      scopeId,
      actorUserId: 'owner-alice',
      newRunnerAuthorityId: 'runner-device-2',
      newRunnerOwnerId: 'runner-ops-carol',
      explicitAuthorization: true,
      expectedEpoch: 3,
    });
    expect(afterRunnerTransfer.hostOwnerId).toBe('owner-alice');
    expect(afterRunnerTransfer.hostAuthorityEpoch).toBe(3);
    expect(afterRunnerTransfer.runnerOwnerId).toBe('runner-ops-carol');
    expect(afterRunnerTransfer.runnerAuthorityId).toBe('runner-device-2');
    expect(afterRunnerTransfer.runnerAuthorityEpoch).toBe(4);
    expect(afterRunnerTransfer.leaseHistoryCount).toBe(3);

    // Host transfer is independent of runner lease
    const afterHostTransfer = await hookedStore.transferHostAuthority({
      scopeId,
      actorUserId: 'owner-alice',
      newHostOwnerId: 'owner-bob',
      explicitAuthorization: true,
      expectedEpoch: 3,
    });
    expect(afterHostTransfer.hostOwnerId).toBe('owner-bob');
    expect(afterHostTransfer.hostAuthorityEpoch).toBe(4);
    expect(afterHostTransfer.runnerOwnerId).toBe('runner-ops-carol');
    expect(afterHostTransfer.runnerAuthorityEpoch).toBe(4);

    // Post-restore epoch bump requires explicit Owner confirmation
    await expect(
      hookedStore.bumpRunnerEpochAfterRestore({
        scopeId,
        localEpoch: 2,
        cloudKnownEpoch: 11,
        ownerConfirmed: false,
        divergentTaskIds: ['task-div-1'],
      }),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'OWNER_CONFIRMATION_REQUIRED' },
    });

    const bumped = await hookedStore.bumpRunnerEpochAfterRestore({
      scopeId,
      localEpoch: 2,
      cloudKnownEpoch: 11,
      ownerConfirmed: true,
      divergentTaskIds: ['task-div-1'],
    });
    expect(bumped.newAuthorityEpoch).toBe(12);
    expect(bumped.flaggedBlockedTaskIds).toEqual(['task-div-1']);

    // Verify lease state & append-only history survive restart and runtime role CANNOT DELETE leases
    const freshStore = new SelectiveSyncPgStore({ pool: runtimePool, defaultActor: actor });
    const reloaded = await freshStore.getAuthorityLeaseState(scopeId);
    expect(reloaded?.runnerAuthorityEpoch).toBe(12);
    expect(reloaded?.hostAuthorityEpoch).toBe(4);
    expect(reloaded?.leaseHistoryCount).toBe(5);

    const history = await freshStore.listLeaseHistory(scopeId);
    expect(history).toHaveLength(5);
    expect(history.at(-1)?.reason).toBe('post_restore_epoch_bump');

    await expect(
      runtimePool.query('DELETE FROM selective_sync.runner_leases WHERE scope_id = $1', [scopeId]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runtimePool.query('DELETE FROM selective_sync.runner_lease_history WHERE scope_id = $1', [
        scopeId,
      ]),
    ).rejects.toThrow(/permission denied/i);

    // Scope revocation persists durably, fires onScopeRevoked hook (LiveKit / office membership), and blocks replay
    const officeId = randomUUID();
    const targetProfileId = randomUUID();
    const revokedEvent = await hookedStore.revokeScope({
      scopeId,
      reason: 'member_removed_from_office',
      revokedBy: 'owner-bob',
      officeId,
      targetProfileId,
      liveKitRoomName: `office-${officeId}`,
    });

    expect(revokedEvents).toHaveLength(1);
    expect(revokedEvents[0]).toEqual(revokedEvent);
    expect(revokedEvent.eventType).toBe('office.membership.changed');
    expect(revokedEvent.liveKitRoomName).toBe(`office-${officeId}`);

    // Brand-new store instance sees durable revocation and fails closed on outbox/inbox/drain
    expect(await freshStore.isScopeRevoked(scopeId)).toBe(true);
    await expect(
      freshStore.commitStateAndOutbox({
        scopeId,
        authorityEpoch: 12,
        sequence: 1,
        rawPayload: {
          projectId: 'proj-revoked',
          aggregateId: 'task-revoked',
          taskState: 'queued',
          revision: 1,
          summaryTitle: 'Blocked after revoke',
          updatedAt: '2026-12-07T16:20:00.000Z',
        },
      }),
    ).rejects.toBeInstanceOf(ProblemException);

    await expect(freshStore.drainUnpublished(scopeId)).rejects.toMatchObject({
      problem: { status: 403, code: 'SYNC_GRANT_REVOKED' },
    });

    await expect(
      freshStore.applyIncomingEvent({
        eventId: `ev-after-revoke-${randomUUID().slice(0, 8)}`,
        scopeId,
        authorityEpoch: 12,
        sequence: 1,
        payload: {
          projectId: 'proj-revoked',
          aggregateId: 'task-revoked',
          taskState: 'queued',
          revision: 1,
          summaryTitle: 'Blocked after revoke',
          updatedAt: '2026-12-07T16:20:00.000Z',
        },
        eventDigest: 'digest-after-revoke',
      }),
    ).rejects.toMatchObject({
      problem: { status: 403, code: 'SYNC_GRANT_REVOKED' },
    });
  });
});
