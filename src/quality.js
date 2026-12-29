'use strict';
/**
 * คุณภาพข้อมูลราย visit: ขาดการบันทึกส่วนใด เพื่อให้ รพ. แก้ที่ต้นทาง (HIS)
 *  - level fix   = ควรมีทุก visit หรือทำให้ visit ถูกตัดออกจากตัวชี้วัด
 *  - level check = ควรตรวจสอบ อาจไม่ใช่ความผิดพลาด (Lab/X-ray/ยา/การเงิน ถ้าไม่มีเลยไม่ถือว่าขาด เพราะผู้ป่วยบางรายไม่ต้องใช้)
 * สาเหตุ (ไม่มีบันทึก / มีแต่ไม่ครบ / ผิดลำดับ) มาจาก data_quality ที่ตัวส่งรายงาน ถ้าไม่มีรายงานจะตอบว่ายังแยกสาเหตุไม่ได้ ไม่เดา
 * ไม่รวมวันนี้ เพราะผู้ป่วยอาจยังรับบริการไม่เสร็จ
 */
const { isKpiVisit, isComplete, normalizeDate, formatTime, parseTime } = require('./calc');

const DAY = 86400000;
const MAX_DAYS = 92;
const MAX_ROWS = 20000;
const MIN_BASE = 30; // จำนวน visit ขั้นต่ำก่อนสรุปว่าเป็นปัญหาทั้ง รพ./ทั้งห้องตรวจ
const r1 = (n) => Math.round(n * 10) / 10;
const pct = (x, n) => (n ? r1((x * 100) / n) : null);

const REASON = {
  none: 'ไม่พบบันทึก',
  no_start: 'ไม่มีเวลาเริ่ม',
  no_end: 'ไม่มีเวลาสิ้นสุด',
  reversed: 'เวลาสิ้นสุดก่อนเวลาเริ่ม',
  unknown: 'ไม่มีเวลาที่ใช้ได้ (ยังแยกสาเหตุไม่ได้)',
};
const STAGES = {
  SCR: { name: 'คัดกรอง', where: 'opd_dep_queue ของจุดคัดกรอง: accept_datetime / queue_datetime → finish_datetime' },
  PE: { name: 'พบแพทย์', where: 'ovst_service_time (DOCTOR) หรือ service_time: service5 → service12' },
  LAB: { name: 'Lab', where: 'lab_head: order_date/time → report_date/time' },
  XRAY: { name: 'X-ray', where: 'xray_report: request_date/time → accept_date/time' },
  CONS: { name: 'Consult', where: 'doctor_consult: consult_date/time → reply_date/time' },
  DRUG: { name: 'รับยา', where: 'rx_stat: review_start_datetime → dispense_datetime หรือ service_time: service6 → service16 (ตามแหล่งที่ รพ. ตั้งไว้)' },
  CASH: { name: 'ชำระเงิน', where: 'rcpt_print: bill_date, bill_time' },
};
const OPTIONAL = ['LAB', 'XRAY', 'CONS', 'DRUG', 'CASH'];

/** รายการปัญหาทั้งหมด: code -> { label, group, level, where } */
const CATALOG = {};
const define = (code, group, level, label, where) => { CATALOG[code] = { code, group, level, label, where }; };
for (const code of ['SCR', 'PE']) for (const [r, text] of Object.entries(REASON)) define(`${code}_${r}`, code, 'fix', `${STAGES[code].name}: ${text}`, STAGES[code].where);
define('DX_none', 'DX', 'fix', 'วินิจฉัย: ไม่มีรหัสวินิจฉัย', 'ovstdiag');
define('DX_no_principal', 'DX', 'fix', 'วินิจฉัย: ไม่มีวินิจฉัยหลัก (diagtype 1)', 'ovstdiag.diagtype');
define('DX_no_type', 'DX', 'fix', 'วินิจฉัย: มีรหัสแต่ไม่ระบุประเภท', 'ovstdiag.diagtype');
define('TIME_over24', 'TIME', 'fix', 'เวลา: รวมเกิน 24 ชั่วโมง', 'วันที่ของขั้นตอนสุดท้าย หรือผล Lab ที่รายงานข้ามวันใน visit ที่ไม่มีเวลารับยา/ชำระเงิน');
define('CLINIC_none', 'OTHER', 'fix', 'ไม่ระบุห้องตรวจ', 'ovst.main_dep');
define('TRIAGE_none', 'OTHER', 'fix', 'ER: ไม่บันทึกระดับ Triage', 'er_regist.er_emergency_level_id');
define('REJECT', 'OTHER', 'fix', 'ระบบไม่รับ visit นี้', 'ดูข้อความในรายการ');
for (const code of ['SCR', 'PE']) {
  define(`${code}_before_regis`, 'TIME', 'check', `เวลา: เริ่ม${STAGES[code].name}ก่อนลงทะเบียน`, `ovst.vsttime เทียบกับ ${STAGES[code].where}`);
  define(`${code}_zero`, 'TIME', 'check', `เวลา: ${STAGES[code].name} 0 นาที (เริ่มและเสร็จพร้อมกัน)`, STAGES[code].where);
}
define('PE_before_SCR', 'TIME', 'check', 'เวลา: พบแพทย์ก่อนเริ่มคัดกรอง', 'opd_dep_queue เทียบกับ ovst_service_time');
define('PE_no_doctor', 'OTHER', 'check', 'พบแพทย์: ไม่ระบุประเภทหรือเลขใบอนุญาตผู้ตรวจ', 'doctor.provider_type_code, doctor.licenseno');
define('ER_no_arrival', 'OTHER', 'check', 'ER: ไม่มีเวลาเข้าห้องฉุกเฉิน', 'er_regist.enter_er_time');
for (const code of OPTIONAL) for (const r of ['no_start', 'no_end', 'reversed']) define(`${code}_${r}`, 'OPT', 'check', `${STAGES[code].name}: มีรายการแต่${REASON[r]}`, STAGES[code].where);

const NOT_EXAMINED = new Set(['4', '5', '7', '8']); // เสียชีวิตก่อนถึง, ปฏิเสธการรักษา, หนีกลับ: ไม่ถือว่าขาดการพบแพทย์/วินิจฉัย

/**
 * @param v แถว opd_visit (minute_usage_detail และ data_quality เป็น JSON string) + dx_total, dx_principal
 * @param stamps เฉพาะ SCR และ PE
 * @returns {string[]} รหัสปัญหาตาม CATALOG
 */
function findIssues(v, stamps) {
  const out = [];
  const report = v.data_quality ? JSON.parse(v.data_quality) : null;
  const times = { SCR: [], PE: [] };
  for (const t of stamps) times[t.stage_code].push([parseTime(t.time_start), parseTime(t.time_end), t]);
  const missing = (code) => out.push(`${code}_${report ? report[code] || 'none' : 'unknown'}`);
  const examined = !NOT_EXAMINED.has(v.result_code);

  if (isKpiVisit(v) && !times.SCR.length) missing('SCR');
  if (examined && !times.PE.length) missing('PE');
  if (examined && v.result_code !== '9' && !v.dx_total) out.push(report && report.DX === 'no_type' ? 'DX_no_type' : 'DX_none');
  else if (v.dx_total && !v.dx_principal) out.push('DX_no_principal');
  if (v.minute_usage > 24 * 60) out.push('TIME_over24');
  if (v.clinic_code === 'NA') out.push('CLINIC_none');
  if (v.clinic_type === 'E') {
    if (v.triage_level === 'N') out.push('TRIAGE_none');
    if (!v.time_arrival) out.push('ER_no_arrival');
  }

  const regis = parseTime(v.time_regis);
  const first = (code) => Math.min(...times[code].map((x) => x[0]));
  for (const code of ['SCR', 'PE']) {
    if (!times[code].length) continue;
    if (regis - first(code) > 60000) out.push(`${code}_before_regis`);
    if (times[code].every(([a, b]) => a === b)) out.push(`${code}_zero`);
  }
  if (times.SCR.length && times.PE.length && first('PE') < first('SCR')) out.push('PE_before_SCR');
  if (times.PE.length && times.PE.every((x) => !x[2].reference_type)) out.push('PE_no_doctor');
  if (report) for (const code of OPTIONAL) if (report[code]) out.push(`${code}_${report[code]}`);
  return out.filter((c) => CATALOG[c]);
}

const newAcc = () => ({ visits: 0, kpi: 0, complete: 0, fix: 0, check_only: 0, reported: 0, scr: 0, pe: 0, pe_need: 0, dr: 0, dx: 0, drug: 0, drug_bad: 0, groups: {}, issues: {} });

function add(a, v) {
  a.visits += 1;
  if (v.rejected) a.rejected = (a.rejected || 0) + 1;
  else {
    if (v.kpi) a.kpi += 1;
    if (v.kpi && v.complete) a.complete += 1;
    if (v.kpi && v.has_scr) a.scr += 1;
    if (v.need_pe) a.pe_need += 1;
    if (v.need_pe && v.has_pe) a.pe += 1;
    if (v.has_dr) a.dr += 1;
    if (v.dx_total) a.dx += 1;
    if (v.has_drug) a.drug += 1;
    else if (v.issues.some((c) => c.startsWith('DRUG_'))) a.drug_bad += 1;
    if (v.data_quality) a.reported += 1;
  }
  const fix = v.issues.some((c) => CATALOG[c].level === 'fix');
  if (fix) a.fix += 1;
  else if (v.issues.length) a.check_only += 1;
  for (const c of v.issues) a.issues[c] = (a.issues[c] || 0) + 1;
  for (const g of new Set(v.issues.map((c) => CATALOG[c].group))) a.groups[g] = (a.groups[g] || 0) + 1;
}

const shape = (a) => ({
  visits: a.visits,
  kpi_visits: a.kpi,
  pct_complete: pct(a.complete, a.kpi),
  fix: a.fix,
  pct_fix: pct(a.fix, a.visits),
  check_only: a.check_only,
  groups: a.groups,
});

const LOW_DRUG = 80; // % visit ห้องยาที่เวลาครบ ต่ำกว่านี้ให้เตือนว่าค่าเฉลี่ยมาจากผู้ป่วยบางส่วน

/**
 * เวลารับยา: ไม่มีเลย / มีรายการแต่ไม่ครบเลย / ครบบางส่วน
 * @param sources จำนวน visit ราย field ที่ตัวส่งนับจาก HOSxP { from, to, other: [{ source, visits }] } หรือ null
 */
function drugHint(a, saved, sources) {
  const n = (x) => x.toLocaleString('en-US');
  const all = a.drug + a.drug_bad;
  if (a.drug_bad && !a.drug) return `ห้องยามีรายการ ${n(all)} visit แต่ไม่มี visit ใดที่เวลารับยาครบ: ตรวจการบันทึกรับใบสั่งยาและจ่ายยาเสร็จที่ห้องยา`;
  if (all >= MIN_BASE && pct(a.drug, all) < LOW_DRUG) return `เวลารับยาครบ ${n(a.drug)} จาก ${n(all)} visit ที่ห้องยามีรายการ (${pct(a.drug, all)}%): ค่าเฉลี่ยเวลารับยามาจากผู้ป่วยบางส่วน และ visit ที่ไม่ครบมีเวลารวมสิ้นสุดที่ขั้นตอนก่อนหน้า ให้ห้องยาบันทึกจ่ายยาเสร็จทุกราย`;
  if (all || saved < 200) return null;
  const known = sources ? sources.other.filter((o) => o.source.startsWith('service_time.')) : [];
  const count = (f) => (known.find((o) => o.source === `service_time.${f}`) || { visits: 0 }).visits;
  const start = 'ไม่มีเวลารับยาเลย: ';
  if (known.length && !count('service6') && !count('service16')) return `${start}ไม่พบทั้งใน rx_stat และ service_time (service6, service16) ให้ตรวจว่าห้องยาบันทึกรับใบสั่งยาและจ่ายยาเสร็จใน HOSxP หรือไม่`;
  const found = known.length ? ` ตัวส่งพบ service6 ${n(count('service6'))} visit และ service16 ${n(count('service16'))} visit (${sources.from} ถึง ${sources.to})` : '';
  return `${start}ถ้าห้องยาไม่ได้ใช้ rx_stat ให้ตรวจตาราง service_time ช่อง service6 (ห้องยารับใบสั่งยา) และ service16 (จ่ายยาเสร็จ)${found} ถ้าห้องยายืนยันว่าความหมายตรงกัน ให้ตั้ง HOSXP_DRUG_SOURCE=service_time ใน sender/.env`;
}

/** สิ่งที่ขาดทั้ง รพ. มักเป็นการตั้งค่าหรือรุ่นของ HIS ไม่ใช่เจ้าหน้าที่ไม่บันทึก จึงให้ตรวจก่อนไล่แก้ราย visit */
function hints(a, sources = null) {
  const out = [];
  const saved = a.visits - (a.rejected || 0);
  if (saved < MIN_BASE) return out;
  if (a.kpi >= MIN_BASE && a.scr / a.kpi < 0.05) out.push('แทบไม่มีเวลาคัดกรองทั้ง รพ.: รหัสจุดคัดกรองไม่ตรง หรือ รพ. ไม่ได้ใช้คิวที่จุดนั้น สสจ. ดูผลตรวจและเลือกรหัสได้ที่หน้าจัดการโรงพยาบาล หัวข้อจุดคัดกรอง');
  if (a.pe_need >= MIN_BASE && a.pe / a.pe_need < 0.05) out.push('แทบไม่มีเวลาพบแพทย์ทั้ง รพ.: ตรวจตารางที่ใช้ด้วย node sender/send.js --check-schema');
  if (a.pe >= MIN_BASE && !a.dr) out.push('มีเวลาพบแพทย์แต่จำนวนแพทย์เป็น 0: ไม่มีผู้ตรวจที่ provider_type_code = 01 ตรวจด้วย node sender/send.js --check-doctors');
  if (a.dx / saved < 0.2) out.push('แทบไม่มีรหัสวินิจฉัยทั้ง รพ.: ถ้าตัวส่งอ่านจากฐานสำรอง ให้ตรวจว่าซิงก์ตาราง ovstdiag ครบหรือไม่');
  const drug = drugHint(a, saved, sources);
  if (drug) out.push(drug);
  if (a.reported < saved * 0.95) out.push(a.reported ? `ข้อมูล ${saved - a.reported} visit ส่งมาจากตัวส่งรุ่นเดิม จึงยังแยกสาเหตุไม่ได้` : 'ข้อมูลช่วงนี้ส่งจากตัวส่งรุ่นเดิม จึงยังแยกสาเหตุไม่ได้ว่าไม่ได้บันทึกหรือบันทึกไม่ครบ');
  return out;
}

function makeQuality(db, opts = {}) {
  const today = opts.today || (() => formatTime(Date.now()).slice(0, 10));
  const shift = (d, n) => formatTime(parseTime(d) + n * DAY).slice(0, 10);

  function buildFilter(q) {
    const yesterday = shift(today(), -1);
    let date_to = normalizeDate(q.date_to) || yesterday;
    if (date_to > yesterday) date_to = yesterday;
    let date_from = normalizeDate(q.date_from) || shift(date_to, -6);
    if (date_from > date_to) date_from = date_to;
    if (date_from < shift(date_to, 1 - MAX_DAYS)) date_from = shift(date_to, 1 - MAX_DAYS);
    return { date_from, date_to, hospcode: q.hospcode ? String(q.hospcode) : null, clinic_code: q.clinic_code ? String(q.clinic_code) : null };
  }

  /** เรียก onVisit ทีละ visit ที่ตรวจแล้ว เรียงวันล่าสุดก่อน */
  function scan(f, onVisit) {
    const where = ['v.visit_date BETWEEN ? AND ?'];
    const args = [f.date_from, f.date_to];
    if (f.hospcode) {
      where.push('v.hospcode = ?');
      args.push(f.hospcode);
    }
    if (!f.clinic_code) {
      const rej = db.prepare(`SELECT v.*, h.hospname FROM visit_reject v LEFT JOIN hospital h ON h.hospcode = v.hospcode WHERE ${where.join(' AND ')}
        AND NOT EXISTS (SELECT 1 FROM opd_visit o WHERE o.hospcode = v.hospcode AND o.vn = v.vn) ORDER BY v.visit_date DESC, v.hospcode, v.vn`);
      for (const r of rej.iterate(...args)) onVisit({ ...r, rejected: true, issues: ['REJECT'] });
    } else {
      where.push('v.clinic_code = ?');
      args.push(f.clinic_code);
    }
    const rows = db
      .prepare(`SELECT v.visit_id, v.hospcode, h.hospname, v.vn, v.visit_date, v.triage_level, v.service_type, v.clinic_code, c.clinic_name, v.clinic_type,
          v.time_arrival, v.time_regis, v.result_code, v.minute_usage, v.minute_usage_detail, v.data_quality, v.lastupdate,
          (SELECT COUNT(*) FROM diagnosis_opd d WHERE d.visit_id = v.visit_id AND d.diagcode IS NOT NULL) AS dx_total,
          (SELECT COUNT(*) FROM diagnosis_opd d WHERE d.visit_id = v.visit_id AND d.diagcode IS NOT NULL AND d.diagtype = 1) AS dx_principal,
          (SELECT r.message FROM visit_reject r WHERE r.hospcode = v.hospcode AND r.vn = v.vn) AS message,
          t.stage_code, t.reference_type, t.time_start, t.time_end
        FROM opd_visit v
        LEFT JOIN hospital h ON h.hospcode = v.hospcode
        LEFT JOIN lib_opd_clinic c ON c.hospcode = v.hospcode AND c.clinic_code = v.clinic_code
        LEFT JOIN opd_visit_timestamp t ON t.visit_id = v.visit_id AND t.stage_code IN ('SCR', 'PE')
        WHERE ${where.join(' AND ')} ORDER BY v.visit_date DESC, v.hospcode, v.visit_id`)
      .iterate(...args);
    let cur = null;
    let stamps = [];
    const flush = () => {
      if (!cur) return;
      const stages = cur.minute_usage_detail ? JSON.parse(cur.minute_usage_detail).stages : null;
      cur.kpi = isKpiVisit(cur);
      cur.complete = isComplete(cur, stages, cur.minute_usage);
      cur.need_pe = !NOT_EXAMINED.has(cur.result_code);
      cur.has_scr = stamps.some((t) => t.stage_code === 'SCR');
      cur.has_pe = stamps.some((t) => t.stage_code === 'PE');
      cur.has_dr = stamps.some((t) => t.stage_code === 'PE' && t.reference_type === 'DR');
      cur.has_drug = Boolean(stages && 'DRUG' in stages);
      cur.issues = findIssues(cur, stamps);
      if (cur.message) cur.issues.unshift('REJECT'); // เคยรับไว้ แต่การส่งครั้งล่าสุดไม่ผ่าน ข้อมูลที่แสดงจึงเป็นชุดเก่า
      onVisit(cur);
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
  }

  // จำผลไว้ 1 นาที กันการคำนวณซ้ำเมื่อหลายคนเปิดพร้อมกัน
  const cache = new Map();

  /** ยอดรวมเท่านั้น ไม่มี VN */
  function overview(q = {}) {
    const f = buildFilter({ ...q, clinic_code: null });
    const key = JSON.stringify(f);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.result;
    const all = newAcc();
    const hosp = new Map();
    const clinic = new Map();
    const put = (map, k, v) => {
      if (!map.has(k)) map.set(k, Object.assign(newAcc(), { first: v }));
      add(map.get(k), v);
    };
    scan(f, (v) => {
      add(all, v);
      put(hosp, v.hospcode, v);
      if (!v.rejected) put(clinic, `${v.hospcode}|${v.clinic_code}`, v);
    });
    const hospitals = db.prepare('SELECT hospcode, hospname FROM hospital WHERE isactive = 1 ORDER BY hospcode').all().filter((h) => !f.hospcode || h.hospcode === f.hospcode);
    const report = db.prepare('SELECT report FROM screen_report WHERE hospcode = ?');
    const sources = (h) => { const r = report.get(h); return r ? JSON.parse(r.report) : null; };
    const result = {
      filter: { date_from: f.date_from, date_to: f.date_to, hospcode: f.hospcode, max_days: MAX_DAYS },
      catalog: CATALOG,
      overall: shape(all),
      issues: Object.values(CATALOG).filter((c) => all.issues[c.code]).map((c) => ({ ...c, visits: all.issues[c.code], pct: pct(all.issues[c.code], all.visits) }))
        .sort((a, b) => (a.level === b.level ? b.visits - a.visits : a.level === 'fix' ? -1 : 1)),
      by_hospital: hospitals.map((h) => {
        const a = hosp.get(h.hospcode) || newAcc();
        return { ...h, ...shape(a), hints: hints(a, sources(h.hospcode)) };
      }).sort((a, b) => b.fix - a.fix),
      by_clinic: [...clinic.values()].map((a) => ({
        hospcode: a.first.hospcode, hospname: a.first.hospname, clinic_code: a.first.clinic_code, clinic_name: a.first.clinic_name || a.first.clinic_code, ...shape(a),
        // ไม่มีเลยทั้งห้อง: มักเป็นวิธีทำงานหรือการตั้งค่าของห้องนั้น
        no_scr: a.kpi >= MIN_BASE && !a.scr,
        no_pe: a.pe_need >= MIN_BASE && !a.pe,
      })).filter((c) => c.fix).sort((a, b) => b.fix - a.fix).slice(0, 50),
    };
    if (cache.size >= 50) cache.clear();
    cache.set(key, { at: Date.now(), result });
    return result;
  }

  /** รายการราย visit (มี VN) ผู้เรียกต้องตรวจสิทธิ์และจำกัด hospcode มาก่อน */
  function visits(q = {}) {
    const f = buildFilter(q);
    const level = ['fix', 'check', 'all'].includes(q.level) ? q.level : 'fix';
    const issue = CATALOG[q.issue] ? q.issue : null;
    const limit = Math.min(Math.max(Math.floor(Number(q.limit)) || 50, 1), MAX_ROWS);
    const offset = Math.max(Math.floor(Number(q.offset)) || 0, 0);
    let total = 0;
    const rows = [];
    scan(f, (v) => {
      const match = issue ? v.issues.includes(issue) : v.issues.some((c) => level === 'all' || CATALOG[c].level === level);
      if (!match) return;
      total += 1;
      if (total <= offset || rows.length >= limit) return;
      rows.push({
        hospcode: v.hospcode, hospname: v.hospname, vn: v.vn, visit_date: v.visit_date, time_regis: v.time_regis || null,
        clinic_code: v.clinic_code || null, clinic_name: v.clinic_name || v.clinic_code || null, clinic_type: v.clinic_type || null,
        issues: v.issues, message: v.message || null, lastupdate: v.lastupdate,
      });
    });
    return { filter: { ...f, level, issue }, catalog: CATALOG, total, limit, offset, rows };
  }

  return { overview, visits };
}

module.exports = { makeQuality, findIssues, CATALOG };
