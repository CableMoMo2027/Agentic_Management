# Transition and completion guards

**Status:** V2.2 proposed implementation design; confirmed policies are identified by Decision IDs 012, 019, 064, 065, 069. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

All state mutations require authenticated actor, permission, current revision, current policy and valid local runner lease/epoch where applicable; compare-and-set `tasks.state_version` and write audit/outbox atomically. Reject unknown transitions. Cancellation/revocation has priority over pending work: any `cancel` transition persists `cancel_intent = true` and clears `resume_target_state = NULL` so a task entering `blocked` via `stop_uncertain` can never be resumed into active execution (only re-cancelled via `cancel_requested -> cancelled` or terminated via `blocked -> failed`). Transition table below matches [lifecycle.json](../../contracts/schemas/lifecycle.json) 1-to-1 and is a proposed complete task-level baseline, not executable code. Run transitions in `lifecycle.json` also require typed events, verified effects and current lease; uncertain runs cannot restart until reconciled, and `recovering` may resolve to `succeeded` when reconciliation proves the prior effect completed. Approval decisions require permitted approver and current action digest; expiry/revocation invalidates subsequent effect authorization. Agent activity is read-only projection.

| From | To | Event | Additional guard |
|---|---|---|---|
| draft | discovery | start_discovery | scope_authorized |
| draft | cancelled | cancel | authorized_stop_no_active_run |
| discovery | planned | plan_accepted | requirements_acceptance_dag |
| planned | queued | enqueue | plan_valid |
| queued | implementing | start | deps_resources_lease |
| implementing | verifying | submit_revision | revision_artifact |
| verifying | verifying | revision_changed | invalidate_evidence |
| verifying | in_review | qa_pass | actual_qa_current_revision |
| verifying | changes_requested | qa_fail | findings_recorded |
| in_review | changes_requested | review_rejected | findings_recorded |
| changes_requested | queued | repair | budget_and_scope |
| in_review | ready_for_delivery | review_approved | independent_review_current_evidence |
| ready_for_delivery | completed | deliver | all_gates_current |
| ready_for_delivery | changes_requested | delivery_rejected | findings_recorded |
| ready_for_delivery | verifying | revision_changed | invalidate_evidence |
| in_review | verifying | revision_changed | invalidate_evidence |
| pause_requested | paused | quiesced | verified_stop_or_safe_checkpoint |
| cancel_requested | cancelled | stopped | verified_process_stop |
| cancel_requested | blocked | stop_uncertain | record_uncertain_effect |
| pause_requested | blocked | pause_uncertain | record_uncertain_effect |
| paused | discovery | resume_to_discovery | resume_target_matches_and_checkpoint_revalidated |
| paused | planned | resume_to_planned | resume_target_matches_and_checkpoint_revalidated |
| paused | queued | resume_to_queued | resume_target_matches_and_checkpoint_revalidated |
| paused | verifying | resume_to_verifying | resume_target_matches_or_evidence_invalidated |
| paused | in_review | resume_to_in_review | resume_target_matches_and_digest_unchanged |
| paused | changes_requested | resume_to_changes_requested | resume_target_matches_and_checkpoint_revalidated |
| paused | ready_for_delivery | resume_to_ready_for_delivery | resume_target_matches_and_gates_unchanged |
| blocked | discovery | unblock_to_discovery | resume_target_matches_and_reconciled |
| blocked | planned | unblock_to_planned | resume_target_matches_and_reconciled |
| blocked | queued | unblock_to_queued | resume_target_matches_and_reconciled |
| blocked | verifying | unblock_to_verifying | resume_target_matches_or_evidence_invalidated |
| blocked | in_review | unblock_to_in_review | resume_target_matches_and_digest_unchanged |
| blocked | changes_requested | unblock_to_changes_requested | resume_target_matches_and_reconciled |
| blocked | ready_for_delivery | unblock_to_ready_for_delivery | resume_target_matches_and_gates_unchanged |
| discovery | blocked | block | reason_and_resume_target_recorded |
| discovery | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| discovery | cancel_requested | cancel | authorized_stop_request |
| discovery | failed | fail | terminal_failure_verified |
| planned | blocked | block | reason_and_resume_target_recorded |
| planned | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| planned | cancel_requested | cancel | authorized_stop_request |
| planned | failed | fail | terminal_failure_verified |
| queued | blocked | block | reason_and_resume_target_recorded |
| queued | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| queued | cancel_requested | cancel | authorized_stop_request |
| queued | failed | fail | terminal_failure_verified |
| implementing | blocked | block | reason_and_resume_target_recorded |
| implementing | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| implementing | cancel_requested | cancel | authorized_stop_request |
| implementing | failed | fail | terminal_failure_verified |
| verifying | blocked | block | reason_and_resume_target_recorded |
| verifying | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| verifying | cancel_requested | cancel | authorized_stop_request |
| verifying | failed | fail | terminal_failure_verified |
| in_review | blocked | block | reason_and_resume_target_recorded |
| in_review | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| in_review | cancel_requested | cancel | authorized_stop_request |
| in_review | failed | fail | terminal_failure_verified |
| changes_requested | blocked | block | reason_and_resume_target_recorded |
| changes_requested | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| changes_requested | cancel_requested | cancel | authorized_stop_request |
| changes_requested | failed | fail | terminal_failure_verified |
| ready_for_delivery | blocked | block | reason_and_resume_target_recorded |
| ready_for_delivery | pause_requested | pause | authorized_stop_and_resume_target_recorded |
| ready_for_delivery | cancel_requested | cancel | authorized_stop_request |
| ready_for_delivery | failed | fail | terminal_failure_verified |
| paused | cancel_requested | cancel | authorized_stop_request |
| paused | failed | fail | terminal_failure_verified |
| blocked | cancel_requested | cancel | authorized_stop_request |
| blocked | failed | fail | terminal_failure_verified |
| pause_requested | cancel_requested | cancel | authorized_stop_request |
| pause_requested | failed | fail | terminal_failure_verified |

### Guard semantics
- `requirements_acceptance_dag`: requirement baseline, testable acceptance, no cycle; `deps_resources_lease`: all prerequisites verified (completed and integrated into task base), non-null repository reference where required, resource admission and current lease; `revision_artifact`: immutable integrated revision/diff, `base_commit_sha` and artifact references persisted in `eng.task_revisions`.
- `actual_qa_current_revision`: required real checks passed, evidence hashes bound to revision; `independent_review_current_evidence`: reviewer is not author (`reviewer_id` not in `revision_authors`), actual diff reviewed, no blocking findings, approved evidence digest. `all_gates_current`: both previous guards, applicable security and human action approvals, no changed revision or revoked grant, **`task_revisions.base_commit_sha` matches current target branch HEAD (or integrated merge commit equals reviewed `source_digest`; any base branch advancement triggers new revision + `revision_changed -> verifying` to prevent stale-base semantic merge bugs)**, and final artifact manifest matches. Persist delivery transaction before notifying Owner. No override by UI/model.
- `invalidate_evidence`: invalidate affected QA/review/approval records before re-verification (including when source changes mid-verification or target branch HEAD advances). `budget_and_scope`: approved time/token/cost budget and persisted `tasks.repair_count` limit remain, increment `repair_count` atomically, no bypass of tests/security.
- `reason_and_resume_target_recorded` / `authorized_stop_and_resume_target_recorded`: verify `cancel_intent = false`, persist sanitized reason and allowed `resume_target_state` according to `resumeTargetPolicy` in `lifecycle.json` (`implementing` maps to `queued`; all other resumable states map to themselves) and stop scheduling immediately.
- `resume_target_matches_and_checkpoint_revalidated` / `resume_target_matches_and_reconciled`: verify **`cancel_intent = false`**, destination equals persisted `resume_target_state`, reconcile unfinished commands, revalidate current source, permissions, resources, lease and safe checkpoint; preserve user edits. Never allow `discovery`, `planned` or `changes_requested` to resume directly into `queued` (preventing bypass of `plan_accepted`, `plan_valid`, or `budget_and_scope`), and never allow a `cancel_intent = true` blocked task to unblock back into active execution.
- `resume_target_matches_or_evidence_invalidated`: verify `cancel_intent = false`; allows resuming directly to `verifying` when `resume_target_state = 'verifying'`, or falling back from `in_review`/`ready_for_delivery` to `verifying` after invalidating stale evidence when `source_digest` changed while paused/blocked.
- `resume_target_matches_and_digest_unchanged` / `resume_target_matches_and_gates_unchanged`: verify `cancel_intent = false`, destination equals `resume_target_state`, `source_digest` and `base_commit_sha` are unchanged, and prior QA/review/approval gates remain current and non-expired; otherwise force fallback to `verifying`.
- `authorized_stop_no_active_run`: confirm zero runs exist for the draft task, set `cancel_intent = true` and record cancellation audit without requiring process termination.
- `authorized_stop_request`: persist `cancel_intent = true`, clear `resume_target_state = NULL` and stop scheduling immediately.
- `verified_process_stop` / `verified_stop_or_safe_checkpoint`: no uncontrolled effects remain or mark uncertain/blocked; `terminal_failure_verified`: no live unaccounted effects; `findings_recorded` / `record_uncertain_effect`: sanitized audit plus safe next step.
- **Task DAG cascade:** when a prerequisite task reaches `failed` or `cancelled`, dependent tasks in `planned` or `queued` must be transitioned to `blocked` with reason `upstream_dependency_terminal` and their persisted `resume_target_state`.
- No automatic transition out of `completed`, `failed` or `cancelled`; explicit new task/attempt as appropriate. Avoid nested retry multiplication.

Use a separate monotonic `state_version` for atomic state transitions; source `revision` and evidence digest remain stable through review and delivery. Current runner epoch is checked separately.
