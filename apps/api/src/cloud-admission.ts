import { randomBytes, randomUUID, sign, verify } from 'node:crypto';
import {
  type AccountLinkChallenge,
  AccountLinkChallengeSchema,
  type AllowedStatusProjectionSummary,
  AllowedStatusProjectionSummarySchema,
  type PublishStatusProjectionRequest,
  PublishStatusProjectionRequestSchema,
  type SignedAccountLinkProof,
  SignedAccountLinkProofSchema,
} from '@agentic-management/contracts';
import {
  type CollabActorContext,
  type CollabDatabase,
  eq,
  sharedProjects,
  sql,
  statusProjections,
  withCollabActorTransaction,
} from '@agentic-management/database';
import { ProblemException } from './problem.js';

export interface LinkedAccountRecord {
  readonly cloudProfileId: string;
  readonly cloudIssuer: string;
  readonly localPrincipalId: string;
  readonly localIssuer: string;
  readonly devicePublicKeyPem: string;
  readonly linkedAt: string;
}

export interface SharedProjectStatusResult {
  readonly availability: 'online' | 'unavailable';
  readonly stale: boolean;
  readonly projectId: string;
  readonly projections: ReadonlyArray<{
    readonly aggregateId: string;
    readonly authorityEpoch: number;
    readonly sequence: number;
    readonly summary: AllowedStatusProjectionSummary;
  }>;
}

function buildLinkSigningMessage(parts: {
  jti: string;
  linkNonce: string;
  localPrincipalId: string;
  localIssuer: string;
  devicePublicKeyPem: string;
}): Buffer {
  return Buffer.from(
    `${parts.jti}:${parts.linkNonce}:${parts.localPrincipalId}:${parts.localIssuer}:${parts.devicePublicKeyPem}`,
    'utf8',
  );
}

/**
 * Local-side signing helper for V2.3 Challenge-Response Local <-> Cloud account linking.
 * Never transmits local credentials or private keys to cloud.
 */
export function signAccountLinkChallenge(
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
 * Cloud-side single-use challenge-response account linking service.
 * Enforces separate local/cloud issuers, 2-minute default TTL, and single-use jti replay protection.
 */
export class AccountLinkService {
  private readonly pendingChallenges = new Map<string, AccountLinkChallenge>();
  private readonly consumedJtis = new Set<string>();

  issueChallenge(actor: CollabActorContext, ttlSeconds = 120): AccountLinkChallenge {
    const challenge = AccountLinkChallengeSchema.parse({
      jti: randomUUID(),
      linkNonce: randomBytes(24).toString('base64url'),
      cloudProfileId: actor.profileId,
      cloudIssuer: actor.issuer,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    });
    this.pendingChallenges.set(challenge.jti, challenge);
    return challenge;
  }

  verifyLinkProof(
    actor: CollabActorContext,
    rawProof: unknown,
    nowEpochSeconds = Math.floor(Date.now() / 1000),
  ): LinkedAccountRecord {
    const parsed = SignedAccountLinkProofSchema.safeParse(rawProof);
    if (!parsed.success) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-link-proof',
        title: 'Malformed account link proof',
        status: 400,
        category: 'security',
        code: 'ACCOUNT_LINK_PROOF_INVALID',
        retriable: false,
      });
    }

    const proof = parsed.data;
    if (this.consumedJtis.has(proof.jti)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:link-replay',
        title: 'Account link challenge already consumed',
        status: 409,
        category: 'security',
        code: 'ACCOUNT_LINK_REPLAY',
        retriable: false,
      });
    }

    const challenge = this.pendingChallenges.get(proof.jti);
    if (
      !challenge ||
      challenge.linkNonce !== proof.linkNonce ||
      challenge.cloudProfileId !== actor.profileId ||
      challenge.cloudIssuer !== actor.issuer
    ) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-link-challenge',
        title: 'Unknown or mismatched account link challenge',
        status: 403,
        category: 'security',
        code: 'ACCOUNT_LINK_CHALLENGE_MISMATCH',
        retriable: false,
      });
    }

    if (nowEpochSeconds > challenge.exp) {
      this.pendingChallenges.delete(proof.jti);
      throw new ProblemException({
        type: 'urn:agentic:problem:link-expired',
        title: 'Account link challenge expired',
        status: 401,
        category: 'security',
        code: 'ACCOUNT_LINK_EXPIRED',
        retriable: false,
      });
    }

    if (proof.localIssuer === challenge.cloudIssuer) {
      throw new ProblemException({
        type: 'urn:agentic:problem:shared-issuer-forbidden',
        title: 'Local and cloud authorities must use separate issuers/credentials',
        status: 400,
        category: 'security',
        code: 'SHARED_ISSUER_FORBIDDEN',
        retriable: false,
      });
    }

    const message = buildLinkSigningMessage(proof);
    let validSig = false;
    try {
      validSig = verify(
        null,
        message,
        proof.devicePublicKeyPem,
        Buffer.from(proof.signature, 'base64url'),
      );
    } catch {
      validSig = false;
    }

    if (!validSig) {
      throw new ProblemException({
        type: 'urn:agentic:problem:invalid-link-signature',
        title: 'Invalid Ed25519 signature on account link proof',
        status: 401,
        category: 'security',
        code: 'ACCOUNT_LINK_SIGNATURE_INVALID',
        retriable: false,
      });
    }

    // Consume single-use jti
    this.pendingChallenges.delete(proof.jti);
    this.consumedJtis.add(proof.jti);

    return {
      cloudProfileId: challenge.cloudProfileId,
      cloudIssuer: challenge.cloudIssuer,
      localPrincipalId: proof.localPrincipalId,
      localIssuer: proof.localIssuer,
      devicePublicKeyPem: proof.devicePublicKeyPem,
      linkedAt: new Date(nowEpochSeconds * 1000).toISOString(),
    };
  }
}

/**
 * Publishes strictly allowlisted status metadata to `collab.status_projections`
 * with a monotonic `(authority_epoch, sequence)` upsert guard.
 * Rejects any private repo paths, credentials, raw logs, or non-allowlisted fields BEFORE DB access.
 */
export async function publishAllowedCloudProjection(
  collabDb: CollabDatabase,
  actor: CollabActorContext,
  rawInput: unknown,
): Promise<{ readonly applied: boolean; readonly request: PublishStatusProjectionRequest }> {
  const parsed = PublishStatusProjectionRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ProblemException({
      type: 'urn:agentic:problem:disallowed-cloud-metadata',
      title: 'Payload violates strict cloud metadata allowlist',
      status: 400,
      category: 'security',
      code: 'DISALLOWED_CLOUD_METADATA',
      retriable: false,
    });
  }

  const req = parsed.data;
  const applied = await withCollabActorTransaction(collabDb, actor, async (tx) => {
    const result = await tx.execute(sql`
      insert into collab.status_projections (
        id, project_id, aggregate_id, sequence, authority_epoch, summary
      ) values (
        ${randomUUID()}::uuid,
        ${req.projectId}::uuid,
        ${req.aggregateId}::uuid,
        ${req.sequence}::bigint,
        ${req.authorityEpoch}::bigint,
        ${JSON.stringify(req.summary)}::jsonb
      )
      on conflict (project_id, aggregate_id) do update
      set
        authority_epoch = excluded.authority_epoch,
        sequence = excluded.sequence,
        summary = excluded.summary,
        updated_at = now()
      where (collab.status_projections.authority_epoch, collab.status_projections.sequence)
          < (excluded.authority_epoch, excluded.sequence)
      returning id
    `);
    return result.rows.length > 0;
  });

  return { applied, request: req };
}

function isConnectivityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; message?: string; cause?: unknown };
  const msg = candidate.message ?? '';
  if (
    candidate.code === 'ECONNREFUSED' ||
    candidate.code === 'ETIMEDOUT' ||
    candidate.code === 'ENOTFOUND' ||
    candidate.code === '57P01' ||
    /Cannot use a pool after calling end|Connection terminated|connect ECONNREFUSED/i.test(msg)
  ) {
    return true;
  }
  return candidate.cause ? isConnectivityError(candidate.cause) : false;
}

/**
 * Reads shared project status projections strictly under cloud RLS (`collab.has_active_project_grant`).
 * Office membership alone returns 403 PROJECT_GRANT_REQUIRED.
 * On cloud DB outage, degrades gracefully to `{ availability: 'unavailable', stale: true }`.
 */
export async function readSharedProjectStatus(
  collabDb: CollabDatabase,
  actor: CollabActorContext,
  projectId: string,
  lastKnownCache: SharedProjectStatusResult['projections'] = [],
): Promise<SharedProjectStatusResult> {
  try {
    return await withCollabActorTransaction(collabDb, actor, async (tx) => {
      const grantedProject = await tx
        .select({ id: sharedProjects.id })
        .from(sharedProjects)
        .where(eq(sharedProjects.id, projectId))
        .limit(1);

      if (grantedProject.length === 0) {
        throw new ProblemException({
          type: 'urn:agentic:problem:project-grant-required',
          title: 'Active cloud project grant required (office membership is insufficient)',
          status: 403,
          category: 'security',
          code: 'PROJECT_GRANT_REQUIRED',
          retriable: false,
        });
      }

      const rows = await tx
        .select()
        .from(statusProjections)
        .where(eq(statusProjections.projectId, projectId));

      return {
        availability: 'online' as const,
        stale: false,
        projectId,
        projections: rows.map((row) => ({
          aggregateId: row.aggregateId,
          authorityEpoch: row.authorityEpoch,
          sequence: row.sequence,
          summary: AllowedStatusProjectionSummarySchema.parse(row.summary),
        })),
      };
    });
  } catch (err) {
    if (err instanceof ProblemException) {
      throw err;
    }
    if (isConnectivityError(err)) {
      return {
        availability: 'unavailable',
        stale: true,
        projectId,
        projections: lastKnownCache,
      };
    }
    throw err;
  }
}
