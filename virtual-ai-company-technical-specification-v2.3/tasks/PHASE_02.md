# Phase 02 — Local Runner & Single Agent

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P02-01 — Hardened local execution and Git

- Status: NOT_STARTED
- Dependencies: P01-02 P01-04
- Decisions: 010 011 012 013 016 041 048 066 067 068
- Relevant specifications: [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Implement policy broker, Docker backend, scoped Git worktree, resource/network/credential controls, cancel/cleanup; authorized local file and test tools.

**Acceptance / required evidence:** AC-06 sandbox denial tests pass; no socket/root/unrelated mount; unavailable runtime fails closed; dirty unrelated changes preserved.

**V2.0 additional gate:** SB-01..05, SB-07/08 and SEC-06/08; validated isolation before any tool execution. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P02-02 — Native model-to-tool slice

- Status: NOT_STARTED
- Dependencies: P02-01
- Decisions: 007 007-A 007-B 017 018 041 047 055 062 064 069
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [ERROR_HANDLING](../docs/specifications/ERROR_HANDLING.md)

**Implementation scope:** Implement platform model adapter and one authorized live provider path plus deterministic fixture, model selection and structured validated tool loop; discovery plan and budget controls.

**Acceptance / required evidence:** Small real task produces actual diff/test via authorized runner; invalid tool call denied; cancellation/budget works; live vs fixture evidence distinguished.

**V2.0 additional gate:** REC-01; actual model usage, tool scope, cancel and no unauthorized fallback. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P02-03 — Checkpoint and reviewed delivery

- Status: NOT_STARTED
- Dependencies: P02-02
- Decisions: 006 012 015 019 054 059 065 069 002
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Persist run/checkpoint and side effects; implement QA evidence, independent mandatory Tech Lead review gate for first slice; revision-bound completion and human approval.

**Acceptance / required evidence:** Kill/restart and replay tests, stale review invalidation, missing reviewer blocks delivery; actual reviewed small task with evidence; no fabricated review.

**V2.0 additional gate:** SEC-03/12 and REC-02/03/07; reviewer distinct from author, immutable revision/evidence. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P02-04 — Fault injection for local execution

- Status: NOT_STARTED
- Dependencies: P02-03
- Decisions: 065 067 069
- Relevant specifications: [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md), [ERROR_HANDLING](../docs/specifications/ERROR_HANDLING.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md)

**Implementation scope:** Implement durable command reconciliation, coordinated retry/circuit breaker, checkpoint integrity and verified termination; use deterministic fault fixtures and one authorized provider test.

**Acceptance / required evidence:** REC-01/02/03/07, SB-07 actual evidence; uncertain effects blocked and no stale resume.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
