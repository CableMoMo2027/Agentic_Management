# Typed errors and bounded repair

**Status:** V2.2 proposed implementation design; confirmed policies are identified by Decision IDs 015, 064, 065, 069. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

| Category | Examples | Policy |
|---|---|---|
| transient | 429, eligible 5xx, connection failure | respect Retry-After, exponential backoff + jitter within total deadline and budget |
| permanent | invalid credentials, invalid input | stop and actionable redacted notification |
| resource | memory/disk/token/cost exhausted | pause/queue, reduce concurrency, approval to increase budget |
| quality | build/test/review failed | bounded diagnose, scoped repair (`tasks.repair_count`), actual retest/review |
| security | revoked grant, sandbox unavailable | fail closed, stop, audit, no automatic retry |
| uncertain | crash/timeout after possible external effect | reconcile; no blind replay |

Structured error (aligned with RFC 9457 `Problem` in [openapi.yaml](../../contracts/openapi.yaml)): `category`, safe `code`, `correlationId`, `retriable` flag, optional integer delta-seconds `retryAfter` (matching HTTP `Retry-After`), optional `instance` and redacted `detail` (no stack/path/token to remote client). Coordinate retry budget across SDK/runner/orchestrator; disable or account for nested retries. Persist `tasks.repair_count` transactionally so restarts cannot reset bounded repair limits.

**Tool-output & context protection:** Enforce a mandatory inline byte cap on every tool/command output returned into model context (rejecting binary blobs in text readers), spilling full logs/outputs to protected local artifact files with hash and range-read access so a massive build log or lockfile cannot exhaust RAM or spike single-turn token cost. Verify remaining per-turn and per-task token/cost/wall-clock budgets *before* every model invocation.

Candidate initial policy 3 retries after first request, 3 repair/review loops, backoff base 2s cap 30s with jitter; not ratified. Honor `Retry-After` (if outside deadline pause rather than shorten). Circuit breaker per provider/account/operation scope: closed normal, open blocks calls after threshold, half-open limited probe, success closes/failure reopens. Persist or reconstruct policy state safely on restart; thresholds and cooldown open. No automatic external fallback. Never disable checks or modify requirements to pass. Escalate when unsafe, unresolved or over budget; inbox includes safe error/action/evidence. References: https://learn.microsoft.com/en-us/azure/architecture/best-practices/transient-faults ; https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker ; https://www.rfc-editor.org/rfc/rfc9110.html .
