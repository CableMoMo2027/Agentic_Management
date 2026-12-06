import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createScopedWorktree,
  generateDeviceKeyPair,
  registerDevice,
  removeScopedWorktree,
  runHardenedGit,
  signDeviceGrant,
  startLocalRunnerServer,
} from '../../apps/runner/dist/index.js';
import { createLocalEditorClient, useWorkspaceEditorStore } from '../../apps/web/dist/index.js';
import {
  applyLocalMigrations,
  createEngDb,
  createPgPool,
} from '../../packages/database/dist/index.js';
import { startEphemeralContainer } from './testcontainers.harness.js';

const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';
const ISSUER = 'https://local.agentic.test/auth/v1';

describe('P04-01: Authorized local editor, scoped file tree, unified diff, revision conflicts & workspace cache flush', () => {
  let container: StartedTestContainer;
  let adminPool: ReturnType<typeof createPgPool>;
  let runtimePool: ReturnType<typeof createPgPool>;
  let engDb: ReturnType<typeof createEngDb>;
  let tempRoot: string;
  let repoDir: string;
  let worktreePath: string;
  let runnerServer: Awaited<ReturnType<typeof startLocalRunnerServer>>;

  const ownerId = randomUUID();
  const authorizedTaskId = randomUUID();
  const unauthorizedTaskId = randomUUID();
  const ownerActor = { principalId: ownerId, issuer: ISSUER };
  const bearerToken = `tok-p04-01-${randomUUID()}`;
  let deviceGrant = '';

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agentic-p04-01-'));
    repoDir = join(tempRoot, 'sample-app');
    mkdirSync(repoDir, { recursive: true });
    runHardenedGit(repoDir, ['init', '-b', 'main']);
    runHardenedGit(repoDir, ['config', 'user.email', 'p04@example.test']);
    runHardenedGit(repoDir, ['config', 'user.name', 'P04']);
    writeFileSync(join(repoDir, 'app.ts'), 'export const greeting = "hello";\n', 'utf8');
    writeFileSync(join(repoDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    runHardenedGit(repoDir, ['add', '.']);
    runHardenedGit(repoDir, ['commit', '-m', 'init']);

    const wt = createScopedWorktree(repoDir, join(tempRoot, 'wt-authorized'));
    worktreePath = wt.worktreePath;

    container = await startEphemeralContainer({
      image: POSTGRES_IMAGE,
      exposedPorts: [5432],
      env: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'p04_01_ephemeral_admin_pw',
        POSTGRES_DB: 'agentic_p04_01',
      },
    });

    const host = container.getHost();
    const port = container.getMappedPort(5432);

    adminPool = createPgPool({
      connectionString: `postgresql://postgres:p04_01_ephemeral_admin_pw@${host}:${port}/agentic_p04_01`,
    });
    await applyLocalMigrations(adminPool);
    await adminPool.query(
      "alter role agentic_runtime login password 'p04_01_runtime_pw' nobypassrls",
    );

    runtimePool = createPgPool({
      connectionString: `postgresql://agentic_runtime:p04_01_runtime_pw@${host}:${port}/agentic_p04_01`,
    });
    engDb = createEngDb(runtimePool);

    await adminPool.query(
      `insert into eng.principals (id, issuer, subject, actor_kind) values ($1, $2, 'owner:p04-01', 'human')`,
      [ownerId, ISSUER],
    );

    const kp = generateDeviceKeyPair();
    const device = await registerDevice(engDb, ownerActor, kp.publicKeyPem);
    deviceGrant = signDeviceGrant(
      {
        deviceId: device.id,
        principalId: ownerId,
        issuer: ISSUER,
        scope: 'runner:local',
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      kp.privateKeyPem,
    );

    runnerServer = await startLocalRunnerServer({
      db: engDb,
      allowedOrigins: ['http://127.0.0.1:3000'],
      verifyBearer: async (authHeader) => {
        if (authHeader !== `Bearer ${bearerToken}`) {
          throw new Error('Unauthorized');
        }
        return ownerActor;
      },
      resolveTaskWorktree: async (taskId, actor) => {
        if (taskId === authorizedTaskId && actor.principalId === ownerId) {
          return worktreePath;
        }
        return null;
      },
    });
  }, 120_000);

  afterAll(async () => {
    await runnerServer?.close();
    if (repoDir && worktreePath) {
      removeScopedWorktree(repoDir, worktreePath);
    }
    await runtimePool?.end();
    await adminPool?.end();
    await container?.stop();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('lists relative-only tree, edits authorized file with visible diff, denies traversal/cross-scope/binary, and preserves edits on conflict', async () => {
    const client = createLocalEditorClient({
      runnerBaseUrl: runnerServer.baseUrl,
      getAccessToken: () => bearerToken,
      getDeviceGrant: () => deviceGrant,
    });

    // 0. CORS preflight: allowlisted Origin returns 204 with exact ACAO + Vary; disallowed Origin rejected 403
    const okPreflight = await fetch(
      `${runnerServer.baseUrl}/v1/runner/tasks/${authorizedTaskId}/tree`,
      {
        method: 'OPTIONS',
        headers: {
          origin: 'http://127.0.0.1:3000',
          'access-control-request-method': 'GET',
        },
      },
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:3000');
    expect(okPreflight.headers.get('vary')).toBe('Origin');

    const badPreflight = await fetch(
      `${runnerServer.baseUrl}/v1/runner/tasks/${authorizedTaskId}/tree`,
      {
        method: 'OPTIONS',
        headers: {
          origin: 'https://evil.example',
          'access-control-request-method': 'GET',
        },
      },
    );
    expect(badPreflight.status).toBe(403);

    // 1. Tree returns relative-only paths; zero host OS paths leaked
    const tree = await client.listTree(authorizedTaskId);
    const paths = tree.map((e) => e.relativePath);
    expect(paths).toContain('app.ts');
    expect(JSON.stringify(tree)).not.toContain(tempRoot);
    expect(paths.some((p) => p.includes('.git'))).toBe(false);

    // 2. Read + save authorized edit produces visible unified diff
    const doc = await client.readFile(authorizedTaskId, 'app.ts');
    expect(doc.language).toBe('typescript');
    expect(doc.content).toContain('hello');

    const saved = await client.saveFile(authorizedTaskId, {
      relativePath: 'app.ts',
      content: 'export const greeting = "hello engineering workspace";\n',
      expectedDigest: doc.digest,
    });
    expect(saved.changedFiles).toContain('app.ts');
    expect(saved.digest).not.toBe(doc.digest);

    const diff = await client.getDiff(authorizedTaskId);
    expect(diff.changedFiles).toContain('app.ts');
    expect(diff.unifiedDiff).toContain('+export const greeting = "hello engineering workspace";');
    expect(diff.unifiedDiff).not.toContain(tempRoot);

    // 3. Concurrent edit conflict (stale expectedDigest) returns 409 and preserves disk content
    await expect(
      client.saveFile(authorizedTaskId, {
        relativePath: 'app.ts',
        content: 'export const greeting = "stale overwrite attempt";\n',
        expectedDigest: doc.digest, // stale!
      }),
    ).rejects.toMatchObject({ problem: { code: 'FILE_REVISION_CONFLICT', status: 409 } });
    expect(readFileSync(join(worktreePath, 'app.ts'), 'utf8')).toBe(
      'export const greeting = "hello engineering workspace";\n',
    );

    // 4. Traversal, .git/config, binary blob, and cross-scope taskId are all denied
    await expect(client.readFile(authorizedTaskId, '../outside.txt')).rejects.toMatchObject({
      problem: { code: 'PATH_TRAVERSAL_DENIED', status: 403 },
    });
    await expect(client.readFile(authorizedTaskId, '.git/config')).rejects.toMatchObject({
      problem: { code: 'GIT_METADATA_DENIED', status: 403 },
    });
    await expect(client.readFile(authorizedTaskId, 'binary.bin')).rejects.toMatchObject({
      problem: { code: 'BINARY_FILE_REJECTED', status: 415 },
    });
    await expect(client.listTree(unauthorizedTaskId)).rejects.toMatchObject({
      problem: { code: 'WORKTREE_ACCESS_DENIED', status: 403 },
    });

    // 5. Zustand store flushes private buffers and diffs when switching workspaces
    const store = useWorkspaceEditorStore.getState();
    store.setWorkspaceContext('ws-alpha', [
      { id: authorizedTaskId, title: 'Task A', state: 'implementing', revision: 1 },
    ]);
    store.setTree(tree);
    store.openDocument(doc);
    store.updateDraft('unsaved private draft');
    store.setDiff(diff);
    expect(useWorkspaceEditorStore.getState().isDirty).toBe(true);

    useWorkspaceEditorStore
      .getState()
      .setWorkspaceContext('ws-beta', [
        { id: unauthorizedTaskId, title: 'Task B', state: 'queued', revision: 0 },
      ]);
    const afterSwitch = useWorkspaceEditorStore.getState();
    expect(afterSwitch.activeWorkspaceId).toBe('ws-beta');
    expect(afterSwitch.openFile).toBeNull();
    expect(afterSwitch.draftContent).toBe('');
    expect(afterSwitch.diff).toBeNull();
    expect(afterSwitch.tree).toHaveLength(0);
  });
});
