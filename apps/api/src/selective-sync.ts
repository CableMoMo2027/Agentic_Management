import { createHash, randomUUID } from 'node:crypto';
import { SelectiveSyncMetadataPayloadSchema } from '@agentic-management/contracts';
import { ProblemException } from './problem.js';

export const ALLOWLISTED_SYNC_FIELDS = new Set<string>([
  'projectId',
  'aggregateId',
  'taskState',
  'revision',
  'summaryTitle',
  'updatedAt',
]);

const FORBIDDEN_PRIVATE_KEYS = new Set<string>([
  'sourceCode',
  'diffText',
  'worktreePath',
  'rawLogs',
  'privateMemory',
  'apiKey',
  'secret',
  'credentials',
  'env',
  'terminalOutput',
  'fileContent',
  'privateKey',
  'promptHistory',
]);

export interface AllowedStatusProjectionPayload {
  readonly projectId: string;
  readonly aggregateId: string;
  readonly taskState: string;
  readonly revision: number;
  readonly summaryTitle: string;
  readonly updatedAt: string;
}

export interface SyncOutboxEvent {
  readonly eventId: string;
  readonly scopeId: string;
  readonly streamPosition: number;
  readonly authorityEpoch: number;
  readonly sequence: number;
  readonly payload: AllowedStatusProjectionPayload;
  readonly eventDigest: string;
  publishedAt: string | null;
  retryCount: number;
  nextAttemptAtMs: number;
  deadLettered: boolean;
}

export interface AuthorityCursor {
  readonly epoch: number;
  readonly seq: number;
}

function compareAuthorityCursor(a: AuthorityCursor, b: AuthorityCursor): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  return a.seq - b.seq;
}

export interface StoredStatusProjection {
  readonly projectId: string;
  readonly aggregateId: string;
  readonly taskState: string;
  readonly revision: number;
  readonly summaryTitle: string;
  readonly updatedAt: string;
  readonly authorityEpoch: number;
  readonly sequence: number;
}

export type InboxApplyStatus =
  | 'applied'
  | 'idempotent_noop'
  | 'digest_conflict_security_alert'
  | 'stale_epoch_or_sequence_rejected'
  | 'gap_snapshot_required';

export interface InboxApplyResult {
  readonly status: InboxApplyStatus;
  readonly projection?: StoredStatusProjection;
  readonly expectedNextSequence?: number;
}

function canonicalDigest(value: unknown): string {
  const sortRecursive = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortRecursive);
    if (v !== null && typeof v === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = sortRecursive((v as Record<string, unknown>)[k]);
      }
      return sorted;
    }
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(sortRecursive(value)))
    .digest('hex');
}

function scanForForbiddenKeys(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = scanForForbiddenKeys(item);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_PRIVATE_KEYS.has(k)) {
      return k;
    }
    const nested = scanForForbiddenKeys(v);
    if (nested) return nested;
  }
  return null;
}

/**
 * Validates and extracts strictly allowlisted status projection fields.
 * Rejects any private engineering field (`403 PRIVATE_DATA_UPLOAD_FORBIDDEN`).
 */
export function validateAllowlistedSyncPayload(raw: unknown): AllowedStatusProjectionPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-sync-payload',
      title: 'Selective sync payload must be a JSON object',
      status: 400,
      category: 'permanent',
      code: 'INVALID_SYNC_PAYLOAD',
      retriable: false,
    });
  }

  const forbidden = scanForForbiddenKeys(raw);
  if (forbidden) {
    throw new ProblemException({
      type: 'urn:agentic:problem:private-data-upload-forbidden',
      title: `Forbidden private field '${forbidden}' rejected from cloud selective sync`,
      status: 403,
      category: 'security',
      code: 'PRIVATE_DATA_UPLOAD_FORBIDDEN',
      retriable: false,
    });
  }

  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!ALLOWLISTED_SYNC_FIELDS.has(key)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:disallowed-sync-field',
        title: `Disallowed sync field '${key}' is not in the selective sync allowlist`,
        status: 403,
        category: 'security',
        code: 'DISALLOWED_SYNC_FIELD',
        retriable: false,
      });
    }
  }

  const parsed = SelectiveSyncMetadataPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-sync-payload',
      title: 'Selective sync payload is missing or has invalid allowlisted metadata fields',
      status: 400,
      category: 'permanent',
      code: 'INVALID_SYNC_PAYLOAD',
      retriable: false,
    });
  }

  return parsed.data;
}

/**
 * Transactional selective-sync outbox (`P08-01`, `DATA_SYNC_PROTOCOL.md`).
 */
export class SelectiveSyncOutbox {
  private readonly rows: SyncOutboxEvent[] = [];
  private readonly streamPosByScope = new Map<string, number>();

  enqueue(input: {
    readonly eventId?: string;
    readonly scopeId: string;
    readonly authorityEpoch: number;
    readonly sequence: number;
    readonly rawPayload: Record<string, unknown>;
  }): SyncOutboxEvent {
    const payload = validateAllowlistedSyncPayload(input.rawPayload);
    const nextPos = (this.streamPosByScope.get(input.scopeId) ?? 0) + 1;
    this.streamPosByScope.set(input.scopeId, nextPos);

    const eventId = input.eventId ?? `sync-${randomUUID().slice(0, 8)}`;
    const eventDigest = canonicalDigest({
      scopeId: input.scopeId,
      authorityEpoch: input.authorityEpoch,
      sequence: input.sequence,
      payload,
    });

    const row: SyncOutboxEvent = {
      eventId,
      scopeId: input.scopeId,
      streamPosition: nextPos,
      authorityEpoch: input.authorityEpoch,
      sequence: input.sequence,
      payload,
      eventDigest,
      publishedAt: null,
      retryCount: 0,
      nextAttemptAtMs: 0,
      deadLettered: false,
    };
    this.rows.push(row);
    return row;
  }

  drainUnpublished(scopeId: string, nowMs = Date.now(), maxBatch = 50): readonly SyncOutboxEvent[] {
    return this.rows
      .filter(
        (r) =>
          r.scopeId === scopeId &&
          r.publishedAt === null &&
          !r.deadLettered &&
          r.nextAttemptAtMs <= nowMs,
      )
      .sort((a, b) => a.streamPosition - b.streamPosition)
      .slice(0, maxBatch);
  }

  ackPublished(eventId: string): boolean {
    const row = this.rows.find((r) => r.eventId === eventId);
    if (!row) return false;
    row.publishedAt = new Date().toISOString();
    return true;
  }

  recordPublishFailure(
    eventId: string,
    nowMs = Date.now(),
    baseBackoffMs = 500,
    maxRetries = 5,
  ): number {
    const row = this.rows.find((r) => r.eventId === eventId);
    if (!row) return 0;
    row.retryCount += 1;
    if (row.retryCount >= maxRetries) {
      row.deadLettered = true;
      row.nextAttemptAtMs = Number.POSITIVE_INFINITY;
      return row.retryCount;
    }
    row.nextAttemptAtMs = nowMs + Math.min(30_000, baseBackoffMs * 2 ** (row.retryCount - 1));
    return row.retryCount;
  }
}

/**
 * Transactional selective-sync inbox with `(scope_id, event_id)` deduplication, digest conflict
 * detection, monotonic `(authority_epoch, sequence)` upsert guard, gap/watermark snapshot convergence,
 * and immediate revocation enforcement (`P08-01`, `AC-11`, `REC-06`).
 */
export class SelectiveSyncInbox {
  private readonly dedupDigests = new Map<string, string>(); // `${scopeId}:${eventId}` -> digest
  private readonly projections = new Map<string, StoredStatusProjection>(); // `${projectId}:${aggregateId}`
  private readonly lastSeqByScope = new Map<string, { epoch: number; seq: number }>();
  private readonly minWatermarkByScope = new Map<string, { epoch: number; seq: number }>();
  private readonly revokedScopes = new Set<string>();

  revokeScope(scopeId: string): void {
    this.revokedScopes.add(scopeId);
  }

  isScopeRevoked(scopeId: string): boolean {
    return this.revokedScopes.has(scopeId);
  }

  /**
   * Prunes old dedup entries while advancing the minimum accepted watermark so pruned events
   * return `410 Gone` (snapshot required) rather than slipping past deduplication.
   */
  advanceRetentionWatermark(scopeId: string, epoch: number, minSequence: number): void {
    this.minWatermarkByScope.set(scopeId, { epoch, seq: minSequence });
  }

  applyIncomingEvent(event: SyncOutboxEvent): InboxApplyResult {
    if (this.revokedScopes.has(event.scopeId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:sync-grant-revoked',
        title: `Sync grant for scope '${event.scopeId}' has been revoked; replay stopped`,
        status: 403,
        category: 'security',
        code: 'SYNC_GRANT_REVOKED',
        retriable: false,
      });
    }

    // Re-validate allowlisted payload on recipient side (defense in depth)
    validateAllowlistedSyncPayload(event.payload);

    const incomingCursor: AuthorityCursor = { epoch: event.authorityEpoch, seq: event.sequence };
    const watermark = this.minWatermarkByScope.get(event.scopeId);
    if (watermark && compareAuthorityCursor(incomingCursor, watermark) < 0) {
      throw new ProblemException({
        type: 'urn:agentic:problem:sync-watermark-pruned',
        title: `Event sequence ${event.sequence} is older than pruned retention watermark ${watermark.seq}; request snapshot`,
        status: 410,
        category: 'permanent',
        code: 'SYNC_WATERMARK_PRUNED',
        retriable: false,
      });
    }

    // 1. Atomic inbox_dedup check: identical digest -> no-op; changed digest -> security conflict!
    const dedupKey = `${event.scopeId}:${event.eventId}`;
    const priorDigest = this.dedupDigests.get(dedupKey);
    if (priorDigest !== undefined) {
      if (priorDigest === event.eventDigest) {
        return { status: 'idempotent_noop' };
      }
      return { status: 'digest_conflict_security_alert' };
    }

    // 2. Check sequence gap within the same authority epoch
    const scopeCursor = this.lastSeqByScope.get(event.scopeId);
    if (scopeCursor) {
      if (event.authorityEpoch < scopeCursor.epoch) {
        return { status: 'stale_epoch_or_sequence_rejected' };
      }
      if (event.authorityEpoch === scopeCursor.epoch && event.sequence > scopeCursor.seq + 1) {
        return {
          status: 'gap_snapshot_required',
          expectedNextSequence: scopeCursor.seq + 1,
        };
      }
    }

    // 3. Monotonic upsert guard per (project_id, aggregate_id)
    const projKey = `${event.payload.projectId}:${event.payload.aggregateId}`;
    const existing = this.projections.get(projKey);
    if (
      existing &&
      compareAuthorityCursor(incomingCursor, {
        epoch: existing.authorityEpoch,
        seq: existing.sequence,
      }) <= 0
    ) {
      return { status: 'stale_epoch_or_sequence_rejected' };
    }

    const updated: StoredStatusProjection = {
      ...event.payload,
      authorityEpoch: event.authorityEpoch,
      sequence: event.sequence,
    };
    this.dedupDigests.set(dedupKey, event.eventDigest);
    this.projections.set(projKey, updated);

    if (!scopeCursor || compareAuthorityCursor(incomingCursor, scopeCursor) > 0) {
      this.lastSeqByScope.set(event.scopeId, incomingCursor);
    }

    return { status: 'applied', projection: updated };
  }

  applyAuthorizedSnapshot(input: {
    readonly scopeId: string;
    readonly authorityEpoch: number;
    readonly sequence: number;
    readonly projections: readonly AllowedStatusProjectionPayload[];
  }): void {
    if (this.revokedScopes.has(input.scopeId)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:sync-grant-revoked',
        title: `Sync grant for scope '${input.scopeId}' has been revoked`,
        status: 403,
        category: 'security',
        code: 'SYNC_GRANT_REVOKED',
        retriable: false,
      });
    }

    const snapshotCursor: AuthorityCursor = { epoch: input.authorityEpoch, seq: input.sequence };
    for (const raw of input.projections) {
      const safe = validateAllowlistedSyncPayload(raw);
      const key = `${safe.projectId}:${safe.aggregateId}`;
      const existing = this.projections.get(key);
      if (
        !existing ||
        compareAuthorityCursor(snapshotCursor, {
          epoch: existing.authorityEpoch,
          seq: existing.sequence,
        }) >= 0
      ) {
        this.projections.set(key, {
          ...safe,
          authorityEpoch: input.authorityEpoch,
          sequence: input.sequence,
        });
      }
    }

    const currentCursor = this.lastSeqByScope.get(input.scopeId);
    if (!currentCursor || compareAuthorityCursor(snapshotCursor, currentCursor) > 0) {
      this.lastSeqByScope.set(input.scopeId, snapshotCursor);
    }
  }

  getProjection(projectId: string, aggregateId: string): StoredStatusProjection | null {
    return this.projections.get(`${projectId}:${aggregateId}`) ?? null;
  }
}

export interface AuthorityLeaseHistoryRow {
  readonly epoch: number;
  readonly kind: 'host' | 'runner';
  readonly ownerId: string;
  readonly transferredAt: string;
  readonly reason: string;
}

/**
 * Resilient single-host & single-runner authority controller (`P08-01`, `REC-11`).
 *
 * - Host transfer and runner transfer are independent.
 * - Zero automatic failover (`autoFailoverEnabled: false`).
 * - Lease history is append-only (never deletes `runner_leases` rows).
 * - Post-restore epoch bump raises epoch strictly above `max(localEpoch, cloudKnownEpoch)`
 *   only with explicit Owner confirmation.
 */
export class ResilientAuthorityController {
  readonly autoFailoverEnabled = false as const;
  readonly hostAndRunnerTransferIndependent = true as const;

  private hostOwnerId: string;
  private runnerOwnerId: string;
  private runnerAuthorityId: string;
  private hostAuthorityEpoch: number;
  private runnerAuthorityEpoch: number;
  private readonly leaseHistory: AuthorityLeaseHistoryRow[] = [];

  constructor(input: {
    readonly hostOwnerId: string;
    readonly runnerAuthorityId: string;
    readonly runnerOwnerId?: string;
    readonly initialEpoch?: number;
  }) {
    this.hostOwnerId = input.hostOwnerId;
    this.runnerOwnerId = input.runnerOwnerId ?? input.hostOwnerId;
    this.runnerAuthorityId = input.runnerAuthorityId;
    const initial = input.initialEpoch ?? 1;
    this.hostAuthorityEpoch = initial;
    this.runnerAuthorityEpoch = initial;
    const now = new Date().toISOString();
    this.leaseHistory.push(
      {
        epoch: this.hostAuthorityEpoch,
        kind: 'host',
        ownerId: this.hostOwnerId,
        transferredAt: now,
        reason: 'initial',
      },
      {
        epoch: this.runnerAuthorityEpoch,
        kind: 'runner',
        ownerId: this.runnerAuthorityId,
        transferredAt: now,
        reason: 'initial',
      },
    );
  }

  private assertAuthorizedTransfer(
    explicitAuthorization: boolean,
    actorUserId: string,
    expectedOwnerId: string,
    title: string,
  ): void {
    if (!explicitAuthorization || actorUserId !== expectedOwnerId) {
      throw new ProblemException({
        type: 'urn:agentic:problem:authority-transfer-denied',
        title,
        status: 403,
        category: 'security',
        code: 'AUTHORITY_TRANSFER_DENIED',
        retriable: false,
      });
    }
  }

  transferHostAuthority(input: {
    readonly actorUserId: string;
    readonly newHostOwnerId: string;
    readonly explicitAuthorization: boolean;
  }): number {
    this.assertAuthorizedTransfer(
      input.explicitAuthorization,
      input.actorUserId,
      this.hostOwnerId,
      'Explicit authorization from current host is required; no automatic failover allowed',
    );
    this.hostAuthorityEpoch += 1;
    this.hostOwnerId = input.newHostOwnerId;
    this.leaseHistory.push({
      epoch: this.hostAuthorityEpoch,
      kind: 'host',
      ownerId: this.hostOwnerId,
      transferredAt: new Date().toISOString(),
      reason: 'explicit_host_transfer',
    });
    return this.hostAuthorityEpoch;
  }

  transferRunnerAuthority(input: {
    readonly actorUserId: string;
    readonly newRunnerAuthorityId: string;
    readonly newRunnerOwnerId?: string;
    readonly explicitAuthorization: boolean;
  }): number {
    this.assertAuthorizedTransfer(
      input.explicitAuthorization,
      input.actorUserId,
      this.runnerOwnerId,
      'Explicit authorization from current runner owner is required to transfer runner authority',
    );
    this.runnerAuthorityEpoch += 1;
    this.runnerAuthorityId = input.newRunnerAuthorityId;
    if (input.newRunnerOwnerId) {
      this.runnerOwnerId = input.newRunnerOwnerId;
    }
    this.leaseHistory.push({
      epoch: this.runnerAuthorityEpoch,
      kind: 'runner',
      ownerId: this.runnerAuthorityId,
      transferredAt: new Date().toISOString(),
      reason: 'explicit_runner_transfer',
    });
    return this.runnerAuthorityEpoch;
  }

  /**
   * REC-11: Post-restore epoch bump strictly above `max(localEpoch, cloudKnownEpoch)`
   * after explicit Owner confirmation, flagging divergent tasks `blocked`.
   */
  bumpEpochAfterRestore(input: {
    readonly localEpoch: number;
    readonly cloudKnownEpoch: number;
    readonly ownerConfirmed: boolean;
    readonly divergentTaskIds: readonly string[];
  }): {
    readonly newAuthorityEpoch: number;
    readonly flaggedBlockedTaskIds: readonly string[];
  } {
    if (!input.ownerConfirmed) {
      throw new ProblemException({
        type: 'urn:agentic:problem:restore-epoch-bump-unconfirmed',
        title: 'Owner confirmation is required to bump authority epoch after DB restore',
        status: 403,
        category: 'security',
        code: 'OWNER_CONFIRMATION_REQUIRED',
        retriable: false,
      });
    }
    const nextEpoch =
      Math.max(this.runnerAuthorityEpoch, input.localEpoch, input.cloudKnownEpoch) + 1;
    this.runnerAuthorityEpoch = nextEpoch;
    this.leaseHistory.push({
      epoch: nextEpoch,
      kind: 'runner',
      ownerId: this.runnerAuthorityId,
      transferredAt: new Date().toISOString(),
      reason: 'post_restore_epoch_bump',
    });
    return {
      newAuthorityEpoch: nextEpoch,
      flaggedBlockedTaskIds: [...input.divergentTaskIds],
    };
  }

  getState(): {
    readonly hostOwnerId: string;
    readonly runnerOwnerId: string;
    readonly runnerAuthorityId: string;
    readonly hostAuthorityEpoch: number;
    readonly runnerAuthorityEpoch: number;
    readonly authorityEpoch: number;
    readonly leaseHistoryCount: number;
  } {
    return {
      hostOwnerId: this.hostOwnerId,
      runnerOwnerId: this.runnerOwnerId,
      runnerAuthorityId: this.runnerAuthorityId,
      hostAuthorityEpoch: this.hostAuthorityEpoch,
      runnerAuthorityEpoch: this.runnerAuthorityEpoch,
      authorityEpoch: this.runnerAuthorityEpoch,
      leaseHistoryCount: this.leaseHistory.length,
    };
  }
}
