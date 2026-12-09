import { randomUUID } from 'node:crypto';
import {
  and,
  type DbActorContext,
  devices,
  type EngDatabase,
  type EngTransaction,
  eq,
  isNull,
  runnerLeases,
  sql,
  withActorTransaction,
} from '@agentic-management/database';
import { RunnerProblemError } from './errors.js';

export interface RunnerLease {
  readonly id: string;
  readonly projectId: string;
  readonly deviceId: string;
  readonly epoch: number;
  readonly expiresAt: string;
}

/**
 * Acquires or renews the single authoritative runner lease for a project.
 * Enforces: one active runner per project, active non-revoked device, and monotonic epoch fencing
 * without ever deleting rows from `eng.runner_leases`.
 */
export async function acquireOrRenewLease(
  db: EngDatabase | EngTransaction,
  actor: DbActorContext,
  projectId: string,
  deviceId: string,
  ttlSeconds = 300,
): Promise<RunnerLease> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 86400) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: 'Invalid lease TTL',
      status: 400,
      category: 'permanent',
      code: 'INVALID_LEASE_TTL',
      retriable: false,
    });
  }

  return withActorTransaction(db, actor, async (tx) => {
    const activeDevices = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.principalId, actor.principalId),
          isNull(devices.revokedAt),
        ),
      )
      .limit(1);

    if (activeDevices.length === 0) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:device-untrusted',
        title: 'Cannot acquire lease for unpaired or revoked device',
        status: 403,
        category: 'security',
        code: 'DEVICE_NOT_ACTIVE',
        retriable: false,
      });
    }

    const existingRows = await tx
      .select({
        id: runnerLeases.id,
        projectId: runnerLeases.projectId,
        deviceId: runnerLeases.deviceId,
        epoch: runnerLeases.epoch,
        expiresAt: runnerLeases.expiresAt,
        isActive: sql<boolean>`${runnerLeases.expiresAt} > now()`,
      })
      .from(runnerLeases)
      .where(eq(runnerLeases.projectId, projectId))
      .limit(1);

    const existing = existingRows[0];
    if (!existing) {
      const inserted = await tx
        .insert(runnerLeases)
        .values({
          id: randomUUID(),
          projectId,
          deviceId,
          epoch: 1,
          expiresAt: sql`now() + (${ttlSeconds} * interval '1 second')`,
        })
        .returning();
      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create runner lease');
      }
      return {
        id: row.id,
        projectId: row.projectId,
        deviceId: row.deviceId,
        epoch: row.epoch,
        expiresAt: row.expiresAt.toISOString(),
      };
    }

    if (existing.deviceId === deviceId) {
      const renewed = await tx
        .update(runnerLeases)
        .set({ expiresAt: sql`now() + (${ttlSeconds} * interval '1 second')` })
        .where(
          and(
            eq(runnerLeases.projectId, projectId),
            eq(runnerLeases.deviceId, deviceId),
            eq(runnerLeases.epoch, existing.epoch),
          ),
        )
        .returning();
      const row = renewed[0];
      if (!row) {
        throw new RunnerProblemError({
          type: 'urn:agentic:problem:lease-conflict',
          title: 'Concurrent lease update conflict',
          status: 409,
          category: 'transient',
          code: 'LEASE_CAS_CONFLICT',
          retriable: true,
        });
      }
      return {
        id: row.id,
        projectId: row.projectId,
        deviceId: row.deviceId,
        epoch: row.epoch,
        expiresAt: row.expiresAt.toISOString(),
      };
    }

    if (existing.isActive) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:lease-held',
        title: 'Project already has an active authorized runner lease',
        status: 409,
        category: 'security',
        code: 'LEASE_HELD',
        retriable: false,
      });
    }

    // Expired lease takeover via atomic CAS incrementing epoch (re-checking expires_at <= now() to prevent TOCTOU)
    const takenOver = await tx
      .update(runnerLeases)
      .set({
        deviceId,
        epoch: existing.epoch + 1,
        expiresAt: sql`now() + (${ttlSeconds} * interval '1 second')`,
      })
      .where(
        and(
          eq(runnerLeases.projectId, projectId),
          eq(runnerLeases.epoch, existing.epoch),
          sql`${runnerLeases.expiresAt} <= now()`,
        ),
      )
      .returning();

    const row = takenOver[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:lease-conflict',
        title: 'Lease takeover CAS conflict',
        status: 409,
        category: 'transient',
        code: 'LEASE_CAS_CONFLICT',
        retriable: true,
      });
    }
    return {
      id: row.id,
      projectId: row.projectId,
      deviceId: row.deviceId,
      epoch: row.epoch,
      expiresAt: row.expiresAt.toISOString(),
    };
  });
}

/**
 * Explicit owner lease transfer to another paired active device, strictly incrementing epoch via CAS.
 */
export async function transferLease(
  db: EngDatabase,
  actor: DbActorContext,
  projectId: string,
  expectedEpoch: number,
  newDeviceId: string,
  ttlSeconds = 300,
): Promise<RunnerLease> {
  if (!Number.isInteger(expectedEpoch) || expectedEpoch <= 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: 'Invalid expected lease epoch',
      status: 400,
      category: 'permanent',
      code: 'INVALID_LEASE_EPOCH',
      retriable: false,
    });
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 86400) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:validation-error',
      title: 'Invalid lease TTL',
      status: 400,
      category: 'permanent',
      code: 'INVALID_LEASE_TTL',
      retriable: false,
    });
  }
  return withActorTransaction(db, actor, async (tx) => {
    const activeDevices = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, newDeviceId),
          eq(devices.principalId, actor.principalId),
          isNull(devices.revokedAt),
        ),
      )
      .limit(1);

    if (activeDevices.length === 0) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:device-untrusted',
        title: 'Target transfer device is unpaired or revoked',
        status: 403,
        category: 'security',
        code: 'DEVICE_NOT_ACTIVE',
        retriable: false,
      });
    }

    const updated = await tx
      .update(runnerLeases)
      .set({
        deviceId: newDeviceId,
        epoch: expectedEpoch + 1,
        expiresAt: sql`now() + (${ttlSeconds} * interval '1 second')`,
      })
      .where(and(eq(runnerLeases.projectId, projectId), eq(runnerLeases.epoch, expectedEpoch)))
      .returning();

    const row = updated[0];
    if (!row) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:stale-lease',
        title: 'Stale lease epoch during transfer',
        status: 409,
        category: 'security',
        code: 'STALE_LEASE_EPOCH',
        retriable: false,
      });
    }

    return {
      id: row.id,
      projectId: row.projectId,
      deviceId: row.deviceId,
      epoch: row.epoch,
      expiresAt: row.expiresAt.toISOString(),
    };
  });
}
