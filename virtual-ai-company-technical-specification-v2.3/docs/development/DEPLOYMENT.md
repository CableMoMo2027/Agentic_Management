# Deployment and operations

**Status:** documentation baseline (updated V2.3); binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 008, 009, 027, 037, 042, 044, 048, 049, 050, 051, 052, 068. See [Decision Log](../../docs/decisions/decision-log.md).

| Mode | Required service behavior |
|---|---|
| Cloud office-only | browser + approved shared cloud services + reachable authorized office host/media; no local agent execution on office-only client |
| Local | browser/local core/host + secured Minimal Local Supabase Compose (`postgres` + `gotrue` + `realtime`), authorized local media if used, local runner/sandbox for AI; no mandatory cloud |
| Hybrid | shared Supabase Cloud + Minimal Local Supabase (`postgres` + `gotrue`, local `realtime` disabled) + local runner; authorized LiveKit endpoint per session; selective sync and optional E2EE relay |

Core/office host cloud hosting not chosen. Office remote reachability distinct from runner relay; room code alone insufficient. Runner installer/service independent of browser; Compose uses the **Minimal Local Supabase Profile** (excluding `studio`, `analytics`/`logflare`, `storage`, `imgproxy`, `edge-runtime`, `postgres-meta`, `supavisor` by default) to stay within the 16 GB host idle RAM budget. Do not require office-only members to install Docker. Proposed installer preflight: OS/runtime support, disk/RAM/ports, Windows `.wslconfig` memory-cap check where WSL2 is used, existing volumes, dependency licensing, user consent, secure configuration, pairing, service health. Preserve data on upgrade and rollback; backup restore tested. No plaintext credentials in manifests or logs. Do not bundle third-party runtime without permission. Production HTTPS/TURN, hosting plans, OS service manager, update signing, backup encryption and resource budgets pending.
