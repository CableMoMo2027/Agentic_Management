# RLS and access policy design — proposed, not applied

DDL drafts enable and force RLS with no grants or permissive policies. This is intentional fail-closed scaffolding, not a usable runtime DB. Before any runtime operation implement restricted roles (`NOBYPASSRLS`), explicit per-operation policies and backend authorization, then test as actual roles (not superuser). No `service_role` in browser. Auth issuer/subject must be mapped by trusted identity service; `auth.uid()` alone is insufficient across independent issuers. Never accept client-supplied headers or untrusted session settings as identity. Migration owner separate from runtime; restrict function `EXECUTE` and `search_path`; avoid recursive membership policy. Keep domain schemas off Data API allowlist until approved. Supabase Realtime uses only scoped redacted broadcasts.

## Connection pooling & transaction-scoped context (Drizzle + PgBouncer/Supavisor)
- Because `FORCE ROW LEVEL SECURITY` applies to all non-`BYPASSRLS` runtime roles and Supabase transaction pooling reuses backend connections across requests, **never use session-level `SET`**.
- Every Drizzle request handler must open an explicit transaction (`db.transaction`) and set server-verified principal context with `SET LOCAL` (e.g. `set_config('app.principal_id', verifiedPrincipalId, true)` and `set_config('app.issuer', verifiedIssuer, true)`), where values originate exclusively from the verified auth/device-proof middleware.
- RLS policies read `nullif(current_setting('app.principal_id', true), '')::uuid` and fail closed when unset.

| Tables | Read predicate | Write predicate |
|---|---|---|
| profiles | self or permitted office profile projection | self via validated profile service |
| offices, office_roles, rooms, office_memberships, invites, room_grants | active admitted membership (`status = 'admitted' AND revoked_at IS NULL`) + room grant; pending members see only own admission status; invite digests never client-readable | explicit owner/admin/delegated role action; atomic invite `uses` increment; custom roles scoped per office |
| messages | admitted office member + current room grant or DM participant | admitted sender + permitted target, immutable sender, `recipient_id <> sender_id` |
| notifications | recipient only | service-generated; recipient marks read |
| shared_projects, project_grants, runner_registry, status_projections | active project grant (`revoked_at IS NULL`), no office-derived permission | designated authority, monotonic `(authority_epoch, sequence)` |
| principals, devices | self/authorized identity service (`actor_kind` scoped) | verified link/pair/revoke |
| workspaces, workspace_members, projects, project_members | explicit active resource membership (`revoked_at IS NULL`); private owner only | owner/delegated grant |
| agents, tasks, task_revisions, revision_authors, task_dependencies, runs, checkpoints, evidence, reviews, approvals, deliveries, runner_leases | authorized local project and least-privilege subset | runner/policy service only; revision/lease/independence/`cancel_intent` guards; never delete `runner_leases` |
| memory, tool_grants | project + agent/shared scope, active (`deleted_at IS NULL`), `trust_tier` provenance preserved | scoped writer, policy broker grants only; soft-delete/supersede preserves lineage |
| command_journal, idempotency_keys, audit_events (`collab` & `eng`), outbox, inbox_dedup | authorized restricted service/owner audit projection | service only, append-only `audit_events` (revoke `UPDATE`/`DELETE` from runtime roles), journal/idempotency constraints |

Cross-scope negative tests: mismatched FK, office-only user reads engineering, pending office invitee reads rooms/messages, revoked member replay, pooled connection context leak across sequential requests, invalid issuer, stale grant, service role application check, private channels, DB owner bypass. Add exact RLS `USING`/`WITH CHECK`, least-privilege SQL grants and the `prevent_self_review` constraint trigger on `eng.reviews`/`eng.revision_authors` during P01-01/P01-02/P01-04; test migrations before approval. No RLS coverage claim yet. `eng.principals.actor_kind` + `eng.agents.principal_id` bind `runs`, `revision_authors` and `reviews` across `human`, `agent` and `service` actors.
