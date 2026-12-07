import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import {
  type AccountLinkChallenge,
  AccountLinkChallengeSchema,
  SelectiveSyncMetadataPayloadSchema,
  type SignedAccountLinkProof,
  SignedAccountLinkProofSchema,
  UuidSchema,
} from '@agentic-management/contracts';
import {
  createEngDb,
  type createPgPool,
  type DbActorContext,
  type EngDatabase,
  type EngTransaction,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import { type Logger, redactUnknown } from '@agentic-management/observability';
import { ProblemException } from './problem.js';
import {
  type AllowedStatusProjectionPayload,
  type InboxApplyStatus,
  type StoredStatusProjection,
  validateAllowlistedSyncPayload,
} from './selective-sync.js';

export type PgPool = ReturnType<typeof createPgPool>;

export type AccountLinkProofAlgorithm = 'ed25519' | 'hmac-sha256';

export interface ScopeRevokedEvent {
  readonly eventType: 'office.membership.changed';
  readonly scopeId: string;
  readonly reason: string;
  readonly revokedBy: string;
  readonly revokedAt: string;
  readonly officeId?: string;
  readonly targetProfileId?: string;
  readonly liveKitRoomName?: string;
}

export type ScopeRevocationHook = (event: ScopeRevokedEvent) => void | Promise<void>;

export interface SelectiveSyncPgStoreOptions {
  readonly pool?: PgPool;
  readonly db?: EngDatabase;
  readonly defaultActor?: DbActorContext;
  readonly logger?: Logger;
  readonly onScopeRevoked?: ScopeRevocationHook;
  readonly maxPublishRetries?: number;
  readonly baseRetryBackoffMs?: number;
  readonly maxRetryBackoffMs?: number;
}

export interface PgAggregateState {
  readonly projectId: string;
  readonly aggregateId: string;
  readonly scopeId: string;
  readonly taskState: string;
  readonly revision: number;
  readonly stateVersion: number;
  readonly authorityEpoch: number;
  readonly sequence: number;
  readonly summaryTitle: string;
  readonly updatedAt: string;
  readonly lastCommitXid: string;
}

export interface PgSyncOutboxEvent {
  readonly eventId: string;
  readonly scopeId: string;
  readonly streamPosition: number;
  readonly commitXid: string;
  readonly authorityEpoch: number;
  readonly sequence: number;
  readonly payload: AllowedStatusProjectionPayload;
  readonly eventDigest: string;
  readonly publishedAt: string | null;
  readonly retryCount: number;
  readonly nextAttemptAt: string | null;
  readonly deadLettered: boolean;
  readonly lastErrorCode: string | null;
}

export interface CommitStateAndOutboxInput {
  readonly eventId?: string;
  readonly scopeId: string;
  readonly authorityEpoch: number;
  readonly sequence: number;
  readonly expectedRevision?: number;
  readonly rawPayload: Record<string, unknown>;
  /**
   * Optional transactional hook executed inside the SAME PostgreSQL transaction
   * after state & outbox writes and before COMMIT. Throwing aborts the entire transaction.
   */
  readonly beforeCommit?: (tx: EngTransaction) => Promise<void>;
}

export interface CommitStateAndOutboxResult {
  readonly state: PgAggregateState;
  readonly outboxEvent: PgSyncOutboxEvent;
}

export interface PgIncomingSyncEvent {
  readonly eventId: string;
  readonly scopeId: string;
  readonly authorityEpoch: number;
  readonly sequence: number;
  readonly payload: unknown;
  readonly eventDigest: string;
}

export interface PgInboxApplyResult {
  readonly status: InboxApplyStatus;
  readonly projection?: StoredStatusProjection;
  readonly expectedNextSequence?: number;
  readonly securityAlertId?: string;
}

export interface PgSecurityAlertRecord {
  readonly id: string;
  readonly scopeId: string;
  readonly eventId: string;
  readonly alertKind: string;
  readonly expectedDigest: string;
  readonly receivedDigest: string;
  readonly createdAt: string;
}

export interface PgLinkedIdentityRecord {
  readonly id: string;
  readonly jti: string;
  readonly cloudProfileId: string;
  readonly cloudIssuer: string;
  readonly localPrincipalId: string;
  readonly localIssuer: string;
  readonly devicePublicKeyPem: string;
  readonly proofAlgorithm: AccountLinkProofAlgorithm;
  readonly linkedAt: string;
}

export interface PgAuthorityLeaseState {
  readonly scopeId: string;
  readonly hostOwnerId: string;
  readonly hostAuthorityId: string;
  readonly hostAuthorityEpoch: number;
  readonly hostLeaseExpiresAt: string;
  readonly runnerOwnerId: string;
  readonly runnerAuthorityId: string;
  readonly runnerAuthorityEpoch: number;
  readonly runnerLeaseExpiresAt: string;
  readonly autoFailoverEnabled: false;
  readonly hostAndRunnerTransferIndependent: true;
  readonly leaseHistoryCount: number;
}

export interface PgLeaseHistoryEntry {
  readonly id: string;
  readonly scopeId: string;
  readonly leaseKind: 'host' | 'runner';
  readonly epoch: number;
  readonly ownerId: string;
  readonly authorityId: string;
  readonly reason: string;
  readonly transferredAt: string;
}

const DEFAULT_SYSTEM_ACTOR: DbActorContext = {
  principalId: '00000000-0000-4000-8000-000000000001',
  issuer: 'urn:agentic:local:selective-sync',
};

const VALID_PG_ROLE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const DEFAULT_MAX_PUBLISH_RETRIES = 5;
const DEFAULT_BASE_RETRY_BACKOFF_MS = 500;
const DEFAULT_MAX_RETRY_BACKOFF_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 300_000;
const MAX_LINK_TTL_SECONDS = 600;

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

function buildLinkSigningMessage(parts: {
  readonly jti: string;
  readonly linkNonce: string;
  readonly localPrincipalId: string;
  readonly localIssuer: string;
  readonly devicePublicKeyPem: string;
}): Buffer {
  return Buffer.from(
    `${parts.jti}:${parts.linkNonce}:${parts.localPrincipalId}:${parts.localIssuer}:${parts.devicePublicKeyPem}`,
    'utf8',
  );
}

/**
 * Local-side Ed25519 challenge-response signer (wire-compatible with `cloud-admission.ts`).
 */
export function signAccountLinkProofEd25519(
  challenge: AccountLinkChallenge,
  local: {
    readonly localPrincipalId: string;
    readonly localIssuer: string;
    readonly devicePublicKeyPem: string;
    readonly devicePrivateKeyPem: string;
  },
): SignedAccountLinkProof {
  const validatedChallenge = AccountLinkChallengeSchema.parse(challenge);
  const message = buildLinkSigningMessage({
    jti: validatedChallenge.jti,
    linkNonce: validatedChallenge.linkNonce,
    localPrincipalId: local.localPrincipalId,
    localIssuer: local.localIssuer,
    devicePublicKeyPem: local.devicePublicKeyPem,
  });
  const signature = sign(null, message, local.devicePrivateKeyPem).toString('base64url');
  return SignedAccountLinkProofSchema.parse({
    jti: validatedChallenge.jti,
    linkNonce: validatedChallenge.linkNonce,
    localPrincipalId: local.localPrincipalId,
    localIssuer: local.localIssuer,
    devicePublicKeyPem: local.devicePublicKeyPem,
    signature,
  });
}

/**
 * Local-side HMAC-SHA256 challenge-response signer for symmetric link-proof environments.
 */
export function signAccountLinkProofHmac(
  challenge: AccountLinkChallenge,
  local: {
    readonly localPrincipalId: string;
    readonly localIssuer: string;
    readonly devicePublicKeyPem: string;
    readonly hmacSecret: Uint8Array | Buffer;
  },
): SignedAccountLinkProof {
  if (local.hmacSecret.byteLength < 16) {
    throw new ProblemException({
      type: 'urn:agentic:problem:weak-link-hmac-secret',
      title: 'HMAC secret for account link proof must be at least 16 bytes',
      status: 400,
      category: 'security',
      code: 'WEAK_LINK_HMAC_SECRET',
      retriable: false,
    });
  }
  const validatedChallenge = AccountLinkChallengeSchema.parse(challenge);
  const message = buildLinkSigningMessage({
    jti: validatedChallenge.jti,
    linkNonce: validatedChallenge.linkNonce,
    localPrincipalId: local.localPrincipalId,
    localIssuer: local.localIssuer,
    devicePublicKeyPem: local.devicePublicKeyPem,
  });
  const signature = createHmac('sha256', local.hmacSecret).update(message).digest('base64url');
  return SignedAccountLinkProofSchema.parse({
    jti: validatedChallenge.jti,
    linkNonce: validatedChallenge.linkNonce,
    localPrincipalId: local.localPrincipalId,
    localIssuer: local.localIssuer,
    devicePublicKeyPem: local.devicePublicKeyPem,
    signature,
  });
}

function toSafeInteger(raw: unknown, fieldName: string): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-db-integer',
      title: `Database integer column '${fieldName}' is outside safe integer range`,
      status: 500,
      category: 'permanent',
      code: 'INVALID_DB_INTEGER',
      retriable: false,
    });
  }
  return num;
}

function toIsoString(raw: unknown): string {
  if (raw instanceof Date) {
    return raw.toISOString();
  }
  return String(raw);
}

function toNullableIsoString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return toIsoString(raw);
}

function assertNonEmptyString(value: unknown, fieldName: string, maxLen = 256): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLen) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-sync-input',
      title: `Field '${fieldName}' must be a non-empty string up to ${maxLen} characters`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_SYNC_INPUT',
      retriable: false,
    });
  }
  return value;
}

function assertPositiveInt(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-sync-input',
      title: `Field '${fieldName}' must be a positive integer`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_SYNC_INPUT',
      retriable: false,
    });
  }
  return value;
}

function assertNonNegativeInt(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-sync-input',
      title: `Field '${fieldName}' must be a non-negative integer`,
      status: 400,
      category: 'permanent',
      code: 'INVALID_SYNC_INPUT',
      retriable: false,
    });
  }
  return value;
}

function compareCursor(aEpoch: number, aSeq: number, bEpoch: number, bSeq: number): number {
  if (aEpoch !== bEpoch) return aEpoch - bEpoch;
  return aSeq - bSeq;
}

function parseStoredPayload(raw: unknown): AllowedStatusProjectionPayload {
  const obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  return SelectiveSyncMetadataPayloadSchema.parse(obj);
}

function mapOutboxRow(row: Record<string, unknown>): PgSyncOutboxEvent {
  return {
    eventId: String(row.event_id),
    scopeId: String(row.scope_id),
    streamPosition: toSafeInteger(row.stream_position, 'stream_position'),
    commitXid: String(row.commit_xid),
    authorityEpoch: toSafeInteger(row.authority_epoch, 'authority_epoch'),
    sequence: toSafeInteger(row.sequence, 'sequence'),
    payload: parseStoredPayload(row.payload),
    eventDigest: String(row.event_digest),
    publishedAt: toNullableIsoString(row.published_at),
    retryCount: toSafeInteger(row.retry_count, 'retry_count'),
    nextAttemptAt: toNullableIsoString(row.next_attempt_at),
    deadLettered: Boolean(row.dead_lettered),
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
  };
}

function mapAggregateStateRow(row: Record<string, unknown>): PgAggregateState {
  return {
    projectId: String(row.project_id),
    aggregateId: String(row.aggregate_id),
    scopeId: String(row.scope_id),
    taskState: String(row.task_state),
    revision: toSafeInteger(row.revision, 'revision'),
    stateVersion: toSafeInteger(row.state_version, 'state_version'),
    authorityEpoch: toSafeInteger(row.authority_epoch, 'authority_epoch'),
    sequence: toSafeInteger(row.sequence, 'sequence'),
    summaryTitle: String(row.summary_title),
    updatedAt: toIsoString(row.updated_at),
    lastCommitXid: String(row.last_commit_xid),
  };
}

function mapProjectionRow(row: Record<string, unknown>): StoredStatusProjection {
  return {
    projectId: String(row.project_id),
    aggregateId: String(row.aggregate_id),
    taskState: String(row.task_state),
    revision: toSafeInteger(row.revision, 'revision'),
    summaryTitle: String(row.summary_title),
    updatedAt: String(row.updated_at),
    authorityEpoch: toSafeInteger(row.authority_epoch, 'authority_epoch'),
    sequence: toSafeInteger(row.sequence, 'sequence'),
  };
}

function mapLinkedIdentityRow(row: Record<string, unknown>): PgLinkedIdentityRecord {
  const alg = String(row.proof_algorithm);
  if (alg !== 'ed25519' && alg !== 'hmac-sha256') {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-link-algorithm',
      title: 'Unexpected proof algorithm stored in linked_identities',
      status: 500,
      category: 'permanent',
      code: 'INVALID_LINK_ALGORITHM',
      retriable: false,
    });
  }
  return {
    id: String(row.id),
    jti: String(row.jti),
    cloudProfileId: String(row.cloud_profile_id),
    cloudIssuer: String(row.cloud_issuer),
    localPrincipalId: String(row.local_principal_id),
    localIssuer: String(row.local_issuer),
    devicePublicKeyPem: String(row.device_public_key_pem),
    proofAlgorithm: alg,
    linkedAt: toIsoString(row.linked_at),
  };
}

/**
 * Tier 3 PostgreSQL-backed Selective Sync & Cryptographic Identity Linking store (`P08-01`).
 *
 * Guarantees:
 * 1. Atomic state + outbox commit in ONE PostgreSQL transaction capturing `txid_current()`
 *    (`commit_xid`) and strictly monotonic per-scope `stream_position`.
 * 2. MVCC-safe unpublished outbox drain (`commit_xid < txid_snapshot_xmin(txid_current_snapshot())`)
 *    with bounded exponential backoff & dead-letter protection.
 * 3. Durable inbox deduplication `(scope_id, event_id, event_digest)`, digest conflict security
 *    alerts, retention watermark pruning (`410 Gone`), and monotonic `(authority_epoch, sequence)`
 *    upsert guard surviving process restart.
 * 4. Cryptographic Local <-> Cloud identity linking with durable single-use `link_nonce` (`jti`),
 *    separate issuer enforcement, and Ed25519 or HMAC-SHA256 verification.
 * 5. Durable independent host & runner lease persistence (append-only history, never deletes
 *    lease rows, zero automatic failover) and scope revocation hook (`onScopeRevoked`).
 */
export class SelectiveSyncPgStore {
  readonly autoFailoverEnabled = false as const;
  readonly hostAndRunnerTransferIndependent = true as const;

  private readonly db: EngDatabase;
  private readonly defaultActor: DbActorContext;
  private readonly logger: Logger | undefined;
  private readonly onScopeRevoked: ScopeRevocationHook | undefined;
  private readonly maxPublishRetries: number;
  private readonly baseRetryBackoffMs: number;
  private readonly maxRetryBackoffMs: number;

  constructor(options: SelectiveSyncPgStoreOptions) {
    if (options.db) {
      this.db = options.db;
    } else if (options.pool) {
      this.db = createEngDb(options.pool);
    } else {
      throw new ProblemException({
        type: 'urn:agentic:problem:missing-db-connection',
        title: 'SelectiveSyncPgStore requires either a PostgreSQL pool or EngDatabase instance',
        status: 500,
        category: 'permanent',
        code: 'MISSING_DB_CONNECTION',
        retriable: false,
      });
    }

    this.defaultActor = options.defaultActor ?? DEFAULT_SYSTEM_ACTOR;
    this.validateActor(this.defaultActor);
    this.logger = options.logger;
    this.onScopeRevoked = options.onScopeRevoked;
    this.maxPublishRetries = assertPositiveInt(
      options.maxPublishRetries ?? DEFAULT_MAX_PUBLISH_RETRIES,
      'maxPublishRetries',
    );
    this.baseRetryBackoffMs = assertPositiveInt(
      options.baseRetryBackoffMs ?? DEFAULT_BASE_RETRY_BACKOFF_MS,
      'baseRetryBackoffMs',
    );
    this.maxRetryBackoffMs = assertPositiveInt(
      options.maxRetryBackoffMs ?? DEFAULT_MAX_RETRY_BACKOFF_MS,
      'maxRetryBackoffMs',
    );
  }

  private validateActor(actor: DbActorContext): DbActorContext {
    const parsedId = UuidSchema.safeParse(actor.principalId);
    if (!parsedId.success || typeof actor.issuer !== 'string' || actor.issuer.trim().length === 0) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-actor-context',
        title: 'Actor context requires a valid UUID principalId and non-empty issuer',
        status: 400,
        category: 'security',
        code: 'INVALID_ACTOR_CONTEXT',
        retriable: false,
      });
    }
    return actor;
  }

  private resolveActor(actor?: DbActorContext): DbActorContext {
    return actor ? this.validateActor(actor) : this.defaultActor;
  }

  private logInfo(event: string, details: Record<string, unknown>): void {
    this.logger?.info(redactUnknown({ event, ...details }) as Record<string, unknown>);
  }

  private logWarn(event: string, details: Record<string, unknown>): void {
    this.logger?.warn(redactUnknown({ event, ...details }) as Record<string, unknown>);
  }

  /**
   * Idempotently creates the `selective_sync` PostgreSQL schema, tables, constraints, and indexes.
   * Optionally grants least-privilege runtime access (explicitly revoking DELETE on lease tables).
   */
  async ensureSchema(options?: { readonly runtimeRole?: string }): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`create schema if not exists selective_sync`);

      await tx.execute(sql`
        create table if not exists selective_sync.scope_streams (
          scope_id text primary key,
          last_stream_position bigint not null default 0 check (last_stream_position >= 0),
          last_inbox_epoch bigint check (last_inbox_epoch is null or last_inbox_epoch > 0),
          last_inbox_sequence bigint check (last_inbox_sequence is null or last_inbox_sequence >= 0),
          min_watermark_epoch bigint check (min_watermark_epoch is null or min_watermark_epoch > 0),
          min_watermark_sequence bigint check (min_watermark_sequence is null or min_watermark_sequence >= 0),
          revoked_at timestamptz,
          revocation_reason text,
          revoked_by text,
          updated_at timestamptz not null default now()
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.aggregate_states (
          project_id text not null,
          aggregate_id text not null,
          scope_id text not null,
          task_state text not null,
          revision bigint not null check (revision >= 0),
          state_version bigint not null default 1 check (state_version >= 1),
          authority_epoch bigint not null check (authority_epoch > 0),
          sequence bigint not null check (sequence >= 0),
          summary_title text not null,
          updated_at timestamptz not null,
          last_commit_xid bigint not null check (last_commit_xid > 0),
          primary key (project_id, aggregate_id)
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.outbox (
          event_id text primary key,
          scope_id text not null,
          stream_position bigint not null check (stream_position > 0),
          commit_xid bigint not null check (commit_xid > 0),
          authority_epoch bigint not null check (authority_epoch > 0),
          sequence bigint not null check (sequence >= 0),
          project_id text not null,
          aggregate_id text not null,
          payload jsonb not null check (jsonb_typeof(payload) = 'object'),
          event_digest text not null,
          published_at timestamptz,
          retry_count integer not null default 0 check (retry_count >= 0),
          next_attempt_at timestamptz,
          dead_lettered boolean not null default false,
          last_error_code text,
          created_at timestamptz not null default now(),
          unique (scope_id, stream_position),
          unique (scope_id, project_id, aggregate_id, authority_epoch, sequence)
        )
      `);

      await tx.execute(sql`
        create index if not exists selective_sync_outbox_unpublished_idx
        on selective_sync.outbox (scope_id, stream_position)
        where published_at is null and dead_lettered = false
      `);

      await tx.execute(sql`
        create index if not exists selective_sync_outbox_scope_stream_idx
        on selective_sync.outbox (scope_id, stream_position)
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.inbox_dedup (
          scope_id text not null,
          event_id text not null,
          authority_epoch bigint not null check (authority_epoch > 0),
          sequence bigint not null check (sequence >= 0),
          event_digest text not null,
          received_at timestamptz not null default now(),
          primary key (scope_id, event_id)
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.status_projections (
          project_id text not null,
          aggregate_id text not null,
          scope_id text not null,
          task_state text not null,
          revision bigint not null check (revision >= 0),
          summary_title text not null,
          updated_at text not null,
          authority_epoch bigint not null check (authority_epoch > 0),
          sequence bigint not null check (sequence >= 0),
          persisted_at timestamptz not null default now(),
          primary key (project_id, aggregate_id)
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.security_alerts (
          id uuid primary key,
          scope_id text not null,
          event_id text not null,
          alert_kind text not null,
          expected_digest text not null,
          received_digest text not null,
          created_at timestamptz not null default now()
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.account_link_challenges (
          jti uuid primary key,
          link_nonce text not null,
          cloud_profile_id uuid not null,
          cloud_issuer text not null,
          expires_at_epoch bigint not null check (expires_at_epoch > 0),
          consumed_at timestamptz,
          created_at timestamptz not null default now()
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.linked_identities (
          id uuid primary key,
          jti uuid not null unique references selective_sync.account_link_challenges(jti),
          cloud_profile_id uuid not null,
          cloud_issuer text not null,
          local_principal_id uuid not null,
          local_issuer text not null,
          device_public_key_pem text not null,
          proof_algorithm text not null check (proof_algorithm in ('ed25519', 'hmac-sha256')),
          linked_at timestamptz not null default now(),
          revoked_at timestamptz,
          unique (cloud_issuer, cloud_profile_id, local_issuer, local_principal_id, device_public_key_pem)
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.runner_leases (
          scope_id text not null,
          lease_kind text not null check (lease_kind in ('host', 'runner')),
          owner_id text not null,
          authority_id text not null,
          epoch bigint not null check (epoch > 0),
          expires_at timestamptz not null,
          auto_failover_enabled boolean not null default false check (auto_failover_enabled = false),
          updated_at timestamptz not null default now(),
          created_at timestamptz not null default now(),
          primary key (scope_id, lease_kind)
        )
      `);

      await tx.execute(sql`
        create table if not exists selective_sync.runner_lease_history (
          id uuid primary key,
          scope_id text not null,
          lease_kind text not null check (lease_kind in ('host', 'runner')),
          epoch bigint not null check (epoch > 0),
          owner_id text not null,
          authority_id text not null,
          reason text not null,
          transferred_at timestamptz not null default now(),
          unique (scope_id, lease_kind, epoch)
        )
      `);

      if (options?.runtimeRole) {
        if (!VALID_PG_ROLE_IDENTIFIER.test(options.runtimeRole)) {
          throw new ProblemException({
            type: 'urn:agentic:problem:invalid-runtime-role',
            title: 'Runtime role identifier contains disallowed characters',
            status: 400,
            category: 'security',
            code: 'INVALID_RUNTIME_ROLE',
            retriable: false,
          });
        }
        const roleId = sql.raw(options.runtimeRole);
        await tx.execute(sql`grant usage on schema selective_sync to ${roleId}`);
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.scope_streams to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.aggregate_states to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.outbox to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, delete on table selective_sync.inbox_dedup to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.status_projections to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert on table selective_sync.security_alerts to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.account_link_challenges to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.linked_identities to ${roleId}`,
        );
        await tx.execute(
          sql`grant select, insert, update on table selective_sync.runner_leases to ${roleId}`,
        );
        await tx.execute(sql`revoke delete on table selective_sync.runner_leases from ${roleId}`);
        await tx.execute(
          sql`grant select, insert on table selective_sync.runner_lease_history to ${roleId}`,
        );
        await tx.execute(
          sql`revoke update, delete on table selective_sync.runner_lease_history from ${roleId}`,
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Atomic state + outbox commit & MVCC-safe unpublished drain
  // ---------------------------------------------------------------------------

  /**
   * Atomically updates local aggregate state and enqueues the allowlisted selective-sync
   * outbox event inside ONE PostgreSQL transaction, capturing `txid_current()` (`commit_xid`)
   * and strictly monotonic per-scope `stream_position`.
   */
  async commitStateAndOutbox(
    input: CommitStateAndOutboxInput,
    actor?: DbActorContext,
  ): Promise<CommitStateAndOutboxResult> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const authorityEpoch = assertPositiveInt(input.authorityEpoch, 'authorityEpoch');
    const sequence = assertNonNegativeInt(input.sequence, 'sequence');
    if (input.expectedRevision !== undefined) {
      assertNonNegativeInt(input.expectedRevision, 'expectedRevision');
    }
    const payload = validateAllowlistedSyncPayload(input.rawPayload);
    const eventId = input.eventId
      ? assertNonEmptyString(input.eventId, 'eventId', 128)
      : `sync-${randomUUID()}`;
    const eventDigest = canonicalDigest({
      scopeId,
      authorityEpoch,
      sequence,
      payload,
    });
    const resolvedActor = this.resolveActor(actor);

    const result = await withActorTransaction(this.db, resolvedActor, async (tx) => {
      // Lock or create the scope stream row first so stream_position is serialized per scope.
      await tx.execute(sql`
        insert into selective_sync.scope_streams (scope_id)
        values (${scopeId})
        on conflict (scope_id) do nothing
      `);

      const scopeResult = await tx.execute(sql`
        select last_stream_position, revoked_at
        from selective_sync.scope_streams
        where scope_id = ${scopeId}
        for update
      `);
      const scopeRow = scopeResult.rows[0] as Record<string, unknown> | undefined;
      if (scopeRow?.revoked_at !== null && scopeRow?.revoked_at !== undefined) {
        throw new ProblemException({
          type: 'urn:agentic:problem:sync-grant-revoked',
          title: `Sync grant for scope '${scopeId}' has been revoked; state publish blocked`,
          status: 403,
          category: 'security',
          code: 'SYNC_GRANT_REVOKED',
          retriable: false,
        });
      }

      // Lock existing aggregate state row (if any) and enforce optimistic revision check.
      const existingStateRes = await tx.execute(sql`
        select revision, state_version
        from selective_sync.aggregate_states
        where project_id = ${payload.projectId}
          and aggregate_id = ${payload.aggregateId}
        for update
      `);
      const existingState = existingStateRes.rows[0] as Record<string, unknown> | undefined;
      if (input.expectedRevision !== undefined) {
        const currentRevision = existingState
          ? toSafeInteger(existingState.revision, 'revision')
          : 0;
        if (currentRevision !== input.expectedRevision) {
          throw new ProblemException({
            type: 'urn:agentic:problem:revision-conflict',
            title: `Expected aggregate revision ${input.expectedRevision}, found ${currentRevision}`,
            status: 409,
            category: 'permanent',
            code: 'REVISION_CONFLICT',
            retriable: false,
          });
        }
      }

      // Capture PostgreSQL 64-bit transaction ID for MVCC-safe outbox visibility.
      const xidRes = await tx.execute(sql`select txid_current()::text as commit_xid`);
      const commitXid = String((xidRes.rows[0] as Record<string, unknown>)?.commit_xid ?? '');
      if (!/^\d+$/.test(commitXid)) {
        throw new ProblemException({
          type: 'urn:agentic:problem:xid-unavailable',
          title: 'Failed to capture PostgreSQL transaction identifier',
          status: 500,
          category: 'transient',
          code: 'TXID_UNAVAILABLE',
          retriable: true,
        });
      }

      // Upsert authoritative local state inside the SAME transaction.
      const stateRes = await tx.execute(sql`
        insert into selective_sync.aggregate_states (
          project_id,
          aggregate_id,
          scope_id,
          task_state,
          revision,
          state_version,
          authority_epoch,
          sequence,
          summary_title,
          updated_at,
          last_commit_xid
        ) values (
          ${payload.projectId},
          ${payload.aggregateId},
          ${scopeId},
          ${payload.taskState},
          ${payload.revision}::bigint,
          1,
          ${authorityEpoch}::bigint,
          ${sequence}::bigint,
          ${payload.summaryTitle},
          ${payload.updatedAt}::timestamptz,
          ${commitXid}::bigint
        )
        on conflict (project_id, aggregate_id) do update
        set
          scope_id = excluded.scope_id,
          task_state = excluded.task_state,
          revision = excluded.revision,
          state_version = selective_sync.aggregate_states.state_version + 1,
          authority_epoch = excluded.authority_epoch,
          sequence = excluded.sequence,
          summary_title = excluded.summary_title,
          updated_at = excluded.updated_at,
          last_commit_xid = excluded.last_commit_xid
        returning *
      `);
      const stateRow = stateRes.rows[0] as Record<string, unknown>;

      // Advance monotonic per-scope stream_position.
      const streamRes = await tx.execute(sql`
        update selective_sync.scope_streams
        set
          last_stream_position = last_stream_position + 1,
          updated_at = now()
        where scope_id = ${scopeId}
        returning last_stream_position
      `);
      const streamPosition = toSafeInteger(
        (streamRes.rows[0] as Record<string, unknown>)?.last_stream_position,
        'last_stream_position',
      );

      // Insert outbox event atomically with the state write.
      let outboxRes: { rows: Record<string, unknown>[] };
      try {
        outboxRes = (await tx.execute(sql`
          insert into selective_sync.outbox (
            event_id,
            scope_id,
            stream_position,
            commit_xid,
            authority_epoch,
            sequence,
            project_id,
            aggregate_id,
            payload,
            event_digest
          ) values (
            ${eventId},
            ${scopeId},
            ${streamPosition}::bigint,
            ${commitXid}::bigint,
            ${authorityEpoch}::bigint,
            ${sequence}::bigint,
            ${payload.projectId},
            ${payload.aggregateId},
            ${JSON.stringify(payload)}::jsonb,
            ${eventDigest}
          )
          returning *
        `)) as { rows: Record<string, unknown>[] };
      } catch (err) {
        const pgCode =
          (err as { code?: string; cause?: { code?: string } }).code ??
          (err as { cause?: { code?: string } }).cause?.code;
        if (pgCode === '23505') {
          throw new ProblemException({
            type: 'urn:agentic:problem:duplicate-outbox-event',
            title: 'Duplicate outbox event or (scope, aggregate, epoch, sequence) tuple',
            status: 409,
            category: 'permanent',
            code: 'DUPLICATE_OUTBOX_EVENT',
            retriable: false,
          });
        }
        throw err;
      }

      if (input.beforeCommit) {
        await input.beforeCommit(tx);
      }

      return {
        state: mapAggregateStateRow(stateRow),
        outboxEvent: mapOutboxRow(outboxRes.rows[0] as Record<string, unknown>),
      };
    });

    this.logInfo('selective_sync.outbox.committed', {
      scopeId,
      eventId: result.outboxEvent.eventId,
      streamPosition: result.outboxEvent.streamPosition,
      commitXid: result.outboxEvent.commitXid,
      authorityEpoch,
      sequence,
    });
    return result;
  }

  /**
   * Drains unpublished, non-dead-lettered outbox events whose committing transaction is strictly
   * older than `txid_snapshot_xmin(txid_current_snapshot())`, ordered by `stream_position`.
   */
  async drainUnpublished(
    scopeId: string,
    options?: { readonly nowMs?: number; readonly maxBatch?: number },
    actor?: DbActorContext,
  ): Promise<readonly PgSyncOutboxEvent[]> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    const maxBatch = assertPositiveInt(options?.maxBatch ?? 50, 'maxBatch');
    const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const revoked = await this.checkScopeRevokedTx(tx, validScope);
      if (revoked) {
        throw new ProblemException({
          type: 'urn:agentic:problem:sync-grant-revoked',
          title: `Sync grant for scope '${validScope}' has been revoked; drain stopped`,
          status: 403,
          category: 'security',
          code: 'SYNC_GRANT_REVOKED',
          retriable: false,
        });
      }

      const res = await tx.execute(sql`
        select *
        from selective_sync.outbox
        where scope_id = ${validScope}
          and published_at is null
          and dead_lettered = false
          and (next_attempt_at is null or next_attempt_at <= ${nowIso}::timestamptz)
          and commit_xid < txid_snapshot_xmin(txid_current_snapshot())
        order by stream_position asc
        limit ${maxBatch}
      `);
      return (res.rows as Record<string, unknown>[]).map(mapOutboxRow);
    });
  }

  /**
   * Reads committed outbox events for client replay ordered by `(scope_id, stream_position)`.
   */
  async replayScopeStream(
    scopeId: string,
    afterStreamPosition = 0,
    limit = 100,
    actor?: DbActorContext,
  ): Promise<readonly PgSyncOutboxEvent[]> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    const cursor = assertNonNegativeInt(afterStreamPosition, 'afterStreamPosition');
    const maxRows = assertPositiveInt(limit, 'limit');

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const revoked = await this.checkScopeRevokedTx(tx, validScope);
      if (revoked) {
        throw new ProblemException({
          type: 'urn:agentic:problem:sync-grant-revoked',
          title: `Sync grant for scope '${validScope}' has been revoked; replay stopped`,
          status: 403,
          category: 'security',
          code: 'SYNC_GRANT_REVOKED',
          retriable: false,
        });
      }

      const res = await tx.execute(sql`
        select *
        from selective_sync.outbox
        where scope_id = ${validScope}
          and stream_position > ${cursor}::bigint
          and commit_xid < txid_snapshot_xmin(txid_current_snapshot())
        order by stream_position asc
        limit ${maxRows}
      `);
      return (res.rows as Record<string, unknown>[]).map(mapOutboxRow);
    });
  }

  async ackPublished(eventId: string, actor?: DbActorContext): Promise<boolean> {
    const validEventId = assertNonEmptyString(eventId, 'eventId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        update selective_sync.outbox
        set published_at = now()
        where event_id = ${validEventId}
          and published_at is null
        returning event_id
      `);
      return res.rows.length > 0;
    });
  }

  /**
   * Records a publish failure with bounded exponential backoff (`retry_count`, `next_attempt_at`)
   * and transitions to `dead_lettered = true` once `maxRetries` is reached.
   */
  async recordPublishFailure(
    eventId: string,
    options?: {
      readonly nowMs?: number;
      readonly baseBackoffMs?: number;
      readonly maxBackoffMs?: number;
      readonly maxRetries?: number;
      readonly errorCode?: string;
    },
    actor?: DbActorContext,
  ): Promise<{
    readonly retryCount: number;
    readonly deadLettered: boolean;
    readonly nextAttemptAt: string | null;
  }> {
    const validEventId = assertNonEmptyString(eventId, 'eventId', 128);
    const nowMs = options?.nowMs ?? Date.now();
    const baseBackoffMs = assertPositiveInt(
      options?.baseBackoffMs ?? this.baseRetryBackoffMs,
      'baseBackoffMs',
    );
    const maxBackoffMs = assertPositiveInt(
      options?.maxBackoffMs ?? this.maxRetryBackoffMs,
      'maxBackoffMs',
    );
    const maxRetries = assertPositiveInt(
      options?.maxRetries ?? this.maxPublishRetries,
      'maxRetries',
    );
    const safeErrorCode = options?.errorCode
      ? assertNonEmptyString(options.errorCode, 'errorCode', 64)
      : 'PUBLISH_TRANSIENT_FAILURE';

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const existingRes = await tx.execute(sql`
        select retry_count, dead_lettered, published_at
        from selective_sync.outbox
        where event_id = ${validEventId}
        for update
      `);
      const existing = existingRes.rows[0] as Record<string, unknown> | undefined;
      if (!existing) {
        throw new ProblemException({
          type: 'urn:agentic:problem:outbox-event-not-found',
          title: `Outbox event '${validEventId}' not found`,
          status: 404,
          category: 'permanent',
          code: 'OUTBOX_EVENT_NOT_FOUND',
          retriable: false,
        });
      }
      if (existing.published_at !== null && existing.published_at !== undefined) {
        throw new ProblemException({
          type: 'urn:agentic:problem:outbox-event-already-published',
          title: `Outbox event '${validEventId}' is already published`,
          status: 409,
          category: 'permanent',
          code: 'OUTBOX_EVENT_ALREADY_PUBLISHED',
          retriable: false,
        });
      }

      const nextRetryCount = toSafeInteger(existing.retry_count, 'retry_count') + 1;
      const deadLettered = nextRetryCount >= maxRetries;
      const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (nextRetryCount - 1));
      const nextAttemptAt = deadLettered ? null : new Date(nowMs + delayMs).toISOString();

      await tx.execute(sql`
        update selective_sync.outbox
        set
          retry_count = ${nextRetryCount},
          dead_lettered = ${deadLettered},
          next_attempt_at = ${nextAttemptAt}::timestamptz,
          last_error_code = ${safeErrorCode}
        where event_id = ${validEventId}
      `);

      return {
        retryCount: nextRetryCount,
        deadLettered,
        nextAttemptAt,
      };
    });
  }

  async getAggregateState(
    projectId: string,
    aggregateId: string,
    actor?: DbActorContext,
  ): Promise<PgAggregateState | null> {
    const validProject = assertNonEmptyString(projectId, 'projectId', 128);
    const validAgg = assertNonEmptyString(aggregateId, 'aggregateId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        select *
        from selective_sync.aggregate_states
        where project_id = ${validProject}
          and aggregate_id = ${validAgg}
      `);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapAggregateStateRow(row) : null;
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Durable inbox deduplication, digest conflict alert, monotonic upsert guard
  // ---------------------------------------------------------------------------

  /**
   * Durably applies an incoming selective-sync event in ONE PostgreSQL transaction:
   * - Validates allowlisted payload (rejects private fields before DB mutation).
   * - Enforces scope revocation (`403 SYNC_GRANT_REVOKED`) and retention watermark (`410 Gone`).
   * - Atomic `inbox_dedup (scope_id, event_id)` deduplication: identical digest -> `idempotent_noop`,
   *   changed digest -> persists durable `security_alerts` row and returns `digest_conflict_security_alert`.
   * - Detects same-epoch sequence gaps (`gap_snapshot_required`) without polluting `inbox_dedup`.
   * - Enforces SQL-level monotonic `(authority_epoch, sequence)` upsert guard on `status_projections`.
   */
  async applyIncomingEvent(
    rawEvent: PgIncomingSyncEvent,
    actor?: DbActorContext,
  ): Promise<PgInboxApplyResult> {
    const eventId = assertNonEmptyString(rawEvent.eventId, 'eventId', 128);
    const scopeId = assertNonEmptyString(rawEvent.scopeId, 'scopeId', 128);
    const authorityEpoch = assertPositiveInt(rawEvent.authorityEpoch, 'authorityEpoch');
    const sequence = assertNonNegativeInt(rawEvent.sequence, 'sequence');
    const eventDigest = assertNonEmptyString(rawEvent.eventDigest, 'eventDigest', 256);
    const payload = validateAllowlistedSyncPayload(rawEvent.payload);

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      await tx.execute(sql`
        insert into selective_sync.scope_streams (scope_id)
        values (${scopeId})
        on conflict (scope_id) do nothing
      `);

      const scopeRes = await tx.execute(sql`
        select
          last_inbox_epoch,
          last_inbox_sequence,
          min_watermark_epoch,
          min_watermark_sequence,
          revoked_at
        from selective_sync.scope_streams
        where scope_id = ${scopeId}
        for update
      `);
      const scopeRow = scopeRes.rows[0] as Record<string, unknown>;

      if (scopeRow.revoked_at !== null && scopeRow.revoked_at !== undefined) {
        throw new ProblemException({
          type: 'urn:agentic:problem:sync-grant-revoked',
          title: `Sync grant for scope '${scopeId}' has been revoked; replay stopped`,
          status: 403,
          category: 'security',
          code: 'SYNC_GRANT_REVOKED',
          retriable: false,
        });
      }

      if (
        scopeRow.min_watermark_epoch !== null &&
        scopeRow.min_watermark_epoch !== undefined &&
        scopeRow.min_watermark_sequence !== null &&
        scopeRow.min_watermark_sequence !== undefined
      ) {
        const wmEpoch = toSafeInteger(scopeRow.min_watermark_epoch, 'min_watermark_epoch');
        const wmSeq = toSafeInteger(scopeRow.min_watermark_sequence, 'min_watermark_sequence');
        if (compareCursor(authorityEpoch, sequence, wmEpoch, wmSeq) < 0) {
          throw new ProblemException({
            type: 'urn:agentic:problem:sync-watermark-pruned',
            title: `Event sequence ${sequence} (epoch ${authorityEpoch}) is older than pruned retention watermark (${wmEpoch}, ${wmSeq}); request snapshot`,
            status: 410,
            category: 'permanent',
            code: 'SYNC_WATERMARK_PRUNED',
            retriable: false,
          });
        }
      }

      // 1. Check durable inbox_dedup before modifying projection or advancing cursors.
      const existingDedupRes = await tx.execute(sql`
        select event_digest
        from selective_sync.inbox_dedup
        where scope_id = ${scopeId}
          and event_id = ${eventId}
      `);
      const existingDedup = existingDedupRes.rows[0] as Record<string, unknown> | undefined;
      if (existingDedup) {
        return this.resolveDedupConflictTx(
          tx,
          scopeId,
          eventId,
          String(existingDedup.event_digest),
          eventDigest,
        );
      }

      // 2. Check scope cursor for stale epoch or same-epoch sequence gap before inserting dedup row.
      const hasScopeCursor =
        scopeRow.last_inbox_epoch !== null &&
        scopeRow.last_inbox_epoch !== undefined &&
        scopeRow.last_inbox_sequence !== null &&
        scopeRow.last_inbox_sequence !== undefined;

      const lastInboxEpoch = hasScopeCursor
        ? toSafeInteger(scopeRow.last_inbox_epoch, 'last_inbox_epoch')
        : null;
      const lastInboxSeq = hasScopeCursor
        ? toSafeInteger(scopeRow.last_inbox_sequence, 'last_inbox_sequence')
        : null;

      if (lastInboxEpoch !== null && lastInboxSeq !== null) {
        if (authorityEpoch < lastInboxEpoch) {
          return { status: 'stale_epoch_or_sequence_rejected' };
        }
        if (authorityEpoch === lastInboxEpoch && sequence > lastInboxSeq + 1) {
          return {
            status: 'gap_snapshot_required',
            expectedNextSequence: lastInboxSeq + 1,
          };
        }
      }

      // 3. Atomic inbox_dedup insert (handles concurrent race safely).
      const dedupInsertRes = await tx.execute(sql`
        insert into selective_sync.inbox_dedup (
          scope_id,
          event_id,
          authority_epoch,
          sequence,
          event_digest
        ) values (
          ${scopeId},
          ${eventId},
          ${authorityEpoch}::bigint,
          ${sequence}::bigint,
          ${eventDigest}
        )
        on conflict (scope_id, event_id) do nothing
        returning event_id
      `);

      if (dedupInsertRes.rows.length === 0) {
        const raceRes = await tx.execute(sql`
          select event_digest
          from selective_sync.inbox_dedup
          where scope_id = ${scopeId}
            and event_id = ${eventId}
        `);
        const storedDigest = String(
          (raceRes.rows[0] as Record<string, unknown>)?.event_digest ?? '',
        );
        return this.resolveDedupConflictTx(tx, scopeId, eventId, storedDigest, eventDigest);
      }

      // 4. Atomic SQL-enforced monotonic (authority_epoch, sequence) upsert guard.
      const projRes = await tx.execute(sql`
        insert into selective_sync.status_projections (
          project_id,
          aggregate_id,
          scope_id,
          task_state,
          revision,
          summary_title,
          updated_at,
          authority_epoch,
          sequence
        ) values (
          ${payload.projectId},
          ${payload.aggregateId},
          ${scopeId},
          ${payload.taskState},
          ${payload.revision}::bigint,
          ${payload.summaryTitle},
          ${payload.updatedAt},
          ${authorityEpoch}::bigint,
          ${sequence}::bigint
        )
        on conflict (project_id, aggregate_id) do update
        set
          scope_id = excluded.scope_id,
          task_state = excluded.task_state,
          revision = excluded.revision,
          summary_title = excluded.summary_title,
          updated_at = excluded.updated_at,
          authority_epoch = excluded.authority_epoch,
          sequence = excluded.sequence,
          persisted_at = now()
        where excluded.authority_epoch > selective_sync.status_projections.authority_epoch
           or (
             excluded.authority_epoch = selective_sync.status_projections.authority_epoch
             and excluded.sequence > selective_sync.status_projections.sequence
           )
        returning *
      `);

      if (projRes.rows.length === 0) {
        // Projection was already at an equal or newer (authority_epoch, sequence).
        // Remove the uncommitted dedup row so stale events do not poison dedup state.
        await tx.execute(sql`
          delete from selective_sync.inbox_dedup
          where scope_id = ${scopeId}
            and event_id = ${eventId}
        `);
        return { status: 'stale_epoch_or_sequence_rejected' };
      }

      // 5. Monotonically advance scope inbox cursor.
      if (
        lastInboxEpoch === null ||
        lastInboxSeq === null ||
        compareCursor(authorityEpoch, sequence, lastInboxEpoch, lastInboxSeq) > 0
      ) {
        await tx.execute(sql`
          update selective_sync.scope_streams
          set
            last_inbox_epoch = ${authorityEpoch}::bigint,
            last_inbox_sequence = ${sequence}::bigint,
            updated_at = now()
          where scope_id = ${scopeId}
        `);
      }

      return {
        status: 'applied',
        projection: mapProjectionRow(projRes.rows[0] as Record<string, unknown>),
      };
    });
  }

  private async resolveDedupConflictTx(
    tx: EngTransaction,
    scopeId: string,
    eventId: string,
    storedDigest: string,
    receivedDigest: string,
  ): Promise<PgInboxApplyResult> {
    if (storedDigest === receivedDigest) {
      return { status: 'idempotent_noop' };
    }
    const alertId = randomUUID();
    await tx.execute(sql`
      insert into selective_sync.security_alerts (
        id,
        scope_id,
        event_id,
        alert_kind,
        expected_digest,
        received_digest
      ) values (
        ${alertId}::uuid,
        ${scopeId},
        ${eventId},
        'INBOX_DIGEST_CONFLICT',
        ${storedDigest},
        ${receivedDigest}
      )
    `);
    this.logWarn('selective_sync.inbox.digest_conflict_security_alert', {
      alertId,
      scopeId,
      eventId,
    });
    return {
      status: 'digest_conflict_security_alert',
      securityAlertId: alertId,
    };
  }

  /**
   * Applies an authorized snapshot to converge after sequence gaps or pruned watermarks
   * without rolling back newer projections or scope cursors.
   */
  async applyAuthorizedSnapshot(
    input: {
      readonly scopeId: string;
      readonly authorityEpoch: number;
      readonly sequence: number;
      readonly projections: readonly Record<string, unknown>[];
    },
    actor?: DbActorContext,
  ): Promise<void> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const authorityEpoch = assertPositiveInt(input.authorityEpoch, 'authorityEpoch');
    const sequence = assertNonNegativeInt(input.sequence, 'sequence');
    const validatedProjections = input.projections.map((raw) =>
      validateAllowlistedSyncPayload(raw),
    );

    await withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      await tx.execute(sql`
        insert into selective_sync.scope_streams (scope_id)
        values (${scopeId})
        on conflict (scope_id) do nothing
      `);
      const scopeRes = await tx.execute(sql`
        select last_inbox_epoch, last_inbox_sequence, revoked_at
        from selective_sync.scope_streams
        where scope_id = ${scopeId}
        for update
      `);
      const scopeRow = scopeRes.rows[0] as Record<string, unknown>;
      if (scopeRow.revoked_at !== null && scopeRow.revoked_at !== undefined) {
        throw new ProblemException({
          type: 'urn:agentic:problem:sync-grant-revoked',
          title: `Sync grant for scope '${scopeId}' has been revoked`,
          status: 403,
          category: 'security',
          code: 'SYNC_GRANT_REVOKED',
          retriable: false,
        });
      }

      for (const proj of validatedProjections) {
        await tx.execute(sql`
          insert into selective_sync.status_projections (
            project_id,
            aggregate_id,
            scope_id,
            task_state,
            revision,
            summary_title,
            updated_at,
            authority_epoch,
            sequence
          ) values (
            ${proj.projectId},
            ${proj.aggregateId},
            ${scopeId},
            ${proj.taskState},
            ${proj.revision}::bigint,
            ${proj.summaryTitle},
            ${proj.updatedAt},
            ${authorityEpoch}::bigint,
            ${sequence}::bigint
          )
          on conflict (project_id, aggregate_id) do update
          set
            scope_id = excluded.scope_id,
            task_state = excluded.task_state,
            revision = excluded.revision,
            summary_title = excluded.summary_title,
            updated_at = excluded.updated_at,
            authority_epoch = excluded.authority_epoch,
            sequence = excluded.sequence,
            persisted_at = now()
          where excluded.authority_epoch > selective_sync.status_projections.authority_epoch
             or (
               excluded.authority_epoch = selective_sync.status_projections.authority_epoch
               and excluded.sequence >= selective_sync.status_projections.sequence
             )
        `);
      }

      const lastEpoch =
        scopeRow.last_inbox_epoch !== null && scopeRow.last_inbox_epoch !== undefined
          ? toSafeInteger(scopeRow.last_inbox_epoch, 'last_inbox_epoch')
          : null;
      const lastSeq =
        scopeRow.last_inbox_sequence !== null && scopeRow.last_inbox_sequence !== undefined
          ? toSafeInteger(scopeRow.last_inbox_sequence, 'last_inbox_sequence')
          : null;

      if (
        lastEpoch === null ||
        lastSeq === null ||
        compareCursor(authorityEpoch, sequence, lastEpoch, lastSeq) > 0
      ) {
        await tx.execute(sql`
          update selective_sync.scope_streams
          set
            last_inbox_epoch = ${authorityEpoch}::bigint,
            last_inbox_sequence = ${sequence}::bigint,
            updated_at = now()
          where scope_id = ${scopeId}
        `);
      }
    });
  }

  /**
   * Atomically advances the minimum accepted retention watermark and prunes older `inbox_dedup`
   * rows in the SAME transaction so pruned events return `410 Gone` rather than slipping past dedup.
   */
  async advanceRetentionWatermark(
    scopeId: string,
    epoch: number,
    minSequence: number,
    actor?: DbActorContext,
  ): Promise<{ readonly prunedDedupRows: number }> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    const validEpoch = assertPositiveInt(epoch, 'epoch');
    const validMinSeq = assertNonNegativeInt(minSequence, 'minSequence');

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      await tx.execute(sql`
        insert into selective_sync.scope_streams (scope_id)
        values (${validScope})
        on conflict (scope_id) do nothing
      `);
      const scopeRes = await tx.execute(sql`
        select min_watermark_epoch, min_watermark_sequence
        from selective_sync.scope_streams
        where scope_id = ${validScope}
        for update
      `);
      const scopeRow = scopeRes.rows[0] as Record<string, unknown>;
      if (
        scopeRow.min_watermark_epoch !== null &&
        scopeRow.min_watermark_epoch !== undefined &&
        scopeRow.min_watermark_sequence !== null &&
        scopeRow.min_watermark_sequence !== undefined
      ) {
        const currentEpoch = toSafeInteger(scopeRow.min_watermark_epoch, 'min_watermark_epoch');
        const currentSeq = toSafeInteger(scopeRow.min_watermark_sequence, 'min_watermark_sequence');
        if (compareCursor(validEpoch, validMinSeq, currentEpoch, currentSeq) < 0) {
          throw new ProblemException({
            type: 'urn:agentic:problem:watermark-regression-forbidden',
            title: 'Retention watermark cannot move backwards',
            status: 409,
            category: 'security',
            code: 'WATERMARK_REGRESSION_FORBIDDEN',
            retriable: false,
          });
        }
      }

      await tx.execute(sql`
        update selective_sync.scope_streams
        set
          min_watermark_epoch = ${validEpoch}::bigint,
          min_watermark_sequence = ${validMinSeq}::bigint,
          updated_at = now()
        where scope_id = ${validScope}
      `);

      const prunedRes = await tx.execute(sql`
        delete from selective_sync.inbox_dedup
        where scope_id = ${validScope}
          and (
            authority_epoch < ${validEpoch}::bigint
            or (authority_epoch = ${validEpoch}::bigint and sequence < ${validMinSeq}::bigint)
          )
        returning event_id
      `);

      return { prunedDedupRows: prunedRes.rows.length };
    });
  }

  async getProjection(
    projectId: string,
    aggregateId: string,
    actor?: DbActorContext,
  ): Promise<StoredStatusProjection | null> {
    const validProject = assertNonEmptyString(projectId, 'projectId', 128);
    const validAgg = assertNonEmptyString(aggregateId, 'aggregateId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        select *
        from selective_sync.status_projections
        where project_id = ${validProject}
          and aggregate_id = ${validAgg}
      `);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? mapProjectionRow(row) : null;
    });
  }

  async listSecurityAlerts(
    scopeId: string,
    actor?: DbActorContext,
  ): Promise<readonly PgSecurityAlertRecord[]> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        select *
        from selective_sync.security_alerts
        where scope_id = ${validScope}
        order by created_at asc
      `);
      return (res.rows as Record<string, unknown>[]).map((row) => ({
        id: String(row.id),
        scopeId: String(row.scope_id),
        eventId: String(row.event_id),
        alertKind: String(row.alert_kind),
        expectedDigest: String(row.expected_digest),
        receivedDigest: String(row.received_digest),
        createdAt: toIsoString(row.created_at),
      }));
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Cryptographic Local <-> Cloud identity linking (durable single-use link_nonce)
  // ---------------------------------------------------------------------------

  async issueAccountLinkChallenge(
    input: {
      readonly cloudProfileId: string;
      readonly cloudIssuer: string;
      readonly ttlSeconds?: number;
      readonly nowEpochSeconds?: number;
    },
    actor?: DbActorContext,
  ): Promise<AccountLinkChallenge> {
    const ttlSeconds = assertPositiveInt(input.ttlSeconds ?? 120, 'ttlSeconds');
    if (ttlSeconds > MAX_LINK_TTL_SECONDS) {
      throw new ProblemException({
        type: 'urn:agentic:problem:link-ttl-too-long',
        title: `Account link challenge TTL cannot exceed ${MAX_LINK_TTL_SECONDS} seconds`,
        status: 400,
        category: 'security',
        code: 'ACCOUNT_LINK_TTL_EXCEEDED',
        retriable: false,
      });
    }
    const nowEpoch = assertPositiveInt(
      input.nowEpochSeconds ?? Math.floor(Date.now() / 1000),
      'nowEpochSeconds',
    );

    const parsedChallenge = AccountLinkChallengeSchema.safeParse({
      jti: randomUUID(),
      linkNonce: randomBytes(24).toString('base64url'),
      cloudProfileId: input.cloudProfileId,
      cloudIssuer: input.cloudIssuer,
      exp: nowEpoch + ttlSeconds,
    });
    if (!parsedChallenge.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-link-challenge-request',
        title: 'Invalid cloud profile or issuer for account link challenge',
        status: 400,
        category: 'security',
        code: 'ACCOUNT_LINK_CHALLENGE_INVALID',
        retriable: false,
      });
    }

    const challenge = parsedChallenge.data;
    await withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      await tx.execute(sql`
        insert into selective_sync.account_link_challenges (
          jti,
          link_nonce,
          cloud_profile_id,
          cloud_issuer,
          expires_at_epoch
        ) values (
          ${challenge.jti}::uuid,
          ${challenge.linkNonce},
          ${challenge.cloudProfileId}::uuid,
          ${challenge.cloudIssuer},
          ${challenge.exp}::bigint
        )
      `);
    });

    this.logInfo('selective_sync.account_link.challenge_issued', {
      jti: challenge.jti,
      cloudProfileId: challenge.cloudProfileId,
      cloudIssuer: challenge.cloudIssuer,
      exp: challenge.exp,
    });
    return challenge;
  }

  /**
   * Verifies a signed `link_nonce` proof (Ed25519 by default, or explicit HMAC-SHA256),
   * enforces single-use `jti` consumption durably in PostgreSQL, rejects shared issuers,
   * and persists the cryptographically bound `(cloud, local, devicePublicKeyPem)` record.
   */
  async verifyAndPersistAccountLink(
    input: {
      readonly cloudProfileId: string;
      readonly cloudIssuer: string;
      readonly rawProof: unknown;
      readonly nowEpochSeconds?: number;
      readonly algorithm?: AccountLinkProofAlgorithm;
      readonly hmacSecret?: Uint8Array | Buffer;
    },
    actor?: DbActorContext,
  ): Promise<PgLinkedIdentityRecord> {
    const parsedProof = SignedAccountLinkProofSchema.safeParse(input.rawProof);
    if (!parsedProof.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-link-proof',
        title: 'Malformed signed account link proof',
        status: 400,
        category: 'security',
        code: 'ACCOUNT_LINK_PROOF_INVALID',
        retriable: false,
      });
    }
    const proof = parsedProof.data;
    const algorithm: AccountLinkProofAlgorithm = input.algorithm ?? 'ed25519';
    const nowEpoch = assertPositiveInt(
      input.nowEpochSeconds ?? Math.floor(Date.now() / 1000),
      'nowEpochSeconds',
    );

    if (algorithm === 'hmac-sha256') {
      if (!input.hmacSecret || input.hmacSecret.byteLength < 16) {
        throw new ProblemException({
          type: 'urn:agentic:problem:missing-link-hmac-secret',
          title: 'HMAC-SHA256 proof verification requires a secret of at least 16 bytes',
          status: 400,
          category: 'security',
          code: 'MISSING_LINK_HMAC_SECRET',
          retriable: false,
        });
      }
    }

    const record = await withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const challengeRes = await tx.execute(sql`
        select
          jti,
          link_nonce,
          cloud_profile_id,
          cloud_issuer,
          expires_at_epoch,
          consumed_at
        from selective_sync.account_link_challenges
        where jti = ${proof.jti}::uuid
        for update
      `);
      const challengeRow = challengeRes.rows[0] as Record<string, unknown> | undefined;
      if (!challengeRow) {
        throw new ProblemException({
          type: 'urn:agentic:problem:invalid-link-challenge',
          title: 'Unknown account link challenge',
          status: 403,
          category: 'security',
          code: 'ACCOUNT_LINK_CHALLENGE_MISMATCH',
          retriable: false,
        });
      }

      if (challengeRow.consumed_at !== null && challengeRow.consumed_at !== undefined) {
        throw new ProblemException({
          type: 'urn:agentic:problem:link-replay',
          title: 'Account link challenge already consumed',
          status: 409,
          category: 'security',
          code: 'ACCOUNT_LINK_REPLAY',
          retriable: false,
        });
      }

      const storedNonce = String(challengeRow.link_nonce);
      const storedProfileId = String(challengeRow.cloud_profile_id);
      const storedIssuer = String(challengeRow.cloud_issuer);
      const storedExp = toSafeInteger(challengeRow.expires_at_epoch, 'expires_at_epoch');

      if (
        storedNonce !== proof.linkNonce ||
        storedProfileId !== input.cloudProfileId ||
        storedIssuer !== input.cloudIssuer
      ) {
        throw new ProblemException({
          type: 'urn:agentic:problem:invalid-link-challenge',
          title: 'Account link challenge nonce, profile, or issuer mismatch',
          status: 403,
          category: 'security',
          code: 'ACCOUNT_LINK_CHALLENGE_MISMATCH',
          retriable: false,
        });
      }

      if (nowEpoch > storedExp) {
        throw new ProblemException({
          type: 'urn:agentic:problem:link-expired',
          title: 'Account link challenge expired',
          status: 401,
          category: 'security',
          code: 'ACCOUNT_LINK_EXPIRED',
          retriable: false,
        });
      }

      if (proof.localIssuer === storedIssuer) {
        throw new ProblemException({
          type: 'urn:agentic:problem:shared-issuer-forbidden',
          title: 'Local and cloud authorities must use separate issuers',
          status: 400,
          category: 'security',
          code: 'SHARED_ISSUER_FORBIDDEN',
          retriable: false,
        });
      }

      const validSig = this.verifyProofSignature(proof, algorithm, input.hmacSecret);
      if (!validSig) {
        throw new ProblemException({
          type: 'urn:agentic:problem:invalid-link-signature',
          title: `Invalid ${algorithm} signature on account link proof`,
          status: 401,
          category: 'security',
          code: 'ACCOUNT_LINK_SIGNATURE_INVALID',
          retriable: false,
        });
      }

      // Atomically consume single-use jti.
      const consumeRes = await tx.execute(sql`
        update selective_sync.account_link_challenges
        set consumed_at = now()
        where jti = ${proof.jti}::uuid
          and consumed_at is null
        returning jti
      `);
      if (consumeRes.rows.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:link-replay',
          title: 'Account link challenge already consumed',
          status: 409,
          category: 'security',
          code: 'ACCOUNT_LINK_REPLAY',
          retriable: false,
        });
      }

      const linkId = randomUUID();
      const linkedAtIso = new Date(nowEpoch * 1000).toISOString();
      const insertRes = await tx.execute(sql`
        insert into selective_sync.linked_identities (
          id,
          jti,
          cloud_profile_id,
          cloud_issuer,
          local_principal_id,
          local_issuer,
          device_public_key_pem,
          proof_algorithm,
          linked_at
        ) values (
          ${linkId}::uuid,
          ${proof.jti}::uuid,
          ${storedProfileId}::uuid,
          ${storedIssuer},
          ${proof.localPrincipalId}::uuid,
          ${proof.localIssuer},
          ${proof.devicePublicKeyPem},
          ${algorithm},
          ${linkedAtIso}::timestamptz
        )
        on conflict (cloud_issuer, cloud_profile_id, local_issuer, local_principal_id, device_public_key_pem)
        do update
        set
          jti = excluded.jti,
          proof_algorithm = excluded.proof_algorithm,
          linked_at = excluded.linked_at,
          revoked_at = null
        returning *
      `);

      return mapLinkedIdentityRow(insertRes.rows[0] as Record<string, unknown>);
    });

    this.logInfo('selective_sync.account_link.verified', {
      jti: record.jti,
      cloudProfileId: record.cloudProfileId,
      localPrincipalId: record.localPrincipalId,
      proofAlgorithm: record.proofAlgorithm,
    });
    return record;
  }

  private verifyProofSignature(
    proof: SignedAccountLinkProof,
    algorithm: AccountLinkProofAlgorithm,
    hmacSecret?: Uint8Array | Buffer,
  ): boolean {
    const message = buildLinkSigningMessage(proof);
    const providedSig = Buffer.from(proof.signature, 'base64url');

    if (algorithm === 'hmac-sha256') {
      if (!hmacSecret) return false;
      const expected = createHmac('sha256', hmacSecret).update(message).digest();
      if (providedSig.length !== expected.length) return false;
      return timingSafeEqual(providedSig, expected);
    }

    try {
      return verify(null, message, proof.devicePublicKeyPem, providedSig);
    } catch (err) {
      this.logWarn('selective_sync.account_link.ed25519_verify_error', {
        jti: proof.jti,
        reason: err instanceof Error ? err.name : 'verify_error',
      });
      return false;
    }
  }

  async getLinkedIdentities(
    cloudProfileId: string,
    cloudIssuer: string,
    actor?: DbActorContext,
  ): Promise<readonly PgLinkedIdentityRecord[]> {
    const validProfile = UuidSchema.safeParse(cloudProfileId);
    if (!validProfile.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-sync-input',
        title: 'cloudProfileId must be a valid UUID',
        status: 400,
        category: 'permanent',
        code: 'INVALID_SYNC_INPUT',
        retriable: false,
      });
    }
    const validIssuer = assertNonEmptyString(cloudIssuer, 'cloudIssuer', 256);

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        select *
        from selective_sync.linked_identities
        where cloud_profile_id = ${validProfile.data}::uuid
          and cloud_issuer = ${validIssuer}
          and revoked_at is null
        order by linked_at asc
      `);
      return (res.rows as Record<string, unknown>[]).map(mapLinkedIdentityRow);
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Durable independent host & runner leases + scope revocation hook
  // ---------------------------------------------------------------------------

  async initializeAuthorityLeases(
    input: {
      readonly scopeId: string;
      readonly hostOwnerId: string;
      readonly hostAuthorityId?: string;
      readonly runnerOwnerId?: string;
      readonly runnerAuthorityId: string;
      readonly initialEpoch?: number;
      readonly leaseTtlMs?: number;
    },
    actor?: DbActorContext,
  ): Promise<PgAuthorityLeaseState> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const hostOwnerId = assertNonEmptyString(input.hostOwnerId, 'hostOwnerId', 128);
    const hostAuthorityId = assertNonEmptyString(
      input.hostAuthorityId ?? hostOwnerId,
      'hostAuthorityId',
      128,
    );
    const runnerOwnerId = assertNonEmptyString(
      input.runnerOwnerId ?? hostOwnerId,
      'runnerOwnerId',
      128,
    );
    const runnerAuthorityId = assertNonEmptyString(
      input.runnerAuthorityId,
      'runnerAuthorityId',
      128,
    );
    const initialEpoch = assertPositiveInt(input.initialEpoch ?? 1, 'initialEpoch');
    const leaseTtlMs = assertPositiveInt(input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, 'leaseTtlMs');
    const expiresAtIso = new Date(Date.now() + leaseTtlMs).toISOString();

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const existing = await tx.execute(sql`
        select lease_kind
        from selective_sync.runner_leases
        where scope_id = ${scopeId}
        for update
      `);
      if (existing.rows.length > 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-already-initialized',
          title: `Authority leases for scope '${scopeId}' are already initialized`,
          status: 409,
          category: 'permanent',
          code: 'LEASE_ALREADY_INITIALIZED',
          retriable: false,
        });
      }

      await tx.execute(sql`
        insert into selective_sync.runner_leases (
          scope_id, lease_kind, owner_id, authority_id, epoch, expires_at, auto_failover_enabled
        ) values
          (${scopeId}, 'host', ${hostOwnerId}, ${hostAuthorityId}, ${initialEpoch}::bigint, ${expiresAtIso}::timestamptz, false),
          (${scopeId}, 'runner', ${runnerOwnerId}, ${runnerAuthorityId}, ${initialEpoch}::bigint, ${expiresAtIso}::timestamptz, false)
      `);

      await tx.execute(sql`
        insert into selective_sync.runner_lease_history (
          id, scope_id, lease_kind, epoch, owner_id, authority_id, reason
        ) values
          (${randomUUID()}::uuid, ${scopeId}, 'host', ${initialEpoch}::bigint, ${hostOwnerId}, ${hostAuthorityId}, 'initial'),
          (${randomUUID()}::uuid, ${scopeId}, 'runner', ${initialEpoch}::bigint, ${runnerOwnerId}, ${runnerAuthorityId}, 'initial')
      `);

      return this.readAuthorityLeaseStateTx(tx, scopeId);
    });
  }

  async transferHostAuthority(
    input: {
      readonly scopeId: string;
      readonly actorUserId: string;
      readonly newHostOwnerId: string;
      readonly newHostAuthorityId?: string;
      readonly explicitAuthorization: boolean;
      readonly expectedEpoch?: number;
      readonly leaseTtlMs?: number;
    },
    actor?: DbActorContext,
  ): Promise<PgAuthorityLeaseState> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const actorUserId = assertNonEmptyString(input.actorUserId, 'actorUserId', 128);
    const newHostOwnerId = assertNonEmptyString(input.newHostOwnerId, 'newHostOwnerId', 128);
    const newHostAuthorityId = assertNonEmptyString(
      input.newHostAuthorityId ?? newHostOwnerId,
      'newHostAuthorityId',
      128,
    );
    const leaseTtlMs = assertPositiveInt(input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, 'leaseTtlMs');
    const expiresAtIso = new Date(Date.now() + leaseTtlMs).toISOString();

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const leaseRes = await tx.execute(sql`
        select owner_id, epoch
        from selective_sync.runner_leases
        where scope_id = ${scopeId}
          and lease_kind = 'host'
        for update
      `);
      const row = leaseRes.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-not-found',
          title: `Host lease for scope '${scopeId}' not found`,
          status: 404,
          category: 'permanent',
          code: 'LEASE_NOT_FOUND',
          retriable: false,
        });
      }

      const currentOwner = String(row.owner_id);
      const currentEpoch = toSafeInteger(row.epoch, 'epoch');
      if (!input.explicitAuthorization || actorUserId !== currentOwner) {
        throw new ProblemException({
          type: 'urn:agentic:problem:authority-transfer-denied',
          title:
            'Explicit authorization from current host owner is required; no automatic failover allowed',
          status: 403,
          category: 'security',
          code: 'AUTHORITY_TRANSFER_DENIED',
          retriable: false,
        });
      }
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== currentEpoch) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-epoch-conflict',
          title: `Expected host epoch ${input.expectedEpoch}, found ${currentEpoch}`,
          status: 409,
          category: 'permanent',
          code: 'LEASE_EPOCH_CONFLICT',
          retriable: false,
        });
      }

      const nextEpoch = currentEpoch + 1;
      await tx.execute(sql`
        update selective_sync.runner_leases
        set
          owner_id = ${newHostOwnerId},
          authority_id = ${newHostAuthorityId},
          epoch = ${nextEpoch}::bigint,
          expires_at = ${expiresAtIso}::timestamptz,
          updated_at = now()
        where scope_id = ${scopeId}
          and lease_kind = 'host'
          and epoch = ${currentEpoch}::bigint
      `);

      await tx.execute(sql`
        insert into selective_sync.runner_lease_history (
          id, scope_id, lease_kind, epoch, owner_id, authority_id, reason
        ) values (
          ${randomUUID()}::uuid,
          ${scopeId},
          'host',
          ${nextEpoch}::bigint,
          ${newHostOwnerId},
          ${newHostAuthorityId},
          'explicit_host_transfer'
        )
      `);

      return this.readAuthorityLeaseStateTx(tx, scopeId);
    });
  }

  async transferRunnerAuthority(
    input: {
      readonly scopeId: string;
      readonly actorUserId: string;
      readonly newRunnerAuthorityId: string;
      readonly newRunnerOwnerId?: string;
      readonly explicitAuthorization: boolean;
      readonly expectedEpoch?: number;
      readonly leaseTtlMs?: number;
    },
    actor?: DbActorContext,
  ): Promise<PgAuthorityLeaseState> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const actorUserId = assertNonEmptyString(input.actorUserId, 'actorUserId', 128);
    const newRunnerAuthorityId = assertNonEmptyString(
      input.newRunnerAuthorityId,
      'newRunnerAuthorityId',
      128,
    );
    const leaseTtlMs = assertPositiveInt(input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, 'leaseTtlMs');
    const expiresAtIso = new Date(Date.now() + leaseTtlMs).toISOString();

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const leaseRes = await tx.execute(sql`
        select owner_id, epoch
        from selective_sync.runner_leases
        where scope_id = ${scopeId}
          and lease_kind = 'runner'
        for update
      `);
      const row = leaseRes.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-not-found',
          title: `Runner lease for scope '${scopeId}' not found`,
          status: 404,
          category: 'permanent',
          code: 'LEASE_NOT_FOUND',
          retriable: false,
        });
      }

      const currentOwner = String(row.owner_id);
      const currentEpoch = toSafeInteger(row.epoch, 'epoch');
      if (!input.explicitAuthorization || actorUserId !== currentOwner) {
        throw new ProblemException({
          type: 'urn:agentic:problem:authority-transfer-denied',
          title:
            'Explicit authorization from current runner owner is required to transfer runner authority',
          status: 403,
          category: 'security',
          code: 'AUTHORITY_TRANSFER_DENIED',
          retriable: false,
        });
      }
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== currentEpoch) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-epoch-conflict',
          title: `Expected runner epoch ${input.expectedEpoch}, found ${currentEpoch}`,
          status: 409,
          category: 'permanent',
          code: 'LEASE_EPOCH_CONFLICT',
          retriable: false,
        });
      }

      const nextOwner = input.newRunnerOwnerId
        ? assertNonEmptyString(input.newRunnerOwnerId, 'newRunnerOwnerId', 128)
        : currentOwner;
      const nextEpoch = currentEpoch + 1;

      await tx.execute(sql`
        update selective_sync.runner_leases
        set
          owner_id = ${nextOwner},
          authority_id = ${newRunnerAuthorityId},
          epoch = ${nextEpoch}::bigint,
          expires_at = ${expiresAtIso}::timestamptz,
          updated_at = now()
        where scope_id = ${scopeId}
          and lease_kind = 'runner'
          and epoch = ${currentEpoch}::bigint
      `);

      await tx.execute(sql`
        insert into selective_sync.runner_lease_history (
          id, scope_id, lease_kind, epoch, owner_id, authority_id, reason
        ) values (
          ${randomUUID()}::uuid,
          ${scopeId},
          'runner',
          ${nextEpoch}::bigint,
          ${nextOwner},
          ${newRunnerAuthorityId},
          'explicit_runner_transfer'
        )
      `);

      return this.readAuthorityLeaseStateTx(tx, scopeId);
    });
  }

  /**
   * REC-11: Durably bumps `runner_leases.epoch` strictly above `max(current, localEpoch, cloudKnownEpoch)`
   * after explicit Owner confirmation, preserving append-only lease history.
   */
  async bumpRunnerEpochAfterRestore(
    input: {
      readonly scopeId: string;
      readonly localEpoch: number;
      readonly cloudKnownEpoch: number;
      readonly ownerConfirmed: boolean;
      readonly divergentTaskIds: readonly string[];
      readonly leaseTtlMs?: number;
    },
    actor?: DbActorContext,
  ): Promise<{
    readonly newAuthorityEpoch: number;
    readonly flaggedBlockedTaskIds: readonly string[];
  }> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const localEpoch = assertNonNegativeInt(input.localEpoch, 'localEpoch');
    const cloudKnownEpoch = assertNonNegativeInt(input.cloudKnownEpoch, 'cloudKnownEpoch');
    const leaseTtlMs = assertPositiveInt(input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, 'leaseTtlMs');
    const expiresAtIso = new Date(Date.now() + leaseTtlMs).toISOString();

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

    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const leaseRes = await tx.execute(sql`
        select owner_id, authority_id, epoch
        from selective_sync.runner_leases
        where scope_id = ${scopeId}
          and lease_kind = 'runner'
        for update
      `);
      const row = leaseRes.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new ProblemException({
          type: 'urn:agentic:problem:lease-not-found',
          title: `Runner lease for scope '${scopeId}' not found`,
          status: 404,
          category: 'permanent',
          code: 'LEASE_NOT_FOUND',
          retriable: false,
        });
      }

      const currentEpoch = toSafeInteger(row.epoch, 'epoch');
      const ownerId = String(row.owner_id);
      const authorityId = String(row.authority_id);
      const nextEpoch = Math.max(currentEpoch, localEpoch, cloudKnownEpoch) + 1;

      await tx.execute(sql`
        update selective_sync.runner_leases
        set
          epoch = ${nextEpoch}::bigint,
          expires_at = ${expiresAtIso}::timestamptz,
          updated_at = now()
        where scope_id = ${scopeId}
          and lease_kind = 'runner'
          and epoch = ${currentEpoch}::bigint
      `);

      await tx.execute(sql`
        insert into selective_sync.runner_lease_history (
          id, scope_id, lease_kind, epoch, owner_id, authority_id, reason
        ) values (
          ${randomUUID()}::uuid,
          ${scopeId},
          'runner',
          ${nextEpoch}::bigint,
          ${ownerId},
          ${authorityId},
          'post_restore_epoch_bump'
        )
      `);

      return {
        newAuthorityEpoch: nextEpoch,
        flaggedBlockedTaskIds: [...input.divergentTaskIds],
      };
    });
  }

  async getAuthorityLeaseState(
    scopeId: string,
    actor?: DbActorContext,
  ): Promise<PgAuthorityLeaseState | null> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const check = await tx.execute(sql`
        select lease_kind
        from selective_sync.runner_leases
        where scope_id = ${validScope}
      `);
      if (check.rows.length === 0) return null;
      return this.readAuthorityLeaseStateTx(tx, validScope);
    });
  }

  async listLeaseHistory(
    scopeId: string,
    actor?: DbActorContext,
  ): Promise<readonly PgLeaseHistoryEntry[]> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        select *
        from selective_sync.runner_lease_history
        where scope_id = ${validScope}
        order by transferred_at asc, epoch asc
      `);
      return (res.rows as Record<string, unknown>[]).map((row) => ({
        id: String(row.id),
        scopeId: String(row.scope_id),
        leaseKind: String(row.lease_kind) === 'host' ? 'host' : 'runner',
        epoch: toSafeInteger(row.epoch, 'epoch'),
        ownerId: String(row.owner_id),
        authorityId: String(row.authority_id),
        reason: String(row.reason),
        transferredAt: toIsoString(row.transferred_at),
      }));
    });
  }

  private async readAuthorityLeaseStateTx(
    tx: EngTransaction,
    scopeId: string,
  ): Promise<PgAuthorityLeaseState> {
    const leasesRes = await tx.execute(sql`
      select *
      from selective_sync.runner_leases
      where scope_id = ${scopeId}
    `);
    const rows = leasesRes.rows as Record<string, unknown>[];
    const hostRow = rows.find((r) => String(r.lease_kind) === 'host');
    const runnerRow = rows.find((r) => String(r.lease_kind) === 'runner');
    if (!hostRow || !runnerRow) {
      throw new ProblemException({
        type: 'urn:agentic:problem:incomplete-lease-state',
        title: `Scope '${scopeId}' is missing host or runner lease record`,
        status: 500,
        category: 'permanent',
        code: 'INCOMPLETE_LEASE_STATE',
        retriable: false,
      });
    }

    const histRes = await tx.execute(sql`
      select count(*)::bigint as total
      from selective_sync.runner_lease_history
      where scope_id = ${scopeId}
    `);
    const historyCount = toSafeInteger(
      (histRes.rows[0] as Record<string, unknown>)?.total ?? 0,
      'total',
    );

    return {
      scopeId,
      hostOwnerId: String(hostRow.owner_id),
      hostAuthorityId: String(hostRow.authority_id),
      hostAuthorityEpoch: toSafeInteger(hostRow.epoch, 'host_epoch'),
      hostLeaseExpiresAt: toIsoString(hostRow.expires_at),
      runnerOwnerId: String(runnerRow.owner_id),
      runnerAuthorityId: String(runnerRow.authority_id),
      runnerAuthorityEpoch: toSafeInteger(runnerRow.epoch, 'runner_epoch'),
      runnerLeaseExpiresAt: toIsoString(runnerRow.expires_at),
      autoFailoverEnabled: false,
      hostAndRunnerTransferIndependent: true,
      leaseHistoryCount: historyCount,
    };
  }

  /**
   * Durably revokes a sync scope, halting future outbox publish/drain and inbox replay,
   * and invokes the registered `onScopeRevoked` callback (e.g., LiveKit server-side revocation /
   * `office.membership.changed` notification) after durable commit.
   */
  async revokeScope(
    input: {
      readonly scopeId: string;
      readonly reason: string;
      readonly revokedBy: string;
      readonly officeId?: string;
      readonly targetProfileId?: string;
      readonly liveKitRoomName?: string;
    },
    actor?: DbActorContext,
  ): Promise<ScopeRevokedEvent> {
    const scopeId = assertNonEmptyString(input.scopeId, 'scopeId', 128);
    const reason = assertNonEmptyString(input.reason, 'reason', 256);
    const revokedBy = assertNonEmptyString(input.revokedBy, 'revokedBy', 128);

    const revokedAt = await withActorTransaction(this.db, this.resolveActor(actor), async (tx) => {
      const res = await tx.execute(sql`
        insert into selective_sync.scope_streams (
          scope_id,
          revoked_at,
          revocation_reason,
          revoked_by,
          updated_at
        ) values (
          ${scopeId},
          now(),
          ${reason},
          ${revokedBy},
          now()
        )
        on conflict (scope_id) do update
        set
          revoked_at = coalesce(selective_sync.scope_streams.revoked_at, now()),
          revocation_reason = excluded.revocation_reason,
          revoked_by = excluded.revoked_by,
          updated_at = now()
        returning revoked_at
      `);
      return toIsoString((res.rows[0] as Record<string, unknown>)?.revoked_at);
    });

    const event: ScopeRevokedEvent = {
      eventType: 'office.membership.changed',
      scopeId,
      reason,
      revokedBy,
      revokedAt,
      ...(input.officeId ? { officeId: input.officeId } : {}),
      ...(input.targetProfileId ? { targetProfileId: input.targetProfileId } : {}),
      ...(input.liveKitRoomName ? { liveKitRoomName: input.liveKitRoomName } : {}),
    };

    this.logInfo('selective_sync.scope.revoked', {
      scopeId,
      revokedBy,
      reason,
      hasRevocationHook: Boolean(this.onScopeRevoked),
    });

    if (this.onScopeRevoked) {
      await this.onScopeRevoked(event);
    }

    return event;
  }

  async isScopeRevoked(scopeId: string, actor?: DbActorContext): Promise<boolean> {
    const validScope = assertNonEmptyString(scopeId, 'scopeId', 128);
    return withActorTransaction(this.db, this.resolveActor(actor), async (tx) =>
      this.checkScopeRevokedTx(tx, validScope),
    );
  }

  private async checkScopeRevokedTx(tx: EngTransaction, scopeId: string): Promise<boolean> {
    const res = await tx.execute(sql`
      select revoked_at
      from selective_sync.scope_streams
      where scope_id = ${scopeId}
    `);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row?.revoked_at !== null && row?.revoked_at !== undefined;
  }
}
