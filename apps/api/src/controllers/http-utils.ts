import { createHash } from 'node:crypto';
import { IdempotencyKeySchema, UuidSchema } from '@agentic-management/contracts';
import type { AuthenticatedFastifyRequest, AuthenticatedPrincipal } from '../auth.js';
import { ProblemException } from '../problem.js';

export const OFFICE_AUTHORITY_TOKEN = Symbol('OFFICE_AUTHORITY_TOKEN');
export const OFFICE_COLLAB_TOKEN = Symbol('OFFICE_COLLAB_TOKEN');
export const SPATIAL_MEDIA_TOKEN = Symbol('SPATIAL_MEDIA_TOKEN');
export const CONSULTATION_CONTROLLER_TOKEN = Symbol('CONSULTATION_CONTROLLER_TOKEN');
export const SYNC_OUTBOX_TOKEN = Symbol('SYNC_OUTBOX_TOKEN');
export const SYNC_INBOX_TOKEN = Symbol('SYNC_INBOX_TOKEN');

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

export function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function requirePrincipal(req: AuthenticatedFastifyRequest): AuthenticatedPrincipal {
  if (!req.principal) {
    throw new ProblemException({
      type: 'urn:agentic:problem:unauthorized',
      title: 'Authentication required',
      status: 401,
      category: 'security',
      code: 'AUTH_MISSING_PRINCIPAL',
      retriable: false,
    });
  }
  return req.principal;
}

export function requireIdempotencyKey(raw: string | undefined): string {
  const parsed = IdempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProblemException({
      type: 'urn:agentic:problem:invalid-idempotency-key',
      title: 'Missing or invalid Idempotency-Key header',
      status: 400,
      category: 'permanent',
      code: 'IDEMPOTENCY_KEY_INVALID',
      retriable: false,
    });
  }
  return parsed.data;
}

export function parseUuidParam(raw: string, code: string, label: string): string {
  const parsed = UuidSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Invalid ${label} parameter`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return parsed.data;
}

export function parsePaginationLimit(raw: string | undefined, defaultLimit = 20): number {
  if (raw === undefined || raw === '') {
    return defaultLimit;
  }
  if (!/^\d+$/.test(raw)) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: 'Query parameter limit must be an integer between 1 and 100',
      status: 400,
      category: 'permanent',
      code: 'INVALID_LIMIT',
      retriable: false,
    });
  }
  const value = Number.parseInt(raw, 10);
  if (value < 1 || value > 100) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: 'Query parameter limit must be between 1 and 100',
      status: 400,
      category: 'permanent',
      code: 'INVALID_LIMIT',
      retriable: false,
    });
  }
  return value;
}

export function assertStrictObject(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
  code: string,
  title: string,
): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new ProblemException({
        type: 'urn:agentic:problem:validation-error',
        title: `Unexpected field '${key}' in request payload`,
        status: 400,
        category: 'permanent',
        code,
        retriable: false,
      });
    }
  }
  return obj;
}

export function parseSha256HexField(raw: unknown, field: string, code: string): string {
  if (typeof raw !== 'string' || !SHA256_HEX_REGEX.test(raw)) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be a 64-character lowercase SHA-256 hex digest`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return raw;
}

export function parseNonNegIntField(raw: unknown, field: string, code: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be a non-negative integer`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return raw;
}

export function parsePosIntField(raw: unknown, field: string, code: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be a positive integer`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return raw;
}

export function parseBoundedStringField(
  raw: unknown,
  field: string,
  minLen: number,
  maxLen: number,
  code: string,
): string {
  if (typeof raw !== 'string') {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be a string`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be between ${minLen} and ${maxLen} characters`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return trimmed;
}

export function parseBooleanField(raw: unknown, field: string, code: string): boolean {
  if (typeof raw !== 'boolean') {
    throw new ProblemException({
      type: 'urn:agentic:problem:validation-error',
      title: `Field '${field}' must be a boolean`,
      status: 400,
      category: 'permanent',
      code,
      retriable: false,
    });
  }
  return raw;
}

export function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') {
    return record.code;
  }
  if (record.cause && typeof record.cause === 'object') {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') {
      return causeCode;
    }
  }
  return undefined;
}
