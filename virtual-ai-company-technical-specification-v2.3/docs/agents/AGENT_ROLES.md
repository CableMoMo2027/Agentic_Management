# Agent roles

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 005, 006, 012, 019, 054. See [Decision Log](../../docs/decisions/decision-log.md).

| Role (confirmed) | Responsibility | Proposed evidence/output |
|---|---|---|
| Project Manager | Requirements, planning, assignments, dependencies | approved scope, plan and acceptance criteria |
| Tech Lead | Architecture, decisions, mandatory integrated code review | review findings, signed revision-bound result |
| UX/UI Designer | User flows/design | design specification and accessibility acceptance |
| Frontend Developer | UI/client behavior | scoped diff, checks |
| Backend Developer | API/data/business logic | scoped diff, migrations/checks |
| QA Engineer | Verify actual behavior | test results, regression evidence and defects |

Security and deployment responsibility must be explicitly allocated across current roles; no dedicated Security/DevOps required in MVP. Owner is human CEO/developer, not another automated approval token. Logical role count does not determine process count. Reviewer identity must differ from the author (065); if independent reviewer unavailable, block completed delivery. Role permissions are task-specific, not inferred from role names. Additional specialists long-term; staffing, activation and concurrency limits open.
