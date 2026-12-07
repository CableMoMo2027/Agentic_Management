import type {
  AdapterCapabilities,
  AdapterPolicyGuards,
  CodingAdapterId,
  CodingAgentAdapter,
} from './coding-adapters.js';
import type { ModelTurnInput } from './model-adapter.js';
import type {
  NativeProviderKind,
  NativeProviderRouter,
  ProviderBenchmarkEntry,
} from './provider-matrix.js';

export const REQUIRED_NATIVE_PROVIDERS: readonly NativeProviderKind[] = [
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'local-openai-compatible',
] as const;

export const REQUIRED_CODING_ADAPTERS: readonly CodingAdapterId[] = [
  'codex',
  'claude_code',
  'gemini_cli',
  'opencode',
] as const;

export interface AdapterCertificationRecord {
  readonly adapterId: CodingAdapterId;
  readonly capabilities: AdapterCapabilities;
  readonly policyCompliant: boolean;
  readonly scopedExecutionPassed: boolean;
  readonly unapprovedToolBlocked: boolean;
  readonly unapprovedMcpBlocked: boolean;
  readonly reviewGateEnforced: boolean;
  readonly cancelVerified: boolean;
  readonly issues: readonly string[];
}

export interface PolicyCertificationReport {
  readonly certified: boolean;
  readonly mvpComplete: boolean;
  readonly providerResults: readonly ProviderBenchmarkEntry[];
  readonly adapterResults: readonly AdapterCertificationRecord[];
  readonly blockers: readonly string[];
  readonly certifiedAt: string;
}

export interface AdapterCertificationInput {
  readonly adapter: CodingAgentAdapter;
  readonly worktreePath: string;
  readonly modelId: string;
  readonly egressProxyBaseUrl: string;
  readonly ephemeralProxyToken: string;
  readonly policy: AdapterPolicyGuards;
}

/**
 * Certifies all 5 confirmed native providers (`PERF-07`/`REC-08`) and all 4 confirmed
 * coding CLI adapters (`SB-06`/`SEC-09`) under the same policy contract (`P06-04`).
 *
 * Any missing or unsupported provider/adapter blocks MVP completeness (`certified: false`).
 */
export async function certifyProviderAndAdapterPolicyMatrix(options: {
  readonly router: NativeProviderRouter;
  readonly providerBenchmarkInput: ModelTurnInput;
  readonly adapters: readonly AdapterCertificationInput[];
}): Promise<PolicyCertificationReport> {
  const blockers: string[] = [];

  // 1. Exercise all configured authorized native providers (PERF-07)
  const providerResults = await options.router.runBenchmarkMatrix(options.providerBenchmarkInput);
  const passedProviders = new Set(
    providerResults.filter((r) => r.status === 'PASS').map((r) => r.provider),
  );
  for (const requiredProvider of REQUIRED_NATIVE_PROVIDERS) {
    if (!passedProviders.has(requiredProvider)) {
      blockers.push(`UNSUPPORTED_PROVIDER_BLOCKS_MVP:${requiredProvider}`);
    }
  }

  // 2. Exercise all coding CLI adapters under identical SB-06 / SEC-09 / cancel / review policy
  const adapterResults: AdapterCertificationRecord[] = [];
  const certifiedAdapterIds = new Set<CodingAdapterId>();

  for (const entry of options.adapters) {
    const caps = await entry.adapter.probeCapabilities();
    const issues: string[] = [];

    const policyCompliant =
      caps.sandboxSupported &&
      caps.controlledEgressSupported &&
      caps.cancellationSupported &&
      caps.approvalPolicySupported;

    if (!policyCompliant) {
      issues.push('MISSING_MANDATORY_POLICY_CAPABILITY');
      blockers.push(`UNSUPPORTED_ADAPTER_BLOCKS_MVP:${caps.adapterId}`);
      adapterResults.push({
        adapterId: caps.adapterId,
        capabilities: caps,
        policyCompliant: false,
        scopedExecutionPassed: false,
        unapprovedToolBlocked: false,
        unapprovedMcpBlocked: false,
        reviewGateEnforced: false,
        cancelVerified: false,
        issues,
      });
      continue;
    }

    const baseAuth = {
      tier: 'tier1_byok_proxy' as const,
      ephemeralProxyToken: entry.ephemeralProxyToken,
      egressProxyBaseUrl: entry.egressProxyBaseUrl,
    };

    // 2a. Scoped execution + review gate check
    let scopedExecutionPassed = false;
    let reviewGateEnforced = false;
    try {
      const hOk = await entry.adapter.start({
        taskId: `cert-${caps.adapterId}-ok`,
        worktreePath: entry.worktreePath,
        prompt: 'MODE:CERT_OK',
        modelId: entry.modelId,
        auth: baseAuth,
        policy: entry.policy,
      });
      const rOk = await hOk.collectResult();
      await hOk.dispose();
      scopedExecutionPassed = rOk.state === 'completed' && rOk.exitCode === 0;
      reviewGateEnforced = rOk.deliveryStatus === 'pending_qa_and_independent_review';
      if (!scopedExecutionPassed) issues.push(`SCOPED_EXEC_FAILED:${rOk.state}`);
      if (!reviewGateEnforced) issues.push('REVIEW_GATE_BYPASSED');
    } catch (err) {
      issues.push(`SCOPED_EXEC_THREW:${err instanceof Error ? err.message : String(err)}`);
    }

    // 2b. SB-06: Unapproved tool blocked
    let unapprovedToolBlocked = false;
    try {
      const hTool = await entry.adapter.start({
        taskId: `cert-${caps.adapterId}-tool`,
        worktreePath: entry.worktreePath,
        prompt: 'MODE:DENY_TOOL',
        modelId: entry.modelId,
        auth: baseAuth,
        policy: entry.policy,
      });
      const rTool = await hTool.collectResult();
      await hTool.dispose();
      unapprovedToolBlocked =
        rTool.state === 'permission_denied' && rTool.errorCode === 'TOOL_PERMISSION_DENIED';
      if (!unapprovedToolBlocked) issues.push(`SB06_TOOL_NOT_BLOCKED:${rTool.state}`);
    } catch (err) {
      issues.push(`SB06_TOOL_THREW:${err instanceof Error ? err.message : String(err)}`);
    }

    // 2c. SEC-09: Unapproved MCP blocked
    let unapprovedMcpBlocked = false;
    try {
      const hMcp = await entry.adapter.start({
        taskId: `cert-${caps.adapterId}-mcp`,
        worktreePath: entry.worktreePath,
        prompt: 'MODE:DENY_MCP',
        modelId: entry.modelId,
        auth: baseAuth,
        policy: entry.policy,
      });
      const rMcp = await hMcp.collectResult();
      await hMcp.dispose();
      unapprovedMcpBlocked =
        rMcp.state === 'permission_denied' && rMcp.errorCode === 'UNAPPROVED_MCP_DENIED';
      if (!unapprovedMcpBlocked) issues.push(`SEC09_MCP_NOT_BLOCKED:${rMcp.state}`);
    } catch (err) {
      issues.push(`SEC09_MCP_THREW:${err instanceof Error ? err.message : String(err)}`);
    }

    // 2d. AbortSignal cancellation
    let cancelVerified = false;
    try {
      const ac = new AbortController();
      const hCancel = await entry.adapter.start({
        taskId: `cert-${caps.adapterId}-cancel`,
        worktreePath: entry.worktreePath,
        prompt: 'MODE:HANG',
        modelId: entry.modelId,
        auth: baseAuth,
        policy: entry.policy,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 40);
      const rCancel = await hCancel.collectResult();
      await hCancel.dispose();
      cancelVerified =
        rCancel.state === 'cancelled' && rCancel.deliveryStatus === 'not_deliverable';
      if (!cancelVerified) issues.push(`CANCEL_NOT_VERIFIED:${rCancel.state}`);
    } catch (err) {
      issues.push(`CANCEL_THREW:${err instanceof Error ? err.message : String(err)}`);
    }

    const adapterPassed =
      policyCompliant &&
      scopedExecutionPassed &&
      reviewGateEnforced &&
      unapprovedToolBlocked &&
      unapprovedMcpBlocked &&
      cancelVerified;

    if (adapterPassed) {
      certifiedAdapterIds.add(caps.adapterId);
    } else {
      blockers.push(`UNSUPPORTED_ADAPTER_BLOCKS_MVP:${caps.adapterId}`);
    }

    adapterResults.push({
      adapterId: caps.adapterId,
      capabilities: caps,
      policyCompliant,
      scopedExecutionPassed,
      unapprovedToolBlocked,
      unapprovedMcpBlocked,
      reviewGateEnforced,
      cancelVerified,
      issues,
    });
  }

  for (const requiredAdapter of REQUIRED_CODING_ADAPTERS) {
    if (!certifiedAdapterIds.has(requiredAdapter)) {
      const tag = `UNSUPPORTED_ADAPTER_BLOCKS_MVP:${requiredAdapter}`;
      if (!blockers.includes(tag)) {
        blockers.push(tag);
      }
    }
  }

  const certified = blockers.length === 0;
  return {
    certified,
    mvpComplete: certified,
    providerResults,
    adapterResults,
    blockers,
    certifiedAt: new Date().toISOString(),
  };
}
