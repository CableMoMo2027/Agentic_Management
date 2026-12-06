# Data privacy and consent

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 007-A, 007-B, 008, 014, 023, 024, 025, 029, 042, 044, 049, 050, 052. See [Decision Log](../../docs/decisions/decision-log.md).

| Data | Default boundary |
|---|---|
| Accounts, shared office, permitted metadata/chat | authorized cloud or local services by mode |
| Source, worktrees, private workspace/memory, checkpoints, raw logs | local only by default |
| Credentials/provider keys | protected local store; never browser admin or shared records |
| Shared task progress/notifications | explicitly allowed minimal summary, scoped recipients |
| Voice/meeting artifacts | live-only default; local retained artifacts after consent |
| Model prompts/outputs | only authorized inference, context minimization |
| Telemetry | local sensitive traces; explicit opt-in external export |

No automatic full replication. For recording/transcription obtain informed consent before capture, display state, handle join/withdraw/stop, enforce deletion/retention and recipient scope. Long-term summary-only/transcript+summary/audio+transcript+summary modes; advanced automation deferred in MVP. AI never passively listens. External speech processing separately authorized; private local media never silently falls back to cloud. Sensitive remote editor/terminal require validated E2EE and explicit permission. Retention, deletion mechanics, encryption, data classifications and metadata allowlist open. Verify outbound payloads and redaction in tests.

## V2.0 detailed specifications
- [DATA_SYNC_PROTOCOL](../specifications/DATA_SYNC_PROTOCOL.md)
The linked V2.0 design supersedes earlier conflicting proposals, not confirmed owner decisions.
