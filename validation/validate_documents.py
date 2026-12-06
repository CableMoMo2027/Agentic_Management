# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pyyaml>=6.0",
#   "jsonschema>=4.20",
# ]
# ///
"""Offline documentation and contract invariant checks (V2.2); not official API conformance or runtime tests.
Run: uv run validation/validate_documents.py  (or: python validation/validate_documents.py with PyYAML & jsonschema).
This is a standalone document checker, not a platform runtime dependency.
"""
from collections import deque
from pathlib import Path
import copy
import json
import re
import yaml
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parents[1]
IGNORED_DIRS = {'node_modules', '.git', '.turbo', '.next', 'dist', 'build', 'coverage', '__pycache__'}


def iter_repo_files(pattern: str):
    for p in ROOT.rglob(pattern):
        if any(part in IGNORED_DIRS for part in p.relative_to(ROOT).parts):
            continue
        yield p


def read_utf8(p: Path | str) -> str:
    path = p if isinstance(p, Path) else ROOT / p
    return path.read_text(encoding='utf-8')


def check(ok: bool, msg: str) -> None:
    if not ok:
        raise AssertionError(msg)


# 1. Decisions
log = read_utf8('docs/decisions/decision-log.md')
ids = set(re.findall(r'^\| (\d{3}(?:-[A-Z])?) \|.*?\| Confirmed \|', log, re.M))
check(len(ids) == 76, f'expected 76 confirmed IDs, got {len(ids)}')
check(not re.search(r'^\| \d{3}(?:-[A-Z])? \|.*?\| Pending \|', log, re.M), 'pending decision row')

# 2. Tasks, DAG acyclicity, zero orphaned tasks, and reciprocal traceability
tasks: dict[str, list[str]] = {}
taskids: dict[str, set[str]] = {}
for p in sorted(ROOT.glob('tasks/PHASE_*.md')):
    for b in re.split(r'(?=^## P\d\d-\d\d —)', read_utf8(p), flags=re.M)[1:]:
        k = re.match(r'## (P\d\d-\d\d)', b)[1]
        check(k not in tasks, 'duplicate task ' + k)
        tasks[k] = re.findall(r'P\d\d-\d\d', re.search(r'^- Dependencies: (.*)$', b, re.M)[1])
        taskids[k] = set(re.search(r'^- Decisions: (.*)$', b, re.M)[1].split())
        check(taskids[k] <= ids, 'unknown decision ' + k)
        check(re.search(r'^- Status: (?:NOT_STARTED|IN_PROGRESS|NEEDS_REVIEW|BLOCKED|DONE)$', b, re.M), 'status ' + k)
        check('**Acceptance / required evidence:**' in b and '**Handoff:**' in b, 'missing task evidence ' + k)

check(len(tasks) == 36, f'expected 36 tasks, got {len(tasks)}')
seen: set[str] = set()
active: set[str] = set()


def visit(k: str) -> None:
    check(k in tasks, 'missing dependency ' + k)
    check(k not in active, 'cycle ' + k)
    if k in seen:
        return
    active.add(k)
    for dep in tasks[k]:
        visit(dep)
    active.remove(k)
    seen.add(k)


for k in tasks:
    visit(k)

# Verify every task feeds P09-02 (no dangling leaves)
reachable_from_release: set[str] = set()
q_rel = deque(['P09-02'])
while q_rel:
    cur = q_rel.popleft()
    if cur in reachable_from_release:
        continue
    reachable_from_release.add(cur)
    for dep in tasks[cur]:
        q_rel.append(dep)
orphans = set(tasks) - reachable_from_release
check(not orphans, f'dangling tasks not feeding P09-02: {sorted(orphans)}')

trace: dict[str, set[str]] = {}
for line in read_utf8('docs/decisions/TRACEABILITY.md').splitlines():
    m = re.match(r'^\| (\d{3}(?:-[A-Z])?) \|.*\| ([^|]+) \|$', line)
    if m:
        check(m[1] not in trace, 'duplicate trace ' + m[1])
        trace[m[1]] = set(re.findall(r'P\d\d-\d\d', m[2]))
check(set(trace) == ids, 'trace coverage')
for k in ids:
    check(trace[k] and trace[k] == {t for t, v in taskids.items() if k in v}, 'trace mismatch ' + k)

# 3. Local markdown file links and heading anchors
links = 0
for p in iter_repo_files('*.md'):
    text = read_utf8(p)
    for m in re.finditer(r'\]\(([^)\s]+)\)', text):
        target = m[1]
        if target.startswith(('http:', 'https:', 'mailto:')):
            continue
        file_part, _, anchor = target.partition('#')
        q = (p.parent / file_part).resolve() if file_part else p
        check(q.is_relative_to(ROOT) and q.exists(), f'broken link {p.relative_to(ROOT)} -> {target}')
        if anchor and q.suffix == '.md':
            slugs = {
                re.sub(r'[^\w\- ]', '', x.lower()).replace(' ', '-')
                for x in re.findall(r'^#+\s+(.+)$', read_utf8(q), re.M)
            }
            check(anchor in slugs, f'bad anchor {p.relative_to(ROOT)} -> {target}')
        links += 1

# 4. Parse machine-readable files + zero YAML anchors
for p in iter_repo_files('*.json'):
    json.loads(read_utf8(p))
for p in iter_repo_files('*.yaml'):
    raw_yaml = read_utf8(p)
    check(not re.search(r'[&*]id\d+\b', raw_yaml), f'anonymous YAML anchor/alias found in {p.relative_to(ROOT)}')
    yaml.safe_load(raw_yaml)

o = yaml.safe_load(read_utf8('contracts/openapi.yaml'))
a = yaml.safe_load(read_utf8('contracts/asyncapi.yaml'))
e = json.loads(read_utf8('contracts/schemas/event.schema.json'))
life = json.loads(read_utf8('contracts/schemas/lifecycle.json'))


def lookup_pointer(doc: dict, ref: str):
    check(ref.startswith('#/'), 'nonlocal ref ' + ref)
    v = doc
    for part in ref[2:].split('/'):
        v = v[part.replace('~1', '/').replace('~0', '~')]
    return v


def check_refs(node, doc: dict) -> None:
    if isinstance(node, dict):
        if '$ref' in node:
            lookup_pointer(doc, node['$ref'])
        for v in node.values():
            check_refs(v, doc)
    elif isinstance(node, list):
        for v in node:
            check_refs(v, doc)


def deref(node, doc: dict):
    """Recursively inline local $ref pointers for canonical structural comparison and fixture generation."""
    if isinstance(node, dict):
        if '$ref' in node:
            target = copy.deepcopy(lookup_pointer(doc, node['$ref']))
            merged = deref(target, doc)
            for k, v in node.items():
                if k != '$ref':
                    merged[k] = deref(v, doc)
            return merged
        return {k: deref(v, doc) for k, v in node.items()}
    if isinstance(node, list):
        return [deref(v, doc) for v in node]
    return node


check_refs(o, o)
check_refs(a, a)
check_refs(e, e)
check(o['openapi'] == '3.1.0' and a['asyncapi'] == '3.0.0', 'contract dialect')

# Strict-mode AJV check: every key in EnvelopeBase.required must be declared in EnvelopeBase.properties
for label, env_base in [
    ('event.schema.json', e['$defs']['EnvelopeBase']),
    ('asyncapi.yaml', a['components']['schemas']['EnvelopeBase']),
    ('openapi.yaml', o['components']['schemas']['EnvelopeBase']),
]:
    check(
        set(env_base['required']) <= set(env_base['properties']),
        f'EnvelopeBase strictRequired violation in {label}',
    )

# 5. OpenAPI operations, idempotency across ALL mutating methods, Problem schema & discriminator checks
operation_ids: set[str] = set()
schema_count = 0
MUTATING_METHODS = {'post', 'put', 'patch', 'delete'}

for path, methods in o['paths'].items():
    check(path.startswith('/v1/'), 'versioned path ' + path)
    for method, op in methods.items():
        if method not in {'get', 'post', 'put', 'patch', 'delete', 'head', 'options'}:
            continue
        k = op['operationId']
        check(k not in operation_ids, 'duplicate op ' + k)
        operation_ids.add(k)
        params = [deref(p, o) for p in op.get('parameters', [])]
        check(
            {p['name'] for p in params if p['in'] == 'path' and p.get('required')}
            == set(re.findall(r'\{([^}]+)\}', path)),
            'path parameters ' + k,
        )
        if method in MUTATING_METHODS:
            check(
                any(p['name'] == 'Idempotency-Key' and p.get('required') and p['in'] == 'header' for p in params),
                'missing idempotency ' + k,
            )
        if 'requestBody' in op:
            rb = deref(op['requestBody'], o)
            Draft202012Validator.check_schema(deref(rb['content']['application/json']['schema'], o))
            schema_count += 1
        for status, result in op['responses'].items():
            res = deref(result, o)
            for content in res.get('content', {}).values():
                Draft202012Validator.check_schema(deref(content['schema'], o))
                schema_count += 1
        check(any(str(x).startswith('2') for x in op['responses']), 'success missing ' + k)

check('410' in o['paths']['/v1/projects/{projectId}/events']['get']['responses'], 'replayProjectEvents missing 410 Gone')
problem_schema = o['components']['schemas']['Problem']
check({'category', 'retriable'} <= set(problem_schema.get('required', [])), 'Problem schema missing category/retriable')

Draft202012Validator.check_schema(e)
event_validator = Draft202012Validator(e, format_checker=FormatChecker())
for name, schema in o['components']['schemas'].items():
    Draft202012Validator.check_schema(deref(schema, o))

# 6. Event schema agreement across event.schema.json, AsyncAPI, and discriminated OpenAPI ProjectEventEnvelope
EXPECTED_PROJECT_EVENTS = {
    'agent.state',
    'task.status',
    'approval.requested',
    'approval.resolved',
    'review.recorded',
    'command.receipt',
}

uid = '00000000-0000-4000-8000-000000000001'
sha = 'a' * 64


def sample(s: dict):
    if 'allOf' in s:
        merged: dict = {'type': 'object', 'properties': {}, 'required': []}
        for part in s['allOf']:
            if 'properties' in part:
                merged['properties'].update(part['properties'])
            if 'required' in part:
                merged['required'].extend(part['required'])
        return sample(merged)
    if 'anyOf' in s:
        return sample(s['anyOf'][0])
    if 'enum' in s:
        return s['enum'][0]
    typ = s.get('type')
    if isinstance(typ, list):
        typ = next(t for t in typ if t != 'null')
    if typ == 'object':
        return {k: sample(s['properties'][k]) for k in s.get('required', [])}
    if typ == 'array':
        return [sample(s['items'])]
    if typ == 'string':
        if s.get('format') == 'uuid':
            return uid
        if s.get('format') == 'date-time':
            return '2026-12-03T00:00:00Z'
        if s.get('pattern') == '^[a-f0-9]{64}$':
            return sha
        return 'x' * max(1, s.get('minLength', 1))
    if typ in ['integer', 'number']:
        return max(1, s.get('minimum', 1))
    if typ == 'boolean':
        return True
    raise ValueError(s)


def extract_variant_type(resolved_variant: dict) -> str:
    for part in resolved_variant.get('allOf', []):
        if 'properties' in part and 'type' in part['properties'] and 'enum' in part['properties']['type']:
            return part['properties']['type']['enum'][0]
    return resolved_variant['properties']['type']['enum'][0]


def extract_payload_schema(resolved_variant: dict) -> dict:
    for part in resolved_variant.get('allOf', []):
        if 'properties' in part and 'payload' in part['properties'] and 'required' in part['properties']['payload']:
            return part['properties']['payload']
    return resolved_variant['properties']['payload']


proj_env = o['components']['schemas']['ProjectEventEnvelope']
disc = proj_env.get('discriminator', {})
check(disc.get('propertyName') == 'type', 'ProjectEventEnvelope missing discriminator.propertyName=type')
check(set(disc.get('mapping', {})) == EXPECTED_PROJECT_EVENTS, 'ProjectEventEnvelope discriminator mapping mismatch')
for ev_type, ref in disc['mapping'].items():
    check(extract_variant_type(deref(lookup_pointer(o, ref), o)) == ev_type, 'discriminator target mismatch ' + ev_type)

o_project_variants = {
    extract_variant_type(deref(q, o)): deref(q, o)
    for q in proj_env['oneOf']
}
check(
    set(o_project_variants) == EXPECTED_PROJECT_EVENTS,
    f'ProjectEventEnvelope scope mismatch: {sorted(o_project_variants)}',
)

types: set[str] = set()
fixture_tests = 0
for raw_variant in e['oneOf']:
    resolved_e = deref(raw_variant, e)
    name = extract_variant_type(resolved_e)
    check(name not in types, 'duplicate event ' + name)
    types.add(name)
    key = name.replace('.', '_')
    resolved_a = deref(a['components']['messages'][key]['payload'], a)
    check(resolved_e == resolved_a, 'AsyncAPI event schema drift ' + name)
    if name in EXPECTED_PROJECT_EVENTS:
        check(resolved_e == o_project_variants[name], 'OpenAPI ProjectEventEnvelope drift ' + name)

    payload_schema = extract_payload_schema(resolved_e)
    if name == 'approval.resolved':
        check('pending' not in payload_schema['properties']['state']['enum'], 'approval.resolved allows pending')
    if name == 'approval.requested':
        check({'actionDigest', 'summary'} <= set(payload_schema['required']), 'approval.requested missing actionDigest/summary')
    if name == 'task.status':
        check('stateVersion' in payload_schema['required'], 'task.status missing stateVersion')
    if name == 'review.recorded':
        check('reviewId' in payload_schema['required'], 'review.recorded missing reviewId')
    if name == 'runner.heartbeat':
        check('projectLeases' in payload_schema['required'], 'runner.heartbeat missing projectLeases')
    if name == 'office.membership.changed':
        check({'officeId', 'profileId', 'status', 'roleKey'} <= set(payload_schema['required']), 'office.membership.changed incomplete')

    fixture = sample(resolved_e)
    event_validator.validate(fixture)
    fixture_tests += 1

    bad = copy.deepcopy(fixture)
    bad['payload']['privateSource'] = 'forbidden'
    check(not event_validator.is_valid(bad), 'extra payload allowed ' + name)
    fixture_tests += 1

    bad = copy.deepcopy(fixture)
    bad['unexpectedRootField'] = 'forbidden'
    check(not event_validator.is_valid(bad), 'extra root field allowed ' + name)
    fixture_tests += 1

    bad = copy.deepcopy(fixture)
    bad['authorityEpoch'] = 0
    check(not event_validator.is_valid(bad), 'epoch 0 allowed ' + name)
    fixture_tests += 1

    bad = copy.deepcopy(fixture)
    bad['payload'] = {}
    check(not event_validator.is_valid(bad), 'empty payload allowed ' + name)
    fixture_tests += 1

check(len(types) == len(a['components']['messages']), 'event catalog mismatch')
for op in a['operations'].values():
    check(op['action'] in ['send', 'receive'], 'invalid action')
    check(op['channel']['$ref'].split('/')[-1] in a['channels'], 'invalid channel')

# 7. Lifecycle structural checks, TRANSITION_GUARDS.md 1-to-1 parity, and 3 formal BFS bypass proofs
states = set(life['taskStates'])
terminals = set(life['terminalTaskStates'])
resume_policy: dict[str, list[str]] = life['resumeTargetPolicy']
trans = life['taskTransitions']
keys: set[tuple[str, str]] = set()
json_tuples: set[tuple[str, str, str, str]] = set()

for t in trans:
    check(t['from'] in states and t['to'] in states and t['guard'], 'bad transition ' + str(t))
    k = (t['from'], t['event'])
    check(k not in keys, 'ambiguous transition ' + str(k))
    keys.add(k)
    json_tuples.add((t['from'], t['to'], t['event'], t['guard']))
    if t['to'] == 'completed':
        check(t['from'] == 'ready_for_delivery' and t['guard'] == 'all_gates_current', 'ungated completion')
    check(t['from'] not in terminals, 'terminal task transition ' + str(t))

md_tuples: set[tuple[str, str, str, str]] = set()
for line in read_utf8('docs/specifications/TRANSITION_GUARDS.md').splitlines():
    m = re.match(r'^\| (\w+) \| (\w+) \| (\w+) \| (\w+) \|$', line)
    if m and m[1] != 'From':
        md_tuples.add((m[1], m[2], m[3], m[4]))
check(md_tuples == json_tuples, f'TRANSITION_GUARDS.md drift: only_md={md_tuples - json_tuples}, only_json={json_tuples - md_tuples}')


def step_product(state: str, saved_target: str | None, cancel_intent: bool, t: dict) -> list[tuple[str, str | None, bool]]:
    frm, to, ev = t['from'], t['to'], t['event']
    if state != frm:
        return []
    if ev == 'cancel':
        return [(to, None, True)]
    if ev in ('pause', 'block'):
        if cancel_intent:
            return []
        return [(to, tgt, False) for tgt in resume_policy[frm]]
    if ev in ('quiesced', 'pause_uncertain', 'stop_uncertain'):
        return [(to, saved_target, cancel_intent)]
    if ev.startswith(('resume_to_', 'unblock_to_')):
        if cancel_intent or saved_target is None:
            return []
        if to == saved_target:
            return [(to, None, False)]
        if to == 'verifying' and saved_target in ('in_review', 'ready_for_delivery'):
            return [(to, None, False)]
        return []
    return [(to, None, cancel_intent)]


# Proof A: From draft without visiting 'planned', cannot reach queued/implementing/verifying/in_review/ready_for_delivery/completed
forbidden_before_plan = {'queued', 'implementing', 'verifying', 'in_review', 'ready_for_delivery', 'completed'}
visited_a: set[tuple[str, str | None, bool]] = set()
q_a = deque([('draft', None, False)])
while q_a:
    st, tgt, ci = q_a.popleft()
    if (st, tgt, ci) in visited_a:
        continue
    check(st not in forbidden_before_plan, f'BYPASS DETECTED: reached {st} from draft without passing through planned')
    visited_a.add((st, tgt, ci))
    for t in trans:
        for nxt in step_product(st, tgt, ci, t):
            if nxt[0] != 'planned':
                q_a.append(nxt)

# Proof B: From changes_requested without firing 'repair' (budget_and_scope), cannot reach queued/implementing/completed
visited_b: set[tuple[str, str | None, bool]] = set()
q_b = deque([('changes_requested', None, False)])
while q_b:
    st, tgt, ci = q_b.popleft()
    if (st, tgt, ci) in visited_b:
        continue
    check(st not in {'queued', 'implementing', 'completed'}, f'BUDGET BYPASS DETECTED: reached {st} from changes_requested without repair guard')
    visited_b.add((st, tgt, ci))
    for t in trans:
        if t['event'] == 'repair' and t['guard'] == 'budget_and_scope':
            continue
        for nxt in step_product(st, tgt, ci, t):
            q_b.append(nxt)

# Proof C (V2.2): Once cancel_intent is true (cancel_requested -> stop_uncertain -> blocked), cannot reach any active execution or completion state
forbidden_after_cancel = {'discovery', 'planned', 'queued', 'implementing', 'verifying', 'in_review', 'changes_requested', 'ready_for_delivery', 'completed', 'paused', 'pause_requested'}
visited_c: set[tuple[str, str | None, bool]] = set()
q_c = deque([('cancel_requested', None, True)])
while q_c:
    st, tgt, ci = q_c.popleft()
    if (st, tgt, ci) in visited_c:
        continue
    check(st not in forbidden_after_cancel, f'CANCEL-RESUME BYPASS DETECTED: reached {st} after cancel_intent=true')
    visited_c.add((st, tgt, ci))
    for t in trans:
        for nxt in step_product(st, tgt, ci, t):
            q_c.append(nxt)

check(('verifying', 'verifying', 'revision_changed', 'invalidate_evidence') in json_tuples, 'missing verifying self-transition')
check(('ready_for_delivery', 'changes_requested', 'delivery_rejected', 'findings_recorded') in json_tuples, 'missing delivery_rejected')
check(('pause_requested', 'failed', 'fail', 'terminal_failure_verified') in json_tuples, 'missing pause_requested -> failed')
check(('blocked', 'failed', 'fail', 'terminal_failure_verified') in json_tuples, 'missing blocked -> failed')
check(('paused', 'failed', 'fail', 'terminal_failure_verified') in json_tuples, 'missing paused -> failed')

for kind in ['run', 'approval']:
    names = set(life[kind + 'States'])
    graph = life[kind + 'Transitions']
    check(set(graph) == names, 'state table mismatch ' + kind)
    for dst in graph.values():
        check(set(dst) <= names, 'bad state target ' + kind)
check('succeeded' in life['runTransitions']['recovering'], 'recovering must allow succeeded')
check('failed' in life['runTransitions']['waiting'], 'waiting must allow failed')
check('failed' in life['runTransitions']['retry_scheduled'], 'retry_scheduled must allow failed')

# 8. SQL structural, integrity, RLS, and ERD parity checks
sql_tables = 0
all_table_names: set[str] = set()
for p in sorted(ROOT.glob('database/*/*.sql')):
    t = read_utf8(p)
    names = re.findall(r'^create table ([\w.]+) \(', t, re.M)
    check(len(names) == len(set(names)), 'duplicate SQL table in ' + p.name)
    sql_tables += len(names)
    for n in names:
        all_table_names.add(n.split('.', 1)[1].upper())
        check(
            f'alter table {n} enable row level security;' in t and f'alter table {n} force row level security;' in t,
            'missing RLS ' + n,
        )
        check(f'revoke all on table {n} from public, anon, authenticated;' in t, 'missing revoke ' + n)
    check(t.count('begin;') == 1 and t.count('commit;') == 1, 'transaction delimiter ' + p.name)
    check('unique (scope_id, event_id)' in t, 'inbox_dedup missing unique (scope_id, event_id) in ' + p.name)
    check('stream_position bigint generated always as identity unique' in t, 'outbox missing stream_position in ' + p.name)
    check('commit_xid xid8 not null default pg_current_xact_id()' in t, 'outbox missing commit_xid in ' + p.name)
    check('(scope_id, stream_position);' in t, 'outbox missing (scope_id, stream_position) replay index in ' + p.name)
    check('where published_at is null;' in t, 'outbox missing partial unpublished index in ' + p.name)
    check('unique (scope_id, principal_id, operation, idempotency_key)' in t, 'missing idempotency_keys unique in ' + p.name)

collab_sql = read_utf8('database/cloud/001_collaboration.draft.sql')
check('create table collab.office_roles (' in collab_sql, 'collab missing office_roles (Decision 028)')
check("role text not null check (role in ('owner','admin','member','guest'))" not in collab_sql, 'office_memberships hardcodes 4 roles, violating Decision 028')
check("status text not null default 'admitted' check (status in ('pending','admitted'))" in collab_sql, 'office_memberships missing pending/admitted status')
check('create table collab.audit_events (' in collab_sql, 'collab missing audit_events')
check('messages_room_created_idx' in collab_sql and 'messages_dm_participants_idx' in collab_sql, 'collab.messages missing room/DM indexes')

eng_sql = read_utf8('database/local/001_engineering.draft.sql')
check("review_outcome text not null default 'approved' check (review_outcome = 'approved')" in eng_sql, 'deliveries missing approved outcome guard')
check('references reviews(project_id, task_id, revision, id, outcome)' in eng_sql, 'deliveries FK missing outcome')
check('references task_revisions(project_id, task_id, revision, source_digest)' in eng_sql, 'reviews FK missing source_digest')
check('repo_ref text not null' not in eng_sql, 'projects.repo_ref must be nullable at creation')
check('resume_target_state text' in eng_sql and 'cancel_intent boolean' in eng_sql and 'repair_count integer' in eng_sql and 'control_mode text' in eng_sql, 'tasks missing hardened lifecycle columns')
check('base_commit_sha text not null' in eng_sql, 'task_revisions missing base_commit_sha')
check('principal_id uuid not null unique' in eng_sql and 'references principals(id, actor_kind)' in eng_sql, 'agents missing principal_id link')
check('trust_tier text not null' in eng_sql and 'deleted_at timestamptz' in eng_sql, 'memory missing trust_tier/deleted_at')
check('actor_kind text not null' in eng_sql, 'principals missing actor_kind')

erd_text = read_utf8('docs/specifications/DATABASE_ERD.md')
missing_from_erd = {tbl for tbl in all_table_names if not re.search(rf'\b{re.escape(tbl)}\b', erd_text)}
check(not missing_from_erd, f'tables missing from DATABASE_ERD.md: {sorted(missing_from_erd)}')

# 9. V1 drift guard & V2.3 architectural mitigation checks
orch_text = read_utf8('docs/agents/ORCHESTRATION.md')
check('running -> qa -> review -> approved -> delivered' not in orch_text, 'V1 state drift in ORCHESTRATION.md')
check('Minimal Local Supabase Profile' in read_utf8('docs/specifications/PERFORMANCE_BUDGET.md'), 'missing Minimal Local Supabase Profile in PERFORMANCE_BUDGET.md')
sandbox_text = read_utf8('docs/specifications/SANDBOX_PROFILES.md')
check('require outbound internet access' in sandbox_text and 'Secret-Injecting Proxy' in sandbox_text, 'missing internet-enabled CLI Controlled Egress Gateway in SANDBOX_PROFILES.md')
api_spec_text = read_utf8('docs/specifications/API_SPECIFICATION.md')
check('HIGH_WATER = 64 KiB' in api_spec_text and '409 FILE_CONFLICT' in api_spec_text and 'X25519 ECDH' in api_spec_text, 'missing PTY/conflict/E2EE protocol baselines in API_SPECIFICATION.md')
vo_text = read_utf8('docs/design/VIRTUAL_OFFICE.md')
check('Spatial Hysteresis' in vo_text and 'AI Voice Barge-In' in vo_text, 'missing LiveKit hysteresis/barge-in in VIRTUAL_OFFICE.md')
check('drizzle-kit generate --custom' in read_utf8('docs/specifications/DATABASE_SCHEMA.md'), 'missing Drizzle hybrid migration split in DATABASE_SCHEMA.md')
check('4-Probe Phase 00 Verification Spike' in read_utf8('docs/specifications/DEPENDENCY_COMPATIBILITY.md'), 'missing 4-Probe Phase 00 spike in DEPENDENCY_COMPATIBILITY.md')
check('Engineering Alpha' in read_utf8('docs/development/ROADMAP.md'), 'missing internal delivery checkpoints in ROADMAP.md')

# 10. Test cases and threat trace
caseids: set[str] = set()
for p in sorted(ROOT.glob('validation/*TEST_CASES.md')):
    for line in read_utf8(p).splitlines():
        m = re.match(r'^\| ((?:SEC|SB|REC|PERF)-\d\d) \| [^|]+ \| (P\d\d-\d\d) \|', line)
        if m:
            check(m[1] not in caseids and m[2] in tasks, 'case mapping ' + m[1])
            caseids.add(m[1])
            check(line.endswith('| NOT_RUN |'), 'unexpected runtime status ' + m[1])

threat_count = 0
for line in read_utf8('docs/specifications/THREAT_MODEL.md').splitlines():
    if re.match(r'^\| TH-\d\d', line):
        threat_count += 1
        mapped = set(re.findall(r'(?:SEC|SB|REC|PERF)-\d\d', line))
        check(bool(mapped) and mapped <= caseids, 'threat has unmapped test: ' + line)

print(
    f'PASS: {len(ids)} confirmed decisions; {len(tasks)} tasks (acyclic, 0 orphans); reciprocal traceability; '
    f'{links} local links/anchors; {len(operation_ids)} HTTP operations (0 YAML anchors, discriminated events); {schema_count} HTTP schema checks; '
    f'{len(types)} event types ({len(o_project_variants)} scoped project replay); {fixture_tests} JSON Schema event fixtures; '
    f'{len(trans)} task transitions (1-to-1 with TRANSITION_GUARDS.md, 3 formal BFS bypass proofs passed); '
    f'{sql_tables} SQL tables (RLS/revoke/ERD parity/integrity invariants); '
    f'{threat_count} threats mapped to {len(caseids)} test cases.'
)
print('NOT RUN: official OpenAPI/AsyncAPI parser conformance, SQL parsing/execution, RLS/role behavior, real application/compatibility/security/performance tests or independent Tech Lead review.')
