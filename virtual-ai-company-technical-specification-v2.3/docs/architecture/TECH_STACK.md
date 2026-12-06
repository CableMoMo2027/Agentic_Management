# Technology stack

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 038, 039, 040, 041, 042, 043, 044, 045, 046, 047, 048, 049, 050, 051, 052, 055, 058. See [Decision Log](../../docs/decisions/decision-log.md).

| Layer | Confirmed choice | Boundary |
|---|---|---|
| Web | Next.js App Router + React + TS | Client Phaser; no privileged imports |
| UI | Tailwind + shadcn/ui | Owned components |
| State | Zustand + TanStack Query | UI state vs server cache |
| World | Phaser + Socket.IO | Renderer vs authoritative host |
| API | NestJS + Fastify on Node.js | Modular core |
| Runner | TS + Node.js LTS | Optional polyglot workers; no mandatory Python |
| Database | Supabase Cloud + self-hosted + Drizzle | PostgreSQL only; no automatic sync |
| Realtime | Supabase Realtime | Shared authorized application events |
| Media | LiveKit Cloud/self-hosted | WebRTC SFU, privacy enforcement |
| Editor | Monaco + xterm.js + node-pty | Runner-owned file/PTY |
| Model | Vercel AI SDK Core | Own model adapter and orchestration |
| Isolation | Hardened Docker + optional gVisor/VM | Fail closed |
| Auth | Supabase Auth + NestJS + device trust | Scoped permissions, separate device |
| Transport | Local direct + outbound relay | Protocol implementation open |
| Packaging | Web + installer + Compose | Independent services |
| Testing | Vitest, Playwright, Testcontainers | Real services and deterministic mocks |
| CI/observability | GitHub Actions, Pino, OpenTelemetry | Private logs local by default |
| Repo | Bun, Turborepo, TS strict, Zod, Biome, targeted ESLint | Node runtime; local cache |

Versions are unpinned pending compatibility spike. References are retained in Decision Log; no new web verification is claimed. Validate native node-pty, Bun lifecycle trust, adapters, OS support, Next.js/NestJS and local stack before freezing versions. No mandatory Vercel, remote cache, SQLite or alternate JS runtime.

## V2.0 detailed specifications
- [DEPENDENCY_COMPATIBILITY](../specifications/DEPENDENCY_COMPATIBILITY.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
