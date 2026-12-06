# Orchestration and recovery

**Status:** documentation baseline; binding scope comes from Decision Log. V2.1 canonical state machine, transition guards and recovery specifications supersede all V1.0 state sketches.

**Decision references:** 006, 010, 011, 012, 015, 016, 018, 019, 060, 065, 069. See [Decision Log](../../docs/decisions/decision-log.md).

## Canonical V2.1 specifications
- [AGENT_STATE_MACHINE](../specifications/AGENT_STATE_MACHINE.md) — hierarchical task, run, approval and agent-activity state machines
- [TRANSITION_GUARDS](../specifications/TRANSITION_GUARDS.md) — authoritative transition table, `resumeTargetPolicy` and completion guards
- [RECOVERY_PROTOCOL](../specifications/RECOVERY_PROTOCOL.md) — checkpoints, crash reconciliation and uncertain-effect handling
- [lifecycle.json](../../contracts/schemas/lifecycle.json) — machine-readable state graph

## Binding orchestration policies
- All state transitions are owned and persisted by the local orchestrator outside model, adapter or UI control. Terminal state `completed` can only be reached from `ready_for_delivery` after actual QA evidence, mandatory independent Tech Lead review (`reviewer != author`) and applicable human approvals on the current immutable revision.
- Control modes (Autopilot, Copilot, Manual) govern human approval thresholds only; all modes retain high-risk human approval, sandbox policy and mandatory Tech Lead sign-off. Default mode remains open.
- Schedule independent DAG nodes within adaptive resource limits; dependent nodes await verified prerequisite completion, and upstream terminal failures (`failed`/`cancelled`) block dependent tasks explicitly rather than stranding them in `queued`.
- Worktree per assignment; inspect dirty state, preserve unrelated user edits, detect conflicts and integrate only through authorized runner-brokered Git operations.
- Resume only on the same authorized runner or via explicit reassignment with epoch fencing; revalidate permissions, lease, checkpoint digest and repository state. Bounded retry with backoff and escalation; never blindly replay non-idempotent external actions.
