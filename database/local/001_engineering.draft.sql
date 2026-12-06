-- PROPOSED, NOT EXECUTED. Review in isolated Supabase only.
-- No application runtime grants yet; all client access denied.

begin;

create schema eng;

set local search_path = eng, pg_catalog;

revoke all on schema eng from public, anon, authenticated;

create table eng.principals (
  id uuid primary key,
  issuer text not null,
  subject text not null,
  actor_kind text not null check (actor_kind in ('human','agent','service')),
  unique (issuer, subject),
  unique (id, actor_kind),
  created_at timestamptz not null default now()
);

alter table eng.principals enable row level security;

alter table eng.principals force row level security;

revoke all on table eng.principals from public, anon, authenticated;

create table eng.devices (
  id uuid primary key,
  principal_id uuid not null references principals(id),
  public_key_ref text not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

alter table eng.devices enable row level security;

alter table eng.devices force row level security;

revoke all on table eng.devices from public, anon, authenticated;

create table eng.workspaces (
  id uuid primary key,
  owner_id uuid not null references principals(id),
  kind text not null check (kind in ('personal','shared')),
  name text not null,
  created_at timestamptz not null default now()
);

alter table eng.workspaces enable row level security;

alter table eng.workspaces force row level security;

revoke all on table eng.workspaces from public, anon, authenticated;

create table eng.workspace_members (
  id uuid primary key,
  workspace_id uuid not null references workspaces(id),
  principal_id uuid not null references principals(id),
  role text not null,
  revoked_at timestamptz,
  unique (workspace_id, id),
  created_at timestamptz not null default now()
);

alter table eng.workspace_members enable row level security;

alter table eng.workspace_members force row level security;

revoke all on table eng.workspace_members from public, anon, authenticated;

-- repo_ref is nullable at project creation (repository import is a separately authorized step); tasks requiring repository access check repo_ref IS NOT NULL.
create table eng.projects (
  id uuid primary key,
  workspace_id uuid not null references workspaces(id),
  name text not null,
  repo_ref text check (repo_ref is null or length(btrim(repo_ref)) > 0),
  revision bigint not null default 0 check (revision >= 0),
  unique (workspace_id, id),
  created_at timestamptz not null default now()
);

alter table eng.projects enable row level security;

alter table eng.projects force row level security;

revoke all on table eng.projects from public, anon, authenticated;

create table eng.project_members (
  id uuid primary key,
  project_id uuid not null references projects(id),
  principal_id uuid not null references principals(id),
  permission text not null,
  revoked_at timestamptz,
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.project_members enable row level security;

alter table eng.project_members force row level security;

revoke all on table eng.project_members from public, anon, authenticated;

-- Never DELETE lease rows; transfers update device_id/expires_at and strictly increment epoch via CAS to preserve fencing.
create table eng.runner_leases (
  id uuid primary key,
  project_id uuid not null references projects(id),
  device_id uuid not null references devices(id),
  epoch bigint not null check (epoch > 0),
  expires_at timestamptz not null,
  check (expires_at > created_at),
  unique (project_id),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.runner_leases enable row level security;

alter table eng.runner_leases force row level security;

revoke all on table eng.runner_leases from public, anon, authenticated;

-- Links each agent to its registered local principal (actor_kind = 'agent') so runs, revision_authors and reviews share verifiable identity.
create table eng.agents (
  id uuid primary key,
  project_id uuid not null references projects(id),
  principal_id uuid not null unique,
  actor_kind text not null default 'agent' check (actor_kind = 'agent'),
  role text not null check (role in ('pm','tech_lead','ux_ui','frontend','backend','qa','specialist')),
  model_ref text not null,
  config jsonb not null default '{}'::jsonb check (jsonb_typeof(config) = 'object'),
  foreign key (principal_id, actor_kind) references principals(id, actor_kind),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.agents enable row level security;

alter table eng.agents force row level security;

revoke all on table eng.agents from public, anon, authenticated;

create table eng.tasks (
  id uuid primary key,
  project_id uuid not null references projects(id),
  requirement text not null,
  control_mode text not null default 'copilot' check (control_mode in ('autopilot','copilot','manual')),
  state text not null check (state in ('blocked','cancel_requested','cancelled','changes_requested','completed','discovery','draft','failed','implementing','in_review','pause_requested','paused','planned','queued','ready_for_delivery','verifying')),
  cancel_intent boolean not null default false,
  resume_target_state text check (resume_target_state is null or resume_target_state in ('discovery','planned','queued','verifying','in_review','changes_requested','ready_for_delivery')),
  pause_or_block_reason text,
  repair_count integer not null default 0 check (repair_count >= 0),
  revision bigint not null default 0 check (revision >= 0),
  source_digest text,
  state_version bigint not null default 0 check (state_version >= 0),
  workflow_version integer not null default 1 check (workflow_version > 0),
  acceptance jsonb not null default '{}'::jsonb check (jsonb_typeof(acceptance) = 'object'),
  check (state not in ('pause_requested','paused') or (resume_target_state is not null and not cancel_intent)),
  check (state <> 'blocked' or (cancel_intent and resume_target_state is null) or (not cancel_intent and resume_target_state is not null)),
  check (state not in ('verifying','in_review','ready_for_delivery','completed') or (revision > 0 and source_digest is not null)),
  unique (project_id, id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table eng.tasks enable row level security;

alter table eng.tasks force row level security;

revoke all on table eng.tasks from public, anon, authenticated;

create table eng.task_dependencies (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  depends_on uuid not null,
  foreign key (project_id, task_id) references tasks(project_id, id),
  foreign key (project_id, depends_on) references tasks(project_id, id),
  unique (task_id, depends_on),
  check (task_id <> depends_on),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.task_dependencies enable row level security;

alter table eng.task_dependencies force row level security;

revoke all on table eng.task_dependencies from public, anon, authenticated;

create table eng.runs (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  agent_id uuid not null,
  state text not null check (state in ('queued','starting','running','waiting','retry_scheduled','recovering','stopping','succeeded','failed','cancelled','uncertain')),
  attempt integer not null check (attempt > 0),
  lease_epoch bigint not null check (lease_epoch > 0),
  revision bigint not null check (revision >= 0),
  foreign key (project_id, task_id) references tasks(project_id, id),
  foreign key (project_id, agent_id) references agents(project_id, id),
  unique (task_id, agent_id, attempt),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.runs enable row level security;

alter table eng.runs force row level security;

revoke all on table eng.runs from public, anon, authenticated;

create table eng.checkpoints (
  id uuid primary key,
  project_id uuid not null references projects(id),
  run_id uuid not null,
  revision bigint not null check (revision >= 0),
  artifact_ref text not null,
  artifact_digest text not null,
  state jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object'),
  foreign key (project_id, run_id) references runs(project_id, id),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.checkpoints enable row level security;

alter table eng.checkpoints force row level security;

revoke all on table eng.checkpoints from public, anon, authenticated;

create table eng.evidence (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  revision bigint not null check (revision >= 0),
  kind text not null,
  artifact_ref text not null,
  digest text not null,
  passed boolean not null,
  foreign key (project_id, task_id) references tasks(project_id, id),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.evidence enable row level security;

alter table eng.evidence force row level security;

revoke all on table eng.evidence from public, anon, authenticated;

-- Defense-in-depth Phase 01 constraint trigger prevent_self_review must reject inserts/updates where reviewer_id is present in revision_authors for (project_id, task_id, revision).
create table eng.reviews (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  reviewer_id uuid not null references principals(id),
  revision bigint not null check (revision >= 0),
  source_digest text not null,
  evidence_digest text not null,
  outcome text not null check (outcome in ('approved','changes_requested')),
  findings jsonb not null default '{}'::jsonb check (jsonb_typeof(findings) = 'object'),
  foreign key (project_id, task_id) references tasks(project_id, id),
  unique (project_id, id),
  unique (project_id, task_id, revision, id, outcome),
  created_at timestamptz not null default now()
);

alter table eng.reviews enable row level security;

alter table eng.reviews force row level security;

revoke all on table eng.reviews from public, anon, authenticated;

-- Approval may occur at revision = 0 (e.g. discovery/plan approval before first source revision); service verifies task_revisions existence when revision > 0.
create table eng.approvals (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  approver_id uuid references principals(id),
  action_digest text not null,
  revision bigint not null check (revision >= 0),
  state text not null check (state in ('pending','approved','rejected','expired','revoked')),
  expires_at timestamptz not null,
  check (expires_at > created_at),
  foreign key (project_id, task_id) references tasks(project_id, id),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.approvals enable row level security;

alter table eng.approvals force row level security;

revoke all on table eng.approvals from public, anon, authenticated;

create table eng.memory (
  id uuid primary key,
  project_id uuid not null references projects(id),
  agent_id uuid,
  scope text not null check (scope in ('shared','individual')),
  trust_tier text not null check (trust_tier in ('verified_fact','agent_note','task_context')),
  superseded_by uuid,
  deleted_at timestamptz,
  provenance jsonb not null default '{}'::jsonb check (jsonb_typeof(provenance) = 'object'),
  content text not null,
  foreign key (project_id, agent_id) references agents(project_id, id),
  check ((scope = 'individual') = (agent_id is not null)),
  check (superseded_by is null or superseded_by <> id),
  unique (project_id, id),
  foreign key (project_id, superseded_by) references memory(project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.memory enable row level security;

alter table eng.memory force row level security;

revoke all on table eng.memory from public, anon, authenticated;

create table eng.tool_grants (
  id uuid primary key,
  project_id uuid not null references projects(id),
  agent_id uuid not null,
  action text not null,
  scope jsonb not null default '{}'::jsonb check (jsonb_typeof(scope) = 'object'),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > created_at),
  foreign key (project_id, agent_id) references agents(project_id, id),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.tool_grants enable row level security;

alter table eng.tool_grants force row level security;

revoke all on table eng.tool_grants from public, anon, authenticated;

create table eng.command_journal (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  principal_id uuid not null references principals(id),
  idempotency_key text not null,
  action text not null,
  request_digest text not null,
  revision bigint not null check (revision >= 0),
  lease_epoch bigint not null check (lease_epoch > 0),
  state text not null check (state in ('accepted','running','succeeded','failed','uncertain','cancelled')),
  expires_at timestamptz not null,
  receipt jsonb not null default '{}'::jsonb check (jsonb_typeof(receipt) = 'object'),
  check (expires_at > created_at),
  foreign key (project_id, task_id) references tasks(project_id, id),
  unique (project_id, principal_id, action, idempotency_key),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.command_journal enable row level security;

alter table eng.command_journal force row level security;

revoke all on table eng.command_journal from public, anon, authenticated;

create table eng.idempotency_keys (
  id uuid primary key,
  scope_id uuid not null,
  principal_id uuid not null references principals(id),
  operation text not null,
  idempotency_key text not null,
  request_digest text not null,
  state text not null check (state in ('in_flight','completed','failed')),
  status_code integer check (status_code is null or (status_code between 100 and 599)),
  response_body jsonb check (response_body is null or jsonb_typeof(response_body) = 'object'),
  expires_at timestamptz not null,
  check (expires_at > created_at),
  unique (scope_id, principal_id, operation, idempotency_key),
  created_at timestamptz not null default now()
);

alter table eng.idempotency_keys enable row level security;

alter table eng.idempotency_keys force row level security;

revoke all on table eng.idempotency_keys from public, anon, authenticated;

-- Append-only local engineering audit log; revoke UPDATE/DELETE from runtime roles.
create table eng.audit_events (
  id uuid primary key,
  project_id uuid not null references projects(id),
  actor_ref text not null,
  action text not null,
  correlation_id uuid not null,
  safe_details jsonb not null default '{}'::jsonb check (jsonb_typeof(safe_details) = 'object'),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.audit_events enable row level security;

alter table eng.audit_events force row level security;

revoke all on table eng.audit_events from public, anon, authenticated;

create table eng.deliveries (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  revision bigint not null check (revision >= 0),
  review_id uuid not null,
  review_outcome text not null default 'approved' check (review_outcome = 'approved'),
  manifest_digest text not null,
  foreign key (project_id, task_id) references tasks(project_id, id),
  unique (task_id, revision),
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table eng.deliveries enable row level security;

alter table eng.deliveries force row level security;

revoke all on table eng.deliveries from public, anon, authenticated;

create table eng.outbox (
  id uuid primary key,
  stream_position bigint generated always as identity unique,
  commit_xid xid8 not null default pg_current_xact_id(),
  scope_id uuid not null,
  aggregate_id uuid not null,
  sequence bigint not null check (sequence >= 0),
  authority_epoch bigint not null check (authority_epoch > 0),
  event_type text not null,
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  payload_digest text not null,
  retry_count integer not null default 0 check (retry_count >= 0),
  next_attempt_at timestamptz,
  published_at timestamptz,
  unique (scope_id, aggregate_id, authority_epoch, sequence),
  created_at timestamptz not null default now()
);

alter table eng.outbox enable row level security;

alter table eng.outbox force row level security;

revoke all on table eng.outbox from public, anon, authenticated;

create table eng.inbox_dedup (
  id uuid primary key,
  scope_id uuid not null,
  event_id uuid not null,
  authority_epoch bigint not null check (authority_epoch > 0),
  sequence bigint not null check (sequence >= 0),
  event_digest text not null,
  received_at timestamptz not null default now(),
  unique (scope_id, event_id),
  created_at timestamptz not null default now()
);

alter table eng.inbox_dedup enable row level security;

alter table eng.inbox_dedup force row level security;

revoke all on table eng.inbox_dedup from public, anon, authenticated;

-- Proposed immutable source revision, base commit SHA (to detect stale-base merges) and author records. Actor principals (human, agent, service) are registered by trusted local identity service.
create table eng.task_revisions (
  id uuid primary key,
  project_id uuid not null references projects(id),
  task_id uuid not null,
  revision bigint not null check (revision >= 0),
  base_commit_sha text not null check (length(btrim(base_commit_sha)) between 40 and 64),
  source_digest text not null,
  created_at timestamptz not null default now(),
  unique (project_id, task_id, revision),
  unique (project_id, task_id, revision, source_digest),
  unique (project_id, id),
  foreign key (project_id, task_id) references tasks(project_id, id)
);

alter table eng.task_revisions enable row level security;

alter table eng.task_revisions force row level security;

revoke all on table eng.task_revisions from public, anon, authenticated;

create table eng.revision_authors (
  id uuid primary key,
  project_id uuid not null,
  revision_id uuid not null,
  principal_id uuid not null references principals(id),
  created_at timestamptz not null default now(),
  unique (revision_id, principal_id),
  foreign key (project_id, revision_id) references task_revisions(project_id, id)
);

alter table eng.revision_authors enable row level security;

alter table eng.revision_authors force row level security;

revoke all on table eng.revision_authors from public, anon, authenticated;

-- Reviewed revisions must exist with matching immutable source_digest; deliveries must reference an approved review for the exact revision.
alter table eng.reviews add foreign key (project_id, task_id, revision, source_digest) references task_revisions(project_id, task_id, revision, source_digest);

alter table eng.evidence add foreign key (project_id, task_id, revision) references task_revisions(project_id, task_id, revision);

alter table eng.deliveries add foreign key (project_id, task_id, revision) references task_revisions(project_id, task_id, revision);

alter table eng.deliveries add foreign key (project_id, task_id, revision, review_id, review_outcome) references reviews(project_id, task_id, revision, id, outcome);

create unique index workspace_members_active_uidx on eng.workspace_members (workspace_id, principal_id) where revoked_at is null;

create unique index project_members_active_uidx on eng.project_members (project_id, principal_id, permission) where revoked_at is null;

create index workspace_members_scope_created_idx on eng.workspace_members (workspace_id, created_at, id);

create index projects_scope_created_idx on eng.projects (workspace_id, created_at, id);

create index project_members_scope_created_idx on eng.project_members (project_id, created_at, id);

create index agents_scope_created_idx on eng.agents (project_id, created_at, id);

create index tasks_scope_created_idx on eng.tasks (project_id, created_at, id);

create index task_dependencies_scope_created_idx on eng.task_dependencies (project_id, created_at, id);

create index runs_scope_created_idx on eng.runs (project_id, created_at, id);

create index checkpoints_scope_created_idx on eng.checkpoints (project_id, created_at, id);

create index evidence_scope_created_idx on eng.evidence (project_id, created_at, id);

create index reviews_scope_created_idx on eng.reviews (project_id, created_at, id);

create index approvals_scope_created_idx on eng.approvals (project_id, created_at, id);

create index memory_scope_created_idx on eng.memory (project_id, created_at, id);

create index memory_active_scope_idx on eng.memory (project_id, trust_tier, created_at, id) where deleted_at is null;

create index tool_grants_scope_created_idx on eng.tool_grants (project_id, created_at, id);

create index command_journal_scope_created_idx on eng.command_journal (project_id, created_at, id);

create index eng_idempotency_keys_scope_created_idx on eng.idempotency_keys (scope_id, created_at, id);

create index eng_idempotency_keys_expires_idx on eng.idempotency_keys (expires_at);

create index audit_events_scope_created_idx on eng.audit_events (project_id, created_at, id);

create index deliveries_scope_created_idx on eng.deliveries (project_id, created_at, id);

create index outbox_scope_created_idx on eng.outbox (scope_id, created_at, id);

create index eng_outbox_scope_stream_idx on eng.outbox (scope_id, stream_position);

create index eng_outbox_unpublished_idx on eng.outbox (stream_position) where published_at is null;

create index inbox_dedup_scope_created_idx on eng.inbox_dedup (scope_id, created_at, id);

create index task_revisions_scope_created_idx on eng.task_revisions (project_id, task_id, created_at, id);

create index revision_authors_revision_idx on eng.revision_authors (project_id, revision_id);

create index revision_authors_principal_idx on eng.revision_authors (project_id, principal_id);

commit;
