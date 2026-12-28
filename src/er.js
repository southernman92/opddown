'use strict';
/**
 * ภาพรวมห้องฉุกเฉิน (ER) ตามแนวทางกองบริหารการสาธารณสุข 22 ธ.ค. 2569
 *   เข้าประตู ER -> แพทย์ตรวจ 20 + ตรวจ -> ตรวจเสร็จ 70 + ตรวจเสร็จ -> ออกจาก ER 30 = 120 นาที
 * เฉพาะ clinic_type = E นับทั้งวัน 24 ชั่วโมง ไม่ใช้เกณฑ์ข้อมูลครบถ้วนของ OPD แต่ละค่าใช้ทุก visit ที่คำนวณค่านั้นได้
 */
const { computeErSteps, normalizeDate, formatTime, parseTime } = require('./calc');

const TARGETS = { door: 20, exam: 70, leave: 30, total: 120 };
const METRICS = ['door', 'exam', 'leave', 'total', 'wait_scr', 'wait_exam', 'lab', 'xray'];
const TRIAGE = { 1: 'วิกฤต', 2: 'ฉุกเฉินมาก', 3: 'ฉุกเฉิน', 4: 'ไม่รุนแรง', 5: 'ทั่วไป', N: 'ไม่ระบุ' };
const MAX_DAYS = 366;
const DAY = 86400000;
const r1 = (n) => Math.round(n * 10) / 10;

function newAcc() {
  const a = { visits: 0, admit: 0, admit_sum: 0, admit_n: 0, admit_within: 0 };
  for (const m of METRICS) a[m] = { sum: 0, n: 0, within: 0 };
  return a;
}

function add(a, v, steps) {
  const admitted = v.result_code === '2';
  a.visits += 1;
  if (admitted) a.admit += 1;
  for (const m of METRICS) {
    if (steps[m] === null) continue;
    a[m].sum += steps[m];
    a[m].n += 1;
    if (TARGETS[m] && steps[m] <= TARGETS[m]) a[m].within += 1;
  }
  if (admitted && steps.total !== null) {
    a.admit_sum += steps.total;
    a.admit_n += 1;
    if (steps.total <= TARGETS.total) a.admit_within += 1;
  }
}

function shape(a) {
  const pct = (x, n) => (n ? r1((x * 100) / n) : null);
  const o = {
    visits: a.visits,
    admit: { visits: a.admit, pct: pct(a.admit, a.visits), avg: a.admit_n ? r1(a.admit_sum / a.admit_n) : null, n: a.admit_n, within: a.admit_within, pct_within: pct(a.admit_within, a.admit_n) },
  };
  for (const m of METRICS) {
    const x = a[m];
    o[m] = { avg: x.n ? r1(x.sum / x.n) : null, n: x.n };
    if (TARGETS[m]) Object.assign(o[m], { target: TARGETS[m], within: x.within, pct_within: pct(x.within, x.n) });
  }
  return o;
}

function makeEr(db, opts = {}) {
  const today = opts.today || (() => formatTime(Date.now()).slice(0, 10));
  db.exec("CREATE INDEX IF NOT EXISTS idx_visit_er ON opd_visit (visit_date, hospcode) WHERE clinic_type = 'E'");

  // ช่วงยาว (เช่นทั้งปีงบ) อ่านหลายแสนแถว จึงจำผลไว้ 1 นาที กันการคำนวณซ้ำเมื่อหลายคนเปิดพร้อมกัน
  const cache = new Map();

  function overview(q = {}) {
    const date_to = normalizeDate(q.date_to) || today();
    let date_from = normalizeDate(q.date_from) || formatTime(parseTime(date_to) - 29 * DAY).slice(0, 10);
    const earliest = formatTime(parseTime(date_to) - (MAX_DAYS - 1) * DAY).slice(0, 10);
    if (date_from < earliest) date_from = earliest;
    const hospcode = q.hospcode ? String(q.hospcode) : null;
    const triage = String(q.triage || '').split(',').filter((t) => TRIAGE[t]);
    const investigation = ['yes', 'no'].includes(q.investigation) ? q.investigation : null;

    const key = JSON.stringify([date_from, date_to, hospcode, triage, investigation]);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.result;

    const where = ["v.clinic_type = 'E'", 'v.visit_date BETWEEN ? AND ?'];
    const args = [date_from, date_to];
    if (hospcode) {
      where.push('v.hospcode = ?');
      args.push(hospcode);
    }
    if (triage.length) {
      where.push(`v.triage_level IN (${triage.map(() => '?').join(',')})`);
      args.push(...triage);
    }
    // Lab / X-ray ตามเอกสาร จึงไม่ใช้ช่อง investigation ที่รวม PATHO และ CYTO ด้วย
    if (investigation) where.push(`${investigation === 'no' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM opd_visit_timestamp x WHERE x.visit_id = v.visit_id AND x.stage_code IN ('LAB', 'XRAY'))`);

    const rows = db
      .prepare(`SELECT v.visit_id, v.hospcode, v.triage_level, v.result_code, v.time_arrival, v.time_regis, v.time_finished,
          t.stage_code, t.time_start, t.time_end
        FROM opd_visit v LEFT JOIN opd_visit_timestamp t ON t.visit_id = v.visit_id
        WHERE ${where.join(' AND ')} ORDER BY v.visit_date, v.hospcode, v.visit_id`)
      .iterate(...args);

    const all = newAcc();
    const groups = { hour: new Map(), triage: new Map(), hosp: new Map() };
    let with_arrival = 0;
    const put = (map, key, v, steps) => {
      if (!map.has(key)) map.set(key, newAcc());
      add(map.get(key), v, steps);
    };
    let cur = null;
    let stamps = [];
    const flush = () => {
      if (!cur) return;
      const steps = computeErSteps(cur, stamps);
      if (steps.basis === 'arrival') with_arrival += 1;
      add(all, cur, steps);
      put(groups.hour, new Date(steps.start + 7 * 3600000).getUTCHours(), cur, steps);
      put(groups.triage, TRIAGE[cur.triage_level] ? cur.triage_level : 'N', cur, steps);
      put(groups.hosp, cur.hospcode, cur, steps);
    };
    for (const r of rows) {
      if (!cur || r.visit_id !== cur.visit_id) {
        flush();
        cur = r;
        stamps = [];
      }
      if (r.stage_code) stamps.push(r);
    }
    flush();

    const get = (map, k) => shape(map.get(k) || newAcc());
    const by_hour = Array.from({ length: 24 }, (_, hour) => ({ hour, ...get(groups.hour, hour) }));
    const peak = all.visits ? by_hour.reduce((a, b) => (b.visits > a.visits ? b : a)) : null;
    const hospitals = db.prepare('SELECT hospcode, hospname FROM hospital WHERE isactive = 1 ORDER BY hospcode').all().filter((h) => !hospcode || h.hospcode === hospcode);
    const result = {
      filter: { date_from, date_to, hospcode, triage, investigation },
      targets: TARGETS,
      overall: { ...shape(all), hospitals: groups.hosp.size, with_arrival, peak_hour: peak && { hour: peak.hour, visits: peak.visits } },
      by_triage: Object.entries(TRIAGE).map(([code, name]) => ({ code, name, ...get(groups.triage, code) })),
      by_hour,
      by_hospital: hospitals.map((h) => ({ ...h, ...get(groups.hosp, h.hospcode) })).sort((a, b) => b.visits - a.visits),
    };
    if (parseTime(date_to) - parseTime(date_from) > 62 * DAY) {
      if (cache.size >= 50) cache.clear();
      cache.set(key, { at: Date.now(), result });
    }
    return result;
  }

  return { overview };
}

module.exports = { makeEr };
