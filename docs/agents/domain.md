# Domain Docs

How engineering skills should consume this repo's domain documentation when exploring.

## Layout: Single-context (plus specification baseline)

`MASTER_PLAN.md` and `docs/decisions/decision-log.md` hold the confirmed 76-decision MVP baseline.
When post-baseline domain terms or ADRs are added, one `CONTEXT.md` + `UBIQUITOUS_LANGUAGE.md` at the root and `docs/adr/` cover the codebase.

```
/
├── MASTER_PLAN.md                  ← architecture & specification map
├── CONTEXT.md                      ← optional system-context doc (created lazily)
├── UBIQUITOUS_LANGUAGE.md          ← optional canonical term glossary (created lazily)
├── docs/decisions/decision-log.md  ← 76 confirmed baseline decisions
├── docs/adr/                       ← post-baseline architectural decision records
├── apps/                           ← web, api, runner
└── packages/                       ← config, contracts, database, observability
```

## Before exploring, read these

- **`MASTER_PLAN.md`** and **`docs/decisions/decision-log.md`** for confirmed product/technical decisions.
- **`CONTEXT.md`** and **`UBIQUITOUS_LANGUAGE.md`** at the repo root (when present).
- **`docs/adr/`** — read ADRs touching the area you're about to work in before proposing alternatives.

If `CONTEXT.md` or `UBIQUITOUS_LANGUAGE.md` do not exist yet, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. Create them lazily when terms or decisions actually get resolved.

## Use the glossary's vocabulary

When your output names a domain concept (issue title, refactor proposal, hypothesis, test name), use the canonical term exactly as defined in `UBIQUITOUS_LANGUAGE.md` / `docs/decisions/decision-log.md`. Don't drift to synonyms the glossary avoids.

## Flag ADR conflicts

If your output contradicts an existing ADR or confirmed baseline decision, surface it explicitly instead of silently overriding:

> _Contradicts ADR-<NNNN> / Decision <NNN> (<one-line decision>) — but worth reopening because…_
