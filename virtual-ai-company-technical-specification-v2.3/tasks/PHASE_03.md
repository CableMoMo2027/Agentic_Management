# Phase 03 — Multi-agent Engineering Engine

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P03-01 — Six-role scheduling and collaboration

- Status: NOT_STARTED
- Dependencies: P02-03 P02-04
- Decisions: 005 006 011 012 054 065 068 069
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [AGENT_STATE_MACHINE](../docs/specifications/AGENT_STATE_MACHINE.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Add role definitions, PM plan/DAG, direct scoped agent messages, adaptive resource scheduler, task lifecycle and worktree assignments.

**Acceptance / required evidence:** Independent tasks can overlap; dependencies wait; unauthorized collaboration denied; six roles not required to run concurrently; conflict surfaced.

**V2.0 additional gate:** SEC-02/05, REC-05, PERF-08; lease and revision fences; reject cycles. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P03-02 — Memory, skills and adaptive discovery

- Status: NOT_STARTED
- Dependencies: P03-01
- Decisions: 013 014 018 007 007-B 066 068
- Relevant specifications: [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Local shared/individual memory with provenance and task context; one-at-a-time focused discovery; scoped built-in/custom skill/MCP interface; provider routing/override.

**Acceptance / required evidence:** Cross-project memory denied, correction/deletion, untrusted skill cannot grant tools; discovery records confirmed vs assumed; local-only fallback blocked.

**V2.0 additional gate:** SEC-07/10; provenance and budget; no untrusted instruction authority. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P03-03 — Greenfield and existing project delivery

- Status: NOT_STARTED
- Dependencies: P03-02
- Decisions: 004 019 053 054 056 059 065 069 001
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md), [ERROR_HANDLING](../docs/specifications/ERROR_HANDLING.md)

**Implementation scope:** Exercise small full-stack web project plus existing repo bug/feature/refactor; QA and Tech Lead integrated diff workflow, bounded revisions and escalation.

**Acceptance / required evidence:** AC-01/02/03 evidence actual runnable artifact, regression checks, reviewed revision; blocked work not completed; no implicit push/deploy.

**V2.0 additional gate:** REC-04, AC-01/02; scoped repair, no weakened checks, actual reviewed diff. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P03-04 — Verify lifecycle invariants and resource admission

- Status: NOT_STARTED
- Dependencies: P03-03
- Decisions: 065 066 068 069
- Relevant specifications: [AGENT_STATE_MACHINE](../docs/specifications/AGENT_STATE_MACHINE.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Implement transition matrix property/negative tests, scoped reviewer independence, revision invalidation, DAG cycle rejection, lease fencing and adaptive resource admission.

**Acceptance / required evidence:** SEC-02/05/12, REC-04/05, PERF-08; forbidden transitions rejected and current integrated evidence required.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
