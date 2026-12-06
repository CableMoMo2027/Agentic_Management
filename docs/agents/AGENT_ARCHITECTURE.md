# Agent architecture

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 005, 006, 007, 010, 013, 017, 041, 047, 054. See [Decision Log](../../docs/decisions/decision-log.md).

## Confirmed design
Platform-owned hierarchy + direct collaboration; PM coordinates plan/tasks, Tech Lead architecture/review, specialists collaborate under policy. Runner owns lifecycle, tool execution, memory, model selection, permissions and checkpoints. Native model/tool loop behind Vercel AI SDK; optional external coding agents use adapter contracts. Worker interface permits Python/other languages later; not mandatory. Six logical roles in MVP; activation on demand.

## Proposed components
Planner/discovery, dependency scheduler, model router, agent session controller, tool broker, sandbox manager, Git service, memory service, approval evaluator, QA/review gate, event/evidence journal. Interfaces return typed results and explicit failure/cancellation; never allow raw model text to drive execution without validation. Capability registry for built-in/custom skills, SKILL.md, MCP; installing instructions does not grant privileges. Validate source/trust, version and explicit tool grants. Skills may be loaded by role/task but dynamic privilege escalation prohibited. Exact role templates, MCP transports and tool list pending.
