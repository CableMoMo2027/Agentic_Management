# Task Evidence & Independent Review Template

Use this template for every task handoff in `PROGRESS.md` (aligned with `AGENTS.md` and `validation/QUALITY_GATE_CHECKLIST.md`).

```markdown
## Session YYYY-MM-DD — <TASK_ID> <Short Title> (<STATUS>)
- **Session/date, actor, task ID, branch/worktree, base/current commit:**
- **Actual scope & Decision IDs:**
- **Files changed / relevant contracts:**
- **Lockfile digest (`bun.lock` SHA-256) & trustedDependencies policy:**
- **Commands, exit codes & actual evidence (secrets redacted):**
  - `<command>` -> exit `<code`> (<actual concise result>)
- **Tests not run & explicit reason (no invented results):**
- **QA findings (tied to same revision):**
- **Independent Tech Lead Review (distinct reviewer identity != author):**
  - Reviewer ID:
  - Reviewed revision / state:
  - Verdict: `APPROVED` | `CHANGES_REQUESTED` | `PENDING`
  - Key findings / notes:
- **Human approval (if required by policy/control mode):**
- **Status:** `NOT_STARTED` | `IN_PROGRESS` | `NEEDS_REVIEW` | `BLOCKED` | `DONE`
- **Blockers, remaining risks & safe next action:**
```
