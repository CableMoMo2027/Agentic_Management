import { parseServerEnv } from '@agentic-management/config';
import { TaskStateSchema } from '@agentic-management/contracts';
import { DATABASE_SCHEMAS } from '@agentic-management/database';

/**
 * SCAFFOLD PLACEHOLDER (P00-01) — not production runner.
 * Local Node.js LTS orchestrator, Docker sandbox, Controlled Egress Gateway, Git & PTY are wired in P01-02/P02-01.
 */
export const RUNNER_SCAFFOLD_STATUS = 'SCAFFOLD_NOT_PRODUCTION' as const;

export function describeRunnerScaffold() {
  const env = parseServerEnv(process.env);
  return {
    status: RUNNER_SCAFFOLD_STATUS,
    runtime: `node-${process.version}`,
    mode: env.DEPLOYMENT_MODE,
    schemas: DATABASE_SCHEMAS,
    initialState: TaskStateSchema.parse('draft'),
  };
}
