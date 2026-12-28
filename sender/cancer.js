#!/usr/bin/env node
'use strict';
/**
 * ส่งข้อมูลผู้ป่วยมะเร็ง (ICD-10 C00-C97) ไประบบข้อมูลผู้ป่วยมะเร็ง จังหวัดตรัง
 *  - ทำงานเฉพาะ รพ. ที่ตั้ง CANCER_API_URL ใน sender/.env
 *  - ไม่ส่งชื่อ HN หรือเลขบัตรประชาชน: แปลงเลขบัตรเป็นรหัสลับ (HMAC-SHA256 ด้วย CANCER_ID_KEY) ในเครื่องนี้ก่อน
 *  - ส่งทีละเดือน: ทุกคืนส่ง 3 เดือนล่าสุดใหม่ (สัปดาห์ละครั้งส่ง 12 เดือน เผื่อลงรหัสช้า) แล้วไล่ส่งประวัติเดิมย้อนหลังจนครบ
 *    (เดือนก่อน count_from ส่งเฉพาะรหัสลับ รหัสโรค และวันที่ เพื่อใช้ตัดคนที่ไม่ใช่รายใหม่)
 *
 *   node sender/cancer.js --check                       # ตรวจตารางและภาระของคำสั่ง ไม่อ่านข้อมูลผู้ป่วย ไม่ส่งข้อมูล
 *   node sender/cancer.js --dry-run [--month 2026-11]   # นับสิ่งที่จะส่ง ไม่ส่งจริง (เพิ่ม --sample เพื่อดูตัวอย่างข้อมูล)
 *   node sender/cancer.js --month 2026-11               # ส่งเดือนที่ระบุทันที
 *     เดือนที่รหัสวินิจฉัยขาดผิดปกติจะไม่ถูกส่ง ถ้าตรวจแล้วว่าถูกต้องจริง เติม --force
 *   node sender/cancer.js                               # ส่ง 3 เดือนล่าสุดและประวัติที่ค้างทันที
 *   --auto = เรียกจาก send.js ตามรอบเวลา (ทำงานเองช่วง 20:00-06:00)
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseSqlFile } = require('./build');
const { loadEnv, api, postJson, describeError } = require('./common');
const { inWindow, acquireLock } = require('./backfill');
const { gitVersion } = require('../src/version');

const HOUR = 3600000;
const REFRESH_MONTHS = 3;
const DEEP_MONTHS = 12;
const DEEP_EVERY = 164 * HOUR; // 7 วัน หักเผื่อเวลาเริ่มไม่ตรงกัน
const REFRESH_EVERY = 20 * HOUR;
const PATIENCE = 72 * HOUR;
const BUDGET = 1.25 * HOUR; // รอบ 01:00 ต้องจบก่อนงานอัปเดต 02:30
const STATE_FILE = path.join(__dirname, '.state', 'cancer.json');
const HINT = 'ตรวจ CANCER_API_URL ใน sender/.env เช่น https://trangcancer.tro.moph.go.th';

const thaiMonth = (now) => new Date(now + 7 * HOUR).toISOString().slice(0, 7);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const lastDay = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);

/** เดือนทั้งหมดจากใหม่ไปเก่า */
function monthsBack(from, to) {
  const out = [];
  let [y, m] = to.split('-').map(Number);
  for (;;) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    if (k < from) return out;
    out.push(k);
    if (--m === 0) { m = 12; y--; }
  }
}

/** เลขบัตรประชาชนที่ใช้เทียบคนข้าม รพ. ได้ (13 หลัก หลักตรวจสอบถูก และไม่ใช่เลขสมมติ เช่น 1111111111119) */
function validCid(v) {
  const c = String(v || '').replace(/[\s-]/g, '');
  if (!/^\d{13}$/.test(c) || /^(\d)\1{11}/.test(c)) return null;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(c[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(c[12]) ? c : null;
}

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest('hex');
const keyCheck = (key) => hmac(key, 'trangcancer-id-key-check').slice(0, 16);

function ageAt(birthday, date) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(birthday || '')) return null;
  const a = Number(date.slice(0, 4)) - Number(birthday.slice(0, 4)) - (date.slice(5, 10) < birthday.slice(5, 10) ? 1 : 0);
  return a >= 0 && a <= 130 ? a : null;
}

/** รวมผล OPD/IPD ของหนึ่งเดือนเป็นข้อมูลที่ไม่มีชื่อ HN หรือเลขบัตร */
function buildRows({ diags, refers, patients, hospcode, key, detail }) {
  const people = new Map(patients.map((p) => [String(p.hn), p]));
  const norm = (c) => String(c || '').trim().toUpperCase().replace(/\./g, '');
  const referred = new Set(refers.map((r) => String(r.vn)));
  const out = new Map();
  for (const d of diags) {
    const code = norm(d.code);
    const date = String(d.first_date || '').slice(0, 10);
    if (!/^C\d{2}/.test(code) || !/^[12]\d{3}-\d{2}-\d{2}$/.test(date)) continue;
    const hn = String(d.hn);
    const p = people.get(hn) || {};
    const cid = validCid(p.cid);
    const pid = hmac(key, cid ? `cid:${cid}` : `hn:${hospcode}:${hn}`);
    const k = `${pid}|${code}`;
    const row = out.get(k) || { pid, code, first_date: date, matchable: Boolean(cid) };
    const isFirst = !out.has(k) || date < row.first_date;
    if (isFirst) row.first_date = date;
    if (detail) {
      if (isFirst) {
        row.sex = p.sex === null || p.sex === undefined ? null : String(p.sex);
        row.age = ageAt(p.birthday, date);
        row.district = /^\d{4}$/.test(p.district || '') ? p.district : null;
      }
      const last = String(d.last_date || date).slice(0, 10);
      if (!row.last_date || last > row.last_date) row.last_date = last;
      row.ipd = Boolean(row.ipd || Number(d.ipd));
      row.referred = Boolean(row.referred || referred.has(String(d.vn)));
    }
    out.set(k, row);
  }
  return [...out.values()];
}

/**
 * งานของรอบนี้ { refresh, history } = จำนวนเดือนประวัติเดิมที่ส่งได้  หรือ null ถ้ายังไม่ถึงเวลา
 * กลางวันจะทำเฉพาะเครื่องที่ปิดกลางคืนติดกันเกิน 3 วัน โดยทยอยรอบละ 1 เดือน
 */
function plan(state, now, auto) {
  if (!auto) return { refresh: true, history: Infinity };
  const refresh = now - (state.refreshedAt || 0) > REFRESH_EVERY;
  const pending = !state.historyDone;
  if (inWindow(now)) return refresh || pending ? { refresh, history: Infinity } : null;
  if (now - state.lastNight <= PATIENCE || !(refresh || pending)) return null;
  return { refresh, history: 1 };
}

function openState(target, now, file = STATE_FILE) {
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    /* ยังไม่มีไฟล์ หรือไฟล์เสีย: เริ่มใหม่ (ส่งซ้ำแทนที่ของเดิม ไม่เกิดข้อมูลซ้ำ) */
  }
  const state = all[target] || { lastNight: now, refreshedAt: 0, done: [], historyDone: false };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...all, [target]: state }, null, 1));
    fs.renameSync(`${file}.tmp`, file);
  };
  return { state, save };
}

/**
 * @param months   ทุกเดือนจากใหม่ไปเก่า
 * @param sendMonth async (เดือน, ประวัติครบหรือยังเมื่อส่งเดือนนี้เสร็จ) => จำนวนรายการ
 */
async function run({ state, save }, months, todo, sendMonth, { now = Date.now, pause = 500, touch = () => {}, log = console.log } = {}) {
  const started = now();
  const missing = () => months.filter((m) => !state.done.includes(m));
  const deep = todo.refresh && started - (state.deepAt || 0) > DEEP_EVERY;
  const recent = months.slice(0, deep ? DEEP_MONTHS : REFRESH_MONTHS);
  const older = missing().filter((m) => !recent.includes(m));
  const queue = [...(todo.refresh ? recent : []), ...(todo.history === Infinity ? older : older.slice(0, todo.history))];
  let sent = 0;
  let failed = 0;
  let short = 0; // เดือนที่ข้อมูลใน HOSxP ยังขาด
  let streak = 0;
  for (const m of queue) {
    if (now() - started > BUDGET) break;
    touch();
    try {
      const n = await sendMonth(m, missing().every((x) => x === m));
      if (!state.done.includes(m)) state.done.push(m);
      state.historyDone = !missing().length;
      sent++;
      streak = 0;
      save();
      if (recent.includes(m)) log(`มะเร็ง ${m}: ส่ง ${n} รายการ`);
    } catch (e) {
      if (e.incomplete) short++;
      else failed++;
      log(`มะเร็ง ${m}: ส่งไม่สำเร็จ จะลองใหม่รอบถัดไป: ${describeError(e)}`);
      if (e.fatal || (!e.incomplete && ++streak >= 3)) break; // ข้อมูลขาดเป็นรายเดือน ส่งเดือนอื่นต่อได้
    }
    await new Promise((ok) => setTimeout(ok, pause)); // ลดภาระฐานข้อมูล HIS
  }
  if (todo.refresh && !failed) state.refreshedAt = started;
  if (deep && !failed) state.deepAt = started;
  if (inWindow(started)) state.lastNight = started;
  save();
  const left = missing().length;
  log(`มะเร็ง: รอบนี้ส่ง ${sent} เดือน ${left ? `เหลือประวัติเดิม ${left} เดือน จะทำต่อเองรอบถัดไป` : 'ประวัติเดิมครบแล้ว'}`);
  return failed + short === 0;
}

/** รวมผลนับของ probe หลายวัน */
function sumProbe(rows) {
  const t = { visits: 0, diags: 0, blank: 0, letters: '' };
  for (const r of rows) {
    for (const k of ['visits', 'diags', 'blank']) t[k] += Number(r[k]);
    t.letters = [...new Set(t.letters + (r.letters || ''))].sort().join('');
  }
  return t;
}

/** มีผู้มารับบริการแต่แทบไม่มีรหัสวินิจฉัย (null = ปกติ) */
function missingDiag(t) {
  const coded = t.diags - t.blank;
  return t.visits >= 50 && coded < t.visits * 0.1 ? `วันตัวอย่างมีผู้ป่วยนอก ${t.visits} ครั้ง แต่มีรหัสวินิจฉัย ${coded} รายการ` : null;
}

/** จำนวนรหัสของเดือนนี้ต่ำกว่า 30% ของระดับปกติ (เปอร์เซ็นไทล์ที่ 75 ของเดือนก่อน ๆ ทนต่อการขาดหลายเดือนติดกัน) */
function lowVolume(name, n, previous) {
  const sorted = [...previous].sort((a, b) => a - b);
  const usual = sorted[Math.floor((sorted.length - 1) * 0.75)] || 0;
  return usual >= 100 && n < usual * 0.3 ? `รหัสวินิจฉัย${name}มี ${n} รายการ จากปกติราว ${usual}` : null;
}

/** วันพุธที่ 2 และ 3 ของเดือน ใช้เป็นวันตัวอย่างเทียบวันที่ของสองตาราง */
function sampleDays(month) {
  const first = new Date(`${month}-01T00:00:00Z`).getUTCDay();
  const wed = 1 + ((3 - first + 7) % 7);
  return [wed + 7, wed + 14].map((d) => `${month}-${String(d).padStart(2, '0')}`);
}

/** แผนของ EXPLAIN อ่านทั้งตารางหรือทั้ง index หรือไม่ */
const fullScan = (r) => r.type === 'ALL' || r.type === 'index';

/** ตรวจความพร้อมด้วย EXPLAIN: บอกว่าตารางครบและใช้ index หรือไม่ โดยไม่อ่านข้อมูลรายคน (อ่านเพียงรหัส รพ. และวันที่ visit ล่าสุด) */
async function checkDb(conn, sql) {
  const [[v]] = await conn.query('SELECT VERSION() AS v');
  console.log(`ฐานข้อมูลรุ่น ${v.v} ที่ ${process.env.HIS_DB_HOST || '127.0.0.1'} ฐาน ${process.env.HIS_DB_NAME || 'hos'}`);
  const [[h]] = await conn.query(sql.hospcode);
  const [[last]] = await conn.query('SELECT MAX(vstdate) AS d FROM ovst WHERE vstdate <= CURDATE()');
  const set = process.env.HOSPCODE;
  console.log(`รหัส รพ. ในฐานข้อมูล ${h ? h.hospcode : '-'}${set ? ` (ใน .env ตั้งเป็น ${set})` : ''} · visit ล่าสุด ${last.d || '-'}`);
  const [tables] = await conn.query("SELECT table_name AS t, engine AS e, table_rows AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('ovst', 'ovstdiag', 'ipt', 'iptdiag', 'referout', 'patient')");
  for (const t of tables) console.log(`  ${t.t}: ${t.e} ประมาณ ${Number(t.n).toLocaleString('en-US')} แถว`);
  const p = { from: '2026-11-02', to: '2026-11-02', hns: ['0', '1'], vns: ['0', '1'] };
  let ok = true;
  for (const name of ['opd', 'ipd', 'refer', 'patients']) {
    try {
      const [rows] = await conn.query(`EXPLAIN ${sql[name]}`, p);
      const plan = rows.map((r) => `${r.table || '-'} ${fullScan(r) ? '!!อ่านทั้งตาราง' : `index ${r.key || '-'}`} ~${r.rows ?? '-'} แถว`);
      console.log(`${rows.some(fullScan) ? '!!' : 'OK'} ${name}: ${plan.join(' | ')}`);
    } catch (e) {
      ok = false;
      console.log(`ผิดพลาด ${name}: ${e.message}`);
    }
  }
  if (!ok) process.exitCode = 1;
}

async function main() {
  loadEnv(path.join(__dirname, '.env'));
  const env = process.env;
  const argv = process.argv.slice(2);
  const auto = argv.includes('--auto');
  const check = argv.includes('--check');
  const force = argv.includes('--force');
  const dryRun = check || argv.includes('--dry-run');
  const only = argv.includes('--month') ? argv[argv.indexOf('--month') + 1] || '' : null;
  if (only !== null && !/^20\d\d-(0[1-9]|1[0-2])$/.test(only)) throw new Error('--month ต้องเป็นเดือน ค.ศ. รูปแบบ YYYY-MM');
  if (auto && !env.CANCER_API_URL) return;
  const key = env.CANCER_ID_KEY || (dryRun ? crypto.randomBytes(32).toString('hex') : ''); // ทดสอบได้ก่อนได้รับคีย์จริง
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('CANCER_ID_KEY ใน sender/.env ไม่ถูกต้อง ต้องเป็นค่า 64 ตัวอักษรที่ สสจ. ให้');
  if (!dryRun) for (const k of ['CANCER_API_URL', 'CANCER_API_KEY', 'CANCER_SECRET_KEY']) if (!env[k]) throw new Error(`ยังไม่ได้ตั้ง ${k} ใน sender/.env`);
  const base = (env.CANCER_API_URL || '').replace(/\/$/, '');
  if (!dryRun && !/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base)) throw new Error('CANCER_API_URL ต้องขึ้นต้นด้วย https://');

  const st = openState(`${base}|${env.HOSPCODE || ''}`, Date.now());
  const todo = plan(st.state, Date.now(), auto);
  if (!dryRun && !only) st.save(); // จำเวลาเริ่มไว้นับเครื่องที่ปิดกลางคืน
  if (!todo) return;
  const lock = dryRun ? null : acquireLock();
  if (!dryRun && !lock) return void console.log('มะเร็ง: กำลังส่งข้อมูลย้อนหลังรอบอื่นอยู่ ข้ามรอบนี้');

  let conn;
  try {
    const sqlFile = env.CANCER_SQL_FILE ? path.resolve(__dirname, '..', env.CANCER_SQL_FILE) : path.join(__dirname, 'cancer.sql');
    const sql = parseSqlFile(fs.readFileSync(sqlFile, 'utf8'));
    conn = await require('mysql2/promise').createConnection({
      host: env.HIS_DB_HOST || '127.0.0.1',
      port: Number(env.HIS_DB_PORT || 3306),
      user: env.HIS_DB_USER,
      password: env.HIS_DB_PASSWORD,
      database: env.HIS_DB_NAME || 'hos',
      namedPlaceholders: true,
      dateStrings: true,
      charset: 'utf8mb4',
    });
    const spent = {}; // เวลารวมของแต่ละคำสั่ง ใช้หาจุดที่ช้าตอน --dry-run
    const query = async (name, p) => {
      const t0 = Date.now();
      try {
        return (await conn.query(sql[name], p))[0];
      } finally {
        const s = (spent[name] ??= { n: 0, ms: 0, max: 0 });
        const ms = Date.now() - t0;
        s.n++; s.ms += ms; s.max = Math.max(s.max, ms);
      }
    };
    // หยุดคำสั่งที่นานเกิน 30 วินาทีเอง (MariaDB / MySQL 5.7+ ; รุ่นเก่ากว่านี้ไม่มีตัวเลือกนี้)
    for (const q of ['SET SESSION max_statement_time = 30', 'SET SESSION max_execution_time = 30000']) await conn.query(q).catch(() => {});
    if (check) return await checkDb(conn, sql);
    const hospcode = env.HOSPCODE || String((await query('hospcode'))[0].hospcode);
    const headers = { 'x-api-key': env.CANCER_API_KEY, 'x-secret-key': env.CANCER_SECRET_KEY, 'x-hospcode': hospcode, 'x-id-key-check': keyCheck(key), 'x-sender-version': gitVersion() };
    // ตรวจรหัสเชื่อมต่อก่อนอ่านข้อมูลผู้ป่วย
    const countFrom = dryRun ? '2026-01-01' : (await api(`${base}/api/agent/hello`, { headers }, HINT)).count_from;

    const inChunks = async (name, param, list) => {
      const ids = [...new Set(list)];
      const out = [];
      for (let i = 0; i < ids.length; i += 500) out.push(...(await query(name, { [param]: ids.slice(i, i + 500) })));
      return out;
    };
    // คำสั่งแบบเร็วใช้ได้เมื่อ ovstdiag มีวันที่และมี index ของวันที่ (รพ. ที่ไม่มีจะใช้แบบเดิม)
    let fastOk = false;
    if (sql.opd_fast && sql.probe_date) {
      try {
        const [plan] = await conn.query(`EXPLAIN ${sql.opd_fast}`, { from: '2026-06-10', to: '2026-06-10' });
        fastOk = !plan.some(fullScan);
      } catch (e) {
        if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      }
    }
    // วันที่ใน ovstdiag ต้องตรงกับ ovst ทุกแถวในวันตัวอย่างของเดือนนั้น มิฉะนั้นอาจตกหล่น
    const opdQuery = async (month) => {
      if (!fastOk) return 'opd';
      let n = 0;
      for (const day of sampleDays(month)) {
        const [t] = await query('probe_date', { from: day, to: day });
        if (Number(t.bad)) return 'opd';
        n += Number(t.n);
      }
      return n >= 20 ? 'opd_fast' : 'opd';
    };
    // จำนวนรหัสต่อเดือน จำเฉพาะเดือนเก่าไว้ในไฟล์สถานะ จะได้ไม่ต้องนับใหม่ทุกคืน
    const current = thaiMonth(Date.now());
    const volumes = (st.state.volumes ??= {});
    const volume = async (kind, month) => {
      const k = `${kind}|${month}`;
      if (volumes[k] !== undefined) return volumes[k];
      const n = Number((await query(kind, { from: `${month}-01`, to: lastDay(month) }))[0].n);
      if (month < monthsBack('2000-01', current)[DEEP_MONTHS]) volumes[k] = n;
      return n;
    };
    /** เหตุผลที่เดือนนี้น่าจะขาดรหัสวินิจฉัย หรือ null */
    const incomplete = async (month, dated, empty) => {
      const out = [];
      if (sql.probe_opd) {
        const rows = [];
        for (const day of sampleDays(month)) rows.push(...(await query('probe_opd', { from: day, to: day })));
        const t = sumProbe(rows);
        if (dryRun && empty) console.log(`ไม่พบรหัสมะเร็งทั้งเดือน วันตัวอย่าง ${sampleDays(month).join(' และ ')}: ผู้ป่วยนอก ${t.visits} ครั้ง · รหัสวินิจฉัย ${t.diags} รายการ (ว่าง ${t.blank}) · ตัวแรกของรหัสที่พบ ${t.letters || '-'}`);
        out.push(missingDiag(t));
      }
      // เดือนนี้ยังไม่จบ และผู้ป่วยในของเดือนก่อนมักยังลงรหัสไม่ครบ จึงยังไม่เทียบ
      const age = monthsBack(month, current).length - 1;
      for (const [kind, label, use] of [['volume_opd', 'ผู้ป่วยนอก', dated && age >= 1], ['volume_ipd', 'ผู้ป่วยใน', age >= 2]]) {
        if (!use || !sql[kind]) continue;
        const before = [];
        for (const m of monthsBack('2000-01', month).slice(1, 25)) before.push(await volume(kind, m));
        out.push(lowVolume(label, await volume(kind, month), before));
      }
      return out.filter(Boolean).join(' และ ') || null;
    };
    const readMonth = async (month) => {
      const detail = month >= countFrom.slice(0, 7);
      const diags = [];
      const daily = async (name) => {
        const out = [];
        for (let i = 1; i <= Number(lastDay(month).slice(8)); i++) {
          const day = `${month}-${String(i).padStart(2, '0')}`;
          out.push(...(await query(name, { from: day, to: day })));
          await sleep(50);
        }
        return out;
      };
      const name = await opdQuery(month);
      diags.push(...(await daily(name)));
      diags.push(...(await query('ipd', { from: `${month}-01`, to: lastDay(month) })));
      if (detail) {
        const why = await incomplete(month, name === 'opd_fast', !diags.length);
        if (why && dryRun) console.warn(`!! เดือน ${month} ข้อมูลไม่ครบ จะไม่ถูกส่ง: ${why}`);
        else if (why && !force) throw Object.assign(new Error(`ข้อมูลในฐานนี้ไม่ครบ จึงยังไม่ส่ง: ${why}`), { incomplete: true });
      }
      let refers = [];
      if (detail && diags.length) {
        try {
          refers = await inChunks('refer', 'vns', diags.map((d) => String(d.vn)));
        } catch (e) {
          console.warn(`มะเร็ง ${month}: อ่านข้อมูลส่งต่อไม่ได้ (ส่งข้อมูลอื่นต่อ): ${e.message}`);
        }
      }
      const patients = await inChunks('patients', 'hns', diags.map((d) => String(d.hn)));
      return buildRows({ diags, refers, patients, hospcode, key, detail });
    };
    if (dryRun) {
      const month = only || current;
      const t0 = Date.now();
      const rows = await readMonth(month);
      const n = (f) => rows.filter(f).length;
      console.log(`รพ. ${hospcode} เดือน ${month}: ${rows.length} รายการ จาก ${new Set(rows.map((r) => r.pid)).size} คน (ไม่มีเลขบัตรที่ใช้ได้ ${n((r) => !r.matchable)} · ไม่ทราบอำเภอ ${n((r) => !r.district)} · ผู้ป่วยใน ${n((r) => r.ipd)} · พบรหัสวันเดียวในเดือนนี้ ${n((r) => !r.ipd && r.last_date === r.first_date)} · ส่งต่อ ${n((r) => r.referred)}) ใช้เวลา ${((Date.now() - t0) / 1000).toFixed(1)} วินาที`);
      console.log(`เวลาแยกตามคำสั่ง: ${Object.entries(spent).map(([k, s]) => `${k} ${(s.ms / 1000).toFixed(1)} วิ (${s.n} ครั้ง นานสุด ${(s.max / 1000).toFixed(1)})`).join(' · ')}`);
      if (argv.includes('--sample')) console.log('ตัวอย่างข้อมูลที่จะส่ง:', JSON.stringify(rows.slice(0, 2), null, 2));
      return;
    }
    const sendMonth = async (month, historyDone) => {
      const rows = await readMonth(month);
      const r = await postJson(`${base}/api/agent/month`, headers, { period: month, rows, history_done: historyDone }, HINT);
      if (r.rejected) console.warn(`มะเร็ง ${month}: ปลายทางไม่รับ ${r.rejected} รายการ (รหัสโรคไม่ถูกรูปแบบ)`);
      return r.saved;
    };
    if (only) {
      console.log(`มะเร็ง ${only}: ส่ง ${await sendMonth(only, st.state.historyDone)} รายการ`);
      return;
    }
    const start = (await query('history_start'))[0].d;
    if (!start) throw new Error('ไม่พบข้อมูล visit ในตาราง ovst ตรวจ HIS_DB_NAME');
    if (!(await run(st, monthsBack(String(start).slice(0, 7), current), todo, sendMonth, { touch: lock.touch }))) process.exitCode = 1;
  } finally {
    if (conn) await conn.end().catch(() => {});
    if (lock) lock.release();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('ส่งข้อมูลมะเร็งไม่สำเร็จ:', describeError(e));
    process.exitCode = 1;
  });
}

module.exports = { monthsBack, lastDay, validCid, ageAt, sampleDays, sumProbe, missingDiag, lowVolume, keyCheck, buildRows, plan, openState, run };
