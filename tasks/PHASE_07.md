# Phase 07 — Human Virtual Office

**Status:** DONE (`P07-01..04` all `DONE` with verified QA evidence and Independent Tech Lead approval `c5da405c-7e03-4acf-8f13-313fd2f8f08c`). Proposed vertical-slice task pack, not a fixed schedule. Read AGENTS.md and relevant domain docs; all dependencies must pass before dependent work begins. Each task needs actual QA evidence, Tech Lead review of changed code when applicable, and required approvals.

## P07-01 — Invitation and multiplayer slice

- Status: DONE
- Dependencies: P01-03 P05-01
- Decisions: 004-B 009 020 021 026 027 028 031 039 043 057 064 068
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/api/src/virtual-office-gateway.ts`, `apps/web/src/office/multiplayer-client.ts`, `tests/integration/p07-01-virtual-office-multiplayer.integration.test.ts` (`socket.io@4.8.4` & `socket.io-client@4.8.4` exact pins, `bun.lock` SHA-256 `1671A2E43F23D750E823BB3146D917BFF6770C9D4A0F7C3781D5C16A9096043B`; two-user invite/join, 0 per-frame DB writes, 0 React churn, invalid invite/socket/OOB/blocked/teleport denied, truthful host offline & reconnect snapshot; 3/3 PASS in 74ms; Next.js 16.5.0 build PASS)
- Relevant specifications: [PRD](../docs/product/PRD.md), [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [DESIGN](../docs/design/DESIGN.md), [DESIGN_SYSTEM](../docs/design/DESIGN_SYSTEM.md), [PIXEL_ART_GUIDELINES](../docs/design/PIXEL_ART_GUIDELINES.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md), [PERFORMANCE_BUDGET](../docs/specifications/PERFORMANCE_BUDGET.md)

**Implementation scope:** Build office templates, invite/admission, host authority, avatar/presence, Socket.IO movement and validation, reconnect snapshot.

**Acceptance / required evidence:** Two authorized users join and see real positions; invalid invite and movement denied; no per-frame database writes; host offline accurately shown.

**V2.0 additional gate:** Snapshot and transient movement under host authority; no DB write per frame. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P07-02 — Chat, presence and notification collaboration

- Status: DONE
- Dependencies: P07-01
- Decisions: 025 028 029 043 057 063 064 066
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors)
- Evidence: `apps/api/src/virtual-office-collaboration.ts`, `apps/api/src/virtual-office-gateway.ts` (closed `P07-01` MINOR-1 `Number.isFinite` & MINOR-2 active socket disconnect on revoke), `tests/integration/p07-02-chat-presence-notifications.integration.test.ts` (committed-only room/DM chat scoping, reconnect sync, live revocation disconnect & denial, single presence authority, DND never auto-approves; 2/2 suites / 5/5 tests PASS in 3.13s)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [API_CONTRACTS](../docs/architecture/API_CONTRACTS.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [AI_MANAGEMENT](../docs/design/AI_MANAGEMENT.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [PERMISSION_MATRIX](../docs/security/PERMISSION_MATRIX.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DATA_SYNC_PROTOCOL](../docs/specifications/DATA_SYNC_PROTOCOL.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md)

**Implementation scope:** Room and direct chat, scoped application Realtime events/inbox, membership revocation and DND behavior.

**Acceptance / required evidence:** Unauthorized recipient cannot read chat/event; reconnect reconciles durable messages; DND does not approve actions; presence authority not duplicated.

**V2.0 additional gate:** Room/DM recipient scope and revoked membership denial; committed messages only. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P07-03 — Spatial voice and screen sharing

- Status: DONE
- Dependencies: P07-01
- Decisions: 004-A 022 023 025 044 057 064 066 068
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors)
- Evidence: `apps/api/src/spatial-media-controller.ts`, `tests/integration/p07-03-spatial-voice-screen-share.integration.test.ts`, `validation/dependency-matrix.csv` (row 8) (`livekit-server-sdk@2.20.1` exact pin, `bun.lock` SHA-256 `09992E095E0773A5AA9374A534A526E48FBA59240CC3F3ED2EEA6773776F4CFE`; real `AccessToken`/`TokenVerifier`, no silent cloud fallback, `AC-09` zero-hysteresis private zone isolation, open-area 300ms Schmitt hysteresis, explicit screen share consent/stop, live-only default, `SEC-17` immediate server-side `removeParticipant` on revocation; 2/2 PASS in 35ms)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [SYSTEM_ARCHITECTURE](../docs/architecture/SYSTEM_ARCHITECTURE.md), [TECH_STACK](../docs/architecture/TECH_STACK.md), [DATABASE_DESIGN](../docs/architecture/DATABASE_DESIGN.md), [EVENT_PROTOCOL](../docs/architecture/EVENT_PROTOCOL.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [SECURITY](../docs/security/SECURITY.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [TESTING_STRATEGY](../docs/development/TESTING_STRATEGY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [DEPLOYMENT](../docs/development/DEPLOYMENT.md), [EVENT_PROTOCOL](../docs/specifications/EVENT_PROTOCOL.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [BENCHMARK_PLAN](../docs/specifications/BENCHMARK_PLAN.md)

**Implementation scope:** LiveKit cloud/self-hosted endpoint selection; authorized media rooms/zone transition; proximity audio; explicit share/stop, live-only default.

**Acceptance / required evidence:** AC-09 actual track subscription denial across private zones; authorized voice/share works; no silent cloud fallback or capture; exact range defaults documented as proposed.

**V2.0 additional gate:** AC-09; media track permission, consent and impaired-network evidence. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## P07-04 — On-demand human–AI interaction

- Status: DONE
- Dependencies: P07-02 P07-03 P03-03
- Decisions: 004-A 024 057 066 069
- Independent Tech Lead Review: APPROVED (`c5da405c-7e03-4acf-8f13-313fd2f8f08c`, distinct from author; 0 blockers, 0 majors, 0 minors; Phase 07 exit confirmed)
- Evidence: `apps/api/src/human-ai-consultation.ts`, `tests/integration/p07-04-human-ai-interaction.integration.test.ts` (`AC-10` & `SEC-11`: explicit invite, zero passive listening, no agent duplication, private context leak denial, separate project task grant required, speech consent & `localOnly` external speech block, `<150ms` voice barge-in abort, inviter revocation auto-stop; all 4 Phase 07 suites / 9/9 tests PASS in 6.89s)
- Relevant specifications: [MVP_SCOPE](../docs/product/MVP_SCOPE.md), [USER_STORIES](../docs/product/USER_STORIES.md), [USER_FLOWS](../docs/product/USER_FLOWS.md), [VIRTUAL_OFFICE](../docs/design/VIRTUAL_OFFICE.md), [DATA_PRIVACY](../docs/security/DATA_PRIVACY.md), [ACCEPTANCE_CRITERIA](../docs/development/ACCEPTANCE_CRITERIA.md), [THREAT_MODEL](../docs/specifications/THREAT_MODEL.md), [RECOVERY_PROTOCOL](../docs/specifications/RECOVERY_PROTOCOL.md)

**Implementation scope:** Explicit agent invite, scoped text/voice, visible participation, return state and separate task authorization; select speech provider only after consent/design.

**Acceptance / required evidence:** AC-10 no passive listening or private context leakage; agent not duplicated; revoke/leave stops scoped interaction; no unauthorized external speech processing.

**V2.0 additional gate:** SEC-11; explicit AI participation and revoke; no workspace access by office invite. See [validation index](../validation/ACCEPTANCE_TESTS.md).

**Handoff:** Record branch/revision, commands, actual results, evidence paths, reviewer, approvals, remaining risk and next task in PROGRESS.md. Missing mandatory evidence means BLOCKED or NEEDS_REVIEW.

## Phase exit
All tasks and required cross-cutting checks have verified evidence; integrated revision reviewed; unresolved mandatory issues block dependent work. Update PROGRESS.md; never mark complete from scaffold or mocks alone.
