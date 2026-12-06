# Phase 09 — MVP Release Validation

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P09-01 — Full acceptance and regression matrix

- Status: NOT_STARTED
- Dependencies: P08-03 P05-02
- Decisions: 052 053 054 055 056 057 059 066 067 068 069 003
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Execute AC-01..15 on agreed fixtures/OS; collect actual results, security and privacy tests, performance budgets/reference workload; resolve failed mandatory checks.

**Acceptance / required evidence:** Required cases pass; no known unresolved critical/high findings or release blockers; actual CPU/RAM/FPS/latency evidence compared to agreed targets; no invented measurements.

**V2.0 additional gate:** AC-01..15 plus all applicable SEC/SB/REC/PERF cases, actual evidence only. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P09-02 — Final integrated review and release handoff

- Status: NOT_STARTED
- Dependencies: P09-01 P09-03
- Decisions: 019 052 059 060 061 065 070
- Relevant specifications: [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md)

**Implementation scope:** Review integrated revision, verify all decision traceability, docs/install, backup, known limitations; required release approval and signed artifact process as agreed.

**Acceptance / required evidence:** Tech Lead reviews actual integrated code and QA evidence; owner delivery includes revision, runnable artifacts, checks, limitations and approval; blocked if missing. No deployment without authorization.

**V2.0 additional gate:** All required acceptance evidence, independent integrated review and final documentation validation; no unresolved release blockers. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P09-03 — Repeat controlled performance and recovery validation

- Status: NOT_STARTED
- Dependencies: P09-01
- Decisions: 068 069 070
- Relevant specifications: [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Calibrate and agree thresholds with Owner, run reproducible workloads and impaired network tests, compare baseline, backup/restore fixture and record limitations.

**Acceptance / required evidence:** PERF-01..09 and REC-09 evidence; agreed budgets checked; no invented timing or RPO/RTO.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
