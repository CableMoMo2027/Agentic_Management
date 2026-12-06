# AI Management experience

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 004-C, 004-D, 006, 029, 032, 033, 034, 035, 046, 053. See [Decision Log](../../docs/decisions/decision-log.md).

## Proposed screen structure
Workspace switcher (personal/shared with clear access label), AI office canvas as default, agent/department selection, persistent task/inbox indicators, adaptive engineering panel with task/plan, actual activity, diff, Monaco editor, terminal, QA/review/approval, status and artifacts. Office/Split/Engineering Focus preserve active selection. Direct searchable navigation bypasses avatar travel, not authorization.

Select agent → inspect actual task/revision/model → inspect evidence/logs within scope → issue instructions/approval → see authoritative state updates. Blocked and offline states must be visible; no animated fake progress. Code/terminal requests go through authorized local runner with credit-based PTY flow control (`HIGH_WATER = 64 KiB`, `LOW_WATER = 16 KiB`) and optimistic file saves (`If-Match: <fileSha256>` → `409 FILE_CONFLICT` 3-way diff on concurrent agent/human edits); distinguish read-only vs interactive control. No full VS Code extension parity. Keep animation per frame in Phaser and pause Phaser (`game.loop.sleep()`) when hidden or in Engineering Focus view. Browser closing must not stop authorized independent service. Exact panels, docking, live preview, adaptive department customization MVP depth and mobile matrix pending.
