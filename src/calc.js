'use strict';
/**
 * คำนวณระยะเวลารอคอย (Auto Calculate) : minute_usage, minute_usage_detail, consult, investigation
 *
 * หลักการ (ตามหมายเหตุข้อ 2 ของเอกสาร — ใช้ service_type และ opd_clinic_type ร่วมในบางกรณี):
 *  - เวลาเริ่มนับ = time_regis
 *  - กรณีนัด (service_type = 2) และมาก่อนเวลานัด  -> เริ่มนับที่ time_appointment
 *    (ไม่นับเวลาที่ผู้ป่วยมาก่อนนัดเป็นการรอคอยของระบบ)
 *  - เวลาสิ้นสุด = time_finished
 *  - Telemedicine (service_type = 5) และ ER (clinic_type = E) คำนวณเก็บไว้
 *    แต่ไม่นับรวมในตัวชี้วัด OPD 120 นาที (ดู isKpiVisit)
 */
const { INVESTIGATION_STAGES, CONSULT_STAGES } = require('./reference');

const TZ_OFFSET_MIN = 7 * 60; // Asia/Bangkok

/** แปลงค่า datetime เป็น epoch ms (ค่าที่ไม่มี timezone ถือเป็นเวลาไทย) */
function parseTime(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : v.getTime();
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00', se = '00', tz] = m;
  let yr = Number(y);
  if (yr > 2400) yr -= 543; // รองรับปี พ.ศ.
  let ms = Date.UTC(yr, Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se));
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
  if (!tz) ms -= TZ_OFFSET_MIN * 60000;
  else if (tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const t = tz.slice(1).replace(':', '');
    ms -= sign * (Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4))) * 60000;
  }
  return ms;
}

/** epoch ms -> 'YYYY-MM-DD HH:mm:ss' เวลาไทย */
function formatTime(ms) {
  if (ms === null || ms === undefined) return null;
  const d = new Date(ms + TZ_OFFSET_MIN * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function normalizeTime(v) {
  const ms = parseTime(v);
  return ms === null ? null : formatTime(ms);
}

function normalizeDate(v) {
  const t = normalizeTime(v);
  return t ? t.slice(0, 10) : null;
}

/** รวมช่วงเวลาที่ซ้อนกัน แล้วคืนผลรวมนาที (ตัดให้อยู่ในช่วง [lo, hi]) */
function unionMinutes(intervals, lo, hi) {
  const arr = intervals
    .map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur = null;
  for (const iv of arr) {
    if (!cur || iv[0] > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [...iv];
    } else cur[1] = Math.max(cur[1], iv[1]);
  }
  if (cur) total += cur[1] - cur[0];
  return total / 60000;
}

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * @param visit opd_visit (ค่าเวลาเป็น string)
 * @param stamps opd_visit_timestamp[]
 */
function computeUsage(visit, stamps = []) {
  const regis = parseTime(visit.time_regis);
  const finished = parseTime(visit.time_finished);
  const appt = parseTime(visit.time_appointment);
  let start = regis;
  let basis = 'regis';
  if (String(visit.service_type) === '2' && appt !== null && regis !== null && appt > regis) {
    start = appt;
    basis = 'appointment';
  }
  const consult = stamps.filter((s) => CONSULT_STAGES.includes(s.stage_code)).length;
  const investigation = stamps.filter((s) => INVESTIGATION_STAGES.includes(s.stage_code)).length;

  if (start === null || finished === null) {
    return { minute_usage: null, minute_usage_detail: null, consult, investigation };
  }
  const total = Math.max(0, (finished - start) / 60000);

  const stages = {};
  const intervals = [];
  for (const s of stamps) {
    const a = parseTime(s.time_start);
    const b = parseTime(s.time_end);
    if (a === null || b === null || b < a) continue;
    const mins = (b - a) / 60000;
    stages[s.stage_code] = round1((stages[s.stage_code] || 0) + mins);
    intervals.push([a, b]);
  }
  const service = Math.min(total, unionMinutes(intervals, start, finished));
  const detail = {
    start_basis: basis,
    total: round1(total),
    service: round1(service),
    wait: round1(Math.max(0, total - service)),
    stages,
  };
  return {
    minute_usage: Math.round(total),
    minute_usage_detail: detail,
    consult,
    investigation,
  };
}

/** visit ที่นับในตัวชี้วัด OPD 120 นาที: ไม่รวม ER และ Telemedicine */
function isKpiVisit(v) {
  return v.clinic_type !== 'E' && String(v.service_type) !== '5';
}

module.exports = { parseTime, formatTime, normalizeTime, normalizeDate, computeUsage, isKpiVisit, unionMinutes };
