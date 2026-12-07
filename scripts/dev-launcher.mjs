#!/usr/bin/env node
/**
 * Reproducible Dev CLI & Independent Local Service Launcher (P08-03, AC-13).
 *
 * Usage:
 *   node ./scripts/dev-launcher.mjs --preflight-json   # Print environment & 3-mode preflight JSON
 *   node ./scripts/dev-launcher.mjs --start-stack      # Start real Local Runner (4100) + Virtual Office (4200) + Next.js Web (3000)
 *   node ./scripts/dev-launcher.mjs --runner-only      # Start real Local Runner + Virtual Office without spawning Next.js
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..');
const lockfilePath = join(repoRoot, 'bun.lock');

function computeLockfileSha256() {
  if (!existsSync(lockfilePath)) return null;
  return createHash('sha256').update(readFileSync(lockfilePath)).digest('hex').toUpperCase();
}

function buildPreflightReport() {
  const nodeVersion = process.versions.node;
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10);
  return {
    os: `${process.platform}-${process.arch}`,
    nodeVersion,
    nodeSupported: major >= 24 && major < 27,
    lockfileSha256: computeLockfileSha256(),
    composeFilePresent: existsSync(
      join(repoRoot, 'infra', 'compose', 'docker-compose.full-local.yml'),
    ),
    modes: {
      local: { requiresCloud: false, requiresLocalInstall: true, browserClosureStopsRunner: false },
      hybrid: { requiresCloud: true, requiresLocalInstall: true, browserClosureStopsRunner: false },
      'cloud-office-only': {
        requiresCloud: true,
        requiresLocalInstall: false,
        browserClosureStopsRunner: false,
      },
    },
    wslConfigHint:
      process.platform === 'win32'
        ? 'Recommend bounded memory cap in %USERPROFILE%\\.wslconfig for 16 GB reference hosts.'
        : null,
  };
}

if (process.argv.includes('--preflight-json')) {
  process.stdout.write(`${JSON.stringify(buildPreflightReport(), null, 2)}\n`);
  process.exit(0);
}

const startStack = process.argv.includes('--start-stack');
const runnerOnly = process.argv.includes('--runner-only');

if (startStack || runnerOnly) {
  const runnerPort = Number(process.env.LOCAL_RUNNER_PORT ?? 4100);
  const officePort = Number(process.env.OFFICE_PORT ?? 4200);
  const webPort = Number(process.env.WEB_PORT ?? 3000);
  const adminPgUrl =
    process.env.LOCAL_PG_URL ??
    'postgresql://postgres:agentic-local-dev-change-me@127.0.0.1:54322/agentic_local';
  const worktreeDir = resolve(process.env.LOCAL_WORKTREE_DIR ?? repoRoot);

  const runnerDist = join(repoRoot, 'apps', 'runner', 'dist', 'index.js');
  const apiDist = join(repoRoot, 'apps', 'api', 'dist', 'index.js');
  const dbDist = join(repoRoot, 'packages', 'database', 'dist', 'index.js');

  if (!existsSync(runnerDist) || !existsSync(apiDist) || !existsSync(dbDist)) {
    console.error(
      '[dev-launcher] Built packages missing. Run `bun run build` first before starting the local stack.',
    );
    process.exit(2);
  }

  const [runnerMod, apiMod, dbMod] = await Promise.all([
    import(pathToFileURL(runnerDist).href),
    import(pathToFileURL(apiDist).href),
    import(pathToFileURL(dbDist).href),
  ]);

  const adminPool = dbMod.createPgPool({ connectionString: adminPgUrl });
  try {
    await adminPool.query('select 1');
  } catch (err) {
    await adminPool.end().catch(() => {});
    console.error(
      `[dev-launcher] Fail-closed: cannot reach local PostgreSQL (${err instanceof Error ? err.message : String(err)}).`,
    );
    console.error(
      '[dev-launcher] Start full-local PostgreSQL first: docker compose -f infra/compose/docker-compose.full-local.yml up -d',
    );
    process.exit(2);
  }

  const schemaCheck = await adminPool.query("select to_regclass('eng.principals') as tbl");
  if (!schemaCheck.rows[0]?.tbl) {
    await dbMod.applyLocalMigrations(adminPool);
  }

  const runtimePassword = `local_rt_${randomBytes(12).toString('hex')}`;
  await adminPool.query(
    `alter role agentic_runtime login password '${runtimePassword}' nobypassrls`,
  );

  const parsedAdminUrl = new URL(adminPgUrl);
  parsedAdminUrl.username = 'agentic_runtime';
  parsedAdminUrl.password = runtimePassword;
  const runtimePool = dbMod.createPgPool({ connectionString: parsedAdminUrl.toString() });
  const engDb = dbMod.createEngDb(runtimePool);

  const issuer = 'https://local.agentic.dev/auth/v1';
  const ownerId = '00000000-0000-4000-8000-000000000010';
  const workspaceId = '00000000-0000-4000-8000-000000000100';
  const projectId = '00000000-0000-4000-8000-000000000200';
  const taskId = '00000000-0000-4000-8000-000000000001';
  const officeId = 'office-local-dev';

  await adminPool.query(
    `insert into eng.principals (id, issuer, subject, actor_kind)
     values ($1, $2, 'owner:local-dev', 'human')
     on conflict (id) do nothing`,
    [ownerId, issuer],
  );

  const ownerActor = { principalId: ownerId, issuer };
  const bearerToken = `local-dev-${randomUUID()}`;
  const kp = runnerMod.generateDeviceKeyPair();
  const device = await runnerMod.registerDevice(engDb, ownerActor, kp.publicKeyPem);
  const deviceGrant = runnerMod.signDeviceGrant(
    {
      deviceId: device.id,
      principalId: ownerId,
      issuer,
      scope: 'runner:local',
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    },
    kp.privateKeyPem,
  );

  // 1. Real Local Runner HTTP Server (SEC-14 Host/Origin/Bearer/Ed25519 + Editor + PTY + Approvals)
  const runnerServer = await runnerMod.startLocalRunnerServer({
    db: engDb,
    port: runnerPort,
    allowedOrigins: [`http://127.0.0.1:${webPort}`, `http://localhost:${webPort}`],
    verifyBearer: async (authHeader) => {
      if (authHeader !== `Bearer ${bearerToken}`) {
        throw new Error('Unauthorized');
      }
      return ownerActor;
    },
    resolveTaskWorktree: async (requestedTaskId, actor) => {
      if (requestedTaskId === taskId && actor.principalId === ownerId) {
        return worktreeDir;
      }
      return null;
    },
    resolvePtyGrant: async (requestedTaskId, actor) => {
      if (requestedTaskId === taskId && actor.principalId === ownerId) {
        return 'write';
      }
      return null;
    },
  });

  // 2. Real Authoritative Socket.IO Virtual Office Server
  const authority = new apiMod.VirtualOfficeAuthority();
  authority.createOffice({
    officeId,
    templateId: 'studio-open-v1',
    hostUserId: ownerId,
    hostDisplayName: 'Local Owner',
    hostAvatarPresetId: 'architect-slate',
  });
  const officeServer = await apiMod.startVirtualOfficeRealtimeServer({
    authority,
    port: officePort,
    verifySessionToken: (token) => (token === bearerToken ? { userId: ownerId } : null),
  });

  const pairingFragment = new URLSearchParams({
    token: bearerToken,
    grant: deviceGrant,
    officeUrl: officeServer.url,
    officeId,
    workspaceId,
    projectId,
    taskId,
  }).toString();

  console.log(
    JSON.stringify({
      event: 'dev_stack_ready',
      runnerUrl: runnerServer.baseUrl,
      officeUrl: officeServer.url,
      officeId,
      workspaceId,
      projectId,
      taskId,
      worktreeDir,
      browserClosureStopsRunner: false,
      webUrl: runnerOnly ? null : `http://127.0.0.1:${webPort}/#${pairingFragment}`,
    }),
  );

  let webChild = null;
  if (!runnerOnly) {
    console.log(`[dev-launcher] Starting Next.js Web UI on http://127.0.0.1:${webPort} ...`);
    webChild = spawn(
      process.execPath,
      [
        join(repoRoot, 'apps', 'web', 'node_modules', 'next', 'dist', 'bin', 'next'),
        'dev',
        '-H',
        '127.0.0.1',
        '-p',
        String(webPort),
      ],
      { cwd: join(repoRoot, 'apps', 'web'), stdio: 'inherit' },
    );
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (webChild && !webChild.killed) {
      webChild.kill();
    }
    await runnerServer.close().catch(() => {});
    await officeServer.close().catch(() => {});
    await runtimePool.end().catch(() => {});
    await adminPool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
} else {
  console.log(
    'Usage: node ./scripts/dev-launcher.mjs [--preflight-json | --start-stack | --runner-only]',
  );
}
