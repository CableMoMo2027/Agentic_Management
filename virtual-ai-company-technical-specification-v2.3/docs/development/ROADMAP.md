# Development roadmap

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 053, 059, 060, 061. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed: milestone-driven vertical slices, AI engineering first, then human office and integration. Independent work may overlap; dependent work requires evidence-based exit. Proposed phases (not committed dates):

| Phase | Exit evidence |
|---|---|
| 00 | reproducible scaffold, boundaries, CI, preflight |
| 01 | real identity/workspace and device authorization |
| 02 | real single-agent local task + review + recovery |
| 03 | six-role greenfield/existing project delivery |
| 04 | authorized engineering UI, editor/PTY/approvals |
| 05 | truthful state-driven AI office |
| 06 | all required provider and coding-agent integrations validated |
| 07 | collaborative human office, media and invited AI |
| 08 | selective sync, secure relay, installation and modes |
| 09 | verified acceptance, review and owner handoff |

See [task packs](../../tasks/README.md). Test security and integration from the first slice, not only phase 09. Earlier single-agent use requires applicable distinct Tech Lead review before completed delivery. Proposed dependencies may be refined without changing scope; owner approves changes to confirmed decisions. No timeline, staffing, cost or release channel fixed.

## V2.3 task expansion & internal release checkpoints
See [task index](../../tasks/README.md) for authoritative proposed task DAG. 36 tasks across existing ten phases; P00-04 validates contracts, P01-04 schema/RLS, P02-04 recovery, P03-04 lifecycle, P06-04 adapters, P08-04 sync, P09-03 benchmarks before final P09-02. To mitigate big-bang delivery risk without reducing confirmed MVP scope, track three internal checkpoints on the same DAG:
- **Checkpoint 1 — Engineering Alpha (`P00` → `P01` → `P02` + `P04-01`):** Minimal Local Supabase, local runner, one native provider, hardened Docker sandbox, Git worktrees, Monaco diff and mandatory Tech Lead review gate.
- **Checkpoint 2 — Multi-Agent & Virtual Office Beta (`P03` + `P05` + `P07` in parallel):** Six-role DAG orchestration alongside Phaser AI Office, Human Virtual Office and LiveKit spatial voice (enabled by decoupling `P05-01`).
- **Checkpoint 3 — Full MVP RC (`P06` + `P08` + `P09`):** Complete five-provider matrix, four internet-enabled CLI adapters via Controlled Egress Gateway, selective sync, X25519 E2EE relay, installer and full AC-01..15 benchmarks.

No schedule or implementation progress claimed.
