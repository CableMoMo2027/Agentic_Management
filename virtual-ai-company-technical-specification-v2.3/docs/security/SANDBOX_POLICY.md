# Sandbox policy

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 011, 012, 013, 016, 017, 041, 046, 048. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed hardened Docker/OCI baseline; replaceable backend for optional gVisor/VM. Block higher-risk workloads if required stronger isolation not validated. No automatic host/cloud fallback. Git worktree and node-pty are not security boundaries.

Proposed job policy: project/worktree ID, allowed operations, image digest, allowed read/write mounts, network destinations, credential references, CPU/memory/PID/time/disk quotas, approval digest and expiry. Runner checks before start and during execution; sandbox no privileged mode, no daemon socket, no broad host mounts, no unrelated credentials; non-root, least privilege, scoped filesystem and cleanup. Narrow native tools separately authorized/audited; no arbitrary host shell. Terminal sessions obey same scope. Stop on revocation or policy mismatch where reachable; offline grants bounded.

Tests: traversal/symlink escape, host mount denial, secret read denial, outbound restriction, resource exhaustion/timeout, cancel/cleanup, missing sandbox, unsupported enhanced isolation, dependency hook policy. Separate sandbox workloads from infrastructure containers. OS support, Docker licensing, risk taxonomy, resource values, network policy and implementation details pending.

## V2.0 detailed specifications
- [SANDBOX_PROFILES](../specifications/SANDBOX_PROFILES.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
