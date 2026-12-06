import { type TaskState, TaskStateSchema } from '@agentic-management/contracts';

/**
 * SCAFFOLD PLACEHOLDER (P00-01) — not production UI.
 * Next.js App Router + React + Tailwind + shadcn/ui + Phaser are wired in P01-01/P04/P05.
 * Browser boundary: may import browser-safe contracts/ui/game only.
 */
export const WEB_SCAFFOLD_STATUS = 'SCAFFOLD_NOT_PRODUCTION' as const;

export function parseTaskStateForUi(raw: unknown): TaskState {
  return TaskStateSchema.parse(raw);
}
