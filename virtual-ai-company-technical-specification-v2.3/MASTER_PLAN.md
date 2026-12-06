# Master plan — Virtual AI Software Company

**Baseline:** 76 confirmed decisions, seven grill sessions complete. Development has not started in this documentation delivery. Confirmed product intent: “Game-like Experience, Real Engineering.”

## Product and boundaries
Two primary browser pages: Human Virtual Office (invite/link, presence, movement, chat, voice and collaboration) and AI Management (pixel-art AI company plus engineering workspace). Human is CEO and developer; Autopilot/Copilot/Manual differ by approval policy, never by bypassing security or review. Personal and shared team AI workspaces are separate from office membership. Each shared project has one consenting local runner at a time. AI roles: PM, Tech Lead, UX/UI, Frontend, Backend, QA; on-demand scheduling, extensible specialists. Mandatory Tech Lead approval of integrated code and evidence precedes completed owner delivery.

MVP: both real full-stack web development (new and existing repositories) and Collaborative Office. AI engineering first; no cloud execution, full office editor, advanced avatar/meeting automation, mobile or desktop app generation promises. Long-term scope remains extensible.

## Architecture at a glance
```mermaid
flowchart TD
  W[Next.js / React / Phaser browser] --> A[NestJS + Fastify core / authoritative Office Host]
  A --> C[(Supabase Cloud: permitted shared data)]
  A --> L[(Self-hosted Supabase: local data)]
  W --> M[Authorized LiveKit endpoint]
  A --> M
  W --> G[Authorized direct connection or outbound relay]
  G --> R[Local Node.js Project Runner]
  R --> L
  R --> S[Policy-enforced local Docker sandbox + Git worktrees]
  R --> I[Authorized local LLM or external model API]
  R --> C
```
Diagram is logical, not a finalized physical deployment. The R-to-C path is restricted to authorized shared coordination via validated interfaces, not unrestricted DB access or source replication. Local Office Host/core baseline remains; cloud deployment topology and remote office transport are open. AI execution is local even in Hybrid Mode.

## Selected stack
Next.js App Router, React, TypeScript, Phaser; Tailwind + shadcn/ui; Zustand + TanStack Query; NestJS + Fastify; Node.js LTS TypeScript runner + optional polyglot workers; Supabase Cloud + self-hosted Supabase + Drizzle (PostgreSQL only); Socket.IO + Supabase Realtime; LiveKit Cloud/self-hosted; Monaco + xterm.js + node-pty; Vercel AI SDK Core + custom orchestrator; Docker/OCI + optional gVisor/VM; Supabase Auth + NestJS Authorization + local device trust; local direct + outbound secure relay; browser-first + runner installer + Compose; Vitest, Playwright, Testcontainers, GitHub Actions, Pino/OpenTelemetry; Bun Workspaces + Turborepo, Biome, targeted ESLint, TypeScript strict, Zod. Exact versions and compatibility are open.

## Document map / ownership
| Domain | Primary specification |
|---|---|
| Product scope | [PRD](docs/product/PRD.md), [MVP scope](docs/product/MVP_SCOPE.md) |
| User journeys | [Stories](docs/product/USER_STORIES.md), [Flows](docs/product/USER_FLOWS.md) |
| Architecture | [System architecture](docs/architecture/SYSTEM_ARCHITECTURE.md), [Stack](docs/architecture/TECH_STACK.md), [Repository](docs/architecture/REPOSITORY_STRUCTURE.md) |
| Data and integration | [Database](docs/architecture/DATABASE_DESIGN.md), [API](docs/architecture/API_CONTRACTS.md), [Events](docs/architecture/EVENT_PROTOCOL.md) |
| Agents | [Architecture](docs/agents/AGENT_ARCHITECTURE.md), [Roles](docs/agents/AGENT_ROLES.md), [Orchestration](docs/agents/ORCHESTRATION.md), [Model routing](docs/agents/MODEL_ROUTING.md), [Adapters](docs/agents/CODING_ADAPTERS.md), [Memory](docs/agents/MEMORY_SYSTEM.md), [Quality gates](docs/agents/QUALITY_GATES.md) |
| UX | [Design](docs/design/DESIGN.md), [Design system](docs/design/DESIGN_SYSTEM.md), [Pixel art](docs/design/PIXEL_ART_GUIDELINES.md), [AI Management](docs/design/AI_MANAGEMENT.md), [Virtual Office](docs/design/VIRTUAL_OFFICE.md) |
| Security | [Security](docs/security/SECURITY.md), [Sandbox](docs/security/SANDBOX_POLICY.md), [Permissions](docs/security/PERMISSION_MATRIX.md), [Privacy](docs/security/DATA_PRIVACY.md) |
| Delivery | [Development](docs/development/DEVELOPMENT_GUIDE.md), [Standards](docs/development/CODING_STANDARDS.md), [Testing](docs/development/TESTING_STRATEGY.md), [Acceptance](docs/development/ACCEPTANCE_CRITERIA.md), [Deployment](docs/development/DEPLOYMENT.md), [Roadmap](docs/development/ROADMAP.md) |
| Control | [Decision Log](docs/decisions/decision-log.md), [Traceability](docs/decisions/TRACEABILITY.md), [Open questions](docs/decisions/OPEN_QUESTIONS.md), [Progress](PROGRESS.md), [Tasks](tasks/README.md) |

## Implementation policy
Vertical-slice delivery with evidence-based dependency exits. Proposed Phase 00–09 plan; task packs are executable briefs, not executed code. Security, QA and review occur throughout, not only at release. Any proposed decision affecting confirmed scope requires Owner approval. No automatic timeline or estimates.

## V2.0 technical specifications
- [Agent State Machine](docs/specifications/AGENT_STATE_MACHINE.md)
- [Api Specification](docs/specifications/API_SPECIFICATION.md)
- [Benchmark Plan](docs/specifications/BENCHMARK_PLAN.md)
- [Database Erd](docs/specifications/DATABASE_ERD.md)
- [Database Schema](docs/specifications/DATABASE_SCHEMA.md)
- [Data Sync Protocol](docs/specifications/DATA_SYNC_PROTOCOL.md)
- [Dependency Compatibility](docs/specifications/DEPENDENCY_COMPATIBILITY.md)
- [Error Handling](docs/specifications/ERROR_HANDLING.md)
- [Event Protocol](docs/specifications/EVENT_PROTOCOL.md)
- [Performance Budget](docs/specifications/PERFORMANCE_BUDGET.md)
- [Recovery Protocol](docs/specifications/RECOVERY_PROTOCOL.md)
- [Sandbox Profiles](docs/specifications/SANDBOX_PROFILES.md)
- [Threat Model](docs/specifications/THREAT_MODEL.md)
- [Transition Guards](docs/specifications/TRANSITION_GUARDS.md)

[Contract drafts](contracts/README.md) · [SQL design](database/README.md) · [Validation index](validation/ACCEPTANCE_TESTS.md). V2.0 supersedes conflicting V1 proposals; confirmed decision log remains binding. 36 tasks, 0 implemented. Exact pins and runtime validation open.
