# V2.3 document validation report

Date: 2026-12-06 (Asia/Bangkok). Scope: static documentation, formal state-machine bypass proofs, SQL/ERD parity, V2.3 risk-mitigation checks and proposed machine-readable contracts, not a release or application security review.

| Check actually performed | Result |
|---|---|
| Confirmed decision count and absence of pending decision rows | PASS — 76 |
| Task IDs, references, prerequisite existence, acyclic graph and zero dangling leaves | PASS — 36 tasks (0 orphans) |
| Reciprocal decision-to-task traceability | PASS — all 76 mapped |
| Relative Markdown links and heading anchors | PASS — 1,004 |
| JSON/YAML parsing, local `$ref` resolution, zero anonymous YAML anchors (`&id`/`*id`) and strict-mode `EnvelopeBase` property declarations | PASS |
| OpenAPI operation IDs, path parameters, mutation `Idempotency-Key` across `POST`/`PUT`/`PATCH`/`DELETE`, `Problem` schema parity (`category`, `retriable`), `410 Gone` cursor expiry, OpenAPI 3.1 `discriminator` mapping | PASS — 23 operations |
| JSON Schema Draft 2020-12 syntax for HTTP requests/responses and components | PASS — 193 checks |
| Event schema agreement across JSON Schema, AsyncAPI and scoped OpenAPI `ProjectEventEnvelope` (after `$ref` resolution) | PASS — 13 types (6 scoped project replay; no ephemeral/office leakage) |
| JSON Schema event fixtures (valid, extra payload field, extra envelope root field via `unevaluatedProperties: false`, invalid authority epoch, empty payload) | PASS — 65 checks |
| Task transition uniqueness, 1-to-1 `TRANSITION_GUARDS.md` parity, 3 formal product-state BFS proofs (zero `planned` bypass, zero `budget_and_scope` repair-loop bypass, zero `cancel_intent` unblock bypass, gated `completed`), and `runTransitions` completeness (`recovering -> succeeded`) | PASS — 72 proposed transitions |
| SQL draft inventory, RLS/force-RLS/revoke declarations, `collab.office_roles` (Decision 028), `office_memberships.status`, `collab.audit_events`, `inbox_dedup` unique key, `outbox` `stream_position`/`commit_xid`/`(scope_id, stream_position)`/partial unpublished index, `idempotency_keys`, `eng.agents.principal_id`, `eng.tasks` (`cancel_intent`/`control_mode`/`repair_count`), `eng.task_revisions.base_commit_sha`, `eng.memory` (`trust_tier`/`deleted_at`), DB-enforced approved `deliveries` FK, `reviews` `source_digest` FK, nullable `projects.repo_ref`, `DATABASE_ERD.md` table parity | PASS — 42 tables; static checks only |
| V1 state-machine drift guard & V2.3 mitigation presence (Minimal Local Supabase Profile, internet-enabled CLI Controlled Egress Gateway & Secret-Injecting Proxy, PTY flow control, 409 file conflict, X25519 E2EE, LiveKit Spatial Hysteresis & Barge-In, Drizzle hybrid migration split, 4-Probe Phase 00 spike, Engineering Alpha/Beta/RC checkpoints) | PASS |
| Threat-to-test and additional test-to-task references | PASS — 20 threats mapped to 47 additional cases, all NOT_RUN |

Reproduce zero-setup using `uv run validation/validate_documents.py` (PEP 723 inline dependencies: `pyyaml`, `jsonschema`), or `python validation/validate_documents.py` in an environment with PyYAML and jsonschema installed. Python is not a required platform dependency. The check script is provided as evidence tooling, not as the production CI implementation.

## Not executed / limitations
- Full official OpenAPI/AsyncAPI parser conformance was not executed; only offline structure, local reference resolution, and JSON Schema Draft 2020-12 checks were run. P00-04 must run approved pinned validators and validate generated Zod runtime contracts.
- SQL was not parsed by a PostgreSQL parser or applied to a database. DDL intentionally denies direct access; actual runtime grants, `SET LOCAL` transaction-scoped RLS policy SQL and `prevent_self_review` trigger must be designed, reviewed, and exercised under actual roles in P01-04. No claim of correct migrations or working authorization.
- API catalog and lifecycle are proposed MVP baseline drafts; remaining editor/PTY, media, relay framing, E2EE and other endpoint details must be resolved at their milestones. No SDKs generated or runtime contracts tested.
- No dependency installation, exact compatible pin certification, application build, integration, sandbox/security test, fault injection, performance benchmark, or deployment was run. All implementation tasks and runtime tests remain NOT_STARTED/NOT_RUN.
- No separate independent Tech Lead reviewer has approved this document or any code. This is a planning artifact, not a completed software handoff. Mandatory independent review remains binding for implementation and release.
- Static checks do not establish semantic completeness or security. Review new design details and open choices before implementation; only explicitly confirmed decisions are binding.
