import { defineConfig } from 'vitest/config';

/**
 * Vitest real-service integration configuration (P01-01).
 * Runs against isolated Docker containers (Testcontainers); never mocks DB/RLS.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.integration.test.ts'],
    maxWorkers: 3,
    testTimeout: 90000,
    hookTimeout: 90000,
    passWithNoTests: false,
    expect: {
      requireAssertions: true,
    },
  },
});
