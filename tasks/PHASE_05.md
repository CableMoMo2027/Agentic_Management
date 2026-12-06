# Phase 05 — AI Management & Pixel Art World

**Status:** DONE (`P05-01` and `P05-02` both `DONE` with verified QA evidence and Independent Tech Lead approval `c5da405c-7e03-4acf-8f13-313fd2f8f08c`). Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P05-01 — Shared Phaser foundation

- Status: DONE
- Dependencies: P01-01 P00-04
- Decisions: 030 031 039 045 062 068
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/web/src/office/{asset-manifest,frame-state,phaser-office-controller}.ts`, `apps/web/src/components/VirtualOfficeCanvas.tsx`, `tests/integration/p05-01-phaser-foundation.integration.test.ts` (16/16 integration suites / 46/46 tests PASS, Next.js 16.5.0 SSR/Turbopack build PASS, `phaser@4.2.1` exact pin, `bun.lock` SHA-256 `654796035C56AE6556A8491A695C8684A43CA2D69912C309AC5CC28B57F93A59`)
- Relevant specifications: [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [PIXEL_ART_GUIDELINES](../docs/design/PIXEL_ART_GUIDELINES.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Client-only Phaser scene lifecycle, licensed placeholder/original tile/sprite conventions, modular avatar/presets and user name tags; separate frame state.

**Acceptance / required evidence:** Mount/unmount without duplicate loops, frame state not global React churn; name tags readable; reduced-motion option; asset provenance recorded.

**V2.0 additional gate:** SSR/hydration and Phaser lifecycle; licensed assets; frame state not authoritative. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P05-02 — Real AI office state integration

- Status: DONE
- Dependencies: P05-01 P03-03 P04-03
- Decisions: 004-D 032 033 034 054 065 068 001
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors; Phase 05 exit confirmed)
- Evidence: `apps/web/src/office/{ai-office-state,perf-adaptive-render}.ts`, `apps/web/src/components/VirtualOfficeCanvas.tsx`, `tests/integration/p05-02-ai-office-state.integration.test.ts` (17/17 integration suites / 51/51 tests PASS, `PERF-05` adaptive 60/30 FPS + offscreen hysteresis PASS, offline zero fake progress, simulated fixture `[SIM]` labeling, stale event resync, cosmetic-only layout invariance)
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [AGENT_ROLES](../docs/agents/AGENT_ROLES.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [PIXEL_ART_GUIDELINES](../docs/design/PIXEL_ART_GUIDELINES.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [AGENT_STATE_MACHINE](../docs/specifications/AGENT_STATE_MACHINE.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Department layout, agent selection, map actual runner events to work/wait/review/blocked/completed; ambient clearly cosmetic; link panel.

**Acceptance / required evidence:** Simulated event fixtures labeled; live task states match runner; offline no fake progress; furniture/layout changes do not alter rights/task identity; MVP customization scope clarified.

**V2.0 additional gate:** PERF-05; map actual status, no fictional progress; stale event resync. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
