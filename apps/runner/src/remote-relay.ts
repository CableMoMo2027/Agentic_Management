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
  readonly sharedAesKey: Buffer;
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

export interface RelayJournalEntry {
  readonly journalSeq: number;
  readonly sessionId: string;
  readonly commandId: string;
  readonly kind: AllowedRemoteCommandKind;
  readonly status: 'accepted' | 'executed';
  readonly decryptedPreview?: string;
  readonly recordedAt: string;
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

/**
 * Authorized outbound remote relay controller (`P08-02`, `AC-12`, `SEC-13`).
 *
 * - Runner initiates outbound TLS connection only (zero public runner port required).
 * - Enforces X25519 + HKDF-SHA256 + AES-256-GCM E2EE with 6-digit SAS verification for
 *   any sensitive remote stream (blocks plaintext/unverified streams with `403 REMOTE_E2EE_REQUIRED`).
 * - Blocks unrestricted remote shell commands (`403 UNRESTRICTED_REMOTE_SHELL_FORBIDDEN`).
 * - Enforces nonce/commandId anti-replay, expiry, immediate revocation, and reconnect journal.
 */
export class OutboundRemoteRelayController {
  readonly outboundOnly = true as const;
  readonly publicRunnerPortRequired = false as const;

  private readonly sessions = new Map<string, PairedRelaySession>();
  private readonly seenCommandIds = new Set<string>();
  private readonly seenNonces = new Set<string>();
  private readonly journal: RelayJournalEntry[] = [];
  private nextJournalSeq = 0;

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

    const session: PairedRelaySession = {
      sessionId,
      deviceId: input.deviceId,
      ownerUserId: input.ownerUserId,
      outboundOnly: true,
      publicRunnerPortRequired: false,
      tlsRequired: true,
      sasCode,
      expiresAtMs: Date.now() + Math.max(10_000, input.ttlMs ?? 3_600_000),
      sasVerified: false,
      revoked: false,
      sharedAesKey: aesKey,
    };
    this.sessions.set(sessionId, session);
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

  revokeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.revoked = true;
      session.sasVerified = false;
    }
  }

  /**
   * Executes a scoped remote command received via the outbound relay (`AC-12` & `SEC-13`).
   */
  handleIncomingCommand(rawCmd: RemoteRelayCommandEnvelope, nowMs = Date.now()): RelayJournalEntry {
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
    const cmd = parsedCmd.data;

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

    if (nowMs > session.expiresAtMs || nowMs > cmd.expiresAtMs) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:relay-expired',
        title: 'Remote relay session or command has expired',
        status: 401,
        category: 'security',
        code: 'RELAY_COMMAND_EXPIRED',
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
      decryptedPreview = decryptRelayE2eeFrame(session.sharedAesKey, cmd.e2eeFrame);
    }

    this.seenCommandIds.add(cmdKey);
    this.seenNonces.add(nonceKey);
    this.nextJournalSeq += 1;
    const entry: RelayJournalEntry = {
      journalSeq: this.nextJournalSeq,
      sessionId: cmd.sessionId,
      commandId: cmd.commandId,
      kind: validKind,
      status: 'executed',
      ...(decryptedPreview !== undefined ? { decryptedPreview } : {}),
      recordedAt: new Date().toISOString(),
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
