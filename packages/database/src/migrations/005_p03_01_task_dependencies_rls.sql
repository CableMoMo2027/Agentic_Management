-- P03-01 Custom SQL Migration: Least-privilege grants & fail-closed RLS for eng.task_dependencies.
-- Layered on top of 004_p01_04_quality_gates_and_triggers.sql.

begin;

grant select, insert on table eng.task_dependencies to agentic_runtime;
revoke update, delete on table eng.task_dependencies from agentic_runtime;

create policy task_dependencies_member_select on eng.task_dependencies
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy task_dependencies_member_insert on eng.task_dependencies
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

commit;
