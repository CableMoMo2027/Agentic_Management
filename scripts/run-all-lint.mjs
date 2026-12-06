import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

function run(label, args) {
  const res = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`FAIL: ${label} exited with code ${res.status}`);
    process.exit(res.status ?? 1);
  }
}

run('Biome check', ['./node_modules/@biomejs/biome/bin/biome', 'check', '.']);
run('ESLint boundaries', ['./node_modules/eslint/bin/eslint.js', 'apps', 'packages']);
console.log('PASS: Biome and ESLint boundary checks passed.');
