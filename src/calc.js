'use strict';
/**
 * คำนวณระยะเวลารอคอย (Auto Calculate) : minute_usage, minute_usage_detail, consult, investigation
 *
 * หลักการ (ตามหมายเหตุข้อ 2 ของเอกสาร — ใช้ service_type และ opd_clinic_type ร่วมในบางกรณี):
 *  - เวลาเริ่มนับ = time_regis
 *  - กรณีนัด (service_type = 2) และมาก่อนเวลานัด  -> เริ่มนับที่ time_appointment
 *    (ไม่นับเวลาที่ผู้ป่วยมาก่อนนัดเป็นการรอคอยของระบบ)
 *  - เวลาสิ้นสุด = time_finished ยกเว้นเมื่อเป็นเวลาของผล Lab ที่ออกหลังรับยา/ชำระเงินแล้ว เช่น outlab (ดู splitLateLab)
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
 * แยกผล Lab ที่รายงานหลังรับยา/ชำระเงินครั้งสุดท้าย (เช่น outlab) ซึ่งผู้ป่วยไม่ได้รออยู่ จึงไม่นับเป็นเวลา Lab และไม่ยืดเวลารวม
 * visit ที่ไม่มีทั้งเวลารับยาและชำระเงินไม่เปลี่ยน · ขั้นตอนอื่นที่เกิดหลังรับยา/ชำระเงิน (เช่น พบแพทย์ซ้ำ) ยังนับตามปกติ
 * @returns kept = stamps ที่ใช้คำนวณ, late = ใบ Lab ที่ไม่นับ,
 *   finished = เวลาสิ้นสุด (ms): ถ้า time_finished มาจากผล Lab ที่ไม่นับ ใช้ขั้นตอนสุดท้ายที่เหลือแทน ไม่เช่นนั้นคงค่าที่ HIS ส่งมา
 */
function splitLateLab(visit, stamps = []) {
  const finished = parseTime(visit.time_finished);
  const ends = (list) => list
    .map((s) => [parseTime(s.time_start), parseTime(s.time_end)])
    .filter(([a, b]) => a !== null && b !== null && b >= a)
    .map(([, b]) => b);
  const left = Math.max(...ends(stamps.filter((s) => s.stage_code === 'DRUG' || s.stage_code === 'CASH')));
  if (!Number.isFinite(left)) return { kept: stamps, late: [], finished };
  const isLate = (s) => s.stage_code === 'LAB' && parseTime(s.time_end) > left;
  const late = stamps.filter(isLate);
  if (!late.length) return { kept: stamps, late, finished };
  const kept = stamps.filter((s) => !isLate(s));
  const fromLab = late.some((s) => parseTime(s.time_end) === finished);
  return { kept, late, finished: fromLab ? Math.max(parseTime(visit.time_regis), ...ends(kept)) : finished };
}

/** เวลาเริ่มนับ: ผู้ป่วยนัดที่มาก่อนเวลานัดเริ่มที่เวลานัด นอกนั้นเริ่มที่เวลาลงทะเบียน */
function visitStart(visit) {
  const regis = parseTime(visit.time_regis);
  const appt = parseTime(visit.time_appointment);
  const early = String(visit.service_type) === '2' && appt !== null && regis !== null && appt > regis;
  return { start: early ? appt : regis, basis: early ? 'appointment' : 'regis' };
}

/**
 * @param visit opd_visit (ค่าเวลาเป็น string)
 * @param stamps opd_visit_timestamp[]
 */
function computeUsage(visit, stamps = []) {
  const { start, basis } = visitStart(visit);
  const { kept, late, finished } = splitLateLab(visit, stamps);
  const consult = stamps.filter((s) => CONSULT_STAGES.includes(s.stage_code)).length;
  const investigation = stamps.filter((s) => INVESTIGATION_STAGES.includes(s.stage_code)).length;

  if (start === null || finished === null) {
    return { minute_usage: null, minute_usage_detail: null, consult, investigation };
  }
  const total = Math.max(0, (finished - start) / 60000);

  const stages = {};
  const intervals = [];
  const byStage = {};
  for (const s of kept) {
    const a = parseTime(s.time_start);
    const b = parseTime(s.time_end);
    if (a === null || b === null || b < a) continue;
    intervals.push([a, b]);
    (byStage[s.stage_code] = byStage[s.stage_code] || []).push([a, b]);
  }
  // ขั้นตอนเดียวกันที่มีหลายรายการซ้อนกัน (เช่น Lab หลายใบ) นับช่วงที่ซ้อนครั้งเดียว
  for (const [code, list] of Object.entries(byStage)) stages[code] = round1(unionMinutes(list, -Infinity, Infinity));
  const service = Math.min(total, unionMinutes(intervals, start, finished));
  const detail = {
    start_basis: basis,
    total: round1(total),
    service: round1(service),
    wait: round1(Math.max(0, total - service)),
    stages,
    ...(late.length ? { late_lab: late.length, finished: formatTime(finished) } : {}),
  };
  return {
    minute_usage: Math.round(total),
    minute_usage_detail: detail,
    consult,
    investigation,
  };
}

const MAX_STEP_MIN = 24 * 60;

/**
 * แยกเวลาของ visit เป็นขั้นตอน (นาที) สำหรับหน้าภาพรวมปีงบประมาณ — null = ไม่มีข้อมูลพอจะคำนวณ
 *  wait_scr = เวลาเริ่มนับ -> เริ่มคัดกรอง          scr  = ช่วงเวลาคัดกรอง
 *  wait_doc = คัดกรองเสร็จ -> เริ่มพบแพทย์ครั้งแรก    exam = ช่วงเวลาพบแพทย์รวมทุกครั้ง
 *  drug     = ตรวจเสร็จ -> ได้รับยา (รวมรอยา)      lab / xray = ช่วงส่งตรวจ (ซ้อนอยู่ในเวลารอ จึงไม่บวกเพิ่ม)
 * visit ที่ไม่มี stage เลยไม่มีเวลาสิ้นสุดจริง จึงไม่คิด total; ค่าที่เกิน 24 ชม. ถือเป็นผลข้ามวัน/บันทึกผิด ไม่นำมาเฉลี่ย
 */
function computeSteps(visit, stamps = []) {
  const { kept, finished } = splitLateLab(visit, stamps);
  const byStage = {};
  for (const s of kept) {
    const a = parseTime(s.time_start);
    const b = parseTime(s.time_end);
    if (a === null || b === null || b < a) continue;
    (byStage[s.stage_code] = byStage[s.stage_code] || []).push([a, b]);
  }
  const ok = (ms) => (ms === null || ms / 60000 > MAX_STEP_MIN ? null : Math.max(0, ms) / 60000);
  const span = (code) => {
    const mins = byStage[code] ? unionMinutes(byStage[code], -Infinity, Infinity) : null;
    return mins === null || mins > MAX_STEP_MIN ? null : mins;
  };
  const min = (list, i) => Math.min(...list.map((x) => x[i]));
  const { SCR, PE, DRUG } = byStage;
  const { start } = visitStart(visit);
  const total = stamps.length && start !== null && finished !== null ? finished - start : null;
  let drug = null;
  if (PE && DRUG) {
    const got = Math.max(...DRUG.map((x) => x[1]));
    const exams = PE.map((x) => x[1]).filter((t) => t <= got);
    if (exams.length) drug = got - Math.max(...exams);
  }
  return {
    complete: isComplete(visit, byStage, ok(total)),
    total: ok(total),
    wait_scr: ok(SCR && start !== null ? min(SCR, 0) - start : null),
    scr: span('SCR'),
    wait_doc: ok(SCR && PE ? min(PE, 0) - min(SCR, 1) : null),
    exam: span('PE'),
    drug: ok(drug),
    lab: span('LAB'),
    xray: span('XRAY'),
  };
}

/** visit ที่นับในตัวชี้วัด OPD 120 นาที: ไม่รวม ER และ Telemedicine */
function isKpiVisit(v) {
  return v.clinic_type !== 'E' && String(v.service_type) !== '5';
}

/**
 * ข้อมูลครบถ้วน (เชื่อถือได้) ตามแนวทาง 22 ธ.ค. 2569 : ค่าเฉลี่ยและร้อยละ 120 นาที คิดเฉพาะ visit ที่มีเวลาครบ
 * เอกสารไม่ได้ระบุรายชื่อขั้นตอนที่ต้องมี ระบบนี้ใช้ คัดกรอง (SCR) + พบแพทย์ (PE) และเวลารวมไม่เกิน 24 ชม.
 * ไม่บังคับรับยา/Lab/X-ray เพราะผู้ป่วยบางรายไม่ต้องใช้ · ER และ Telemedicine ไม่ใช้เกณฑ์ OPD นี้ ขอเพียงมีเวลาอย่างน้อย 1 ขั้นตอน
 * @param stages object ที่มี key เป็น stage_code ซึ่งมีเวลาเริ่ม-สิ้นสุดถูกต้อง
 * @param total เวลารวม (นาที)
 */
function isComplete(visit, stages, total) {
  if (!stages || total === null || total === undefined || total > MAX_STEP_MIN) return false;
  return isKpiVisit(visit) ? 'SCR' in stages && 'PE' in stages : Object.keys(stages).length > 0;
}

/**
 * เวลาของผู้ป่วย ER (นาที) — null = ไม่มีข้อมูลพอจะคำนวณ หรือเกิน 24 ชม.
 *  door  = เข้าประตู ER -> เริ่มตรวจครั้งแรก     exam = เริ่มตรวจครั้งแรก -> ตรวจเสร็จครั้งสุดท้าย (รวมรอ Lab/X-ray)
 *  leave = ตรวจเสร็จ -> ขั้นตอนสุดท้าย (คิดเมื่อมีขั้นตอนหลังตรวจเสร็จจริง ไม่ใช่ 0 นาที)   total = เข้าประตู ER -> ขั้นตอนสุดท้าย
 * เวลาเข้าประตู = time_arrival ถ้าสมเหตุสมผล (ไม่เกิน 24 ชม. ก่อนลงทะเบียน และไม่หลังเริ่มตรวจ/สิ้นสุด) ไม่เช่นนั้นใช้ time_regis
 */
function computeErSteps(visit, stamps = []) {
  const { kept, finished } = splitLateLab(visit, stamps);
  const by = {};
  for (const s of kept) {
    const a = parseTime(s.time_start);
    const b = parseTime(s.time_end);
    if (a === null || b === null || b < a) continue;
    (by[s.stage_code] = by[s.stage_code] || []).push([a, b]);
  }
  const ok = (ms) => (ms === null || ms < 0 || ms / 60000 > MAX_STEP_MIN ? null : ms / 60000);
  const first = (list) => (list ? Math.min(...list.map((x) => x[0])) : null);
  const last = (list) => (list ? Math.max(...list.map((x) => x[1])) : null);
  const span = (list) => (list ? ok(unionMinutes(list, -Infinity, Infinity) * 60000) : null);
  const regis = parseTime(visit.time_regis);
  const arrival = parseTime(visit.time_arrival);
  const peStart = first(by.PE);
  const peEnd = last(by.PE);
  const useArrival = arrival !== null && regis - arrival <= MAX_STEP_MIN * 60000 && arrival <= (peStart ?? finished);
  const start = useArrival ? arrival : regis;
  const hasStage = Object.keys(by).length > 0;
  const scrEnd = by.SCR ? Math.min(...by.SCR.map((x) => x[1])) : null;
  return {
    start,
    basis: useArrival ? 'arrival' : 'regis',
    door: ok(peStart === null ? null : peStart - start),
    exam: ok(peStart === null ? null : peEnd - peStart),
    leave: ok(peEnd !== null && finished > peEnd ? finished - peEnd : null),
    total: ok(hasStage ? finished - start : null),
    wait_scr: ok(by.SCR ? first(by.SCR) - start : null),
    wait_exam: ok(scrEnd !== null && peStart !== null ? peStart - scrEnd : null),
    lab: span(by.LAB),
    xray: span(by.XRAY),
  };
}

module.exports = { splitLateLab, computeErSteps, isComplete, parseTime, formatTime, normalizeTime, normalizeDate, computeUsage, computeSteps, isKpiVisit, unionMinutes };
