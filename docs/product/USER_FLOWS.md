# User flows

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 004-A, 004-B, 004-C, 004-D, 012, 018, 021, 024, 050, 056. See [Decision Log](../../docs/decisions/decision-log.md).

## Proposed flows
**New project:** authenticate → select workspace → pair authorized runner → choose model/mode → requirement discovery → approved plan → task DAG → local worktree execution → QA → Tech Lead integrated revision review → required human approval → delivery report. Reject or pause on missing evidence.

**Existing project:** choose authorized local path or explicit clone → inspect repo/status/docs → detect stack and changes → scope task → worktree → test baseline/regression → review → controlled integration. Do not push/deploy implicitly.

**Join office:** invite link/code → identity and membership validation → approval if configured → reachable host admission → select avatar → movement/voice/chat. Room privacy rules override proximity. Expired invite or unreachable host shows specific error.

**Invite AI:** authorized user requests scoped conversation → consent and permission checks → agent joins with visible state → text/voice interaction → return to assigned workspace; any task creation requires separate project authorization.

**Remote:** authenticated user chooses paired runner → relay only if authorized → verify bounded grant → status/approval; sensitive editor/terminal blocked until approved E2EE design. Offline runner is shown as offline, not simulated.
