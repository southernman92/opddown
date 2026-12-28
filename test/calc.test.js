'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTime, normalizeTime, computeUsage, isKpiVisit } = require('../src/calc');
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
  assert.deepStrictEqual(Object.keys(q).sort(), ['check_doctors', 'check_doctors_service_time', 'check_schema', 'clinics', 'diagnosis', 'hospcode', 'stamps', 'stamps_incomplete', 'stamps_pe_service_time', 'visits']);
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
