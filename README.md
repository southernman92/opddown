# OPD Down — ระบบติดตามระยะเวลารอคอยผู้ป่วยนอก จังหวัดตรัง

Web application สำหรับลดระยะเวลารอคอยผู้ป่วยนอก (OPD Service Time) ของโรงพยาบาลสังกัดกระทรวงสาธารณสุข จังหวัดตรัง
อ้างอิงแนวทาง **"การเชื่อมต่อระบบ MOPH HIS CONNECT เข้าสู่ Dashboard ระยะเวลารับบริการผู้ป่วยนอก และห้องฉุกเฉิน"**
(กองบริหารการสาธารณสุข, 22 ธันวาคม 2569, MOPH HIS Connect v3.11.5)
โครงสร้างข้อมูลและ API ตามเอกสาร **"การส่งข้อมูลระยะเวลารอคอยผู้ป่วยนอก (Service Time) จากระบบ HIS เข้าสู่ระบบส่วนกลางผ่าน API — MOPH HIS Connect"**
(กองบริหารการสาธารณสุข, 15 ธันวาคม 2569) ซึ่งแนวทาง 22 ธ.ค. ยังอ้างถึงฉบับเดิม

## ส่วนประกอบ

| ส่วน | รายละเอียด |
|---|---|
| **ฐานข้อมูลกลางระดับจังหวัด** | ตาราง `opd_visit`, `opd_visit_timestamp`, `lib_opd_clinic`, `diagnosis_opd` และ Data Reference (`service_type`, `register_type`, `opd_clinic_type`, `triage`, `staging`, `reference_type`, `lib_result`) ตาม Data Dictionary ในเอกสาร (`src/db.js`, `src/reference.js`) |
| **API รูปแบบ MOPH HIS Connect** | `/api/his/login/api-key`, `/login/token-expire`, `/service-time/save-service-time`, `/service-time/get-service-time`, `/service-time/save-clinic`, `/reference` — path เดียวกับ Production `https://nrefer.moph.go.th/api/his` รองรับ `Content-Encoding: gzip` และ body สูงสุด ~5 MiB |
| **คำนวณอัตโนมัติ** | `minute_usage`, `minute_usage_detail` (แยก stage / เวลารับบริการจริง / เวลารอระหว่างขั้นตอน), `consult`, `investigation`, `client_ip`, `lastupdate` — HIS ไม่ต้องส่ง (`src/calc.js`) |
| **Dashboard OPD 120 นาที** | ภาพรวมจังหวัด, รายโรงพยาบาล, รายห้องตรวจ, แยก stage, แนวโน้มรายวัน, ตามชั่วโมงลงทะเบียน, Triage, ประเภทบริการ, Top 20 visit ที่นานที่สุดพร้อม Timeline หาจุดคอขวด |
| **จัดการโรงพยาบาล** | เพิ่มโรงพยาบาล, ออก `api_key`/`secret_key`, ติดตามสถานะการส่งข้อมูลของแต่ละ รพ. |
| **ตัวส่งข้อมูลจาก HIS** | `sender/send.js` + `sender/hosxp-xe4.sql` ดึงข้อมูลจาก HOSxP XE V.4 แล้วส่งเข้าระบบจังหวัด หรือส่ง MOPH HIS Connect ส่วนกลางได้โดยเปลี่ยน `API_URL` |

## หลักการคำนวณระยะเวลารอคอย

- `minute_usage` = `time_finished` − เวลาเริ่ม
  - เวลาเริ่ม = `time_regis`
  - ผู้ป่วยนัด (`service_type = 2`) ที่มาก่อนเวลานัด เริ่มนับที่ `time_appointment` (ตามหมายเหตุข้อ 2 ที่ให้ใช้ service_type ร่วมพิจารณา)
- ผล Lab ที่ออก**หลังรับยาหรือชำระเงินครั้งสุดท้าย** (เช่น outlab) ไม่นับเป็นเวลา Lab และไม่ยืดเวลารวม (`splitLateLab` ใน `src/calc.js`)
  - ใช้กับ Dashboard, ภาพรวมปีงบ, ER และคุณภาพข้อมูล · visit ที่ไม่มีทั้ง `DRUG` และ `CASH` ยังนับตามเดิม · ขั้นตอนอื่นหลังรับยา/ชำระเงินยังนับ
  - `time_finished` และใบ Lab ที่ รพ. ส่งเก็บไว้ตามเดิม `minute_usage_detail` เพิ่ม `late_lab` (จำนวนใบที่ไม่นับ) และ `finished` (เวลาสิ้นสุดที่ใช้คำนวณ)
  - เป็นเกณฑ์ของจังหวัด (ยืนยัน 29 ธ.ค. 2569) ไม่ใช่ของส่วนกลาง ตัวส่งยังส่งข้อมูลเดิมทุกใบ
- `minute_usage_detail` = `{ start_basis, total, service, wait, stages: { SCR, PE, LAB, ... } }`
  - `stages` แต่ละขั้นตอนที่มีหลายรายการ (Lab, X-ray, Consult, พบแพทย์ ฯลฯ) นับช่วงที่ซ้อนกันครั้งเดียว
  - `service` = ผลรวมช่วงเวลาของทุก stage (รวมช่วงที่ซ้อนกัน)
  - `wait` = `total − service` คือเวลาที่ผู้ป่วยรอระหว่างจุดบริการ — เป้าหมายหลักในการลดรอคอย
- `consult` = จำนวน stage `CONS`, `investigation` = จำนวน stage `LAB`, `XRAY`, `PATHO`, `CYTO`
- ตัวชี้วัด OPD 120 นาทีบน Dashboard ไม่นับ ER (`clinic_type = E`) และ Telemedicine (`service_type = 5`) โดยค่าเริ่มต้น (ยกเลิกได้ที่ตัวกรอง)
- เวลาเฉลี่ยและร้อยละที่ผ่านเป้าหมาย คิดเฉพาะ visit ที่ **ข้อมูลครบถ้วน** ตามแนวทาง 22 ธ.ค. 2569 (ยกเลิกได้ที่ตัวกรอง หรือ `complete_only=0`)
  - เอกสารไม่ระบุว่าต้องมีขั้นตอนใดบ้าง ระบบนี้ใช้ `SCR` + `PE` และเวลารวมไม่เกิน 24 ชม. (`isComplete` ใน `src/calc.js`)
  - จำนวน visit นับทั้งหมดเสมอ และแสดงร้อยละข้อมูลครบถ้วนราย รพ.
- สีของเวลาเฉลี่ย: เขียว ≤ 60, เหลือง 61–90, ส้ม 91–120, แดง > 120 นาที

## ติดตั้งและใช้งาน (เซิร์ฟเวอร์ สสจ.)

ต้องการ Node.js 22 ขึ้นไป

```bash
npm ci
cp .env.example .env        # ตั้งค่า ADMIN_PASSWORD
npm start                   # http://localhost:3000
```

หรือใช้ Docker

```bash
docker build -t opddown .
docker run -d -p 3000:3000 -e ADMIN_PASSWORD=รหัสผ่าน -v opd-data:/app/data opddown
```

ทดลองด้วยข้อมูลตัวอย่าง (โรงพยาบาล 10 แห่ง รหัสสมมติ 999xx):

```bash
npm run seed-demo           # สร้างข้อมูล 14 วันย้อนหลัง
```

> ข้อมูล DEMO ใช้รหัสสถานพยาบาลสมมติ ก่อนใช้งานจริงให้ลบไฟล์ `data/opd.sqlite`
> แล้วเพิ่มโรงพยาบาลด้วยรหัส 5 หลักจริงที่หน้า "จัดการโรงพยาบาล"

### อัปเดตเซิร์ฟเวอร์ สสจ.

```bash
sudo bash /opt/opddown/app/scripts/update-server.sh   # สำรอง DB -> git pull -> npm ci -> restart -> ตรวจ /api/health
```

หน้า `/admin.html` แสดงเวอร์ชันเซิร์ฟเวอร์ และคอลัมน์ "เวอร์ชัน sender" ของแต่ละ รพ. (สีเหลือง = รพ. ยังไม่ได้อัปเดต)

### ปิดปรับปรุงเว็บ

```bash
sudo bash /opt/opddown/app/scripts/maintenance.sh on       # คนทั่วไปเห็น "ปิดปรับปรุง" ทุกหน้า
sudo bash /opt/opddown/app/scripts/maintenance.sh off      # กลับมาใช้งานปกติ
sudo bash /opt/opddown/app/scripts/maintenance.sh status   # ดูสถานะ
```

มีผลทันทีไม่ต้อง restart และคงอยู่หลังอัปเดตหรือ restart จนกว่าจะสั่ง `off`

- คนทั่วไปเปิดหน้าใดก็เห็นหน้าปิดปรับปรุง และ API ของ Dashboard ตอบ 503
- ผู้ดูแลเข้าสู่ระบบที่ `/admin.html` แล้วใช้งานได้ทุกหน้า จน token หมดอายุ (`TOKEN_TTL_SEC` ค่าเริ่มต้น 8 ชั่วโมง) หรือออกจากระบบ
- รพ. ส่งข้อมูลเข้า `/api/his` ได้ตามปกติ

### ขั้นตอนเปิดใช้งานให้โรงพยาบาล

1. ผู้ดูแลเข้าหน้า `/admin.html` → เพิ่มโรงพยาบาล (hospcode, ชื่อ, อำเภอ)
2. กด **สร้าง Key** → ส่ง `api_key` / `secret_key` ให้ทีม IT ของโรงพยาบาล (ระบบไม่แสดง secret ซ้ำ)
3. โรงพยาบาลตั้งค่าตัวส่งข้อมูล (ด้านล่าง) และตั้งเวลาส่งอัตโนมัติ

## ตัวส่งข้อมูลจาก HOSxP XE V.4 (ติดตั้งที่โรงพยาบาล)

```bash
cp sender/.env.example sender/.env     # ตั้งค่าฐานข้อมูล HIS, API_URL, API_KEY, SECRET_KEY
node sender/send.js --clinics --dry-run  # ตรวจข้อมูลก่อน ไม่ส่งจริง
node sender/send.js --clinics            # ส่งทะเบียนห้องตรวจ + ข้อมูลวันนี้
node sender/send.js --days 7             # ส่งย้อนหลัง 7 วัน
```

ตัวอย่าง crontab ส่งทุก 30 นาทีช่วงเวลาราชการ และส่งซ้ำของเมื่อวานตอนตี 1:

```
*/30 7-20 * * *  cd /opt/opddown && node sender/send.js
0 1 * * *        cd /opt/opddown && node sender/send.js --days 2 --clinics
```

อัปเดต sender อัตโนมัติทุกคืน เพื่อให้ทุกครั้งที่มีการอัปเดตระบบ รพ. ได้เวอร์ชันใหม่ด้วย:

```
30 2 * * *       /opt/opddown/sender/update.sh >> /opt/opddown/update.log 2>&1
```

Windows: รัน `C:\opddown\sender\install-tasks.cmd` ครั้งเดียว (สร้าง `send-opd.bat` และงานตั้งเวลา 3 งาน)

- `sender/update.js` ทำให้ไฟล์ตรงกับ `main` เสมอ: ไฟล์ที่ถูกแก้ในเครื่องถูกสำรองที่ `backup/`, ติดตั้งจาก zip ถูกเปลี่ยนเป็น git, เวอร์ชันใหม่ที่รันไม่ได้ถูกย้อนกลับ
- ถ้าไม่ได้ตั้งงาน 02:30 รอบส่งช่วง 20:00-06:00 จะตรวจอัปเดตให้เอง (`AUTO_UPDATE=0` เพื่อปิด)
- เครื่องรุ่นเก่าที่อัปเดตค้าง: ดาวน์โหลด `sender/update.js` ไฟล์เดียวไปวางใน `sender/` แล้วรัน `node update.js`
- SQL เฉพาะ รพ. ใช้ `sender/local.sql` + `HIS_SQL_FILE=sender/local.sql` (ถ้าแก้ `hosxp-xe4.sql` โดยตรง ตัวอัปเดตจะย้ายให้)

ส่งย้อนหลังอัตโนมัติ: หลังได้เวอร์ชันนี้ ตัวส่งจะส่งข้อมูลตั้งแต่ 1 ต.ค. 2569 ให้เองครั้งเดียวช่วง 20:00-06:00 หยุดแล้วทำต่อได้
(`--backfill` = ส่งทันที, `AUTO_BACKFILL=0` = ปิด, วันเริ่มอยู่ที่ `BACKFILL_FROM` ใน `sender/backfill.js`)

การ map ตาราง HOSxP → stage (อ้างอิง ER Diagram HOSxP XE v4 ในเอกสาร):

| Stage | ตาราง HOSxP | เวลาเริ่ม → สิ้นสุด |
|---|---|---|
| SCR | `opd_dep_queue` (depcode จุดคัดกรอง) | accept_datetime → finish_datetime |
| PE | `ovst_service_time` (DOCTOR) + `doctor.licenseno` | service_begin → service_end |
| LAB | `lab_head` | order → report |
| XRAY | `xray_report` | request → accept |
| CONS | `doctor_consult` | consult → reply |
| DRUG | `rx_stat` หรือ `service_time` (`HOSXP_DRUG_SOURCE=service_time`) | review_start → dispense หรือ service6 → service16 |
| CASH | `rcpt_print` | bill_date + bill_time |

> **สำคัญ:** โครงสร้างและการใช้งานตารางของแต่ละโรงพยาบาลอาจต่างกัน ให้ตรวจสอบ SQL ใน `sender/hosxp-xe4.sql`
> กับฐานข้อมูลจริงด้วย `--dry-run` ก่อนใช้งาน · HIS อื่น (HOSxP V.3, HospitalOS, HI, iHospital, EPHIS, HIMPRO)
> สามารถเขียนไฟล์ SQL ที่คืนคอลัมน์ชื่อเดียวกัน แล้วระบุ `HIS_SQL_FILE`

### ข้อมูลผู้ป่วยมะเร็ง (`sender/cancer.js`, ปิดเป็นค่าเริ่มต้น)

ส่งไประบบแยก trangcancer.tro.moph.go.th เฉพาะ รพ. ที่ตั้ง `CANCER_*` ครบใน `sender/.env` (ดู `.env.example`)
ถ้าไม่ตั้ง จะไม่อ่านและไม่ส่งข้อมูลมะเร็งใด ๆ

- ไม่ส่งชื่อ HN หรือเลขบัตร แปลงเป็นรหัสลับในเครื่อง รพ. ก่อน
- ตรวจตารางและภาระต่อฐานข้อมูลด้วย `node sender/cancer.js --check` (ใช้ EXPLAIN ไม่อ่านข้อมูลผู้ป่วย)
- นับก่อนส่งด้วย `node sender/cancer.js --dry-run --month 2026-11`
- เดือนที่รหัสวินิจฉัยหายหรือน้อยผิดปกติ (ต่ำกว่า 30% ของระดับปกติของ รพ. นั้น) จะไม่ถูกส่ง และลองใหม่เองทุกคืนจนข้อมูลครบ ถ้าตรวจแล้วว่าถูกต้องจริง ส่งด้วย `--month 2026-11 --force`
- ส่งซ้ำ 3 เดือนล่าสุดทุกคืน และ 12 เดือนล่าสุดสัปดาห์ละครั้ง เผื่อลงรหัสช้า
- ทำงานต่อจากรอบส่ง OPD ช่วง 20:00-06:00: ส่ง 3 เดือนล่าสุดใหม่ทุกคืน และไล่ประวัติเดิมจนครบ
- โครงสร้างตารางต่างจากมาตรฐาน: คัดลอก `sender/cancer.sql` แล้วตั้ง `CANCER_SQL_FILE`

## ภาพรวมปีงบประมาณ (`/fiscal.html`)

- เลือกปีงบ (3 ปีล่าสุด) / โรงพยาบาล / ช่วงเช้า 05:00–16:59 หรือทั้งวัน
- เวลาเฉลี่ยแต่ละขั้นตอน (รอคัดกรอง, คัดกรอง, รอพบแพทย์, แพทย์ตรวจ, รับยา, Lab, X-ray) เทียบปีงบก่อนกับ 30 วันล่าสุด, จำนวนครั้งรายเดือน/รายสัปดาห์, แนวโน้ม 3 ปี, รายโรงพยาบาล และตารางความครอบคลุมของข้อมูล
- ไม่มีข้อมูลปีก่อน = แสดงว่า "ยังไม่มีข้อมูล" ไม่ประมาณค่าแทน ให้ รพ. ส่งย้อนหลังด้วยคำสั่งด้านล่าง
- ประเภท รพ. (ศูนย์/ทั่วไป/ชุมชน) กำหนดที่หน้า "จัดการโรงพยาบาล"
- ระบบสรุปข้อมูลรายวันไว้ในตาราง `opd_daily_stat` (`src/fiscal.js`) ปรับทุกครั้งที่ รพ. ส่งข้อมูล และสรุปข้อมูลเดิมให้เองหลังอัปเดต
- API: `GET /api/dashboard/fiscal?fy=2570&hospcode=&period=morning|all`

ส่งข้อมูลย้อนหลัง (ที่ รพ. ควรรันนอกเวลาราชการ ส่งซ้ำได้ ไม่นับซ้ำ):

```bash
node sender/send.js --fy 2569                            # ทั้งปีงบประมาณ
node sender/send.js --from 2026-10-01 --to 2026-11-30    # ตามช่วงวันที่
```

## ห้องฉุกเฉิน (`/er.html`)

- ตามแนวทาง 22 ธ.ค. 2569: เข้าประตู ER → แพทย์ตรวจ 20 + ตรวจ → ตรวจเสร็จ 70 + ตรวจเสร็จ → ออกจาก ER 30 = 120 นาที
- เฉพาะ `clinic_type = E` ตลอด 24 ชั่วโมง แยกตาม Triage, ชั่วโมงที่มาถึง และ รพ. ไม่กระทบตัวชี้วัด OPD
- เข้าประตู ER = `time_arrival` (ตัวส่ง HOSxP ใช้ `er_regist.enter_er_time`) ถ้าไม่มีใช้ `time_regis` · ออกจาก ER = `time_finished`
- วิธีคำนวณอยู่ที่ `computeErSteps` ใน `src/calc.js` · API: `GET /api/dashboard/er?date_from=&date_to=&hospcode=&triage=1,2&investigation=yes|no` (ไม่เกิน 366 วัน)

## คุณภาพข้อมูลราย visit (`/quality.html`)

- บอกว่าแต่ละ visit ขาดหรือผิดส่วนใด (คัดกรอง, พบแพทย์, วินิจฉัย, เวลาผิดปกติ, Triage, ระบบไม่รับ) พร้อมตาราง HOSxP ที่ต้องตรวจ สรุปราย รพ. และห้องตรวจ
- เกณฑ์ทั้งหมดอยู่ที่ `CATALOG` และ `findIssues` ใน `src/quality.js` ไม่รวมวันนี้ เลือกได้ครั้งละไม่เกิน 92 วัน
- Lab, X-ray, Consult, รับยา, ชำระเงิน ที่ไม่มีเลยไม่นับว่าขาด แจ้งเฉพาะเมื่อมีรายการแต่เวลาไม่ครบ
- ยอดรวม `GET /api/dashboard/quality` เปิดเท่ากับ Dashboard · รายการที่มี VN `GET /api/quality/visits` ต้องเข้าสู่ระบบเสมอ: รพ. ใช้ API Key ของตนเองและเห็นเฉพาะ รพ. ตนเอง ผู้ดูแลเห็นทุกแห่ง
- หน้า Dashboard: ตาราง "Visit ที่ใช้เวลานานที่สุด" และ `GET /api/dashboard/visit/:id` ใช้สิทธิ์เดียวกัน ไม่ขึ้นกับ `DASHBOARD_REQUIRE_LOGIN`
- ตัวส่งแนบ `data_quality` เช่น `{"SCR":"no_end"}` เฉพาะเมื่อ login ตอบ `features: ["data_quality"]` จึงไม่ส่งไประบบส่วนกลาง
- ตัวส่งส่ง 30 วันล่าสุดซ้ำคืนละครั้ง (20:00-06:00) เพื่อรับรายการที่แก้ไข ปิดด้วย `AUTO_REFRESH=0`
- `sender/local.sql` เดิมใช้ได้ต่อ แต่ยังแยกสาเหตุไม่ได้ ถ้าต้องการ ให้เอาเงื่อนไขที่กรองเวลาว่างออกจาก `stamps` แล้วเพิ่ม query `stamps_incomplete`

## API

ดูคู่มือฉบับเต็มที่หน้า `/api-docs.html` ของระบบ

```bash
TOKEN=$(curl -s -H "api_key: $API_KEY" -H "secret_key: $SECRET_KEY" http://localhost:3000/api/his/login/api-key | jq -r .token)
gzip -c visits.json | curl -s -X POST http://localhost:3000/api/his/service-time/save-service-time \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "Content-Encoding: gzip" --data-binary @-
```

## ทดสอบ

```bash
npm test
```

## จุดคัดกรอง (SCR) เมื่อรหัสที่ รพ. ตั้งไว้ไม่มีคิว

- ตัวส่งวิเคราะห์ `opd_dep_queue` 14 วันล่าสุดคืนละครั้ง รหัสที่ตั้งไว้ใช้ได้ = ไม่เปลี่ยนอะไร
- ใช้แผนกอื่นแทนเมื่อครบทุกข้อ: ชื่อเป็นจุดคัดกรอง/ซักประวัติ (ไม่ใช่ห้องตรวจ ห้องยา ER หรือคัดกรองโรค), มีเวลาครบ 30 visit ขึ้นไป,
  เสร็จก่อนพบแพทย์จริงอย่างน้อย 80% และครอบคลุมอย่างน้อย 20% ของ visit OPD ไม่ครบ = ไม่ส่ง SCR แต่รายงานรายแผนกให้ สสจ.
- สสจ. เลือกรหัสได้ที่ `/admin.html` ตัวส่งรับค่าตอน login (`sender_config.screen_depcode`) มีผลก่อนรหัสที่หาเอง และเติมเฉพาะ visit ที่ยังไม่มีเวลาคัดกรอง
- จุดคัดกรองที่ใช้เปลี่ยน = ส่งย้อนหลังตั้งแต่ `BACKFILL_FROM` ใหม่เองช่วง 20:00-06:00 (`RESEND` ใน `sender/backfill.js` ใช้สั่งทุก รพ. พร้อมกัน)
- รายงานมีเฉพาะชื่อแผนกและจำนวน ส่งเฉพาะปลายทางที่มี feature `screen_report` ระบบส่วนกลางไม่ได้รับ

## แหล่งเวลารับยา (DRUG)

- ค่าเริ่มต้น `rx_stat` · รพ. ที่ห้องยาบันทึกใน `service_time` ตั้ง `HOSXP_DRUG_SOURCE=service_time` (service6 รับใบสั่งยา → service16 จ่ายยาเสร็จ)
- ความหมายของสองช่องนี้ยืนยันแล้วเฉพาะ รพ.ตรัง จึงไม่เปลี่ยนให้ รพ. อื่นเอง หน้าคุณภาพข้อมูลแสดงจำนวนที่ตัวส่งพบเพื่อให้ห้องยายืนยันก่อน
- เวลาไม่ครบคู่: ไม่ส่งเวลารับยา แต่รายงาน `data_quality` เช่น `{"DRUG":"no_end"}` โปรแกรมส่งที่ รพ. พัฒนาเองใช้รูปแบบเดียวกันได้
- เปลี่ยนแหล่งแล้วเฉพาะ รพ. นั้นส่งย้อนหลังตั้งแต่ `BACKFILL_FROM` ใหม่เองช่วง 20:00-06:00
- มีเวลารับยาแล้ว เวลารวมของ visit จะนับถึงจ่ายยาเสร็จ และผล Lab ที่ออกหลังจากนั้นไม่นับ ส่วน visit ที่เวลารับยาไม่ครบคิดเหมือนเดิม

## จำนวนแพทย์ที่ตรวจรักษาต่อชั่วโมง (provider type 01)

กราฟรายชั่วโมงบน dashboard แสดงจำนวนแพทย์ที่ตรวจรักษาในแต่ละชั่วโมง นับจาก stage `PE` ที่ `reference_type = DR`
แยกคนด้วย `reference_code` (เลข ว.) แพทย์ 1 คนนับในทุกชั่วโมงที่ช่วงเวลาตรวจคาบเกี่ยว กรณีเลือกหลายวันแสดงค่าเฉลี่ยต่อวัน
ไม่ต้องเปลี่ยนรูปแบบ payload — sender รุ่นเดิมส่ง `DR` + เลข ว. อยู่แล้ว

sender รุ่นใหม่ (`sender/hosxp-xe4.sql`) ส่ง `DR` เฉพาะ `doctor.provider_type_code = '01'` และใช้ `HX<doctor.code>` แทนเมื่อแพทย์ไม่มีเลข ว.
ตรวจข้อมูลที่ รพ. ได้ด้วย `node sender/send.js --check-doctors --date YYYY-MM-DD` (ไม่ส่งข้อมูล)

รพ. ที่ไม่บันทึก `ovst_service_time` (เช่น HOSxP v.3) ตัวส่งจะเติมเวลาพบแพทย์จาก `service_time.service5` (เริ่มตรวจ) – `service12` (ตรวจเสร็จ)
และแพทย์จาก `ovst.doctor` ให้อัตโนมัติ เฉพาะ visit ที่ไม่มี PE จาก `ovst_service_time` (ตั้ง `HOSXP_PE_SOURCE=ovst_service_time` เพื่อปิด)
ถ้า `HOSXP_SCREEN_DEPCODE` ไม่มีคิวใน `opd_dep_queue` ตัวส่งจะหาจุดคัดกรองเอง (`sender/screen.js`) ดูหัวข้อ "จุดคัดกรอง" ในหน้าจัดการโรงพยาบาล
ตรวจโครงสร้างฐานข้อมูลแบบอ่านอย่างเดียวด้วย `node sender/send.js --check-schema --date YYYY-MM-DD`

API `GET /api/dashboard/summary` เพิ่มฟิลด์ `overall.doctors` และใน `by_hour[]`: `doctors`, `doctors_max`, `pe_visits`, `patients_per_doctor`

### รายงานรายเดือน แยกในเวลา/นอกเวลาราชการ (`/doctors.html`)

- ราย รพ. รายวัน ทุกช่วงเวลา ดาวน์โหลด CSV และพิมพ์ได้ · API `GET /api/dashboard/doctors?month=YYYY-MM&hospcode=&scope=all|opd|er` (`src/doctors.js`)
- ในเวลาราชการ = จันทร์-ศุกร์ 08:30-16:30 ที่ไม่ใช่วันหยุดราชการ ชั่วโมง 08 และ 16 จึงแบ่งช่วงละ 30 นาที
- วันหยุดราชการอยู่ใน `src/holidays.js` (ต.ค. 2569 - ธ.ค. 2570) เพิ่ม/เอาออกได้ด้วย `HOLIDAYS_EXTRA` ใน `.env`
- ใช้กฎนับแพทย์เดียวกับ Dashboard แต่ค่าเริ่มต้นรวม ER และจัดวันตามเวลาที่เริ่มตรวจจริง
- รพ. ที่ไม่พบแพทย์จะมีหมายเหตุสาเหตุและวิธีแก้ (`diagnose`) เฉพาะสิ่งที่ข้อมูลบนเซิร์ฟเวอร์บอกได้ นอกนั้นให้คำสั่งตรวจที่ รพ.
