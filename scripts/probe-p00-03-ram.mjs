import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

/**
 * P00-03 Probe 4: Minimal Local Supabase Compose RAM Overhead Probe.
 * Starts `infra/supabase/docker-compose.minimal.yml` with an ephemeral password,
 * waits for healthcheck, measures container RSS via `docker stats --no-stream`, and tears down cleanly.
 */
const root = resolve(import.meta.dirname, '..');
const composeFile = resolve(root, 'infra/supabase/docker-compose.minimal.yml');
const projectName = `agentic-p00-03-ram-${Date.now()}`;
const env = {
  ...process.env,
  LOCAL_PG_PASSWORD: 'probe_only_ephemeral_pw',
  LOCAL_PG_PORT: '55432',
};

function runDocker(args) {
  return spawnSync('docker', args, { cwd: root, encoding: 'utf8', env });
}

const info = runDocker(['info', '--format', '{{.ServerVersion}}']);
if (info.status !== 0) {
  console.error('BLOCKED: Docker Engine is not reachable. Start Docker Desktop and re-run.');
  if (info.stderr) console.error(info.stderr.trim());
  process.exit(2);
}

try {
  const up = runDocker(['compose', '-p', projectName, '-f', composeFile, 'up', '-d', '--wait']);
  if (up.status !== 0) {
    console.error('FAIL: docker compose up failed:', up.stderr);
    process.exit(1);
  }

  const ps = runDocker(['compose', '-p', projectName, '-f', composeFile, 'ps', '-q']);
  const ids = (ps.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const stats = runDocker([
    'stats',
    '--no-stream',
    '--format',
    '{{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}',
    ...ids,
  ]);
  console.log('PASS: Minimal Local Supabase Compose RAM stats:');
  console.log((stats.stdout ?? '').trim());
} finally {
  runDocker(['compose', '-p', projectName, '-f', composeFile, 'down', '-v']);
}
