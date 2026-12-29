'use strict';
const ref = require('./reference');
const { splitLateLab, normalizeDate, parseTime, isComplete, isKpiVisit } = require('./calc');

const stageName = Object.fromEntries(ref.staging.map((s) => [s.stage_code, s.stage_name]));
const triageName = Object.fromEntries(ref.triage.map((s) => [s.triage_code, `${s.triage_code} ${s.color}`]));
const serviceName = Object.fromEntries(ref.service_type.map((s) => [s.service_code, s.service_name]));
const clinicTypeName = Object.fromEntries(ref.opd_clinic_type.map((s) => [s.type_code, s.type_name]));

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const r1 = (n) => (n === null || n === undefined || isNaN(n) ? null : Math.round(n * 10) / 10);

function stats(list, target) {
  const complete = list.filter((v) => v.complete).length;
  const mins = list.filter((v) => v.counted).map((v) => v.minute_usage).filter((m) => m !== null && m !== undefined).sort((a, b) => a - b);
  const n = mins.length;
  const sum = mins.reduce((a, b) => a + b, 0);
  const within = mins.filter((m) => m <= target).length;
  return {
    visits: list.length,
    measured: n,
    complete,
    pct_complete: list.length ? r1((complete * 100) / list.length) : null,
    avg: n ? r1(sum / n) : null,
    median: r1(quantile(mins, 0.5)),
    p90: r1(quantile(mins, 0.9)),
    within_target: within,
    pct_within: n ? r1((within * 100) / n) : null,
  };
}

/**
 * จำนวน visit ที่มีเวลาคัดกรอง/พบแพทย์ และเหตุที่ รพ. ไม่มีค่าเฉลี่ย (no_avg = null เมื่อมีค่าเฉลี่ย)
 * never_sent | no_visits | no_scr | no_pe | no_scr_pe | not_both (มีทั้งสองอย่างแต่ไม่อยู่ใน visit เดียวกัน หรือเกิน 24 ชม.) | no_stage (มีเฉพาะ ER/Telemedicine)
 */
function coverage(list, measured, everSent) {
  const kpi = list.filter(isKpiVisit);
  const has = (code) => kpi.filter((v) => v.detail && v.detail.stages && code in v.detail.stages).length;
  const with_scr = has('SCR');
  const with_pe = has('PE');
  let no_avg = null;
  if (!list.length) no_avg = everSent() ? 'no_visits' : 'never_sent';
  else if (!measured) {
    if (!kpi.length) no_avg = 'no_stage';
    else if (!with_scr) no_avg = with_pe ? 'no_scr' : 'no_scr_pe';
    else no_avg = with_pe ? 'not_both' : 'no_pe';
  }
  return { with_scr, with_pe, measured_days: new Set(list.filter((v) => v.counted).map((v) => v.visit_date)).size, no_avg };
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const v of list) {
    const k = keyFn(v);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(v);
  }
  return m;
}

function todayTH() {
  return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
}

function buildFilter(q) {
  const date_from = normalizeDate(q.date_from) || todayTH();
  const date_to = normalizeDate(q.date_to) || date_from;
  const where = ['v.visit_date BETWEEN ? AND ?'];
  const args = [date_from, date_to];
  if (q.hospcode) {
    where.push('v.hospcode = ?');
    args.push(String(q.hospcode));
  }
  if (q.clinic_type) {
    where.push('v.clinic_type = ?');
    args.push(String(q.clinic_type));
  }
  if (q.service_type) {
    where.push('v.service_type = ?');
    args.push(String(q.service_type));
  }
  if (q.clinic_code) {
    where.push('v.clinic_code = ?');
    args.push(String(q.clinic_code));
  }
  // ค่าเริ่มต้น: ตัวชี้วัด OPD ไม่รวม ER และ Telemedicine (ส่ง kpi_only=0 เพื่อดูทั้งหมด)
  if (String(q.kpi_only ?? '1') !== '0') where.push("v.clinic_type <> 'E' AND v.service_type <> '5'");
  return { date_from, date_to, where: where.join(' AND '), args };
}

function makeDashboard(db) {
  /** @param viewer ผู้ที่ดูข้อมูลราย visit ได้: null = ไม่ได้เข้าสู่ระบบ, { hospcode: null } = ผู้ดูแล, { hospcode } = รพ. เห็นเฉพาะของตนเอง */
  function summary(q = {}, viewer = null) {
    const target = Number(q.target) > 0 ? Number(q.target) : 120;
    const f = buildFilter(q);
    const visits = db
      .prepare(`SELECT v.visit_id, v.hospcode, v.vn, v.visit_date, v.triage_level, v.service_type, v.register_type, v.clinic_code,
          v.clinic_type, v.time_regis, v.time_finished, v.minute_usage, v.minute_usage_detail, v.data_quality, v.consult, v.investigation,
          v.result_code, h.hospname, c.clinic_name
        FROM opd_visit v
        LEFT JOIN hospital h ON h.hospcode = v.hospcode
        LEFT JOIN lib_opd_clinic c ON c.hospcode = v.hospcode AND c.clinic_code = v.clinic_code
        WHERE ${f.where}`)
      .all(...f.args);
    // ค่าเริ่มต้นคิดเวลาเฉพาะ visit ที่ข้อมูลครบถ้วน (complete_only=0 เพื่อคิดทุก visit) ส่วนจำนวน visit นับทั้งหมดเสมอ
    const completeOnly = String(q.complete_only ?? '1') !== '0';
    for (const v of visits) {
      v.detail = v.minute_usage_detail ? JSON.parse(v.minute_usage_detail) : null;
      v.complete = isComplete(v, v.detail && v.detail.stages, v.minute_usage);
      v.counted = v.complete || !completeOnly;
    }

    const overall = stats(visits, target);
    const withDetail = visits.filter((v) => v.counted && v.detail);
    overall.avg_wait = withDetail.length ? r1(withDetail.reduce((a, v) => a + v.detail.wait, 0) / withDetail.length) : null;
    overall.avg_service = withDetail.length ? r1(withDetail.reduce((a, v) => a + v.detail.service, 0) / withDetail.length) : null;
    overall.with_investigation = visits.filter((v) => v.investigation > 0).length;
    overall.with_consult = visits.filter((v) => v.consult > 0).length;

    const hospitals = db.prepare('SELECT hospcode, hospname FROM hospital WHERE isactive = 1 ORDER BY hospcode').all();
    const byHospMap = groupBy(visits, (v) => v.hospcode);
    const by_hospital = [];
    const seen = new Set();
    const anyVisit = db.prepare('SELECT 1 FROM opd_visit WHERE hospcode = ? LIMIT 1');
    const hospStats = (code, list) => {
      const s = stats(list, target);
      return { ...s, ...coverage(list, s.measured, () => Boolean(anyVisit.get(code))) };
    };
    for (const h of hospitals) {
      if (q.hospcode && h.hospcode !== q.hospcode) continue;
      seen.add(h.hospcode);
      by_hospital.push({ hospcode: h.hospcode, hospname: h.hospname, ...hospStats(h.hospcode, byHospMap.get(h.hospcode) || []) });
    }
    for (const [k, list] of byHospMap) if (!seen.has(k)) by_hospital.push({ hospcode: k, hospname: list[0].hospname || k, ...hospStats(k, list) });

    // stage: เวลาเฉลี่ยต่อ visit ที่มี stage นั้น
    const stageAcc = {};
    const stageBad = {}; // มีรายการของขั้นตอนนั้นแต่เวลาไม่ครบ (ตัวส่งรายงาน) จึงไม่อยู่ในค่าเฉลี่ย
    for (const v of withDetail) {
      if (v.data_quality && v.data_quality !== '{}') for (const code of Object.keys(JSON.parse(v.data_quality))) stageBad[code] = (stageBad[code] || 0) + 1;
      for (const [code, m] of Object.entries(v.detail.stages || {})) {
        stageAcc[code] = stageAcc[code] || { stage_code: code, stage_name: stageName[code] || code, visits: 0, total: 0 };
        stageAcc[code].visits += 1;
        stageAcc[code].total += m;
      }
    }
    const order = ref.staging.map((s) => s.stage_code);
    const by_stage = Object.values(stageAcc)
      .map((s) => ({ stage_code: s.stage_code, stage_name: s.stage_name, visits: s.visits, incomplete: stageBad[s.stage_code] || 0, avg: r1(s.total / s.visits) }))
      .sort((a, b) => order.indexOf(a.stage_code) - order.indexOf(b.stage_code));
    if (withDetail.length) {
      by_stage.push({ stage_code: 'WAIT', stage_name: 'รอระหว่างขั้นตอน', visits: withDetail.length, avg: overall.avg_wait });
    }

    const doc = doctorLoad(f);
    overall.doctors = doc.total;

    const by_hour = [];
    const hourMap = groupBy(visits, (v) => (v.time_regis ? Number(v.time_regis.slice(11, 13)) : -1));
    for (let h = 0; h < 24; h++) {
      const list = hourMap.get(h) || [];
      const d = doc.byHour[h];
      if (list.length || d.doctors || (h >= 6 && h <= 20)) by_hour.push({ hour: h, ...stats(list, target), ...d });
    }

    const dayMap = groupBy(visits, (v) => v.visit_date);
    const by_day = [];
    for (let t = parseTime(f.date_from); t <= parseTime(f.date_to) && by_day.length < 400; t += 86400000) {
      const d = new Date(t + 7 * 3600000).toISOString().slice(0, 10);
      by_day.push({ date: d, ...stats(dayMap.get(d) || [], target) });
    }

    const mapStats = (m, nameMap) =>
      [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([k, list]) => ({ code: k, name: nameMap[k] || k, ...stats(list, target) }));

    const by_triage = mapStats(groupBy(visits, (v) => v.triage_level), triageName);
    const by_service_type = mapStats(groupBy(visits, (v) => v.service_type), serviceName);
    const by_clinic_type = mapStats(groupBy(visits, (v) => v.clinic_type), clinicTypeName);
    const by_clinic = [...groupBy(visits, (v) => `${v.hospcode}|${v.clinic_code}`).entries()]
      .map(([k, list]) => ({
        hospcode: list[0].hospcode,
        hospname: list[0].hospname,
        clinic_code: list[0].clinic_code,
        clinic_name: list[0].clinic_name || list[0].clinic_code,
        ...stats(list, target),
      }))
      .sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1))
      .slice(0, 30);

    const longest = viewer && visits
      .filter((v) => (!viewer.hospcode || v.hospcode === viewer.hospcode) && v.counted && v.minute_usage !== null)
      .sort((a, b) => b.minute_usage - a.minute_usage)
      .slice(0, 20)
      .map((v) => ({
        visit_id: v.visit_id,
        hospcode: v.hospcode,
        hospname: v.hospname,
        vn: v.vn,
        visit_date: v.visit_date,
        clinic: v.clinic_name || v.clinic_code,
        triage_level: v.triage_level,
        service_type: serviceName[v.service_type] || v.service_type,
        time_regis: v.time_regis,
        time_finished: (v.detail && v.detail.finished) || v.time_finished, // ไม่ใช้เวลาของผล Lab ที่ออกหลังรับยา/ชำระเงิน
        minute_usage: v.minute_usage,
        wait: v.detail ? v.detail.wait : null,
        bottleneck: v.detail ? topStage(v.detail.stages) : null,
      }));

    return {
      filter: { date_from: f.date_from, date_to: f.date_to, hospcode: q.hospcode || null, target, kpi_only: String(q.kpi_only ?? '1') !== '0', complete_only: completeOnly },
      overall,
      by_hospital,
      by_stage,
      by_hour,
      by_day,
      by_triage,
      by_service_type,
      by_clinic_type,
      by_clinic,
      longest,
    };
  }

  /**
   * จำนวนแพทย์ (provider type 01) ที่ตรวจรักษาในแต่ละชั่วโมง
   * นับจาก stage PE ที่ reference_type = 'DR' โดยใช้ reference_code (เลข ว. / รหัสแพทย์) แยกคน
   * แพทย์ 1 คนนับในทุกชั่วโมงที่ช่วงเวลาตรวจ (time_start..time_end) คาบเกี่ยว
   * หลายวัน: doctors = ค่าเฉลี่ยต่อวัน (เฉพาะวันที่มีข้อมูลแพทย์), doctors_max = วันที่มากที่สุด
   */
  function doctorLoad(f) {
    const rows = db
      .prepare(`SELECT v.hospcode, v.visit_date, t.reference_code, t.time_start, t.time_end
        FROM opd_visit_timestamp t JOIN opd_visit v ON v.visit_id = t.visit_id
        WHERE ${f.where} AND t.stage_code = 'PE' AND t.reference_type = 'DR'
          AND t.reference_code IS NOT NULL AND t.reference_code <> ''`)
      .all(...f.args);
    const cells = new Map(); // `${date}|${hour}` -> Set(doctor)
    const peCount = new Array(24).fill(0);
    const days = new Set();
    const all = new Set();
    for (const r of rows) {
      const who = `${r.hospcode}|${r.reference_code}`;
      const date = String(r.time_start).slice(0, 10);
      const h0 = Number(String(r.time_start).slice(11, 13));
      const sameDay = String(r.time_end).slice(0, 10) === date;
      const h1 = sameDay ? Number(String(r.time_end).slice(11, 13)) : 23;
      if (!(h0 >= 0 && h0 < 24)) continue;
      all.add(who);
      days.add(date);
      peCount[h0] += 1;
      for (let h = h0; h <= Math.max(h0, Math.min(h1, 23)); h++) {
        const k = `${date}|${h}`;
        if (!cells.has(k)) cells.set(k, new Set());
        cells.get(k).add(who);
      }
    }
    const nDays = days.size || 1;
    const byHour = [];
    for (let h = 0; h < 24; h++) {
      let sum = 0;
      let max = 0;
      for (const d of days) {
        const n = (cells.get(`${d}|${h}`) || { size: 0 }).size;
        sum += n;
        max = Math.max(max, n);
      }
      const doctors = r1(sum / nDays);
      byHour.push({
        doctors,
        doctors_max: max,
        pe_visits: peCount[h],
        patients_per_doctor: sum ? r1(peCount[h] / sum) : null,
      });
    }
    return { total: all.size, days: days.size, byHour };
  }

  function topStage(stages) {
    let best = null;
    for (const [k, m] of Object.entries(stages || {})) if (!best || m > best.minutes) best = { stage_code: k, stage_name: stageName[k] || k, minutes: m };
    return best;
  }

  function visitDetail(visitId) {
    const v = db.prepare('SELECT v.*, h.hospname FROM opd_visit v LEFT JOIN hospital h ON h.hospcode = v.hospcode WHERE v.visit_id = ?').get(visitId);
    if (!v) return null;
    delete v.data_quality; // ดูได้เฉพาะหน้าคุณภาพข้อมูลซึ่งต้องเข้าสู่ระบบ
    v.minute_usage_detail = v.minute_usage_detail ? JSON.parse(v.minute_usage_detail) : null;
    v.timestamps = db
      .prepare('SELECT stage_code, reference_type, reference_code, clinic_code, clinic_type, time_start, time_end, detail FROM opd_visit_timestamp WHERE visit_id = ? ORDER BY time_start, log_id')
      .all(visitId)
      .map((t) => ({ ...t, stage_name: stageName[t.stage_code] || t.stage_code }));
    for (const t of splitLateLab(v, v.timestamps).late) t.not_counted = true;
    v.diagnosis = db.prepare('SELECT diagtype, diagcode_type, diagcode FROM diagnosis_opd WHERE visit_id = ? ORDER BY diagtype').all(visitId);
    return v;
  }

  function dataStatus() {
    return db
      .prepare(`SELECT h.hospcode, h.hospname, h.district, h.hosp_type, h.isactive, h.sender_version, h.sender_seen_at,
          (SELECT MAX(created_at) FROM submission_log s WHERE s.hospcode = h.hospcode) AS last_submit,
          (SELECT MAX(visit_date) FROM opd_visit v WHERE v.hospcode = h.hospcode) AS last_visit_date,
          (SELECT COUNT(*) FROM opd_visit v WHERE v.hospcode = h.hospcode) AS total_visits,
          (SELECT COUNT(*) FROM lib_opd_clinic c WHERE c.hospcode = h.hospcode) AS clinics
        FROM hospital h ORDER BY h.hospcode`)
      .all();
  }

  return { summary, visitDetail, dataStatus };
}

module.exports = { makeDashboard, quantile };
