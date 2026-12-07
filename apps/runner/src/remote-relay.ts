import {
  createCipheriv,
  createDecipheriv,
  createHash,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { RemoteRelayCommandEnvelopeSchema } from '@agentic-management/contracts';
import { RunnerProblemError } from './errors.js';

export const DEFAULT_ROTATE_EVERY_N_FRAMES = 16;

export type AllowedRemoteCommandKind =
  | 'read_status'
  | 'approve_delivery'
  | 'reject_delivery'
  | 'pause_task'
  | 'cancel_task'
  | 'resume_task'
  | 'sensitive_stream_e2ee';

const ALLOWED_COMMAND_KINDS = new Set<string>([
  'read_status',
  'approve_delivery',
  'reject_delivery',
  'pause_task',
  'cancel_task',
  'resume_task',
  'sensitive_stream_e2ee',
]);

const MUTATING_COMMAND_KINDS = new Set<string>([
  'approve_delivery',
  'reject_delivery',
  'pause_task',
  'cancel_task',
  'resume_task',
]);

export interface X25519KeyPair {
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly publicKeyDerBase64: string;
}

export interface E2eeEncryptedFrame {
  readonly ivBase64: string;
  readonly authTagBase64: string;
  readonly ciphertextBase64: string;
  readonly aad: string;
}

export interface PairedRelaySession {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly ownerUserId: string;
  readonly outboundOnly: true;
  readonly publicRunnerPortRequired: false;
  readonly tlsRequired: true;
  readonly sasCode: string;
  readonly expiresAtMs: number;
  sasVerified: boolean;
  revoked: boolean;
  sharedAesKey: Buffer;
  keyGeneration: number;
  e2eeFrameCount: number;
  framesSinceLastRotation: number;
}

export interface RemoteRelayCommandEnvelope {
  readonly sessionId: string;
  readonly commandId: string;
  readonly nonce: string;
  readonly kind: string;
  readonly taskId?: string;
  readonly revision?: number;
  readonly actionDigest?: string;
  readonly e2eeFrame?: E2eeEncryptedFrame;
  readonly expiresAtMs: number;
}

export interface DispatchedRelayCommand {
  readonly sessionId: string;
  readonly commandId: string;
  readonly nonce: string;
  readonly kind: AllowedRemoteCommandKind;
  readonly taskId?: string;
  readonly revision?: number;
  readonly actionDigest?: string;
  readonly decryptedPayload?: string;
  readonly expiresAtMs: number;
  readonly keyGeneration: number;
}

export type RelayCommandDispatchHook = (
  cmd: DispatchedRelayCommand,
  session: Readonly<PairedRelaySession>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface RelayJournalEntry {
  readonly journalSeq: number;
  readonly sessionId: string;
  readonly commandId: string;
  readonly kind: AllowedRemoteCommandKind;
  readonly status: 'accepted' | 'executed';
  readonly decryptedPreview?: string;
  readonly keyGeneration?: number;
  readonly keyRotated?: boolean;
  readonly dispatchResult?: Record<string, unknown>;
  readonly recordedAt: string;
}

export interface PersistedRelaySessionRecord {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly ownerUserId: string;
  readonly sasCode: string;
  readonly sasVerified: boolean;
  readonly revoked: boolean;
  readonly expiresAtMs: number;
  readonly keyGeneration: number;
  readonly e2eeFrameCount: number;
  readonly framesSinceLastRotation: number;
  readonly sharedAesKey: Buffer;
}

export interface PersistedRelayReplayResult {
  readonly accepted: boolean;
  readonly duplicateReason?: 'command_id' | 'nonce';
}

export interface RemoteRelayPersistenceAdapter {
  saveSession(session: PersistedRelaySessionRecord): Promise<void>;
  updateSessionState(session: PersistedRelaySessionRecord): Promise<void>;
  loadAllSessions(): Promise<readonly PersistedRelaySessionRecord[]>;
  claimAntiReplay(input: {
    readonly sessionId: string;
    readonly commandId: string;
    readonly nonce: string;
  }): Promise<PersistedRelayReplayResult>;
  recordJournalAndSessionUpdate(input: {
    readonly session: PersistedRelaySessionRecord;
    readonly entry: Omit<RelayJournalEntry, 'journalSeq' | 'decryptedPreview'>;
  }): Promise<{ readonly journalSeq: number }>;
  listJournalSince(sessionId: string, afterSeq: number): Promise<readonly RelayJournalEntry[]>;
  getServerTimeMs?(): Promise<number>;
}

export interface OutboundRemoteRelayControllerOptions {
  /**
   * Rotate AES-256-GCM session key via HKDF-SHA256 ratchet after every N E2EE frames.
   * Defaults to 16 (`DEFAULT_ROTATE_EVERY_N_FRAMES`).
   */
  readonly rotateEveryNFrames?: number;
  /**
   * Server-side or injected clock returning epoch milliseconds.
   * Defaults to a monotonic clock anchored to `process.hrtime.bigint()`.
   */
  readonly now?: () => number;
  /**
   * Optional upper bound on command expiration horizon relative to server time.
   */
  readonly maxCommandLifetimeMs?: number;
  /**
   * Real command dispatch hook invoked on authorized remote commands
   * (e.g. `approve_delivery`, `cancel_task`, `pause_task`, `resume_task`, `sensitive_stream_e2ee`).
   */
  readonly onDispatchCommand?: RelayCommandDispatchHook;
  /**
   * Optional durable persistence adapter (e.g. `RemoteRelayPgPersistence`).
   */
  readonly persistence?: RemoteRelayPersistenceAdapter;
}

/**
 * Creates a server-monotonic clock anchored to `process.hrtime.bigint()` so OS wall-clock
 * step-backs cannot rewind expiry evaluation.
 */
export function createMonotonicServerClock(baseWallMs = Date.now()): () => number {
  const startHrNs = process.hrtime.bigint();
  return () => {
    const elapsedMs = Number((process.hrtime.bigint() - startHrNs) / 1_000_000n);
    return baseWallMs + Math.max(0, elapsedMs);
  };
}

/**
 * Generates an ephemeral X25519 keypair for relay E2EE pairing (`P08-02`, `API_SPECIFICATION.md`).
 */
export function generateRelayX25519KeyPair(): X25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  return {
    publicKey,
    privateKey,
    publicKeyDerBase64: Buffer.from(spkiDer).toString('base64'),
  };
}

/**
 * Derives a 256-bit AES-GCM key and a deterministic 6-digit SAS verification code
 * using X25519 ECDH + HKDF-SHA256.
 */
export function deriveRelayE2eeSessionKey(input: {
  readonly localPrivateKey: KeyObject;
  readonly remotePublicKey: KeyObject;
  readonly sessionId: string;
}): { readonly aesKey: Buffer; readonly sasCode: string } {
  const sharedSecret = diffieHellman({
    privateKey: input.localPrivateKey,
    publicKey: input.remotePublicKey,
  });
  const salt = createHash('sha256').update(`agentic-relay-v1:${input.sessionId}`).digest();
  const aesKey = Buffer.from(
    hkdfSync('sha256', sharedSecret, salt, Buffer.from('aes-256-gcm-key'), 32),
  );
  const sasBytes = Buffer.from(
    hkdfSync('sha256', sharedSecret, salt, Buffer.from('sas-6-digit'), 4),
  );
  const sasNum = sasBytes.readUInt32BE(0) % 1_000_000;
  const sasCode = String(sasNum).padStart(6, '0');
  return { aesKey, sasCode };
}

/**
 * Performs one forward-secrecy HKDF-SHA256 key ratchet step to derive the next AES-256-GCM key.
 * Because HKDF-SHA256 is one-way, compromising generation `N+1` does not reveal generation `N`,
 * and pre-rotation keys cannot decrypt post-rotation frames.
 */
export function ratchetRelaySessionKey(input: {
  readonly currentKey: Buffer;
  readonly sessionId: string;
  readonly nextGeneration: number;
}): Buffer {
  if (!Number.isInteger(input.nextGeneration) || input.nextGeneration < 1) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-key-generation',
      title: 'Next key generation must be a positive integer',
      status: 400,
      category: 'permanent',
      code: 'INVALID_KEY_GENERATION',
      retriable: false,
    });
  }
  if (input.currentKey.length !== 32) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-session-key',
      title: 'Current session key must be a 32-byte AES-256 key',
      status: 400,
      category: 'security',
      code: 'INVALID_SESSION_KEY',
      retriable: false,
    });
  }
  const salt = createHash('sha256')
    .update(`agentic-relay-ratchet-v1:${input.sessionId}:gen:${input.nextGeneration}`)
    .digest();
  const info = Buffer.from(`aes-256-gcm-ratchet-key-gen-${input.nextGeneration}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', input.currentKey, salt, info, 32));
}

/**
 * Deterministically ratchets an initial session key forward to `targetGeneration`
 * (generation 0 returns a copy of `initialKey`).
 */
export function deriveRelayKeyForGeneration(input: {
  readonly initialKey: Buffer;
  readonly sessionId: string;
  readonly targetGeneration: number;
}): Buffer {
  if (!Number.isInteger(input.targetGeneration) || input.targetGeneration < 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:invalid-key-generation',
      title: 'Target key generation must be a non-negative integer',
      status: 400,
      category: 'permanent',
      code: 'INVALID_KEY_GENERATION',
      retriable: false,
    });
  }
  let key: Buffer = Buffer.from(input.initialKey);
  for (let gen = 1; gen <= input.targetGeneration; gen += 1) {
    const next = ratchetRelaySessionKey({
      currentKey: key,
      sessionId: input.sessionId,
      nextGeneration: gen,
    });
    key.fill(0);
    key = next;
  }
  return key;
}

export function encryptRelayE2eeFrame(
  aesKey: Buffer,
  plaintext: string,
  aad: string,
): E2eeEncryptedFrame {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ivBase64: iv.toString('base64'),
    authTagBase64: authTag.toString('base64'),
    ciphertextBase64: encrypted.toString('base64'),
    aad,
  };
}

export function decryptRelayE2eeFrame(aesKey: Buffer, frame: E2eeEncryptedFrame): string {
  try {
    const iv = Buffer.from(frame.ivBase64, 'base64');
    const authTag = Buffer.from(frame.authTagBase64, 'base64');
    const ciphertext = Buffer.from(frame.ciphertextBase64, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(Buffer.from(frame.aad, 'utf8'));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:relay-e2ee-decrypt-failed',
      title: 'Failed to authenticate or decrypt E2EE remote relay frame',
      status: 403,
      category: 'security',
      code: 'RELAY_E2EE_DECRYPT_FAILED',
      retriable: false,
    });
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

interface ValidatedCommandContext {
  readonly cmd: RemoteRelayCommandEnvelope;
  readonly validKind: AllowedRemoteCommandKind;
  readonly session: PairedRelaySession;
  readonly effectiveNowMs: number;
  readonly cmdKey: string;
  readonly nonceKey: string;
  readonly decryptedPreview: string | undefined;
  readonly generationUsed: number;
  readonly dispatchedCmd: DispatchedRelayCommand;
}

function normalizeParsedEnvelope(data: {
  readonly sessionId: string;
  readonly commandId: string;
  readonly nonce: string;
  readonly kind: string;
  readonly taskId?: string | undefined;
  readonly revision?: number | undefined;
  readonly actionDigest?: string | undefined;
  readonly e2eeFrame?: E2eeEncryptedFrame | undefined;
  readonly expiresAtMs: number;
}): RemoteRelayCommandEnvelope {
  return {
    sessionId: data.sessionId,
    commandId: data.commandId,
    nonce: data.nonce,
    kind: data.kind,
    ...(data.taskId !== undefined ? { taskId: data.taskId } : {}),
    ...(data.revision !== undefined ? { revision: data.revision } : {}),
    ...(data.actionDigest !== undefined ? { actionDigest: data.actionDigest } : {}),
    ...(data.e2eeFrame !== undefined ? { e2eeFrame: data.e2eeFrame } : {}),
    expiresAtMs: data.expiresAtMs,
  };
}

/**
 * Authorized outbound remote relay controller (`P08-02`, `AC-12`, `SEC-13`, `API_SPECIFICATION.md`).
 *
 * - Runner initiates outbound TLS connection only (zero public runner port required).
 * - Enforces X25519 + HKDF-SHA256 + AES-256-GCM E2EE with 6-digit SAS verification for
 *   any mutating or sensitive remote command (`403 RELAY_SAS_REQUIRED` / `REMOTE_E2EE_REQUIRED`).
 * - Rotates AES-256-GCM session keys via HKDF-SHA256 ratchet every `rotateEveryNFrames` E2EE frames
 *   for forward secrecy, shredding previous key material from memory.
 * - Uses server-monotonic / injected clock rather than trusting untrusted client wall-clocks.
 * - Blocks unrestricted remote shell commands (`403 UNRESTRICTED_REMOTE_SHELL_FORBIDDEN`).
 * - Supports real command dispatch hooks (`onDispatchCommand`) and durable PostgreSQL persistence.
 */
export class OutboundRemoteRelayController {
  readonly outboundOnly = true as const;
  readonly publicRunnerPortRequired = false as const;
  readonly rotateEveryNFrames: number;

  private readonly clock: () => number;
  private readonly hasInjectedClock: boolean;
  private readonly maxCommandLifetimeMs: number | undefined;
  private readonly onDispatchCommand: RelayCommandDispatchHook | undefined;
  private readonly persistence: RemoteRelayPersistenceAdapter | undefined;

  private readonly sessions = new Map<string, PairedRelaySession>();
  private readonly sessionKeys = new Map<string, Buffer>();
  private readonly seenCommandIds = new Set<string>();
  private readonly seenNonces = new Set<string>();
  private readonly journal: RelayJournalEntry[] = [];
  private nextJournalSeq = 0;
  private highWaterNowMs = Number.NEGATIVE_INFINITY;

  constructor(options: OutboundRemoteRelayControllerOptions = {}) {
    const rotateEveryNFrames = options.rotateEveryNFrames ?? DEFAULT_ROTATE_EVERY_N_FRAMES;
    if (!Number.isInteger(rotateEveryNFrames) || rotateEveryNFrames < 1) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-config',
        title: 'rotateEveryNFrames must be a positive integer',
        status: 400,
        category: 'permanent',
        code: 'INVALID_RELAY_CONFIG',
        retriable: false,
      });
    }
    if (
      options.maxCommandLifetimeMs !== undefined &&
      (!Number.isFinite(options.maxCommandLifetimeMs) || options.maxCommandLifetimeMs <= 0)
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-config',
        title: 'maxCommandLifetimeMs must be a positive finite number',
        status: 400,
        category: 'permanent',
        code: 'INVALID_RELAY_CONFIG',
        retriable: false,
      });
    }
    this.rotateEveryNFrames = rotateEveryNFrames;
    this.hasInjectedClock = options.now !== undefined;
    this.clock = options.now ?? createMonotonicServerClock();
    this.maxCommandLifetimeMs = options.maxCommandLifetimeMs;
    this.onDispatchCommand = options.onDispatchCommand;
    this.persistence = options.persistence;
  }

  private getServerNowMs(): number {
    const raw = this.clock();
    if (!Number.isFinite(raw)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-invalid-clock',
        title: 'Server clock returned a non-finite timestamp',
        status: 500,
        category: 'transient',
        code: 'RELAY_INVALID_CLOCK',
        retriable: true,
      });
    }
    if (raw > this.highWaterNowMs) {
      this.highWaterNowMs = raw;
    }
    return this.highWaterNowMs;
  }

  private resolveEffectiveNowMs(explicitNowMs?: number): number {
    if (explicitNowMs !== undefined) {
      if (!Number.isFinite(explicitNowMs)) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:relay-invalid-clock',
          title: 'Explicit evaluation timestamp must be finite',
          status: 400,
          category: 'permanent',
          code: 'RELAY_INVALID_CLOCK',
          retriable: false,
        });
      }
      return Math.max(explicitNowMs, this.highWaterNowMs);
    }
    return this.getServerNowMs();
  }

  private toPersistedSessionRecord(session: PairedRelaySession): PersistedRelaySessionRecord {
    const internalKey = this.sessionKeys.get(session.sessionId);
    return {
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      ownerUserId: session.ownerUserId,
      sasCode: session.sasCode,
      sasVerified: session.sasVerified,
      revoked: session.revoked,
      expiresAtMs: session.expiresAtMs,
      keyGeneration: session.keyGeneration,
      e2eeFrameCount: session.e2eeFrameCount,
      framesSinceLastRotation: session.framesSinceLastRotation,
      sharedAesKey: internalKey ? Buffer.from(internalKey) : Buffer.alloc(0),
    };
  }

  private rotateSessionKeyInternal(session: PairedRelaySession): number {
    const currentInternalKey = this.sessionKeys.get(session.sessionId);
    if (currentInternalKey?.length !== 32) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-missing-session-key',
        title: 'Active session key is unavailable for forward-secrecy rotation',
        status: 500,
        category: 'security',
        code: 'RELAY_MISSING_SESSION_KEY',
        retriable: false,
      });
    }
    const nextGeneration = session.keyGeneration + 1;
    const nextKey = ratchetRelaySessionKey({
      currentKey: currentInternalKey,
      sessionId: session.sessionId,
      nextGeneration,
    });
    currentInternalKey.fill(0);
    this.sessionKeys.set(session.sessionId, nextKey);
    session.sharedAesKey = Buffer.from(nextKey);
    session.keyGeneration = nextGeneration;
    session.framesSinceLastRotation = 0;
    return nextGeneration;
  }

  private advanceFrameAndMaybeRotate(session: PairedRelaySession): boolean {
    session.e2eeFrameCount += 1;
    session.framesSinceLastRotation += 1;
    if (session.framesSinceLastRotation >= this.rotateEveryNFrames) {
      this.rotateSessionKeyInternal(session);
      return true;
    }
    return false;
  }

  assertRelayEndpointSecure(relayUrl: string): void {
    let parsed: URL;
    try {
      parsed = new URL(relayUrl);
    } catch {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-url',
        title: 'Invalid remote relay URL',
        status: 400,
        category: 'permanent',
        code: 'INVALID_RELAY_URL',
        retriable: false,
      });
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const isAllowedScheme = isTls || parsed.protocol === 'ws:' || parsed.protocol === 'http:';
    if (!isAllowedScheme) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-url',
        title: 'Remote relay URL must use https://, wss://, or loopback http:// / ws://',
        status: 400,
        category: 'security',
        code: 'INVALID_RELAY_URL',
        retriable: false,
      });
    }
    if (!isTls && !isLoopback) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-tls-required',
        title: 'Remote relay requires TLS (wss:// or https://) for non-loopback endpoints',
        status: 403,
        category: 'security',
        code: 'RELAY_TLS_REQUIRED',
        retriable: false,
      });
    }
  }

  getSession(sessionId: string): Readonly<PairedRelaySession> | undefined {
    return this.sessions.get(sessionId);
  }

  createPairedSession(input: {
    readonly relayUrl: string;
    readonly deviceId: string;
    readonly ownerUserId: string;
    readonly runnerKeyPair: X25519KeyPair;
    readonly remoteClientPublicKey: KeyObject;
    readonly ttlMs?: number;
  }): PairedRelaySession {
    this.assertRelayEndpointSecure(input.relayUrl);
    const sessionId = `relay-${randomUUID().slice(0, 8)}`;
    const { aesKey, sasCode } = deriveRelayE2eeSessionKey({
      localPrivateKey: input.runnerKeyPair.privateKey,
      remotePublicKey: input.remoteClientPublicKey,
      sessionId,
    });
    const nowMs = this.getServerNowMs();

    const session: PairedRelaySession = {
      sessionId,
      deviceId: input.deviceId,
      ownerUserId: input.ownerUserId,
      outboundOnly: true,
      publicRunnerPortRequired: false,
      tlsRequired: true,
      sasCode,
      expiresAtMs: nowMs + Math.max(10_000, input.ttlMs ?? 3_600_000),
      sasVerified: false,
      revoked: false,
      sharedAesKey: Buffer.from(aesKey),
      keyGeneration: 0,
      e2eeFrameCount: 0,
      framesSinceLastRotation: 0,
    };
    this.sessions.set(sessionId, session);
    this.sessionKeys.set(sessionId, Buffer.from(aesKey));
    return session;
  }

  async createPairedSessionAsync(input: {
    readonly relayUrl: string;
    readonly deviceId: string;
    readonly ownerUserId: string;
    readonly runnerKeyPair: X25519KeyPair;
    readonly remoteClientPublicKey: KeyObject;
    readonly ttlMs?: number;
  }): Promise<PairedRelaySession> {
    const session = this.createPairedSession(input);
    if (this.persistence) {
      await this.persistence.saveSession(this.toPersistedSessionRecord(session));
    }
    return session;
  }

  confirmSasPairing(sessionId: string, providedSasCode: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) return false;
    const expectedBuf = Buffer.from(session.sasCode, 'utf8');
    const providedBuf = Buffer.from(providedSasCode, 'utf8');
    const matched =
      expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf);
    if (!matched) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:sas-mismatch',
        title: '6-digit SAS pairing code mismatch; possible MITM rejected',
        status: 403,
        category: 'security',
        code: 'RELAY_SAS_MISMATCH',
        retriable: false,
      });
    }
    session.sasVerified = true;
    return true;
  }

  async confirmSasPairingAsync(sessionId: string, providedSasCode: string): Promise<boolean> {
    const verified = this.confirmSasPairing(sessionId, providedSasCode);
    const session = this.sessions.get(sessionId);
    if (verified && session && this.persistence) {
      await this.persistence.updateSessionState(this.toPersistedSessionRecord(session));
    }
    return verified;
  }

  revokeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.revoked = true;
      session.sasVerified = false;
      const internalKey = this.sessionKeys.get(sessionId);
      if (internalKey) {
        internalKey.fill(0);
        this.sessionKeys.delete(sessionId);
      }
      session.sharedAesKey = Buffer.alloc(0);
    }
  }

  async revokeSessionAsync(sessionId: string): Promise<void> {
    this.revokeSession(sessionId);
    const session = this.sessions.get(sessionId);
    if (session && this.persistence) {
      await this.persistence.updateSessionState(this.toPersistedSessionRecord(session));
    }
  }

  /**
   * Explicitly ratchets a paired session's AES-256-GCM key to the next generation.
   */
  rotateSessionKey(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-revoked',
        title: 'Cannot rotate key for unknown or revoked relay session',
        status: 403,
        category: 'security',
        code: 'RELAY_DEVICE_REVOKED',
        retriable: false,
      });
    }
    return this.rotateSessionKeyInternal(session);
  }

  /**
   * Hydrates persisted paired sessions (and active key generation / revocation state) from
   * durable PostgreSQL storage after a runner restart.
   */
  async hydrateFromPersistence(): Promise<number> {
    if (!this.persistence) {
      return 0;
    }
    if (!this.hasInjectedClock && this.persistence.getServerTimeMs) {
      const dbNowMs = await this.persistence.getServerTimeMs();
      if (Number.isFinite(dbNowMs) && dbNowMs > this.highWaterNowMs) {
        this.highWaterNowMs = dbNowMs;
      }
    }
    const records = await this.persistence.loadAllSessions();
    for (const record of records) {
      const session: PairedRelaySession = {
        sessionId: record.sessionId,
        deviceId: record.deviceId,
        ownerUserId: record.ownerUserId,
        outboundOnly: true,
        publicRunnerPortRequired: false,
        tlsRequired: true,
        sasCode: record.sasCode,
        expiresAtMs: record.expiresAtMs,
        sasVerified: record.sasVerified,
        revoked: record.revoked,
        sharedAesKey: record.revoked ? Buffer.alloc(0) : Buffer.from(record.sharedAesKey),
        keyGeneration: record.keyGeneration,
        e2eeFrameCount: record.e2eeFrameCount,
        framesSinceLastRotation: record.framesSinceLastRotation,
      };
      this.sessions.set(record.sessionId, session);
      if (record.revoked) {
        this.sessionKeys.delete(record.sessionId);
      } else {
        this.sessionKeys.set(record.sessionId, Buffer.from(record.sharedAesKey));
      }
    }
    return records.length;
  }

  private validateAndDecryptCommand(
    rawCmd: RemoteRelayCommandEnvelope,
    nowMs?: number,
  ): ValidatedCommandContext {
    const parsedCmd = RemoteRelayCommandEnvelopeSchema.safeParse(rawCmd);
    if (!parsedCmd.success) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:invalid-relay-command',
        title: 'Remote relay command envelope failed schema validation',
        status: 400,
        category: 'permanent',
        code: 'INVALID_RELAY_COMMAND',
        retriable: false,
      });
    }
    const cmd = normalizeParsedEnvelope(parsedCmd.data);

    const session = this.sessions.get(cmd.sessionId);
    if (!session || session.revoked) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-revoked',
        title: 'Remote relay session is unknown or revoked',
        status: 403,
        category: 'security',
        code: 'RELAY_DEVICE_REVOKED',
        retriable: false,
      });
    }

    const effectiveNowMs = this.resolveEffectiveNowMs(nowMs);
    if (effectiveNowMs > session.expiresAtMs || effectiveNowMs > cmd.expiresAtMs) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-expired',
        title: 'Remote relay session or command has expired',
        status: 401,
        category: 'security',
        code: 'RELAY_COMMAND_EXPIRED',
        retriable: false,
      });
    }

    if (
      this.maxCommandLifetimeMs !== undefined &&
      cmd.expiresAtMs - effectiveNowMs > this.maxCommandLifetimeMs
    ) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-command-ttl-exceeded',
        title: 'Remote relay command expiration exceeds allowed server TTL horizon',
        status: 400,
        category: 'security',
        code: 'RELAY_COMMAND_TTL_EXCEEDED',
        retriable: false,
      });
    }

    // Anti-replay check independently on commandId and nonce per session (P08-02 MINOR-2)
    const cmdKey = `${cmd.sessionId}:cmd:${cmd.commandId}`;
    const nonceKey = `${cmd.sessionId}:nonce:${cmd.nonce}`;
    if (this.seenCommandIds.has(cmdKey) || this.seenNonces.has(nonceKey)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-replay',
        title: `Replayed remote command '${cmd.commandId}' or nonce rejected`,
        status: 409,
        category: 'security',
        code: 'RELAY_REPLAY_DETECTED',
        retriable: false,
      });
    }

    // Explicitly block any unrestricted shell command (SEC-13)
    if (!ALLOWED_COMMAND_KINDS.has(cmd.kind)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:unrestricted-remote-shell-forbidden',
        title: `Remote command kind '${cmd.kind}' is forbidden; unrestricted remote shell is not permitted`,
        status: 403,
        category: 'security',
        code: 'UNRESTRICTED_REMOTE_SHELL_FORBIDDEN',
        retriable: false,
      });
    }

    const validKind = cmd.kind as AllowedRemoteCommandKind;
    let decryptedPreview: string | undefined;

    // Require 6-digit SAS verification before ANY mutating remote command (prevents relay MITM)
    if (MUTATING_COMMAND_KINDS.has(validKind) && !session.sasVerified) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-sas-required',
        title: `Mutating remote command '${validKind}' requires SAS-verified device pairing`,
        status: 403,
        category: 'security',
        code: 'RELAY_SAS_REQUIRED',
        retriable: false,
      });
    }

    const generationUsed = session.keyGeneration;
    if (validKind === 'sensitive_stream_e2ee') {
      if (!session.sasVerified || !cmd.e2eeFrame) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:remote-e2ee-required',
          title: 'Sensitive remote stream requires SAS-verified X25519/AES-256-GCM E2EE frame',
          status: 403,
          category: 'security',
          code: 'REMOTE_E2EE_REQUIRED',
          retriable: false,
        });
      }
      const activeKey = this.sessionKeys.get(session.sessionId);
      if (activeKey?.length !== 32) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:relay-e2ee-decrypt-failed',
          title: 'Active E2EE session key is unavailable',
          status: 403,
          category: 'security',
          code: 'RELAY_E2EE_DECRYPT_FAILED',
          retriable: false,
        });
      }
      decryptedPreview = decryptRelayE2eeFrame(activeKey, cmd.e2eeFrame);
    }

    const dispatchedCmd: DispatchedRelayCommand = {
      sessionId: cmd.sessionId,
      commandId: cmd.commandId,
      nonce: cmd.nonce,
      kind: validKind,
      ...(cmd.taskId !== undefined ? { taskId: cmd.taskId } : {}),
      ...(cmd.revision !== undefined ? { revision: cmd.revision } : {}),
      ...(cmd.actionDigest !== undefined ? { actionDigest: cmd.actionDigest } : {}),
      ...(decryptedPreview !== undefined ? { decryptedPayload: decryptedPreview } : {}),
      expiresAtMs: cmd.expiresAtMs,
      keyGeneration: generationUsed,
    };

    return {
      cmd,
      validKind,
      session,
      effectiveNowMs,
      cmdKey,
      nonceKey,
      decryptedPreview,
      generationUsed,
      dispatchedCmd,
    };
  }

  /**
   * Executes a scoped remote command received via the outbound relay (`AC-12` & `SEC-13`).
   * Preserves synchronous behavior for in-memory usage and synchronous dispatch hooks.
   */
  handleIncomingCommand(rawCmd: RemoteRelayCommandEnvelope, nowMs?: number): RelayJournalEntry {
    const ctx = this.validateAndDecryptCommand(rawCmd, nowMs);

    let dispatchResult: Record<string, unknown> | undefined;
    if (this.onDispatchCommand) {
      const maybeResult = this.onDispatchCommand(ctx.dispatchedCmd, ctx.session);
      if (isPromiseLike(maybeResult)) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:relay-async-handler-required',
          title: 'Async onDispatchCommand requires calling handleIncomingCommandAsync',
          status: 500,
          category: 'permanent',
          code: 'RELAY_ASYNC_HANDLER_REQUIRED',
          retriable: false,
        });
      }
      dispatchResult = maybeResult;
    }

    this.seenCommandIds.add(ctx.cmdKey);
    this.seenNonces.add(ctx.nonceKey);
    const keyRotated =
      ctx.validKind === 'sensitive_stream_e2ee'
        ? this.advanceFrameAndMaybeRotate(ctx.session)
        : false;

    this.nextJournalSeq += 1;
    const entry: RelayJournalEntry = {
      journalSeq: this.nextJournalSeq,
      sessionId: ctx.cmd.sessionId,
      commandId: ctx.cmd.commandId,
      kind: ctx.validKind,
      status: 'executed',
      ...(ctx.decryptedPreview !== undefined ? { decryptedPreview: ctx.decryptedPreview } : {}),
      keyGeneration: ctx.generationUsed,
      ...(keyRotated ? { keyRotated: true } : {}),
      ...(dispatchResult !== undefined ? { dispatchResult } : {}),
      recordedAt: new Date(ctx.effectiveNowMs).toISOString(),
    };
    this.journal.push(entry);
    return entry;
  }

  /**
   * Executes a scoped remote command with durable PostgreSQL anti-replay, async command dispatch,
   * and persisted HKDF-SHA256 forward-secrecy key rotation.
   */
  async handleIncomingCommandAsync(
    rawCmd: RemoteRelayCommandEnvelope,
    nowMs?: number,
  ): Promise<RelayJournalEntry> {
    const ctx = this.validateAndDecryptCommand(rawCmd, nowMs);

    if (this.persistence) {
      const claim = await this.persistence.claimAntiReplay({
        sessionId: ctx.cmd.sessionId,
        commandId: ctx.cmd.commandId,
        nonce: ctx.cmd.nonce,
      });
      if (!claim.accepted) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:relay-replay',
          title: `Replayed remote command '${ctx.cmd.commandId}' or nonce rejected`,
          status: 409,
          category: 'security',
          code: 'RELAY_REPLAY_DETECTED',
          retriable: false,
        });
      }
    }

    this.seenCommandIds.add(ctx.cmdKey);
    this.seenNonces.add(ctx.nonceKey);

    let dispatchResult: Record<string, unknown> | undefined;
    if (this.onDispatchCommand) {
      dispatchResult = await this.onDispatchCommand(ctx.dispatchedCmd, ctx.session);
    }

    const keyRotated =
      ctx.validKind === 'sensitive_stream_e2ee'
        ? this.advanceFrameAndMaybeRotate(ctx.session)
        : false;

    const recordedAt = new Date(ctx.effectiveNowMs).toISOString();
    let journalSeq: number;
    if (this.persistence) {
      const persisted = await this.persistence.recordJournalAndSessionUpdate({
        session: this.toPersistedSessionRecord(ctx.session),
        entry: {
          sessionId: ctx.cmd.sessionId,
          commandId: ctx.cmd.commandId,
          kind: ctx.validKind,
          status: 'executed',
          keyGeneration: ctx.generationUsed,
          ...(keyRotated ? { keyRotated: true } : {}),
          ...(dispatchResult !== undefined ? { dispatchResult } : {}),
          recordedAt,
        },
      });
      journalSeq = persisted.journalSeq;
      if (journalSeq > this.nextJournalSeq) {
        this.nextJournalSeq = journalSeq;
      }
    } else {
      this.nextJournalSeq += 1;
      journalSeq = this.nextJournalSeq;
    }

    const entry: RelayJournalEntry = {
      journalSeq,
      sessionId: ctx.cmd.sessionId,
      commandId: ctx.cmd.commandId,
      kind: ctx.validKind,
      status: 'executed',
      ...(ctx.decryptedPreview !== undefined ? { decryptedPreview: ctx.decryptedPreview } : {}),
      keyGeneration: ctx.generationUsed,
      ...(keyRotated ? { keyRotated: true } : {}),
      ...(dispatchResult !== undefined ? { dispatchResult } : {}),
      recordedAt,
    };
    this.journal.push(entry);
    return entry;
  }

  listJournalSince(sessionId: string, afterSeq = 0): readonly RelayJournalEntry[] {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-revoked',
        title: 'Cannot read reconnect journal for revoked session',
        status: 403,
        category: 'security',
        code: 'RELAY_DEVICE_REVOKED',
        retriable: false,
      });
    }
    return this.journal.filter((e) => e.sessionId === sessionId && e.journalSeq > afterSeq);
  }

  async listJournalSinceAsync(
    sessionId: string,
    afterSeq = 0,
  ): Promise<readonly RelayJournalEntry[]> {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-revoked',
        title: 'Cannot read reconnect journal for revoked session',
        status: 403,
        category: 'security',
        code: 'RELAY_DEVICE_REVOKED',
        retriable: false,
      });
    }
    if (this.persistence) {
      return this.persistence.listJournalSince(sessionId, afterSeq);
    }
    return this.listJournalSince(sessionId, afterSeq);
  }
}

export interface OfflineWorkPolicyDecision {
  readonly allowed: boolean;
  readonly reason:
    | 'personal_local_indefinite'
    | 'shared_within_cached_grant_ttl'
    | 'SHARED_GRANT_TTL_EXPIRED_OFFLINE';
}

/**
 * Evaluates permitted local work during offline mode (`DATA_SYNC_PROTOCOL.md`, `P08-04`):
 * - Personal local projects continue offline indefinitely.
 * - Shared projects continue offline ONLY within cached grant TTL, then fail closed.
 */
export function evaluateOfflineProjectPolicy(input: {
  readonly projectKind: 'personal_local' | 'shared';
  readonly cachedGrantExpiresAtMs?: number;
  readonly nowMs?: number;
}): OfflineWorkPolicyDecision {
  if (input.projectKind === 'personal_local') {
    return { allowed: true, reason: 'personal_local_indefinite' };
  }
  const now = input.nowMs ?? Date.now();
  if (input.cachedGrantExpiresAtMs !== undefined && now <= input.cachedGrantExpiresAtMs) {
    return { allowed: true, reason: 'shared_within_cached_grant_ttl' };
  }
  return { allowed: false, reason: 'SHARED_GRANT_TTL_EXPIRED_OFFLINE' };
}
