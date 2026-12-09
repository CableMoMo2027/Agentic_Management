> 🌐 **ภาษา / Language:** [English (README.md)](README.md) · **ภาษาไทย**

# Agentic Management — Virtual AI Software Company

**"Game-like Experience, Real Engineering."**

พื้นที่ทำงานด้านวิศวกรรมซอฟต์แวร์แบบ local-first ที่มีทีม AI agent ทำงานร่วมกัน ควบคู่กับ Virtual Office สไตล์ 2D pixel-art มนุษย์ทำหน้าที่เป็น CEO และนักพัฒนา สามารถเลือกโหมดอนุมัติได้ทั้ง **Autopilot**, **Copilot** และ **Manual** โดยไม่ข้ามด่าน sandbox, สิทธิ์การเข้าถึง หรือการ review อิสระ

> **สถานะปัจจุบัน (2026-12-08):** **MVP Release Candidate เสร็จสมบูรณ์** — พัฒนาครบทั้ง **10 phases (`00–09`, `36/36` tasks)** ครอบคลุม **`76/76` confirmed decisions** ผ่าน integration test บน PostgreSQL 16 + Docker จริงครบ `31/31` suites (`89/89` tests) และผ่านการตรวจจาก Independent Tech Lead (`APPROVED`) รายละเอียด handoff และรายการก่อนขึ้น production ดูได้ที่ [docs/RELEASE_HANDOFF_MVP.md](docs/RELEASE_HANDOFF_MVP.md)

---

## สถาปัตยกรรมหลัก

หน้าเว็บหลัก 2 หน้าบนโมเดลการรันงานแบบ local-first:

1. **Human Virtual Office** — ระบบ presence, การเดินในออฟฟิศ, แชท/DM/DND แบบ multiplayer (`Socket.IO 4.8.4`), เสียงแบบ spatial voice และแชร์หน้าจอ (`LiveKit 2.20.1`) รวมถึงการปรึกษาระหว่าง Human–AI
2. **AI Management** — บริษัทซอฟต์แวร์ AI แบบ 2D pixel-art (`Phaser 4.2.1`) ควบคู่กับ engineering workspace จริง (`Next.js 16.5.0`, ตัวแก้โค้ด/diff `Monaco`, terminal แบบจำกัดขอบเขต `xterm.js` + `node-pty`, และกล่องรับคำขออนุมัติ)

**ขอบเขตสถาปัตยกรรมที่บังคับใช้จริง:**
- **รัน AI แบบ local-first:** ซอร์สโค้ด, secrets, Git worktrees และ Docker sandbox ที่ล็อกสิทธิ์ไว้ จะอยู่บน local runner ของเครื่องที่อนุญาต (`127.0.0.1:4100`) ไม่มี cloud code-execution runner ใน MVP
- **แยกสิทธิ์แบบ fail-closed:** การเป็นสมาชิกใน Virtual Office ไม่ได้ให้สิทธิ์เข้าถึงซอร์สโค้ด, terminal หรือ runner ฐานข้อมูล PostgreSQL 16 บังคับใช้ `42/42 FORCE ROW LEVEL SECURITY` แยก schema `eng` และ `collab` พร้อม runtime role แบบ `NOBYPASSRLS`
- **บังคับ Independent Tech Lead Review:** บล็อกการ review งานตัวเองทั้งใน service logic และ database trigger (`eng.prevent_self_review`) การส่งมอบงานต้องมีหลักฐาน QA ที่ผ่านและผลอนุมัติจาก Tech Lead ที่ไม่ใช่ผู้เขียนโค้ด

---

## โครงสร้าง Repository

Monorepo ที่จัดการด้วย **Bun Workspaces (`bun@1.4.5`, frozen lockfile, `"trustedDependencies": []`)**, **Turborepo** (local cache เท่านั้น) และ **Node.js LTS (`>=24 <27`)**:

| Path | หน้าที่รับผิดชอบ |
|---|---|
| `apps/web` | หน้าเว็บ Next.js 16.5.0 App Router, Monaco editor/diff, xterm.js terminal, แคนวาส Virtual Office 2D ด้วย Phaser 4.2.1 |
| `apps/api` | NestJS + Fastify core, `jose` JWT auth, RFC 9457 errors, Socket.IO 4.8.4 multiplayer, LiveKit 2.20.1 voice/screen share, cloud admission และ selective sync |
| `apps/runner` | Local Project Runner (`127.0.0.1:4100`), Ed25519 device trust, atomic CAS leases, hardened Docker sandbox & Git worktrees, DAG orchestrator 6 บทบาท, 5 native model providers + 4 coding CLI adapters, outbound relay แบบ X25519+HKDF+AES-256-GCM |
| `packages/contracts` | OpenAPI 3.1, AsyncAPI 3.0, Zod 4 schemas และ TypeScript contract types ที่ generate อัตโนมัติ |
| `packages/database` | Drizzle ORM (schema `eng` + `collab`), migrator แบบตรวจ checksum แยก local/cloud และ RLS migrations |
| `packages/config` | โหมดการติดตั้ง (`full-local`, `hybrid`, `cloud`) และระบบ backup/restore ที่ตรวจ SHA-256 |
| `packages/observability` | Pino logger ฝั่ง server พร้อมระบบตัด/ซ่อน secret อัตโนมัติ + OpenTelemetry API |
| `contracts/` · `database/` | สเปกหลัก OpenAPI 3.1 / AsyncAPI 3.0, JSON schemas และโครง SQL |
| `infra/` · `scripts/` | ชุด Local Postgres / Compose (`infra/compose/docker-compose.full-local.yml`), dev launcher, และสคริปต์ตรวจ contract/governance |
| `tests/` · `validation/` | Vitest unit suites, integration suites บน Postgres 16 + Docker Testcontainers จริง (`31` suites), Playwright config และตัวตรวจเอกสาร offline |

---

## เริ่มต้นใช้งานเร็ว (Quick start)

**สิ่งที่ต้องมี:** Node.js LTS (`>=24 <27`), Bun `1.4.5`, Docker Engine (สำหรับ PostgreSQL 16 และ Docker sandbox) และ `uv` (ตัวเลือกเสริมสำหรับรันตัวตรวจเอกสาร offline)

```bash
# 1. ติดตั้ง dependencies แบบ frozen (ไม่รัน lifecycle script ที่ไม่ได้อนุญาต)
bun install --frozen-lockfile

# 2. Build ทั้ง 7 apps และ packages
npm run build

# 3. รันชุดตรวจเร็ว (ตรงกับ CI และ local ship gate)
npm run lint && npm run typecheck && npm run test
```

### รันระบบแบบ full-local บนเครื่อง

```bash
# ตรวจความพร้อมของเครื่องตามโหมดการรัน
bun run dev:preflight

# เปิด PostgreSQL 16 ในเครื่องก่อน (จำเป็น; dev:stack จะ fail closed ถ้า DB ไม่ทำงาน)
docker compose -f infra/compose/docker-compose.full-local.yml up -d

# เปิด Core API (4000), Local Runner (4100), Virtual Office (4200) และ Web UI (3000)
bun run dev:stack
```

ตรวจความพร้อมด้วย `GET /v1/healthz` ที่พอร์ต `4000` แล้วเปิด pairing URL จาก `.agentic-dev/session.json` ในเบราว์เซอร์เครื่องเดียวกัน หน้าเว็บจะโหลด Workspace, Project และ Task จาก Core API ตัว launcher สร้างรายการสำหรับพัฒนาใน PostgreSQL local โดยตั้งชื่อให้ระบุว่าเป็นสภาพแวดล้อมพัฒนา และผูกเฉพาะ task นั้นกับ worktree ที่ตั้งไว้ หาก session หมดอายุให้เปิด launcher ใหม่เพื่อรับลิงก์ใหม่

### รันงานกับ repo ที่อนุญาตในเครื่อง

สร้างไฟล์รายการ repo แบบ JSON ไว้นอกไฟล์ที่ Git ติดตาม ระบุ UUID ที่ไม่ซ้ำ ชื่อที่จะแสดง และ path แบบเต็มของโฟลเดอร์หลักของ repo

```json
[
  { "id": "82750a7e-5f69-412b-aa38-76b3cd907504", "name": "My project", "path": "C:/code/my-project" }
]
```

ตั้ง `AGENTIC_DEV_REPOSITORY_REGISTRY` ให้ชี้ไปที่ไฟล์ JSON แล้วรัน `bun run dev:stack` โดยเปิด PostgreSQL และ Docker ในเครื่อง ตัวตรวจ repo ใช้ image `postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` ที่มีอยู่ในเครื่อง เปิด pairing URL ปัจจุบัน จากนั้นสร้าง Project หรือเลือก Project ที่ยังไม่ได้ผูก เลือก repo แล้วกด **Link repository** สร้าง Task Draft และกด **Start fixture run** จากนั้นดูผลตรวจ sandbox และเปิด **View run diff** ได้จากแผง Run

Runner คัดลอกประวัติที่ commit แล้วไปใช้ใน worktree แยก สำหรับ repo ใหม่ที่เพิ่ง `git init` ระบบจะสร้าง commit เริ่มต้นในพื้นที่ของ Runner ไฟล์ใน repo ต้นทางรวมถึง staged และ untracked ยังอยู่ครบ รายการอนุญาตรองรับ repo Git ในเครื่องแบบปกติ และปฏิเสธ linked worktree, path เครือข่าย และ alternate object store การตรวจด้วย fixture อยู่ใน PI-06 ส่วนการทดสอบโมเดลจริงอยู่ใน PI-07

### เปิดใช้โมเดลในเครื่องสำหรับงานที่จำกัดขอบเขต

ตั้ง `AGENTIC_DEV_LOCAL_MODEL_CONFIG` ให้ชี้ไปที่ไฟล์ JSON ในเครื่องที่ระบุ `baseUrl`, `modelId` และ `nodeImage` ใช้ origin แบบ HTTP เช่น `http://127.0.0.1:11371` สำหรับเซิร์ฟเวอร์ที่รองรับ OpenAI-compatible API และใช้ image Node ทางการที่ดึงไว้แล้วและระบุ digest โดยตรง Runner จะต่อ path ของ API เอง ในรายการของ repo ที่อนุญาตให้ใช้โมเดล ให้เพิ่ม `"localModelScope": { "sourceFile": "math.mjs", "testFile": "math.test.mjs" }` โดยใช้ไฟล์ต้นฉบับกับไฟล์เทสต์คนละไฟล์

เพิ่ม `"verifiedOfflineInference": true` เมื่อยืนยันแล้วว่าเซิร์ฟเวอร์ประมวลผลโมเดลในเครื่องโดยไม่มีทางออกไปยังบริการภายนอก และไม่ใช้เครดิตหรือโควตาแบบเสียเงิน ที่อยู่ loopback อาจเป็นตัวส่งต่อไปยังบริการภายนอกได้ หากไม่มีการยืนยันหรือค่าตั้งไม่ถูกต้อง Runner จะปิดการรันโมเดล ส่วน fixture ยังใช้งานได้

หลังรีสตาร์ตและจับคู่ใหม่ กด **Start local model run** ที่ Task Draft ใน Project นั้น Runner จะขอให้โมเดลแก้ไฟล์ต้นฉบับที่อนุญาตหนึ่งไฟล์ แล้วรันเทสต์ Node ที่กำหนดไว้ใน Docker sandbox แบบอ่านอย่างเดียว แผง Run จะแสดง Git diff, ผลเทสต์, จำนวน token ที่วัดได้เมื่อมีข้อมูล และรหัสสาเหตุเมื่อ provider หรือเทสต์ปฏิเสธงาน

### คำสั่งตรวจสอบและทดสอบทั้งหมด

| คำสั่ง | สิ่งที่ตรวจ |
|---|---|
| `npm run build` | Build ทุก app และ package ภายใต้ Node ผ่าน Turborepo (local cache เท่านั้น) |
| `npm run lint` | Biome formatting/lint + ESLint ตรวจขอบเขตการ import ข้าม package |
| `npm run typecheck` | Strict TypeScript ทุก workspace + `tsconfig.tests.json` |
| `npm run test` | Vitest unit tests และชุดตรวจการซ่อน secret |
| `npm run validate:contracts` | Redocly OpenAPI 3.1 + AsyncAPI 3.0 + ตรวจว่า codegen ไม่ drift |
| `npm run test:ci-gates` | ตรวจ negative gates (boundary, failing test, fake-green, invalid schema, task governance) |
| `npm run test:integration` | รัน integration matrix บน PostgreSQL 16 + Docker จริงครบ `31` suites (ต้องเปิด Docker) |
| `npm run validate:docs` | ตรวจความสอดคล้องของเอกสาร, traceability, ลิงก์ และ anchor (`uv run validation/validate_documents.py`) |

---

## ชั้นการทำงานของ Agent และ CI Gates

repo นี้ใช้มาตรฐาน **T4 Agent-Primary Operating Standard** (ระดับ `Active`):

- **เปิดใช้ git guards ในเครื่อง** (ทำครั้งเดียวต่อการ clone):
  ```bash
  git config core.hooksPath .githooks
  ```
- **Claude Code hooks (`.claude/`):** `t4-session-start`, `t4-prompt-reminder`, `t4-gate` (บล็อก PR ที่ไม่มีเลข issue, คำสั่ง git อันตราย และ `verify` ที่ไม่ผ่านก่อน merge) และ `t4-opencode-gate` (ด่านตรวจ OpenCode review ก่อน merge เปิด/ปิดผ่าน `requireOpenCodeReview` ใน `.claude/t4.json`)
- **GitHub Actions CI:**
  - `.github/workflows/ci.yml` — รัน build รวม, build แยกแต่ละ app, typecheck, lint, unit tests, contract validation, CI negative gates และ doc validation
  - `.github/workflows/t4-verify.yml` — แยก job `guards`, `lint`, `typecheck`, `test` และ `build` สำหรับทำ required checks บน `main`
  - `.github/workflows/opencode-*.yml` — reviewer แบบอ่านอย่างเดียวจาก model ตัวที่สอง (`opencode-review`, `/oc` ask, weekly audit, issue triage, dispatch) ดูขั้นตอนเปิดใช้งานฝั่ง repo admin ได้ที่ [docs/agents/opencode-setup.md](docs/agents/opencode-setup.md)

---

## ข้อจำกัดที่ทราบและด่านก่อนขึ้น Production

ก่อนนำขึ้นใช้งานจริงแบบ cloud / multi-user ยังมีรายการระดับ Tier 3 ที่ต้องต่อเพิ่ม (รายละเอียดเต็มใน [docs/RELEASE_HANDOFF_MVP.md](docs/RELEASE_HANDOFF_MVP.md) และ [docs/decisions/OPEN_QUESTIONS.md](docs/decisions/OPEN_QUESTIONS.md)):

- เชื่อม OpenAPI 3.1 HTTP controllers ที่เหลือเข้ากับเซิร์ฟเวอร์ standalone ของ `apps/api` เพิ่มเติมจากเส้นทางอ้างอิง `WorkspacesController`
- ต่อ PostgreSQL persistence และ outbound WebSocket transport ให้ `SelectiveSyncOutbox`/`SelectiveSyncInbox` และ `OutboundRemoteRelayController` (ปัจจุบันผ่านการทดสอบในรูป in-memory domain controllers)
- รัน soak test ต่อเนื่อง 30 นาที (`PERF-04`) กับผู้ใช้ 10 คนพร้อม browser + voice บนเครื่อง staging
- ใส่ BYOK provider keys ของ Owner, ข้อมูลเชื่อมต่อ cloud Supabase/LiveKit และเปิดใช้ `gVisor`/`runsc` บน Linux host หากต้องการ sandbox ระดับ enhanced

---

## สารบัญเอกสารสำคัญ

- **เริ่มอ่านตรงนี้ (ผลิตภัณฑ์และสถาปัตยกรรม):** [MASTER_PLAN.md](MASTER_PLAN.md) · [Decision Log (ยืนยันแล้ว 76 ข้อ)](docs/decisions/decision-log.md) · [MVP Release Handoff](docs/RELEASE_HANDOFF_MVP.md)
- **เอกสารการทำงานของ Agent:** [AGENTS.md](AGENTS.md) · [Workflow & OpenCode policy](docs/agents/workflow.md) · [คู่มือตั้งค่า OpenCode](docs/agents/opencode-setup.md) · [Issue tracker](docs/agents/issue-tracker.md) · [Triage labels](docs/agents/triage-labels.md)
- **ชั้นความจำและประวัติงาน:** [Team Memory Vault](Obsidian-Agentic_Management/Home.md) · [Open Work Ledger](docs/OPEN-WORK-LEDGER.md) · [DONE.md](DONE.md) · [PROGRESS.md](PROGRESS.md) · [CHANGELOG.md](CHANGELOG.md)
- **สเปก, สัญญา API และการตรวจสอบ:** [V2.0 Technical Specifications](MASTER_PLAN.md#v20-technical-specifications) · [Contracts](contracts/README.md) · [Database](database/README.md) · [Acceptance Tests](validation/ACCEPTANCE_TESTS.md) · [Tasks (เสร็จแล้ว 36/36)](tasks/README.md) · [Roadmap](docs/development/ROADMAP.md) · [Traceability](docs/decisions/TRACEABILITY.md)

---

## สัญญาอนุญาต (License)

Copyright © 2026 `CableMoMo2027`

เผยแพร่ภายใต้ **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`) อนุญาตให้นำไปใช้งานส่วนตัว ศึกษา และแก้ไขเพื่อวัตถุประสงค์ที่ไม่ใช่เชิงพาณิชย์ได้ฟรี **ห้ามนำไปใช้เชิงพาณิชย์ทุกกรณี (รวมถึงการเก็บเงิน การขายต่อ หรือการเปิดให้บริการแบบ SaaS) ยกเว้นได้รับอนุญาตหรือซื้อสิทธิ์เชิงพาณิชย์จาก Owner (`CableMoMo2027`) โดยตรง**

