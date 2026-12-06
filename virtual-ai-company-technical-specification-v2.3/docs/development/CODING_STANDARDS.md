# Coding standards

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 019, 045, 047, 052, 058, 060. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed strict TypeScript, Zod, Biome primary linter/formatter, ESLint only needed rules, enforced package boundaries and AGENTS.md. Node.js LTS runtime, Bun workspace manager, Turborepo local cache.

Proposed standards: narrow typed interfaces; validate external inputs; structured error codes; explicit cancellation/timeouts; deterministic tests; no `any` as shortcut or ignored errors; authorization at trust boundary; transactions for durable state; idempotency for retryable actions; avoid hidden global mutable state. Separate UI/server/frame state. Use scoped query and explicit ownership; no browser imports of privileged modules. Avoid speculative dependencies and dead code. Store no secrets in code/logs; sanitize external input. Review real diff and evidence. Package scripts, lint rules, format and version policy pending. User projects retain their own stack and standards.
