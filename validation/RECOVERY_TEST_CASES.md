# Recovery Test Cases

Proposed test plan. All NOT_RUN. Use synthetic/disposable fixtures and explicit authorization. Capture exact revision, OS, mode, commands/exit status, actual observed result, redacted logs, artifact hashes, QA and independent review. Never test production secrets or uncontrolled external systems.

| ID | Requirement | Task | Procedure | Expected evidence | Status |
|---|---|---|---|---|---|
| REC-01 | 069 | P02-02 | Inject 429 Retry-After then success and persistent 5xx | honor wait, bounded budget, breaker | NOT_RUN |
| REC-02 | TH-14 | P02-03 | Crash before/after external effect before receipt; resend ID | reconcile; unknown blocked; no blind replay | NOT_RUN |
| REC-03 | 069 | P02-03 | Restart with valid checkpoint, then corrupt digest | resume safe; corruption blocks | NOT_RUN |
| REC-04 | 069 | P03-03 | Build/test fails then repair; exhaust repair budget | actual retest/re-review, escalation | NOT_RUN |
| REC-05 | 069 | P03-01 | RAM pressure, stale lease, OOM | queue/recover under valid lease; no duplicate worker | NOT_RUN |
| REC-06 | 069 | P08-01 | Duplicate/gap/out-of-order sync; revoke before replay | dedup and snapshot; revoked access denied | NOT_RUN |
| REC-07 | 069 | P02-03 | Cancel or revoke during execution then restart | no automatic resume; verified stop or uncertain | NOT_RUN |
| REC-08 | 069 | P06-01 | Invalid key, provider outage, cost limit | pause/notify; no unauthorized fallback | NOT_RUN |
| REC-09 | 069 | P08-03 | Restore DB/artifact backup in disposable environment | coherent hashes and revision; measure RPO/RTO, not assert unagreed thresholds | NOT_RUN |
| REC-10 | 069 | P02-04 | Simulate host sleep / wall-clock jump exceeding heartbeat while lease active | monotonic timer detects jump; pauses execution and revalidates lease/grants via DB `now()` before next tool effect | NOT_RUN |
| REC-11 | 069 | P08-03 | Restore local DB whose `runner_leases.epoch` lags cloud `shared_projects.authority_epoch` and diverges from worktree | post-restore procedure flags divergent tasks `blocked` and bumps epoch above `max(local, cloud)` after Owner confirmation; sync resumes cleanly | NOT_RUN |
