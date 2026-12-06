import { describe, expect, it } from 'vitest';
import { ProblemSchema, TaskStateSchema } from '../../packages/contracts/dist/index.js';

describe('@agentic-management/contracts synthetic fixture (P00-02)', () => {
  it('accepts valid task states and rejects unknown states', () => {
    expect(TaskStateSchema.parse('draft')).toBe('draft');
    expect(TaskStateSchema.parse('ready_for_delivery')).toBe('ready_for_delivery');
    expect(() => TaskStateSchema.parse('invented_state')).toThrow();
  });

  it('accepts a valid RFC 9457 Problem payload', () => {
    const valid = ProblemSchema.parse({
      type: 'urn:agentic:problem:validation-error',
      title: 'Validation failed',
      status: 400,
      category: 'permanent',
      code: 'VALIDATION_FAILED',
      correlationId: '11111111-1111-4111-8111-111111111111',
      retriable: false,
      detail: 'Field expectedStateVersion must be a positive integer.',
    });
    expect(valid.status).toBe(400);
    expect(valid.retriable).toBe(false);
  });

  it('rejects a deliberately invalid Problem payload with unknown fields or bad status', () => {
    const result = ProblemSchema.safeParse({
      type: 'urn:agentic:problem:bad',
      title: 'Bad',
      status: 200,
      category: 'not-a-category',
      code: 'BAD',
      correlationId: 'not-a-uuid',
      retriable: 'yes',
      extraLeakedField: 'should-fail-strict',
    });
    expect(result.success).toBe(false);
  });
});
