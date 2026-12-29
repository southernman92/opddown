'use strict';
/**
 * หาจุดคัดกรองเอง เมื่อ HOSXP_SCREEN_DEPCODE ที่ตั้งไว้ไม่มีคิวใน opd_dep_queue
 *  - รหัสที่ตั้งไว้ใช้ได้: ไม่เปลี่ยนอะไรเลย
 *  - ใช้แผนกอื่นแทนเฉพาะเมื่อมั่นใจ: ชื่อแผนกบอกว่าเป็นจุดคัดกรอง/ซักประวัติ และเวลาเสร็จอยู่ก่อนพบแพทย์จริงเป็นส่วนใหญ่
 *    ไม่ใช้จำนวนผู้ป่วยเป็นตัวเลือก เพราะห้องตรวจหรือห้องยามีคิวมากกว่าได้ และจะทำให้ตัวชี้วัดผิด
 *  - ไม่มั่นใจ: ไม่ส่งเวลาคัดกรอง แต่รายงานจำนวนรายแผนกให้ สสจ. เลือกรหัสจากส่วนกลาง (หน้าจัดการโรงพยาบาล)
 * รายงานมีเฉพาะชื่อแผนกและจำนวน ไม่มีข้อมูลผู้ป่วย และส่งเฉพาะปลายทางที่แจ้งว่ารองรับ (ระบบจังหวัด)
 */
const fs = require('fs');
const path = require('path');
const { toTime, stampProblem } = require('./build');
const { inWindow, STATE_DIR } = require('./backfill');
const { parseTime } = require('../src/calc');

const HOUR = 3600000;
const WINDOW_DAYS = 14;
const MIN = { visits: 30, usable: 30, pairs: 20, before: 0.8, share: 0.2, configured: 0.05 };

const IS_SCREEN = /คัดกรอง|ซักประวัติ|screen/i;
// จุดบริการอื่นที่มีคำว่าคัดกรองอยู่ในชื่อได้
const NOT_OPD = /ห้องตรวจ|ห้องยา|รับยา|จ่ายยา|การเงิน|ชำระเงิน|ชันสูตร|รังสี|ฉุกเฉิน|อุบัติเหตุ|ทันต|ฟัน|ผู้ป่วยใน|กายภาพ|แผนไทย|telemed|x-?ray|\b(er|lab|ipd|ward)\b/i;
// คัดกรองโรค เป็นบริการ ไม่ใช่จุดคัดกรองก่อนพบแพทย์
const DISEASE = /มะเร็ง|เบาหวาน|ความดัน|พัฒนาการ|สุขภาพ|วัณโรค|โควิด|covid|\bari\b|สายตา|จอประสาท|เอดส์|hiv|ซิฟิลิส|ยาเสพติด|ncd|\btb\b/i;

function isScreenName(name) {
  const s = String(name || '');
  return IS_SCREEN.test(s) && !NOT_OPD.test(s) && (/ซักประวัติ/.test(s) || !DISEASE.test(s));
}

/** 'a, b' -> ['a','b'] */
const codeList = (v) => [...new Set(String(v || '').split(',').map((x) => x.trim()).filter((x) => /^[0-9A-Za-z]{1,10}$/.test(x)))].slice(0, 10);

const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null);

/** สะสมสถิติรายแผนกทีละวัน (เก็บเฉพาะจำนวน) */
function newStats() {
  return { visits: 0, deps: new Map(), covered: new Map() };
}
function addDay(stats, visitVns, queue, exams) {
  const opd = new Set(visitVns.map(String));
  stats.visits += opd.size;
  const pe = new Map(exams.map((r) => [String(r.vn), parseTime(toTime(r.time_start))]));
  const day = new Map();
  for (const r of queue) {
    const vn = String(r.vn);
    if (!opd.has(vn)) continue;
    const dep = String(r.depcode ?? '');
    if (!day.has(dep)) day.set(dep, new Map());
    const m = day.get(dep);
    const a = toTime(r.time_start);
    const b = toTime(r.time_end);
    const cur = m.get(vn) || null;
    m.set(vn, stampProblem(a, b) !== null ? cur : cur ? [Math.min(cur[0], parseTime(a)), Math.min(cur[1], parseTime(b))] : [parseTime(a), parseTime(b)]);
  }
  for (const [dep, m] of day) {
    if (!stats.deps.has(dep)) stats.deps.set(dep, { visits: 0, usable: 0, pairs: 0, before: 0, mins: [] });
    const d = stats.deps.get(dep);
    d.visits += m.size;
    for (const [vn, t] of m) {
      if (!t) continue;
      d.usable++;
      d.mins.push((t[1] - t[0]) / 60000);
      if (!stats.covered.has(dep)) stats.covered.set(dep, new Set());
      stats.covered.get(dep).add(vn);
      const start = pe.get(vn);
      if (!start) continue;
      d.pairs++;
      if (t[1] <= start + 60000) d.before++; // เผื่อบันทึกคนละวินาที
    }
  }
}

const passes = (d) => isScreenName(d.name) && d.usable >= MIN.usable && d.pairs >= MIN.pairs && d.before / d.pairs >= MIN.before;

/**
 * @returns {{status, codes, departments}} status:
 *   few_visits | configured (รหัสที่ตั้งไว้ใช้ได้) | configured_no_time (มีคิวแต่ไม่กดรับ/กดเสร็จ)
 *   no_queue (ไม่ใช้คิวเลย) | auto (พบจุดคัดกรองที่มั่นใจ) | candidates (มีคิวแต่ไม่มั่นใจ)
 */
function decide(stats, configured, names = {}) {
  const departments = [...stats.deps].map(([depcode, d]) => ({
    depcode, name: String(names[depcode] || '').slice(0, 100), visits: d.visits, usable: d.usable, pairs: d.pairs, before: d.before, median_min: d.mins.length ? Math.round(median(d.mins)) : null,
  })).map((d) => ({ ...d, screen_name: isScreenName(d.name) })).sort((a, b) => Number(b.screen_name) - Number(a.screen_name) || b.visits - a.visits);
  const out = (status, codes = []) => ({ status, codes, departments });
  if (stats.visits < MIN.visits) return out('few_visits');
  const cur = departments.find((d) => d.depcode === String(configured));
  if (cur && cur.usable / stats.visits >= MIN.configured) return out('configured');
  if (cur && cur.visits / stats.visits >= MIN.configured) return out('configured_no_time');
  if (!departments.length) return out('no_queue');
  const good = departments.filter(passes);
  const covered = new Set(good.flatMap((d) => [...stats.covered.get(d.depcode)]));
  return good.length && covered.size / stats.visits >= MIN.share ? out('auto', good.map((d) => d.depcode).sort().slice(0, 10)) : out('candidates');
}

const describe = (r) => ({
  few_visits: 'visit น้อยเกินไป ยังสรุปไม่ได้',
  configured: `depcode ${r.configured} ที่ตั้งไว้ใช้ได้`,
  configured_no_time: `depcode ${r.configured} มีคิว แต่ไม่มีเวลารับหรือเวลาเสร็จ ต้องกดรับและกดเสร็จคิวใน HOSxP`,
  no_queue: 'ไม่มีข้อมูลคิวแผนกเลย เปลี่ยนรหัสไม่ช่วย',
  auto: `ใช้ depcode ${r.codes.join(', ')} แทน ${r.configured} ที่ไม่มีคิว`,
  candidates: `depcode ${r.configured} ไม่มีคิว และไม่มีแผนกที่มั่นใจว่าเป็นจุดคัดกรอง ให้ สสจ. เลือกจากรายงาน`,
})[r.status];

/** อ่านคิว 14 วันล่าสุด (ไม่รวมวันนี้) ทีละวัน เพื่อไม่ให้เป็นคำสั่งหนักคำสั่งเดียว */
async function analyse(conn, configured, now) {
  const day = (i) => new Date(now + 7 * HOUR - i * 24 * HOUR).toISOString().slice(0, 10);
  const from = day(WINDOW_DAYS);
  const to = day(1);
  const stats = newStats();
  for (let i = WINDOW_DAYS; i >= 1; i--) {
    const q = { d: day(i) };
    const [visits] = await conn.execute('SELECT o.vn FROM ovst o LEFT JOIN er_regist er ON er.vn = o.vn WHERE o.vstdate = :d AND er.vn IS NULL', q);
    if (!visits.length) continue;
    const [queue] = await conn.execute(
      `SELECT q.vn, q.depcode, COALESCE(q.accept_datetime, q.queue_datetime) AS time_start, q.finish_datetime AS time_end
       FROM opd_dep_queue q JOIN ovst o ON o.vn = q.vn WHERE o.vstdate = :d`, q);
    const exams = [];
    const seen = new Set();
    // เวลาเริ่มพบแพทย์ ใช้ลำดับแหล่งเดียวกับ PE ในการส่งปกติ
    for (const sql of [
      "SELECT st.vn, MIN(st.service_begin_datetime) AS time_start FROM ovst_service_time st JOIN ovst o ON o.vn = st.vn WHERE o.vstdate = :d AND st.ovst_service_time_type_code = 'DOCTOR' GROUP BY st.vn",
      "SELECT s.vn, MIN(CONCAT(o.vstdate, ' ', s.service5)) AS time_start FROM service_time s JOIN ovst o ON o.vn = s.vn WHERE o.vstdate = :d AND s.service5 > '00:00:00' GROUP BY s.vn",
    ]) {
      const rows = await conn.execute(sql, q).then((r) => r[0], (e) => { if (e.fatal) throw e; return []; }); // บาง รพ. ไม่มีตารางนี้
      for (const r of rows) if (r.time_start && !seen.has(String(r.vn))) { seen.add(String(r.vn)); exams.push(r); }
    }
    addDay(stats, visits.map((v) => v.vn), queue, exams);
  }
  const [deps] = await conn.query('SELECT depcode, department FROM kskdepartment');
  const result = decide(stats, configured, Object.fromEntries(deps.map((d) => [String(d.depcode), d.department])));
  return { from, to, visits: stats.visits, configured: String(configured), ...result, departments: result.departments.slice(0, 60), other: await otherSources(conn, { from, to }) };
}

/** แหล่งเวลาอื่นที่อาจใช้แทนได้ใน รพ. ที่ไม่ใช้คิว: รายงานจำนวนเท่านั้น ยังไม่นำมาใช้ */
async function otherSources(conn, q) {
  const out = [];
  const read = (p) => p.then((r) => r[0], (e) => { if (e.fatal) throw e; return []; });
  for (const r of await read(conn.execute(
    `SELECT st.ovst_service_time_type_code AS code, COUNT(DISTINCT st.vn) AS n FROM ovst_service_time st JOIN ovst o ON o.vn = st.vn
     WHERE o.vstdate BETWEEN :from AND :to AND st.service_begin_datetime IS NOT NULL AND st.service_end_datetime IS NOT NULL GROUP BY st.ovst_service_time_type_code`, q))) {
    out.push({ source: `ovst_service_time.${r.code}`.slice(0, 60), visits: Number(r.n) });
  }
  const cols = (await read(conn.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'service_time'")))
    .map((r) => String(r.c)).filter((c) => /^service\d{1,2}$/.test(c));
  if (cols.length) {
    const [r] = await read(conn.execute(`SELECT ${cols.map((c) => `SUM(s.${c} > '00:00:00') AS ${c}`).join(', ')} FROM service_time s JOIN ovst o ON o.vn = s.vn WHERE o.vstdate BETWEEN :from AND :to`, q));
    for (const c of cols) if (r && Number(r[c])) out.push({ source: `service_time.${c}`, visits: Number(r[c]) });
  }
  return out.slice(0, 60);
}

const stateFile = (dir) => path.join(dir, 'screen.json');
function load(dir = STATE_DIR) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(dir), 'utf8')) || {};
  } catch {
    return {};
  }
}
function save(state, dir = STATE_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${stateFile(dir)}.tmp`, JSON.stringify(state));
  fs.renameSync(`${stateFile(dir)}.tmp`, stateFile(dir));
}

/** วิเคราะห์คืนละครั้ง ในเวลาทำการทำเฉพาะครั้งแรกหรือเมื่อไม่ได้ทำเกิน 3 วัน (เครื่องที่ปิดกลางคืน) */
function analysisDue(state, configured, now) {
  if (!state.at || state.configured !== String(configured)) return true;
  return now - state.at > (inWindow(now) ? 20 : 72) * HOUR;
}

/** รหัสที่เคยใช้แล้วไม่ถอนเอง กันผลสลับไปมาเมื่อจำนวนใกล้เกณฑ์ (สสจ. ถอนได้จากส่วนกลาง) */
function remember(state, report, now) {
  return { ...state, at: now, configured: report.configured, auto: [...new Set([...(state.auto || []), ...report.codes])].sort(), report, sent: false };
}

/**
 * central: undefined = ปลายทางไม่รองรับ, '' = ให้หาเอง, '-' = สสจ. สั่งไม่ให้ใช้รหัสอื่น, 'a,b' = รหัสที่ สสจ. เลือก
 * mode central เติมทุก visit ที่ยังไม่มีเวลาคัดกรอง · mode auto เติมเฉพาะวันที่รหัสที่ตั้งไว้แทบไม่มีคิว (ไม่เกิน 5% ของ visit)
 */
function planOf(state, central) {
  if (central === '-') return { mode: 'off', codes: [] };
  if (codeList(central).length) return { mode: 'central', codes: codeList(central).sort() };
  return state.auto && state.auto.length ? { mode: 'auto', codes: state.auto } : { mode: 'none', codes: [] };
}
const planKey = (plan, configured) => `${configured}|${plan.mode === 'off' ? 'none' : plan.mode}|${plan.codes.join(',')}`;

/** แถว SCR จากรหัสที่เลือก รูปแบบเดียวกับ query stamps */
async function screenRows(conn, vstdate, stamps, plan, visits = 0) {
  if (!plan.codes.length) return [];
  if (plan.mode === 'auto' && stamps.filter((t) => t.stage_code === 'SCR').length > visits * MIN.configured) return [];
  const [rows] = await conn.execute(
    `SELECT q.vn, 'SCR' AS stage_code, NULL AS reference_type, NULL AS reference_code, q.depcode AS clinic_code,
            COALESCE(q.accept_datetime, q.queue_datetime) AS time_start, q.finish_datetime AS time_end
     FROM opd_dep_queue q JOIN ovst o ON o.vn = q.vn
     WHERE o.vstdate = :vstdate AND q.depcode IN (${plan.codes.map((_, i) => `:c${i}`).join(', ')})`,
    { vstdate, ...Object.fromEntries(plan.codes.map((c, i) => [`c${i}`, c])) },
  );
  return rows;
}

module.exports = { isScreenName, newStats, addDay, decide, describe, analyse, load, save, analysisDue, remember, planOf, planKey, screenRows, codeList };
