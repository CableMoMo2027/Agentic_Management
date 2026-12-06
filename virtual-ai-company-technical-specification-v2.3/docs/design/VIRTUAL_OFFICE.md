# Human Virtual Office

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 004-A, 004-B, 020, 021, 022, 023, 024, 025, 026, 027, 028, 029, 031, 057. See [Decision Log](../../docs/decisions/decision-log.md).

## MVP
Invite link/code, authenticated membership, avatar customization/presets, authoritative multiplayer, chat/DM/presence, spatial voice and private rooms, screen sharing, template selection, on-demand AI conversations. Proposed template zones: open workspace, private meeting room, lounge, AI consultation. Counts and layouts open.

Room membership, host reachability and media permission checked separately. Whisper/Normal/Shout/custom range are long-term confirmed; exact MVP modes/radii pending. **Spatial Hysteresis:** open-area proximity subscriptions use Schmitt-trigger enter/exit radii (e.g. subscribe at distance ≤ R, unsubscribe at ≥ R + 1 tile with ~300 ms debounce) to prevent LiveKit API subscription thrashing along zone boundaries. Private zone overrides range with **zero hysteresis**: the trusted media controller must enforce subscriptions server-side via LiveKit Server API (`UpdateSubscriptions` / `UpdateParticipant` / `RemoveParticipant`) immediately on zone exit or membership revocation (never relying on client mute or waiting for JWT expiry). Screen sharing explicit start/stop; consent before capture. Default live-only no retained transcript/audio. AI invited explicitly, visible participation, no passive listening, returns to assigned workspace; project task requires separate grant. **AI Voice Barge-In:** when LiveKit/client VAD signals `speech_started` during an active AI reply, the runner immediately aborts active LLM/TTS streams via `AbortController` and stops publishing the AI audio track (<150 ms target). Office owner/browser disconnect not equivalent to service shutdown.

Long-term authorized editor (walls, doors, furniture, zones validated), host transfer, advanced avatar, meeting summary/recording modes and extensible collaboration; full editor and advanced recording/summary deferred from MVP. Host-transfer rollout and full notification details pending. No automatic host failover.
