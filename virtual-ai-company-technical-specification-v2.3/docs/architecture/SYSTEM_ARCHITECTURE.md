# System architecture

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 008, 009, 010, 027, 037, 038, 039, 040, 041, 042, 043, 044, 050, 051. See [Decision Log](../../docs/decisions/decision-log.md).

## Confirmed topology constraints
Modular NestJS/Fastify core, independent Office Host and Project Runner, browser UI, separately managed media and sandbox. Core/Office Host local baseline; cloud assistance for shared services is authorized, cloud core/world hosting is not selected. Co-location allowed, not required. Runner-local PostgreSQL holds execution state. One authorized runner per shared project. No automatic failover or cloud execution.

## Proposed module responsibilities
| Module | Authority |
|---|---|
| Identity/admission | Supabase Auth identity; core validates membership and invitations |
| Office/world | Office Host validates positions, collision/room state; Socket.IO publishes ephemeral snapshots |
| Collaboration | Core authorized shared chat/inbox; Supabase Realtime delivers authorized events |
| Projects | Core stores allowed metadata; runner owns local task execution, repo and checkpoint |
| Runner policy | Local device trust, scoped grants, approval and sandbox enforcement |
| Media | LiveKit endpoint authorized per session; trusted media controller enforces rooms/subscriptions |
| Sync/relay | Validated boundary; never a generic unrestricted proxy |

## Failure boundaries
Cloud outage: local mode and already-authorized local tasks continue only with available dependencies and valid grants; shared state may be stale. Office Host offline: live world unavailable; shared cloud functions may remain. Runner offline: no new execution; reconnect reconciles pending side effects. Media outage: no silent local-to-cloud failover. Local DB unavailable: stop operations requiring durable state. All errors visible and scoped.

Deployment topology, TLS/NAT traversal, service supervision, cloud hosting/cost and capacity are open. Do not treat a room code as a transport.
