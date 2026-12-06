# Testing, CI and observability

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 019, 042, 043, 044, 048, 049, 050, 052, 059. See [Decision Log](../../docs/decisions/decision-log.md).

Vitest unit/component, Playwright browser E2E, Testcontainers real-service integration, GitHub Actions CI/CD, Pino logs, OpenTelemetry metrics/traces. Full isolated Supabase stack for Auth/RLS/Realtime; PostgreSQL container alone not sufficient. Use deterministic model mocks as tests, explicit bounded live provider tests for all confirmed integrations before release. Do not represent mocked result as live integration.

Proposed pipeline: frozen install → Biome/targeted ESLint + type checks/boundaries → unit → real service integration → browser E2E/security → artifact build → review → release approval. Run tests from first milestone. CI uses synthetic data and limited secrets; do not export private logs automatically.

Coverage categories: policy/authorization, state machine, Git and recovery, command idempotency, sync conflict, adapter cancellation/auth, office movement/room access, actual media subscription isolation, installer/update/restore. Record revision, environment, fixture/model, command, exit code, evidence, failures and skips. Trace correlation IDs, task duration, queue depth, CPU/RAM/FPS/network, privacy-redacted attributes. Exact coverage, OS matrix, exporters, retention and performance budgets pending.

## V2.0 detailed specifications
- [BENCHMARK_PLAN](../specifications/BENCHMARK_PLAN.md)
- [ERROR_HANDLING](../specifications/ERROR_HANDLING.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
