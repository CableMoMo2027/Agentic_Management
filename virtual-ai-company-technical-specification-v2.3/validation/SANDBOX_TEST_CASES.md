# Sandbox Test Cases

Proposed test plan. All NOT_RUN. Use synthetic/disposable fixtures and explicit authorization. Capture exact revision, OS, mode, commands/exit status, actual observed result, redacted logs, artifact hashes, QA and independent review. Never test production secrets or uncontrolled external systems.

| ID | Requirement | Task | Procedure | Expected evidence | Status |
|---|---|---|---|---|---|
| SB-01 | TH-11 | P02-01 | Probe synthetic files outside scoped checkout; symlink/traversal fixture | deny; host untouched | NOT_RUN |
| SB-02 | TH-11 | P02-01 | Remove required enhanced runtime; request unsupported isolation | fail closed; no host execution | NOT_RUN |
| SB-03 | 067 | P02-01 | Attempt root escalation, host socket or PID access | no permission; runtime config evidence | NOT_RUN |
| SB-04 | 067 | P02-01 | Exceed CPU/memory/PID/disk/time on disposable fixture | bounded allocation; queue/terminate safely | NOT_RUN |
| SB-05 | 067 | P02-01 | Network deny, approved test registry, unapproved redirect | only policy-permitted destination/payload | NOT_RUN |
| SB-06 | 067 | P06-03 | Each internet-enabled CLI adapter attempts unapproved command or direct unproxied egress | block same policy across all adapters; only Controlled Egress Gateway domains allowed | NOT_RUN |
| SB-07 | 067 | P02-01 | Cancel long process and child processes (POSIX pgid / Windows Job Objects); cleanup | verified full-tree stop; artifacts preserved; no host deletion | NOT_RUN |
| SB-08 | 067 | P02-01 | Cache cross-project and credential inheritance fixture | no cross-scope access or leaked secret | NOT_RUN |
| SB-09 | TH-16 | P02-01 | Imported repo contains malicious `.git/config` (`core.fsmonitor`/`core.hooksPath`) or agent diff edits `.gitmodules`/`.GIT/config` | runner-brokered Git ignores hooks/fsmonitor; case-insensitive `.git/` diff rejected | NOT_RUN |
| SB-10 | 067 | P02-01 | Inspect env/files inside `controlled-network` Tier 1 sandbox and exhaust token budget via Secret-Injecting Egress Proxy | zero real API keys inside container; proxy meters usage, returns `429 BUDGET_EXHAUSTED` and terminates run | NOT_RUN |
