# Memory and context

**Status:** documentation baseline; binding scope comes from Decision Log. Design details below are proposals unless explicitly identified as confirmed.

**Decision references:** 014, 015, 018, 042. See [Decision Log](../../docs/decisions/decision-log.md).

Confirmed: local shared project memory, per-agent memory and task-local context. Separate verified requirements/decisions/contracts from unverified agent notes. Track provenance, correction and deletion; no implicit cross-project memory. Memory access does not grant tools or disclosure.

Proposed data categories: verified facts (source ID/revision), agent notes (author/confidence/provenance), task context (run/checkpoint), artifacts (local references), retrieval index (optional pgvector). Filter scope before retrieval, validate citations, cap context budget, compact with provenance retained, allow user correction/deletion and retention. Do not store raw credentials. External model prompt construction uses an explicit permitted context selection. Test cross-workspace denial, stale notes, deletion and resume; retention, embeddings provider, vector search and schema open.
