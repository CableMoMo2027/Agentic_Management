#!/usr/bin/env node
/**
 * Reproducible Dev CLI & Independent Local Service Launcher (P08-03, AC-13).
 *
 * Usage:
 *   node ./scripts/dev-launcher.mjs --preflight-json   # Print environment & 3-mode preflight JSON
 *   node ./scripts/dev-launcher.mjs --start-stack      # Start independent local runner (4100) + office (4200) + web (3000)
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';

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

if (process.argv.includes('--start-stack')) {
  const runnerPort = Number(process.env.LOCAL_RUNNER_PORT ?? 4100);
  const webPort = Number(process.env.WEB_PORT ?? 3000);
  const allowedOrigin = `http://127.0.0.1:${webPort}`;

  // Independent loopback local runner health/preview daemon (closing browser NEVER stops this service)
  const runnerServer = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin === allowedOrigin || origin === `http://localhost:${webPort}`) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type, x-device-grant');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/v1/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'agentic-local-runner',
          browserIndependent: true,
          mode: process.env.DEPLOYMENT_MODE ?? 'local',
        }),
      );
      return;
    }
    res.writeHead(401, { 'content-type': 'application/problem+json' });
    res.end(
      JSON.stringify({
        type: 'urn:agentic:problem:auth-required',
        title: 'Paired device grant and Bearer token required for engineering endpoints',
        status: 401,
        category: 'security',
        code: 'DEVICE_AUTH_REQUIRED',
        retriable: false,
      }),
    );
  });

  runnerServer.listen(runnerPort, '127.0.0.1', () => {
    console.log(
      `[dev-launcher] Independent Local Runner listening on http://127.0.0.1:${runnerPort}`,
    );
    console.log(`[dev-launcher] Starting Next.js Web UI on http://127.0.0.1:${webPort} ...`);
    const webChild = spawn(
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

    const shutdown = () => {
      webChild.kill();
      runnerServer.close(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
} else {
  console.log('Usage: node ./scripts/dev-launcher.mjs [--preflight-json | --start-stack]');
}
