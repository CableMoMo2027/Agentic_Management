import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * P00-01 Boundary Negative Test (non-mutating via ESLint --stdin):
 * Verifies ESLint rejects forbidden imports across browser, contract, API, and runner boundaries
 * without writing temporary files into the live source tree.
 */
const root = resolve(import.meta.dirname, '..');

const cases = [
  {
    name: 'apps/web -> @agentic-management/database',
    filename: 'apps/web/src/__boundary_probe__.ts',
    code: "import { DATABASE_SCHEMAS } from '@agentic-management/database';\nexport const leaked = DATABASE_SCHEMAS;\n",
  },
  {
    name: 'apps/web -> relative packages/config',
    filename: 'apps/web/src/__boundary_probe__.ts',
    code: "import { parseServerEnv } from '../../../packages/config/src/index.js';\nexport const leaked = parseServerEnv;\n",
  },
  {
    name: 'packages/contracts -> @agentic-management/database',
    filename: 'packages/contracts/src/__boundary_probe__.ts',
    code: "import { DATABASE_SCHEMAS } from '@agentic-management/database';\nexport const leaked = DATABASE_SCHEMAS;\n",
  },
  {
    name: 'apps/api -> @agentic-management/runner',
    filename: 'apps/api/src/__boundary_probe__.ts',
    code: "import { RUNNER_SCAFFOLD_STATUS } from '@agentic-management/runner';\nexport const leaked = RUNNER_SCAFFOLD_STATUS;\n",
  },
];

for (const tc of cases) {
  const res = spawnSync(
    process.execPath,
    ['./node_modules/eslint/bin/eslint.js', '--stdin', '--stdin-filename', tc.filename],
    { cwd: root, input: tc.code, encoding: 'utf8' },
  );
  if (res.status === 0) {
    console.error(`FAIL: ESLint did NOT reject forbidden import (${tc.name})!`);
    process.exit(1);
  }
  if (!res.stdout.includes('BOUNDARY VIOLATION')) {
    console.error(
      `FAIL: ESLint exited non-zero for (${tc.name}), but without BOUNDARY VIOLATION message:`,
    );
    console.error(res.stdout, res.stderr);
    process.exit(1);
  }
  console.log(`PASS: Boundary negative test rejected (${tc.name}).`);
}
