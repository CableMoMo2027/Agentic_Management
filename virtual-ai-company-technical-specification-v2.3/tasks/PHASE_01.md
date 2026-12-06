# Phase 01 — Core Infrastructure & Security

**Status:** NOT_STARTED. Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P01-01 — Authenticated workspace vertical slice

- Status: NOT_STARTED
- Dependencies: P00-02 P00-03 P00-04
- Decisions: 004-B 004-C 020 028 037 040 042 049 063 066
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [REPOSITORY_STRUCTURE](../docs/architecture/REPOSITORY_STRUCTURE.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [DESIGN](../docs/design/DESIGN.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [DEVELOPMENT_GUIDE](../docs/development/DEVELOPMENT_GUIDE.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DATABASE_SCHEMA](../docs/specifications/DATABASE_SCHEMA.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md)

**Implementation scope:** Build minimal web/core/local Supabase Auth and Drizzle schema, workspace read/create; separate office and project grants. Validate issuer/audience and RLS plus privileged backend authorization.

**Acceptance / required evidence:** Two identities cannot read each other’s private data via API/DB/events; real Supabase fixture; invalid/expired token denied; audit redacted.

**V2.0 additional gate:** SEC-04; scope negative tests and nonprivileged roles; schema drafts require review. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P01-02 — Local device trust and durable state

- Status: NOT_STARTED
- Dependencies: P01-01
- Decisions: 008 010 015 042 049 050 064 065 066
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AGENT_ARCHITECTURE](../docs/agents/AGENT_ARCHITECTURE.md), [ORCHESTRATION](../docs/agents/ORCHESTRATION.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md), [TRANSITION_GUARDS](../docs/specifications/TRANSITION_GUARDS.md)

**Implementation scope:** Implement local runner registration/consent, scoped device grant and PostgreSQL task/journal/checkpoint baseline; local session admission and expiry design.

**Acceptance / required evidence:** Unpaired/revoked/expired device denied; one authorized runner per shared project; durable record survives restart; no cloud needed for permitted local path.

**V2.0 additional gate:** SEC-01; authenticated local device, expiry/revocation, lease epoch and durable journal. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P01-03 — Shared cloud admission and data boundary

- Status: NOT_STARTED
- Dependencies: P01-01
- Decisions: 008 009 020 021 042 049 063 064
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [MODEL_ROUTING](../docs/agents/MODEL_ROUTING.md), [MEMORY_SYSTEM](../docs/agents/MEMORY_SYSTEM.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [DATA_SYNC_PROTOCOL](../docs/specifications/DATA_SYNC_PROTOCOL.md), [API_SPECIFICATION](../docs/specifications/API_SPECIFICATION.md)

**Implementation scope:** Create minimal approved shared metadata path and cloud identity/admission; separate local/cloud credentials and explicit account link design; metadata allowlist.

**Acceptance / required evidence:** Cloud user without project grant denied; synthetic private repo path/key/log not uploaded; cloud outage shows unavailable/stale state. No assumption of shared tokens.

**V2.0 additional gate:** Cloud only permits allowlisted metadata; office membership does not grant project access. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P01-04 — Verify schema, RLS and ownership

- Status: NOT_STARTED
- Dependencies: P01-02 P01-03
- Decisions: 063 066 070
- Relevant specifications: [DATABASE_SCHEMA](../docs/specifications/DATABASE_SCHEMA.md), [DATABASE_ERD](../docs/specifications/DATABASE_ERD.md), [DATA_SYNC_PROTOCOL](../docs/specifications/DATA_SYNC_PROTOCOL.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md)

**Implementation scope:** Translate proposed cloud/local DDL into reviewed Drizzle migrations; implement least-privilege policies and scope checks, test fresh and upgrade on separate instances, no client service role.

**Acceptance / required evidence:** Migration logs, constraint and positive/negative role tests, scoped grants, backup fixture; SEC-04.

**Handoff:** Record branch/revision, actual commands and evidence, independent reviewer, approvals, blockers and safe next action in PROGRESS.md.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
