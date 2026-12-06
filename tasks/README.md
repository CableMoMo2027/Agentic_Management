# Implementation task packs

Proposed plan, all tasks NOT_STARTED. Start with P00-01 after authorization.

| Phase | Tasks | Scope |
|---|---:|---|
| [00](PHASE_00.md) | 4 | Project Foundation |
| [01](PHASE_01.md) | 4 | Core Infrastructure & Security |
| [02](PHASE_02.md) | 4 | Local Runner & Single Agent |
| [03](PHASE_03.md) | 4 | Multi-agent Engineering Engine |
| [04](PHASE_04.md) | 3 | Engineering Workspace |
| [05](PHASE_05.md) | 2 | AI Management & Pixel Art World |
| [06](PHASE_06.md) | 4 | Provider & Coding Agent Integration |
| [07](PHASE_07.md) | 4 | Human Virtual Office |
| [08](PHASE_08.md) | 4 | Hybrid Collaboration & Deployment |
| [09](PHASE_09.md) | 3 | MVP Release Validation |

Independent tasks may run in parallel only when dependencies and security contracts permit. See AGENTS.md and PROGRESS.md.

Total: 36 tasks. Additional V2.0+ gates may run in parallel only when prerequisites pass. P09-03 precedes final P09-02.

## Internal delivery checkpoints (non-scope-reducing)
1. **Engineering Alpha:** `P00` → `P01` → `P02` + `P04-01` (working local AI coding core + reviewed diff).
2. **Multi-Agent & Virtual Office Beta (parallel track):** `P03` + `P05` + `P07` (unlocked by `P05-01` depending on `P01-01 P00-04`).
3. **Full MVP RC:** `P06` + `P08` + `P09` (all providers, internet-enabled CLI adapters via Controlled Egress Gateway, selective sync, E2EE relay, packaging and full acceptance matrix).
