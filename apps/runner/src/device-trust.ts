import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { type DeviceGrantPayload, DeviceGrantPayloadSchema } from '@agentic-management/contracts';
import {
  and,
  type DbActorContext,
  devices,
  type EngDatabase,
  eq,
  isNull,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';

export type { DeviceGrantPayload };

export interface DeviceKeyPair {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface RegisteredDevice {
  readonly id: string;
  readonly principalId: string;
  readonly publicKeyRef: string;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function signDeviceGrant(payload: DeviceGrantPayload, privateKeyPem: string): string {
  const validated = DeviceGrantPayloadSchema.parse(payload);
  const encoded = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
  const signature = sign(null, Buffer.from(encoded, 'utf8'), privateKeyPem).toString('base64url');
  return `${encoded}.${signature}`;
}

export async function registerDevice(
  db: EngDatabase,
  actor: DbActorContext,
  publicKeyPem: string,
): Promise<RegisteredDevice> {
  const deviceId = randomUUID();
  const row = await withActorTransaction(db, actor, async (tx) => {
    const inserted = await tx
      .insert(devices)
      .values({
        id: deviceId,
        principalId: actor.principalId,
        publicKeyRef: publicKeyPem,
      })
      .returning();
    return inserted[0];
  });

  if (!row) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:internal-error',
      title: 'Failed to register local device',
      status: 500,
      category: 'transient',
      code: 'DEVICE_REGISTER_FAILED',
      retriable: true,
    });
  }

  return {
    id: row.id,
    principalId: row.principalId,
    publicKeyRef: row.publicKeyRef,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function revokeDevice(
  db: EngDatabase,
  actor: DbActorContext,
  deviceId: string,
): Promise<void> {
  const updated = await withActorTransaction(db, actor, async (tx) =>
    tx
      .update(devices)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.principalId, actor.principalId),
          isNull(devices.revokedAt),
        ),
      )
      .returning({ id: devices.id }),
  );

  if (updated.length === 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:not-found',
      title: 'Active device not found for revocation',
      status: 404,
      category: 'permanent',
      code: 'DEVICE_NOT_FOUND',
      retriable: false,
    });
  }
}

/**
 * Verifies a signed Ed25519 device grant against PostgreSQL `eng.devices` and DB `now()` (SEC-01).
 * Fails closed if the device is unpaired, revoked, expired, wrong issuer, or invalid signature.
 */
export async function verifyDeviceGrant(
  db: EngDatabase,
  actor: DbActorContext,
  rawGrant: string | undefined,
  expectedScope = 'runner:local',
): Promise<DeviceGrantPayload> {
  if (!rawGrant?.includes('.')) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Missing or malformed device grant',
      status: 401,
      category: 'security',
      code: 'DEVICE_GRANT_MISSING',
      retriable: false,
    });
  }

  const parts = rawGrant.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Malformed device grant',
      status: 401,
      category: 'security',
      code: 'DEVICE_GRANT_MALFORMED',
      retriable: false,
    });
  }

  let payload: DeviceGrantPayload;
  try {
    const decoded = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = DeviceGrantPayloadSchema.parse(decoded);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Invalid device grant payload',
      status: 401,
      category: 'security',
      code: 'DEVICE_GRANT_INVALID',
      retriable: false,
    });
  }

  if (
    payload.principalId !== actor.principalId ||
    payload.issuer !== actor.issuer ||
    payload.scope !== expectedScope
  ) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Device grant principal, issuer, or scope mismatch',
      status: 403,
      category: 'security',
      code: 'DEVICE_GRANT_SCOPE_MISMATCH',
      retriable: false,
    });
  }

  const record = await withActorTransaction(db, actor, async (tx) => {
    const rows = await tx
      .select({
        id: devices.id,
        publicKeyRef: devices.publicKeyRef,
        revokedAt: devices.revokedAt,
        isExpired: sql<boolean>`now() > to_timestamp(${payload.exp})`,
      })
      .from(devices)
      .where(and(eq(devices.id, payload.deviceId), eq(devices.principalId, actor.principalId)))
      .limit(1);
    return rows[0];
  });

  if (!record) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Unpaired device denied',
      status: 403,
      category: 'security',
      code: 'DEVICE_UNPAIRED',
      retriable: false,
    });
  }

  if (record.revokedAt !== null) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-revoked',
      title: 'Revoked device denied',
      status: 403,
      category: 'security',
      code: 'DEVICE_REVOKED',
      retriable: false,
    });
  }

  if (record.isExpired) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-expired',
      title: 'Expired device grant denied',
      status: 401,
      category: 'security',
      code: 'DEVICE_GRANT_EXPIRED',
      retriable: false,
    });
  }

  let validSig = false;
  try {
    validSig = verify(
      null,
      Buffer.from(parts[0], 'utf8'),
      record.publicKeyRef,
      Buffer.from(parts[1], 'base64url'),
    );
  } catch {
    validSig = false;
  }

  if (!validSig) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:device-untrusted',
      title: 'Invalid device cryptographic signature',
      status: 401,
      category: 'security',
      code: 'DEVICE_SIGNATURE_INVALID',
      retriable: false,
    });
  }

  return payload;
}
