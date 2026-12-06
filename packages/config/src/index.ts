import { z } from 'zod';

/**
 * Server-only runtime configuration scaffold (P00-01).
 * Forbidden from browser imports (enforced by eslint.config.mjs).
 */
export const ServerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEPLOYMENT_MODE: z.enum(['local', 'cloud-office-only', 'hybrid']).default('local'),
});

export type ServerEnv = z.infer<typeof ServerEnvSchema>;

export function parseServerEnv(raw: Record<string, string | undefined>): ServerEnv {
  return ServerEnvSchema.parse(raw);
}
