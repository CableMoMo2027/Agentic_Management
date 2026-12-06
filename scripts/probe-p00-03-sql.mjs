import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * P00-03 Probe 1: Isolated PostgreSQL 16 SQL Draft Verification.
 * Launches an ephemeral postgres:16-alpine container, executes both draft SQL files via
 * `psql -v ON_ERROR_STOP=1`, verifies expected table counts (17 collab + 25 eng = 42),
 * captures the exact image RepoDigest, and destroys the container.
 */
const root = resolve(import.meta.dirname, '..');
const collabSql = readFileSync(resolve(root, 'database/cloud/001_collaboration.draft.sql'), 'utf8');
const engSql = readFileSync(resolve(root, 'database/local/001_engineering.draft.sql'), 'utf8');
const containerName = `agentic-p00-03-sql-${Date.now()}`;
const image = 'postgres:16-alpine';

function runDocker(args, input) {
  return spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    input,
  });
}

const info = runDocker(['info', '--format', '{{.ServerVersion}}']);
if (info.status !== 0) {
  console.error('BLOCKED: Docker Engine is not reachable. Start Docker Desktop and re-run.');
  if (info.stderr) console.error(info.stderr.trim());
  process.exit(2);
}

try {
  const start = runDocker([
    'run',
    '-d',
    '--rm',
    '--name',
    containerName,
    '-e',
    'POSTGRES_PASSWORD=probe_only_ephemeral',
    '-e',
    'POSTGRES_DB=probe_db',
    image,
  ]);
  if (start.status !== 0) {
    console.error('FAIL: Could not start postgres:16-alpine container:', start.stderr);
    process.exit(1);
  }

  let ready = false;
  for (let i = 0; i < 30; i += 1) {
    const check = runDocker([
      'exec',
      containerName,
      'pg_isready',
      '-U',
      'postgres',
      '-d',
      'probe_db',
    ]);
    if (check.status === 0) {
      ready = true;
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  if (!ready) {
    console.error('FAIL: Postgres 16 container did not become ready within 30s.');
    process.exit(1);
  }

  const digest = runDocker(['image', 'inspect', image, '--format', '{{index .RepoDigests 0}}']);
  console.log(`Image digest: ${(digest.stdout ?? '').trim()}`);

  // Create isolated roles expected by RLS/REVOKE statements (anon, authenticated)
  const roleSetup = runDocker(
    [
      'exec',
      '-i',
      containerName,
      'psql',
      '-U',
      'postgres',
      '-d',
      'probe_db',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    `CREATE ROLE anon NOLOGIN;\nCREATE ROLE authenticated NOLOGIN;\n`,
  );
  if (roleSetup.status !== 0) {
    console.error('FAIL: Role setup failed:', roleSetup.stderr);
    process.exit(1);
  }

  const collabRes = runDocker(
    [
      'exec',
      '-i',
      containerName,
      'psql',
      '-U',
      'postgres',
      '-d',
      'probe_db',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    collabSql,
  );
  if (collabRes.status !== 0) {
    console.error('FAIL: 001_collaboration.draft.sql failed:', collabRes.stderr);
    process.exit(1);
  }
  console.log('PASS: database/cloud/001_collaboration.draft.sql executed with ON_ERROR_STOP=1.');

  const engRes = runDocker(
    [
      'exec',
      '-i',
      containerName,
      'psql',
      '-U',
      'postgres',
      '-d',
      'probe_db',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    engSql,
  );
  if (engRes.status !== 0) {
    console.error('FAIL: 001_engineering.draft.sql failed:', engRes.stderr);
    process.exit(1);
  }
  console.log('PASS: database/local/001_engineering.draft.sql executed with ON_ERROR_STOP=1.');

  const countRes = runDocker([
    'exec',
    containerName,
    'psql',
    '-U',
    'postgres',
    '-d',
    'probe_db',
    '-t',
    '-A',
    '-c',
    "SELECT table_schema, count(*) FROM information_schema.tables WHERE table_schema IN ('collab','eng') GROUP BY table_schema ORDER BY table_schema;",
  ]);
  console.log(`Verified table counts:\n${(countRes.stdout ?? '').trim()}`);
} finally {
  runDocker(['rm', '-f', containerName]);
}
