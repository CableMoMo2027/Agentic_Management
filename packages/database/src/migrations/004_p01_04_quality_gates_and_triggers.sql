-- P01-04 Custom SQL Migration: Mandatory independent Tech Lead review trigger (`prevent_self_review`)
-- plus least-privilege grants & fail-closed RLS for revisions, evidence, reviews, approvals, deliveries.
-- Layered on top of 002_p01_02_device_lease_rls.sql.

begin;

-- Defense-in-depth trigger: reviewer_id MUST NOT appear in eng.revision_authors for the same (project_id, task_id, revision)
create or replace function eng.prevent_self_review()
returns trigger
language plpgsql
security definer
set search_path = eng, pg_catalog
as $$
begin
  if exists (
    select 1
    from eng.task_revisions tr
    join eng.revision_authors ra
      on ra.project_id = tr.project_id
     and ra.revision_id = tr.id
    where tr.project_id = new.project_id
      and tr.task_id = new.task_id
      and tr.revision = new.revision
      and ra.principal_id = new.reviewer_id
  ) then
    raise exception 'SELF_REVIEW_FORBIDDEN: reviewer_id % cannot review a revision they authored', new.reviewer_id
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Symmetric guard: an existing reviewer for a revision cannot retroactively be added as an author
create or replace function eng.prevent_retroactive_self_review()
returns trigger
language plpgsql
security definer
set search_path = eng, pg_catalog
as $$
begin
  if exists (
    select 1
    from eng.task_revisions tr
    join eng.reviews r
      on r.project_id = tr.project_id
     and r.task_id = tr.task_id
     and r.revision = tr.revision
    where tr.project_id = new.project_id
      and tr.id = new.revision_id
      and r.reviewer_id = new.principal_id
  ) then
    raise exception 'SELF_REVIEW_FORBIDDEN: principal_id % already reviewed this revision', new.principal_id
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function eng.prevent_self_review() from public;
revoke all on function eng.prevent_retroactive_self_review() from public;

drop trigger if exists trg_prevent_self_review on eng.reviews;
create trigger trg_prevent_self_review
  before insert or update on eng.reviews
  for each row execute function eng.prevent_self_review();

drop trigger if exists trg_prevent_retroactive_self_review on eng.revision_authors;
create trigger trg_prevent_retroactive_self_review
  before insert or update on eng.revision_authors
  for each row execute function eng.prevent_retroactive_self_review();

-- Minimal grants on immutable governance/quality-gate tables (NO DELETE)
grant select, insert on table eng.task_revisions to agentic_runtime;
grant select, insert on table eng.revision_authors to agentic_runtime;
grant select, insert on table eng.evidence to agentic_runtime;
grant select, insert on table eng.reviews to agentic_runtime;
grant select, insert, update on table eng.approvals to agentic_runtime;
grant select, insert on table eng.deliveries to agentic_runtime;
grant select, insert, update on table eng.outbox to agentic_runtime;
grant select, insert on table eng.inbox_dedup to agentic_runtime;

revoke update, delete on table eng.task_revisions from agentic_runtime;
revoke update, delete on table eng.revision_authors from agentic_runtime;
revoke update, delete on table eng.evidence from agentic_runtime;
revoke update, delete on table eng.reviews from agentic_runtime;
revoke update, delete on table eng.deliveries from agentic_runtime;

-- Fail-closed project-scoped RLS policies
create policy task_revisions_member_select on eng.task_revisions
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy task_revisions_member_insert on eng.task_revisions
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy revision_authors_member_select on eng.revision_authors
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy revision_authors_member_insert on eng.revision_authors
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy evidence_member_select on eng.evidence
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy evidence_member_insert on eng.evidence
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy reviews_member_select on eng.reviews
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy reviews_member_insert on eng.reviews
  for insert to agentic_runtime
  with check (
    reviewer_id = eng.current_principal_id()
    and (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  );

create policy approvals_member_select on eng.approvals
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy approvals_member_insert on eng.approvals
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy approvals_member_update on eng.approvals
  for update to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id))
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy deliveries_member_select on eng.deliveries
  for select to agentic_runtime
  using (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

create policy deliveries_member_insert on eng.deliveries
  for insert to agentic_runtime
  with check (eng.is_active_project_member(project_id) or eng.is_project_workspace_owner(project_id));

commit;
