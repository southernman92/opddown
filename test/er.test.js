'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { makeStore } = require('../src/service');
const { makeEr } = require('../src/er');
const { computeErSteps } = require('../src/calc');

const D = '2026-12-21';
const at = (t) => `${D} ${t}:00`;
const st = (stage_code, a, b) => ({ stage_code, time_start: at(a), time_end: at(b) });
const visit = (vn, over = {}) => ({
  hospcode: '10001', vn, visit_date: D, clinic_code: '010', clinic_type: 'E', service_type: '1', triage_level: '3',
  time_arrival: at('08:00'), time_regis: at('08:05'), time_finished: at('09:40'),
  opd_visit_timestamp: [st('SCR', '08:06', '08:10'), st('PE', '08:18', '08:25'), st('LAB', '08:25', '08:55'), st('PE', '09:00', '09:10'), st('DRUG', '09:20', '09:40')],
  ...over,
});

test('computeErSteps: 3 ช่วงรวมกันเท่าเวลาทั้งหมด', () => {
  const v = visit('1');
  const { start, ...s } = computeErSteps(v, v.opd_visit_timestamp);
  assert.ok(start);
  assert.deepStrictEqual(s, { basis: 'arrival', door: 18, exam: 52, leave: 30, total: 100, wait_scr: 6, wait_exam: 8, lab: 30, xray: null });
});

test('computeErSteps: เวลาเข้าประตูผิดปกติใช้เวลาลงทะเบียน และไม่สร้าง 0 นาทีจากข้อมูลที่ขาด', () => {
  const pe = [st('PE', '08:20', '08:30')];
  for (const time_arrival of [null, at('08:25'), '2026-12-19 08:00:00']) {
    const s = computeErSteps(visit('1', { time_arrival, time_finished: at('08:30') }), pe);
    assert.deepStrictEqual([s.basis, s.door, s.leave, s.total], ['regis', 15, null, 25]);
  }
  const none = computeErSteps(visit('1', { time_finished: at('08:05') }), []);
  assert.deepStrictEqual([none.door, none.exam, none.leave, none.total], [null, null, null, null]);
});

test('ภาพรวม ER: เป้า 20+70+30, Triage, ชั่วโมง, Admit, ตัวกรอง และไม่รวม OPD', async () => {
  const db = openDb(':memory:');
  for (const h of ['10001', '10002']) db.prepare('INSERT INTO hospital (hospcode, hospname) VALUES (?, ?)').run(h, `รพ.${h}`);
  const app = createApp({ db, jwtSecret: 's', adminPassword: 'pw', version: 't', today: () => '2026-12-23' });
  const rows = makeStore(db).saveServiceTime([
    visit('1'),
    visit('2', { triage_level: 'N', result_code: '2', time_arrival: at('23:00'), time_regis: at('23:00'), time_finished: '2026-12-22 02:00:00', opd_visit_timestamp: [{ stage_code: 'PE', time_start: at('23:40'), time_end: '2026-12-22 02:00:00' }] }),
    visit('3', { time_finished: at('08:05'), opd_visit_timestamp: [] }),
    visit('opd', { clinic_type: 'G' }),
  ], '10001', null);
  assert.ok(rows.every((r) => r.status === 200), JSON.stringify(rows));
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  try {
    const get = async (q = '') => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard/er?${q}`)).json()).result;
    const r = await get();
    const o = r.overall;
    assert.deepStrictEqual([r.filter.date_from, r.filter.date_to], ['2026-11-24', '2026-12-23']);
    assert.deepStrictEqual([o.visits, o.hospitals], [3, 1]);
    assert.deepStrictEqual(o.door, { avg: 29, n: 2, target: 20, within: 1, pct_within: 50 });
    assert.deepStrictEqual(o.total, { avg: 140, n: 2, target: 120, within: 1, pct_within: 50 });
    assert.strictEqual(o.leave.n, 1);
    assert.deepStrictEqual(o.admit, { visits: 1, pct: 33.3, avg: 180, n: 1, within: 0, pct_within: 0 });
    assert.deepStrictEqual(o.peak_hour, { hour: 8, visits: 2 });
    assert.strictEqual(r.by_hour[23].visits, 1);
    assert.deepStrictEqual(r.by_triage.map((t) => t.visits), [0, 0, 2, 0, 0, 1]);
    assert.deepStrictEqual(r.by_hospital.map((h) => [h.hospcode, h.visits, h.total.avg]), [['10001', 3, 140], ['10002', 0, null]]);
    assert.strictEqual((await get('triage=N')).overall.visits, 1);
    assert.strictEqual((await get('triage=1,3')).overall.visits, 2);
    assert.strictEqual((await get('investigation=yes')).overall.visits, 1);
    assert.strictEqual((await get('investigation=no')).overall.visits, 2);
    assert.strictEqual((await get('hospcode=10002')).overall.visits, 0);
    assert.strictEqual((await get('date_from=2020-01-01&date_to=2026-12-23')).filter.date_from, '2025-12-23');
  } finally {
    server.close();
  }
});

test('makeEr เปิดซ้ำกับฐานเดิมได้', () => {
  const db = openDb(':memory:');
  makeEr(db);
  assert.strictEqual(makeEr(db).overview({}).overall.visits, 0);
});
