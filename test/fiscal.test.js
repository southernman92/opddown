'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { makeStore } = require('../src/service');
const { makeFiscal, fiscalYear, fyRange } = require('../src/fiscal');
const { computeSteps } = require('../src/calc');
const { backfillDates } = require('../sender/build');

const today = () => '2026-12-23';
const stamp = (stage_code, d, a, b) => ({ stage_code, time_start: `${d} ${a}:00`, time_end: `${d} ${b}:00` });
/** ลงทะเบียน 08:00 รอคัดกรอง 10, คัดกรอง 5, รอแพทย์ pe-08:15, ตรวจ 10, รับยา 20 */
const visit = (vn, d, over = {}) => ({
  hospcode: '10001', vn, visit_date: d, clinic_code: '001', service_type: '1', clinic_type: 'G',
  time_regis: `${d} 08:00:00`, time_finished: `${d} 09:45:00`,
  opd_visit_timestamp: [stamp('SCR', d, '08:10', '08:15'), stamp('LAB', d, '08:20', '09:00'), stamp('PE', d, '09:15', '09:25'), stamp('DRUG', d, '09:30', '09:45')],
  ...over,
});

function setup() {
  const db = openDb(':memory:');
  for (const h of ['10001', '10002']) db.prepare('INSERT INTO hospital (hospcode, hospname) VALUES (?, ?)').run(h, `รพ.${h}`);
  const fiscal = makeFiscal(db, { today });
  const store = makeStore(db, { onDayChanged: fiscal.refreshDay });
  const save = (rows, h = '10001') => {
    const r = store.saveServiceTime(rows, h, null);
    assert.ok(r.every((x) => x.status === 200), JSON.stringify(r));
  };
  return { db, fiscal, store, save };
}

test('ปีงบประมาณเริ่ม 1 ต.ค.', () => {
  assert.strictEqual(fiscalYear('2026-09-30'), 2569);
  assert.strictEqual(fiscalYear('2026-10-01'), 2570);
  assert.deepStrictEqual(fyRange(2570), { from: '2026-10-01', to: '2027-09-30' });
});

test('computeSteps แยกเวลาแต่ละขั้นตอน และเริ่มที่เวลานัดเมื่อมาก่อนนัด', () => {
  const d = '2026-12-21';
  const s = computeSteps(visit('1', d), visit('1', d).opd_visit_timestamp);
  assert.deepStrictEqual(s, { complete: true, total: 105, wait_scr: 10, scr: 5, wait_doc: 60, exam: 10, drug: 20, lab: 40, xray: null });
  const appt = visit('1', d, { service_type: '2', time_appointment: `${d} 08:30:00` });
  const a = computeSteps(appt, appt.opd_visit_timestamp);
  assert.strictEqual(a.total, 75);
  assert.strictEqual(a.wait_scr, 0); // คัดกรองก่อนเวลานัด ไม่ติดลบ
  assert.strictEqual(computeSteps(visit('1', d), []).total, null);
  assert.strictEqual(computeSteps(visit('1', d), [{ stage_code: 'LAB', time_start: `${d} 08:00:00`, time_end: '2026-12-25 08:00:00' }]).lab, null);
});

test('เทียบปีงบก่อนกับ 30 วันล่าสุด ตัด ER/Telemed และช่วงนอก 05:00-16:59', () => {
  const { fiscal, save } = setup();
  const old = '2026-05-04';
  const now = '2026-12-21';
  save([
    visit('old', old, { time_finished: `${old} 11:00:00`, opd_visit_timestamp: [stamp('SCR', old, '08:40', '08:45'), stamp('PE', old, '10:50', '11:00')] }),
    visit('oct', '2026-10-05'),
    visit('new', now),
    visit('er', now, { clinic_type: 'E' }),
    visit('tele', now, { service_type: '5' }),
    visit('night', now, { time_regis: `${now} 18:00:00`, time_finished: `${now} 18:30:00`, opd_visit_timestamp: [stamp('PE', now, '18:20', '18:30')] }),
  ]);
  const r = fiscal.overview({});
  assert.strictEqual(r.filter.fy, 2570);
  assert.strictEqual(r.selected.visits, 2);
  assert.strictEqual(r.recent.visits, 1);
  assert.strictEqual(r.recent.wait_scr.avg, 10);
  assert.strictEqual(r.baseline.wait_scr.avg, 40);
  assert.strictEqual(r.baseline.drug.avg, null);
  assert.strictEqual(r.baseline.total.avg, 180);
  assert.strictEqual(r.recent.longest_hour.hour, 8);
  assert.deepStrictEqual(r.sending, { hospitals: 1, active: 2 });
  assert.deepStrictEqual(r.trend.map((t) => t.visits), [0, 1, 2]);
  assert.strictEqual(r.trend[0].total.avg, null); // ปีที่ไม่มีข้อมูลต้องว่าง ไม่ใช่ 0
  assert.deepStrictEqual(r.by_month.map((m) => [m.start, m.visits]), [['2026-10-01', 1], ['2026-11-01', 0], ['2026-12-01', 1]]);
  assert.deepStrictEqual(r.by_week.slice(0, 2).map((w) => [w.start, w.visits]), [['2026-10-01', 0], ['2026-10-05', 1]]);
  assert.strictEqual(fiscal.overview({ period: 'all' }).selected.visits, 3);
  assert.strictEqual(r.coverage[0].years[2].visits, 5);
  const past = fiscal.overview({ fy: '2569' });
  assert.strictEqual(past.recent.label, 'ปีงบ 2569');
  assert.strictEqual(past.baseline.measured, 0);
  assert.strictEqual(fiscal.overview({ hospcode: '10002' }).selected.visits, 0);
});

test('ส่งซ้ำไม่นับซ้ำ ย้ายวันแล้วสรุปวันเดิมใหม่ และสรุปข้อมูลเก่าย้อนหลังให้เอง', async () => {
  const { db, fiscal, save, store } = setup();
  save([visit('1', '2026-12-21')]);
  save([visit('1', '2026-12-21')]);
  assert.strictEqual(fiscal.overview({}).selected.visits, 1);
  save([visit('1', '2026-12-22')]);
  assert.strictEqual(fiscal.overview({}).selected.visits, 1);
  makeStore(db).saveServiceTime([visit('2', '2026-11-02')], '10001', null); // เหมือนข้อมูลที่บันทึกก่อนอัปเดต
  assert.strictEqual(fiscal.overview({}).selected.visits, 1);
  await fiscal.startBackfill();
  const r = fiscal.overview({});
  assert.strictEqual(r.selected.visits, 2);
  assert.strictEqual(r.building_days, 0);
  assert.ok(store);
});

test('คิดเวลาเฉพาะข้อมูลครบถ้วน นับจำนวนทั้งหมด และสร้างตารางสรุปใหม่เมื่อเปลี่ยนเวอร์ชัน', async () => {
  const { db, fiscal, save } = setup();
  const d = '2026-12-21';
  save([visit('1', d), visit('noscr', d, { time_finished: `${d} 08:30:00`, opd_visit_timestamp: [stamp('PE', d, '08:20', '08:30')] }), visit('none', d, { opd_visit_timestamp: [] })]);
  const pick = (s) => [s.visits, s.complete, s.pct_complete, s.measured, s.total.avg, s.exam.n];
  assert.deepStrictEqual(pick(fiscal.overview({}).selected), [3, 1, 33.3, 1, 105, 1]);
  assert.deepStrictEqual(pick(fiscal.overview({ complete_only: '0' }).selected), [3, 1, 33.3, 2, 67.5, 2]);
  // ฐานเดิม (เวอร์ชัน 1) ไม่มีคอลัมน์ complete
  db.exec('DROP TABLE opd_daily_stat; CREATE TABLE opd_daily_stat (hospcode, visit_date, hour, kpi, visits); INSERT INTO opd_daily_stat VALUES (1, 1, 1, 1, 1)');
  db.pragma('user_version = 1');
  const upgraded = makeFiscal(db, { today });
  await upgraded.startBackfill();
  assert.deepStrictEqual(pick(upgraded.overview({}).selected), [3, 1, 33.3, 1, 105, 1]);
});

test('หลังอัปเดต ข้อมูลเดิมที่ outlab ยืดเวลาถูกคำนวณใหม่ให้เอง โดยไม่แตะข้อมูลที่ รพ. ส่งและเวลาที่ส่งล่าสุด', async () => {
  const { db, save } = setup();
  const d = '2026-12-21';
  const end = '2026-12-23 09:00:00';
  const v = visit('out', d, { time_finished: end });
  v.opd_visit_timestamp.push({ stage_code: 'LAB', time_start: `${d} 08:20:00`, time_end: end });
  save([v, visit('1', d)]);
  // จำลองค่าที่เก็บด้วยวิธีคำนวณเดิม
  const old = JSON.stringify({ start_basis: 'regis', total: 2940, service: 2930, wait: 10, stages: { SCR: 5, LAB: 2960, PE: 10, DRUG: 15 } });
  db.prepare("UPDATE opd_visit SET minute_usage = 2940, minute_usage_detail = ?, lastupdate = '2026-12-21 10:00:00' WHERE vn = 'out'").run(old);
  db.pragma('user_version = 2');
  const upgraded = makeFiscal(db, { today });
  await upgraded.startBackfill();
  const row = db.prepare("SELECT * FROM opd_visit WHERE vn = 'out'").get();
  assert.deepStrictEqual([row.minute_usage, row.time_finished, row.lastupdate], [105, end, '2026-12-21 10:00:00']);
  assert.strictEqual(JSON.parse(row.minute_usage_detail).stages.LAB, 40);
  const s = upgraded.overview({}).selected;
  assert.deepStrictEqual([s.complete, s.measured, s.total.avg, s.lab.avg], [2, 2, 105, 40]);
});

test('ประเภท รพ. บันทึกผ่าน admin และไม่หายเมื่อแก้ไขโดยไม่ระบุ', async () => {
  const db = openDb(':memory:');
  const app = createApp({ db, jwtSecret: 's', adminPassword: 'pw', version: 't', today });
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const post = (p, body, h = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) });
    const { token } = await (await post('/admin/login', { password: 'pw' })).json();
    const auth = { Authorization: `Bearer ${token}` };
    const h = { hospcode: '10001', hospname: 'ก' };
    assert.strictEqual((await post('/admin/hospitals', { ...h, hosp_type: 'A' }, auth)).status, 200);
    assert.strictEqual((await post('/admin/hospitals', h, auth)).status, 200);
    assert.strictEqual((await post('/admin/hospitals', { ...h, hosp_type: 'Z' }, auth)).status, 400);
    assert.strictEqual(db.prepare('SELECT hosp_type t FROM hospital').get().t, 'A');
    const f = await fetch(`${base}/dashboard/fiscal`);
    assert.strictEqual(f.status, 200);
    assert.strictEqual((await f.json()).result.by_hospital[0].type, 'รพ.ศูนย์');
  } finally {
    server.close();
  }
});

test('backfillDates: ทั้งปีงบ ตัดที่วันนี้ และตรวจค่าผิด', () => {
  const y = backfillDates({ fy: '2569' }, '2026-12-23');
  assert.strictEqual(y.length, 365);
  assert.deepStrictEqual([y[0], y[364]], ['2025-10-01', '2026-09-30']);
  assert.strictEqual(backfillDates({ fy: '2570' }, '2026-12-23').pop(), '2026-12-23');
  assert.deepStrictEqual(backfillDates({ from: '2026-12-22' }, '2026-12-23'), ['2026-12-22', '2026-12-23']);
  for (const bad of [{ fy: '2026' }, { from: '2569-10-01' }, { from: '2026-02-30' }, { from: '2026-12-24' }]) assert.throws(() => backfillDates(bad, '2026-12-23'));
});
