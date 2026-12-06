-- P01-02 Custom SQL Migration: Local device trust, runner leases, tasks, runs, checkpoints & command journal RLS
-- Layered on top of 001_p01_01_rls_and_roles.sql.
-- Enforces: never DELETE eng.runner_leases, scoped device grants, and fail-closed project isolation.

begin;

-- Minimal grants for P01-02 tables (explicitly NO DELETE on runner_leases or command_journal)
grant select, insert, update on table eng.devices to agentic_runtime;
grant select, insert, update on table eng.runner_leases to agentic_runtime;
revoke delete on table eng.runner_leases from agentic_runtime;

grant select, insert on table eng.agents to agentic_runtime;
grant select, insert, update on table eng.tasks to agentic_runtime;
grant select, insert, update on table eng.runs to agentic_runtime;
grant select, insert on table eng.checkpoints to agentic_runtime;
grant select, insert, update on table eng.command_journal to agentic_runtime;
revoke delete on table eng.command_journal from agentic_runtime;

-- Allow runtime to register agent principals owned by authorized local runner actions
drop policy if exists principals_self_insert on eng.principals;
create policy principals_actor_insert on eng.principals
  for insert to agentic_runtime
  with check (
    (id = eng.current_principal_id() and issuer = eng.current_issuer() and actor_kind = 'human')
    or (eng.current_principal_id() is not null and issuer = eng.current_issuer() and actor_kind = 'agent')
  );

-- Devices: strictly scoped to own principal
create policy devices_self_select on eng.devices
  for select to agentic_runtime
  using (principal_id = eng.current_principal_id());

create policy devices_self_insert on eng.devices
  for insert to agentic_runtime
  with check (principal_id = eng.current_principal_id());

create policy devices_self_update on eng.devices
  for update to agentic_runtime
  using (principal_id = eng.current_principal_id())
  with check (principal_id = eng.current_principal_id());

-- Runner leases: read by active project member or workspace owner; write/transfer strictly by workspace owner
create policy runner_leases_member_select on eng.runner_leases
  for select to agentic_runtime
  using (
    eng.is_active_project_member(project_id)
    or eng.is_project_workspace_owner(project_id)
  );

create policy runner_leases_owner_insert on eng.runner_leases
  for insert to agentic_runtime
  with check (eng.is_project_workspace_owner(project_id));

create policy runner_leases_owner_update on eng.runner_leases
  for update to agentic_runtime
  using (eng.is_project_workspace_owner(project_id))
  with check (eng.is_project_workspace_owner(project_id));

-- Agents, Tasks, Runs, Checkpoints, Command Journal: scoped to active project members / workspace owners
create policy agents_member_select on eng.agents
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy agents_owner_insert on eng.agents
  for insert to agentic_runtime
  with check (eng.is_project_workspace_owner(project_id));

create policy tasks_member_select on eng.tasks
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy tasks_member_insert on eng.tasks
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy tasks_member_update on eng.tasks
  for update to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy runs_member_select on eng.runs
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy runs_member_insert on eng.runs
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy runs_member_update on eng.runs
  for update to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy checkpoints_member_select on eng.checkpoints
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy checkpoints_member_insert on eng.checkpoints
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy command_journal_member_select on eng.command_journal
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy command_journal_member_insert on eng.command_journal
  for insert to agentic_runtime
  with check (
    principal_id = eng.current_principal_id()
    and (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  );

create policy command_journal_member_update on eng.command_journal
  for update to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

commit;
