import { defineConfig } from '@playwright/test';

/**
 * Playwright E2E harness baseline (P00-02).
 * Browser binaries are not auto-installed during `bun install` (trustedDependencies: []).
 * Real browser E2E suites are wired in Phase 01/04/05/07 against local/isolated test servers.
 */
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
