'use strict';
/**
 * ภาพรวมปีงบประมาณ (1 ต.ค. - 30 ก.ย.) : ค่าเฉลี่ยแต่ละขั้นตอน เทียบปีงบก่อน และแนวโน้ม 3 ปี
 *
 * ข้อมูลหลายปีมีหลายล้าน visit จึงสรุปเป็นรายวัน/รายชั่วโมงไว้ใน opd_daily_stat
 * - ปรับทุกครั้งที่ รพ. ส่งข้อมูล (refreshDay)
 * - ข้อมูลที่มีอยู่ก่อนอัปเดตเวอร์ชัน จะถูกสรุปย้อนหลังให้เองเบื้องหลัง (startBackfill)
 */
const { computeSteps, computeUsage, formatTime, parseTime, isKpiVisit } = require('./calc');

// เพิ่มเลขนี้เมื่อเปลี่ยนวิธีคำนวณ เพื่อให้ระบบสรุปใหม่ทั้งหมดเอง
const STAT_VERSION = 3; // 3 = ผล Lab ที่ออกหลังรับยา/ชำระเงินไม่นับ
const METRICS = ['total', 'wait_scr', 'scr', 'wait_doc', 'exam', 'drug', 'lab', 'xray'];
const STEP_NAMES = {
  wait_scr: 'รอคัดกรอง',
  scr: 'คัดกรอง',
  wait_doc: 'รอพบแพทย์',
  exam: 'พบแพทย์',
  drug: 'รับยา',
  lab: 'Lab',
  xray: 'X-ray',
};
const HOSP_TYPES = { A: 'รพ.ศูนย์', S: 'รพ.ทั่วไป', F: 'รพ.ชุมชน' };
const DAY = 86400000;
const TARGET = 120;
const MORNING = [5, 16]; // ลงทะเบียน 05:00-16:59

const r1 = (n) => Math.round(n * 10) / 10;
const isoDate = (ms) => formatTime(ms).slice(0, 10);
const addDays = (iso, n) => isoDate(parseTime(iso) + n * DAY);
/** ปีงบประมาณ พ.ศ. ของวันที่ (2026-10-01 -> 2570) */
const fiscalYear = (iso) => Number(iso.slice(0, 4)) + 543 + (Number(iso.slice(5, 7)) >= 10 ? 1 : 0);
const fyRange = (fy) => ({ from: `${fy - 544}-10-01`, to: `${fy - 543}-09-30` });

function makeFiscal(db, opts = {}) {
  const today = opts.today || (() => isoDate(Date.now()));

  // ตารางนี้สรุปใหม่จากข้อมูลดิบได้เสมอ เปลี่ยนเวอร์ชันจึงสร้างใหม่ทั้งตาราง
  if (db.pragma('user_version', { simple: true }) !== STAT_VERSION) db.exec('DROP TABLE IF EXISTS opd_daily_stat');
  db.exec(`CREATE TABLE IF NOT EXISTS opd_daily_stat (
    hospcode VARCHAR(9) NOT NULL, visit_date DATE NOT NULL, hour TINYINT NOT NULL, kpi TINYINT NOT NULL,
    complete TINYINT NOT NULL DEFAULT 0,
    visits INT NOT NULL, within_target INT NOT NULL,
    ${METRICS.map((m) => `${m}_sum REAL NOT NULL, ${m}_n INT NOT NULL`).join(', ')},
    PRIMARY KEY (hospcode, visit_date, hour, kpi, complete)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_daily_date ON opd_daily_stat (visit_date);`);
  db.pragma(`user_version = ${STAT_VERSION}`);

  const selVisits = db.prepare(`SELECT visit_id, service_type, clinic_type, time_appointment, time_regis, time_finished,
      minute_usage, minute_usage_detail
    FROM opd_visit WHERE hospcode = ? AND visit_date = ?`);
  const selStamps = db.prepare(`SELECT t.visit_id, t.stage_code, t.time_start, t.time_end
    FROM opd_visit v JOIN opd_visit_timestamp t ON t.visit_id = v.visit_id WHERE v.hospcode = ? AND v.visit_date = ?`);
  const updUsage = db.prepare('UPDATE opd_visit SET minute_usage = ?, minute_usage_detail = ? WHERE visit_id = ?');
  const delDay = db.prepare('DELETE FROM opd_daily_stat WHERE hospcode = ? AND visit_date = ?');
  const cols = ['hospcode', 'visit_date', 'hour', 'kpi', 'complete', 'visits', 'within_target', ...METRICS.flatMap((m) => [`${m}_sum`, `${m}_n`])];
  const insStat = db.prepare(`INSERT INTO opd_daily_stat (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`);

  /** คำนวณเวลาที่เก็บไว้กับ visit ใหม่จาก stage เดิม เมื่อวิธีคำนวณเปลี่ยน (รพ. ไม่ต้องส่งซ้ำ และไม่แตะ lastupdate) */
  function refreshUsage(v, stamps) {
    const u = computeUsage(v, stamps);
    const detail = u.minute_usage_detail ? JSON.stringify(u.minute_usage_detail) : null;
    if (u.minute_usage !== v.minute_usage || detail !== v.minute_usage_detail) updUsage.run(u.minute_usage, detail, v.visit_id);
  }

  /** สรุปข้อมูล 1 รพ. 1 วันใหม่ทั้งวัน */
  const refreshDay = db.transaction((hospcode, date) => {
    const stamps = new Map();
    for (const t of selStamps.all(hospcode, date)) {
      if (!stamps.has(t.visit_id)) stamps.set(t.visit_id, []);
      stamps.get(t.visit_id).push(t);
    }
    const acc = new Map();
    for (const v of selVisits.all(hospcode, date)) {
      const hour = Number(v.time_regis.slice(11, 13));
      const kpi = isKpiVisit(v) ? 1 : 0;
      const list = stamps.get(v.visit_id) || [];
      refreshUsage(v, list);
      const steps = computeSteps(v, list);
      const complete = steps.complete ? 1 : 0;
      const key = `${hour}|${kpi}|${complete}`;
      let row = acc.get(key);
      if (!row) {
        row = { hospcode, visit_date: date, hour, kpi, complete, visits: 0, within_target: 0 };
        for (const m of METRICS) row[`${m}_sum`] = row[`${m}_n`] = 0;
        acc.set(key, row);
      }
      row.visits += 1;
      if (steps.total !== null && steps.total <= TARGET) row.within_target += 1;
      for (const m of METRICS) {
        if (steps[m] === null) continue;
        row[`${m}_sum`] += steps[m];
        row[`${m}_n`] += 1;
      }
    }
    delDay.run(hospcode, date);
    for (const row of acc.values()) insStat.run(row);
  });

  let pending = 0;
  /** สรุปวันที่ยังไม่มีใน opd_daily_stat ทีละวัน โดยไม่กั้น request อื่น */
  function startBackfill() {
    const queue = db
      .prepare(`SELECT DISTINCT hospcode, visit_date FROM opd_visit v
        WHERE NOT EXISTS (SELECT 1 FROM opd_daily_stat s WHERE s.hospcode = v.hospcode AND s.visit_date = v.visit_date)
        ORDER BY visit_date`)
      .all();
    pending = queue.length;
    return new Promise((resolve, reject) => {
      const next = () => {
        if (!db.open || !queue.length) return resolve();
        const d = queue.pop(); // วันล่าสุดก่อน
        try {
          refreshDay(d.hospcode, d.visit_date);
        } catch (e) {
          return reject(e);
        }
        pending = queue.length;
        setImmediate(next);
      };
      next();
    });
  }

  /** จำนวน visit นับทั้งหมดเสมอ ส่วนเวลาคิดเฉพาะข้อมูลครบถ้วนเมื่อ completeOnly */
  const sumsOf = (completeOnly) => {
    const sum = (c) => `SUM(${completeOnly ? `s.${c} * s.complete` : `s.${c}`}) ${c}`;
    return ['SUM(s.visits) visits', 'SUM(s.visits * s.complete) complete', ...['within_target', ...METRICS.flatMap((m) => [`${m}_sum`, `${m}_n`])].map(sum)].join(', ');
  };

  function shape(row) {
    const o = { visits: (row && row.visits) || 0, measured: (row && row.total_n) || 0, complete: (row && row.complete) || 0 };
    o.pct_complete = o.visits ? r1((o.complete * 100) / o.visits) : null;
    o.pct_within = o.measured ? r1((row.within_target * 100) / o.measured) : null;
    for (const m of METRICS) {
      const n = (row && row[`${m}_n`]) || 0;
      o[m] = { avg: n ? r1(row[`${m}_sum`] / n) : null, n };
    }
    return o;
  }

  function overview(q = {}) {
    const now = today();
    const currentFy = fiscalYear(now);
    const asked = Number(q.fy);
    const fy = Number.isInteger(asked) && asked >= 2560 && asked <= currentFy ? asked : currentFy;
    const period = q.period === 'all' ? 'all' : 'morning';
    const hospcode = q.hospcode ? String(q.hospcode) : null;
    const completeOnly = String(q.complete_only ?? '1') !== '0';
    const sums = sumsOf(completeOnly);

    /** รวมค่าในช่วงวันที่ แยกตาม expr (ถ้ามี) */
    const query = (from, to, expr) => {
      const where = ['s.kpi = 1', 's.visit_date BETWEEN ? AND ?'];
      const args = [from, to];
      if (hospcode) {
        where.push('s.hospcode = ?');
        args.push(hospcode);
      }
      if (period === 'morning') where.push(`s.hour BETWEEN ${MORNING[0]} AND ${MORNING[1]}`);
      const sql = `SELECT ${expr ? `${expr} k, ` : ''}${sums}, COUNT(DISTINCT s.hospcode) hospitals, COUNT(DISTINCT s.visit_date) days
        FROM opd_daily_stat s LEFT JOIN hospital h ON h.hospcode = s.hospcode
        WHERE ${where.join(' AND ')}${expr ? ' GROUP BY 1 ORDER BY 1' : ''}`;
      return expr ? db.prepare(sql).all(...args) : db.prepare(sql).get(...args);
    };
    const periodOf = (label, from, to) => {
      const row = query(from, to);
      const hours = query(from, to, 's.hour').filter((h) => h.total_n > 0);
      // ชั่วโมงที่มีข้อมูลน้อยกว่า 1% ไม่นำมาจัดอันดับ เพราะค่าเฉลี่ยแกว่งจากไม่กี่ราย
      const usable = hours.filter((h) => h.total_n >= row.total_n * 0.01);
      const longest = usable.map((h) => ({ hour: h.k, avg: r1(h.total_sum / h.total_n), n: h.total_n })).sort((a, b) => b.avg - a.avg)[0] || null;
      return { label, from, to, hospitals: row.hospitals, days: row.days, longest_hour: longest, ...shape(row) };
    };

    const range = fyRange(fy);
    const selected = periodOf(`ปีงบ ${fy}`, range.from, fy === currentFy ? now : range.to);
    const prev = fyRange(fy - 1);
    const baseline = periodOf(`ปีงบ ${fy - 1}`, prev.from, prev.to);
    const recent = fy === currentFy ? periodOf('30 วันล่าสุด', addDays(now, -29), now) : selected;

    const byDate = new Map(query(selected.from, selected.to, 's.visit_date').map((r) => [r.k, r]));
    const by_month = [];
    const by_week = [];
    const bucket = (list, start) => {
      const last = list[list.length - 1];
      if (last && last.start === start) return last;
      const b = { start, visits: 0, total_sum: 0, total_n: 0 };
      list.push(b);
      return b;
    };
    for (let d = selected.from; d <= selected.to; d = addDays(d, 1)) {
      const dow = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; // จันทร์ = 0
      const monday = addDays(d, -dow);
      const row = byDate.get(d);
      for (const b of [bucket(by_month, `${d.slice(0, 7)}-01`), bucket(by_week, monday < selected.from ? selected.from : monday)]) {
        if (!row) continue;
        b.visits += row.visits;
        b.total_sum += row.total_sum;
        b.total_n += row.total_n;
      }
    }
    const finish = (b) => ({ start: b.start, visits: b.visits, avg: b.total_n ? r1(b.total_sum / b.total_n) : null });

    const by_type = query(selected.from, selected.to, "COALESCE(h.hosp_type, '')").map((r) => ({
      type: r.k || null,
      name: HOSP_TYPES[r.k] || 'ยังไม่ระบุประเภท',
      hospitals: r.hospitals,
      visits: r.visits,
    }));

    const active = db.prepare('SELECT hospcode, hospname, hosp_type FROM hospital WHERE isactive = 1 ORDER BY hospcode').all().filter((h) => !hospcode || h.hospcode === hospcode);
    const hospRows = new Map(query(selected.from, selected.to, 's.hospcode').map((r) => [r.k, r]));
    const by_hospital = active.map((h) => ({ hospcode: h.hospcode, hospname: h.hospname, type: HOSP_TYPES[h.hosp_type] || null, ...shape(hospRows.get(h.hospcode)) }));

    const years = [currentFy - 2, currentFy - 1, currentFy];
    const trend = years.map((y) => {
      const row = query(fyRange(y).from, fyRange(y).to);
      return { fy: y, hospitals: row.hospitals, days: row.days, ...shape(row) };
    });

    // ความครอบคลุม: นับทุก visit ที่ส่งมา (ทุกช่วงเวลา) เพื่อบอกว่า รพ. ไหนต้องส่งย้อนหลังเพิ่ม
    const covRows = db
      .prepare(`SELECT hospcode, CASE WHEN visit_date >= ? THEN ? WHEN visit_date >= ? THEN ? ELSE ? END fy,
          SUM(visits) visits, COUNT(DISTINCT visit_date) days
        FROM opd_daily_stat WHERE visit_date BETWEEN ? AND ? GROUP BY 1, 2`)
      .all(fyRange(years[2]).from, years[2], fyRange(years[1]).from, years[1], years[0], fyRange(years[0]).from, fyRange(years[2]).to);
    const coverage = active.map((h) => ({
      hospcode: h.hospcode,
      hospname: h.hospname,
      first_date: db.prepare('SELECT MIN(visit_date) d FROM opd_daily_stat WHERE hospcode = ?').get(h.hospcode).d,
      years: years.map((y) => {
        const r = covRows.find((x) => x.hospcode === h.hospcode && x.fy === y);
        return { fy: y, visits: r ? r.visits : 0, days: r ? r.days : 0 };
      }),
    }));

    return {
      filter: { fy, current_fy: currentFy, period, hospcode, complete_only: completeOnly, date_from: selected.from, date_to: selected.to },
      years,
      building_days: pending,
      step_names: STEP_NAMES,
      sending: { hospitals: active.filter((h) => hospRows.has(h.hospcode)).length, active: active.length },
      selected,
      baseline,
      recent,
      by_month: by_month.map(finish),
      by_week: by_week.map(finish),
      by_type,
      by_hospital,
      trend,
      coverage,
    };
  }

  return { overview, refreshDay, startBackfill };
}

module.exports = { makeFiscal, fiscalYear, fyRange, HOSP_TYPES };
