# สถานะโปรเจกต์ Agentic Management ณ 10 ธันวาคม 2026

รายงานนี้อ้างอิง candidate ในเครื่องที่พัฒนาต่อจาก `origin/main` ที่ `8e874df` และหลักฐานของ PI-01 ถึง PI-09 โครงการมีรายการ PI ทั้งหมด 22 หัวข้อ งานที่จะทำต่อคือ PI-10 เอกสาร Phase 00–09 บันทึกการสร้างและทดสอบระบบในระดับโมดูลมาก่อน ส่วน PI-01 ถึง PI-22 ใช้ติดตามการนำโมดูลเหล่านั้นมาประกอบ ทดสอบจากหน้าจอจริง และเตรียมเผยแพร่ [Master Plan](../../MASTER_PLAN.md) · [หลักฐานการพัฒนา](../../PROGRESS.md#session-2026-12-09--pi-01-pairing-lifecycle)

## 1. โปรเจกต์นี้ทำอะไร

Agentic Management เป็นพื้นที่ทำงานสำหรับบริหารทีม AI ที่ทำงานซอฟต์แวร์ ผู้ใช้เลือกโปรเจกต์ เปิดไฟล์ เลือก Task เริ่มหรือยกเลิก Run และตรวจหลักฐานจากเว็บได้ ระบบแสดง Agent ตามบทบาท เช่น PM, Tech Lead, UX/UI, Frontend, Backend และ QA ใน AI Office แบบพิกเซล ผู้ใช้เป็นผู้ตัดสินใจเรื่องสิทธิ์ การอนุมัติ และการรับมอบงาน

อีกส่วนคือ Human Virtual Office สำหรับคนหลายคนเข้าห้องเดียวกัน ดูสถานะ ส่งข้อความ ใช้เสียง หรือแชร์หน้าจอ ระบบมีส่วนประกอบของฟีเจอร์เหล่านี้แล้ว การทดสอบการใช้งานจริงจากเบราว์เซอร์หลายเครื่องและ staging อยู่ใน PI-11 ถึง PI-17 [PRD](../product/PRD.md) · [ขอบเขต MVP](../product/MVP_SCOPE.md)

## 2. ส่วนประกอบของระบบ

| ส่วนประกอบ | หน้าที่ |
| --- | --- |
| `apps/web` | Next.js และ React แสดง Engineering Workspace, AI Office และ Approval Inbox ใช้ Monaco สำหรับ editor, xterm.js สำหรับ terminal และ Phaser สำหรับแผนผังและภาพ Agent |
| `apps/api` | NestJS และ Fastify ให้บริการ Core API สำหรับ Workspace, Project, Task, Approval และบริการ Office ตรวจ JWT และให้ PostgreSQL จำกัดข้อมูลที่ผู้ใช้เข้าถึงได้ |
| `apps/runner` | บริการ Node.js ในเครื่อง ตรวจสิทธิ์อุปกรณ์ จัดคิวและรันงาน จัดการ Git worktree, Docker, PTY, checkpoint และหลักฐานจาก Run |
| `packages/database` | โมเดลและ migration ของ PostgreSQL แบ่งข้อมูลวิศวกรรมกับข้อมูลการทำงานร่วมกัน ใช้ Row-Level Security หรือ RLS เพื่อบังคับสิทธิ์ตามแถว และรันคำสั่งฐานข้อมูลด้วยตัวตนที่ถูกต้องต่อ transaction |
| `packages/contracts` และ `contracts/` | Zod, OpenAPI และ AsyncAPI นิยามรูปแบบคำขอ ผลตอบกลับ เหตุการณ์ และ error ที่ frontend กับ backend ใช้ร่วมกัน |
| `packages/config`, `packages/observability` และ `scripts/` | ค่าโปรไฟล์การทำงาน การตั้งค่า local stack การบันทึกเหตุการณ์แบบปกปิดข้อมูลลับ และคำสั่งทดสอบ/ตรวจสอบ |

**เส้นทางทำงานปัจจุบัน** ผู้ใช้เปิด pairing link ของ launcher → เว็บอ่าน Workspace, Project และ Task จาก Core API → ผู้ใช้ผูก repository ที่ Runner ลงทะเบียนไว้และสร้าง Task → Runner ตรวจสิทธิ์และบันทึกการรับคำสั่ง → รันใน worktree แยกและบันทึกหลักฐาน → Office แสดงสถานะและ Inbox แสดงรายการที่ต้องอนุมัติ

**ขอบเขตสิทธิ์** สมาชิก Office ต้องมีสิทธิ์โปรเจกต์และอุปกรณ์แยกต่างหากก่อนใช้ไฟล์หรือ Terminal การรันและข้อมูลส่วนตัวของ checkout อยู่ในเครื่อง Runner การส่งข้อมูลระหว่าง local กับ cloud ใช้เฉพาะข้อมูลตามรายการที่อนุญาต โหมด Autopilot, Copilot และ Manual ใช้นโยบายอนุมัติต่างกันและคงเงื่อนไข QA, Tech Lead และ Owner ที่เกี่ยวข้อง [สถาปัตยกรรม](../architecture/SYSTEM_ARCHITECTURE.md) · [สิทธิ์และความไว้วางใจ](../security/PERMISSION_MATRIX.md)

## 3. Frontend ที่ทดสอบแล้ว

### การจับคู่และการเลือกงาน

- เปิด pairing link จาก launcher แล้วเว็บใช้งาน session ในหน่วยความจำและนำข้อมูลลับออกจาก URL หลังอ่าน เมื่อรีเฟรชแท็บหรือสิทธิ์หมดอายุให้เปิดลิงก์ใหม่จากเครื่อง สิทธิ์ที่ถูกถอนทำให้เว็บกลับไปที่หน้าจอจับคู่
- เลือก Workspace, Project และ Task จากข้อมูลจริงใน Core API มีสถานะกำลังโหลด ไม่มีข้อมูล และอ่านข้อมูลล้มเหลว การสลับโปรเจกต์ล้างข้อมูลเก่าของ editor, catalog, Run และ Approval ตามขอบเขตของ session
- สร้าง Project ผูก repository ที่ลงทะเบียน และสร้าง Task Draft จากเว็บ การส่งซ้ำเมื่อผลครั้งแรกไม่แน่ชัดใช้ idempotency key เดิมภายใน session เพื่อให้ Core API คืน Draft เดิมแทนการสร้างซ้ำ

### Explorer, Editor และ Terminal

- Explorer เปิดและย่อโฟลเดอร์จริง เลือกไฟล์ให้ Monaco เปิดเนื้อหา ดู Git diff และบันทึกไฟล์ตามสิทธิ์ หากเนื้อหาถูกแก้จากอีกทาง Runner ตรวจ hash แล้ว UI แจ้ง conflict โดยเก็บงานแก้ไขที่ยังไม่ได้บันทึกของผู้ใช้ไว้
- Terminal Dock เปิด ย่อ และปรับขนาดได้ใน session เดิม ใช้ PTY จริง ส่ง input ตามลำดับ และแจ้งเมื่อ output เก่าถูกตัด ผู้ใช้ยกเลิก session ได้และ backend ตรวจการสิ้นสุด รองรับหนึ่ง PTY ต่อผู้ใช้และ Task ในเส้นทางนี้
- เลือก `Office`, `Split` และ `Engineering Focus` ได้ รวมถึงทางลัด `Alt+1` ถึง `Alt+3` มีหลักฐานทดสอบหน้าจอขนาด 390 พิกเซลและการใช้งานด้วยคีย์บอร์ด

### Run, AI Office และ Approval Inbox

- `Start fixture run` ใช้การทดสอบแบบกำหนดผลซ้ำได้เพื่อยืนยันเส้นทางครบจากเว็บถึง Docker `Start local model run` ใช้ได้เมื่อกำหนด Local Model และขอบเขตไฟล์ของ repository เรียบร้อย แผง Run แสดงสถานะ ผล sandbox และ diff ที่ตรวจแล้ว พร้อม `Cancel run` ตามเงื่อนไขของ Run
- AI Office แสดงหนึ่งโต๊ะต่อ Agent ID ภายในหน้าต่างข้อมูลที่จำกัด มีโต๊ะ Specialist เมื่อฐานข้อมูลมี Agent ประเภทนี้ เปลี่ยน Avatar แยกตาม Agent ได้ รองรับ Reduced Motion และเปิด Task ที่เชื่อมโยงได้แม้ Phaser โหลดไม่สำเร็จ
- Office รอสถานะใหม่ผ่าน Local Runner เมื่อ Runner บันทึกการเริ่ม ยกเลิก หรือจบ Run คำขอที่รออยู่จะได้รับข้อมูลล่าสุด หากการเชื่อมต่อขาด เว็บล้างสถานะที่อาจค้างและขอข้อมูลใหม่เมื่อกลับมา การอ่านแบบรอมีเวลาสูงสุดห้าวินาทีต่อรอบเพื่อทบทวนการเปลี่ยนแปลงที่เกิดจากกระบวนการอื่นด้วย
- `Needs approval` เปิดคำขอของ Task และ revision ที่ตรงกัน หรือเปิดจาก Approval Inbox ของโปรเจกต์ได้ รายการแสดง digest และเวลาหมดอายุ ผู้มีสิทธิ์กด Approve/Reject ได้ และ UI แสดงผลหลัง Runner ตอบด้วยสถานะที่บันทึกแล้ว [หลักฐาน PI-08](../../PROGRESS.md#session-2026-12-10---pi-08-agent-id-desks-and-local-committed-snapshot-updates) · [หลักฐาน PI-09](../../PROGRESS.md#session-2026-12-10---pi-09-local-approval-inbox-and-exact-desk-actions)

## 4. Backend และ Runner ที่ทดสอบแล้ว

1. **Local stack และข้อมูลจริง** Launcher เริ่ม Core API, Local Runner, Office service และ Web เชื่อม PostgreSQL ด้วยบัญชี runtime ที่จำกัดสิทธิ์ Core API มี health check และ browser catalog ใช้ปลายทางภายในที่กำหนดไว้ล่วงหน้า
2. **ตรวจสิทธิ์ก่อนเริ่มงาน** Runner ตรวจ bearer token, device grant, ขอบเขตโปรเจกต์, revision และ lease บันทึกคำสั่งกับ Run ลงฐานข้อมูลและกำกับ Task ตาม DAG และทรัพยากร คำขอซ้ำที่มีขอบเขตและ idempotency key เดิมคืน receipt เดิม
3. **แยกพื้นที่แก้ไข** Runner ใช้ repository ที่ Owner ลงทะเบียน สร้าง detached Git worktree จาก baseline ที่อนุญาต และทดสอบใน Docker ที่ไม่เปิดเครือข่ายให้ชุดตรวจ การทดสอบครอบคลุม repository เดิมที่ผู้ใช้มีงานค้างและ repository ใหม่ พร้อมตรวจว่า checkout เดิมไม่ถูกเปลี่ยน
4. **ยกเลิกและกู้คืน** คำขอยกเลิกถูกบันทึกและส่งสัญญาณหยุด worker หาก Runner เริ่มใหม่แล้วพบ Run ที่ไม่สามารถยืนยันผลเดิมได้ จะบันทึกสถานะ `uncertain` และรอการตรวจสอบก่อนดำเนินการต่อ ผู้ใช้กลับมาอ่าน Run และ diff ที่ยืนยันแล้วได้หลังจับคู่ใหม่
5. **อนุมัติผ่านฐานข้อมูลจริง** Runner และ Core ตรวจตัวตนมนุษย์และสิทธิ์ Owner หรือ approver ของโปรเจกต์ ตรวจ Task, revision, digest, สถานะ pending และเวลาหมดอายุ ที่ Runner มีการตรวจ paired device ตอนเขียนด้วย การตัดสินพร้อมกันสำเร็จได้ครั้งเดียวและสร้าง audit record สำหรับผลที่บันทึก
6. **ส่งมอบเป็นอีกขั้นตอนหนึ่งของ Task** Run `succeeded` ยืนยันว่าขั้น Run เสร็จแล้ว Task อาจยังเป็น `blocked` เมื่อรอ QA, Tech Lead หรือ Owner การทดสอบเส้นทางรับมอบผ่านหน้าเว็บครบทุกขั้นอยู่ใน PI-10 [หลักฐาน PI-06](../../PROGRESS.md#session-2026-12-09---pi-06-authorized-repository-execution-done-on-local-candidate) · [Quality gates](../agents/QUALITY_GATES.md)

## 5. โมเดลและกฎค่าใช้จ่าย

- การรันจริงผ่าน Qwen2.5-Coder 0.5B ในเครื่องเคยรับ Task จาก Edge แก้ไฟล์ JavaScript ตามขอบเขต ผ่าน Node test ใน Docker และแสดง diff ที่ตรวจแล้ว มีตัวอย่างที่ Runner วัดได้ 159 tokens จากการประมวลผลในเครื่อง
- Runner เปิดเส้นทางโมเดลเมื่อผู้ดูแลยืนยัน `verifiedOfflineInference: true` ให้เซิร์ฟเวอร์ประมวลผลในเครื่องโดยไม่มีการส่งต่อภายนอก ตั้งค่าผิดหรือยืนยันไม่ได้จะใช้การรัน fixture ได้ตามปกติ ค่า token ในรายงานการทดสอบคือจำนวนที่ประมวลผล
- OpenAI, Anthropic, Gemini, OpenRouter และ coding adapters สำหรับ Codex, Claude Code, Gemini CLI และ OpenCode มีโค้ดหรือ fixture สำหรับตรวจสัญญาและพฤติกรรม สถานะการรันจริงใน staging ของแต่ละตัวต้องตรวจใน PI-18 กฎของ repo ห้ามใช้เงินจริง เครดิตเสียเงิน และโควตา token แบบเสียเงิน หากตรวจสอบการคิดค่าบริการไม่ได้ให้ข้ามเส้นทางนั้น [หลักฐาน Qwen](../../PROGRESS.md#session-2026-12-09---pi-07-first-live-local-provider-path) · [กฎโปรเจกต์](../../AGENTS.md)

## 6. สถานะ PI-01 ถึง PI-09

| PI | ผลที่ทำได้และหลักฐาน |
| --- | --- |
| PI-01 | ตรวจ pairing ใน Edge กับ Runner จริง และทดสอบ session หมดอายุ ถูกถอนสิทธิ์ และจับคู่ใหม่ |
| PI-02 | Explorer, Monaco, บันทึกไฟล์, Git diff และการรักษา draft เมื่อ conflict ผ่านการทดสอบในเครื่อง |
| PI-03 | Terminal Dock ย่อ/ขยายและ resize โดยใช้ PTY เดิม มี input queue, output ACK และ verified cancel |
| PI-04 | รวม pairing, Explorer และ Terminal ใน candidate เดียวและตรวจชุด baseline ของ M1 |
| PI-05 | Web ใช้ catalog จริงจาก Core API และ PostgreSQL ทดสอบ loading, empty, error และการแยกสิทธิ์ |
| PI-06 | รันจริงจาก browser ถึง Runner และ Docker สำหรับ repository เดิมและใหม่ บันทึก Run, Cancel และตรวจหลัง restart |
| PI-07 | ยืนยันการรันจริงเฉพาะ Qwen ในเครื่องและกฎค่าใช้จ่าย เส้นทาง provider/adapter อื่นบางส่วนมี fixture coverage และยังมีงาน certification |
| PI-08 | สถานะจริงแยก Agent ID มี snapshot สำหรับ reconnect, linked task, Reduced Motion และการแสดง Specialist ที่มีข้อมูล ขั้นตอนมอบหมายแล้วรัน Specialist โดย scheduler ยังไม่อยู่ในเส้นทางนี้ |
| PI-09 | Approve จากโต๊ะและ Reject จาก Inbox ผ่าน Edge กับ PostgreSQL จริงใน QA ตรวจคำขอหมดอายุ ถูกถอน revision ผิด ผู้ไม่มีสิทธิ์ และการตัดสินพร้อมกัน |

หลักฐานก่อนบันทึก candidate รอบนี้มี PI-08 integration ผ่าน 111 เคสและ Edge ผ่าน 10 เคส รอบแรกของ PI-09 แบบสอง workers ผ่าน 109 จาก 111 เคส โดย Core fixture ขาดข้อมูล principal และ local launcher หมดเวลา หลังแก้ fixture แล้วรันสอง suite ที่เกี่ยวข้องซ้ำแบบลำดับเดียวได้ 13 เคสผ่าน ดูผลตรวจของ commit รอบปัจจุบันในบันทึกท้าย `PROGRESS.md` [บันทึกการตรวจสอบ](../../PROGRESS.md)

**ผลตรวจ checkpoint `068f3d1`** Build จาก checkout ใหม่และ lint ผ่าน ชุด unit tests ผ่าน 7 เคส, Edge ผ่าน 10 เคส และ integration ที่รันตามลำดับผ่านครบ **35 suites และ 111 เคส** [บันทึกการ push และวิธีตรวจ](../../PROGRESS.md#session-2026-12-10---pi-01-to-pi-09-publication-checkpoint)

ตัวตรวจ OpenAPI และ AsyncAPI มาตรฐานผ่านและ generated types ตรงกับสัญญา API ส่วน `validation/validate_documents.py` ยังตรวจพารามิเตอร์ระดับเส้นทางไม่ครบ และเมื่อนำพารามิเตอร์ระดับเส้นทางมาคิดด้วย กฎภายในยังหาการประกาศ `Idempotency-Key` ของ `bindLocalRepository` และ `decideLocalApproval` ไม่พบ งานตรวจรับถัดไปควรยืนยันสัญญาการส่งคำขอซ้ำของสองเส้นทางนี้ควบคู่กับการแก้ตัวตรวจ [ตัวตรวจเอกสาร](../../validation/validate_documents.py) · [OpenAPI](../../contracts/openapi.yaml)

## 7. งานที่เหลือตาม Roadmap

| PI | งานที่ต้องทำต่อ | หลักฐานที่ต้องได้ |
| --- | --- | --- |
| PI-10 | ทำเส้นทางส่งมอบจาก Task ถึง Owner ให้ครบ | Run, source/diff, QA evidence, การตรวจโดย Tech Lead อิสระ และ delivery artifact อ้างถึง revision/digest เดียวกัน ทั้ง repo ใหม่และ repo เดิม |
| PI-11 | เชื่อมหน้า Human Office สำหรับสร้างห้อง เชิญ และเข้าร่วม | เบราว์เซอร์สองตัวเข้าห้องจริง ตรวจ invite หมดอายุ สิทธิ์ผิด และการถอนสมาชิก |
| PI-12 | เชื่อม presence, movement, Chat/DM และ notification/DND กับหน้าจอจริง | สองผู้ใช้เห็นสถานะที่สอดคล้องกันหลัง reconnect และไม่มีข้อมูลข้ามห้องหรือ DM |
| PI-13 | เชื่อม Spatial Voice, private zones และ Screen Sharing | ตรวจ consent, การแยกเสียง และการหยุดหรือถอนสิทธิ์จากการสื่อสารจริง |
| PI-14 | เชื่อมการเชิญและถอน AI Consultation | ผู้ใช้อนุญาตอย่างชัดเจน AI ใช้ข้อมูลตามขอบเขต และหยุดเมื่อถอนสิทธิ์หรือหลุด |
| PI-15 | ยืนยัน Selective Sync ที่ใช้ PostgreSQL ผ่าน endpoint และโปรไฟล์จริง | restart แล้วยังมี pending/replay ที่ถูกต้อง มี dedup และป้องกันการซิงก์ข้อมูลส่วนตัว |
| PI-16 | ประกอบ secure relay, PTY ACK และ recovery เข้ากับ service lifecycle | ทดสอบ restart, reconnect, replay protection, การถอนสิทธิ์ และการกู้ Run ที่ไม่แน่ชัด |
| PI-17 | ทดสอบ browser และเสียงร่วมกันบน staging | ผู้ใช้ 10 คนใน workload ตัวแทน 30 นาที พร้อม CPU, RAM, FPS, latency และข้อมูลข้อผิดพลาด |
| PI-18 | รับรอง provider และ CLI adapter ที่ต้องใช้ใน release | ทดสอบแต่ละ configuration, cancel, auth, rate limit และการวัด usage ภายใต้กฎค่าใช้จ่ายเป็นศูนย์ |
| PI-19 | ทดลองติดตั้งใหม่ สำรอง กู้คืน และ rollback บนสภาพแวดล้อมเป้าหมาย | ขั้นตอนทำซ้ำได้ ตรวจข้อมูลและสิทธิ์หลัง restore และตรวจการหยุด process |
| PI-20 | เปิดใช้ governance และ OpenCode review gate จริง | Ruleset, required checks และการ review bot ผ่านการทดสอบทั้งอนุญาตและปฏิเสธ ต้องอาศัยการตั้งค่าของ Owner/admin และต้องยืนยันค่าใช้จ่ายตามกฎ repo |
| PI-21 | ตรวจ release candidate จาก commit ที่ตรึงไว้โดยผู้ตรวจอิสระ | เชื่อมโยงข้อกำหนดกับผลทดสอบจริง ครอบคลุม security, acceptance และช่องว่างของหลักฐาน |
| PI-22 | ลงนาม release artifact และให้ Owner รับรอง | ตรวจลายเซ็นและ digest คู่มือการติดตั้ง/rollback และการอนุมัติเผยแพร่จาก Owner |

บริการ Human Office, Selective Sync, relay และ recovery ที่ระบุด้านบนมีโค้ดและหลักฐานระดับโมดูลหรือ integration อยู่แล้ว งานค้างคือการยืนยัน entry point และ workflow ในสภาพแวดล้อมปลายทางตามแต่ละ PI [บันทึก Tier 3](../../PROGRESS.md#session-2026-12-08-40--tier-3-production-wiring--spec-gaps-swarm-integrated-delivery) · [รายการงานที่เปิด](../OPEN-WORK-LEDGER.md)

## 8. วิธีเปิดและตรวจในเครื่อง

1. ใช้ Node.js และ Bun ตามรุ่นที่กำหนดใน repo ติดตั้งด้วย `bun install --frozen-lockfile` และ build ด้วย `bun run build`
2. เปิด PostgreSQL ในเครื่อง ตั้ง `LOCAL_PG_URL` หรือ `LOCAL_POSTGRES_PASSWORD` ใน environment ของ launcher จากนั้นใช้ `bun run dev:stack` ใช้ Docker เพิ่มเมื่อทดสอบงานที่ต้องผ่าน sandbox
3. Web ใช้ `127.0.0.1:3000` โดยปริยาย Core API, Runner และ Office ใช้ `4000`, `4100` และ `4200` ตามลำดับ เปิด pairing link ที่ launcher เขียนไว้ใน `.agentic-dev/session.json` จากเครื่องของคุณเอง
4. เลือก Workspace และ Project ที่มีสิทธิ์ เปิด Task หรือสร้าง Draft แล้วเลือกเส้นทาง Start ตามการตั้งค่าในเครื่อง เปิด Inbox เมื่อต้องตรวจคำขอ รัน E2E โดยเปิด QA stack ก่อน แล้วใช้ `node ./node_modules/@playwright/test/cli.js test` สำหรับ integration ใช้ `npm run test:integration -- --maxWorkers=1` เมื่อมี Docker และ PostgreSQL tests พร้อม

รายละเอียดโครงสร้าง JSON สำหรับลงทะเบียน repository และตั้งค่า offline model อยู่ในคู่มือภาษาไทย Pairing URL, bearer, device grant และไฟล์ค่าตั้งส่วนตัวเก็บไว้นอกประวัติ Git [คู่มือรันในเครื่อง](../../README.th.md)
