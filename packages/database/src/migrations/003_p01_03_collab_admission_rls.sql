-- P01-03 Custom SQL Migration: Shared cloud admission role & fail-closed RLS policies
-- Layered on top of database/cloud/001_collaboration.draft.sql.
-- Strictly separate NOLOGIN NOBYPASSRLS role `agentic_collab_runtime` (zero shared credentials with `eng`).
-- Enforces: office membership NEVER grants access to shared_projects or status_projections.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agentic_collab_runtime') then
    create role agentic_collab_runtime nologin nobypassrls nosuperuser nocreatedb nocreaterole noinherit;
  end if;
end
$$;

create or replace function collab.current_profile_id()
returns uuid
language sql
stable
set search_path = collab, pg_catalog
as $$
  select nullif(current_setting('app.profile_id', true), '')::uuid;
$$;

create or replace function collab.current_issuer()
returns text
language sql
stable
set search_path = collab, pg_catalog
as $$
  select nullif(current_setting('app.issuer', true), '');
$$;

-- Active project grant check (strictly from collab.project_grants; NEVER derived from collab.office_memberships)
create or replace function collab.has_active_project_grant(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = collab, pg_catalog
as $$
  select exists (
    select 1
    from collab.project_grants pg
    where pg.project_id = target_project_id
      and pg.profile_id = collab.current_profile_id()
      and pg.revoked_at is null
  );
$$;

create or replace function collab.can_publish_project_status(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = collab, pg_catalog
as $$
  select exists (
    select 1
    from collab.project_grants pg
    where pg.project_id = target_project_id
      and pg.profile_id = collab.current_profile_id()
      and pg.revoked_at is null
      and pg.permission in ('owner', 'runner_publisher')
  );
$$;

revoke all on function collab.current_profile_id() from public;
revoke all on function collab.current_issuer() from public;
revoke all on function collab.has_active_project_grant(uuid) from public;
revoke all on function collab.can_publish_project_status(uuid) from public;

grant usage on schema collab to agentic_collab_runtime;
grant execute on function collab.current_profile_id() to agentic_collab_runtime;
grant execute on function collab.current_issuer() to agentic_collab_runtime;
grant execute on function collab.has_active_project_grant(uuid) to agentic_collab_runtime;
grant execute on function collab.can_publish_project_status(uuid) to agentic_collab_runtime;

grant select, insert on table collab.profiles to agentic_collab_runtime;
grant select on table collab.runner_registry to agentic_collab_runtime;
grant select on table collab.shared_projects to agentic_collab_runtime;
grant select on table collab.project_grants to agentic_collab_runtime;
grant select, insert, update on table collab.status_projections to agentic_collab_runtime;
grant select, insert on table collab.audit_events to agentic_collab_runtime;
revoke update, delete on table collab.audit_events from agentic_collab_runtime;

-- RLS Policies (fail closed when app.profile_id is unset)
create policy collab_profiles_self_select on collab.profiles
  for select to agentic_collab_runtime
  using (id = collab.current_profile_id());

create policy collab_profiles_self_insert on collab.profiles
  for insert to agentic_collab_runtime
  with check (id = collab.current_profile_id() and issuer = collab.current_issuer());

create policy collab_runner_registry_granted_select on collab.runner_registry
  for select to agentic_collab_runtime
  using (
    revoked_at is null
    and exists (
      select 1
      from collab.shared_projects sp
      where sp.runner_id = id
        and collab.has_active_project_grant(sp.id)
    )
  );

create policy collab_shared_projects_grant_select on collab.shared_projects
  for select to agentic_collab_runtime
  using (collab.has_active_project_grant(id));

create policy collab_project_grants_self_select on collab.project_grants
  for select to agentic_collab_runtime
  using (profile_id = collab.current_profile_id());

create policy collab_status_projections_grant_select on collab.status_projections
  for select to agentic_collab_runtime
  using (collab.has_active_project_grant(project_id));

create policy collab_status_projections_publisher_insert on collab.status_projections
  for insert to agentic_collab_runtime
  with check (collab.can_publish_project_status(project_id));

create policy collab_status_projections_publisher_update on collab.status_projections
  for update to agentic_collab_runtime
  using (collab.can_publish_project_status(project_id))
  with check (collab.can_publish_project_status(project_id));

create policy collab_audit_events_select on collab.audit_events
  for select to agentic_collab_runtime
  using (collab.has_active_project_grant(scope_id));

create policy collab_audit_events_insert on collab.audit_events
  for insert to agentic_collab_runtime
  with check (collab.has_active_project_grant(scope_id));

commit;
