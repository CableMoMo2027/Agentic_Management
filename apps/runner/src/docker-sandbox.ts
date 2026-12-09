import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { RunnerProblemError } from './errors.js';
import { sanitizeToolOutput } from './policy-broker.js';

export type SandboxProfile = 'inspect' | 'develop' | 'controlled-network' | 'enhanced';

const PINNED_IMAGE_DIGEST_REGEX = /@sha256:[0-9a-f]{64}$/i;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export interface DockerSandboxOptions {
  readonly profile: SandboxProfile;
  readonly image: string;
  readonly workspacePath: string;
  readonly command: readonly string[];
  readonly timeoutMs?: number;
  readonly memoryMb?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly requireLocalImage?: boolean;
  readonly controlledNetworkEnv?: {
    readonly proxyUrl: string;
    readonly dummyToken: string;
  };
}

export interface DockerSandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly containerName: string;
  readonly dockerHost?: string;
}

export function sandboxDockerEnvironment() {
  return {
    PATH: process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    HOME: process.env.HOME ?? '',
    USERPROFILE: process.env.USERPROFILE ?? '',
  };
}

function getLocalDockerHost(): string {
  const inspection = spawnSync('docker', ['context', 'inspect'], {
    encoding: 'utf8',
    timeout: 4000,
    env: sandboxDockerEnvironment(),
  });
  if (inspection.status === 0) {
    try {
      const records = JSON.parse(inspection.stdout) as Array<{
        Endpoints?: { docker?: { Host?: string } };
      }>;
      const host = records[0]?.Endpoints?.docker?.Host;
      if (
        typeof host === 'string' &&
        (host.startsWith('unix:///') || host.startsWith('npipe:////./pipe/'))
      )
        return host;
    } catch {
      // Reject an unreadable context just as a remote Docker endpoint.
    }
  }
  throw new RunnerProblemError({
    type: 'urn:agentic:problem:sandbox-local-endpoint-required',
    title: 'The repository sandbox requires a local Docker socket or named pipe',
    status: 503,
    category: 'security',
    code: 'SANDBOX_LOCAL_ENDPOINT_REQUIRED',
    retriable: false,
  });
}

/**
 * Verifies Docker Engine availability and optional enhanced OCI runtime (e.g. `runsc` / gVisor).
 * Always fails closed if the requested runtime is unavailable (SB-02).
 */
export function assertDockerRuntimeReady(profile: SandboxProfile, dockerHost?: string): void {
  const info = spawnSync(
    'docker',
    [...(dockerHost ? ['--host', dockerHost] : []), 'info', '--format', '{{json .Runtimes}}'],
    {
      encoding: 'utf8',
      timeout: 4000,
      ...(dockerHost ? { env: sandboxDockerEnvironment() } : {}),
    },
  );
  if (info.status !== 0) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:sandbox-unavailable',
      title: 'Docker sandbox runtime is unavailable (fail closed; no host fallback)',
      status: 503,
      category: 'security',
      code: 'SANDBOX_RUNTIME_UNAVAILABLE',
      retriable: false,
    });
  }

  if (profile === 'enhanced') {
    let runtimes: Record<string, unknown> = {};
    try {
      runtimes = JSON.parse((info.stdout ?? '').trim() || '{}') as Record<string, unknown>;
    } catch {
      runtimes = {};
    }
    if (!Object.hasOwn(runtimes, 'runsc')) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:unsupported-runtime',
        title: 'Enhanced isolation runtime (gVisor/runsc) is not available on this host',
        status: 503,
        category: 'security',
        code: 'UNSUPPORTED_RUNTIME',
        retriable: false,
      });
    }
  }
}

/**
 * Executes a command inside an ephemeral, hardened Docker container (SB-01..05, SB-07, SB-08, SB-10):
 * - Non-root user (`65532:65532`), read-only rootfs, tmpfs `/tmp` (`noexec,nosuid`), `--cap-drop=ALL`,
 *   `no-new-privileges`, bounded memory/CPU/PIDs, `--rm` auto-cleanup.
 * - Zero host env inheritance, zero Docker socket, zero `$HOME` mount.
 * - Verified full-tree kill via `docker kill` + `docker rm -f` on timeout or `AbortSignal`.
 */
export async function runInDockerSandbox(
  options: DockerSandboxOptions,
): Promise<DockerSandboxResult> {
  if (!PINNED_IMAGE_DIGEST_REGEX.test(options.image)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:unpinned-sandbox-image',
      title: 'Sandbox container image must be pinned by immutable @sha256 digest',
      status: 400,
      category: 'security',
      code: 'UNPINNED_SANDBOX_IMAGE',
      retriable: false,
    });
  }

  const dockerHost = options.requireLocalImage ? getLocalDockerHost() : undefined;
  const dockerEndpoint = dockerHost ? ['--host', dockerHost] : [];
  assertDockerRuntimeReady(options.profile, dockerHost);

  const containerName = `agentic-sb-${randomUUID().slice(0, 12)}`;
  const memoryMb = options.memoryMb ?? 256;
  const cpus = options.cpus ?? 1;
  const pidsLimit = options.pidsLimit ?? 64;
  const timeoutMs = options.timeoutMs ?? 30000;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const mountMode = options.profile === 'inspect' ? 'ro' : 'rw';

  const args: string[] = [
    'run',
    ...(options.requireLocalImage ? ['--pull=never'] : []),
    '--rm',
    '--name',
    containerName,
    '--user',
    '65532:65532',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--memory=${memoryMb}m`,
    `--memory-swap=${memoryMb}m`,
    `--cpus=${cpus}`,
    `--pids-limit=${pidsLimit}`,
    '-v',
    `${options.workspacePath}:/workspace:${mountMode}`,
    '-w',
    '/workspace',
  ];

  if (options.profile === 'enhanced') {
    args.push('--runtime=runsc', '--network=none');
  } else if (options.profile === 'controlled-network') {
    if (!options.controlledNetworkEnv) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:sandbox-misconfigured',
        title: 'controlled-network profile requires Runner Controlled Egress Gateway config',
        status: 400,
        category: 'security',
        code: 'EGRESS_GATEWAY_REQUIRED',
        retriable: false,
      });
    }
    args.push(
      '--add-host=host.docker.internal:host-gateway',
      '-e',
      `AGENTIC_EGRESS_PROXY_URL=${options.controlledNetworkEnv.proxyUrl}`,
      '-e',
      `AGENTIC_DUMMY_TOKEN=${options.controlledNetworkEnv.dummyToken}`,
    );
  } else {
    args.push('--network=none');
  }

  args.push(options.image, ...options.command);

  return new Promise<DockerSandboxResult>((resolveResult) => {
    const child = spawn('docker', [...dockerEndpoint, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Strip sensitive host environment variables from the docker CLI child process
      env: sandboxDockerEnvironment(),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let killed = false;

    const appendBounded = (chunks: Buffer[], currentBytes: number, chunk: unknown): number => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = maxOutputBytes - currentBytes;
      if (remaining <= 0) {
        outputTruncated = true;
        return currentBytes;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        outputTruncated = true;
        return maxOutputBytes;
      }
      chunks.push(buf);
      return currentBytes + buf.length;
    };

    const terminateContainer = () => {
      if (killed) return;
      killed = true;
      spawnSync('docker', [...dockerEndpoint, 'kill', containerName], {
        encoding: 'utf8',
        timeout: 3000,
        env: sandboxDockerEnvironment(),
      });
      spawnSync('docker', [...dockerEndpoint, 'rm', '-f', containerName], {
        encoding: 'utf8',
        timeout: 3000,
        env: sandboxDockerEnvironment(),
      });
      child.kill('SIGKILL');
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateContainer();
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      terminateContainer();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
    });

    child.on('error', (error) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, error.message);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (killed) {
        // Guard against race where AbortSignal/timeout fired while Docker daemon was still creating the container.
        spawnSync('docker', [...dockerEndpoint, 'rm', '-f', containerName], {
          encoding: 'utf8',
          timeout: 3000,
          env: sandboxDockerEnvironment(),
        });
      }
      const rawOut = Buffer.concat(stdoutChunks).toString('utf8');
      const rawErr = Buffer.concat(stderrChunks).toString('utf8');
      resolveResult({
        exitCode: code ?? 1,
        stdout: sanitizeToolOutput(rawOut).text,
        stderr: sanitizeToolOutput(rawErr).text,
        outputTruncated,
        timedOut,
        cancelled,
        containerName,
        ...(dockerHost ? { dockerHost } : {}),
      });
    });
  });
}
