# Security architecture and threat model

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 008, 010, 012, 013, 016, 023, 028, 042, 048, 049, 050, 052, 059. See [Decision Log](../../docs/decisions/decision-log.md).

## Binding boundaries
Separate authentication, office membership, project permissions, machine-owner consent, device trust, agent grants and high-risk approval. Enforce at core and runner, with RLS defense in depth. No elevated browser DB credentials. Fail closed for missing isolation, stale/revoked grant or unsupported policy. Default local private execution data; external inference/media/export separately authorized.

| Threat | Required control / proposed implementation |
|---|---|
| Cross-tenant IDOR | verify resource membership on every HTTP, event, media and runner request; negative tests |
| Prompt injection / untrusted skills | treat content as data; validate tools outside model; explicit grants |
| Sandbox escape / secret exfiltration | scoped mounts, least privilege, no daemon socket, network/secret broker, resource limits; adversarial tests |
| Replay / stolen device | pair keys, verify issuer/audience/expiry, command ID/digest/revision, revocation and dedup |
| Cloud leak | explicit metadata allowlist, local secrets, redacted logs; sensitive remote stream blocked until E2EE validated |
| Audio leak | media authorization, private zone transitions, consent; test actual unauthorized track reception |
| Dependency tampering | pin versions, review lifecycle scripts/images, audit and signed release proposal |
| False completion | revision-bound QA/Tech Lead gate outside adapter/model control |

Exact threat severity taxonomy, identity linking, cryptographic protocol, secret storage, grant TTL, retention, audit and penetration testing plan open. Security acceptance is evidence of tested controls, not proof of no vulnerabilities.

## V2.0 detailed specifications
- [THREAT_MODEL](../specifications/THREAT_MODEL.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
