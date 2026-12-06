-- P01-01 Custom SQL Migration: Least-privilege runtime role & fail-closed RLS policies
-- Layered on top of database/local/001_engineering.draft.sql.
-- Runtime role `agentic_runtime` is strictly NOBYPASSRLS and separate from migration owner.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agentic_runtime') then
    create role agentic_runtime nologin nobypassrls nosuperuser nocreatedb nocreaterole noinherit;
  end if;
end
$$;

-- Fail-closed session context helpers (transaction-scoped via SET LOCAL)
create or replace function eng.current_principal_id()
returns uuid
language sql
stable
set search_path = eng, pg_catalog
as $$
  select nullif(current_setting('app.principal_id', true), '')::uuid;
$$;

create or replace function eng.current_issuer()
returns text
language sql
stable
set search_path = eng, pg_catalog
as $$
  select nullif(current_setting('app.issuer', true), '');
$$;

-- Non-recursive membership check helpers (SECURITY DEFINER with locked search_path)
create or replace function eng.is_workspace_owner(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = eng, pg_catalog
as $$
  select exists (
    select 1
    from eng.workspaces w
    where w.id = target_workspace_id
      and w.owner_id = eng.current_principal_id()
  );
$$;

create or replace function eng.is_active_workspace_member(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = eng, pg_catalog
as $$
  select exists (
    select 1
    from eng.workspace_members wm
    where wm.workspace_id = target_workspace_id
      and wm.principal_id = eng.current_principal_id()
      and wm.revoked_at is null
  );
$$;

create or replace function eng.is_active_project_member(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = eng, pg_catalog
as $$
  select exists (
    select 1
    from eng.project_members pm
    where pm.project_id = target_project_id
      and pm.principal_id = eng.current_principal_id()
      and pm.revoked_at is null
  );
$$;

create or replace function eng.is_project_workspace_owner(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = eng, pg_catalog
as $$
  select exists (
    select 1
    from eng.projects p
    join eng.workspaces w on w.id = p.workspace_id
    where p.id = target_project_id
      and w.owner_id = eng.current_principal_id()
  );
$$;

revoke all on function eng.current_principal_id() from public;
revoke all on function eng.current_issuer() from public;
revoke all on function eng.is_workspace_owner(uuid) from public;
revoke all on function eng.is_active_workspace_member(uuid) from public;
revoke all on function eng.is_active_project_member(uuid) from public;
revoke all on function eng.is_project_workspace_owner(uuid) from public;

grant usage on schema eng to agentic_runtime;
grant execute on function eng.current_principal_id() to agentic_runtime;
grant execute on function eng.current_issuer() to agentic_runtime;
grant execute on function eng.is_workspace_owner(uuid) to agentic_runtime;
grant execute on function eng.is_active_workspace_member(uuid) to agentic_runtime;
grant execute on function eng.is_active_project_member(uuid) to agentic_runtime;
grant execute on function eng.is_project_workspace_owner(uuid) to agentic_runtime;

-- Minimal table grants (never UPDATE/DELETE on append-only audit_events)
grant select, insert on table eng.principals to agentic_runtime;
grant select, insert on table eng.workspaces to agentic_runtime;
grant select, insert on table eng.workspace_members to agentic_runtime;
grant select, insert on table eng.projects to agentic_runtime;
grant select, insert on table eng.project_members to agentic_runtime;
grant select, insert, update on table eng.idempotency_keys to agentic_runtime;
grant select, insert on table eng.audit_events to agentic_runtime;
revoke update, delete on table eng.audit_events from agentic_runtime;

-- RLS Policies (fail closed when app.principal_id is unset)
create policy principals_self_select on eng.principals
  for select to agentic_runtime
  using (id = eng.current_principal_id());

create policy principals_self_insert on eng.principals
  for insert to agentic_runtime
  with check (
    id = eng.current_principal_id()
    and issuer = eng.current_issuer()
    and actor_kind = 'human'
  );

create policy workspaces_member_select on eng.workspaces
  for select to agentic_runtime
  using (
    owner_id = eng.current_principal_id()
    or eng.is_active_workspace_member(id)
  );

create policy workspaces_owner_insert on eng.workspaces
  for insert to agentic_runtime
  with check (owner_id = eng.current_principal_id());

create policy workspace_members_select on eng.workspace_members
  for select to agentic_runtime
  using (
    principal_id = eng.current_principal_id()
    or eng.is_workspace_owner(workspace_id)
  );

create policy workspace_members_owner_insert on eng.workspace_members
  for insert to agentic_runtime
  with check (eng.is_workspace_owner(workspace_id));

create policy projects_member_select on eng.projects
  for select to agentic_runtime
  using (
    eng.is_active_project_member(id)
    or eng.is_workspace_owner(workspace_id)
  );

create policy projects_workspace_owner_insert on eng.projects
  for insert to agentic_runtime
  with check (eng.is_workspace_owner(workspace_id));

create policy project_members_select on eng.project_members
  for select to agentic_runtime
  using (principal_id = eng.current_principal_id());

create policy project_members_owner_insert on eng.project_members
  for insert to agentic_runtime
  with check (eng.is_project_workspace_owner(project_id));

create policy idempotency_keys_self_select on eng.idempotency_keys
  for select to agentic_runtime
  using (principal_id = eng.current_principal_id());

create policy idempotency_keys_self_insert on eng.idempotency_keys
  for insert to agentic_runtime
  with check (principal_id = eng.current_principal_id());

create policy idempotency_keys_self_update on eng.idempotency_keys
  for update to agentic_runtime
  using (principal_id = eng.current_principal_id())
  with check (principal_id = eng.current_principal_id());

create policy audit_events_member_select on eng.audit_events
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id));

create policy audit_events_member_insert on eng.audit_events
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id));

commit;
