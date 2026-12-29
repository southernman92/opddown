'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTime, normalizeTime, computeUsage, computeSteps, computeErSteps, isKpiVisit } = require('../src/calc');
const { buildPayload, parseSqlFile, chunkBySize, mergeFallbackPe } = require('../sender/build');
const fs = require('fs');
const path = require('path');

test('parseTime รองรับเวลาไทย, ISO+offset และปี พ.ศ.', () => {
  assert.strictEqual(normalizeTime('2026-12-19 08:00'), '2026-12-19 08:00:00');
  assert.strictEqual(normalizeTime('2026-12-19T01:00:00Z'), '2026-12-19 08:00:00');
  assert.strictEqual(normalizeTime('2569-12-19 08:00:00'), '2026-12-19 08:00:00');
  assert.strictEqual(parseTime('bad'), null);
});

test('computeUsage ไม่มี timestamp', () => {
  const u = computeUsage({ time_regis: '2026-12-19 08:00:00', time_finished: '2026-12-19 08:45:00', service_type: '1' }, []);
  assert.strictEqual(u.minute_usage, 45);
  assert.strictEqual(u.minute_usage_detail.wait, 45);
});

test('isKpiVisit ไม่รวม ER และ Telemedicine', () => {
  assert.strictEqual(isKpiVisit({ clinic_type: 'G', service_type: '1' }), true);
  assert.strictEqual(isKpiVisit({ clinic_type: 'E', service_type: '1' }), false);
  assert.strictEqual(isKpiVisit({ clinic_type: 'G', service_type: '5' }), false);
});

test('ไฟล์ SQL HOSxP แยก query ได้ครบ', () => {
  const q = parseSqlFile(fs.readFileSync(path.join(__dirname, '..', 'sender', 'hosxp-xe4.sql'), 'utf8'));
  assert.deepStrictEqual(Object.keys(q).sort(), ['check_doctors', 'check_doctors_service_time', 'check_schema', 'clinics', 'diagnosis', 'hospcode', 'stamps', 'stamps_drug_service_time', 'stamps_incomplete', 'stamps_pe_service_time', 'visits']);
  assert.match(q.stamps, /UNION ALL/);
});

test('buildPayload ประกอบ visit + stamps + diagnosis และหา time_finished', () => {
  const data = buildPayload(
    '10736',
    [{ vn: 'V1', visit_date: '2026-12-19', time_regis: '2026-12-19 08:00:00', clinic_code: '001', clinic_type: 'G', service_type: '1', triage_level: '5' }],
    [
      { vn: 'V1', stage_code: 'DRUG', time_start: '2026-12-19 09:30:00', time_end: '2026-12-19 09:50:00' },
      { vn: 'V1', stage_code: 'PE', time_start: '2026-12-19 09:00:00', time_end: '2026-12-19 09:10:00' },
      { vn: 'V1', stage_code: 'LAB', time_start: '2026-12-19 09:00:00', time_end: null },
    ],
    [{ vn: 'V1', diagtype: 1, diagcode: 'I10' }],
  );
  assert.strictEqual(data.length, 1);
  assert.strictEqual(data[0].time_finished, '2026-12-19 09:50:00');
  assert.deepStrictEqual(data[0].opd_visit_timestamp.map((t) => t.stage_code), ['PE', 'DRUG']);
  assert.strictEqual(data[0].diagnosis_opd[0].diagcode_type, 'WHO');
});

test('ER ส่งเวลาเข้าห้องฉุกเฉินเป็น time_arrival และไม่ส่งค่าที่อ่านไม่ได้', () => {
  const v = (vn, clinic_type, er_enter_time) => ({ vn, visit_date: '2026-12-19', time_regis: '2026-12-19 08:00:00', clinic_code: '010', clinic_type, er_enter_time });
  const data = buildPayload('10736', [v('1', 'E', '2026-12-19 07:50:00'), v('2', 'G', '2026-12-19 07:50:00'), v('3', 'E', '0000-00-00 00:00:00'), v('4', 'E', null)], [], []);
  assert.deepStrictEqual(data.map((d) => d.time_arrival), ['2026-12-19 07:50:00', null, null, null]);
});

test('chunkBySize แบ่งชุดตามจำนวนแถว', () => {
  const chunks = chunkBySize(Array.from({ length: 25 }, (_, i) => ({ i })), 1e9, 10);
  assert.deepStrictEqual(chunks.map((c) => c.length), [10, 10, 5]);
});

test('mergeFallbackPe เติม PE จาก service_time เฉพาะ vn ที่ยังไม่มี PE', () => {
  const t = { time_start: '2026-12-19 09:00:00', time_end: '2026-12-19 09:10:00' };
  const stamps = [
    { ...t, vn: 'V1', stage_code: 'PE', reference_type: 'DR', reference_code: 'ว.1' },
    { vn: 'V2', stage_code: 'LAB' },
  ];
  const fb = [
    { ...t, vn: 'V1', stage_code: 'PE', reference_type: 'DR', reference_code: 'ว.9' },
    { ...t, vn: 'V2', stage_code: 'PE', reference_type: 'DR', reference_code: 'ว.2' },
    { ...t, vn: 3, stage_code: 'PE', reference_type: null, reference_code: null },
  ];
  const m = mergeFallbackPe(stamps, fb);
  assert.strictEqual(m.added, 2);
  assert.deepStrictEqual(m.stamps.filter((t) => t.stage_code === 'PE').map((t) => t.reference_code), ['ว.1', 'ว.2', null]);
});

const T = (stage_code, a, b) => ({ stage_code, time_start: a.length > 5 ? a : `2026-12-21 ${a}:00`, time_end: b.length > 5 ? b : `2026-12-21 ${b}:00` });
const V = (finished, over = {}) => ({ time_regis: '2026-12-21 08:30:00', time_finished: finished.length > 5 ? finished : `2026-12-21 ${finished}:00`, service_type: '1', clinic_type: 'G', ...over });
const CARE = [T('SCR', '08:40', '08:45'), T('PE', '08:50', '09:00'), T('LAB', '09:00', '10:00'), T('PE', '10:30', '10:40'), T('CASH', '11:00', '11:05'), T('DRUG', '11:10', '11:30')];

test('outlab ที่ออกผลหลังรับยาไม่ยืดเวลารวมและไม่นับเวลา Lab ทั้งวันเดียวกันและข้ามวัน', () => {
  for (const end of ['2026-12-21 15:00:00', '2026-12-24 09:00:00']) {
    const stamps = [...CARE, T('LAB', '09:00', end)];
    const u = computeUsage(V(end), stamps);
    assert.strictEqual(u.minute_usage, 180);
    assert.strictEqual(u.minute_usage_detail.stages.LAB, 60);
    assert.strictEqual(u.minute_usage_detail.finished, '2026-12-21 11:30:00');
    assert.strictEqual(u.minute_usage_detail.late_lab, 1);
    assert.strictEqual(u.investigation, 2);
    const s = computeSteps(V(end), stamps);
    assert.deepStrictEqual([s.complete, s.total, s.lab], [true, 180, 60]);
    const er = computeErSteps(V(end, { clinic_type: 'E' }), stamps);
    assert.deepStrictEqual([er.total, er.leave, er.lab], [180, 50, 60]);
  }
});

test('ไม่มีรับยา/ชำระเงิน: คิดแบบเดิม · มีอย่างใดอย่างหนึ่งก็ใช้เกณฑ์ใหม่', () => {
  const lab = T('LAB', '09:00', '15:00');
  const only = (...codes) => computeUsage(V('15:00'), [...CARE.filter((s) => codes.includes(s.stage_code)), lab]);
  const none = only('SCR', 'PE');
  assert.strictEqual(none.minute_usage, 390);
  assert.strictEqual(none.minute_usage_detail.stages.LAB, 360);
  assert.ok(!('late_lab' in none.minute_usage_detail));
  assert.strictEqual(only('SCR', 'PE', 'CASH').minute_usage, 155);
  assert.strictEqual(only('SCR', 'PE', 'DRUG').minute_usage, 180);
});

test('ขั้นตอนอื่นหลังรับยายังนับ, ผล Lab พร้อมเวลารับยายังนับ และคงเวลาสิ้นสุดที่ HIS ส่งมาเอง', () => {
  const lab = T('LAB', '09:00', '15:00');
  assert.strictEqual(computeUsage(V('15:00'), [...CARE, lab, T('PE', '13:00', '13:30')]).minute_usage, 300);
  assert.strictEqual(computeUsage(V('11:30'), [...CARE, T('LAB', '09:00', '11:30')]).minute_usage_detail.stages.LAB, 150);
  assert.strictEqual(computeUsage(V('11:45'), [...CARE, lab]).minute_usage, 195);
});

test('ขั้นตอนเดียวกันที่ซ้อนกันนับครั้งเดียว ที่ไม่ซ้อนบวกกัน และต่างขั้นตอนไม่หักกัน', () => {
  const stages = (list) => computeUsage(V('12:00'), list).minute_usage_detail.stages;
  assert.strictEqual(stages([T('LAB', '09:00', '10:00'), T('LAB', '09:30', '10:30'), T('LAB', '11:00', '11:10')]).LAB, 100);
  for (const code of ['XRAY', 'CONS', 'PE']) assert.strictEqual(stages([T(code, '09:00', '10:00'), T(code, '09:30', '10:30'), T(code, '11:00', '11:10')])[code], 100);
  assert.deepStrictEqual(stages([T('LAB', '09:00', '10:00'), T('XRAY', '09:30', '10:30')]), { LAB: 60, XRAY: 60 });
  // ผลออกหลังรับยา: ไม่นับเฉพาะ Lab
  assert.strictEqual(computeUsage(V('15:00'), [...CARE, T('XRAY', '09:00', '15:00')]).minute_usage, 390);
});
