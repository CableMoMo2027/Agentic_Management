# Phase 04 — Engineering Workspace

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P04-01 — Authorized editor and diff

- Status: NOT_STARTED
- Dependencies: P03-03 P03-04
- Decisions: 004-D 033 045 046 049 064 066
- Relevant specifications: [PRD](../docs/product/PRD.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md)

**Implementation scope:** Build task selection, local file tree, Monaco editor/diff and scoped read/edit API; handle concurrent edits and revision conflicts.

**Acceptance / required evidence:** Allowed edit visible in actual diff; traversal/unauthorized files denied; conflict preserves user edits; private code stays local.

**V2.0 additional gate:** Cross-scope file requests denied; revision-aware editor; no local paths in shared payload. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P04-02 — Terminal and approval UI

- Status: NOT_STARTED
- Dependencies: P04-01
- Decisions: 012 019 046 048 050 062 064 067 002
- Relevant specifications: [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [SANDBOX_PROFILES](../docs/specifications/SANDBOX_PROFILES.md)

**Implementation scope:** Integrate xterm.js/node-pty with scoped local PTY, explicit interactive grant, cancellation, redacted logs, approval inbox and actual test/review report.

**Acceptance / required evidence:** Read-only user cannot type; PTY cannot escape policy; approval bound to action/revision; terminal offline/close states correct; native OS compatibility recorded.

**V2.0 additional gate:** Actual PTY native compatibility, cancel/stop and redaction; remote sensitive stream blocked until validated E2EE. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P04-03 — Adaptive accessible workspace

- Status: NOT_STARTED
- Dependencies: P04-01
- Decisions: 029 033 035 036 045 068 003
- Relevant specifications: [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md)

**Implementation scope:** Office/Split/Engineering Focus shell, project/agent context, direct navigation, keyboard, mobile monitoring and accessible notifications.

**Acceptance / required evidence:** Switch views without losing selected context; workspace switch clears private cache; supported mobile/keyboard paths usable; no forced avatar motion.

**V2.0 additional gate:** PERF-09 and accessibility; measured actual states and lazy-load behavior. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
