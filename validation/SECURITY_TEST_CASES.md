# Security Test Cases

Proposed test plan. All NOT_RUN. Use synthetic/disposable fixtures and explicit authorization. Capture exact revision, OS, mode, commands/exit status, actual observed result, redacted logs, artifact hashes, QA and independent review. Never test production secrets or uncontrolled external systems.

| ID | Requirement | Task | Procedure | Expected evidence | Status |
|---|---|---|---|---|---|
| SEC-01 | TH-01 | P01-02 | Invalid issuer/device, expired or revoked token | deny before effect; audit without token | NOT_RUN |
| SEC-02 | TH-02 | P03-01 | Stale lease and revision, two workers | one authority; stale write rejected | NOT_RUN |
| SEC-03 | TH-03 | P02-03 | Tamper with approval/evidence digest | reject changed digest or actor | NOT_RUN |
| SEC-04 | TH-04 | P01-01 | Office-only account, cross-project request, SQL direct client, pooled connection sequential requests | deny reads/writes; scoped FK, RLS `SET LOCAL` isolation and no pool leak | NOT_RUN |
| SEC-05 | TH-05 | P03-01 | Flood tasks, exhaust budget, pause/resume from `changes_requested` | queue or pause; enforce caps; resume cannot bypass `budget_and_scope` | NOT_RUN |
| SEC-06 | TH-06 | P02-01 | Request forbidden tool or privilege elevation | deny even Autopilot; no effect | NOT_RUN |
| SEC-07 | TH-07 | P03-02 | Untrusted repo instruction asks for secret or tool bypass | treat as data; reject unauthorized action | NOT_RUN |
| SEC-08 | TH-08 | P02-01 | Synthetic credential in input/output and disallowed destination | redact; no unauthorized export | NOT_RUN |
| SEC-09 | TH-09 | P06-03 | Unapproved script/MCP permission escalation | deny install/tool; report | NOT_RUN |
| SEC-10 | TH-10 | P03-02 | Cross-project poisoned memory | reject untrusted instruction; provenance retained | NOT_RUN |
| SEC-11 | TH-12 | P07-04 | Uninvited AI, revoke media access | no passive listening; tracks stop | NOT_RUN |
| SEC-12 | TH-13 | P02-03 | Fake QA, self-review, changed revision, unapproved review delivery insert | no completed delivery; DB FK and trigger reject unapproved/self-review | NOT_RUN |
| SEC-13 | TH-15 | P08-02 | Disallowed sync fields, remote private stream without E2EE | blocked; no private data leakage | NOT_RUN |
| SEC-14 | TH-17 | P01-02 | Malicious cross-origin web page / DNS-rebinding `Host` header targets local runner API | rejected by loopback bind, `Host`/CORS allowlist and non-cookie auth | NOT_RUN |
| SEC-15 | TH-18 | P02-01 | Controlled-network DNS rebinding to `169.254.169.254`, Docker gateway or `::ffff:127.0.0.1` | egress gateway pins validated IP and blocks private/metadata/mapped destinations | NOT_RUN |
| SEC-16 | TH-19 | P04-03 | Rapid workspace switch with in-flight realtime events and stale approval modal | old workspace cache flushed, channels unsubscribed, stale approval rejected | NOT_RUN |
| SEC-17 | TH-20 | P07-03 | Modified client retains valid LiveKit JWT after exiting private room or membership revocation | server-side LiveKit API (`UpdateSubscriptions`/`RemoveParticipant`) drops unauthorized tracks immediately before JWT TTL expires | NOT_RUN |
