#!/usr/bin/env node
'use strict';
/**
 * โปรแกรมส่งข้อมูลระยะเวลารอคอย OPD จากฐานข้อมูล HIS (HOSxP XE V.4) ไปยัง API
 *  - ระบบจังหวัด (แอปนี้)        API_URL=http://<server>:3000/api/his
 *  - MOPH HIS Connect ส่วนกลาง  API_URL=https://nrefer.moph.go.th/api/his
 *
 * ใช้:
 *   node sender/send.js                       # ส่งข้อมูลวันนี้
 *   node sender/send.js --date 2026-12-18     # ส่งวันที่ระบุ
 *   node sender/send.js --days 7              # ส่งย้อนหลัง 7 วัน (รวมวันนี้)
 *   node sender/send.js --fy 2569             # ส่งย้อนหลังทั้งปีงบประมาณ (ควรรันนอกเวลาราชการ)
 *   node sender/send.js --from 2026-10-01 --to 2026-11-30   # ส่งย้อนหลังตามช่วงวันที่
 *   node sender/send.js --backfill            # ส่งย้อนหลังตั้งแต่ 1 ต.ค. 2569 เฉพาะวันที่ยังไม่ได้ส่ง ทันที (ปกติทำเองตอนกลางคืน)
 *   node sender/send.js --clinics             # ส่งทะเบียนห้องตรวจ (lib_opd_clinic) ด้วย
 *   node sender/send.js --dry-run             # แสดง JSON ไม่ส่งจริง
 *   node sender/send.js --check-doctors       # ตรวจจำนวนแพทย์ตาม provider_type_code (ไม่ส่งข้อมูล)
 *   node sender/send.js --check-schema        # ตรวจตาราง/คอลัมน์ HOSxP ที่ใช้ และจำนวนแถววันนี้ (อ่านอย่างเดียว)
 *   node sender/send.js --check-screen --date 2026-12-28   # หา depcode จุดคัดกรองสำหรับ HOSXP_SCREEN_DEPCODE (อ่านอย่างเดียว ไม่ส่งข้อมูล)
 *
 * HOSXP_PE_SOURCE = auto (ค่าเริ่มต้น: ovst_service_time ก่อน ถ้า vn ไหนไม่มีใช้ service_time)
 *                 | ovst_service_time | service_time
 * HOSXP_DRUG_SOURCE = rx_stat (ค่าเริ่มต้น) | service_time (service6 รับใบสั่งยา -> service16 จ่ายยาเสร็จ ต้องให้ห้องยายืนยันก่อน)
 *   node sender/send.js --version             # แสดงเวอร์ชัน (commit) ของ sender
 *
 * รอบส่งตามเวลาปกติ ช่วง 20:00-06:00 จะส่งย้อนหลังที่ค้างและตรวจอัปเดตให้เอง (ดู sender/backfill.js)
 * และส่ง 30 วันล่าสุดซ้ำคืนละครั้ง เพื่อให้รายการที่ รพ. แก้ไขภายหลังเข้าระบบเอง
 * ปิดได้ด้วย AUTO_BACKFILL=0 / AUTO_REFRESH=0 / AUTO_UPDATE=0
 *
 * ตั้งค่าผ่าน environment หรือไฟล์ sender/.env (ดู sender/.env.example)
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseSqlFile, buildPayload, chunkBySize, mergeFallback, mergeFallbackPe, drugSource, replaceStage, backfillDates } = require('./build');
const { loadEnv, api, postJson, describeError } = require('./common');
const { openState, pendingDays, allowance, runBackfill, runRefresh, releaseOwnLock, updateDue, applyScreen } = require('./backfill');
const screen = require('./screen');
const { gitVersion } = require('../src/version');

function parseArgs(argv) {
  const a = { days: 1, date: null, clinics: false, dryRun: false, checkDoctors: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--date') a.date = argv[++i];
    else if (argv[i] === '--fy') a.fy = argv[++i] || 'ไม่ระบุ';
    else if (argv[i] === '--from') a.from = argv[++i] || 'ไม่ระบุ';
    else if (argv[i] === '--to') a.to = argv[++i];
    else if (argv[i] === '--days') a.days = Math.max(1, Number(argv[++i]) || 1);
    else if (argv[i] === '--clinics') a.clinics = true;
    else if (argv[i] === '--backfill') a.backfill = true;
    else if (argv[i] === '--backfill-auto') a.backfillAuto = true;
    else if (argv[i] === '--dry-run') a.dryRun = true;
    else if (argv[i] === '--check-doctors') a.checkDoctors = a.dryRun = true;
    else if (argv[i] === '--check-schema') a.checkSchema = a.dryRun = true;
    else if (argv[i] === '--check-screen') a.checkScreen = a.dryRun = true;
  }
  return a;
}

function dates({ date, days, fy, from, to }) {
  if (fy || from) return backfillDates({ fy, from, to }, new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10));
  const base = date ? new Date(`${date}T12:00:00+07:00`) : new Date();
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400000 + 7 * 3600000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

const startedAt = Date.now();
let checkUpdate = false;
let sendCancer = false;

/**
 * จบรอบที่ค้างเอง (ฐานข้อมูลหรือเครือข่ายไม่ตอบ) บน Windows รอบที่ค้างจะเปิด send.log ไว้ ทำให้รอบถัดไปเริ่มไม่ได้เลย
 * นับเวลาใหม่ทุกครั้งที่คำสั่งฐานข้อมูลหรือการส่งตอบกลับ
 */
const STALL = (Number(process.env.SEND_STALL_MIN) || 15) * 60000;
let lastBeat = Date.now();
const beat = (v) => {
  lastBeat = Date.now();
  return v;
};
const watchdog = setInterval(() => {
  if (Date.now() - lastBeat < STALL) return;
  console.error(`${new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16).replace('T', ' ')} หยุดรอบนี้: ฐานข้อมูลหรือปลายทางไม่ตอบเกิน ${STALL / 60000} นาที รอบถัดไปจะลองใหม่`);
  releaseOwnLock();
  autoUpdate();
  process.exit(1);
}, Math.min(STALL, 30000));

async function main() {
  if (process.argv.includes('--version')) return console.log(gitVersion());
  loadEnv(path.join(__dirname, '.env'));
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const apiUrl = (env.API_URL || 'http://localhost:3000/api/his').replace(/\/$/, '');
  let sqlFile = env.HIS_SQL_FILE || path.join(__dirname, 'hosxp-xe4.sql');
  if (!fs.existsSync(sqlFile)) sqlFile = path.resolve(__dirname, '..', sqlFile);
  const onlyBackfill = Boolean(args.backfill || args.backfillAuto);
  // รอบส่งตามเวลาปกติ (ไม่ใช่การทดสอบหรือระบุวันที่เอง)
  const scheduled = !onlyBackfill && !args.dryRun && !args.date && !args.fy && !args.from;
  const auto = (scheduled || args.backfillAuto) && env.AUTO_BACKFILL !== '0';
  checkUpdate = scheduled && env.AUTO_UPDATE !== '0';
  sendCancer = scheduled && Boolean(env.CANCER_API_URL);
  let state = null;
  try {
    if (auto || args.backfill) state = openState(`${apiUrl}|${env.HOSPCODE || ''}`, Date.now());
  } catch (e) {
    console.warn(`ส่งย้อนหลังอัตโนมัติไม่ได้ เขียน sender/.state ไม่ได้: ${e.message}`); // ต้องไม่กระทบการส่งปกติ
  }
  if (args.backfillAuto && !(state && allowance(state, Date.now()))) return;
  const dayList = onlyBackfill ? [] : dates(args);
  const backfill = Boolean(args.fy || args.from);
  const queries = parseSqlFile(fs.readFileSync(sqlFile, 'utf8'));
  // sender/local.sql เดิมไม่มี query ที่เพิ่มภายหลัง: ใช้จากไฟล์มาตรฐาน
  const standard = parseSqlFile(fs.readFileSync(path.join(__dirname, 'hosxp-xe4.sql'), 'utf8'));
  const drugFrom = drugSource(env.HOSXP_DRUG_SOURCE) || 'rx_stat';
  if (!drugSource(env.HOSXP_DRUG_SOURCE)) console.warn(`HOSXP_DRUG_SOURCE=${env.HOSXP_DRUG_SOURCE} ไม่ถูกต้อง ใช้ rx_stat แทน (เลือกได้ rx_stat หรือ service_time)`);

  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: env.HIS_DB_HOST || '127.0.0.1',
    port: Number(env.HIS_DB_PORT || 3306),
    user: env.HIS_DB_USER,
    password: env.HIS_DB_PASSWORD,
    database: env.HIS_DB_NAME || 'hos',
    namedPlaceholders: true,
    dateStrings: true,
    charset: 'utf8mb4',
  });

  for (const fn of ['query', 'execute']) {
    const run = conn[fn].bind(conn);
    conn[fn] = async (...a) => beat(await run(...a));
  }

  try {
    const hospcode = env.HOSPCODE || String((await conn.query(queries.hospcode))[0][0].hospcode);
    let token = null;
    // ส่ง data_quality เฉพาะปลายทางที่แจ้งว่ารองรับ (ระบบจังหวัด) ส่วนกลางได้รูปแบบเดิมทุกประการ
    let quality = args.dryRun && Boolean(queries.stamps_incomplete);
    let tokenAt = 0;
    let login = {};
    const signIn = async () => {
      login = await api(`${apiUrl}/login/api-key`, { headers: { api_key: env.API_KEY || '', secret_key: env.SECRET_KEY || '', 'x-sender-version': gitVersion() } });
      token = login.token;
      quality = Boolean(queries.stamps_incomplete) && Array.isArray(login.features) && login.features.includes('data_quality');
      tokenAt = Date.now();
    };
    if (!args.dryRun) await signIn();
    try {
      if (args.clinics && queries.clinics) {
        const [rows] = await conn.query(queries.clinics);
        const data = rows.map((r) => ({ hospcode, clinic_code: String(r.clinic_code), clinic_name: String(r.clinic_name || r.clinic_code).slice(0, 50), standard_code: String(r.standard_code || '99').slice(0, 6) }));
        if (args.dryRun) console.log(JSON.stringify({ clinics: data }, null, 2));
        else {
          const r = await postJson(`${apiUrl}/service-time/save-clinic`, bearer(token), { data });
          const bad = r.result.rows.filter((x) => x.status !== 200);
          console.log(`ห้องตรวจ: ส่ง ${data.length} รายการ ผิดพลาด ${bad.length}`);
        }
      }
      const p = { screen_dep: env.HOSXP_SCREEN_DEPCODE || '002' };
      let plan = { mode: 'none', codes: [] };
      if (!args.checkSchema && !args.checkScreen && !args.checkDoctors) plan = await planScreen();
      const sendDay = async (d) => {
        const q = { ...p, vstdate: d };
        if (args.checkSchema) {
          await checkSchema(conn, standard, q);
          return 'stop';
        }
        if (args.checkScreen) {
          await checkScreen(conn, q);
          return;
        }
        if (args.checkDoctors) {
          const [rows] = await conn.execute(queries.check_doctors, q);
          console.log(`${d}: [1] แพทย์จาก ovst_service_time (DOCTOR) แยกตาม provider_type_code — นับเป็นแพทย์เฉพาะ 01`);
          console.table(rows);
          if (queries.check_doctors_service_time) {
            try {
              const [r2] = await conn.execute(queries.check_doctors_service_time, q);
              console.log(`${d}: [2] แพทย์จาก ovst.doctor + เวลาใน service_time (ใช้เมื่อ vn ไม่มีข้อมูลใน [1])`);
              console.table(r2);
            } catch (e) {
              console.log(`${d}: [2] อ่าน service_time ไม่ได้: ${e.message}`);
            }
          }
          return;
        }
        const [visits] = await conn.execute(queries.visits, q);
        let [stamps] = await conn.execute(queries.stamps, q);
        const scr = await screen.screenRows(conn, d, stamps, plan, visits.length);
        if (scr.length) {
          const m = mergeFallback(stamps, scr, 'SCR');
          stamps = m.stamps;
          if (m.added) console.log(`${d}: ใช้เวลาคัดกรองจาก depcode ${plan.codes.join(', ')} (${plan.mode === 'central' ? 'สสจ. กำหนด' : 'ตัวส่งพบเอง'}) ${m.added} visit`);
        }
        const peSource = (env.HOSXP_PE_SOURCE || 'auto').toLowerCase();
        if (peSource === 'service_time') stamps = stamps.filter((t) => t.stage_code !== 'PE');
        if (peSource !== 'ovst_service_time' && queries.stamps_pe_service_time) {
          try {
            const [fb] = await conn.execute(queries.stamps_pe_service_time, q);
            const m = mergeFallbackPe(stamps, fb);
            stamps = m.stamps;
            if (m.added) console.log(`${d}: เพิ่มเวลาพบแพทย์จาก service_time ${m.added} visit`);
          } catch (e) {
            console.warn(`${d}: อ่าน service_time ไม่ได้ (ข้ามการเติม PE): ${e.message}`);
          }
        }
        if (drugFrom === 'service_time') {
          try {
            const [rows] = await conn.execute(queries.stamps_drug_service_time || standard.stamps_drug_service_time, q);
            stamps = replaceStage(stamps, rows, 'DRUG');
          } catch (e) {
            if (e.fatal) throw e;
            console.warn(`${d}: อ่านเวลารับยาจาก service_time ไม่ได้ (ใช้ rx_stat ตามเดิม): ${e.message}`);
          }
        }
        const [diags] = await conn.execute(queries.diagnosis, q);
        const data = buildPayload(hospcode, visits, stamps, diags, env.DATA_SOURCE || 'HOSxP XE', quality);
        if (args.dryRun) {
          console.log(JSON.stringify({ date: d, count: data.length, sample: data.slice(0, 3) }, null, 2));
          if (quality) {
            const n = {};
            for (const v of data) for (const [k, p] of Object.entries(v.data_quality)) n[`${k} ${p}`] = (n[`${k} ${p}`] || 0) + 1;
            const without = (code) => data.filter((v) => !v.opd_visit_timestamp.some((t) => t.stage_code === code)).length;
            console.log(`${d}: ไม่มีเวลาคัดกรองที่ใช้ได้ ${without('SCR')} visit · ไม่มีเวลาพบแพทย์ที่ใช้ได้ ${without('PE')} visit · ไม่มีรหัสวินิจฉัย ${data.filter((v) => !v.diagnosis_opd.length).length} visit`);
            const drug = data.filter((v) => v.opd_visit_timestamp.some((t) => t.stage_code === 'DRUG')).length;
            console.log(`${d}: เวลารับยาจาก ${drugFrom}: ครบ ${drug} visit · บันทึกไม่ครบ ${data.filter((v) => v.data_quality.DRUG).length} visit`);
            console.log(`${d}: มีบันทึกแต่เวลาใช้ไม่ได้ (no_start = ไม่มีเวลาเริ่ม, no_end = ไม่มีเวลาสิ้นสุด, reversed = สิ้นสุดก่อนเริ่ม): ${JSON.stringify(n)}`);
          }
          return;
        }
        let ok = 0;
        let fail = 0;
        for (const chunk of chunkBySize(data)) {
          const r = await postJson(`${apiUrl}/service-time/save-service-time`, bearer(token), { data: chunk }).then(beat);
          for (const row of r.result.rows) {
            if (row.status === 200) ok++;
            else {
              fail++;
              if (fail <= 20) console.warn(`  [${d}] vn ${row.vn}: ${row.message}`);
            }
          }
        }
        console.log(`${d}: ส่ง ${data.length} visit สำเร็จ ${ok} ผิดพลาด ${fail}`);
        return { ok, fail };
      };
      /** จุดคัดกรองที่จะใช้เมื่อรหัสที่ตั้งไว้ไม่มีคิว วิเคราะห์หรือรายงานไม่สำเร็จ = ใช้ผลครั้งก่อน ไม่กระทบการส่งปกติ */
      async function planScreen() {
        const now = Date.now();
        let st = screen.load();
        const attempt = async (what, fn) => {
          try {
            await fn();
          } catch (e) {
            if (e.fatal) throw e;
            console.warn(`${what}ไม่ได้: ${describeError(e)}`);
          }
        };
        const persist = () => { if (!args.dryRun) screen.save(st); };
        if (screen.analysisDue(st, p.screen_dep, now)) {
          await attempt('ตรวจหาจุดคัดกรอง', async () => {
            const last = st;
            st = { ...st, at: now, configured: p.screen_dep }; // ไม่สำเร็จ: ลองใหม่รอบถัดไปตามกำหนด ไม่ใช่ทุก 30 นาที
            const report = { ...(await screen.analyse(conn, p.screen_dep, now)), custom_sql: path.basename(sqlFile) !== 'hosxp-xe4.sql' };
            st = screen.remember(last, report, now);
            console.log(`จุดคัดกรอง (${report.from} ถึง ${report.to}): ${screen.describe(report)}`);
          });
          await attempt('บันทึกผลจุดคัดกรอง', async () => persist());
        }
        let central = args.dryRun ? st.central : undefined;
        if (Array.isArray(login.features) && login.features.includes('screen_report')) {
          central = (login.sender_config || {}).screen_depcode || '';
          await attempt('ส่งรายงานจุดคัดกรอง', async () => {
            if (st.central !== central) {
              st.central = central;
              persist();
            }
            if (!st.report || st.sent) return;
            await postJson(`${apiUrl}/service-time/save-screen-report`, bearer(token), { data: st.report });
            st.sent = true;
            persist();
          });
        }
        const chosen = screen.planOf(st, central);
        await attempt('บันทึกจุดคัดกรองที่ใช้', async () => {
          // ต่อท้ายเฉพาะค่าที่ไม่ใช่ค่าเริ่มต้น เพื่อให้เฉพาะ รพ. ที่เปลี่ยนแหล่งเวลารับยาส่งย้อนหลังใหม่
          const key = screen.planKey(chosen, p.screen_dep) + (drugFrom === 'rx_stat' ? '' : `|drug=${drugFrom}`);
          if (!state || !applyScreen(state, key, now)) return;
          if (drugFrom !== 'rx_stat') console.log(`เวลารับยาใช้ ${drugFrom}: จะส่งย้อนหลังใหม่ช่วงกลางคืน`);
          if (chosen.codes.length) console.log(`จะส่งย้อนหลังใหม่ด้วยจุดคัดกรอง ${chosen.codes.join(', ')} ช่วงกลางคืน`);
        });
        return chosen;
      }
      // ส่งย้อนหลังใช้เวลานานกว่าอายุ token จึงเข้าสู่ระบบใหม่เป็นระยะ
      const refreshToken = async () => {
        if (token && Date.now() - tokenAt > 30 * 60000) await signIn();
      };
      const failed = [];
      for (const [i, d] of dayList.entries()) {
        try {
          await refreshToken();
          if (backfill && i % 10 === 0) console.log(`[${i + 1}/${dayList.length}] กำลังส่ง ${d}`);
          if ((await sendDay(d)) === 'stop') break;
        } catch (e) {
          if (!backfill) throw e;
          failed.push(d);
          console.error(`${d}: ไม่สำเร็จ: ${describeError(e)}`);
          // ผิดพลาดติดกันตั้งแต่ต้น หรือฐานข้อมูลหลุด: หยุด ไม่ต้องไล่ส่งทุกวันที่เหลือ
          if (e.fatal || (failed.length === 5 && i === 4)) throw e;
        }
        if (backfill) await new Promise((ok) => setTimeout(ok, 300)); // เว้นจังหวะ ลดภาระฐานข้อมูล HIS
      }
      if (failed.length) {
        console.error(`ส่งไม่สำเร็จ ${failed.length} วัน ส่งซ้ำด้วย --date: ${failed.join(', ')}`);
        process.exitCode = 1;
      } else if (backfill && !args.dryRun) console.log(`ส่งย้อนหลังครบ ${dayList.length} วัน (${dayList[0]} ถึง ${dayList[dayList.length - 1]})`);
      const send = async (d) => {
        await refreshToken();
        return sendDay(d);
      };
      if (state && !args.dryRun && (args.backfill || allowance(state, Date.now()))) {
        const ok = await runBackfill(state, send, { force: args.backfill, describe: describeError }).catch((e) => {
          console.error(`ส่งย้อนหลังไม่สำเร็จ: ${describeError(e)}`);
          return false;
        });
        if (!ok && onlyBackfill) process.exitCode = 1;
      }
      // เพิ่งส่งย้อนหลังครบในคืนนี้: ข้อมูลยังใหม่ เริ่มส่งซ้ำคืนถัดไป
      const fresh = state && Date.now() - Date.parse(state.entry.completedAt) < 20 * 3600000;
      if (scheduled && state && !pendingDays(state).length && !fresh && env.AUTO_REFRESH !== '0') {
        await runRefresh(send, { describe: describeError }).catch((e) => console.error(`ส่งซ้ำ 30 วันล่าสุดไม่สำเร็จ: ${describeError(e)}`));
      }
    } finally {
      if (token) await api(`${apiUrl}/login/token-expire`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    }
  } finally {
    await conn.end();
  }
}

/** ข้อมูลมะเร็ง: เฉพาะ รพ. ที่ตั้ง CANCER_API_URL  แยก process เพื่อไม่ให้กระทบการส่ง OPD */
function runCancer() {
  if (sendCancer) spawnSync(process.execPath, [path.join(__dirname, 'cancer.js'), '--auto'], { stdio: 'inherit', timeout: 2 * 3600000 });
}

/** ตรวจอัปเดตแม้รอบนี้ส่งไม่สำเร็จ เพราะเวอร์ชันใหม่อาจเป็นตัวแก้ปัญหา */
function autoUpdate() {
  try {
    if (checkUpdate && updateDue(startedAt)) spawnSync(process.execPath, [path.join(__dirname, 'update.js'), '--no-backfill'], { stdio: 'inherit' });
  } catch (e) {
    console.warn(`ตรวจอัปเดตไม่ได้: ${e.message}`);
  }
}

/** แผนกที่มีคิวในวันนั้น เพื่อหาว่าจุดคัดกรองจริงคือ depcode ใด (นับจำนวนเท่านั้น ไม่แสดงข้อมูลผู้ป่วย) */
async function checkScreen(conn, q) {
  const [[{ n }]] = await conn.execute('SELECT COUNT(*) n FROM ovst WHERE vstdate = :vstdate', q);
  const [rows] = await conn.execute(
    `SELECT q.depcode, MAX(k.department) AS department, COUNT(DISTINCT q.vn) AS visits,
            COUNT(DISTINCT CASE WHEN COALESCE(q.accept_datetime, q.queue_datetime) IS NOT NULL AND q.finish_datetime IS NOT NULL THEN q.vn END) AS with_time
     FROM opd_dep_queue q JOIN ovst o ON o.vn = q.vn
     LEFT JOIN kskdepartment k ON k.depcode = q.depcode
     WHERE o.vstdate = :vstdate GROUP BY q.depcode ORDER BY visits DESC LIMIT 40`,
    q,
  );
  console.log(`${q.vstdate}: visit ทั้งหมด ${n} · HOSXP_SCREEN_DEPCODE ที่ตั้งไว้ = ${q.screen_dep}`);
  if (!n) return console.log('ไม่มี visit ในวันที่ระบุ ให้ระบุวันทำการด้วย --date YYYY-MM-DD');
  if (!rows.length) return console.log('ตาราง opd_dep_queue ไม่มีข้อมูลของวันที่ระบุเลย: รพ. ไม่ได้ใช้ระบบคิวแผนกที่บันทึกเวลาคัดกรอง การเปลี่ยน depcode จะไม่ช่วย');
  console.table(rows.map((r) => ({ depcode: r.depcode, แผนก: r.department, visit: Number(r.visits), เวลาครบ: Number(r.with_time), ใช้อยู่: String(r.depcode) === q.screen_dep ? '<<' : '' })));
  const cur = rows.find((r) => String(r.depcode) === q.screen_dep);
  if (cur && Number(cur.with_time)) console.log('depcode ที่ตั้งไว้มีเวลาคัดกรองที่ใช้ได้');
  else if (cur) console.log('depcode ที่ตั้งไว้มีคิว แต่ไม่มีเวลาเริ่มหรือเวลาเสร็จ (finish_datetime): จุดคัดกรองต้องกดรับและกดเสร็จคิวใน HOSxP');
  else {
    console.log('depcode ที่ตั้งไว้ไม่มีคิวเลย: เลือกแถวที่เป็นจุดคัดกรอง/ซักประวัติจากตาราง แล้วแก้ HOSXP_SCREEN_DEPCODE ใน sender/.env');
    const r = await screen.analyse(conn, q.screen_dep, Date.now());
    console.log(`ตัวส่งหาเองจากคิว ${r.from} ถึง ${r.to}: ${screen.describe(r)}`);
  }
}

async function checkSchema(conn, queries, q) {
  const [cols] = await conn.query(queries.check_schema);
  const have = new Set(cols.map((c) => `${c.table_name || c.TABLE_NAME}.${c.column_name || c.COLUMN_NAME}`));
  const need = {
    ovst_service_time: ['vn', 'doctor', 'ovst_service_time_type_code', 'service_begin_datetime', 'service_end_datetime'],
    service_time: ['vn', 'service5', 'service6', 'service12', 'service16'],
    rx_stat: ['vn', 'review_start_datetime', 'review_finish_datetime', 'dispense_datetime'],
    ovst: ['vn', 'doctor', 'main_dep', 'vstdate'],
    doctor: ['code', 'licenseno', 'provider_type_code'],
    opd_dep_queue: ['accept_datetime', 'finish_datetime'],
  };
  console.log('ตาราง/คอลัมน์ที่ sender ใช้ (✓ มี, ✗ ไม่มี):');
  for (const [t, list] of Object.entries(need)) console.log(`  ${t}: ${list.map((c) => `${have.has(`${t}.${c}`) ? '✓' : '✗'} ${c}`).join('  ')}`);
  const counts = [
    ['ovst (visit)', 'SELECT COUNT(*) n FROM ovst WHERE vstdate = :vstdate'],
    ['ovst_service_time DOCTOR', "SELECT COUNT(*) n FROM ovst_service_time st JOIN ovst o ON o.vn = st.vn WHERE o.vstdate = :vstdate AND st.ovst_service_time_type_code = 'DOCTOR'"],
    ['service_time มี service5+service12', "SELECT COUNT(*) n FROM service_time s JOIN ovst o ON o.vn = s.vn WHERE o.vstdate = :vstdate AND s.service5 > '00:00:00' AND s.service12 >= s.service5"],
    ['รับยา: rx_stat เวลาครบ', 'SELECT COUNT(DISTINCT r.vn) n FROM rx_stat r JOIN ovst o ON o.vn = r.vn WHERE o.vstdate = :vstdate AND r.dispense_datetime >= COALESCE(r.review_start_datetime, r.review_finish_datetime)'],
    ['รับยา: service_time มี service6', "SELECT COUNT(*) n FROM service_time s JOIN ovst o ON o.vn = s.vn WHERE o.vstdate = :vstdate AND s.service6 > '00:00:00'"],
    ['รับยา: service_time มี service6+service16', "SELECT COUNT(*) n FROM service_time s JOIN ovst o ON o.vn = s.vn WHERE o.vstdate = :vstdate AND s.service6 > '00:00:00' AND s.service16 >= s.service6"],
    ['ovst.doctor ไม่ว่าง', "SELECT COUNT(*) n FROM ovst WHERE vstdate = :vstdate AND doctor IS NOT NULL AND doctor <> ''"],
    ['แพทย์ใน doctor ที่ provider_type_code = 01', "SELECT COUNT(*) n FROM doctor WHERE provider_type_code = '01'"],
  ];
  console.log(`จำนวนแถววันที่ ${q.vstdate}:`);
  for (const [label, sql] of counts) {
    try {
      const [r] = await conn.execute(sql, q);
      console.log(`  ${label}: ${r[0].n}`);
    } catch (e) {
      console.log(`  ${label}: อ่านไม่ได้ (${e.code || e.message})`);
    }
  }
}

main()
  .catch((e) => {
    console.error('ส่งข้อมูลไม่สำเร็จ:', describeError(e));
    process.exitCode = 1;
  })
  .then(() => {
    clearInterval(watchdog);
    runCancer();
    autoUpdate();
    process.exit();
  });
