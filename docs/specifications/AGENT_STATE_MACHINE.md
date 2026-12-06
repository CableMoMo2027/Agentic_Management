# Hierarchical agent lifecycle

**Status:** V2.2 proposed implementation design; confirmed policies are identified by Decision IDs 006, 012, 019, 065, 069. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

Local orchestrator owns typed transitions, not models, adapters or UI. A task contains runs; task DAG prevents cycles; scheduling may parallelize independent tasks with resource admission. Distinct state machines: task lifecycle, run lifecycle, approval lifecycle, agent activity projection. Task pause/block/cancel status is explicit: persist `resume_target_state`, `cancel_intent`, `repair_count`, reason and revision on `eng.tasks` so resuming or unblocking **never bypasses** `planned` (`plan_accepted`/`plan_valid`) or `changes_requested` (`budget_and_scope`), falls back to `verifying` if `source_digest` or `base_commit_sha` changed while paused or blocked, and **never unblocks a task with `cancel_intent = true`** back into active execution after `stop_uncertain`. Owner may reject a delivery in `ready_for_delivery` via `delivery_rejected -> changes_requested`. When an upstream dependency transitions to `failed` or `cancelled`, dependent `planned`/`queued` tasks transition to `blocked` (`upstream_dependency_terminal`). `completed` is immutable for the delivered revision; new changes create a new task/revision requiring review. Machine state draft and `resumeTargetPolicy` in [lifecycle.json](../../contracts/schemas/lifecycle.json); guards in [transition table](TRANSITION_GUARDS.md).

```mermaid
stateDiagram-v2
 [*] --> draft
 draft --> discovery
 draft --> cancelled: no active run
 discovery --> planned
 planned --> queued
 queued --> implementing
 implementing --> verifying
 verifying --> verifying: revision_changed
 verifying --> in_review
 verifying --> changes_requested
 in_review --> changes_requested
 changes_requested --> queued: budget_and_scope
 in_review --> ready_for_delivery
 ready_for_delivery --> changes_requested: delivery_rejected
 ready_for_delivery --> completed: all_gates_current
 implementing --> blocked
 implementing --> pause_requested
 pause_requested --> paused
 pause_requested --> failed: terminal_failure_verified
 paused --> queued: resume_target=queued
 blocked --> queued: resume_target=queued & !cancel_intent
 blocked --> failed: terminal_failure_verified
 paused --> failed: terminal_failure_verified
 implementing --> cancel_requested: cancel_intent=true
 cancel_requested --> cancelled
 cancel_requested --> blocked: stop_uncertain (cancel_intent=true)
```
Diagram shows primary paths only; [TRANSITION_GUARDS.md](TRANSITION_GUARDS.md) and [lifecycle.json](../../contracts/schemas/lifecycle.json) enumerate all legal transitions and `resumeTargetPolicy`. `run.succeeded` means process work succeeded (including via `uncertain -> recovering -> succeeded` when crash reconciliation confirms completion), not QA or delivery. Agent activity (`idle`/`planning`/`coding`/`testing`/`reviewing`/`waiting`/`offline`/`error`) is derived from actual run/task events; `idle` does not imply task completion. Approval (`pending`/`approved`/`rejected`/`expired`/`revoked`) is independent of task. No self-approval; reviewers distinct from authors. Re-review changed integrated revision, moved base commit (`base_commit_sha`) and new evidence (including mid-verification edits via `verifying -> verifying`); never downgrade review to advisory. Owner inspection of partial work is allowed. Workflow version and state migration require reviewed transition compatibility. Keep original transition and review history; do not overwrite results.
