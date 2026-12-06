import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fromFile, Parser } from '@asyncapi/parser';

/**
 * P00-04 Official Contract Validation & Codegen Drift Detection:
 * 1. Validates OpenAPI 3.1 via official @redocly/cli lint.
 * 2. Validates AsyncAPI 3.0 via official @asyncapi/parser.
 * 3. Verifies zero drift between contracts/openapi.yaml and packages/contracts/src/generated/openapi.types.ts
 *    using openapi-typescript (skipped when --openapi or --asyncapi negative-test overrides are passed).
 */
const root = resolve(import.meta.dirname, '..');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? resolve(process.argv[idx + 1]) : null;
}

const openapiOverride = getArg('--openapi');
const asyncapiOverride = getArg('--asyncapi');
const isOverrideMode = Boolean(openapiOverride || asyncapiOverride);

const openapiPath = openapiOverride ?? resolve(root, 'contracts/openapi.yaml');
const asyncapiPath = asyncapiOverride ?? resolve(root, 'contracts/asyncapi.yaml');
const redoclyConfig = resolve(root, 'redocly.yaml');

// 1. Official OpenAPI 3.1 validation (@redocly/cli)
if (!asyncapiOverride || openapiOverride) {
  const redocly = spawnSync(
    process.execPath,
    [
      resolve(root, 'node_modules/@redocly/cli/bin/cli.js'),
      'lint',
      openapiPath,
      '--config',
      redoclyConfig,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, REDOCLY_TELEMETRY: 'off' },
    },
  );
  if (redocly.status !== 0) {
    console.error('FAIL: Official Redocly OpenAPI 3.1 validation failed:');
    if (redocly.stdout) console.error(redocly.stdout);
    if (redocly.stderr) console.error(redocly.stderr);
    process.exit(1);
  }
  console.log('PASS: Official @redocly/cli validated OpenAPI 3.1 contract.');
}

// 2. Official AsyncAPI 3.0 validation (@asyncapi/parser)
if (!openapiOverride || asyncapiOverride) {
  const parser = new Parser();
  const parsed = await fromFile(parser, asyncapiPath).parse();
  const errors = parsed.diagnostics.filter((d) => d.severity === 0);
  if (errors.length > 0 || !parsed.document) {
    console.error('FAIL: Official @asyncapi/parser validation failed:');
    for (const err of errors) {
      console.error(`  [${err.code}] ${err.message} (${err.path.join('.')})`);
    }
    process.exit(1);
  }
  console.log('PASS: Official @asyncapi/parser validated AsyncAPI 3.0 contract (0 errors).');
}

// 3. TypeScript codegen drift check (openapi-typescript)
if (!isOverrideMode) {
  const driftDir = mkdtempSync(join(tmpdir(), 'agentic-openapi-drift-'));
  try {
    const freshPath = join(driftDir, 'openapi.types.ts');
    const gen = spawnSync(
      process.execPath,
      [resolve(root, 'node_modules/openapi-typescript/bin/cli.js'), openapiPath, '-o', freshPath],
      { cwd: root, encoding: 'utf8' },
    );
    if (gen.status !== 0) {
      console.error('FAIL: openapi-typescript codegen failed:', gen.stderr || gen.stdout);
      process.exit(1);
    }

    const committedPath = resolve(root, 'packages/contracts/src/generated/openapi.types.ts');
    const committed = readFileSync(committedPath, 'utf8').replace(/\r\n/g, '\n');
    const fresh = readFileSync(freshPath, 'utf8').replace(/\r\n/g, '\n');
    if (committed !== fresh) {
      console.error(
        'FAIL: Contract codegen drift detected! Run `npm run generate:contracts` and commit packages/contracts/src/generated/openapi.types.ts.',
      );
      process.exit(1);
    }
    console.log(
      'PASS: Zero drift between contracts/openapi.yaml and packages/contracts/src/generated/openapi.types.ts.',
    );
  } finally {
    rmSync(driftDir, { recursive: true, force: true });
  }
}
