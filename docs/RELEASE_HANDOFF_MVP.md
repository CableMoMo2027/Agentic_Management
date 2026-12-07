# MVP Release Handoff & Integrated Verification Manifest (`P09-02`)

**Status:** Final MVP Release Candidate Handoff — awaiting explicit Owner release/deployment approval (no push or deployment performed without authorization).

## 1. Integrated Revision & Environment Baseline
- **Branch:** `main`
- **Base Commit Reviewed:** `232fbaf966e8398c61405216444f268d7cbb91af` (plus this handoff & Phase 09 closure commit)
- **Lockfile Digest (`bun.lock` SHA-256):** `09992E095E0773A5AA9374A534A526E48FBA59240CC3F3ED2EEA6773776F4CFE`
- **Dependency Trust Policy:** `"trustedDependencies": []` (zero blanket postinstall trust; all direct dependencies exact-pinned)
- **Pinned PostgreSQL Container Image:** `postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d`
- **Verified Reference Host:** Windows 11 x64 (`i7-12650H`, `15.71 GiB` RAM), `Node v26.1.0`, `Bun 1.4.5`, `Docker Engine 29.4.3`
- **Confirmed Decisions Covered:** `76 / 76`
- **Completed Tasks:** `36 / 36` across Phases `00–09` (all 36 independently Tech Lead reviewed by distinct reviewer `c5da405c-7e03-4acf-8f13-313fd2f8f08c`)

## 2. Phase & Acceptance Coverage Summary
| Phase | Scope | Acceptance / Gate Coverage | Status |
|---|---|---|---|
| `00` | Monorepo bootstrap, CI/negative gates, compatibility probes, OpenAPI/AsyncAPI contracts | `P00-01..04`, Redocly + AsyncAPI + zero-drift | `DONE` |
| `01` | Local runner + Postgres 16 RLS, device pairing, cloud/local boundary, 42-table ownership | `AC-05`, `SEC-01/04/14`, `42/42 FORCE RLS` | `DONE` |
| `02` | Hardened Docker sandbox + Git worktrees, model-to-tool loop, checkpoints, fault injection | `AC-06/07`, `SB-01..05/07..10`, `SEC-03/06/08/12/15`, `REC-01/02/03/07/10` | `DONE` |
| `03` | Six-role DAG orchestration, scoped memory/skills, greenfield & dirty-repo delivery, lifecycle invariants | `AC-01/02/03`, `SEC-02/05/07/10/12`, `REC-04/05`, `PERF-08` | `DONE` |
| `04` | Next.js 16.5.0 Workspace Shell, Monaco editor/diff, scoped `node-pty` terminal, approval inbox, adaptive shell | `AC-14`, `SEC-16`, `PERF-09` | `DONE` |
| `05` | Phaser 4.2.1 2D Virtual Office canvas, isolated frame store, Project-Original-MIT assets, truthful runner projection | `AC-08`, `PERF-05` (60/30/0 FPS hysteresis) | `DONE` |
| `06` | All 5 native providers (OpenAI/Anthropic/Gemini/OpenRouter/Local) & all 4 coding CLI adapters (Codex/Claude Code/Gemini CLI/OpenCode) | `AC-04`, `SB-06`, `SEC-09`, `REC-08`, `PERF-07` | `DONE` |
| `07` | Socket.IO 4.8.4 multiplayer, chat/DM/DND/revocation, LiveKit 2.20.1 spatial voice/screen share, Human–AI consultation | `AC-08/09/10`, `SEC-11/17` | `DONE` |
| `08` | Selective sync outbox/inbox, X25519+HKDF+AES-256-GCM outbound relay, offline/revocation validation, 3 modes + Dev CLI + Compose | `AC-11/12/13`, `REC-06/09/11`, `SEC-13` | `DONE` |
| `09` | Full `AC-01..15` & 10-user office regression (`31/31` suites), controlled `PERF-01..09`/`REC-09` benchmarks, final integrated handoff | `AC-01..15`, `PERF-01..09`, `REC-09`, Decision 068 (`10` concurrent users) | `DONE` |

## 3. Runnable Artifacts & Developer Commands
- **Install (frozen):** `bun install --frozen-lockfile`
- **Build all 7 packages:** `bun run build`
- **Production Next.js build:** `bun run --cwd apps/web build:next`
- **Typecheck & Lint:** `bun run typecheck` and `bun run lint`
- **Contracts & CI Negative Gates:** `bun run validate:contracts` and `bun run test:ci-gates`
- **Unit & Full Integration Matrix:** `bun run test` and `bun run test:integration`
- **Governance & Doc Validation:** `bun run test:governance` and `uv run validation/validate_documents.py`
- **Environment Preflight (3 modes):** `bun run dev:preflight` (`scripts/dev-launcher.mjs --preflight-json`)
- **Start Full-Local PostgreSQL first:** `docker compose -f infra/compose/docker-compose.full-local.yml up -d`
- **Start Real Local Runner (`127.0.0.1:4100`) + Socket.IO Virtual Office (`127.0.0.1:4200`) + Web UI (`127.0.0.1:3000`):** `bun run dev:stack` (fails closed if local PostgreSQL is not running; prints one-time `#token=...&grant=...` pairing link stripped from URL history on load)
- **Headless Local Runner + Virtual Office only:** `node ./scripts/dev-launcher.mjs --runner-only`

## 4. Backup, Restore & Rollback Procedure (`REC-09` / `REC-11`)
1. Create a verified SHA-256 backup bundle via `createVerifiedBackupBundle(...)` (`packages/config/src/deployment-modes.ts`).
2. Restore into a clean target via `restoreAndVerifyBackupBundle(...)` — verifies SHA-256 digest and path containment (`PATH_TRAVERSAL_FORBIDDEN` on any `..` or absolute path).
3. On rollback to a prior revision:
   - `git checkout <revision>`
   - `bun install --frozen-lockfile`
   - Restore local PostgreSQL backup and bump `runner_leases.epoch` via Owner-confirmed `REC-11` procedure so stale runners fail closed.
   - Restart local runner service and verify `GET http://127.0.0.1:4100/v1/healthz`.

## 5. Known Limitations & Owner Release Gates
- **No Unapproved Push/Deploy:** Commits remain local on `main` until the Owner explicitly authorizes `git push` or deployment.
- **Pre-Production Staging & Cloud Wiring Checks (Tier 3):**
  - `apps/api/src/app.ts` currently mounts `WorkspacesController` as the NestJS/Fastify reference route; mounting the remaining OpenAPI 3.1 HTTP controllers into a standalone `apps/api/src/main.ts` server is required before cloud multi-user deployment.
  - `SelectiveSyncOutbox`/`SelectiveSyncInbox` (`apps/api/src/selective-sync.ts`) and `OutboundRemoteRelayController` (`apps/runner/src/remote-relay.ts`) are verified in-memory domain controllers; wiring PostgreSQL persistence (`outbox_events`, `inbox_events`, `runner_leases`, durable replay sets) and outbound WebSocket transport is required before cloud/hybrid production launch.
  - `PERF-04` 30-minute continuous soak test with 10 live browser + voice participants is not run in automated CI and should be executed on Owner staging hardware before public launch.
  - External BYOK AI provider calls (OpenAI, Anthropic, Gemini, OpenRouter), cloud Supabase, and cloud LiveKit deployments require Owner-supplied credentials and production topology selection (`OPEN_QUESTIONS.md`).
  - Enhanced container runtime (`gVisor`/`runsc`) is not installed on the Windows 11 WSL2 dev host and correctly fails closed (`UNSUPPORTED_RUNTIME`) when requested; Linux staging/production hosts with `runsc` can enable it without code changes.
  - Signed binary/container artifact publishing awaits Owner selection of the release signing key & distribution channel.

## 6. Mandatory Sign-Offs
- **QA Evidence:** Full `31/31` integration suites (`89/89` tests) + `2/2` unit suites (`6/6` tests) + Next.js 16.5.0 build + OpenAPI/AsyncAPI + CI negative gates + governance + doc validator verified on integrated revision.
- **Independent Tech Lead Review:** `c5da405c-7e03-4acf-8f13-313fd2f8f08c` (distinct identity from author) — **APPROVED** (0 blockers, 0 majors, 0 minors).
- **Owner Release Approval:** Pending Owner confirmation before `git push` / deployment.
