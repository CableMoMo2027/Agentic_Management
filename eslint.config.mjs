import tsParser from '@typescript-eslint/parser';

/**
 * Targeted ESLint boundary rules (P00-01):
 * - Browser app (apps/web) may ONLY import browser-safe packages (@agentic-management/contracts, ui, game).
 * - Privileged packages (database, security, agent-core, model-adapters, coding-adapters, observability, config)
 *   and other apps (apps/api, apps/runner) are strictly forbidden from apps/web.
 * - apps/api and apps/runner must communicate via contracts, never importing each other's internals.
 */
export default [
  {
    files: ['apps/web/**/*.{ts,tsx,js,mjs}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@agentic-management/database',
                '@agentic-management/database/*',
                '@agentic-management/security',
                '@agentic-management/security/*',
                '@agentic-management/agent-core',
                '@agentic-management/agent-core/*',
                '@agentic-management/model-adapters',
                '@agentic-management/model-adapters/*',
                '@agentic-management/coding-adapters',
                '@agentic-management/coding-adapters/*',
                '@agentic-management/config',
                '@agentic-management/config/*',
                '@agentic-management/observability',
                '@agentic-management/observability/*',
                '@agentic-management/api',
                '@agentic-management/runner',
                '**/apps/api/**',
                '**/apps/runner/**',
                '**/packages/database/**',
                'node-pty',
                'dockerode',
                'pg',
                'drizzle-orm',
                'drizzle-orm/*',
              ],
              message:
                'BOUNDARY VIOLATION: apps/web (browser) cannot import privileged server, database, or runner modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/**/*.{ts,js,mjs}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@agentic-management/runner', '**/apps/runner/**'],
              message:
                'BOUNDARY VIOLATION: apps/api must not import apps/runner internals; use @agentic-management/contracts.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/runner/**/*.{ts,js,mjs}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@agentic-management/api', '**/apps/api/**'],
              message:
                'BOUNDARY VIOLATION: apps/runner must not import apps/api internals; use @agentic-management/contracts.',
            },
          ],
        },
      ],
    },
  },
];
