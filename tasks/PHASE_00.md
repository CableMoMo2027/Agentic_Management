# Phase 00 — Project Foundation

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P00-01 — Bootstrap reproducible monorepo

- Status: NEEDS_REVIEW
- Dependencies: None (implementation authorization required)
- Decisions: 058 037 038 040 041 062
- Relevant specifications: [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md)

**Implementation scope:** Create apps/web, api, runner and shared contract boundaries; configure Bun workspaces, pinned Node/Bun after spike, Turborepo local cache, strict TS, Biome and targeted ESLint. Establish placeholder apps explicitly labeled scaffold.

**Acceptance / required evidence:** Clean frozen install; each app builds independently under Node; boundary negative test rejects privileged browser import; no remote cache. Record versions, lockfile, commands and native compatibility risks.

**V2.0 additional gate:** Clean frozen install; exact pin matrix and lockfile digest; Node runtime, native script trust and no remote cache. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P00-02 — Establish quality and CI baseline

- Status: NOT_STARTED
- Dependencies: P00-01
- Decisions: 052 059 060 061 062 064 070
- Relevant specifications: [TECH_STACK](../docs/architecture/TECH_STACK.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md)

**Implementation scope:** Set up Vitest/Playwright/Testcontainers harness, CI static checks, Pino/OTel redaction and evidence template; create task status rules and review handoff.

**Acceptance / required evidence:** CI synthetic fixture executes; failing test blocks pipeline; logs redact fake secret; review record attached to revision. No live provider claims.

**V2.0 additional gate:** CI fails deliberately invalid schema, fake green tests and forbidden imports; record actual evidence. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P00-03 — Resolve initial implementation blockers

- Status: NOT_STARTED
- Dependencies: P00-01
- Decisions: 008 042 048 049 051 058 059 062 068
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [CODING_ADAPTERS](../docs/agents/CODING_ADAPTERS.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [QUALITY_GATES](../docs/agents/QUALITY_GATES.md), [SECURITY](../docs/security/SECURITY.md), [SANDBOX_POLICY](../docs/security/SANDBOX_POLICY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [CODING_STANDARDS](../docs/development/CODING_STANDARDS.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Confirm target OS/reference dev host and resource constraints with Owner; execute Phase 00 Probes 1, 3 and 4 (execute SQL drafts on isolated Postgres 16 via `psql -v ON_ERROR_STOP=1`, spike Bun lifecycle + Node LTS `node-pty` + Windows Job Objects / POSIX pgid kill, and measure Minimal Local Supabase Compose host RAM delta); record decisions or blockers.

**Acceptance / required evidence:** Actual clean-environment results documented; incompatible native dependencies or OS unresolved marked blocked; no unapproved stack replacement.

**V2.0 additional gate:** Confirm CPU/OS and profile; test Node candidate ABI and Bun lifecycle on target; record no unverified pins. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P00-04 — Validate technical contracts and documentation

- Status: NOT_STARTED
- Dependencies: P00-02 P00-03
- Decisions: 062 064 070
- Relevant specifications: [DEPENDENCY_COMPATIBILITY](../docs/specifications/DEPENDENCY_COMPATIBILITY.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md)

**Implementation scope:** Execute Phase 00 Probe 2: install reviewed/pinned validators after compatibility spike; validate OpenAPI 3.1 (`@redocly/cli lint`) and AsyncAPI 3.0 (`@asyncapi/cli validate`) against official parsers, run TypeScript/Zod codegen against `allOf + unevaluatedProperties: false + discriminator`, align schemas and docs, add CI drift detection. Record exact versions and errors; no production endpoint implied.

**Acceptance / required evidence:** Official parser reports, invalid contract fixture fails CI, all local refs resolve, no unapproved dependency.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
