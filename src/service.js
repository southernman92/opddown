'use strict';
const ref = require('./reference');
const { normalizeTime, normalizeDate, parseTime, computeUsage } = require('./calc');

const codes = {
  service_type: new Set(ref.service_type.map((r) => r.service_code)),
  register_type: new Set(ref.register_type.map((r) => r.type_code)),
  clinic_type: new Set(ref.opd_clinic_type.map((r) => r.type_code)),
  triage: new Set(ref.triage.map((r) => r.triage_code)),
  stage: new Set(ref.staging.map((r) => r.stage_code)),
  reference_type: new Set(ref.reference_type.map((r) => r.type_code)),
  result: new Set(ref.lib_result.map((r) => r.result_code)),
};

const str = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s === '') return null;
  return max ? s.slice(0, max) : s;
};

const QUALITY_PROBLEMS = new Set(['no_start', 'no_end', 'reversed', 'no_type']);

/** ผลตรวจจากตัวส่ง: เก็บเฉพาะค่าที่รู้จัก  null = ตัวส่งไม่ได้รายงาน */
function normalizeQuality(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  return JSON.stringify(Object.fromEntries(Object.entries(q).filter(([k, p]) => (k === 'DX' || codes.stage.has(k)) && QUALITY_PROBLEMS.has(p))));
}

class RowError extends Error {}

function need(cond, msg) {
  if (!cond) throw new RowError(msg);
}

/** ตรวจสอบและแปลงข้อมูล 1 visit ตามตาราง opd_visit / opd_visit_timestamp / diagnosis_opd */
function normalizeVisit(raw, hospcode) {
  need(raw && typeof raw === 'object' && !Array.isArray(raw), 'รูปแบบข้อมูลไม่ถูกต้อง');
  const h = str(raw.hospcode, 9);
  need(h, 'ไม่ระบุ hospcode');
  need(h === hospcode, `hospcode ${h} ไม่ตรงกับ token (${hospcode})`);
  const vn = str(raw.vn, 16);
  need(vn, 'ไม่ระบุ vn');
  const v = {
    visit_id: `${h}-${vn}`.slice(0, 32),
    hospcode: h,
    vn,
    visit_date: normalizeDate(raw.visit_date),
    prescription_no: str(raw.prescription_no, 20),
    triage_level: str(raw.triage_level, 1) || '5',
    service_type: str(raw.service_type, 2) || '1',
    register_type: str(raw.register_type, 2) || '1',
    clinic_code: str(raw.clinic_code, 10),
    clinic_type: str(raw.clinic_type, 1) || 'G',
    time_appointment: normalizeTime(raw.time_appointment),
    time_arrival: normalizeTime(raw.time_arrival),
    time_regis: normalizeTime(raw.time_regis),
    time_finished: normalizeTime(raw.time_finished),
    result_code: str(raw.result_code, 2),
    detail: str(raw.detail),
    data_source: str(raw.data_source, 50),
    data_quality: normalizeQuality(raw.data_quality),
  };
  need(v.visit_date, 'visit_date ไม่ถูกต้อง (YYYY-MM-DD)');
  need(codes.triage.has(v.triage_level), `triage_level ${v.triage_level} ไม่อยู่ในตาราง triage`);
  need(codes.service_type.has(v.service_type), `service_type ${v.service_type} ไม่อยู่ในตาราง service_type`);
  need(codes.register_type.has(v.register_type), `register_type ${v.register_type} ไม่อยู่ในตาราง register_type`);
  need(v.clinic_code, 'ไม่ระบุ clinic_code');
  need(codes.clinic_type.has(v.clinic_type), `clinic_type ${v.clinic_type} ไม่อยู่ในตาราง opd_clinic_type`);
  need(v.time_regis, 'time_regis ไม่ถูกต้อง');
  need(v.time_finished, 'time_finished ไม่ถูกต้อง');
  need(parseTime(v.time_finished) >= parseTime(v.time_regis), 'time_finished ต้องไม่น้อยกว่า time_regis');
  need(!v.result_code || codes.result.has(v.result_code), `result_code ${v.result_code} ไม่อยู่ในตาราง lib_result`);
  if (raw.time_appointment && !v.time_appointment) throw new RowError('time_appointment ไม่ถูกต้อง');
  if (raw.time_arrival && !v.time_arrival) throw new RowError('time_arrival ไม่ถูกต้อง');

  const ts = raw.opd_visit_timestamp || [];
  need(Array.isArray(ts), 'opd_visit_timestamp ต้องเป็น array');
  const stamps = ts.map((t, i) => {
    const n = i + 1;
    const s = {
      vn: str(t.vn, 16),
      stage_code: str(t.stage_code, 5),
      reference_type: str(t.reference_type, 10),
      reference_code: str(t.reference_code, 20),
      clinic_code: str(t.clinic_code, 10) || v.clinic_code,
      clinic_type: str(t.clinic_type, 1) || v.clinic_type,
      time_start: normalizeTime(t.time_start),
      time_end: normalizeTime(t.time_end),
      detail: str(t.detail),
    };
    s.stage_code = s.stage_code && s.stage_code.toUpperCase();
    need(codes.stage.has(s.stage_code), `timestamp #${n}: stage_code ${s.stage_code} ไม่อยู่ในตาราง staging`);
    need(!s.reference_type || codes.reference_type.has(s.reference_type), `timestamp #${n}: reference_type ${s.reference_type} ไม่ถูกต้อง`);
    need(codes.clinic_type.has(s.clinic_type), `timestamp #${n}: clinic_type ไม่ถูกต้อง`);
    need(s.time_start, `timestamp #${n}: time_start ไม่ถูกต้อง`);
    need(s.time_end, `timestamp #${n}: time_end ไม่ถูกต้อง`);
    need(parseTime(s.time_end) >= parseTime(s.time_start), `timestamp #${n}: time_end ต้องไม่น้อยกว่า time_start`);
    return s;
  });

  const dx = raw.diagnosis_opd || [];
  need(Array.isArray(dx), 'diagnosis_opd ต้องเป็น array');
  const diags = dx.map((d, i) => {
    const o = {
      diagtype: Number(d.diagtype),
      diagcode_type: str(d.diagcode_type, 5) || 'WHO',
      diagcode: str(d.diagcode, 10),
    };
    need(Number.isInteger(o.diagtype) && o.diagtype >= 1 && o.diagtype <= 7, `diagnosis #${i + 1}: diagtype ไม่ถูกต้อง (1-7 ตาม HDC)`);
    return o;
  });
  return { visit: v, stamps, diags };
}

function makeStore(db, { onDayChanged } = {}) {
  const getVisitDate = db.prepare('SELECT visit_date FROM opd_visit WHERE visit_id = ?');
  const upsertVisit = db.prepare(`
    INSERT INTO opd_visit (visit_id, hospcode, vn, visit_date, prescription_no, triage_level, service_type, register_type,
      clinic_code, clinic_type, time_appointment, time_arrival, time_regis, time_finished, result_code, detail, data_source,
      consult, investigation, minute_usage, minute_usage_detail, data_quality, client_ip, lastupdate)
    VALUES (@visit_id, @hospcode, @vn, @visit_date, @prescription_no, @triage_level, @service_type, @register_type,
      @clinic_code, @clinic_type, @time_appointment, @time_arrival, @time_regis, @time_finished, @result_code, @detail, @data_source,
      @consult, @investigation, @minute_usage, @minute_usage_detail, @data_quality, @client_ip, CURRENT_TIMESTAMP)
    ON CONFLICT(visit_id) DO UPDATE SET
      visit_date=excluded.visit_date, prescription_no=excluded.prescription_no, triage_level=excluded.triage_level,
      service_type=excluded.service_type, register_type=excluded.register_type, clinic_code=excluded.clinic_code,
      clinic_type=excluded.clinic_type, time_appointment=excluded.time_appointment, time_arrival=excluded.time_arrival,
      time_regis=excluded.time_regis, time_finished=excluded.time_finished, result_code=excluded.result_code,
      detail=excluded.detail, data_source=excluded.data_source, consult=excluded.consult,
      investigation=excluded.investigation, minute_usage=excluded.minute_usage,
      minute_usage_detail=excluded.minute_usage_detail, data_quality=excluded.data_quality, client_ip=excluded.client_ip, lastupdate=CURRENT_TIMESTAMP`);
  const delStamps = db.prepare('DELETE FROM opd_visit_timestamp WHERE visit_id = ?');
  const insStamp = db.prepare(`INSERT INTO opd_visit_timestamp (visit_id, vn, stage_code, reference_type, reference_code,
      clinic_code, clinic_type, time_start, time_end, detail) VALUES (@visit_id, @vn, @stage_code, @reference_type,
      @reference_code, @clinic_code, @clinic_type, @time_start, @time_end, @detail)`);
  const delDiag = db.prepare('DELETE FROM diagnosis_opd WHERE visit_id = ?');
  const insDiag = db.prepare(`INSERT INTO diagnosis_opd (hospcode, visit_id, diagtype, diagcode_type, diagcode)
      VALUES (@hospcode, @visit_id, @diagtype, @diagcode_type, @diagcode)`);
  const delReject = db.prepare('DELETE FROM visit_reject WHERE hospcode = ? AND vn = ?');
  const insReject = db.prepare('INSERT OR REPLACE INTO visit_reject (hospcode, vn, visit_date, message) VALUES (?,?,?,?)');
  const logSubmit = db.prepare('INSERT INTO submission_log (hospcode, rows_total, rows_ok, rows_error, client_ip) VALUES (?,?,?,?,?)');

  const saveOne = db.transaction(({ visit, stamps, diags }, clientIp) => {
    const u = computeUsage(visit, stamps);
    upsertVisit.run({
      ...visit,
      consult: u.consult,
      investigation: u.investigation,
      minute_usage: u.minute_usage,
      minute_usage_detail: u.minute_usage_detail ? JSON.stringify(u.minute_usage_detail) : null,
      client_ip: clientIp ? String(clientIp).slice(0, 32) : null,
    });
    delStamps.run(visit.visit_id);
    for (const s of stamps) insStamp.run({ ...s, visit_id: visit.visit_id });
    delDiag.run(visit.visit_id);
    for (const d of diags) insDiag.run({ ...d, hospcode: visit.hospcode, visit_id: visit.visit_id });
    return u;
  });

  /** POST /service-time/save-service-time */
  function saveServiceTime(data, hospcode, clientIp) {
    const rows = [];
    const days = new Set();
    data.forEach((raw, i) => {
      const rowno = i + 1;
      const vn = raw && raw.vn !== undefined ? String(raw.vn) : null;
      try {
        const n = normalizeVisit(raw, hospcode);
        const old = getVisitDate.get(n.visit.visit_id);
        const u = saveOne(n, clientIp);
        delReject.run(hospcode, n.visit.vn);
        days.add(n.visit.visit_date);
        if (old) days.add(old.visit_date);
        rows.push({ status: 200, message: 'success', rowno, vn, visit_id: n.visit.visit_id, minute_usage: u.minute_usage });
      } catch (e) {
        if (!(e instanceof RowError)) throw e;
        rows.push({ status: 400, message: e.message, rowno, vn, visit_id: null });
        const key = raw && str(raw.vn, 16);
        const date = raw && normalizeDate(raw.visit_date);
        if (key && date && str(raw.hospcode, 9) === hospcode) insReject.run(hospcode, key, date, e.message.slice(0, 200));
      }
    });
    if (onDayChanged) for (const d of days) onDayChanged(hospcode, d);
    const ok = rows.filter((r) => r.status === 200).length;
    logSubmit.run(hospcode, rows.length, ok, rows.length - ok, clientIp ? String(clientIp).slice(0, 32) : null);
    return rows;
  }

  /** ร้องขอข้อมูล Service time ที่เคยบันทึกไว้ที่ส่วนกลาง */
  function getServiceTime(hospcode, { date_start, date_end, vn, limit = 1000, offset = 0 }) {
    const where = ['hospcode = ?'];
    const args = [hospcode];
    if (vn) {
      where.push('vn = ?');
      args.push(String(vn));
    }
    const ds = normalizeDate(date_start);
    const de = normalizeDate(date_end || date_start);
    if (ds) {
      where.push('visit_date >= ?');
      args.push(ds);
    }
    if (de) {
      where.push('visit_date <= ?');
      args.push(de);
    }
    const lim = Math.min(Math.max(Number(limit) || 1000, 1), 5000);
    const off = Math.max(Number(offset) || 0, 0);
    const visits = db.prepare(`SELECT * FROM opd_visit WHERE ${where.join(' AND ')} ORDER BY visit_date, vn LIMIT ${lim} OFFSET ${off}`).all(...args);
    const getTs = db.prepare('SELECT * FROM opd_visit_timestamp WHERE visit_id = ? ORDER BY time_start, log_id');
    const getDx = db.prepare('SELECT diagtype, diagcode_type, diagcode FROM diagnosis_opd WHERE visit_id = ? ORDER BY diagtype, id');
    return visits.map((v) => ({
      ...v,
      minute_usage_detail: v.minute_usage_detail ? JSON.parse(v.minute_usage_detail) : null,
      data_quality: v.data_quality ? JSON.parse(v.data_quality) : null,
      opd_visit_timestamp: getTs.all(v.visit_id),
      diagnosis_opd: getDx.all(v.visit_id),
    }));
  }

  /** บันทึกข้อมูลทะเบียนห้องตรวจผู้ป่วยนอก (lib_opd_clinic) */
  function saveClinics(data, hospcode) {
    const up = db.prepare(`INSERT INTO lib_opd_clinic (hospcode, clinic_code, clinic_name, standard_code, detail, isactive, lastupdate)
      VALUES (@hospcode, @clinic_code, @clinic_name, @standard_code, @detail, @isactive, CURRENT_TIMESTAMP)
      ON CONFLICT(hospcode, clinic_code) DO UPDATE SET clinic_name=excluded.clinic_name, standard_code=excluded.standard_code,
      detail=excluded.detail, isactive=excluded.isactive, lastupdate=CURRENT_TIMESTAMP`);
    const rows = [];
    db.transaction(() => {
      data.forEach((raw, i) => {
        const rowno = i + 1;
        const c = {
          hospcode,
          clinic_code: str(raw && raw.clinic_code, 10),
          clinic_name: str(raw && raw.clinic_name, 50),
          standard_code: str(raw && raw.standard_code, 6),
          detail: str(raw && raw.detail),
          isactive: raw && raw.isactive !== undefined && String(raw.isactive) === '0' ? 0 : 1,
        };
        const h = str(raw && raw.hospcode, 9);
        let msg = null;
        if (h && h !== hospcode) msg = `hospcode ${h} ไม่ตรงกับ token`;
        else if (!c.clinic_code) msg = 'ไม่ระบุ clinic_code';
        else if (!c.clinic_name) msg = 'ไม่ระบุ clinic_name';
        else if (!c.standard_code) msg = 'ไม่ระบุ standard_code';
        if (msg) rows.push({ status: 400, message: msg, rowno, clinic_code: c.clinic_code });
        else {
          up.run(c);
          rows.push({ status: 200, message: 'success', rowno, clinic_code: c.clinic_code });
        }
      });
    })();
    return rows;
  }

  return { saveServiceTime, getServiceTime, saveClinics };
}

module.exports = { makeStore, normalizeVisit, RowError };
