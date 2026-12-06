# Adaptive performance budgets

**Status:** V2.3 proposed implementation design; confirmed policies are identified by Decision IDs 059, 067, 068. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

Confirmed strategy: reference RAM tier 16 GB, 10 concurrent office users test target, adaptive 30/60 FPS, measure CPU/RAM, latency, startup, network and AI cost/quality. Economy 8 GB cloud-assisted and 32+ GB performance are candidate tiers, not guaranteed minimums. All numeric limits below except confirmed tier/user count and rendering strategy are proposed, subject to calibration and Owner review.

| Metric | Candidate budget | Measurement |
|---|---|---|
| Cloud-assisted idle | <=2 GiB | incremental platform memory incl browser/runner/container overhead |
| Full local idle | <=4 GiB | same + Minimal Local Supabase infrastructure |
| Host headroom | >=4 GiB | available memory, avoid double counting VM/container memory |
| Warm runner start | <=15 s | trigger to authenticated ready |
| Local API p95 | <=200 ms | non-model local CRUD; report p50/p99 too |
| Local realtime p95 | <=250 ms | authoritative update to client on controlled network |
| Desktop / economy | 60 / 30 FPS | frame times ~16.67 / 33.33 ms, report percentile and drops |
| LCP / INP / CLS | <=2.5 s / <=200 ms / <=0.1 | field p75 where available; lab proxies labeled |
| Soak | >=30 min | fixed scenario, error/heap/queue trends |

## Minimal Local Infrastructure & Memory Controls (16 GB Reference Tier)
- **Minimal Local Supabase Profile:** Default full Supabase Compose stacks (~10–12 containers, ~3–4.5 GiB) exceed the 16 GB idle budget. The local runtime profile enables only required services: tuned `postgres` (`shared_buffers=256MB`, `work_mem=4MB`, `max_connections=50`), `gotrue` (Auth), and conditional `realtime` (enabled only in local-only collaboration mode; disabled in Hybrid mode where cloud handles collaboration). Disable `supabase-studio`, `analytics`/`logflare`, `storage-api`, `imgproxy`, `edge-runtime`, `postgres-meta`, and `supavisor` by default (NestJS/Runner use direct connection pools to local Postgres), targeting ~0.5–0.8 GiB local DB overhead (verify actual RAM delta in P00-03).
- **Ephemeral Sandboxes:** Provision containers on-demand per active run and remove immediately on idle; never keep six warm containers permanently running for six logical roles.
- **Host VM & Browser Controls:** Preflight recommends bounded `.wslconfig` memory caps on Windows Docker Desktop/WSL2. Lazy-load Phaser/Monaco/xterm.js; pause Phaser rendering (`game.loop.sleep()` / `scene.pause()`) when hidden, backgrounded or in Engineering Focus view.

Exclude user project builds and local inference from idle figures, report them separately in active/peak; include both in real resource admission. CPU and GPU/VRAM if measurable; mark unsupported metrics unknown. Scheduler uses min of CPU, memory, PID, disk, token/cost, policy and task DAG limits; no fixed six active containers. Reserve for OS and interactive Owner, queue under pressure, avoid OOM and do not silently drop quality gates. Apply hysteresis to prevent rapid oscillation; exact thresholds open. Batch world events, index queries, use scoped cache and context-efficient retrieval; never trim required security/review context. Dashboard uses actual measurements with timestamp, scope and unavailable status, redacted/local by default. References: https://web.dev/articles/defining-core-web-vitals-thresholds ; https://nodejs.org/api/perf_hooks.html ; https://docs.docker.com/engine/containers/resource_constraints/ .
