# Phase 05 — AI Management & Pixel Art World

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P05-01 — Shared Phaser foundation

- Status: NOT_STARTED
- Dependencies: P01-01 P00-04
- Decisions: 030 031 039 045 062 068
- Relevant specifications: [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [PIXEL_ART_GUIDELINES](../docs/design/PIXEL_ART_GUIDELINES.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Client-only Phaser scene lifecycle, licensed placeholder/original tile/sprite conventions, modular avatar/presets and user name tags; separate frame state.

**Acceptance / required evidence:** Mount/unmount without duplicate loops, frame state not global React churn; name tags readable; reduced-motion option; asset provenance recorded.

**V2.0 additional gate:** SSR/hydration and Phaser lifecycle; licensed assets; frame state not authoritative. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P05-02 — Real AI office state integration

- Status: NOT_STARTED
- Dependencies: P05-01 P03-03 P04-03
- Decisions: 004-D 032 033 034 054 065 068 001
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [PIXEL_ART_GUIDELINES](../docs/design/PIXEL_ART_GUIDELINES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [AGENT_STATE_MACHINE](../docs/specifications/AGENT_STATE_MACHINE.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Department layout, agent selection, map actual runner events to work/wait/review/blocked/completed; ambient clearly cosmetic; link panel.

**Acceptance / required evidence:** Simulated event fixtures labeled; live task states match runner; offline no fake progress; furniture/layout changes do not alter rights/task identity; MVP customization scope clarified.

**V2.0 additional gate:** PERF-05; map actual status, no fictional progress; stale event resync. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
