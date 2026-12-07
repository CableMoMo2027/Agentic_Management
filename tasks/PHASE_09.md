# Phase 09 — MVP Release Validation

**Status:** DONE (`P09-01`, `P09-03`, `P09-02` DONE — all 3 independently Tech Lead `APPROVED`; **MVP 36/36 tasks DONE**). Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P09-01 — Full acceptance and regression matrix

- Status: DONE
- Dependencies: P08-03 P05-02
- Decisions: 052 053 054 055 056 057 059 066 067 068 069 003
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors)
- Evidence: `packages/config/src/deployment-modes.ts` (closed `P08-03` MINOR-1 via `resolveContainedPath` traversal containment), `tests/integration/p09-01-acceptance-regression-matrix.integration.test.ts` (`AC-01..15` traceability, Decision 068 10 concurrent office users over real Socket.IO with 0 per-frame DB writes & 0 React churn, `REC-09` traversal regression); full live regression on Docker Engine 29.4.3 (`30/30` integration suites, `85/85` tests PASS, 0 skipped) + Next.js 16.5.0 production build + contracts + CI gates PASS
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Execute AC-01..15 on agreed fixtures/OS; collect actual results, security and privacy tests, performance budgets/reference workload; resolve failed mandatory checks.

**Acceptance / required evidence:** Required cases pass; no known unresolved critical/high findings or release blockers; actual CPU/RAM/FPS/latency evidence compared to agreed targets; no invented measurements.

**V2.0 additional gate:** AC-01..15 plus all applicable SEC/SB/REC/PERF cases, actual evidence only. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P09-02 — Final integrated review and release handoff

- Status: DONE
- Dependencies: P09-01 P09-03
- Decisions: 019 052 059 060 061 065 070
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors — final integrated review + Phase 09 exit + MVP 36/36 handoff cleared)
- Evidence: `docs/RELEASE_HANDOFF_MVP.md` (final MVP release handoff manifest, runnable artifacts, `REC-09`/`REC-11` backup/restore/rollback, honest pre-production limitations, mandatory Owner push/deploy gate); final clean verification on integrated revision (`bun install --frozen-lockfile`, `build` 7/7, `build:next` Next.js 16.5.0, `typecheck` 11/11 + tests, `lint` 125 files, `test` 6/6, `validate:contracts`, `test:ci-gates` 8/8, `test:integration` live Docker Engine 29.4.3 **31/31 suites / 89/89 tests PASS in 53.23s**, `test:governance` 36/36 DONE, `validate_documents.py` PASS)
- Relevant specifications: [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md)

**Implementation scope:** Review integrated revision, verify all decision traceability, docs/install, backup, known limitations; required release approval and signed artifact process as agreed.

**Acceptance / required evidence:** Tech Lead reviews actual integrated code and QA evidence; owner delivery includes revision, runnable artifacts, checks, limitations and approval; blocked if missing. No deployment without authorization.

**V2.0 additional gate:** All required acceptance evidence, independent integrated review and final documentation validation; no unresolved release blockers. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P09-03 — Repeat controlled performance and recovery validation

- Status: DONE
- Dependencies: P09-01
- Decisions: 068 069 070
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors)
- Evidence: `tests/integration/p09-03-performance-recovery.integration.test.ts` (`PERF-01..06` & `REC-09`: 3-repetition RSS delta & cold/warm startup, 10-user × 3-round Socket.IO `p50`/`p95`/`p99` latency with 0 errors & 0 per-frame DB writes, `AdaptiveRenderBudgetController` 60/30/0 FPS hysteresis, impaired-network gap/dedup/snapshot recovery, 3-repetition multi-file `REC-09` SHA-256 backup/restore drill; 4/4 PASS in 129ms; cross-referenced `PERF-07` `p06-01`, `PERF-08` `p03-01`, `PERF-09` `p04-03` + Next.js 16.5.0 build; 30-min soak & external cloud latency explicitly documented as pre-production limitations)
- Relevant specifications: [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Calibrate and agree thresholds with Owner, run reproducible workloads and impaired network tests, compare baseline, backup/restore fixture and record limitations.

**Acceptance / required evidence:** PERF-01..09 and REC-09 evidence; agreed budgets checked; no invented timing or RPO/RTO.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
