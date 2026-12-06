# Performance Test Cases

Proposed test plan. All NOT_RUN. Use synthetic/disposable fixtures and explicit authorization. Capture exact revision, OS, mode, commands/exit status, actual observed result, redacted logs, artifact hashes, QA and independent review. Never test production secrets or uncontrolled external systems.

| ID | Requirement | Task | Procedure | Expected evidence | Status |
|---|---|---|---|---|---|
| PERF-01 | 068 | P09-01 | Measure baseline and idle in cloud-assisted/full local | host delta, process/VM scope, RAM/CPU; compare proposed budget | NOT_RUN |
| PERF-02 | 068 | P09-01 | Cold/warm startup fixed revision | time to authorized readiness, repetitions | NOT_RUN |
| PERF-03 | 068 | P09-01 | Local CRUD and realtime under fixed load | p50/p95/p99, errors, no AI provider latency included | NOT_RUN |
| PERF-04 | 068 | P09-01 | 10 simultaneous office users, voice/chat/movement | frame times/FPS, latency and errors; 30-min candidate soak | NOT_RUN |
| PERF-05 | 068 | P05-02 | Desktop/economy render and offscreen mode | 30/60 FPS target, frame drops, adaptive transitions | NOT_RUN |
| PERF-06 | 068 | P09-01 | Normal/impaired network, reconnect | packet loss/latency profile, no unauthorized replay | NOT_RUN |
| PERF-07 | 068 | P06-01 | Fixed AI task across authorized provider paths | latency, token/cost, QA/Tech Lead quality, unknown usage explicit | NOT_RUN |
| PERF-08 | 068 | P03-01 | Admission on 16GB host and candidate low/high tiers | queue, headroom, no OOM, capacity not guaranteed | NOT_RUN |
| PERF-09 | 068 | P04-03 | Web vitals and lazy load | field p75 or lab proxy labeled; LCP/INP/CLS | NOT_RUN |
