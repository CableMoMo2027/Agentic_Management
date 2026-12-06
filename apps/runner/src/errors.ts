import { randomUUID } from 'node:crypto';
import { type Problem, ProblemSchema } from '@agentic-management/contracts';

export class RunnerProblemError extends Error {
  readonly problem: Problem;

  constructor(input: Omit<Problem, 'correlationId'> & { correlationId?: string }) {
    const validated = ProblemSchema.parse({
      ...input,
      correlationId: input.correlationId ?? randomUUID(),
    });
    super(`${validated.code}: ${validated.title}`);
    this.name = 'RunnerProblemError';
    this.problem = validated;
  }
}
