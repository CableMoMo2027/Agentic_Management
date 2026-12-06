import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * P00-01 Boundary Negative Test:
 * Verifies ESLint rejects a forbidden privileged database import inside apps/web.
 */
const root = resolve(import.meta.dirname, '..');
const probeFile = resolve(root, 'apps/web/src/__boundary_negative_probe__.ts');

try {
  writeFileSync(
    probeFile,
    "import { DATABASE_SCHEMAS } from '@agentic-management/database';\nexport const leaked = DATABASE_SCHEMAS;\n",
    'utf8',
  );
  const res = spawnSync(
    process.execPath,
    ['./node_modules/eslint/bin/eslint.js', 'apps/web/src/__boundary_negative_probe__.ts'],
    { cwd: root, encoding: 'utf8' },
  );
  if (res.status === 0) {
    console.error('FAIL: ESLint did NOT reject forbidden database import in apps/web!');
    process.exit(1);
  }
  if (!res.stdout.includes('BOUNDARY VIOLATION')) {
    console.error('FAIL: ESLint exited non-zero, but without BOUNDARY VIOLATION message:');
    console.error(res.stdout, res.stderr);
    process.exit(1);
  }
  console.log(
    'PASS: Boundary negative test rejected privileged @agentic-management/database import in apps/web.',
  );
} finally {
  rmSync(probeFile, { force: true });
}
