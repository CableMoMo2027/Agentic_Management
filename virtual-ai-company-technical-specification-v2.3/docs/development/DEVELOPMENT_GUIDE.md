# Development guide

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 037, 051, 052, 058, 060, 061. See [Decision Log](../../docs/decisions/decision-log.md).

Start with Phase 00 only when authorized. Read AGENTS.md and actual repo; confirm OS, install pinned Bun and Node LTS, verify Docker/runtime prerequisites and licensing, choose isolated dev stack. Supabase CLI for dev/test, secured Compose for local production. Do not use production credentials or personal repo in fixtures.

Proposed commands (not yet defined): `bun install --frozen-lockfile` after lockfile creation; root scripts for dev/build/typecheck/lint/test; Turborepo task dependencies and local caching; Node runtime explicitly used for server/runner and native modules. Define scripts in P00-01; verify actual behavior in clean checkout. Never assume Bun script execution automatically uses Node. Check native builds (node-pty), approved lifecycle scripts and OS matrix.

Workflow: select ready task, branch/worktree, plan, implement, run relevant checks, QA/Tech Lead review, update PROGRESS and evidence. Do not copy user project data into platform repository. No remote cache by default. For external provider tests use explicit opt-in credentials and bounded budget.
