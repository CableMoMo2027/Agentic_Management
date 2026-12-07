# Phase 08 — Hybrid Collaboration & Deployment

**Status:** DONE (`P08-01`, `P08-02`, `P08-04`, `P08-03` DONE — all 4 independently Tech Lead `APPROVED`). Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P08-01 — Selective sync and resilient authority

- Status: DONE
- Dependencies: P01-03 P03-03 P07-02
- Decisions: 008 010 015 027 042 043 063 064 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/api/src/selective-sync.ts`, `tests/integration/p08-01-selective-sync-authority.integration.test.ts` (`AC-11`, `REC-06`, `REC-11`: allowlisted 6-field metadata projection rejecting private fields `403 PRIVATE_DATA_UPLOAD_FORBIDDEN`, transactional outbox/inbox dedup + digest conflict alert + monotonic `(authorityEpoch, sequence)` guard + gap snapshot convergence + `410` retention watermark + revocation denial, single host/runner authority with independent transfer & no auto-failover; 3/3 PASS in 10ms)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DATA_SYNC_PROTOCOL](../docs/specifications/DATA_SYNC_PROTOCOL.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Implement allowlisted metadata/status sync, transactional outbox/inbox, version conflict and dedup; backup/restore and host lifecycle slice.

**Acceptance / required evidence:** AC-11 reconnect, duplicate/conflict/revocation tests; no private data in cloud; one host/runner authority; transfer scope clarified, no automatic failover.

**V2.0 additional gate:** REC-06; transactional inbox/outbox, version conflict, revocation and snapshot. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P08-02 — Authorized remote relay

- Status: DONE
- Dependencies: P01-02 P04-02 P08-01
- Decisions: 049 050 035 046 064 066 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/runner/src/remote-relay.ts`, `tests/integration/p08-02-remote-relay.integration.test.ts` (`AC-12` & `SEC-13`: outbound-only TLS relay with zero public runner port, real `node:crypto` X25519 ECDH + HKDF-SHA256 + AES-256-GCM + 6-digit SAS pairing, sensitive streams blocked unless E2EE+SAS verified, unrestricted remote shell blocked `403 UNRESTRICTED_REMOTE_SHELL_FORBIDDEN`, anti-replay, expiry, revocation & reconnect journal; 2/2 PASS in 14ms)
- Relevant specifications: [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Implement outbound authenticated relay for scoped commands/status/approvals; TLS, pairing, expiry, reconnect journal. Sensitive remote streams only with validated E2EE design.

**Acceptance / required evidence:** AC-12 remote authorized status/approval, replay/revocation denied, no required public runner port; sensitive stream denied unless approved E2EE; no unrestricted shell.

**V2.0 additional gate:** SEC-13; E2EE and device grant tests; no general remote shell. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P08-03 — Package and verify modes

- Status: DONE
- Dependencies: P08-02 P07-04 P06-03 P06-04 P08-04
- Decisions: 042 044 048 051 052 062 067 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors; MINOR-1 path-containment check on `backup-manifest.json` relativePath tracked for `P09-01`)
- Evidence: `packages/config/src/deployment-modes.ts`, `packages/config/src/index.ts`, `packages/config/tsconfig.json`, `infra/compose/docker-compose.full-local.yml`, `scripts/dev-launcher.mjs`, `package.json` (`dev:preflight`, `dev:stack`), `turbo.json`, `tests/integration/p08-03-package-verify-modes.integration.test.ts` (`AC-13`, `REC-09`: 3 deployment modes `local`/`hybrid`/`cloud-office-only`, floating image rejection, reproducible Dev CLI preflight & independent loopback runner, pinned full-local Compose profile, disposable SHA-256 backup/restore & tamper detection, deterministic rollback manifest, approved OSS licenses; Phase 08 `p08-01..04` 4/4 suites / 11/11 tests PASS in 3.71s)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Create reproducible dev CLI/Compose and local runner installer/service for agreed OS; secure production config, prerequisites, backup/restore/update path; verify all three modes.

**Acceptance / required evidence:** AC-13 clean install/update/rollback evidence; browser closure does not stop runner; cloud office-only no local installation; local stack no mandatory cloud; licensing checked.

**V2.0 additional gate:** REC-09, AC-13; exact images/OS and safe restore; no unsupported runtime. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P08-04 — Validate selective sync and remote revocation

- Status: DONE
- Dependencies: P08-02
- Decisions: 063 064 066 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors)
- Evidence: `apps/api/src/selective-sync.ts` (closed `P08-01` MINOR-1), `apps/runner/src/remote-relay.ts` (closed `P08-02` MINOR-1/MINOR-2 + `evaluateOfflineProjectPolicy`), `tests/integration/p08-04-sync-revocation-validation.integration.test.ts` (`REC-06`, `SEC-13`, `AC-11`, `AC-12`: monotonic snapshot cursor protection, independent `commandId`/`nonce` replay denial, coordinated relay+sync revocation, permitted offline mode personal vs shared TTL fail-closed; 3/3 suites / 7/7 tests PASS in 4.01s)
- Relevant specifications: [DATA_SYNC_PROTOCOL](../docs/specifications/DATA_SYNC_PROTOCOL.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Test outbox/inbox atomicity, duplicates/gaps, stale authority epoch, revocation, relay consent and E2EE; reconcile uncertain side effects; test local work during permitted offline mode.

**Acceptance / required evidence:** REC-06, SEC-13, AC-11/12 evidence; no private upload, unauthorized replay or raw streams.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
