import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type RunningVirtualOfficeServer,
  SelectiveSyncInbox,
  SelectiveSyncOutbox,
  startVirtualOfficeRealtimeServer,
  VirtualOfficeAuthority,
} from '../../apps/api/dist/index.js';
import {
  AdaptiveRenderBudgetController,
  connectOfficeMultiplayerClient,
  OfficeFrameStateStore,
} from '../../apps/web/src/index.js';
import {
  createVerifiedBackupBundle,
  restoreAndVerifyBackupBundle,
} from '../../packages/config/dist/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

function waitForEvent<T>(
  emitter: { once: (ev: string, fn: (arg: T) => void) => void },
  event: string,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`Timeout waiting for ${event}`)),
      timeoutMs,
    );
    emitter.once(event, (arg: T) => {
      clearTimeout(timer);
      resolvePromise(arg);
    });
  });
}

describe('P09-03 — Controlled performance & recovery validation (PERF-01..09, REC-09)', () => {
  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PERF-01 & PERF-02: measures process RSS delta and 3-repetition cold/warm authorized startup latency', async () => {
    const rssBeforeMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;
    const hostTotalGb = Math.round((totalmem() / (1024 * 1024 * 1024)) * 100) / 100;
    const hostFreeGb = Math.round((freemem() / (1024 * 1024 * 1024)) * 100) / 100;

    const startupDurationsMs: number[] = [];
    for (let rep = 0; rep < 3; rep += 1) {
      const start = performance.now();
      const authority = new VirtualOfficeAuthority();
      const server = await startVirtualOfficeRealtimeServer({
        authority,
        verifySessionToken(token) {
          return token === 'tok-bench' ? { userId: 'user-bench' } : null;
        },
      });
      startupDurationsMs.push(Math.round((performance.now() - start) * 100) / 100);
      await server.close();
    }

    const rssAfterMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;
    const startupP50Ms = percentile(startupDurationsMs, 50);
    const startupP95Ms = percentile(startupDurationsMs, 95);
    console.info(
      JSON.stringify({
        benchmark: 'P09-03/PERF-01-02',
        hostTotalGb,
        hostFreeGb,
        rssBeforeMb,
        rssAfterMb,
        startupRepsMs: startupDurationsMs,
        startupP50Ms,
        startupP95Ms,
      }),
    );
    expect(startupDurationsMs).toHaveLength(3);
    expect(startupP95Ms).toBeGreaterThanOrEqual(0);
    expect(startupP95Ms).toBeLessThan(3000);
    expect(rssBeforeMb).toBeGreaterThan(0);
    expect(rssAfterMb).toBeGreaterThan(0);
    expect(hostTotalGb).toBeGreaterThan(0);
    expect(hostFreeGb).toBeGreaterThanOrEqual(0);
  });

  it('PERF-03 & PERF-04: measures p50/p95/p99 realtime latency under 10-user concurrent office load (0 errors, 0 per-frame DB writes)', async () => {
    const authority = new VirtualOfficeAuthority();
    const tokens: Record<string, string> = { 'tok-owner': 'user-0' };
    for (let i = 1; i < 10; i += 1) {
      tokens[`tok-member-${i}`] = `user-${i}`;
    }

    const server: RunningVirtualOfficeServer = await startVirtualOfficeRealtimeServer({
      authority,
      verifySessionToken(token) {
        const userId = tokens[token];
        return userId ? { userId } : null;
      },
    });

    const clients: ReturnType<typeof connectOfficeMultiplayerClient>[] = [];
    try {
      authority.createOffice({
        officeId: 'office-p09-03-bench',
        templateId: 'studio-open-v1',
        hostUserId: 'user-0',
        hostDisplayName: 'Owner 0',
        hostAvatarPresetId: 'architect-slate',
      });
      const invite = authority.createInvite({
        officeId: 'office-p09-03-bench',
        actorUserId: 'user-0',
        allowedRole: 'member',
        maxUses: 9,
      });
      for (let i = 1; i < 10; i += 1) {
        authority.redeemInvite({
          officeId: 'office-p09-03-bench',
          inviteCode: invite.code,
          userId: `user-${i}`,
          displayName: `Member ${i}`,
          avatarPresetId: 'studio-emerald',
        });
      }

      const snapshots: Promise<unknown>[] = [];
      for (let i = 0; i < 10; i += 1) {
        const client = connectOfficeMultiplayerClient({
          serverUrl: server.url,
          officeId: 'office-p09-03-bench',
          token: i === 0 ? 'tok-owner' : `tok-member-${i}`,
          frameStore: new OfficeFrameStateStore(),
        });
        clients.push(client);
        snapshots.push(waitForEvent(client.socket, 'office:snapshot'));
      }
      await Promise.all(snapshots);

      const latenciesMs: number[] = [];
      let errors = 0;
      // 3 rounds x 10 concurrent users = 30 authoritative moves
      for (let round = 0; round < 3; round += 1) {
        await Promise.all(
          clients.map(async (client, idx) => {
            const start = performance.now();
            const targetX = 2 + ((idx + round) % 3);
            const targetY = 2 + (idx >= 5 ? 1 : 0);
            const ack = await client.moveTo(targetX, targetY);
            latenciesMs.push(performance.now() - start);
            if (!ack.accepted) errors += 1;
          }),
        );
      }

      const p50 = percentile(latenciesMs, 50);
      const p95 = percentile(latenciesMs, 95);
      const p99 = percentile(latenciesMs, 99);
      console.info(
        JSON.stringify({
          benchmark: 'P09-03/PERF-03-04',
          concurrentUsers: 10,
          totalMoves: latenciesMs.length,
          errors,
          p50Ms: p50,
          p95Ms: p95,
          p99Ms: p99,
          transientMovementDbWrites: authority.getWriteMetrics().transientMovementDbWrites,
        }),
      );

      expect(errors).toBe(0);
      expect(latenciesMs).toHaveLength(30);
      expect(p50).toBeGreaterThanOrEqual(0);
      expect(p95).toBeLessThan(2000);
      expect(p99).toBeLessThan(2000);
      expect(authority.getWriteMetrics().transientMovementDbWrites).toBe(0);
    } finally {
      for (const client of clients) {
        client.disconnect();
      }
      await server.close();
    }
  });

  it('PERF-05 & PERF-06: verifies adaptive 60/30/0 FPS render hysteresis and impaired-network gap/dedup recovery without unauthorized replay', () => {
    // 1. PERF-05 adaptive render budget
    const render = new AdaptiveRenderBudgetController({
      initialMode: 'desktop_60',
      stepDownStreak: 3,
      stepUpStreak: 4,
      stepDownFrameMs: 22,
      stepUpFrameMs: 14,
    });
    expect(render.getTargetFps()).toBe(60);
    for (let i = 0; i < 3; i += 1) {
      render.recordFrame(30);
    }
    expect(render.getTargetFps()).toBe(30);
    for (let i = 0; i < 4; i += 1) {
      render.recordFrame(10);
    }
    expect(render.getTargetFps()).toBe(60);
    render.setOffscreenPaused(true, 'engineering_focus');
    expect(render.getTargetFps()).toBe(0);
    render.setOffscreenPaused(false);
    expect(render.getTargetFps()).toBe(60);

    // 2. PERF-06 impaired network (dropped seq 2, duplicate seq 1, out-of-order seq 3 -> gap snapshot convergence)
    const outbox = new SelectiveSyncOutbox();
    const inbox = new SelectiveSyncInbox();
    const e1 = outbox.enqueue({
      eventId: 'p09-ev-1',
      scopeId: 'proj-p09-03',
      authorityEpoch: 1,
      sequence: 1,
      rawPayload: {
        projectId: 'proj-p09-03',
        aggregateId: 'task-1',
        taskState: 'running',
        revision: 1,
        summaryTitle: 'Benchmark run',
        updatedAt: '2026-12-07T14:40:00Z',
      },
    });
    const e2 = outbox.enqueue({
      eventId: 'p09-ev-2',
      scopeId: 'proj-p09-03',
      authorityEpoch: 1,
      sequence: 2,
      rawPayload: {
        projectId: 'proj-p09-03',
        aggregateId: 'task-1',
        taskState: 'in_review',
        revision: 2,
        summaryTitle: 'Benchmark run',
        updatedAt: '2026-12-07T14:40:01Z',
      },
    });
    const e3 = outbox.enqueue({
      eventId: 'p09-ev-3',
      scopeId: 'proj-p09-03',
      authorityEpoch: 1,
      sequence: 3,
      rawPayload: {
        projectId: 'proj-p09-03',
        aggregateId: 'task-1',
        taskState: 'completed',
        revision: 3,
        summaryTitle: 'Benchmark run',
        updatedAt: '2026-12-07T14:40:02Z',
      },
    });

    // Deliver e1, duplicate e1, drop e2, deliver e3 -> gap detected
    expect(inbox.applyIncomingEvent(e1).status).toBe('applied');
    expect(inbox.applyIncomingEvent(e1).status).toBe('idempotent_noop');
    const gapRes = inbox.applyIncomingEvent(e3);
    expect(gapRes.status).toBe('gap_snapshot_required');

    // Authorized snapshot converges state cleanly; late e2 is ignored as stale
    inbox.applyAuthorizedSnapshot({
      scopeId: 'proj-p09-03',
      authorityEpoch: 1,
      sequence: e3.sequence,
      projections: [e3.payload],
    });
    expect(inbox.applyIncomingEvent(e2).status).toBe('stale_epoch_or_sequence_rejected');
    expect(inbox.getProjection('proj-p09-03', 'task-1')?.taskState).toBe('completed');
  });

  it('REC-09: executes 3-repetition controlled backup & restore drill measuring real restoreDurationMs and SHA-256 coherence', () => {
    const srcDir = makeTempDir('p09-03-src-');
    writeFileSync(
      join(srcDir, 'local-pg-snapshot.sql'),
      `-- disposable fixture\n${'SELECT 1;\n'.repeat(200)}`,
    );
    writeFileSync(
      join(srcDir, 'runner-leases.json'),
      JSON.stringify({ epoch: 7, workspaceId: 'ws-p09-03' }),
    );
    mkdirSync(join(srcDir, 'checkpoints'), { recursive: true });
    writeFileSync(
      join(srcDir, 'checkpoints/cp-001.json'),
      JSON.stringify({ digest: 'sha256-fixture', status: 'committed' }),
    );

    const restoreDurationsMs: number[] = [];
    for (let rep = 0; rep < 3; rep += 1) {
      const backupDir = makeTempDir(`p09-03-bak-${rep}-`);
      const restoreDir = makeTempDir(`p09-03-res-${rep}-`);
      createVerifiedBackupBundle({
        sourceDir: srcDir,
        backupDir,
        relativeFiles: ['local-pg-snapshot.sql', 'runner-leases.json', 'checkpoints/cp-001.json'],
        revision: `p09-03-rep-${rep}`,
        authorityEpoch: 7,
      });
      const res = restoreAndVerifyBackupBundle({
        backupDir,
        restoreTargetDir: restoreDir,
      });
      expect(res.coherent).toBe(true);
      expect(res.verifiedFiles).toBe(3);
      expect(res.mismatches).toEqual([]);
      restoreDurationsMs.push(res.restoreDurationMs);
    }

    const restoreP50Ms = percentile(restoreDurationsMs, 50);
    const restoreP95Ms = percentile(restoreDurationsMs, 95);
    console.info(
      JSON.stringify({
        benchmark: 'P09-03/REC-09',
        repetitions: restoreDurationsMs.length,
        restoreDurationsMs,
        restoreP50Ms,
        restoreP95Ms,
      }),
    );
    expect(restoreDurationsMs).toHaveLength(3);
    expect(restoreP95Ms).toBeGreaterThanOrEqual(0);
  });
});
