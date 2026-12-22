<!-- lang:en -->
# OpenCode Go automation: setup guide

Status: **LIVING** (2026-12-08). Checklist for wiring OpenCode into `CableMoMo2027/Agentic_Management` (repo ID `1485764319`).

**How it works lives in one place:** `docs/agents/workflow.md` → **OpenCode**.

## 0. Prerequisites (repo admin: `CableMoMo2027`)

- An **OpenCode Go** subscription on the owner's OpenCode Console workspace (free models are refused from CI with `429 FreeUsageLimitError`).
- Admin rights on `CableMoMo2027/Agentic_Management` and `gh` authenticated for it.

## 1. Install the OpenCode GitHub App (admin)

1. Open https://github.com/apps/opencode-agent → **Install** / **Configure** → **Only select repositories** → add `CableMoMo2027/Agentic_Management`.
2. Granting a third-party App access is an admin decision.

## 2. Create two Console service accounts (admin / owner)

In **https://opencode.ai/console → Settings → Service accounts → Add**, choose **GitHub Actions**:

| Name | Repository | Runs from | Permissions | Allowed IPs |
|---|---|---|---|---|
| `Agentic_Management PR Review` | `CableMoMo2027/Agentic_Management` | **Pull requests** | Models · Request | blank |
| `Agentic_Management Automation` | `CableMoMo2027/Agentic_Management` | **Branch** `main` | Models · Request | blank |

Verify each account pins to repo ID **`1485764319`** (owner `CableMoMo2027`, owner ID `139137576`).

Then store both client IDs (`sk_…`) as **repo variables** (never commit them in workflow files):

```sh
gh variable set OPENCODE_PR_CLIENT_ID --repo CableMoMo2027/Agentic_Management --body "<PR Review client ID>"
gh variable set OPENCODE_AUTOMATION_CLIENT_ID --repo CableMoMo2027/Agentic_Management --body "<Automation client ID>"
```

## 3. In-repo files (installed in #1)

- `.github/actions/opencode-run/` — shared action (`action.yml`, `extract.py`, `watchdog.py`)
- `.github/opencode/` — `app-token.sh`, `with-app-token.sh`, `post.py`, `install-skills.sh`, `config.json`, `skills/*.md`
- `.github/workflows/opencode-*.yml` — `review`, `ask`, `audit`, `triage`, `dispatch`
- `.claude/hooks/t4-opencode-gate` + `.claude/settings.json` + `.claude/t4.json` (`requireOpenCodeReview: false` until proven). The hook is ahead of the xeno-skills bootstrap copy (xenodeve/xeno-skills#441): do not let a re-bootstrap overwrite it until that port lands. Tests: `python3 -m unittest discover -s tests/hooks -p "test_*.py"`.

## 4. Branch ruleset (`T4 main gate`, admin)

After `.github/workflows/t4-verify.yml` has run once on a PR, activate branch protection on `main`:

```bash
gh api --method POST repos/CableMoMo2027/Agentic_Management/rulesets --input - <<'JSON'
{
  "name": "T4 main gate",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "allowed_merge_methods": ["squash"]
      } },
    { "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [
          { "context": "guards" },
          { "context": "lint" },
          { "context": "typecheck" },
          { "context": "test" },
          { "context": "build" }
        ]
      } }
  ]
}
JSON
```

## 5. Prove and flip the gate on

1. Open the PR for #1 (`chore/1-t4-bootstrap-opencode`) and run `gh pr checks <n> --watch`.
2. Confirm a review from `opencode-agent[bot]` at head SHA with `Skipped:` and `Verdict: <n> blocker, <n> major`.
3. Resolve any findings, merge #1, then open a follow-up PR setting `"requireOpenCodeReview": true` in `.claude/t4.json`.
4. After merge: test `/oc <question>` on an issue and `gh workflow run opencode-audit.yml`.
<!-- lang:end -->

<!-- lang:th -->
# ระบบอัตโนมัติ OpenCode Go: คู่มือการตั้งค่า

สถานะ: **LIVING** (2026-12-08) checklist สำหรับต่อ OpenCode เข้ากับ `CableMoMo2027/Agentic_Management` (repo ID `1485764319`)

**วิธีการทำงานอยู่ที่เดียว:** `docs/agents/workflow.md` → **OpenCode**

## 0. สิ่งที่ต้องมีก่อน (admin ของ repo: `CableMoMo2027`)

- subscription **OpenCode Go** บน OpenCode Console workspace ของ owner (CI ใช้ model ฟรีไม่ได้ จะโดน `429 FreeUsageLimitError`)
- สิทธิ์ admin บน `CableMoMo2027/Agentic_Management` และ `gh` ที่ล็อกอินแล้ว

## 1. ติดตั้ง OpenCode GitHub App (admin)

1. เปิด https://github.com/apps/opencode-agent → **Install** / **Configure** → **Only select repositories** → เลือก `CableMoMo2027/Agentic_Management`
2. การให้สิทธิ์ App ภายนอกเป็นการตัดสินใจของ admin

## 2. สร้าง service account สองตัวใน Console (admin / owner)

ใน **https://opencode.ai/console → Settings → Service accounts → Add** เลือก **GitHub Actions**:

| ชื่อ | Repository | Runs from | Permissions | Allowed IPs |
|---|---|---|---|---|
| `Agentic_Management PR Review` | `CableMoMo2027/Agentic_Management` | **Pull requests** | Models · Request | เว้นว่าง |
| `Agentic_Management Automation` | `CableMoMo2027/Agentic_Management` | **Branch** `main` | Models · Request | เว้นว่าง |

ตรวจว่าแต่ละตัว pin กับ repo ID **`1485764319`** (owner `CableMoMo2027`, owner ID `139137576`)

จากนั้นบันทึก client ID ทั้งสอง (`sk_…`) เป็น **repo variable** (ห้ามใส่ลงไฟล์ workflow):

```sh
gh variable set OPENCODE_PR_CLIENT_ID --repo CableMoMo2027/Agentic_Management --body "<PR Review client ID>"
gh variable set OPENCODE_AUTOMATION_CLIENT_ID --repo CableMoMo2027/Agentic_Management --body "<Automation client ID>"
```

## 3. ไฟล์ใน repo (ติดตั้งแล้วใน #1)

- `.github/actions/opencode-run/` — action ร่วม (`action.yml`, `extract.py`, `watchdog.py`)
- `.github/opencode/` — `app-token.sh`, `with-app-token.sh`, `post.py`, `install-skills.sh`, `config.json`, `skills/*.md`
- `.github/workflows/opencode-*.yml` — `review`, `ask`, `audit`, `triage`, `dispatch`
- `.claude/hooks/t4-opencode-gate` + `.claude/settings.json` + `.claude/t4.json` (`requireOpenCodeReview: false` จนกว่าจะพิสูจน์บน PR แรกแล้ว) hook ตัวนี้ใหม่กว่าสำเนาใน bootstrap ของ xeno-skills (xenodeve/xeno-skills#441) อย่าให้การ bootstrap ซ้ำเขียนทับจนกว่างาน port นั้นจะเสร็จ เทสต์: `python3 -m unittest discover -s tests/hooks -p "test_*.py"`

## 4. Branch ruleset (`T4 main gate`, admin)

หลังจาก `.github/workflows/t4-verify.yml` รันบน PR แล้วอย่างน้อย 1 ครั้ง ให้เปิด branch protection บน `main` ด้วยคำสั่ง `gh api --method POST repos/CableMoMo2027/Agentic_Management/rulesets` ในส่วนภาษาอังกฤษด้านบน

## 5. พิสูจน์และเปิดใช้งาน gate

1. เปิด PR ของ #1 (`chore/1-t4-bootstrap-opencode`) แล้วรอด้วย `gh pr checks <n> --watch`
2. ตรวจว่ามี review จาก `opencode-agent[bot]` ที่ head SHA พร้อม `Skipped:` และ `Verdict: <n> blocker, <n> major`
3. แก้/ตอบข้อที่พบแล้ว merge #1 จากนั้นเปิด PR ถัดไปเพื่อตั้ง `"requireOpenCodeReview": true` ใน `.claude/t4.json`
4. หลัง merge: ทดสอบพิมพ์ `/oc <คำถาม>` บน issue และรัน `gh workflow run opencode-audit.yml`
<!-- lang:end -->
