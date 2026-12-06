# Coding agent adapters

**Status:** documentation baseline (updated V2.3); binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 013, 016, 017, 041, 047, 048, 055, 067. See [Decision Log](../../docs/decisions/decision-log.md).

## Required MVP integrations
| Adapter | Candidate integration (validate before adoption) | Sandbox network mode |
|---|---|---|
| Codex | supported programmatic SDK/CLI interface | `controlled-network` (internet required via Runner Egress Gateway) |
| Claude Code | supported agent SDK/CLI interface | `controlled-network` (internet required via Runner Egress Gateway) |
| Gemini CLI | headless structured output | `controlled-network` (internet required via Runner Egress Gateway) |
| OpenCode | SDK or noninteractive CLI | `controlled-network` (internet required via Runner Egress Gateway; or local-only broker for local models) |

OpenRouter is a model provider, not a coding agent. API key, CLI/subscription authentication only through provider-authorized mechanisms; no assumption subscription covers API. Exact SDK/CLI versions, licensing/terms and OS support open.

## Proposed contract & controlled internet execution
`probeCapabilities`, `start`, `events`, `cancel`, `resumeIfSupported`, `collectResult`, `dispose`. Inputs: task ID, authorized workspace/worktree, tool grants, model/credential references (ephemeral proxy token for Tier 1 BYOK or scoped read-only provider credential for Tier 2 opt-in OAuth), deadline/budget, approval policy. Outputs: normalized run ID, state, actual diff/artifacts, usage if available, structured errors and test evidence. Keep raw output local; sanitize approved metadata.

All four external coding agents **require outbound internet access** and run under the `controlled-network` sandbox profile routed exclusively through the **Runner-Owned Controlled Egress Gateway** (see [SANDBOX_PROFILES.md](../specifications/SANDBOX_PROFILES.md)):
- **Tier 1 (Default BYOK):** Container receives only a short-lived dummy token and proxy base URL; real API key is injected outside the container with DNS IP pinning and real-time budget enforcement.
- **Tier 2 (Opt-In OAuth/Subscription):** Single-provider scoped credential mount + SNI/Domain-allowlisted CONNECT proxy (blocking private/metadata IPs) + transparent trust-tier audit label.

Adapter must never receive host socket, unrestricted filesystem, direct unproxied internet, `$HOME` mounts or tool permission bypass. Unsupported sandbox/egress/cancellation/approval capability blocks incompatible use (`UNSUPPORTED_BY_POLICY`). No CLI success string substitutes for QA/Tech Lead approval. Integration tests include cancel, crash, invalid output, auth failure, redaction, egress allowlist, budget cutoff, permission denial and recovery for every adapter.
