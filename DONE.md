# DONE — Agent Session Log

> Newest entry on top. One dated `##` heading per shipped unit so an agent can jump to one.
> Historical Phase 00–09 MVP implementation logs (36/36 tasks DONE) live in `PROGRESS.md`.
> When this crosses ~a few hundred lines or a phase closes, move older entries to
> `DONE-archive-<period>.md` and leave a redirect line here.

---

## Sync `t4-opencode-gate` with Slow-Inc/Kyron (2026-12-22, #7, branch `fix/7-opencode-gate-severity`)

**Goal:** The local merge hook refused PRs over minor OpenCode threads although the target repo's own gate was green.

**Shipped:**
- `.claude/hooks/t4-opencode-gate` — copied from Kyron `main` (`09c04d1`): only blocker/major threads block, every thread page is read, trust by repo permission, optional gate owners.
- `.claude/t4.json` — `verify` installs dependencies first: `t4-gate` runs it in a fresh worktree without `node_modules`, so every local merge failed.
- `tests/hooks/test_opencode_gate.py` — 52 tests against a fake `gh`, run by the `guards` job in `t4-verify.yml`.
- `docs/agents/{workflow,opencode-setup}.md` — the new rule (EN + TH) and a warning that a re-bootstrap would overwrite the hook until xenodeve/xeno-skills#441 lands.

---

## Bootstrap T4 operating layer and OpenCode reviewer (2026-12-08, /t4-project-bootstrap, branch `chore/1-t4-bootstrap-opencode`)

**Goal:** Install the T4 team's Active-tier operating layer (durable memory, hooks, git guards, CI verify, tracker docs/labels) and the OpenCode read-only reviewer bundle from `xenodeve/xeno-skills` (`feat/440-bootstrap-opencode`).

**Shipped:**
- `AGENTS.md` — appended T4 operating layer wiring (standing `using-t4` default, session-start read protocol, bilingual rules, OpenCode merge gate policy, companion ecosystems record) while preserving existing V2.0/V2.3 policies.
- `Obsidian-Agentic_Management/Home.md`, `docs/OPEN-WORK-LEDGER.md`, `DONE.md` — durable agent memory layer.
- `docs/adr/README.md`, `docs/reports/{README,system-impact-report,bug-case-catalog}.md`, `docs/research/README.md`, `docs/superpowers/plans/README.md` — engineering records and Active-tier indexes.
- `docs/agents/{domain,issue-tracker,triage-labels,workflow,opencode-setup}.md` — T4 workflow, tracker, and OpenCode setup guides.
- `.claude/{settings.json,t4.json,hooks/*}` — Claude Code lifecycle hooks including `t4-gate` and `t4-opencode-gate` (`requireOpenCodeReview: false` until first review proves setup).
- `.githooks/{pre-push,check-issue-ref,check-tree-budget,check-gate-ledger}` — agent-agnostic git guards.
- `.github/workflows/t4-verify.yml` — fast verify + `.githooks` guards alongside existing `.github/workflows/ci.yml`.
- `.github/actions/opencode-run/`, `.github/opencode/`, `.github/workflows/opencode-*.yml` — OpenCode read-only reviewer bundle + repo-specific `.github/opencode/config.json`.

**Validation:** Recorded in #1 and session handoff after running fast verify and placeholder checks.

**Next:** Repo admin (`CableMoMo2027`) completes OpenCode GitHub App install, Console service accounts, `OPENCODE_PR_CLIENT_ID` / `OPENCODE_AUTOMATION_CLIENT_ID` variables, and `T4 main gate` ruleset; then prove on #1 PR and flip `requireOpenCodeReview: true`.

---
