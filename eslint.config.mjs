import tsParser from '@typescript-eslint/parser';

const PRIVILEGED_FOR_BROWSER = [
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
  '@agentic-management/api/*',
  '@agentic-management/runner',
  '@agentic-management/runner/*',
  '**/apps/api/**',
  '**/apps/runner/**',
  '**/packages/database/**',
  '**/packages/config/**',
  '**/packages/security/**',
  '**/packages/agent-core/**',
  '**/packages/model-adapters/**',
  '**/packages/coding-adapters/**',
  '**/packages/observability/**',
  'node-pty',
  'dockerode',
  'pg',
  'drizzle-orm',
  'drizzle-orm/*',
];

/**
 * Targeted ESLint boundary rules (P00-01):
 * - Browser app (apps/web) and browser-safe packages (packages/contracts) may NEVER import
 *   privileged server, database, config, security, or runner modules (package or relative paths).
 * - apps/api and apps/runner must communicate via contracts, never importing each other's internals.
 */
export default [
  {
    ignores: ['**/dist/**', '**/.next/**', '**/node_modules/**', '**/next-env.d.ts'],
  },
  {
    files: ['apps/web/**/*.{ts,tsx,js,mjs,mts,cjs,cts}'],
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
              group: PRIVILEGED_FOR_BROWSER,
              message:
                'BOUNDARY VIOLATION: apps/web (browser) cannot import privileged server, database, or runner modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/contracts/**/*.{ts,tsx,js,mjs,mts,cjs,cts}'],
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
                ...PRIVILEGED_FOR_BROWSER,
                '@agentic-management/web',
                '@agentic-management/web/*',
                '**/apps/web/**',
              ],
              message:
                'BOUNDARY VIOLATION: packages/contracts must remain browser-safe and cannot import privileged packages or app internals.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/**/*.{ts,js,mjs,mts,cjs,cts}'],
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
                '@agentic-management/runner',
                '@agentic-management/runner/*',
                '**/apps/runner/**',
              ],
              message:
                'BOUNDARY VIOLATION: apps/api must not import apps/runner internals; use @agentic-management/contracts.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/runner/**/*.{ts,js,mjs,mts,cjs,cts}'],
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
              group: ['@agentic-management/api', '@agentic-management/api/*', '**/apps/api/**'],
              message:
                'BOUNDARY VIOLATION: apps/runner must not import apps/api internals; use @agentic-management/contracts.',
            },
          ],
        },
      ],
    },
  },
];
