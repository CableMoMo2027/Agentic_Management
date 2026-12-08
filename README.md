> 🌐 **Language:** **English** · [ภาษาไทย (อ่าน README ภาษาไทย)](README.th.md)

# Agentic Management — Virtual AI Software Company

**"Game-like Experience, Real Engineering."**

A local-first, agent-orchestrated software engineering workspace paired with a 2D pixel-art Virtual Office. Humans act as CEO and developer across **Autopilot**, **Copilot**, and **Manual** approval modes — without ever bypassing sandbox, permission, or independent review gates.

> **Current status (2026-12-08):** **MVP Release Candidate complete** — all **10 phases (`00–09`, `36/36` tasks)** implemented, covering **`76/76` confirmed decisions**, verified with `31/31` real PostgreSQL 16 + Docker integration suites (`89/89` tests) and independently Tech Lead reviewed (`APPROVED`). Final handoff & pre-production staging items are tracked in [docs/RELEASE_HANDOFF_MVP.md](docs/RELEASE_HANDOFF_MVP.md).

---

## Core architecture

Two primary browser surfaces backed by a local-first execution model:

1. **Human Virtual Office** — presence, movement, multiplayer chat/DM/DND (`Socket.IO 4.8.4`), spatial voice & screen share (`LiveKit 2.20.1`), and Human–AI consultation.
2. **AI Management** — 2D pixel-art AI software company (`Phaser 4.2.1`) paired with a real engineering workspace (`Next.js 16.5.0`, `Monaco` editor/diff, scoped `xterm.js` + `node-pty` terminal, approval inbox).

**Hard architectural boundaries:**
- **Local-first AI execution:** Source code, secrets, Git worktrees, and hardened Docker sandboxes stay on the consenting local runner (`127.0.0.1:4100`). No platform cloud code-execution runner in MVP.
- **Strict permission isolation:** Office membership never grants source, terminal, or runner access. PostgreSQL 16 enforces `42/42 FORCE ROW LEVEL SECURITY` across separate `eng` and `collab` schemas with least-privilege `NOBYPASSRLS` runtime roles.
- **Mandatory independent review:** Self-review is blocked in both service logic and database triggers (`eng.prevent_self_review`); completed delivery requires passing QA evidence and independent Tech Lead approval.

---

## Repository structure

Monorepo managed with **Bun Workspaces (`bun@1.4.5`, frozen lockfile, `"trustedDependencies": []`)**, **Turborepo** (local cache only), and **Node.js LTS (`>=24 <27`)**:

| Path | Responsibility |
|---|---|
| `apps/web` | Next.js 16.5.0 App Router workspace shell, Monaco editor/diff, xterm.js terminal, Phaser 4.2.1 2D Virtual Office canvas |
| `apps/api` | NestJS + Fastify core, `jose` JWT auth, RFC 9457 errors, Socket.IO 4.8.4 office multiplayer, LiveKit 2.20.1 voice/screen share, cloud admission & selective sync |
| `apps/runner` | Local Project Runner (`127.0.0.1:4100`), Ed25519 device trust, atomic CAS leases, hardened Docker sandbox & Git worktrees, 6-role DAG orchestrator, 5 native model providers + 4 coding CLI adapters, X25519+HKDF+AES-256-GCM outbound relay |
| `packages/contracts` | OpenAPI 3.1, AsyncAPI 3.0, Zod 4 schemas, and generated TypeScript contract types |
| `packages/database` | Drizzle ORM (`eng` + `collab` schemas), checksum-verified local/cloud migrator, RLS migrations |
| `packages/config` | Deployment mode profiles (`full-local`, `hybrid`, `cloud`) and SHA-256 verified backup/restore |
| `packages/observability` | Server-only Pino logger with path/regex secret redaction + OpenTelemetry API |
| `contracts/` · `database/` | Authoritative OpenAPI 3.1 / AsyncAPI 3.0 specs, JSON schemas, and SQL baselines |
| `infra/` · `scripts/` | Local Postgres / Compose stacks (`infra/compose/docker-compose.full-local.yml`), dev launcher, contract & governance validators |
| `tests/` · `validation/` | Vitest unit suites, real Postgres 16 + Docker Testcontainers integration suites (`31` suites), Playwright config, offline doc validator |

---

## Quick start

**Prerequisites:** Node.js LTS (`>=24 <27`), Bun `1.4.5`, Docker Engine (for PostgreSQL 16 and sandboxed execution), and `uv` (optional, for offline document validation).

```bash
# 1. Frozen install (no untrusted lifecycle scripts)
bun install --frozen-lockfile

# 2. Build all 7 apps & packages
npm run build

# 3. Run fast verification suite (synced with CI & local ship gate)
npm run lint && npm run typecheck && npm run test
```

### Run the local full-stack environment

```bash
# Check environment readiness across deployment modes
bun run dev:preflight

# Start local PostgreSQL 16 (required; dev:stack fails closed if DB is down)
docker compose -f infra/compose/docker-compose.full-local.yml up -d

# Start Local Runner (127.0.0.1:4100) + Virtual Office (127.0.0.1:4200) + Web UI (127.0.0.1:3000)
bun run dev:stack
```

### Full verification & integration commands

| Command | What it verifies |
|---|---|
| `npm run build` | Builds all apps & packages under Node via Turborepo (local cache only) |
| `npm run lint` | Biome formatting/lint + ESLint package-boundary enforcement |
| `npm run typecheck` | Strict TypeScript across all workspaces + `tsconfig.tests.json` |
| `npm run test` | Vitest unit & secret-redaction suites |
| `npm run validate:contracts` | Redocly OpenAPI 3.1 + AsyncAPI 3.0 + zero codegen drift |
| `npm run test:ci-gates` | Negative boundary, failing-test, fake-green, invalid-schema & task governance checks |
| `npm run test:integration` | Full real PostgreSQL 16 + Docker integration matrix (`31` suites; requires Docker) |
| `npm run validate:docs` | Offline specification, traceability, link & anchor invariants (`uv run validation/validate_documents.py`) |

---

## Agent operating layer & CI gates

This repository runs the **T4 Agent-Primary Operating Standard** (`Active` tier):

- **Enable local git guards** once per clone:
  ```bash
  git config core.hooksPath .githooks
  ```
- **Claude Code hooks (`.claude/`):** `t4-session-start`, `t4-prompt-reminder`, `t4-gate` (blocks PRs without an issue, dangerous git, and failed `verify` before merge), and `t4-opencode-gate` (OpenCode review merge gate; enabled via `requireOpenCodeReview` in `.claude/t4.json`).
- **GitHub Actions CI:**
  - `.github/workflows/ci.yml` — full build, per-app builds, typecheck, lint, unit tests, contract validation, CI negative gates, and doc validation.
  - `.github/workflows/t4-verify.yml` — separate `guards`, `lint`, `typecheck`, `test`, and `build` required-check jobs.
  - `.github/workflows/opencode-*.yml` — read-only second-model reviewer (`opencode-review`, `/oc` ask, weekly audit, issue triage, dispatch). See [docs/agents/opencode-setup.md](docs/agents/opencode-setup.md) for repo-admin activation steps.

---

## Known limitations & pre-production gates

Before cloud/multi-user production deployment, the following Tier 3 items remain open (details in [docs/RELEASE_HANDOFF_MVP.md](docs/RELEASE_HANDOFF_MVP.md) and [docs/decisions/OPEN_QUESTIONS.md](docs/decisions/OPEN_QUESTIONS.md)):

- Mount remaining OpenAPI 3.1 HTTP controllers into a standalone `apps/api` server beyond the `WorkspacesController` reference route.
- Wire PostgreSQL persistence & outbound WebSocket transport for `SelectiveSyncOutbox`/`SelectiveSyncInbox` and `OutboundRemoteRelayController` (currently verified as in-memory domain controllers).
- Run the 30-minute continuous `PERF-04` soak test with 10 live browser + voice participants on staging hardware.
- Supply Owner BYOK provider keys, cloud Supabase/LiveKit credentials, and optional Linux `gVisor`/`runsc` runtime if enhanced sandbox isolation is desired.

---

## Navigation & key documents

- **Start here (product & architecture):** [MASTER_PLAN.md](MASTER_PLAN.md) · [Decision Log (76 confirmed)](docs/decisions/decision-log.md) · [MVP Release Handoff](docs/RELEASE_HANDOFF_MVP.md)
- **Agent operating docs:** [AGENTS.md](AGENTS.md) · [Workflow & OpenCode policy](docs/agents/workflow.md) · [OpenCode setup guide](docs/agents/opencode-setup.md) · [Issue tracker](docs/agents/issue-tracker.md) · [Triage labels](docs/agents/triage-labels.md)
- **Durable memory & history:** [Team Memory Vault](Obsidian-Agentic_Management/Home.md) · [Open Work Ledger](docs/OPEN-WORK-LEDGER.md) · [DONE.md](DONE.md) · [PROGRESS.md](PROGRESS.md) · [CHANGELOG.md](CHANGELOG.md)
- **Specs, contracts & validation:** [V2.0 Technical Specifications](MASTER_PLAN.md#v20-technical-specifications) · [Contracts](contracts/README.md) · [Database](database/README.md) · [Acceptance Tests](validation/ACCEPTANCE_TESTS.md) · [Tasks (36/36 DONE)](tasks/README.md) · [Roadmap](docs/development/ROADMAP.md) · [Traceability](docs/decisions/TRACEABILITY.md)

---

## License

Copyright © 2026 `CableMoMo2027`.

Licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`). You may use, study, and modify this software for personal or noncommercial purposes. **Any commercial use — including charging money, reselling, or operating a commercial hosted service — is prohibited without a separate commercial license from the Owner (`CableMoMo2027`).**

