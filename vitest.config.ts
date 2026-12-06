import { defineConfig } from 'vitest/config';

/**
 * Vitest baseline configuration (P00-02):
 * - passWithNoTests: false -> empty test runs fail CI.
 * - expect.requireAssertions: true -> fake-green tests with 0 assertions fail CI.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    passWithNoTests: false,
    expect: {
      requireAssertions: true,
    },
  },
});
