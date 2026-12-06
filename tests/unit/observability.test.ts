import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  REDACTED,
  redactSpanAttributes,
  withSafeSpanAsync,
} from '../../packages/observability/dist/index.js';

describe('@agentic-management/observability redaction (P00-02)', () => {
  it('redacts fake secrets from structured fields, compound keys, headers, and inline messages', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });

    const fakeApiKey = 'sk-test-fake-secret-9876543210abcdef';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fakesignature12345';
    const fakeDbUrl = 'postgres://admin:supersecretpw@127.0.0.1:54322/agentic_local';

    const logger = createLogger({ service: 'p00-02-test', destination: sink });
    logger.info(
      {
        apiKey: fakeApiKey,
        openaiApiKey: 'fake-openai-compound-key',
        dbPassword: 'fake-db-password-value',
        supabaseServiceRoleKey: 'fake-service-role-val',
        bearerToken: 'fake-bearer-compound-token',
        headers: {
          authorization: `Bearer ${fakeJwt}`,
          cookie: 'session=fake-cookie-val',
        },
        nested: {
          token: 'fake-nested-token',
          safeField: 'visible-value',
        },
        connection: fakeDbUrl,
      },
      `Attempted call with ${fakeApiKey} and Bearer ${fakeJwt}`,
    );

    const serialized = lines.join('\n');
    expect(serialized).not.toContain(fakeApiKey);
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).not.toContain('fake-openai-compound-key');
    expect(serialized).not.toContain('fake-db-password-value');
    expect(serialized).not.toContain('fake-service-role-val');
    expect(serialized).not.toContain('fake-bearer-compound-token');
    expect(serialized).not.toContain('supersecretpw');
    expect(serialized).not.toContain('fake-cookie-val');
    expect(serialized).not.toContain('fake-nested-token');
    expect(serialized).toContain(REDACTED);
    expect(serialized).toContain('visible-value');
  });

  it('preserves Error diagnostics while redacting secrets in message, stack, and cause', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });

    const fakeErrSecret = 'sk-test-error-secret-999988887777';
    const causeErr = new Error(`DB failed at postgres://user:topsecret@127.0.0.1:5432/local`);
    const err = new Error(`Upstream rejected ${fakeErrSecret}`, { cause: causeErr });

    const logger = createLogger({ service: 'p00-02-error-test', destination: sink });
    logger.error({ err }, 'Request failed');

    const serialized = lines.join('\n');
    expect(serialized).toContain('"name":"Error"');
    expect(serialized).toContain('Upstream rejected [REDACTED]');
    expect(serialized).not.toContain(fakeErrSecret);
    expect(serialized).not.toContain('topsecret');
  });

  it('redacts fake secrets from OpenTelemetry span attributes and supports async spans', async () => {
    const fakeKey = 'sk-test-otel-secret-abcdef123456';
    const attrs = redactSpanAttributes({
      openaiApiKey: fakeKey,
      'http.url': `https://example.invalid/?k=${fakeKey}`,
      'task.id': 'P00-02',
      'attempt.count': 1,
    });

    expect(attrs.openaiApiKey).toBe(REDACTED);
    expect(String(attrs['http.url'])).not.toContain(fakeKey);
    expect(String(attrs['http.url'])).toContain(REDACTED);
    expect(attrs['task.id']).toBe('P00-02');
    expect(attrs['attempt.count']).toBe(1);

    const result = await withSafeSpanAsync(
      'p00-02-tracer',
      'async-redaction-check',
      { dbPassword: 'never-leak-password', 'task.id': 'P00-02' },
      async () => 'ok',
    );
    expect(result).toBe('ok');
  });
});
