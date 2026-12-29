'use strict';
/** แปลงผลลัพธ์ SQL จาก HIS เป็น payload ตามรูปแบบ save-service-time */
const { normalizeTime, parseTime, formatTime } = require('../src/calc');

/** แยกไฟล์ SQL ด้วยบรรทัด "-- name: xxx" */
function parseSqlFile(text) {
  const out = {};
  let name = null;
  let buf = [];
  const flush = () => {
    if (name) out[name] = buf.join('\n').trim().replace(/;\s*$/, '');
  };
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^--\s*name:\s*(\S+)/);
    if (m) {
      flush();
      name = m[1];
      buf = [];
    } else if (name) buf.push(line);
  }
  flush();
  return out;
}

const s = (v) => (v === null || v === undefined || v === '' ? null : String(v));

function toTime(v) {
  if (v instanceof Date) return formatTime(v.getTime());
  return normalizeTime(v);
}

function toDate(v) {
  if (v instanceof Date) {
    // mysql2 คืน DATE เป็น Date เวลาเที่ยงคืนตาม timezone ของเครื่อง
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return s(v) ? String(v).slice(0, 10) : null;
}

/** เวลาของขั้นตอนใช้ได้หรือไม่: null = ใช้ได้, 'empty' = ว่างทั้งคู่, no_start / no_end / reversed = บันทึกไม่ครบหรือผิดลำดับ */
function stampProblem(start, end) {
  if (!start && !end) return 'empty';
  if (!start) return 'no_start';
  if (!end) return 'no_end';
  return parseTime(end) < parseTime(start) ? 'reversed' : null;
}
const PROBLEMS = ['reversed', 'no_end', 'no_start']; // มีหลายแถว: รายงานเหตุแรกที่พบตามลำดับนี้

/** ขั้นตอนที่มีแถวใน HIS แต่ไม่มีแถวใดใช้ได้เลย -> { SCR: 'no_end', ... } ขั้นตอนที่ไม่มีแถวเลยจะไม่อยู่ในผลลัพธ์ */
function stageProblems(rows) {
  const by = {};
  for (const t of rows) if (t.stage_code) (by[t.stage_code] = by[t.stage_code] || []).push(stampProblem(t.time_start, t.time_end));
  const out = {};
  for (const [code, list] of Object.entries(by)) {
    const p = !list.includes(null) && PROBLEMS.find((x) => list.includes(x));
    if (p) out[code] = p;
  }
  return out;
}

/**
 * @param hospcode รหัสสถานพยาบาล
 * @param visits rows จาก query visits
 * @param stamps rows จาก query stamps
 * @param diags rows จาก query diagnosis
 * @param quality true = แนบ data_quality และส่ง visit ที่ไม่มีเวลาลงทะเบียนให้ระบบจังหวัดบันทึกว่าไม่รับ (ห้ามใช้กับส่วนกลาง)
 */
function buildPayload(hospcode, visits, stamps, diags, dataSource = 'HOSxP XE', quality = false) {
  const byVn = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = String(r.vn);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  const st = byVn(stamps);
  const dx = byVn(diags);
  const out = [];
  for (const v of visits) {
    const vn = String(v.vn);
    const regis = toTime(v.time_regis);
    if (!regis && !quality) continue;
    const all = (st.get(vn) || [])
      .map((t) => ({
        stage_code: s(t.stage_code),
        reference_type: s(t.reference_type),
        reference_code: s(t.reference_code),
        clinic_code: s(t.clinic_code) || s(v.clinic_code),
        clinic_type: s(v.clinic_type) || 'G',
        time_start: toTime(t.time_start),
        time_end: toTime(t.time_end),
      }));
    const ts = all
      .filter((t) => t.stage_code && stampProblem(t.time_start, t.time_end) === null)
      .sort((a, b) => parseTime(a.time_start) - parseTime(b.time_start));
    // time_finished = เวลาสิ้นสุดของขั้นตอนสุดท้าย (ถ้าไม่มี stage ใช้ time_regis)
    let finished = parseTime(regis);
    for (const t of ts) finished = Math.max(finished, parseTime(t.time_end));
    const dxRows = dx.get(vn) || [];
    const typed = dxRows.filter((d) => d.diagtype !== null && d.diagtype !== undefined);
    out.push({
      hospcode,
      vn,
      visit_date: toDate(v.visit_date),
      prescription_no: s(v.prescription_no),
      triage_level: s(v.triage_level) || '5',
      service_type: s(v.service_type) || '1',
      register_type: s(v.register_type) || '1',
      clinic_code: s(v.clinic_code) || 'NA',
      clinic_type: s(v.clinic_type) || 'G',
      time_appointment: toTime(v.time_appointment),
      time_arrival: toTime(v.time_arrival) || (v.clinic_type === 'E' ? toTime(v.er_enter_time) : null), // ER: เวลาเข้าห้องฉุกเฉิน
      time_regis: regis,
      time_finished: formatTime(finished),
      result_code: s(v.result_code),
      data_source: dataSource,
      opd_visit_timestamp: ts,
      diagnosis_opd: typed.map((d) => ({ diagtype: Number(d.diagtype), diagcode_type: s(d.diagcode_type) || 'WHO', diagcode: s(d.diagcode) })),
      ...(quality ? { data_quality: { ...stageProblems(all), ...(dxRows.length && !typed.length ? { DX: 'no_type' } : {}) } } : {}),
    });
  }
  return out;
}

/** แบ่ง array เป็นชุดตามขนาด JSON (ไม่เกิน maxBytes ก่อน gzip) */
function chunkBySize(items, maxBytes = 4 * 1024 * 1024, maxRows = 1000) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const it of items) {
    const n = Buffer.byteLength(JSON.stringify(it));
    if (cur.length && (size + n > maxBytes || cur.length >= maxRows)) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** เพิ่มเวลาจากแหล่งสำรองเฉพาะ vn ที่ขั้นตอนนั้นยังไม่มีเวลาที่ใช้ได้  (added = จำนวนที่เวลาใช้ได้จริง) */
function mergeFallback(stamps, fallback, stage) {
  const usable = (t) => stampProblem(toTime(t.time_start), toTime(t.time_end)) === null;
  const has = new Set(stamps.filter((t) => t.stage_code === stage && usable(t)).map((t) => String(t.vn)));
  const add = fallback.filter((t) => !has.has(String(t.vn)));
  return { stamps: add.length ? stamps.concat(add) : stamps, added: add.filter(usable).length };
}

/** PE สำรองจาก service_time เมื่อไม่มีใน ovst_service_time */
const mergeFallbackPe = (stamps, fallback) => mergeFallback(stamps, fallback, 'PE');

/** แหล่งเวลารับยา: rx_stat (ค่าเริ่มต้น) | service_time ; null = ค่าที่ไม่รู้จัก */
function drugSource(v) {
  const x = String(v || 'rx_stat').trim().toLowerCase();
  return ['rx_stat', 'service_time'].includes(x) ? x : null;
}

/** ใช้เวลารับยาจากแหล่งเดียว ไม่ปนกัน เพราะจุดเริ่มและจุดสิ้นสุดของแต่ละแหล่งต่างกัน */
const replaceStage = (stamps, rows, stage) => stamps.filter((t) => t.stage_code !== stage).concat(rows);

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * รายการวันที่สำหรับส่งย้อนหลัง (ไม่เกินวันนี้)
 *   fy = ปีงบประมาณ พ.ศ. เช่น 2569 -> 2025-10-01 ถึง 2026-09-30   หรือระบุ from / to (YYYY-MM-DD)
 */
function backfillDates({ fy, from, to }, today) {
  if (fy) {
    if (!/^25\d\d$/.test(String(fy))) throw new Error('--fy ต้องเป็นปีงบประมาณ พ.ศ. เช่น 2569');
    from = `${fy - 544}-10-01`;
    to = `${fy - 543}-09-30`;
  }
  const parse = (v, name) => {
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? Date.parse(`${v}T00:00:00Z`) : NaN;
    if (isNaN(ms) || isoDay(ms) !== v || v >= '2400') throw new Error(`${name} ต้องเป็นวันที่ ค.ศ. รูปแบบ YYYY-MM-DD`);
    return ms;
  };
  const a = parse(from, '--from');
  const b = Math.min(parse(to || today, '--to'), parse(today, 'วันนี้'));
  if (a > b) throw new Error('ช่วงวันที่ย้อนหลังไม่ถูกต้อง (วันเริ่มอยู่หลังวันสิ้นสุดหรือหลังวันนี้)');
  const out = [];
  for (let t = a; t <= b; t += 86400000) out.push(isoDay(t));
  return out;
}

module.exports = { backfillDates, parseSqlFile, buildPayload, chunkBySize, mergeFallback, mergeFallbackPe, drugSource, replaceStage, toTime, stampProblem };
