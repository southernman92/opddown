'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { makeStore } = require('../src/service');
const { makeDashboard } = require('../src/dashboard');
const { makeDoctors, SLOTS } = require('../src/doctors');
const { makeHolidays } = require('../src/holidays');

const pe = (a, b, code = 'ว1', type = 'DR') => ({ stage_code: 'PE', time_start: a, time_end: b, reference_type: type, reference_code: code });
let n = 0;
const visit = (hospcode, d, stamps, over = {}) => ({ hospcode, vn: `V${++n}`, visit_date: d, clinic_code: '001', time_regis: `${d} 00:00:00`, time_finished: `${d} 23:59:00`, opd_visit_timestamp: stamps, ...over });
const at = (d, t) => `${d} ${t}:00`;
function setup(codes, opts = {}) {
  const db = openDb(':memory:');
  for (const c of codes) db.prepare("INSERT INTO hospital (hospcode, hospname, api_key) VALUES (?, ?, ?)").run(c, `รพ.${c}`, `k${c}`);
  const store = makeStore(db);
  return { db, save: (...v) => { for (const r of store.saveServiceTime(v, v[0].hospcode, null)) if (r.status !== 200 && !opts.reject) assert.fail(r.message); }, doc: makeDoctors(db, { today: () => '2026-12-29', ...opts }) };
}
const slot = (label) => SLOTS.findIndex((s) => s.label === label);

test('ช่วงเวลา: แบ่งครึ่งชั่วโมงที่ 08 และ 16 ในเวลาราชการรวม 8 ชั่วโมง', () => {
  assert.strictEqual(SLOTS.length, 26);
  const office = SLOTS.filter((s) => s.office);
  assert.deepStrictEqual([office[0].label, office.at(-1).label, office.reduce((a, s) => a + s.hours, 0)], ['08:30', '16:00', 8]);
  assert.strictEqual(SLOTS.reduce((a, s) => a + s.hours, 0), 24);
});

test('แยกในเวลา/นอกเวลา วันทำการ เสาร์ และวันหยุดราชการ', () => {
  const { save, doc, db } = setup(['10001']);
  const [mon, sat, hol] = ['2026-12-21', '2026-12-19', '2026-12-16'];
  save(
    visit('10001', mon, [pe(at(mon, '08:10'), at(mon, '08:20'), 'A'), pe(at(mon, '08:40'), at(mon, '10:05'), 'A'), pe(at(mon, '09:00'), at(mon, '09:10'), 'B')]),
    visit('10001', mon, [pe(at(mon, '16:20'), at(mon, '16:40'), 'B'), pe(at(mon, '11:00'), at(mon, '11:10'), 'D', 'DENT')]),
    visit('10001', sat, [pe(at(sat, '09:00'), at(sat, '09:10'), 'A')]),
    visit('10001', hol, [pe(at(hol, '10:00'), at(hol, '10:10'), 'C')]),
    visit('10001', '2026-12-22', []),
    visit('10001', '2026-11-30', [pe('2026-12-01 00:10:00', '2026-12-01 00:20:00', 'N')], { time_finished: '2026-12-01 00:30:00' }),
  );
  const h = doc.report({ month: '2026-12' }).hospitals[0];
  const day = Object.fromEntries(h.days.map((d) => [d.date, d]));
  const m = day[mon];
  assert.deepStrictEqual(['08:00', '08:30', '09:00', '10:00', '11:00', '16:00', '16:30'].map((l) => m.slots[slot(l)]), [1, 1, 2, 1, 0, 1, 1]);
  assert.deepStrictEqual([m.doctors_in, m.doctors_out, m.doctors], [2, 2, 2]);
  assert.deepStrictEqual([day[sat].doctors_in, day[sat].doctors_out], [0, 1]);
  assert.deepStrictEqual([day[hol].doctors_in, day[hol].doctors_out], [0, 1]);
  assert.strictEqual(day['2026-12-01'].slots[0], 1); // เวรดึกของ visit เมื่อวาน
  assert.deepStrictEqual([h.doctors, h.doctors_in, h.doctors_out], [4, 2, 4]);
  assert.deepStrictEqual(h.missing_days, ['2026-12-22']);
  assert.strictEqual(h.remark, null);
  // ตรงกับกราฟรายชั่วโมงบน Dashboard (ชั่วโมงที่ไม่ถูกแบ่ง)
  const dash = makeDashboard(db).summary({ date_from: mon, date_to: mon, kpi_only: '0' });
  for (const b of dash.by_hour) if (![8, 16].includes(b.hour)) assert.strictEqual(m.slots[slot(`${String(b.hour).padStart(2, '0')}:00`)], b.doctors, `ชั่วโมง ${b.hour}`);
});

test('วันนี้ไม่นำมาเฉลี่ย, เดือนอนาคตถูกตัดเป็นเดือนนี้, วันหยุดปรับจาก env ได้', () => {
  const { save, doc } = setup(['10001']);
  for (const d of ['2026-12-28', '2026-12-29']) save(visit('10001', d, [pe(at(d, '08:30'), at(d, '16:29'))]));
  const r = doc.report({ month: '2027-05' });
  assert.strictEqual(r.filter.month, '2026-12');
  assert.deepStrictEqual([r.hospitals[0].workday.days, r.hospitals[0].avg_per_hour_in, r.hospitals[0].long_exams], [1, 1, 2]);
  const h = makeHolidays('2027-05-10, -2026-12-16');
  assert.deepStrictEqual([h.day('2027-05-10').off, h.day('2026-12-16').off, h.day('2026-12-10').off], [true, false, true]);
  assert.ok(!doc.report({ month: '2026-01' }).holidays_known);
});

test('หมายเหตุ: แยกสาเหตุที่ไม่พบแพทย์', () => {
  const codes = ['10001', '10002', '10003', '10004', '10005', '10006', '10007', '10008', '10009'];
  const { db, save, doc } = setup(codes, { reject: true });
  const d = '2026-12-21';
  db.prepare("UPDATE hospital SET api_key = NULL WHERE hospcode = '10001'").run();
  save(visit('10003', '2026-11-20', []));
  save(visit('10004', d, []));
  save(visit('10005', d, [], { data_quality: { PE: 'no_end' } }), visit('10005', d, [], { data_quality: {} }));
  save(visit('10006', d, [pe(at(d, '09:00'), at(d, '09:10'), 'X', 'LIC'), pe(at(d, '09:00'), at(d, '09:10'), null, null)]));
  save(visit('10007', d, [pe(at(d, '09:00'), at(d, '09:10'), null)]));
  save(visit('10008', d, [], { triage_level: 'Z' }));
  save(visit('10009', d, [pe(at(d, '09:00'), at(d, '09:10'))]));
  const get = (scope) => Object.fromEntries(doc.report({ month: '2026-12', scope }).hospitals.map((h) => [h.hospcode, h.remark && h.remark]));
  const r = get('all');
  assert.deepStrictEqual(codes.map((c) => r[c] && r[c].code), ['no_key', 'never_sent', 'no_visits', 'no_pe_unknown', 'no_pe', 'no_type01', 'no_code', 'rejected', null]);
  assert.match(r['10005'].title, /ไม่พบบันทึก 1, ไม่มีเวลาตรวจเสร็จ 1/);
  assert.ok(r['10004'].steps.some((s) => s.cmd === 'node sender/send.js --check-schema --date 2026-12-28'));
  assert.ok(r['10006'].steps.some((s) => /--check-doctors/.test(s.cmd)));
  assert.strictEqual(get('er')['10009'].code, 'scope');
});
