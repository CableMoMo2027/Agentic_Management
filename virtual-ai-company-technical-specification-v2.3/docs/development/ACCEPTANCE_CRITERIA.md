# MVP acceptance and test specifications

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 019, 052, 053, 054, 055, 056, 057, 059, 060. See [Decision Log](../../docs/decisions/decision-log.md).

All cases below are proposed test specifications derived from confirmed release scope; NOT_RUN. Required behavior and quality/security gates are binding, numeric targets pending owner agreement.

| ID | Scenario / procedure | Expected result / evidence |
|---|---|---|
| AC-01 | Create small full-stack web project through six-role workflow | runnable actual artifact + integrated diff + QA + Tech Lead sign-off |
| AC-02 | Import dirty existing repo; fix bug/add feature/refactor | unrelated edits preserved; regression evidence; reviewed integration |
| AC-03 | Change control mode; request high-risk action; attempt unreviewed delivery | policy denies bypass; signed reviewed revision + approval |
| AC-04 | Exercise OpenAI, Anthropic, Gemini, OpenRouter and local endpoint, then four adapters | actual authorized integration, cancellation/errors, capability/usage evidence |
| AC-05 | Attempt cross-workspace DB/API/event/runner access | denied and audited; no private leakage |
| AC-06 | Attempt sandbox escape/secret read; remove runtime | no forbidden access; fail closed; evidence |
| AC-07 | Kill/restart runner, duplicate command, change permissions | reconcile checkpoint, no blind replay, revoke/expire grants |
| AC-08 | Multi-user office join, invalid invite, movement, chat/DM, avatar/template | authoritative state, valid membership only, usable UI |
| AC-09 | Voice across open/private zones, unauthorized track access, share screen | private media inaccessible; explicit start/stop; no unauthorized recording |
| AC-10 | Invite AI, revoke membership, attempt passive listening | scoped text/voice only; no unrelated project access |
| AC-11 | Local/Cloud office-only/Hybrid mode, cloud outage, selective sync | local authority and privacy maintained; no cloud execution; reconnect evidence |
| AC-12 | Remote relay connect/revoke/replay; sensitive editor access | no inbound public runner port needed; E2EE gate; no unrestricted shell |
| AC-13 | Clean installation, upgrade/rollback, backup/restore | reproducible supported mode; persisted data retained |
| AC-14 | Desktop/mobile supported flows; keyboard/direct navigation | readable controls, truthful states, no forced avatar movement |
| AC-15 | Profile representative workload | CPU/RAM/FPS/latency/overhead recorded vs agreed budgets |

Proposed targets: 100% required cases pass; 0 known unresolved critical/high security findings and release blockers; 100% completed handoffs reviewed; 80% line coverage designated critical modules + critical-path tests; 10 simultaneous office participants; 3 automatic remediation attempts before escalation. The 10-user test target is confirmed (068); other numeric thresholds are not all confirmed; agree reference workload, hardware, OS, severity, retries and release channel before use. Never claim release-ready from docs or mocks. Separate platform acceptance from user-project delivery gates.

## V2.0 detailed specifications
- [PERFORMANCE_BUDGET](../specifications/PERFORMANCE_BUDGET.md)
- [BENCHMARK_PLAN](../specifications/BENCHMARK_PLAN.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
