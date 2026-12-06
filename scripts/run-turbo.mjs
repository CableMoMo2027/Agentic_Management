import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Cross-platform Turborepo launcher:
 * - Disables Turbo telemetry by default (opt-in telemetry only per AGENTS.md).
 * - Keeps Turbo config inside repo-local .turbo/config so sandboxed runs never touch host AppData/HOME.
 */
const root = resolve(import.meta.dirname, '..');
const turboConfigDir = resolve(root, '.turbo', 'config');
mkdirSync(turboConfigDir, { recursive: true });

const turboArgs = process.argv.slice(2);
const res = spawnSync(
  process.execPath,
  [resolve(root, 'node_modules/turbo/bin/turbo'), ...turboArgs],
  {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      TURBO_TELEMETRY_DISABLED: '1',
      TURBO_CONFIG_DIR_PATH: turboConfigDir,
    },
  },
);

process.exit(res.status ?? 1);
