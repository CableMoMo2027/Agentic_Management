begin;

grant update (repo_ref) on table eng.projects to agentic_runtime;

create policy projects_owner_repository_binding on eng.projects
  for update to agentic_runtime
  using (eng.is_workspace_owner(workspace_id) and repo_ref is null)
  with check (
    eng.is_workspace_owner(workspace_id)
    and repo_ref ~ '^local-runner://[0-9a-f-]{36}/[0-9a-f]{64}$'
  );

commit;
