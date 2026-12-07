# Open Work Ledger — consolidated single source (2026-12-08)

> **Why this file exists:** open work can get scattered across GitHub issues, ADRs, plans, and
> `DONE.md`. Agents read issues but often miss MD-only items. This ledger consolidates **everything
> still open** — GitHub-tracked **and** MD-only — into one place, deduped, with a phased plan.
> **Read this file at session start (it is linked from `AGENTS.md`).** When you finish an item,
> update its row here AND its GitHub issue; when you discover new work, add a row here and
> (for anything non-trivial) file an issue so it doesn't vanish into MD again.

**Legend:** ✅ done, pending merge · 🟢 buildable now · 🟡 gated (needs merge / resource /
decision) · 🔴 **UNTRACKED** (MD-only, no GitHub issue — highest miss-risk)

---

## Track 1 — Governance & Automation Bootstrap

| Item | Status | Gate | Next action |
|---|---|---|---|
| #1 Install T4 operating layer and OpenCode reviewer | ✅ | Pending PR merge + admin steps by `CableMoMo2027` | Merge `chore/1-t4-bootstrap-opencode`, complete admin steps in `docs/agents/opencode-setup.md` |
| Enable `requireOpenCodeReview: true` in `.claude/t4.json` | 🟡 | First `opencode-agent[bot]` review at head SHA on #1 PR | Follow-up PR after #1 proves OpenCode review works |
| Configure GitHub ruleset `T4 main gate` on `main` | 🟡 | Repo admin (`CableMoMo2027`) | Run ruleset command from `docs/agents/opencode-setup.md` after first `T4 verify` run |

## Track 2 — Post-MVP Release & Open Prerequisites

| Item | Status | Gate | Next action |
|---|---|---|---|
| MVP release authorization (`docs/RELEASE_HANDOFF_MVP.md`) | 🟡 | Explicit Owner authorization | Owner sign-off before production deployment |
| Phase-gated operational prerequisites (`docs/decisions/OPEN_QUESTIONS.md`) | 🔴 | Hosting/relay topology, cloud Supabase/LiveKit credentials, provider API keys | File GitHub issues when moving from local MVP to hosted deployment |

---

## Management Plan — phased execution order

**Phase 0 — Finish OpenCode & branch protection (admin).** `CableMoMo2027` installs the OpenCode GitHub App, sets `OPENCODE_PR_CLIENT_ID` and `OPENCODE_AUTOMATION_CLIENT_ID`, and activates the `T4 main gate` ruleset.
**Phase 1 — Flip merge gate on.** Merge #1 after verifying `opencode-agent[bot]` review, then enable `requireOpenCodeReview: true` in a follow-up PR.
**Phase 2 — Tracking hygiene.** Convert any active `OPEN_QUESTIONS.md` prerequisites into GitHub issues before post-MVP deployment work begins.

**Gating summary:** Phase 0 (repo admin setup) unlocks automated PR reviews and server-side branch protection for every subsequent PR.
