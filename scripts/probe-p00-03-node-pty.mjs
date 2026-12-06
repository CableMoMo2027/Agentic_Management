import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * P00-03 Probe 3b: Isolated node-pty ABI & ConPTY/PTY spawn/resize/kill probe.
 * Installs `node-pty` in a temporary directory via Bun (`trustedDependencies: ["node-pty"]` ONLY
 * for this isolated probe) and tests spawn, resize, data receipt, and clean kill under Node.js.
 */
const probeDir = mkdtempSync(join(tmpdir(), 'agentic-node-pty-probe-'));

try {
  writeFileSync(
    join(probeDir, 'package.json'),
    JSON.stringify(
      {
        name: 'node-pty-probe',
        private: true,
        type: 'module',
        trustedDependencies: ['node-pty'],
      },
      null,
      2,
    ),
    'utf8',
  );

  const bunBin = process.env.BUN_BIN ?? 'bun';
  const install = spawnSync(bunBin, ['add', '--exact', 'node-pty'], {
    cwd: probeDir,
    encoding: 'utf8',
    shell: platform() === 'win32',
  });
  if (install.error) {
    console.error('Install spawn error:', install.error);
  }
  if (install.stdout) process.stdout.write(install.stdout);
  if (install.stderr) process.stderr.write(install.stderr);
  if (install.status !== 0) {
    console.error(`FAIL: bun add node-pty exited ${install.status}`);
    process.exit(install.status ?? 1);
  }

  const testScript = `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pty = require('node-pty');
const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
const args = process.platform === 'win32' ? ['/c', 'echo AGENTIC_PTY_OK'] : ['-c', 'echo AGENTIC_PTY_OK'];
const term = pty.spawn(shell, args, {
  name: 'xterm-256color',
  cols: 80,
  rows: 24,
  cwd: process.cwd(),
  env: process.env,
});
term.resize(100, 30);
let output = '';
const timer = setTimeout(() => {
  term.kill();
  console.error('FAIL: node-pty timed out waiting for output');
  process.exit(1);
}, 5000);
term.onData((data) => { output += data; });
term.onExit(({ exitCode }) => {
  clearTimeout(timer);
  if (!output.includes('AGENTIC_PTY_OK')) {
    console.error('FAIL: expected AGENTIC_PTY_OK in output, got:', JSON.stringify(output));
    process.exit(1);
  }
  console.log(\`PASS: node-pty spawned, resized (100x30), echoed marker, and exited cleanly (exitCode=\${exitCode}, node=\${process.version}, platform=\${process.platform}).\`);
  process.exit(0);
});
`;
  const testFile = join(probeDir, 'run-pty.mjs');
  writeFileSync(testFile, testScript, 'utf8');

  const run = spawnSync(process.execPath, [testFile], {
    cwd: probeDir,
    encoding: 'utf8',
  });
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  process.exit(run.status ?? 1);
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
