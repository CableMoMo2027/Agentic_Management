import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { RemoteRelayCommandEnvelopeSchema } from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';
import type {
  AllowedRemoteCommandKind,
  OutboundRemoteRelayController,
  PersistedRelayReplayResult,
  PersistedRelaySessionRecord,
  RelayJournalEntry,
  RemoteRelayPersistenceAdapter,
} from './remote-relay.js';

const PG_SCHEMA_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]*$/;
const REVOKED_KEY_SENTINEL = 'REVOKED';

export interface PgQueryResultLike<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount: number | null;
}

export interface PgClientLike {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResultLike<Row>>;
  release(): void;
}

export interface PgPoolLike {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResultLike<Row>>;
  connect(): Promise<PgClientLike>;
}

export interface RemoteRelayPgPersistenceOptions {
  readonly pool: PgPoolLike;
  /**
   * Dedicated PostgreSQL schema for runner relay durability (defaults to `runner_relay`).
   */
  readonly schema?: string;
  /**
   * Runner-local secret (at least 16 bytes) used via HKDF-SHA256 + AES-256-GCM to wrap
   * session AES keys at rest in PostgreSQL so raw keys are never stored in plaintext.
   */
  readonly keyEncryptionSecret: string | Buffer;
}

interface WrappedSessionKeyPayload {
  readonly v: 1;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

interface RelaySessionRow extends Record<string, unknown> {
  readonly session_id: string;
  readonly device_id: string;
  readonly owner_user_id: string;
  readonly sas_code: string;
  readonly sas_verified: boolean;
  readonly revoked: boolean;
  readonly expires_at_ms: string | number;
  readonly key_generation: number;
  readonly e2ee_frame_count: number;
  readonly frames_since_last_rotation: number;
  readonly shared_aes_key_enc: string;
}

interface RelayJournalRow extends Record<string, unknown> {
  readonly journal_seq: string | number;
  readonly session_id: string;
  readonly command_id: string;
  readonly kind: AllowedRemoteCommandKind;
  readonly status: 'accepted' | 'executed';
  readonly key_generation: number;
  readonly key_rotated: boolean;
  readonly dispatch_result: Record<string, unknown> | null;
  readonly recorded_at: Date | string;
}

/**
 * Durable PostgreSQL persistence adapter for `OutboundRemoteRelayController`.
 *
 * - Stores paired sessions (with AES-256-GCM wrapped session keys, `keyGeneration`,
 *   frame rotation counters, SAS verification, and revocation status).
 * - Persists `seenCommandIds` and `seenNonces` independently per session inside a
 *   PostgreSQL transaction so anti-replay survives runner restarts and concurrent races.
 * - Shreds stored session key ciphertext upon revocation.
 */
export class RemoteRelayPgPersistence implements RemoteRelayPersistenceAdapter {
  private readonly pool: PgPoolLike;
  private readonly schema: string;
  private readonly wrappingKey: Buffer;

  constructor(options: RemoteRelayPgPersistenceOptions) {
    const schema = options.schema ?? 'runner_relay';
    if (!PG_SCHEMA_IDENTIFIER_REGEX.test(schema)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-schema',
        title: 'PostgreSQL relay schema name must match ^[a-z_][a-z0-9_]*$',
        status: 400,
        category: 'permanent',
        code: 'INVALID_RELAY_SCHEMA',
        retriable: false,
      });
    }
    const secretBuf =
      typeof options.keyEncryptionSecret === 'string'
        ? Buffer.from(options.keyEncryptionSecret, 'utf8')
        : Buffer.from(options.keyEncryptionSecret);
    if (secretBuf.length < 16) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-storage-key',
        title: 'Relay persistence keyEncryptionSecret must be at least 16 bytes',
        status: 400,
        category: 'security',
        code: 'INVALID_RELAY_STORAGE_KEY',
        retriable: false,
      });
    }
    this.pool = options.pool;
    this.schema = schema;
    this.wrappingKey = Buffer.from(
      hkdfSync(
        'sha256',
        secretBuf,
        Buffer.from('agentic-relay-pg-wrap-v1', 'utf8'),
        Buffer.from('session-key-wrap', 'utf8'),
        32,
      ),
    );
    secretBuf.fill(0);
  }

  private table(name: string): string {
    return `"${this.schema}"."${name}"`;
  }

  private wrapSessionKey(session: PersistedRelaySessionRecord): string {
    if (session.revoked || session.sharedAesKey.length === 0) {
      return REVOKED_KEY_SENTINEL;
    }
    const iv = randomBytes(12);
    const aad = `relay-session-key:${session.sessionId}:${session.keyGeneration}`;
    const cipher = createCipheriv('aes-256-gcm', this.wrappingKey, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(session.sharedAesKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload: WrappedSessionKeyPayload = {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: encrypted.toString('base64'),
    };
    return JSON.stringify(payload);
  }

  private unwrapSessionKey(
    encoded: string,
    sessionId: string,
    keyGeneration: number,
    revoked: boolean,
  ): Buffer {
    if (revoked || encoded === REVOKED_KEY_SENTINEL) {
      return Buffer.alloc(0);
    }
    try {
      const parsed = JSON.parse(encoded) as Partial<WrappedSessionKeyPayload>;
      if (
        parsed.v !== 1 ||
        typeof parsed.iv !== 'string' ||
        typeof parsed.tag !== 'string' ||
        typeof parsed.ct !== 'string'
      ) {
        throw new Error('Invalid wrapped key payload shape');
      }
      const iv = Buffer.from(parsed.iv, 'base64');
      const tag = Buffer.from(parsed.tag, 'base64');
      const ct = Buffer.from(parsed.ct, 'base64');
      const aad = `relay-session-key:${sessionId}:${keyGeneration}`;
      const decipher = createDecipheriv('aes-256-gcm', this.wrappingKey, iv);
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-key-unwrap-failed',
        title: 'Failed to authenticate or unwrap persisted relay session key',
        status: 500,
        category: 'security',
        code: 'RELAY_KEY_UNWRAP_FAILED',
        retriable: false,
      });
    }
  }

  async ensureSchema(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('relay_sessions')} (
        session_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        sas_code TEXT NOT NULL,
        sas_verified BOOLEAN NOT NULL DEFAULT FALSE,
        revoked BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at_ms BIGINT NOT NULL,
        key_generation INTEGER NOT NULL DEFAULT 0,
        e2ee_frame_count INTEGER NOT NULL DEFAULT 0,
        frames_since_last_rotation INTEGER NOT NULL DEFAULT 0,
        shared_aes_key_enc TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('relay_seen_commands')} (
        session_id TEXT NOT NULL REFERENCES ${this.table('relay_sessions')}(session_id) ON DELETE CASCADE,
        command_id TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (session_id, command_id)
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('relay_seen_nonces')} (
        session_id TEXT NOT NULL REFERENCES ${this.table('relay_sessions')}(session_id) ON DELETE CASCADE,
        nonce TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (session_id, nonce)
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.table('relay_command_journal')} (
        journal_seq BIGSERIAL PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES ${this.table('relay_sessions')}(session_id) ON DELETE CASCADE,
        command_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        key_generation INTEGER NOT NULL DEFAULT 0,
        key_rotated BOOLEAN NOT NULL DEFAULT FALSE,
        dispatch_result JSONB,
        recorded_at TIMESTAMPTZ NOT NULL
      )
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_relay_command_journal_session_seq
      ON ${this.table('relay_command_journal')} (session_id, journal_seq)
    `);
  }

  async getServerTimeMs(): Promise<number> {
    const res = await this.pool.query<{ readonly now_ms: string | number }>(
      'SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms',
    );
    const row = res.rows[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-db-clock-failed',
        title: 'PostgreSQL server clock query returned no rows',
        status: 500,
        category: 'transient',
        code: 'RELAY_DB_CLOCK_FAILED',
        retriable: true,
      });
    }
    return Number(row.now_ms);
  }

  async saveSession(session: PersistedRelaySessionRecord): Promise<void> {
    const wrappedKey = this.wrapSessionKey(session);
    await this.pool.query(
      `
      INSERT INTO ${this.table('relay_sessions')} (
        session_id,
        device_id,
        owner_user_id,
        sas_code,
        sas_verified,
        revoked,
        expires_at_ms,
        key_generation,
        e2ee_frame_count,
        frames_since_last_rotation,
        shared_aes_key_enc
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (session_id) DO UPDATE SET
        sas_verified = EXCLUDED.sas_verified,
        revoked = EXCLUDED.revoked,
        expires_at_ms = EXCLUDED.expires_at_ms,
        key_generation = EXCLUDED.key_generation,
        e2ee_frame_count = EXCLUDED.e2ee_frame_count,
        frames_since_last_rotation = EXCLUDED.frames_since_last_rotation,
        shared_aes_key_enc = EXCLUDED.shared_aes_key_enc,
        updated_at = now()
      `,
      [
        session.sessionId,
        session.deviceId,
        session.ownerUserId,
        session.sasCode,
        session.sasVerified,
        session.revoked,
        Math.trunc(session.expiresAtMs),
        session.keyGeneration,
        session.e2eeFrameCount,
        session.framesSinceLastRotation,
        wrappedKey,
      ],
    );
  }

  async updateSessionState(session: PersistedRelaySessionRecord): Promise<void> {
    const wrappedKey = this.wrapSessionKey(session);
    await this.pool.query(
      `
      UPDATE ${this.table('relay_sessions')}
      SET
        sas_verified = $2,
        revoked = $3,
        expires_at_ms = $4,
        key_generation = $5,
        e2ee_frame_count = $6,
        frames_since_last_rotation = $7,
        shared_aes_key_enc = $8,
        updated_at = now()
      WHERE session_id = $1
      `,
      [
        session.sessionId,
        session.sasVerified,
        session.revoked,
        Math.trunc(session.expiresAtMs),
        session.keyGeneration,
        session.e2eeFrameCount,
        session.framesSinceLastRotation,
        wrappedKey,
      ],
    );
  }

  async loadAllSessions(): Promise<readonly PersistedRelaySessionRecord[]> {
    const res = await this.pool.query<RelaySessionRow>(
      `
      SELECT
        session_id,
        device_id,
        owner_user_id,
        sas_code,
        sas_verified,
        revoked,
        expires_at_ms,
        key_generation,
        e2ee_frame_count,
        frames_since_last_rotation,
        shared_aes_key_enc
      FROM ${this.table('relay_sessions')}
      ORDER BY created_at ASC, session_id ASC
      `,
    );
    return res.rows.map((row) => ({
      sessionId: row.session_id,
      deviceId: row.device_id,
      ownerUserId: row.owner_user_id,
      sasCode: row.sas_code,
      sasVerified: row.sas_verified,
      revoked: row.revoked,
      expiresAtMs: Number(row.expires_at_ms),
      keyGeneration: row.key_generation,
      e2eeFrameCount: row.e2ee_frame_count,
      framesSinceLastRotation: row.frames_since_last_rotation,
      sharedAesKey: this.unwrapSessionKey(
        row.shared_aes_key_enc,
        row.session_id,
        row.key_generation,
        row.revoked,
      ),
    }));
  }

  async claimAntiReplay(input: {
    readonly sessionId: string;
    readonly commandId: string;
    readonly nonce: string;
  }): Promise<PersistedRelayReplayResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cmdRes = await client.query(
        `
        INSERT INTO ${this.table('relay_seen_commands')} (session_id, command_id)
        VALUES ($1, $2)
        ON CONFLICT (session_id, command_id) DO NOTHING
        `,
        [input.sessionId, input.commandId],
      );
      if ((cmdRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return { accepted: false, duplicateReason: 'command_id' };
      }

      const nonceRes = await client.query(
        `
        INSERT INTO ${this.table('relay_seen_nonces')} (session_id, nonce)
        VALUES ($1, $2)
        ON CONFLICT (session_id, nonce) DO NOTHING
        `,
        [input.sessionId, input.nonce],
      );
      if ((nonceRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return { accepted: false, duplicateReason: 'nonce' };
      }

      await client.query('COMMIT');
      return { accepted: true };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async recordJournalAndSessionUpdate(input: {
    readonly session: PersistedRelaySessionRecord;
    readonly entry: Omit<RelayJournalEntry, 'journalSeq' | 'decryptedPreview'>;
  }): Promise<{ readonly journalSeq: number }> {
    const client = await this.pool.connect();
    const wrappedKey = this.wrapSessionKey(input.session);
    try {
      await client.query('BEGIN');
      await client.query(
        `
        UPDATE ${this.table('relay_sessions')}
        SET
          sas_verified = $2,
          revoked = $3,
          expires_at_ms = $4,
          key_generation = $5,
          e2ee_frame_count = $6,
          frames_since_last_rotation = $7,
          shared_aes_key_enc = $8,
          updated_at = now()
        WHERE session_id = $1
        `,
        [
          input.session.sessionId,
          input.session.sasVerified,
          input.session.revoked,
          Math.trunc(input.session.expiresAtMs),
          input.session.keyGeneration,
          input.session.e2eeFrameCount,
          input.session.framesSinceLastRotation,
          wrappedKey,
        ],
      );

      const inserted = await client.query<{ readonly journal_seq: string | number }>(
        `
        INSERT INTO ${this.table('relay_command_journal')} (
          session_id,
          command_id,
          kind,
          status,
          key_generation,
          key_rotated,
          dispatch_result,
          recorded_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz)
        RETURNING journal_seq
        `,
        [
          input.entry.sessionId,
          input.entry.commandId,
          input.entry.kind,
          input.entry.status,
          input.entry.keyGeneration ?? 0,
          input.entry.keyRotated ?? false,
          input.entry.dispatchResult !== undefined
            ? JSON.stringify(input.entry.dispatchResult)
            : null,
          input.entry.recordedAt,
        ],
      );
      await client.query('COMMIT');
      const row = inserted.rows[0];
      if (!row) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:relay-journal-insert-failed',
          title: 'Failed to persist remote relay command journal entry',
          status: 500,
          category: 'transient',
          code: 'RELAY_JOURNAL_INSERT_FAILED',
          retriable: true,
        });
      }
      return { journalSeq: Number(row.journal_seq) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listJournalSince(
    sessionId: string,
    afterSeq: number,
  ): Promise<readonly RelayJournalEntry[]> {
    const res = await this.pool.query<RelayJournalRow>(
      `
      SELECT
        journal_seq,
        session_id,
        command_id,
        kind,
        status,
        key_generation,
        key_rotated,
        dispatch_result,
        recorded_at
      FROM ${this.table('relay_command_journal')}
      WHERE session_id = $1 AND journal_seq > $2
      ORDER BY journal_seq ASC
      `,
      [sessionId, afterSeq],
    );
    return res.rows.map((row) => ({
      journalSeq: Number(row.journal_seq),
      sessionId: row.session_id,
      commandId: row.command_id,
      kind: row.kind,
      status: row.status,
      keyGeneration: row.key_generation,
      ...(row.key_rotated ? { keyRotated: true } : {}),
      ...(row.dispatch_result !== null ? { dispatchResult: row.dispatch_result } : {}),
      recordedAt:
        row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
    }));
  }
}

export interface RelayCommandAckError {
  readonly code: string;
  readonly status: number;
  readonly title: string;
  readonly category: string;
}

export interface RelayCommandAckPayload {
  readonly sessionId: string;
  readonly commandId: string;
  readonly status: 'executed' | 'rejected';
  readonly journalSeq?: number;
  readonly keyGeneration?: number;
  readonly keyRotated?: boolean;
  readonly dispatchResult?: Record<string, unknown>;
  readonly recordedAt?: string;
  readonly error?: RelayCommandAckError;
}

export interface RelayPollBatchResult {
  readonly processed: number;
  readonly rejected: number;
  readonly nextSeq: number;
  readonly acks: readonly RelayCommandAckPayload[];
}

export interface OutboundRemoteRelayClientOptions {
  readonly relayBaseUrl: string;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly controller: OutboundRemoteRelayController;
  readonly authToken?: string;
  readonly mode?: 'sse' | 'poll';
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onAckSent?: (ack: RelayCommandAckPayload) => void;
  readonly onError?: (err: Error) => void;
}

export interface OutboundRemoteRelayClientStats {
  readonly outboundOnly: true;
  readonly inboundPort: null;
  readonly connected: boolean;
  readonly processedCount: number;
  readonly rejectedCount: number;
  readonly ackCount: number;
  readonly lastError: string | null;
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
}

function parseSseFrames(buffer: string): {
  readonly events: readonly ParsedSseEvent[];
  readonly remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const remainder = parts.pop() ?? '';
  const events: ParsedSseEvent[] = [];

  for (const chunk of parts) {
    const trimmed = chunk.trim();
    if (trimmed.length === 0) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of chunk.split('\n')) {
      if (rawLine.startsWith(':') || rawLine.length === 0) continue;
      if (rawLine.startsWith('event:')) {
        eventName = rawLine.slice('event:'.length).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice('data:'.length).trimStart());
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join('\n') });
    }
  }

  return { events, remainder };
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError';
}

function extractCommandIdSafely(raw: unknown): string {
  if (typeof raw === 'object' && raw !== null && 'commandId' in raw) {
    const candidate = (raw as { commandId?: unknown }).commandId;
    if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128) {
      return candidate;
    }
  }
  return 'unknown';
}

/**
 * Outbound-only HTTP/SSE & polling remote relay client (`P08-02`, `API_SPECIFICATION.md`, `SEC-13`).
 *
 * - Initiates all HTTP/SSE connections OUTBOUND from the local runner to the relay server.
 * - Opens ZERO inbound listening ports (`inboundPort === null`, `outboundOnly === true`).
 * - Enforces TLS (`https://` / `wss://`) for all non-loopback relay endpoints.
 * - Validates every incoming envelope strictly with `RemoteRelayCommandEnvelopeSchema` (Zod).
 * - Never sends E2EE plaintext previews, session keys, or SAS codes back to the relay server.
 */
export class OutboundRemoteRelayClient {
  readonly outboundOnly = true as const;
  readonly inboundPort = null;

  private readonly relayBaseUrl: string;
  private readonly sessionId: string;
  private readonly deviceId: string;
  private readonly controller: OutboundRemoteRelayController;
  private readonly authToken: string | undefined;
  private readonly mode: 'sse' | 'poll';
  private readonly pollIntervalMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly onAckSent: ((ack: RelayCommandAckPayload) => void) | undefined;
  private readonly onError: ((err: Error) => void) | undefined;

  private abortController: AbortController | null = null;
  private backgroundLoop: Promise<void> | null = null;
  private connected = false;
  private lastPollSeq = 0;
  private processedCount = 0;
  private rejectedCount = 0;
  private ackCount = 0;
  private lastError: string | null = null;

  constructor(options: OutboundRemoteRelayClientOptions) {
    options.controller.assertRelayEndpointSecure(options.relayBaseUrl);
    this.relayBaseUrl = options.relayBaseUrl.replace(/\/+$/, '');
    this.sessionId = options.sessionId;
    this.deviceId = options.deviceId;
    this.controller = options.controller;
    this.authToken = options.authToken;
    this.mode = options.mode ?? 'sse';
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 250);
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.onAckSent = options.onAckSent;
    this.onError = options.onError;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'x-runner-device-id': this.deviceId,
      ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}),
      ...extra,
    };
  }

  isConnected(): boolean {
    return this.connected;
  }

  getStats(): OutboundRemoteRelayClientStats {
    return {
      outboundOnly: true,
      inboundPort: null,
      connected: this.connected,
      processedCount: this.processedCount,
      rejectedCount: this.rejectedCount,
      ackCount: this.ackCount,
      lastError: this.lastError,
    };
  }

  private async sendAck(ack: RelayCommandAckPayload, signal?: AbortSignal): Promise<void> {
    const url = `${this.relayBaseUrl}/v1/relay/sessions/${encodeURIComponent(this.sessionId)}/acks`;
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: this.buildHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(ack),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-ack-failed',
        title: `Relay server rejected command ack with HTTP ${response.status}`,
        status: 502,
        category: 'transient',
        code: 'RELAY_ACK_FAILED',
        retriable: true,
      });
    }
    this.ackCount += 1;
    this.onAckSent?.(ack);
  }

  private async processEnvelope(
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<RelayCommandAckPayload> {
    const parsed = RemoteRelayCommandEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      const ack: RelayCommandAckPayload = {
        sessionId: this.sessionId,
        commandId: extractCommandIdSafely(raw),
        status: 'rejected',
        error: {
          code: 'INVALID_RELAY_COMMAND',
          status: 400,
          title: 'Remote relay command envelope failed schema validation',
          category: 'permanent',
        },
      };
      this.rejectedCount += 1;
      await this.sendAck(ack, signal);
      return ack;
    }

    if (parsed.data.sessionId !== this.sessionId) {
      const ack: RelayCommandAckPayload = {
        sessionId: this.sessionId,
        commandId: parsed.data.commandId,
        status: 'rejected',
        error: {
          code: 'RELAY_SESSION_MISMATCH',
          status: 403,
          title: 'Command envelope sessionId does not match outbound relay session',
          category: 'security',
        },
      };
      this.rejectedCount += 1;
      await this.sendAck(ack, signal);
      return ack;
    }

    try {
      const normalizedEnvelope = {
        sessionId: parsed.data.sessionId,
        commandId: parsed.data.commandId,
        nonce: parsed.data.nonce,
        kind: parsed.data.kind,
        ...(parsed.data.taskId !== undefined ? { taskId: parsed.data.taskId } : {}),
        ...(parsed.data.revision !== undefined ? { revision: parsed.data.revision } : {}),
        ...(parsed.data.actionDigest !== undefined
          ? { actionDigest: parsed.data.actionDigest }
          : {}),
        ...(parsed.data.e2eeFrame !== undefined ? { e2eeFrame: parsed.data.e2eeFrame } : {}),
        expiresAtMs: parsed.data.expiresAtMs,
      };
      const entry = await this.controller.handleIncomingCommandAsync(normalizedEnvelope);
      const ack: RelayCommandAckPayload = {
        sessionId: entry.sessionId,
        commandId: entry.commandId,
        status: 'executed',
        journalSeq: entry.journalSeq,
        ...(entry.keyGeneration !== undefined ? { keyGeneration: entry.keyGeneration } : {}),
        ...(entry.keyRotated !== undefined ? { keyRotated: entry.keyRotated } : {}),
        ...(entry.dispatchResult !== undefined ? { dispatchResult: entry.dispatchResult } : {}),
        recordedAt: entry.recordedAt,
      };
      this.processedCount += 1;
      await this.sendAck(ack, signal);
      return ack;
    } catch (err) {
      if (err instanceof RunnerProblemError) {
        const ack: RelayCommandAckPayload = {
          sessionId: this.sessionId,
          commandId: parsed.data.commandId,
          status: 'rejected',
          error: {
            code: err.problem.code,
            status: err.problem.status,
            title: err.problem.title,
            category: err.problem.category,
          },
        };
        this.rejectedCount += 1;
        await this.sendAck(ack, signal);
        return ack;
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.lastError = errorObj.message;
      this.rejectedCount += 1;
      const ack: RelayCommandAckPayload = {
        sessionId: this.sessionId,
        commandId: parsed.data.commandId,
        status: 'rejected',
        error: {
          code: 'RELAY_DISPATCH_FAILED',
          status: 500,
          title: 'Authorized command dispatch failed on local runner',
          category: 'transient',
        },
      };
      await this.sendAck(ack, signal);
      this.onError?.(errorObj);
      throw errorObj;
    }
  }

  /**
   * Executes a single outbound HTTP poll against the relay server, validating and executing
   * any queued command envelopes and posting sanitized acks back outbound.
   */
  async pollOnce(signal?: AbortSignal): Promise<RelayPollBatchResult> {
    const url = `${this.relayBaseUrl}/v1/relay/sessions/${encodeURIComponent(this.sessionId)}/commands?afterSeq=${this.lastPollSeq}`;
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: this.buildHeaders({ accept: 'application/json' }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-poll-failed',
        title: `Relay poll endpoint returned HTTP ${response.status}`,
        status: 502,
        category: 'transient',
        code: 'RELAY_POLL_FAILED',
        retriable: true,
      });
    }

    const body = (await response.json()) as {
      readonly commands?: unknown;
      readonly nextSeq?: unknown;
    };
    if (!body || !Array.isArray(body.commands)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-poll-payload',
        title: 'Relay poll response did not contain a commands array',
        status: 502,
        category: 'permanent',
        code: 'INVALID_RELAY_POLL_PAYLOAD',
        retriable: false,
      });
    }

    const acks: RelayCommandAckPayload[] = [];
    let processed = 0;
    let rejected = 0;

    for (const rawCmd of body.commands) {
      const ack = await this.processEnvelope(rawCmd, signal);
      acks.push(ack);
      if (ack.status === 'executed') {
        processed += 1;
      } else {
        rejected += 1;
      }
    }

    if (typeof body.nextSeq === 'number' && Number.isInteger(body.nextSeq) && body.nextSeq >= 0) {
      this.lastPollSeq = body.nextSeq;
    } else {
      this.lastPollSeq += body.commands.length;
    }

    return {
      processed,
      rejected,
      nextSeq: this.lastPollSeq,
      acks,
    };
  }

  /**
   * Starts the outbound relay client (`sse` push stream or `poll` loop).
   * Resolves once the outbound connection is established (SSE HTTP 200) or first poll completes.
   */
  async start(): Promise<void> {
    if (this.abortController) {
      return;
    }
    const ac = new AbortController();
    this.abortController = ac;

    if (this.mode === 'poll') {
      await this.pollOnce(ac.signal);
      this.connected = true;
      this.backgroundLoop = this.runPollLoop(ac.signal);
      return;
    }

    const sseUrl = `${this.relayBaseUrl}/v1/relay/sessions/${encodeURIComponent(this.sessionId)}/events`;
    const response = await this.fetchFn(sseUrl, {
      method: 'GET',
      headers: this.buildHeaders({ accept: 'text/event-stream' }),
      signal: ac.signal,
    });
    if (!response.ok || !response.body) {
      this.abortController = null;
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-sse-connect-failed',
        title: `Outbound SSE relay connection failed with HTTP ${response.status}`,
        status: 502,
        category: 'transient',
        code: 'RELAY_SSE_CONNECT_FAILED',
        retriable: true,
      });
    }
    this.connected = true;
    this.backgroundLoop = this.pumpSseStream(response.body, ac.signal);
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.pollIntervalMs);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (signal.aborted) break;
        try {
          await this.pollOnce(signal);
        } catch (err) {
          if (signal.aborted || isAbortError(err)) break;
          const errorObj = err instanceof Error ? err : new Error(String(err));
          this.lastError = errorObj.message;
          this.onError?.(errorObj);
        }
      }
    } finally {
      this.connected = false;
    }
  }

  private async pumpSseStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffered = '';
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffered += decoder.decode(value, { stream: true });
          const parsed = parseSseFrames(buffered);
          buffered = parsed.remainder;
          for (const evt of parsed.events) {
            if (evt.event !== 'command' && evt.event !== 'message') {
              continue;
            }
            let rawEnvelope: unknown;
            try {
              rawEnvelope = JSON.parse(evt.data);
            } catch {
              await this.processEnvelope(evt.data, signal);
              continue;
            }
            try {
              await this.processEnvelope(rawEnvelope, signal);
            } catch (err) {
              if (signal.aborted || isAbortError(err)) break;
              const errorObj = err instanceof Error ? err : new Error(String(err));
              this.lastError = errorObj.message;
              this.onError?.(errorObj);
            }
          }
        }
      }
    } catch (err) {
      if (!signal.aborted && !isAbortError(err)) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        this.lastError = errorObj.message;
        this.onError?.(errorObj);
      }
    } finally {
      this.connected = false;
      try {
        await reader.cancel();
      } catch {
        // Reader may already be closed when stream aborts on stop().
      }
      reader.releaseLock();
    }
  }

  async stop(): Promise<void> {
    const ac = this.abortController;
    const loop = this.backgroundLoop;
    this.abortController = null;
    this.backgroundLoop = null;
    if (ac) {
      ac.abort();
    }
    if (loop) {
      await loop;
    }
    this.connected = false;
  }
}
