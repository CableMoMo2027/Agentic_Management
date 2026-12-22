<!-- lang:en -->
# Agent Workflow

How agents plan and implement in `CableMoMo2027/Agentic_Management`, and which skills to invoke automatically.

## Development workflow

When planning or implementing a feature, follow this order:

1. **`/grill-me`** — stress-test the concept first (interview-style)
2. **`/grill-with-docs`** — challenge the plan against existing ADRs in `docs/adr/` and `docs/decisions/decision-log.md`
3. **Survey the change sites** — enumerate every place the change touches, before the plan exists
4. **`/to-prd`** — create a PRD from the grilled plan (one PRD per epic), carrying the survey as its change inventory
5. **`/to-issues`** — break the PRD into GitHub issues on `CableMoMo2027/Agentic_Management` with triage labels (one issue per deliverable)
6. **`/tdd`** — implement test-first, then make the tests pass

Hard ordering: **PRD → issues → PR**. Never open a PR without a referenced issue.

## Auto-triggered skills

| Trigger | Skill | Condition |
|---|---|---|
| Bug / error / stack trace | `/debug-mantra` | Start a debug session every time |
| After fixing a bug | `/post-mortem` | Record root cause + fix + validation |
| After writing or changing code | `/simplify` | Before committing — check over-engineering |
| Editing UI / frontend | `/impeccable` | Every time a component or CSS is touched |
| Before merge / ship | `/code-review` + `/scrutinize` | Correctness + outsider perspective. When `requireOpenCodeReview` is on, the OpenCode review takes their place: see [Review gates](#review-gates--opencode-merge-gate) |
| Touching a security boundary | `/security-review` | Every time code crosses auth/secret/token/sandbox/RLS |
| After implementation | `/verify` | Confirm the feature works in the app |

## Verification mandate

- **Fast local verify (synced with `.claude/t4.json` `"verify"` and `.github/workflows/t4-verify.yml`):**
  `npm run lint && npm run typecheck && npm run test && npm run build`
- **Contracts & governance:** `npm run validate:contracts && npm run test:ci-gates`
- **Integration (Docker / Postgres 16):** `npm run test:integration` when touching database, runner, sandbox, or API boundaries.
- **Frontend E2E:** verify every UI change end-to-end with Playwright; unit tests cannot see real layout/hydration.

## OpenCode (read-only reviewer)

OpenCode is a second-model **reviewer and assistant** on this repo. It **never changes code**: no job has `contents: write`, and none commits, pushes, opens PRs or edits files. Its PR review is a **merge gate** when `requireOpenCodeReview` is on: see [Review gates](#review-gates--opencode-merge-gate). Setup steps are in `docs/agents/opencode-setup.md`.

Every job runs the shared action `.github/actions/opencode-run`:

1. **Install** the pinned CLI (`opencode-ai@1.19.6`) before any key exists in the job.
2. **Install the reviewer skills** from `.github/opencode/skills/<name>.md` into `.opencode/skills/<name>/SKILL.md` (`install-skills.sh`) from the **base** revision on PR events, after deleting `.opencode/`, `.claude/skills`, `.agents/skills`, and `opencode.json` / `opencode.jsonc` so a PR cannot rewrite its own reviewer.
3. **Sign in and run in one step.** The job's GitHub OIDC token is exchanged for a 1-hour OpenCode key (no repo secret); the CLI runs with a deny-by-default tool policy (`read`, `glob`, `grep`, `list` in the checkout + `skill`). No bash, edit, web, or GitHub token. A liveness watchdog (`watchdog.py`) replaces a fixed timeout.
4. **Post** as the OpenCode GitHub App (`opencode-agent[bot]`) via a second OIDC exchange (`with-app-token.sh`: mint, mask, run, revoke).

| Workflow | Trigger | Can | Cannot |
|---|---|---|---|
| `opencode-review.yml` | `pull_request` from same-repo branches, collaborator authors, non-draft, non-bot | Run review skills (`code-review`, `scrutinize`, `simplify`, `t4-gates`; plus `security-review`, `test-quality` when paths match `.github/opencode/config.json`) and submit ONE `COMMENT` review at head SHA ending `Verdict: <n> blocker, <n> major` | Approve, request changes, push, merge |
| `opencode-ask.yml` | Comment starting `/oc ` or `/opencode ` by OWNER/MEMBER/COLLABORATOR | Read the repo and reply once | Change code |
| `opencode-audit.yml` | `schedule` (Mon 02:00 UTC) + `workflow_dispatch` | Review last week of `main` and check ledger against code; open/update ONE bilingual issue labelled `needs-triage` + `ci` | Close or edit issues |
| `opencode-triage.yml` | `issues: opened` by trusted author | Add one Component label and one triage role when missing (never `wontfix`); ask for missing EN/TH part | Close issues, edit body |
| `opencode-dispatch.yml` | `workflow_dispatch` with `prompt` | Answer to job summary or issue comment | Change code |

**Service accounts** (OpenCode Console, OIDC pinned to `CableMoMo2027/Agentic_Management`, repo ID `1485764319`, Models: Request only, Allowed IPs blank):

- **`Agentic_Management PR Review`** → repo variable `OPENCODE_PR_CLIENT_ID` (Runs from: Pull requests).
- **`Agentic_Management Automation`** → repo variable `OPENCODE_AUTOMATION_CLIENT_ID` (Runs from: Branch `main`).

### When OpenCode is unavailable

Infrastructure failures (model 429, sign-in or App-token failure, stall, hard cap, malformed review, empty answer) do **not** turn the `review` check red. A final step posts `OpenCode unavailable: <cause>` as an issue comment (never a review) and exits 0. Record the gate as `not-run` with that cause.

## Review gates — OpenCode merge gate

Applies when `"requireOpenCodeReview": true` in `.claude/t4.json` (or on `main`, which wins). Enforced locally by `.claude/hooks/t4-opencode-gate`.

### Who reviews

| Case | Review | Record the gate checks |
|---|---|---|
| Every PR | OpenCode (`opencode-agent[bot]`) | Latest review at head SHA ends with `Verdict: 0 blocker, 0 major`. Every thread the bot opened with `[blocker]` or `[major]`, in any round, is resolved and either answered (by an account with write access or the PR author) or outdated. Other threads (`[minor]`, `[nit]`, untagged) are advisory. |
| Changed file matches `riskPaths` | OpenCode **plus** one independent subagent review | PR comment starting with `<!-- t4:independent-review head=<40-char sha> -->` followed by findings and resolutions. |
| OpenCode is down for an infra reason | Fallback self-review with subagents (`code-review`, `scrutinize`, `simplify`, plus `security-review` if relevant) | PR comments starting with `<!-- t4:opencode-fallback head=<40-char sha> reason="<cause>" -->` **and** `<!-- t4:independent-review head=<40-char sha> -->`, plus a completed `review` check run at head. |

### The only merge command that passes

```
gh pr merge <number|PR URL> --squash --match-head-commit <head sha>
```

Run it as the **only command in the tool call**, with plain `gh` (no wrappers, no `--auto`, no `--admin`).

The hook judges the PR named in the command, also in another repo. When that repo's default branch has the gate on, its `.claude/t4.json` wins. If that file sets `gateOwners` and `gateOwnerPaths`, a PR that changes a listed file also needs a comment from a gate owner whose first line is `<!-- t4:gate-owner-approval head=<40-char sha> -->`. This repo sets neither key.

Limit: the other repo's settings are read only for a plain `gh pr merge <n> --repo <owner/repo>`. While the gate is off here, other forms (`bash -c`, `gh api .../merge`, the GitHub MCP tool) are not judged; the other repo's required checks are the real guard.

### The review → fix loop

1. **Push** and wait: `gh pr checks <n> --watch`.
2. **Read latest review at head:** `gh api repos/CableMoMo2027/Agentic_Management/pulls/<n>/reviews` (author `opencode-agent[bot]`, `commit_id` = head SHA).
3. **Handle every blocker and major finding**, reply on its thread, and resolve it. Minor and nit findings do not block: fix them if cheap, or leave them.
4. **If you pushed a fix**, repeat from step 1 until `Verdict: 0 blocker, 0 major` at head.
5. **Round cap:** `opencodeMaxRounds` (default `5`). Above the cap, or if the same finding repeats a third time, stop and ask the owner.
<!-- lang:end -->

<!-- lang:th -->
# Workflow ของ Agent

วิธีที่ agent วางแผนและ implement ใน `CableMoMo2027/Agentic_Management` และ skill ที่ต้องเรียกใช้อัตโนมัติ

## Development workflow

เมื่อวางแผนหรือ implement feature ให้ทำตามลำดับนี้:

1. **`/grill-me`** — ทดสอบแนวคิดก่อนแบบ interview
2. **`/grill-with-docs`** — ท้าทายแผนกับ ADR ใน `docs/adr/` และ `docs/decisions/decision-log.md`
3. **Survey change sites** — ไล่เช็คทุกไฟล์ที่การแก้จะแตะถึงก่อนเขียนแผน
4. **`/to-prd`** — สร้าง PRD จากแผนที่ grill แล้ว (หนึ่ง PRD ต่อหนึ่ง epic) พร้อม change inventory
5. **`/to-issues`** — แตก PRD เป็น GitHub issues บน `CableMoMo2027/Agentic_Management` พร้อม triage labels (หนึ่ง issue ต่อหนึ่ง deliverable)
6. **`/tdd`** — เขียน test ให้แดงก่อนแล้วค่อย implement ให้ผ่าน

ลำดับบังคับ: **PRD → issues → PR** ห้ามเปิด PR โดยไม่มี issue อ้างอิง

## Auto-triggered skills

| Trigger | Skill | เงื่อนไข |
|---|---|---|
| Bug / error / stack trace | `/debug-mantra` | เริ่ม debug session ทุกครั้ง |
| หลังแก้ bug | `/post-mortem` | บันทึก root cause + fix + validation |
| หลังเขียน/เปลี่ยนโค้ด | `/simplify` | ก่อน commit — เช็ค over-engineering |
| แก้ UI / frontend | `/impeccable` | ทุกครั้งที่แตะ component หรือ CSS |
| ก่อน merge / ship | `/code-review` + `/scrutinize` | ตรวจความถูกต้อง + มุมมองคนนอก เมื่อเปิด `requireOpenCodeReview` review ของ OpenCode จะทำหน้าที่แทน ดู [Review gates](#review-gates--opencode-merge-gate) |
| แตะ security boundary | `/security-review` | ทุกครั้งที่โค้ดข้าม auth/secret/token/sandbox/RLS |
| หลัง implementation | `/verify` | ยืนยันว่า feature ทำงานจริงในแอป |

## Verification mandate

- **ชุดตรวจเร็วในเครื่อง (ตรงกับ `.claude/t4.json` `"verify"` และ `.github/workflows/t4-verify.yml`):**
  `npm run lint && npm run typecheck && npm run test && npm run build`
- **Contracts & governance:** `npm run validate:contracts && npm run test:ci-gates`
- **Integration (Docker / Postgres 16):** รัน `npm run test:integration` เมื่อแก้ database, runner, sandbox หรือ API
- **Frontend E2E:** ตรวจทุกการแก้ UI แบบ end-to-end ด้วย Playwright เพราะ unit test ไม่เห็น layout/hydration จริง

## OpenCode (reviewer แบบอ่านอย่างเดียว)

OpenCode เป็น **reviewer และผู้ช่วย** จาก model ตัวที่สองของ repo นี้ และ **ไม่แก้โค้ดเลย** ไม่มี job ไหนมี `contents: write` และไม่มี job ไหน commit, push, เปิด PR หรือแก้ไฟล์ review ของ PR จะเป็น **ด่านก่อน merge** เมื่อเปิด `requireOpenCodeReview` ดู [Review gates](#review-gates--opencode-merge-gate) และคู่มือการตั้งค่าที่ `docs/agents/opencode-setup.md`

ทุก job รัน action ร่วม `.github/actions/opencode-run`:

1. **ติดตั้ง** CLI ที่ pin เวอร์ชันไว้ (`opencode-ai@1.19.6`) ก่อนที่ job จะมี key ใดๆ
2. **ติดตั้ง skill ของ reviewer** จาก `.github/opencode/skills/<name>.md` ไปที่ `.opencode/skills/<name>/SKILL.md` (`install-skills.sh`) จาก revision **base** บน event ของ PR หลังลบ `.opencode/`, `.claude/skills`, `.agents/skills` และ `opencode.json` / `opencode.jsonc` เพื่อไม่ให้ PR แก้ reviewer ของตัวเองได้
3. **Sign in และรันใน step เดียว** แลก OIDC token ของ GitHub job เป็น OpenCode key อายุ 1 ชั่วโมง (ไม่เก็บ repo secret) รันด้วย tool policy แบบปฏิเสธเป็นค่าเริ่มต้น (`read`, `glob`, `grep`, `list` ใน checkout + `skill`) ไม่มี bash, edit, web หรือ GitHub token และใช้ `watchdog.py` จับการค้างแทน timeout ตายตัว
4. **โพสต์** ในชื่อ OpenCode GitHub App (`opencode-agent[bot]`) ผ่านการแลก OIDC รอบที่สอง (`with-app-token.sh`: ออก token, mask, รัน, revoke)

| Workflow | Trigger | ทำได้ | ทำไม่ได้ |
|---|---|---|---|
| `opencode-review.yml` | `pull_request` จาก branch ใน repo เดียวกัน, ผู้เขียนเป็น collaborator, ไม่ใช่ draft, ไม่ใช่ bot | รัน review skills (`code-review`, `scrutinize`, `simplify`, `t4-gates`; บวก `security-review`, `test-quality` เมื่อ path ตรง `.github/opencode/config.json`) และส่ง review แบบ `COMMENT` หนึ่งครั้งที่ head SHA จบด้วย `Verdict: <n> blocker, <n> major` | approve, request changes, push, merge |
| `opencode-ask.yml` | comment ที่ขึ้นต้นด้วย `/oc ` หรือ `/opencode ` โดย OWNER/MEMBER/COLLABORATOR | อ่าน repo และตอบหนึ่งครั้ง | แก้โค้ด |
| `opencode-audit.yml` | `schedule` (จันทร์ 02:00 UTC) + `workflow_dispatch` | review งานสัปดาห์ล่าสุดบน `main` และเทียบ ledger กับโค้ด เปิด/อัปเดต issue สองภาษาหนึ่งตัวติด label `needs-triage` + `ci` | ปิดหรือแก้ issue |
| `opencode-triage.yml` | `issues: opened` โดยผู้เขียนที่ไว้ใจได้ | ติด Component label หนึ่งตัวและ triage role หนึ่งตัวเมื่อยังไม่มี (ไม่ใส่ `wontfix`); ทักถ้าขาดส่วน EN/TH | ปิด issue, แก้ body |
| `opencode-dispatch.yml` | `workflow_dispatch` พร้อม `prompt` | ตอบลง job summary หรือเป็น comment บน issue | แก้โค้ด |

**Service account** (OpenCode Console แบบ OIDC pin กับ `CableMoMo2027/Agentic_Management`, repo ID `1485764319`, สิทธิ์ Models: Request อย่างเดียว, Allowed IPs เว้นว่าง):

- **`Agentic_Management PR Review`** → repo variable `OPENCODE_PR_CLIENT_ID` (Runs from: Pull requests)
- **`Agentic_Management Automation`** → repo variable `OPENCODE_AUTOMATION_CLIENT_ID` (Runs from: Branch `main`)

### เมื่อ OpenCode ใช้งานไม่ได้

ปัญหาโครงสร้างพื้นฐาน (model ตอบ 429, sign-in หรือ App-token ล้ม, ค้าง, ชน hard cap, review ผิดรูปแบบ, คำตอบว่าง) **ไม่** ทำให้ check `review` แดง step สุดท้ายจะโพสต์ `OpenCode unavailable: <cause>` เป็น comment บน issue (ไม่ใช่ review) แล้ว exit 0 ให้บันทึก gate เป็น `not-run` พร้อมสาเหตุนั้น

## Review gates — OpenCode merge gate

มีผลเมื่อ `"requireOpenCodeReview": true` ใน `.claude/t4.json` (หรือสำเนาบน `main` ซึ่งมีผลเหนือกว่า) บังคับใช้ในเครื่องผ่าน `.claude/hooks/t4-opencode-gate`

### ใคร review

| กรณี | Review | หลักฐานที่ gate ตรวจ |
|---|---|---|
| ทุก PR | OpenCode (`opencode-agent[bot]`) | review ล่าสุดที่ head SHA จบด้วย `Verdict: 0 blocker, 0 major` และทุก thread ที่ bot เปิดด้วย `[blocker]` หรือ `[major]` ในรอบใดก็ตาม ถูก resolve และมีคำตอบ (จากบัญชีที่มีสิทธิ์ write หรือผู้เขียน PR) หรือเป็น outdated ส่วน thread อื่น (`[minor]`, `[nit]`, ไม่มี tag) เป็นคำแนะนำ ไม่ขวาง merge |
| ไฟล์ที่เปลี่ยนตรงกับ `riskPaths` | OpenCode **บวก** independent subagent review อีกหนึ่งครั้ง | comment บน PR ที่บรรทัดแรกคือ `<!-- t4:independent-review head=<40-char sha> -->` ตามด้วยรายการสิ่งที่พบและวิธีแก้ |
| OpenCode ล่มด้วยเหตุ infra | Fallback review ด้วย subagent (`code-review`, `scrutinize`, `simplify` และ `security-review` เมื่อเกี่ยวข้อง) | comment บน PR สองอันขึ้นต้นด้วย `<!-- t4:opencode-fallback head=<40-char sha> reason="<cause>" -->` **และ** `<!-- t4:independent-review head=<40-char sha> -->` บวก check run `review` ที่ head ซึ่งจบแล้ว |

### คำสั่ง merge แบบเดียวที่ผ่าน

```
gh pr merge <number|PR URL> --squash --match-head-commit <head sha>
```

ต้องรันเป็น **คำสั่งเดียวใน tool call** ด้วย `gh` เปล่าๆ (ห้ามห่อด้วย wrapper, ห้าม `--auto`, ห้าม `--admin`)

hook ตัดสิน PR ที่ระบุในคำสั่ง แม้จะอยู่ใน repo อื่น ถ้า default branch ของ repo นั้นเปิด gate ไว้ `.claude/t4.json` ของ repo นั้นมีผลเหนือกว่า ถ้าไฟล์นั้นตั้ง `gateOwners` และ `gateOwnerPaths` ไว้ PR ที่แก้ไฟล์ในรายการต้องมี comment จาก gate owner ที่บรรทัดแรกคือ `<!-- t4:gate-owner-approval head=<40-char sha> -->` ด้วย repo นี้ไม่ได้ตั้งทั้งสอง key

ข้อจำกัด: hook อ่านค่าของ repo อื่นเฉพาะเมื่อใช้คำสั่งแบบธรรมดา `gh pr merge <n> --repo <owner/repo>` ระหว่างที่ gate ของ repo นี้ปิดอยู่ คำสั่งรูปแบบอื่น (`bash -c`, `gh api .../merge`, GitHub MCP tool) จะไม่ถูกตัดสิน ตัวกันจริงคือ required check ของ repo ปลายทาง

### Loop review → แก้

1. **Push** แล้วรอด้วย `gh pr checks <n> --watch`
2. **อ่าน review ล่าสุดที่ head:** `gh api repos/CableMoMo2027/Agentic_Management/pulls/<n>/reviews` (ผู้เขียน `opencode-agent[bot]`, `commit_id` = head SHA)
3. **จัดการทุกข้อที่เป็น blocker และ major** ตอบใน thread แล้ว resolve ส่วน minor และ nit ไม่ขวาง merge: แก้ถ้าแก้ได้ง่าย หรือปล่อยไว้
4. **ถ้า push โค้ดแก้เพิ่ม** วนกลับไปขั้นที่ 1 จนได้ `Verdict: 0 blocker, 0 major` ที่ head
5. **เพดานรอบ:** `opencodeMaxRounds` (ค่าเริ่มต้น `5`) ถ้าเกินเพดานหรือเจอข้อเดิมซ้ำรอบที่ 3 ให้หยุดแล้วถาม owner
<!-- lang:end -->
