# Open questions and proposed design register

All 76 interview decisions are confirmed; these are unresolved implementation choices, not pending interview decisions. Resolve at the relevant milestone before consequential implementation. Do not silently choose sensitive defaults.

| ID | Open question | Resolve before | Decisions |
|---|---|---|---|
| OQ-01 | Product name, brand, visual tokens/assets/license, supported browser/mobile controls | P05-01 / P07-01 | 030–036 |
| OQ-02 | Repository location, Node/Bun/SDK versions, native dependencies, OS and runtime licensing | P00-03 | 041,048,051,058 |
| OQ-03 | Local/cloud core/host topology, remote office reachability, HTTPS/NAT/TURN, cloud plans/cost | P01-03 / P07-03 | 008,009,037,044,050 |
| OQ-04 | Identity issuer/account linking, local login methods, MFA, device pairing, grant expiry/revocation | P01-01 / P01-02 | 020,049 |
| OQ-05 | Schema/migrations, RLS roles, encryption/backup, sync allowlist/conflicts | P01-01 / P08-01 | 042,027 |
| OQ-06 | Sandbox risk taxonomy, image policy, resource limits, egress, secret broker and native tool scope | P02-01 | 016,048 |
| OQ-07 | Reviewer identity implementation, approval defaults, high-risk classes, retry limit and evidence policy | P02-03 | 012,015,019,059 |
| OQ-08 | Exact model versions, local engine, provider auth eligibility/terms, pricing, routing/cost caps | P02-02 / P06-01 | 007,047,055 |
| OQ-09 | Skills/MCP transports, retrieval/retention, optional pgvector, concurrency and context limits | P03-02 | 011,013,014 |
| OQ-10 | Supported web framework/import matrix, repo size, preview and deployment scope | P03-03 | 056 |
| OQ-11 | Editor language services, PTY OS support, permissions/reconnect, external IDE scope | P04-02 | 046 |
| OQ-12 | Template count, avatar options, layout customization depth, world tick/capacity and host transfer rollout | P05-02 / P07-01 | 026,027,031,034,043,057 |
| OQ-13 | Media subscription policy, ranges, consent, STT/TTS, retention and long-term summary rollout | P07-03 / P07-04 | 022–025,044,057 |
| OQ-14 | Relay protocol, E2EE, device keys, durable command semantics and gateway hosting | P08-02 | 050 |
| OQ-15 | Installer, service manager, signed update, backup/restore and OS matrix | P08-03 | 051 |
| OQ-16 | Reference hardware/workloads, acceptance thresholds, coverage, concurrency, cost and release channel | P00-03 then P09-01 | 052,059,060 |
| OQ-17 | Timeline, staffing, budget and final artifact distribution | before release planning | 060,061 |

Confirmed documentation requirements: English technical docs, separate V1/V2, traceability, validation, handoff and mandatory independent review. Proposed file paths, exact task count and Phase 00–09 schedule remain design choices. No implementation or live verification. Preserve all user-approved choices and record any explicit revision in Decision Log.

## Session 07 implementation blockers
- OQ-18 (062, P00-03): exact pins, lockfile, lifecycle trust, service bundle, supported OS and actual matrix; historical Node candidates are not validated pins.
- OQ-19 (063, P01-04): SQL draft review, exact runtime roles/RLS SQL, identity mapping, retention/encryption and migration/restore evidence; cross-instance authority.
- OQ-20 (064, P00-04/P08-02): full official validator conformance, generated Zod/API drift, transport binding, E2EE, cursor and command TTL.
- OQ-21 (065, P03-04): final state names, transition implementation, author/reviewer identity mapping, lease/fencing mechanics and workflow migration. No self-approval is confirmed, not optional.
- OQ-22 (066/067, P02-01): concrete profile/image/disk/network enforcement, risk threshold, grant TTL, secret broker, OS/runtime compatibility and isolation evidence.
- OQ-23 (068, P00-03/P09-03): exact CPU/OS, calibrated budgets, workload, regression threshold and real benchmarks; 16 GB reference tier and 10-user test target confirmed.
- OQ-24 (069, P02-04/P08-03): retries, timeouts, breaker thresholds, checkpoint atomicity, restore/retention/RPO/RTO and real fault injection.
- OQ-25 (070, P00-04/P09-02): full spec tooling validation and actual implementation/release evidence.
