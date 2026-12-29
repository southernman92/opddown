'use strict';
/** จุดคัดกรองของแต่ละ รพ.: รับรายงานจากตัวส่ง และให้ สสจ. เลือก depcode จากส่วนกลางโดยไม่ต้องเข้าเครื่อง รพ. */
const { formatTime } = require('./calc');

const STATUS = new Set(['few_visits', 'configured', 'configured_no_time', 'no_queue', 'auto', 'candidates']);
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const count = (v) => Math.max(0, Math.floor(Number(v)) || 0);
const list = (v) => (Array.isArray(v) ? v.slice(0, 60) : []);

/** เก็บเฉพาะฟิลด์ที่รู้จัก */
function cleanReport(r) {
  if (!r || typeof r !== 'object' || !STATUS.has(r.status)) return null;
  return {
    from: text(r.from, 10), to: text(r.to, 10), visits: count(r.visits), configured: text(r.configured, 10), status: r.status,
    codes: list(r.codes).slice(0, 10).map((c) => text(c, 10)), custom_sql: r.custom_sql === true,
    departments: list(r.departments).filter((d) => d && typeof d === 'object').map((d) => ({
      depcode: text(d.depcode, 10), name: text(d.name, 100), visits: count(d.visits), usable: count(d.usable), pairs: count(d.pairs), before: count(d.before),
      median_min: d.median_min === null || d.median_min === undefined ? null : count(d.median_min), screen_name: d.screen_name === true,
    })),
    other: list(r.other).filter((o) => o && typeof o === 'object').map((o) => ({ source: text(o.source, 60), visits: count(o.visits) })),
  };
}

/** '' = ตัวส่งหาเอง, '-' = ใช้เฉพาะรหัสที่ รพ. ตั้ง, 'a,b' ; undefined = รูปแบบผิด */
function parseSetting(v) {
  const s = text(v, 200);
  if (s === '' || s === '-') return s;
  const codes = [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];
  return codes.length && codes.length <= 10 && codes.every((c) => /^[0-9A-Za-z]{1,10}$/.test(c)) ? codes.join(',') : undefined;
}

function makeScreen(db) {
  const put = db.prepare('INSERT OR REPLACE INTO screen_report (hospcode, report) VALUES (?, ?)');
  const setting = db.prepare('UPDATE hospital SET screen_depcode = ? WHERE hospcode = ?');
  return {
    saveReport(hospcode, raw) {
      const r = cleanReport(raw);
      if (r) put.run(hospcode, JSON.stringify(r));
      return Boolean(r);
    },
    setCodes: (hospcode, value) => setting.run(value || null, hospcode).changes > 0,
    /** พร้อมสัดส่วน visit OPD ที่มีเวลาคัดกรองจริงในระบบ 7 วันล่าสุด (ไม่รวมวันนี้) */
    overview() {
      const day = (n) => formatTime(Date.now() - n * 86400000).slice(0, 10);
      const rows = db.prepare(`SELECT h.hospcode, h.hospname, h.screen_depcode, r.report, r.lastupdate,
          COUNT(v.visit_id) AS visits, SUM(v.visit_id IS NOT NULL AND EXISTS (SELECT 1 FROM opd_visit_timestamp t WHERE t.visit_id = v.visit_id AND t.stage_code = 'SCR')) AS with_scr
        FROM hospital h LEFT JOIN screen_report r ON r.hospcode = h.hospcode
        LEFT JOIN opd_visit v ON v.hospcode = h.hospcode AND v.visit_date BETWEEN ? AND ? AND v.clinic_type <> 'E' AND v.service_type <> '5'
        WHERE h.isactive = 1 GROUP BY h.hospcode ORDER BY h.hospcode`).all(day(7), day(1));
      return rows.map((r) => ({ ...r, screen_depcode: r.screen_depcode || '', with_scr: r.with_scr || 0, report: r.report ? JSON.parse(r.report) : null }));
    },
  };
}

module.exports = { makeScreen, cleanReport, parseSetting };
