# Phase 06 — Provider & Coding Agent Integration

**Status:** DONE (`P06-01..04` all `DONE` with verified QA evidence and Independent Tech Lead approval `c5da405c-7e03-4acf-8f13-313fd2f8f08c`). Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P06-01 — Complete native provider matrix

- Status: DONE
- Dependencies: P02-02 P03-02
- Decisions: 007 007-A 007-B 047 055 062 068 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/runner/src/provider-matrix.ts`, `tests/integration/p06-01-provider-matrix.integration.test.ts` (all 5 native providers: OpenAI, Anthropic, Google Gemini, OpenRouter, local-openai-compatible; discovery, BYOK auth/redaction, `REC-08` invalid key/outage/no-silent-fallback/cost limit, `PERF-07` benchmark matrix, `localOnly`, `AbortSignal` cancel; 5/5 non-Docker suites / 19/19 tests PASS; Docker/Postgres suites NOT_RUN while Docker Desktop stopped; opt-in live third-party calls require Owner BYOK keys)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md), [ERROR_HANDLING](../docs/specifications/ERROR_HANDLING.md)

**Implementation scope:** Validate OpenAI, Anthropic, Google Gemini, OpenRouter and compatible local endpoint; BYOK/discovery/manual override/cost policy; pin compatible SDK versions.

**Acceptance / required evidence:** Per-provider live opt-in test plus deterministic failure/cancel tests; no undocumented auth reuse, no silent fallback; secret redaction and usage record.

**V2.0 additional gate:** REC-08, PERF-07; all authorized provider cases and usage data. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P06-02 — Codex and Claude Code adapters

- Status: DONE
- Dependencies: P02-03
- Decisions: 016 017 041 048 055 062 067
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/runner/src/coding-adapters.ts`, `tests/integration/p06-02-codex-claude-adapters.integration.test.ts` (`SB-06` partial matrix: Codex & Claude Code headless CLI adapters in real Git worktrees with scrubbed `.agentic-home` env, real Git diff + usage, tool/MCP denial, auth failure secret redaction, `AbortSignal` cancel, `403 UNSUPPORTED_BY_POLICY` fail-closed guards, and `deliveryStatus='pending_qa_and_independent_review'` on exit 0; 3/3 PASS)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md)

**Implementation scope:** Implement supported programmatic interfaces and normalized events; policy-controlled workspace, auth, cancellation and evidence collection.

**Acceptance / required evidence:** Each real adapter runs scoped task, cancel/auth failure and permission denial verified; unsafe adapter blocked; no CLI success treated as reviewed delivery.

**V2.0 additional gate:** SB-06 partial matrix; no adapter host fallback, approved authentication. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P06-03 — Gemini CLI and OpenCode adapters

- Status: DONE
- Dependencies: P06-02
- Decisions: 016 017 047 048 055 062 066 067
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors)
- Evidence: `apps/runner/src/coding-adapters.ts`, `tests/integration/p06-03-gemini-opencode-adapters.integration.test.ts`, `validation/dependency-matrix.csv` (row 7) (`SB-06` & `SEC-09`: Gemini CLI & OpenCode headless adapters, URL-parsed loopback egress anti-spoofing, equals-flag bypass rejection, fast `AbortSignal` cancel, all 4 adapters registered with versions & terms; 6/6 tests PASS in 6.51s)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md)

**Implementation scope:** Validate headless structured Gemini CLI and supported OpenCode SDK/CLI; same adapter contracts, lifecycle and local sandbox.

**Acceptance / required evidence:** Both real integrations verified with failure/recovery and policy tests; record versions/terms; all four adapters in compatibility matrix; no unsupported fallback.

**V2.0 additional gate:** SB-06, SEC-09; validated adapters and scoped network. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P06-04 — Certify provider and adapter policy compatibility

- Status: DONE
- Dependencies: P06-01 P06-03
- Decisions: 062 066 067 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors; Phase 06 exit confirmed)
- Evidence: `apps/runner/src/provider-adapter-certification.ts`, `apps/runner/src/provider-matrix.ts` (closed `P06-01` MINOR-1/MINOR-2), `tests/integration/p06-04-policy-certification.integration.test.ts` (unified 5-provider + 4-adapter certification under shared `SB-06`/`SEC-09`/`REC-08`/`PERF-07` policy, unsupported adapter blocks MVP completeness; 8/8 non-Docker suites / 27/27 tests PASS in 16.07s)
- Relevant specifications: [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [ERROR_HANDLING](../docs/specifications/ERROR_HANDLING.md)

**Implementation scope:** Exercise all confirmed providers/adapters under the same sandbox/egress/tool policy and error/cancel/usage normalization; authorized credentials only.

**Acceptance / required evidence:** SB-06, SEC-09, REC-08, PERF-07; actual per-adapter evidence; unsupported adapter blocks MVP completeness.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
