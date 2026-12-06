# Repository structure

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 037, 041, 052, 058, 061. See [Decision Log](../../docs/decisions/decision-log.md).

## Confirmed toolchain
Git monorepo, Bun Workspaces, Turborepo, Node.js LTS runtime, local cache, strict TS, Zod, Biome + necessary ESLint rules, AGENTS.md, CI boundary enforcement.

## Proposed layout
```text
apps/{web,api,runner}/
packages/{ui,game,contracts,agent-core,model-adapters,coding-adapters,database,security,config,observability}/
infra/{docker,supabase,livekit,sandbox}/
tests/{integration,e2e,security}/
contracts/  docs/  tasks/  scripts/  .github/workflows/
AGENTS.md  MASTER_PLAN.md  PROGRESS.md  package.json  bun.lock  turbo.json  biome.json
```
Browser may import browser-safe contracts/ui/game; never privileged DB, secrets, server/runner modules. Core and runner consume validated contracts, do not import each other's process internals. Keep model/coding adapters behind agent core interfaces and local policy. Enforce via targeted ESLint/import rules and CI negative tests. Independently build web/api/runner. Keep user repositories, credentials, persistent data and sandbox artifacts outside platform repo. Freeze lockfile in CI; pin Bun/Node versions after compatibility tests. Directory names are proposals, no repository scaffold created.
