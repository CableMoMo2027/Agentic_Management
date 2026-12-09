#!/usr/bin/env node
/**
 * Reproducible Dev CLI & Independent Local Service Launcher (P08-03, AC-13).
 *
 * Usage:
 *   node ./scripts/dev-launcher.mjs --preflight-json   # Print environment & 3-mode preflight JSON
 *   node ./scripts/dev-launcher.mjs --start-stack      # Start Core API (4000) + Local Runner (4100) + Office (4200) + Next.js Web (3000)
 *   node ./scripts/dev-launcher.mjs --runner-only      # Start real Local Runner + Virtual Office without spawning Next.js
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..');
const lockfilePath = join(repoRoot, 'bun.lock');
const configDist = join(repoRoot, 'packages', 'config', 'dist', 'index.js');

function computeLockfileSha256() {
  if (!existsSync(lockfilePath)) return null;
  return createHash('sha256').update(readFileSync(lockfilePath)).digest('hex').toUpperCase();
}

async function loadModeProfiles() {
  if (!existsSync(configDist)) {
    throw new Error('Built @agentic-management/config missing. Run `bun run build` first.');
  }
  const configMod = await import(pathToFileURL(configDist).href);
  return configMod.DEPLOYMENT_MODE_PROFILES;
}

async function buildPreflightReport() {
  const nodeVersion = process.versions.node;
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10);
  const profiles = await loadModeProfiles();
  return {
    os: `${process.platform}-${process.arch}`,
    nodeVersion,
    nodeSupported: major >= 24 && major < 27,
    lockfileSha256: computeLockfileSha256(),
    composeFilePresent: existsSync(
      join(repoRoot, 'infra', 'compose', 'docker-compose.full-local.yml'),
    ),
    modes: Object.fromEntries(
      Object.entries(profiles).map(([k, p]) => [
        k,
        {
          requiresCloud: p.requiresCloud,
          requiresLocalInstall: p.requiresLocalInstall,
          browserClosureStopsRunner: p.browserClosureStopsRunner,
        },
      ]),
    ),
    wslConfigHint:
      process.platform === 'win32'
        ? 'Recommend bounded memory cap in %USERPROFILE%\\.wslconfig for 16 GB reference hosts.'
        : null,
  };
}

if (process.argv.includes('--preflight-json')) {
  process.stdout.write(`${JSON.stringify(await buildPreflightReport(), null, 2)}\n`);
  process.exit(0);
}

const startStack = process.argv.includes('--start-stack');
const runnerOnly = process.argv.includes('--runner-only');

if (startStack || runnerOnly) {
  const runnerPort = Number(process.env.LOCAL_RUNNER_PORT ?? 4100);
  const officePort = Number(process.env.OFFICE_PORT ?? 4200);
  const webPort = Number(process.env.WEB_PORT ?? 3000);
  const apiPort = Number(process.env.API_PORT ?? 4000);
  const pgPassword = process.env.LOCAL_POSTGRES_PASSWORD;
  const adminPgUrl =
    process.env.LOCAL_PG_URL ??
    (pgPassword
      ? `postgresql://postgres:${encodeURIComponent(pgPassword)}@127.0.0.1:54322/agentic_local`
      : null);
  const worktreeDir = resolve(process.env.LOCAL_WORKTREE_DIR ?? repoRoot);
  const enableFixtureExecution = process.env.AGENTIC_DEV_EXECUTION_FIXTURE === '1';
  const registryFile = process.env.AGENTIC_DEV_REPOSITORY_REGISTRY;
  const localModelFile = process.env.AGENTIC_DEV_LOCAL_MODEL_CONFIG;
  if (enableFixtureExecution && runnerOnly) {
    console.error('[dev-launcher] Fixture execution requires --start-stack.');
    process.exit(2);
  }

  if (!adminPgUrl) {
    console.error(
      '[dev-launcher] Fail-closed: set LOCAL_PG_URL or LOCAL_POSTGRES_PASSWORD in your local environment (no default plaintext password).',
    );
    process.exit(2);
  }

  let adminUrl;
  try {
    adminUrl = new URL(adminPgUrl);
    if (
      !['postgres:', 'postgresql:'].includes(adminUrl.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(adminUrl.hostname) ||
      adminUrl.search ||
      adminUrl.hash
    ) {
      throw new Error('Invalid local database address.');
    }
  } catch {
    console.error(
      '[dev-launcher] Use a loopback PostgreSQL URI without query options or fragments.',
    );
    process.exit(2);
  }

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
  let executionFixture;
  if (enableFixtureExecution) {
    const fixtureRoot = join(repoRoot, '.agentic-dev', 'execution-fixtures');
    mkdirSync(fixtureRoot, { recursive: true, mode: 0o700 });
    const fixtureDir = mkdtempSync(join(fixtureRoot, 'session-'));
    const fixtureRepo = join(fixtureDir, 'repo');
    const gitConfigFile = join(fixtureDir, 'global.gitconfig');
    mkdirSync(fixtureRepo, { mode: 0o700 });
    writeFileSync(gitConfigFile, '', { flag: 'wx', mode: 0o600 });
    const gitOptions = { timeoutMs: 4000, isolatedConfigFile: gitConfigFile };
    const init = runnerMod.runHardenedGit(fixtureRepo, ['init', '--template='], gitOptions);
    const baseline =
      init.status === 0 &&
      runnerMod.runHardenedGit(
        fixtureRepo,
        [
          '-c',
          'user.name=Local fixture',
          '-c',
          'user.email=fixture@agentic.invalid',
          'commit',
          '--allow-empty',
          '-m',
          'Fixture baseline',
        ],
        gitOptions,
      ).status === 0;
    if (!baseline) {
      console.error(
        '[dev-launcher] Could not initialize the disposable execution fixture repository.',
      );
      process.exit(2);
    }
    executionFixture = {
      repoRoot: fixtureRepo,
      worktreesRoot: join(fixtureDir, 'runs'),
      gitConfigFile,
    };
  }

  let executionRepositories;
  if (localModelFile && !registryFile) {
    console.error('[dev-launcher] Local model execution requires a local repository registry.');
    process.exit(2);
  }
  if (registryFile) {
    if (runnerOnly) {
      console.error('[dev-launcher] Repository selection requires --start-stack.');
      process.exit(2);
    }
    const worktreesRoot = join(repoRoot, '.agentic-dev', 'repository-runs');
    const gitConfigFile = join(repoRoot, '.agentic-dev', 'repository.gitconfig');
    let localModelConfig;
    if (localModelFile) {
      try {
        localModelConfig = JSON.parse(readFileSync(resolve(localModelFile), 'utf8'));
      } catch {
        console.warn('[dev-launcher] Local model disabled: could not read model configuration.');
      }
    }
    try {
      const entries = JSON.parse(readFileSync(resolve(registryFile), 'utf8'));
      if (!Array.isArray(entries)) throw new Error('Expected a repository registry array.');
      mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
      if (!existsSync(gitConfigFile)) writeFileSync(gitConfigFile, '', { flag: 'wx', mode: 0o600 });
      if (readFileSync(gitConfigFile).byteLength !== 0)
        throw new Error('Unexpected execution Git config.');
      executionRepositories = {
        entries,
        worktreesRoot,
        gitConfigFile,
        ...(localModelConfig !== undefined ? { localModelConfig } : {}),
      };
    } catch {
      console.error('[dev-launcher] Could not load the local repository registry.');
      process.exit(2);
    }
  }

  const adminPool = dbMod.createPgPool({ connectionString: adminUrl.toString() });
  try {
    await adminPool.query('select 1');
  } catch (err) {
    try {
      await adminPool.end();
    } catch (closeErr) {
      console.error('[dev-launcher] Failed to close admin PG pool:', closeErr);
    }
    console.error(
      `[dev-launcher] Fail-closed: cannot reach local PostgreSQL (${err instanceof Error ? err.message : String(err)}).`,
    );
    console.error(
      '[dev-launcher] Start full-local PostgreSQL first: docker compose -f infra/compose/docker-compose.full-local.yml up -d',
    );
    process.exit(2);
  }

  const schemaCheck = await adminPool.query("select to_regclass('eng.principals') as tbl");
  if (!schemaCheck.rows[0]?.tbl || executionRepositories) {
    await dbMod.applyLocalMigrations(adminPool);
  }

  const runtimePassword = `local_rt_${randomBytes(12).toString('hex')}`;
  await adminPool.query(
    `alter role agentic_runtime login password '${runtimePassword}' nobypassrls`,
  );

  const parsedAdminUrl = new URL(adminUrl);
  parsedAdminUrl.username = 'agentic_runtime';
  parsedAdminUrl.password = runtimePassword;
  const runtimePool = dbMod.createPgPool({ connectionString: parsedAdminUrl.toString() });
  try {
    const status = await runtimePool.query(
      `select current_user as role, session_user as session_role, rolbypassrls, rolsuper
       from pg_roles where rolname = current_user`,
    );
    const role = status.rows[0];
    if (
      role?.role !== 'agentic_runtime' ||
      role.session_role !== 'agentic_runtime' ||
      role.rolbypassrls !== false ||
      role.rolsuper !== false
    ) {
      throw new Error('Unexpected database runtime role.');
    }
  } catch {
    await runtimePool.end();
    await adminPool.end();
    console.error('[dev-launcher] Could not verify the restricted PostgreSQL runtime role.');
    process.exit(2);
  }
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

  if (!runnerOnly) {
    const client = await adminPool.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into eng.workspaces (id, owner_id, kind, name)
         values ($1, $2, 'personal', 'Local Development Workspace')
         on conflict (id) do nothing`,
        [workspaceId, ownerId],
      );
      await client.query(
        `insert into eng.projects (id, workspace_id, name, repo_ref)
         values ($1, $2, 'Local Development Project', 'local://dev-worktree')
         on conflict (id) do nothing`,
        [projectId, workspaceId],
      );
      await client.query(
        `insert into eng.tasks (id, project_id, requirement, state, control_mode)
         values ($1, $2, 'Inspect the authorized local development worktree', 'queued', 'manual')
         on conflict (id) do nothing`,
        [taskId, projectId],
      );
      const fixture = await client.query(
        `select 1 from eng.workspaces w
         join eng.principals a on a.id = w.owner_id
         join eng.projects p on p.workspace_id = w.id
         join eng.tasks t on t.project_id = p.id
         where w.id = $1 and p.id = $2 and t.id = $3
           and a.id = $4 and a.issuer = $5 and a.subject = 'owner:local-dev'
           and w.kind = 'personal' and p.repo_ref = 'local://dev-worktree'`,
        [workspaceId, projectId, taskId, ownerId, issuer],
      );
      if (fixture.rowCount !== 1)
        throw new Error('Local development records have unexpected ownership.');
      await client.query(
        `insert into eng.project_members (id, project_id, principal_id, permission)
         values ($1, $2, $3, 'owner') on conflict do nothing`,
        ['00000000-0000-4000-8000-000000000210', projectId, ownerId],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }

  const ownerActor = { principalId: ownerId, issuer };
  const expiresAt = Math.floor(Date.now() / 1000) + 12 * 3600;
  const apiAuth = { issuer, audience: 'agentic-local-development', hmacSecret: randomBytes(32) };
  const bearerToken = runnerOnly
    ? `local-dev-${randomUUID()}`
    : await apiMod.issueLocalDevelopmentToken(ownerId, apiAuth, expiresAt);
  const apiMain = runnerOnly
    ? null
    : await import(pathToFileURL(join(repoRoot, 'apps', 'api', 'dist', 'main.js')).href);
  const coreApi = apiMain
    ? await apiMain.startApiServer({
        host: '127.0.0.1',
        port: apiPort,
        databaseUrl: parsedAdminUrl.toString(),
        auth: apiAuth,
        enableVirtualOffice: false,
        officePort,
      })
    : null;
  const kp = runnerMod.generateDeviceKeyPair();
  const device = await runnerMod.registerDevice(engDb, ownerActor, kp.publicKeyPem);
  const deviceGrant = runnerMod.signDeviceGrant(
    {
      deviceId: device.id,
      principalId: ownerId,
      issuer,
      scope: 'runner:local',
      exp: expiresAt,
    },
    kp.privateKeyPem,
  );

  // 1. Real Local Runner HTTP Server (SEC-14 Host/Origin/Bearer/Ed25519 + Editor + PTY + Approvals)
  const runnerServer = await runnerMod.startLocalRunnerServer({
    db: engDb,
    port: runnerPort,
    allowedOrigins: [`http://127.0.0.1:${webPort}`, `http://localhost:${webPort}`],
    verifyBearer: async (authHeader) => {
      if (authHeader !== `Bearer ${bearerToken}` || Date.now() >= expiresAt * 1000) {
        throw new Error('Unauthorized');
      }
      return ownerActor;
    },
    ...(executionFixture ? { executionFixture: { projectId, ...executionFixture } } : {}),
    ...(executionRepositories
      ? { executionRepositories: { ownerId, ...executionRepositories } }
      : {}),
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
    verifySessionToken: (token) =>
      token === bearerToken && Date.now() < expiresAt * 1000 ? { userId: ownerId } : null,
  });

  // Write ephemeral local pairing credentials ONLY to owner-readable .agentic-dev/session.json (NEVER stdout logs)
  let pairingFile = null;
  if (!runnerOnly) {
    const devSessionDir = join(repoRoot, '.agentic-dev');
    mkdirSync(devSessionDir, { recursive: true, mode: 0o700 });
    pairingFile = join(devSessionDir, 'session.json');
    const pairingFragment = new URLSearchParams({
      token: bearerToken,
      grant: deviceGrant,
      officeUrl: officeServer.url,
      officeId,
      workspaceId,
      projectId,
      taskId,
    }).toString();
    writeFileSync(
      pairingFile,
      JSON.stringify(
        {
          webPairingUrl: `http://127.0.0.1:${webPort}/#${pairingFragment}`,
          runnerUrl: runnerServer.baseUrl,
          coreApiUrl: coreApi?.apiUrl ?? null,
          officeUrl: officeServer.url,
          officeId,
          workspaceId,
          projectId,
          taskId,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }

  console.log(
    JSON.stringify({
      event: 'dev_stack_ready',
      coreApiUrl: coreApi?.apiUrl ?? null,
      runnerUrl: runnerServer.baseUrl,
      officeUrl: officeServer.url,
      officeId,
      workspaceId,
      projectId,
      taskId,
      worktreeDir,
      browserClosureStopsRunner: false,
      webUrl: runnerOnly ? null : `http://127.0.0.1:${webPort}`,
      pairingFile,
    }),
  );

  let webChild = null;
  if (coreApi) {
    const webEnv = { ...process.env };
    delete webEnv.LOCAL_POSTGRES_PASSWORD;
    delete webEnv.LOCAL_PG_URL;
    delete webEnv.DATABASE_URL;
    delete webEnv.JWT_SECRET;
    console.log(
      `[dev-launcher] Starting Next.js Web UI on http://127.0.0.1:${webPort} (read local pairing URL from ${pairingFile}) ...`,
    );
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
      {
        cwd: join(repoRoot, 'apps', 'web'),
        env: {
          ...webEnv,
          AGENTIC_DEV_OFFICE_URL: officeServer.url,
          AGENTIC_DEV_RUNNER_URL: runnerServer.baseUrl,
          AGENTIC_CORE_API_URL: coreApi.apiUrl,
          AGENTIC_DEV_TASK_ID: taskId,
          AGENTIC_DEV_EXECUTION_PROJECT_ID: enableFixtureExecution ? projectId : '',
          AGENTIC_DEV_REPOSITORY_SELECTION: executionRepositories ? '1' : '',
        },
        stdio: 'inherit',
      },
    );
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (webChild && !webChild.killed) {
      webChild.kill();
    }
    const closeSteps = [
      ['runnerServer', () => runnerServer.close()],
      ['officeServer', () => officeServer.close()],
      ['coreApi', () => coreApi?.close()],
      ['runtimePool', () => runtimePool.end()],
      ['adminPool', () => adminPool.end()],
    ];
    for (const [label, fn] of closeSteps) {
      try {
        await fn();
      } catch (err) {
        console.error(`[dev-launcher] Error closing ${label}:`, err);
      }
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
} else {
  console.log(
    'Usage: node ./scripts/dev-launcher.mjs [--preflight-json | --start-stack | --runner-only]',
  );
}
