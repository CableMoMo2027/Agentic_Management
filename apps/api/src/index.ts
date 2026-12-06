import { parseServerEnv } from '@agentic-management/config';
import { type Problem, ProblemSchema } from '@agentic-management/contracts';
import { DATABASE_SCHEMAS } from '@agentic-management/database';

/**
 * SCAFFOLD PLACEHOLDER (P00-01) — not production API.
 * NestJS + Fastify core + Office Host (Socket.IO / LiveKit) are wired in P01-01/P07-01.
 */
export const API_SCAFFOLD_STATUS = 'SCAFFOLD_NOT_PRODUCTION' as const;

export function describeApiScaffold() {
  const env = parseServerEnv(process.env);
  return {
    status: API_SCAFFOLD_STATUS,
    mode: env.DEPLOYMENT_MODE,
    schemas: DATABASE_SCHEMAS,
  };
}

export function validateProblem(raw: unknown): Problem {
  return ProblemSchema.parse(raw);
}
