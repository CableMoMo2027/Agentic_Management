import { type Attributes, type Span, trace } from '@opentelemetry/api';
import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/**
 * Server-only observability & redaction baseline (P00-02).
 * Forbidden from browser imports (enforced by eslint.config.mjs).
 */
export const REDACTED = '[REDACTED]' as const;

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])?(authorization|cookie|set-cookie|api[_-]?key|token|secret|password|passwd|pwd|private[_-]?key|credential|credentials|service[_-]?role[_-]?key)$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(postgres(?:ql)?|mysql|redis|amqp):\/\/[^:\s/]+:[^@\s]+@/gi,
];

export const PINO_REDACT_PATHS: readonly string[] = [
  'authorization',
  'cookie',
  'apiKey',
  'api_key',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'password',
  'privateKey',
  'credential',
  'credentials',
  'headers.authorization',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  '*.authorization',
  '*.cookie',
  '*.apiKey',
  '*.api_key',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.password',
  '*.privateKey',
  '*.credential',
  '*.credentials',
];

export function redactSecretString(value: string): string {
  let result = value;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, (match, scheme?: string) => {
      if (scheme && match.includes('://')) {
        return `${scheme}://${REDACTED}@`;
      }
      return REDACTED;
    });
  }
  return result;
}

export function redactUnknown(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactSecretString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (value instanceof Error) {
    const serialized: Record<string, unknown> = {
      name: value.name,
      message: redactSecretString(value.message),
    };
    if (typeof value.stack === 'string') {
      serialized.stack = redactSecretString(value.stack);
    }
    if ('cause' in value && value.cause !== undefined) {
      serialized.cause = redactUnknown(value.cause, seen);
    }
    for (const [key, entry] of Object.entries(value)) {
      serialized[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactUnknown(entry, seen);
    }
    return serialized;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = REDACTED;
    } else {
      output[key] = redactUnknown(entry, seen);
    }
  }
  return output;
}

export interface CreateLoggerOptions {
  readonly service: string;
  readonly level?: string;
  readonly destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const pinoOptions: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: options.service },
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: REDACTED,
    },
    formatters: {
      log(obj) {
        return redactUnknown(obj) as Record<string, unknown>;
      },
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitized = inputArgs.map((arg) => redactUnknown(arg)) as Parameters<typeof method>;
        return method.apply(this, sanitized);
      },
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export function redactSpanAttributes(attrs: Record<string, unknown>): Attributes {
  const sanitized: Attributes = {};
  for (const [key, raw] of Object.entries(attrs)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = REDACTED;
      continue;
    }
    if (typeof raw === 'string') {
      sanitized[key] = redactSecretString(raw);
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      sanitized[key] = raw;
    }
  }
  return sanitized;
}

export function withSafeSpan<T>(
  tracerName: string,
  spanName: string,
  attrs: Record<string, unknown>,
  fn: (span: Span) => T,
): T {
  const tracer = trace.getTracer(tracerName);
  return tracer.startActiveSpan(spanName, { attributes: redactSpanAttributes(attrs) }, (span) => {
    try {
      return fn(span);
    } finally {
      span.end();
    }
  });
}

export async function withSafeSpanAsync<T>(
  tracerName: string,
  spanName: string,
  attrs: Record<string, unknown>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer(tracerName);
  return tracer.startActiveSpan(
    spanName,
    { attributes: redactSpanAttributes(attrs) },
    async (span) => {
      try {
        return await fn(span);
      } finally {
        span.end();
      }
    },
  );
}
