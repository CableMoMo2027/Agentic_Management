# Threat model and abuse register

**Status:** V2.2 proposed implementation design; confirmed policies are identified by Decision IDs 016, 023, 048–050, 066, 067. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

## Trust boundaries and assets
Browser (untrusted input), identity/office host, cloud shared metadata, local runner/policy broker, sandbox (untrusted workloads), credential broker, external inference/media/MCP/Git, storage/backups. Assets: owner identity, grants, source, secret values, memory, review evidence, command integrity, host resources and voice privacy. No agent-supplied identity/permission, no passive AI listening, no cloud source replication. E2EE remote private streams gated until validated. Risks below are provisional severity, not measured findings. Review whenever a boundary, provider or capability changes.

| ID | STRIDE / AI threat | Severity candidate | Control | Test |
|---|---|---|---|---|
| TH-01 | Spoofing: stolen token/runner | High | issuer/audience/device proof, scoped expiring grants | SEC-01 |
| TH-02 | Tampering: stale revision/lease | High | compare-and-set, epoch fencing, audit | SEC-02 |
| TH-03 | Repudiation: fake approval | High | authenticated review identity, immutable evidence digest | SEC-03 |
| TH-04 | Disclosure: cross-workspace | Critical | scope FKs, backend auth + RLS (`SET LOCAL`), separate DB | SEC-04 |
| TH-05 | DoS: agent loops and resource exhaustion | High | resource admission, deadlines, budgets, kill | SEC-05 |
| TH-06 | Privilege escalation: unauthorized tool | Critical | deny default, typed policy outside model | SEC-06 |
| TH-07 | Prompt injection via repo/web/peer | High | untrusted content, scoped tools, validate actions | SEC-07 |
| TH-08 | Secret leakage / egress | Critical | scoped broker, redaction, controlled egress, permission | SEC-08 |
| TH-09 | Malicious dependencies/MCP | High | reviewed exact pins, trusted scripts and MCP permissions | SEC-09 |
| TH-10 | Memory poisoning | High | provenance, isolation, no implicit instruction authority | SEC-10 |
| TH-11 | Sandbox escape | Critical | hardened profile, no host fallback, enhanced isolation | SB-01, SB-02 |
| TH-12 | Media privacy / uninvited AI | High | admission, track grants, consent and revoke | SEC-11 |
| TH-13 | Fake completion/self-approval | High | actual QA, independent review (`reviewer != author`), DB-enforced approved delivery FK | SEC-12 |
| TH-14 | Replay/external effect ambiguity | High | journal/idempotency/dedup (`unique (scope_id, event_id)`)/reconciliation | REC-02 |
| TH-15 | Relay or sync leaks private data | Critical | allowlist, E2EE validated, no raw event forwarding | SEC-13 |
| TH-16 | Untrusted Git hooks/config RCE on trusted runner | Critical | hardened Git flags (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.ext.allow=never`), block `.git/` & `.gitmodules` writes | SB-09 |
| TH-17 | Localhost direct-runner CSRF / DNS rebinding | High | bind loopback only, strict `Host`/CORS `Origin` allowlists, non-cookie bearer/device proof | SEC-14 |
| TH-18 | Controlled-network DNS rebinding & IPv6-mapped SSRF | Critical | gateway resolves & pins validated IP, denies RFC 1918, loopback, link-local, CGNAT, Docker bridge & `::ffff:0:0/96` | SEC-15 |
| TH-19 | Browser cross-workspace cache / stale approval context | High | scope query keys by `(principalId, workspaceId, projectId)`, flush/unsubscribe on switch, server-verified `actionDigest` + `revision` | SEC-16 |
| TH-20 | LiveKit stale media token / zone-exit track lingering | High | media controller immediately calls LiveKit Server API (`UpdateSubscriptions` / `UpdateParticipant` / `RemoveParticipant`) on zone exit or revocation; never wait for JWT TTL | SEC-17 |

Risk-based policy: low read within grants; moderate writes/tests in scoped sandbox only; high-impact effects require explicit human action approval even Autopilot; forbidden privilege escalation, host fallback, cross-scope access and unauthorized egress are always denied. Risk evaluated from actual action/arguments/target, not role label. Revocation and emergency stop invalidate grants, stop new effects, terminate tracked processes (full process tree / Windows Job Objects) and mark unverified effects uncertain. Log decision ID, actor, scope, action digest, reason and outcome locally with redaction; never record secrets. Resolve exact permission matrix/crypto/grant TTL and severity methodology before enabling respective actions. No known unresolved critical/high findings at release; controls must be tested. References: https://owasp.org/www-community/Threat_Modeling ; https://genai.owasp.org/llm-top-10/ ; https://supabase.com/docs/guides/database/postgres/row-level-security .
