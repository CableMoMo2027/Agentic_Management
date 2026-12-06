-- P03-02 Custom SQL Migration: Least-privilege grants & fail-closed RLS for eng.memory.
-- Soft-delete and superseding chain only (NO DELETE grant to runtime role).
-- Layered on top of 005_p03_01_task_dependencies_rls.sql.

begin;

grant select, insert, update on table eng.memory to agentic_runtime;
revoke delete on table eng.memory from agentic_runtime;

create policy memory_member_select on eng.memory
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy memory_member_insert on eng.memory
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy memory_member_update on eng.memory
  for update to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

commit;
