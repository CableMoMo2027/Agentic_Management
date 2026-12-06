-- PROPOSED, NOT EXECUTED. Review in isolated Supabase only.
-- No application runtime grants yet; all client access denied.

begin;

create schema collab;

set local search_path = collab, pg_catalog;

revoke all on schema collab from public, anon, authenticated;

create table collab.profiles (
  id uuid primary key,
  issuer text not null,
  subject text not null,
  display_name text not null,
  avatar jsonb not null default '{}'::jsonb check (jsonb_typeof(avatar) = 'object'),
  unique (issuer, subject),
  created_at timestamptz not null default now()
);

alter table collab.profiles enable row level security;

alter table collab.profiles force row level security;

revoke all on table collab.profiles from public, anon, authenticated;

-- host_id is an Office Host instance UUID (local or cloud); intentionally not FK-bound to runner_registry so cloud office-only mode remains valid.
create table collab.offices (
  id uuid primary key,
  owner_id uuid not null references profiles(id),
  host_id uuid not null,
  host_kind text not null default 'local' check (host_kind in ('local','cloud')),
  host_epoch bigint not null check (host_epoch > 0),
  layout jsonb not null default '{}'::jsonb check (jsonb_typeof(layout) = 'object'),
  revision bigint not null default 0 check (revision >= 0),
  created_at timestamptz not null default now()
);

alter table collab.offices enable row level security;

alter table collab.offices force row level security;

revoke all on table collab.offices from public, anon, authenticated;

-- Supports confirmed built-in roles (owner, admin, member, guest) plus custom per-office roles (Decision 028).
create table collab.office_roles (
  id uuid primary key,
  office_id uuid not null references offices(id),
  role_key text not null check (length(btrim(role_key)) between 1 and 64),
  display_name text not null,
  is_builtin boolean not null default false,
  permissions jsonb not null default '{}'::jsonb check (jsonb_typeof(permissions) = 'object'),
  unique (office_id, role_key),
  unique (office_id, id),
  created_at timestamptz not null default now()
);

alter table collab.office_roles enable row level security;

alter table collab.office_roles force row level security;

revoke all on table collab.office_roles from public, anon, authenticated;

-- Retains full unique (office_id, profile_id) because room_grants and messages reference it via composite FK (PostgreSQL cannot target a partial unique index from an FK).
-- RLS and services MUST require status = 'admitted' AND revoked_at IS NULL before granting office access. Re-admission clears revoked_at and writes to collab.audit_events.
create table collab.office_memberships (
  id uuid primary key,
  office_id uuid not null references offices(id),
  profile_id uuid not null references profiles(id),
  role_key text not null,
  status text not null default 'admitted' check (status in ('pending','admitted')),
  admitted_at timestamptz,
  revoked_at timestamptz,
  foreign key (office_id, role_key) references office_roles(office_id, role_key),
  check ((status = 'admitted') = (admitted_at is not null)),
  unique (office_id, profile_id),
  unique (office_id, id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table collab.office_memberships enable row level security;

alter table collab.office_memberships force row level security;

revoke all on table collab.office_memberships from public, anon, authenticated;

-- Redeem atomically via UPDATE ... SET uses = uses + 1 WHERE token_digest = $1 AND revoked_at IS NULL AND expires_at > now() AND uses < max_uses RETURNING *.
create table collab.invites (
  id uuid primary key,
  office_id uuid not null references offices(id),
  created_by uuid not null references profiles(id),
  granted_role_key text not null,
  requires_approval boolean not null default false,
  token_digest text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  max_uses integer not null check (max_uses > 0),
  uses integer not null default 0 check (uses >= 0 and uses <= max_uses),
  foreign key (office_id, granted_role_key) references office_roles(office_id, role_key),
  check (expires_at > created_at),
  unique (office_id, id),
  created_at timestamptz not null default now()
);

alter table collab.invites enable row level security;

alter table collab.invites force row level security;

revoke all on table collab.invites from public, anon, authenticated;

create table collab.rooms (
  id uuid primary key,
  office_id uuid not null references offices(id),
  name text not null,
  zone_policy jsonb not null default '{}'::jsonb check (jsonb_typeof(zone_policy) = 'object'),
  unique (office_id, id),
  created_at timestamptz not null default now()
);

alter table collab.rooms enable row level security;

alter table collab.rooms force row level security;

revoke all on table collab.rooms from public, anon, authenticated;

create table collab.room_grants (
  id uuid primary key,
  office_id uuid not null references offices(id),
  room_id uuid not null,
  profile_id uuid not null,
  revoked_at timestamptz,
  foreign key (office_id, room_id) references rooms(office_id, id),
  foreign key (office_id, profile_id) references office_memberships(office_id, profile_id),
  unique (office_id, id),
  created_at timestamptz not null default now()
);

alter table collab.room_grants enable row level security;

alter table collab.room_grants force row level security;

revoke all on table collab.room_grants from public, anon, authenticated;

create table collab.messages (
  id uuid primary key,
  office_id uuid not null references offices(id),
  room_id uuid,
  sender_id uuid not null,
  recipient_id uuid,
  body text not null check (length(body) between 1 and 16000),
  foreign key (office_id, room_id) references rooms(office_id, id),
  foreign key (office_id, sender_id) references office_memberships(office_id, profile_id),
  foreign key (office_id, recipient_id) references office_memberships(office_id, profile_id),
  check ((room_id is null) <> (recipient_id is null)),
  check (recipient_id is null or recipient_id <> sender_id),
  unique (office_id, id),
  created_at timestamptz not null default now()
);

alter table collab.messages enable row level security;

alter table collab.messages force row level security;

revoke all on table collab.messages from public, anon, authenticated;

create table collab.notifications (
  id uuid primary key,
  recipient_id uuid not null references profiles(id),
  kind text not null,
  safe_summary text not null,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

alter table collab.notifications enable row level security;

alter table collab.notifications force row level security;

revoke all on table collab.notifications from public, anon, authenticated;

create table collab.runner_registry (
  id uuid primary key,
  device_id uuid not null unique,
  public_label text not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

alter table collab.runner_registry enable row level security;

alter table collab.runner_registry force row level security;

revoke all on table collab.runner_registry from public, anon, authenticated;

create table collab.shared_projects (
  id uuid primary key,
  display_name text not null,
  runner_id uuid not null references runner_registry(id),
  authority_epoch bigint not null check (authority_epoch > 0),
  revision bigint not null check (revision >= 0),
  created_at timestamptz not null default now()
);

alter table collab.shared_projects enable row level security;

alter table collab.shared_projects force row level security;

revoke all on table collab.shared_projects from public, anon, authenticated;

create table collab.project_grants (
  id uuid primary key,
  project_id uuid not null references shared_projects(id),
  profile_id uuid not null references profiles(id),
  permission text not null,
  revoked_at timestamptz,
  unique (project_id, id),
  created_at timestamptz not null default now()
);

alter table collab.project_grants enable row level security;

alter table collab.project_grants force row level security;

revoke all on table collab.project_grants from public, anon, authenticated;

-- Upserts MUST enforce monotonic (authority_epoch, sequence) guard so stale out-of-order events never overwrite newer projections.
create table collab.status_projections (
  id uuid primary key,
  project_id uuid not null references shared_projects(id),
  aggregate_id uuid not null,
  sequence bigint not null check (sequence >= 0),
  authority_epoch bigint not null check (authority_epoch > 0),
  summary jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object'),
  unique (project_id, aggregate_id),
  unique (project_id, id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table collab.status_projections enable row level security;

alter table collab.status_projections force row level security;

revoke all on table collab.status_projections from public, anon, authenticated;

create table collab.idempotency_keys (
  id uuid primary key,
  scope_id uuid not null,
  principal_id uuid not null references profiles(id),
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

alter table collab.idempotency_keys enable row level security;

alter table collab.idempotency_keys force row level security;

revoke all on table collab.idempotency_keys from public, anon, authenticated;

-- Append-only collaboration audit log (membership grant/revoke/re-admission, invite redemption, project grant changes, host transfers). Revoke UPDATE/DELETE from runtime roles.
create table collab.audit_events (
  id uuid primary key,
  scope_id uuid not null,
  actor_ref text not null,
  action text not null,
  correlation_id uuid not null,
  safe_details jsonb not null default '{}'::jsonb check (jsonb_typeof(safe_details) = 'object'),
  unique (scope_id, id),
  created_at timestamptz not null default now()
);

alter table collab.audit_events enable row level security;

alter table collab.audit_events force row level security;

revoke all on table collab.audit_events from public, anon, authenticated;

create table collab.outbox (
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

alter table collab.outbox enable row level security;

alter table collab.outbox force row level security;

revoke all on table collab.outbox from public, anon, authenticated;

create table collab.inbox_dedup (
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

alter table collab.inbox_dedup enable row level security;

alter table collab.inbox_dedup force row level security;

revoke all on table collab.inbox_dedup from public, anon, authenticated;

create unique index room_grants_active_uidx on collab.room_grants (room_id, profile_id) where revoked_at is null;

create unique index project_grants_active_uidx on collab.project_grants (project_id, profile_id, permission) where revoked_at is null;

create index office_roles_scope_created_idx on collab.office_roles (office_id, created_at, id);

create index office_memberships_scope_created_idx on collab.office_memberships (office_id, created_at, id);

create index invites_scope_created_idx on collab.invites (office_id, created_at, id);

create index rooms_scope_created_idx on collab.rooms (office_id, created_at, id);

create index room_grants_scope_created_idx on collab.room_grants (office_id, created_at, id);

create index messages_scope_created_idx on collab.messages (office_id, created_at, id);

create index messages_room_created_idx on collab.messages (office_id, room_id, created_at, id) where room_id is not null;

create index messages_dm_participants_idx on collab.messages (office_id, least(sender_id, recipient_id), greatest(sender_id, recipient_id), created_at, id) where recipient_id is not null;

create index notifications_scope_created_idx on collab.notifications (recipient_id, created_at, id);

create index project_grants_scope_created_idx on collab.project_grants (project_id, created_at, id);

create index status_projections_scope_created_idx on collab.status_projections (project_id, created_at, id);

create index collab_idempotency_keys_scope_created_idx on collab.idempotency_keys (scope_id, created_at, id);

create index collab_idempotency_keys_expires_idx on collab.idempotency_keys (expires_at);

create index collab_audit_events_scope_created_idx on collab.audit_events (scope_id, created_at, id);

create index outbox_scope_created_idx on collab.outbox (scope_id, created_at, id);

create index collab_outbox_scope_stream_idx on collab.outbox (scope_id, stream_position);

create index collab_outbox_unpublished_idx on collab.outbox (stream_position) where published_at is null;

create index inbox_dedup_scope_created_idx on collab.inbox_dedup (scope_id, created_at, id);

commit;
