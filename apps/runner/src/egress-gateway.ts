import { lookup } from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import { isIP } from 'node:net';
import { RunnerProblemError } from './errors.js';

/**
 * Checks whether an IPv4 or IPv6 address (including IPv4-mapped IPv6 `::ffff:a.b.c.d` and hex form)
 * is private, loopback, link-local/cloud-metadata, CGNAT, or unspecified (SEC-15 / TH-18).
 */
export function isForbiddenIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 in dotted form (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (isIP(tail) === 4) {
      return isForbiddenIpv4(tail);
    }
    // Handle IPv4-mapped IPv6 in hex form (e.g. ::ffff:7f00:1 or ::ffff:a9fe:a9fe)
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0] ?? '', 16);
      const lo = Number.parseInt(hexParts[1] ?? '', 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isForbiddenIpv4(ipv4);
      }
    }
    return true;
  }

  const version = isIP(ip);
  if (version === 4) {
    return isForbiddenIpv4(ip);
  }
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    // Link-local fe80::/10, Unique local fc00::/7, Multicast ff00::/8
    if (/^(fe[89ab]|fc|fd|ff)/i.test(ip)) return true;
    return false;
  }

  return true;
}

function isForbiddenIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC 1918 10.0.0.0/8
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local / Cloud Metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC 1918 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // Multicast / Reserved
  return false;
}

export async function validateEgressTarget(
  targetUrl: string,
  allowedHosts: ReadonlySet<string>,
  opts?: { readonly allowLoopbackHost?: string },
): Promise<{ readonly url: URL; readonly pinnedIp: string }> {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:egress-denied',
      title: 'Malformed egress target URL',
      status: 400,
      category: 'security',
      code: 'EGRESS_URL_INVALID',
      retriable: false,
    });
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:egress-denied',
      title: 'Unsupported egress protocol',
      status: 403,
      category: 'security',
      code: 'EGRESS_DENIED',
      retriable: false,
    });
  }

  const hostLower = url.hostname.toLowerCase();
  if (!allowedHosts.has(hostLower)) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:egress-denied',
      title: `Host '${hostLower}' is not on the controlled egress allowlist`,
      status: 403,
      category: 'security',
      code: 'EGRESS_HOST_DENIED',
      retriable: false,
    });
  }

  if (opts?.allowLoopbackHost && hostLower === opts.allowLoopbackHost.toLowerCase()) {
    return { url, pinnedIp: '127.0.0.1' };
  }

  if (isIP(hostLower) !== 0) {
    if (isForbiddenIp(hostLower)) {
      throw new RunnerProblemError({
        type: 'urn:agentic:problem:ssrf-blocked',
        title: 'Private, loopback, or metadata IP destination blocked',
        status: 403,
        category: 'security',
        code: 'EGRESS_SSRF_BLOCKED',
        retriable: false,
      });
    }
    return { url, pinnedIp: hostLower };
  }

  const resolved = await lookup(hostLower, { all: true });
  if (resolved.length === 0 || resolved.some((entry) => isForbiddenIp(entry.address))) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:ssrf-blocked',
      title: 'DNS resolved to forbidden private/loopback/metadata IP',
      status: 403,
      category: 'security',
      code: 'EGRESS_SSRF_BLOCKED',
      retriable: false,
    });
  }

  const first = resolved[0];
  if (!first) {
    throw new RunnerProblemError({
      type: 'urn:agentic:problem:ssrf-blocked',
      title: 'DNS resolution returned empty result',
      status: 403,
      category: 'security',
      code: 'EGRESS_SSRF_BLOCKED',
      retriable: false,
    });
  }

  return { url, pinnedIp: first.address };
}

export interface EgressGatewayOptions {
  readonly dummyToken: string;
  readonly realApiKey: string;
  readonly allowedHosts: readonly string[];
  readonly maxRequestsBudget: number;
  readonly onBudgetExhausted?: () => void;
  /** Test-only opt-in to route an allowlisted local mock upstream without disabling SSRF rules for other hosts */
  readonly allowLoopbackTestHost?: string;
}

export interface RunningEgressGateway {
  readonly server: Server;
  readonly port: number;
  readonly proxyUrl: string;
  readonly getUsageCount: () => number;
  readonly close: () => Promise<void>;
}

/**
 * Tier 1 BYOK Secret-Injecting Controlled Egress Gateway (SB-05, SB-10, SEC-15):
 * - Sandbox holds ONLY `dummyToken` (zero real API keys inside container).
 * - Proxy verifies `dummyToken`, validates target host + IP against SSRF rules,
 *   blocks unapproved redirects, injects `Authorization: Bearer <realApiKey>` outside container,
 *   and enforces real-time budget cutoff returning `429 BUDGET_EXHAUSTED` + invoking `onBudgetExhausted`.
 */
export async function startControlledEgressGateway(
  options: EgressGatewayOptions,
): Promise<RunningEgressGateway> {
  const allowedHostSet = new Set(options.allowedHosts.map((h) => h.toLowerCase()));
  let usedRequests = 0;

  const server = createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${options.dummyToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'INVALID_DUMMY_TOKEN' }));
        return;
      }

      const rawTarget = req.headers['x-egress-target'];
      const targetUrl = Array.isArray(rawTarget) ? rawTarget[0] : rawTarget;
      if (!targetUrl) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'MISSING_EGRESS_TARGET' }));
        return;
      }

      const { url } = await validateEgressTarget(
        targetUrl,
        allowedHostSet,
        options.allowLoopbackTestHost
          ? { allowLoopbackHost: options.allowLoopbackTestHost }
          : undefined,
      );

      if (usedRequests >= options.maxRequestsBudget) {
        options.onBudgetExhausted?.();
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'BUDGET_EXHAUSTED' }));
        return;
      }
      usedRequests += 1;

      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBuf = Buffer.concat(bodyChunks);

      // Forward with real API key injected strictly outside the sandbox; block redirects (`manual`)
      const fetchInit: RequestInit = {
        method: req.method ?? 'POST',
        headers: {
          'content-type': req.headers['content-type'] ?? 'application/json',
          authorization: `Bearer ${options.realApiKey}`,
        },
        redirect: 'manual',
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        fetchInit.body = bodyBuf;
      }
      const upstreamRes = await fetch(url.toString(), fetchInit);

      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'EGRESS_REDIRECT_BLOCKED' }));
        return;
      }

      const responseText = await upstreamRes.text();
      res.writeHead(upstreamRes.status, {
        'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
      });
      res.end(responseText);
    } catch (err) {
      if (err instanceof RunnerProblemError) {
        res.writeHead(err.problem.status, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify(err.problem));
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'EGRESS_UPSTREAM_ERROR' }));
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind controlled egress gateway');
  }

  return {
    server,
    port: addr.port,
    proxyUrl: `http://127.0.0.1:${addr.port}`,
    getUsageCount: () => usedRequests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
