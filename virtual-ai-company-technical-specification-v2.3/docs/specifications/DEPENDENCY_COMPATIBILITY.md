# Dependency compatibility and exact pins

**Status:** V2.3 proposed implementation design; confirmed policies are identified by Decision IDs 058, 062, 070. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

## Binding policy
Bun manages dependencies/workspaces; application processes use Node.js LTS. Stable supported releases only, exact direct dependency and toolchain pins, committed bun.lock, frozen installs, reviewed lifecycle script trust, local cache, security-first updates. Do not alter user project package managers. Compare supported Node 24 and 26 candidate lines; recheck official support and patches at execution time. No exact versions are certified yet.

| Group | Candidate selection | Acceptance probe | Task |
|---|---|---|---|
| Node/Bun/node-pty | Node 24 vs 26 LTS; stable Bun; native ABI | fresh install, spawn/resize/write/exit/cancel PTY and verified process-tree kill (POSIX pgid / Windows ConPTY + Job Objects) on each approved OS/arch | P00-01, P00-03, P04-02 |
| Next/React/React DOM | matched stable peer versions | SSR, hydration, client-only Phaser/Monaco | P00-01, P05-01 |
| Nest/Fastify/Socket.IO | matching Nest packages/adapter | REST, gateway, auth/validation | P01-01, P07-01 |
| Supabase/Postgres/Drizzle | coherent self-hosted bundle; cloud parity tested separately | migrations, RLS, auth, realtime, backup/restore | P01-01, P08-03 |
| AI SDK/OpenAI/Anthropic/Gemini/OpenRouter/local | same model interface generation | structured tools, usage, stream cancel, errors, auth | P02-02, P06-01 |
| Codex/Claude Code/Gemini CLI/OpenCode | supported stable programmatic interface | headless parse, controlled egress, permission denial, cancel | P06-02, P06-03 |
| LiveKit | compatible cloud/self-hosted SDK and server | token scopes, reconnect, media isolation | P07-03 |
| Docker/gVisor/VM | supported runtime/image digest | negative isolation, quotas, cleanup | P02-01 |
| Tailwind/shadcn/Zustand/TanStack | supported peer matrix | build, accessible interaction, cache isolation | P04-03 |
| TypeScript/Zod/Biome/ESLint/Turbo | mutually supported stable versions | strict typecheck, lint, boundary rejection, cache correctness | P00-01, P00-02 |
| Vitest/Playwright/Testcontainers/Pino/OTel | compatible runtime versions | actual fixture, traces redacted, integration DB | P00-02 |

For every row record selected exact versions/digests, upstream URL/date, OS/arch, peer constraints, lockfile hash, commands and exit codes, failures, review identity and rollback plan in `validation/dependency-matrix.csv`. Use `bun install --frozen-lockfile` in CI after generating the approved lockfile; run app entry points under Node, not Bun. Inspect dependency scripts before trusting; never use blanket script trust. Review major upgrades and obtain owner approval for confirmed architecture changes. Patch/minor updates require tests and security review. Revert lockfile and images together if rollback required; DB migrations need separate recovery plan.

## Mandatory 4-Probe Phase 00 Verification Spike (P00-03 / P00-04)
Before writing application business logic, execute four time-boxed runtime probes on the target OS/16 GB reference host:
1. **SQL Probe:** Execute `database/cloud/001_collaboration.draft.sql` and `database/local/001_engineering.draft.sql` against isolated PostgreSQL 16 via `psql -v ON_ERROR_STOP=1` and verify Drizzle + custom SQL migration workflow.
2. **Contract Codegen Probe:** Run official OpenAPI 3.1 (`@redocly/cli lint`) and AsyncAPI 3.0 (`@asyncapi/cli validate`) validators plus `openapi-typescript` / Zod codegen to verify `allOf + unevaluatedProperties: false + discriminator` output cleanly.
3. **Windows/OS Native Probe:** Run `bun install --frozen-lockfile`, spawn/resize/cancel `node-pty` under Node.js LTS, and verify child process-tree termination (POSIX `-pgid` / Windows Job Objects).
4. **Minimal Local Supabase RAM Probe:** Launch the Minimal Local Supabase Compose profile (`postgres` + `gotrue` + conditional `realtime`) and measure actual host RAM delta against the <= 4 GiB full-local idle target.

References: https://nodejs.org/en/about/previous-releases ; https://bun.com/docs/pm/cli/install ; https://bun.com/docs/pm/lifecycle ; https://github.com/microsoft/node-pty ; https://docs.nestjs.com/faq/versions ; https://supabase.com/docs/guides/self-hosting/updating ; https://ai-sdk.dev/providers/community-providers/openrouter . Historical version research is in Decision 062; not a live compatibility result.
