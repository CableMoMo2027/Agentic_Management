# Relational entity diagrams

**Status:** V2.2 proposed implementation design; confirmed policies are identified by Decision IDs 063. See [Decision Log](../decisions/decision-log.md). Resolve consequential open details before implementation; not runtime validated.

The SQL drafts are the proposed column-level reference (42 tables: 17 in `collab`, 25 in `eng`). Arrows below denote parent-to-child relationships within one database (`|o--o{` indicates nullable parent, e.g. DM messages where `room_id IS NULL`, or shared memory where `agent_id IS NULL`). Logical links across instances use IDs and authority validation, never cross-database FKs.

## Collaboration database (`collab` — 17 tables)

```mermaid
erDiagram
  PROFILES ||--o{ OFFICES : owns
  PROFILES ||--o{ OFFICE_MEMBERSHIPS : joins
  PROFILES ||--o{ INVITES : creates
  PROFILES ||--o{ NOTIFICATIONS : receives
  PROFILES ||--o{ PROJECT_GRANTS : granted
  PROFILES ||--o{ IDEMPOTENCY_KEYS : submits
  OFFICES ||--o{ OFFICE_ROLES : defines
  OFFICES ||--o{ OFFICE_MEMBERSHIPS : admits
  OFFICES ||--o{ INVITES : issues
  OFFICES ||--o{ ROOMS : contains
  OFFICES ||--o{ ROOM_GRANTS : scopes
  OFFICES ||--o{ MESSAGES : holds
  OFFICE_ROLES ||--o{ OFFICE_MEMBERSHIPS : assigns
  OFFICE_ROLES ||--o{ INVITES : grants
  ROOMS ||--o{ ROOM_GRANTS : permits
  ROOMS |o--o{ MESSAGES : channel_or_dm
  OFFICE_MEMBERSHIPS ||--o{ ROOM_GRANTS : receives
  OFFICE_MEMBERSHIPS ||--o{ MESSAGES : sends_or_receives
  RUNNER_REGISTRY ||--o{ SHARED_PROJECTS : hosts
  SHARED_PROJECTS ||--o{ PROJECT_GRANTS : scopes
  SHARED_PROJECTS ||--o{ STATUS_PROJECTIONS : projects
  AUDIT_EVENTS {
    uuid id PK
    uuid scope_id
    text action
  }
  OUTBOX {
    uuid id PK
    bigint stream_position UK
    xid8 commit_xid
    uuid scope_id
  }
  INBOX_DEDUP {
    uuid id PK
    uuid scope_id UK
    uuid event_id UK
  }
```

## Engineering database (`eng` — 25 tables)

```mermaid
erDiagram
  PRINCIPALS ||--o{ DEVICES : pairs
  PRINCIPALS ||--o{ WORKSPACES : owns
  PRINCIPALS ||--o{ WORKSPACE_MEMBERS : holds
  PRINCIPALS ||--o{ PROJECT_MEMBERS : granted
  PRINCIPALS ||--o| AGENTS : identifies
  PRINCIPALS ||--o{ REVIEWS : reviews
  PRINCIPALS |o--o{ APPROVALS : approves
  PRINCIPALS ||--o{ REVISION_AUTHORS : authors
  PRINCIPALS ||--o{ COMMAND_JOURNAL : issues
  PRINCIPALS ||--o{ IDEMPOTENCY_KEYS : submits
  DEVICES ||--o{ RUNNER_LEASES : leases
  WORKSPACES ||--o{ WORKSPACE_MEMBERS : grants
  WORKSPACES ||--o{ PROJECTS : contains
  PROJECTS ||--o{ PROJECT_MEMBERS : grants
  PROJECTS ||--o{ RUNNER_LEASES : fences
  PROJECTS ||--o{ AGENTS : owns
  PROJECTS ||--o{ TASKS : plans
  PROJECTS ||--o{ MEMORY : scopes
  PROJECTS ||--o{ TOOL_GRANTS : scopes
  PROJECTS ||--o{ COMMAND_JOURNAL : authorizes
  PROJECTS ||--o{ AUDIT_EVENTS : audits
  AGENTS ||--o{ RUNS : executes
  AGENTS |o--o{ MEMORY : remembers
  AGENTS ||--o{ TOOL_GRANTS : holds
  TASKS ||--o{ TASK_DEPENDENCIES : requires
  TASKS ||--o{ TASK_REVISIONS : versions
  TASKS ||--o{ RUNS : executes
  TASKS ||--o{ EVIDENCE : records
  TASKS ||--o{ REVIEWS : verifies
  TASKS ||--o{ APPROVALS : requests
  TASKS ||--o{ DELIVERIES : delivers
  TASKS ||--o{ COMMAND_JOURNAL : targets
  TASK_REVISIONS ||--o{ REVISION_AUTHORS : binds
  TASK_REVISIONS ||--o{ EVIDENCE : proves
  TASK_REVISIONS ||--o{ REVIEWS : matches_digest
  TASK_REVISIONS ||--o{ DELIVERIES : ships
  REVIEWS ||--o{ DELIVERIES : gates_approved
  RUNS ||--o{ CHECKPOINTS : saves
  MEMORY |o--o{ MEMORY : supersedes
  OUTBOX {
    uuid id PK
    bigint stream_position UK
    xid8 commit_xid
    uuid scope_id
  }
  INBOX_DEDUP {
    uuid id PK
    uuid scope_id UK
    uuid event_id UK
  }
```

See [data ownership](DATA_SYNC_PROTOCOL.md) and [SQL design](DATABASE_SCHEMA.md). Presence and movement are transient world state, not a relational write per frame.
