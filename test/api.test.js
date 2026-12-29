'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { createApp } = require('../src/app');
const { openDb } = require('../src/db');

let server;
let base;
let creds;

const visit = (over = {}) => ({
  hospcode: '10736',
  vn: '691219000001',
  visit_date: '2026-12-19',
  triage_level: '4',
  service_type: '1',
  clinic_code: '001',
  clinic_type: 'G',
  time_regis: '2026-12-19 08:00:00',
  time_finished: '2026-12-19 10:00:00',
  opd_visit_timestamp: [
    { stage_code: 'SCR', time_start: '2026-12-19 08:10:00', time_end: '2026-12-19 08:20:00' },
    { stage_code: 'LAB', reference_type: 'ORDNO', reference_code: 'L1', time_start: '2026-12-19 08:15:00', time_end: '2026-12-19 09:00:00' },
    { stage_code: 'PE', reference_type: 'DR', reference_code: 'ว.1', time_start: '2026-12-19 09:20:00', time_end: '2026-12-19 09:30:00' },
    { stage_code: 'CONS', time_start: '2026-12-19 09:30:00', time_end: '2026-12-19 09:40:00' },
  ],
  diagnosis_opd: [{ diagtype: 1, diagcode_type: 'WHO', diagcode: 'I10' }],
  ...over,
});

async function call(path, opts = {}) {
  const res = await fetch(base + path, opts);
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  const db = openDb(':memory:');
  const app = createApp({ db, jwtSecret: 'test-secret', adminPassword: 'admin123', version: 'test-ver' });
  await new Promise((r) => {
    server = app.listen(0, r);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await call('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'admin123' }) });
  const adm = { Authorization: `Bearer ${login.body.token}`, 'Content-Type': 'application/json' };
  await call('/api/admin/hospitals', { method: 'POST', headers: adm, body: JSON.stringify({ hospcode: '10736', hospname: 'รพ.ทดสอบ' }) });
  creds = (await call('/api/admin/hospitals/10736/credentials', { method: 'POST', headers: adm, body: '{}' })).body;
});

test.after(() => server.close());

async function getToken() {
  const r = await call('/api/his/login/api-key', { headers: { api_key: creds.api_key, secret_key: creds.secret_key } });
  assert.strictEqual(r.status, 200);
  return r.body.token;
}

test('login ด้วย key ผิดถูกปฏิเสธ', async () => {
  const r = await call('/api/his/login/api-key', { headers: { api_key: creds.api_key, secret_key: 'wrong' } });
  assert.strictEqual(r.status, 401);
});

test('admin login ด้วยรหัสผิดถูกปฏิเสธ', async () => {
  const r = await call('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"nope"}' });
  assert.strictEqual(r.status, 401);
});

test('save-service-time (gzip) คำนวณ minute_usage และนับ consult/investigation', async () => {
  const token = await getToken();
  const body = zlib.gzipSync(JSON.stringify({ data: [visit(), visit({ vn: '2', triage_level: 'X' })] }));
  const r = await call('/api/his/service-time/save-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body,
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.hospcode, '10736');
  const rows = r.body.result.rows;
  assert.strictEqual(rows[0].status, 200);
  assert.strictEqual(rows[0].visit_id, '10736-691219000001');
  assert.strictEqual(rows[0].minute_usage, 120);
  assert.strictEqual(rows[1].status, 400);
  assert.match(rows[1].message, /triage_level/);

  const g = await call('/api/his/service-time/get-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date_start: '2026-12-19' }),
  });
  const v = g.body.result.rows[0];
  assert.strictEqual(v.consult, 1);
  assert.strictEqual(v.investigation, 1);
  assert.strictEqual(v.opd_visit_timestamp.length, 4);
  // SCR 08:10-08:20 + LAB 08:15-09:00 ซ้อนกัน => 50 นาที, PE+CONS 20 นาที => service 70, wait 50
  assert.strictEqual(v.minute_usage_detail.service, 70);
  assert.strictEqual(v.minute_usage_detail.wait, 50);
});

test('ส่ง hospcode ไม่ตรงกับ token ถูกปฏิเสธรายแถว', async () => {
  const token = await getToken();
  const r = await call('/api/his/service-time/save-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [visit({ hospcode: '99999' })] }),
  });
  assert.strictEqual(r.body.result.rows[0].status, 400);
});

test('ผู้ป่วยนัดที่มาก่อนเวลานัด เริ่มนับจากเวลานัด', async () => {
  const token = await getToken();
  const r = await call('/api/his/service-time/save-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [visit({ vn: 'APPT1', service_type: '2', time_appointment: '2026-12-19 09:00:00' })] }),
  });
  assert.strictEqual(r.body.result.rows[0].minute_usage, 60);
});

test('token-expire ทำให้ token ใช้ไม่ได้', async () => {
  const token = await getToken();
  const h = { Authorization: `Bearer ${token}` };
  assert.strictEqual((await call('/api/his/login/token-expire', { headers: h })).status, 200);
  const r = await call('/api/his/service-time/save-service-time', { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: '{"data":[]}' });
  assert.strictEqual(r.status, 401);
});

test('save-clinic และ dashboard summary', async () => {
  const token = await getToken();
  const c = await call('/api/his/service-time/save-clinic', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [{ clinic_code: '001', clinic_name: 'อายุรกรรม', standard_code: '01' }, { clinic_code: '002' }] }),
  });
  assert.deepStrictEqual(c.body.result.rows.map((x) => x.status), [200, 400]);

  const s = await call('/api/dashboard/summary?date_from=2026-12-19&date_to=2026-12-19');
  assert.strictEqual(s.status, 200);
  const o = s.body.result.overall;
  assert.strictEqual(o.visits, 2);
  assert.strictEqual(o.pct_within, 100);
  assert.strictEqual(s.body.result.by_hospital[0].hospcode, '10736');
  assert.strictEqual(s.body.result.by_clinic[0].clinic_name, 'อายุรกรรม');
});

test('dashboard นับจำนวนแพทย์ (reference_type DR) ต่อชั่วโมง', async () => {
  const token = await getToken();
  const pe = (code, start, end, type = 'DR') => ({ stage_code: 'PE', reference_type: type, reference_code: code, time_start: `2026-12-20 ${start}`, time_end: `2026-12-20 ${end}` });
  const v = (vn, stamps) =>
    visit({ vn, visit_date: '2026-12-20', time_regis: '2026-12-20 08:00:00', time_finished: '2026-12-20 12:00:00', opd_visit_timestamp: stamps, diagnosis_opd: [] });
  const data = [
    v('D1', [pe('ว.1', '09:10:00', '09:20:00')]),
    v('D2', [pe('ว.1', '09:30:00', '10:05:00')]), // คร่อม 2 ชั่วโมง
    v('D3', [pe('ว.2', '09:40:00', '09:50:00')]),
    v('D4', [pe('ท.9', '09:40:00', '09:50:00', 'DENT')]), // ทันตแพทย์ไม่นับ
    v('D5', [pe('ว.2', '10:15:00', '10:25:00')]),
  ];
  const r = await call('/api/his/service-time/save-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
  });
  assert.ok(r.body.result.rows.every((x) => x.status === 200));
  const s = (await call('/api/dashboard/summary?date_from=2026-12-20&date_to=2026-12-20')).body.result;
  assert.strictEqual(s.overall.doctors, 2);
  const h = (n) => s.by_hour.find((x) => x.hour === n);
  assert.strictEqual(h(9).doctors, 2);
  assert.strictEqual(h(9).pe_visits, 3);
  assert.strictEqual(h(9).patients_per_doctor, 1.5);
  assert.strictEqual(h(10).doctors, 2);
  assert.strictEqual(h(10).pe_visits, 1);
  assert.strictEqual(h(11).doctors, 0);
});

test('dashboard คิดเวลาเฉพาะ visit ที่ข้อมูลครบถ้วน แต่นับจำนวนทั้งหมด', async () => {
  const token = await getToken();
  const d = '2026-12-22';
  const st = (stage_code, a, b) => ({ stage_code, time_start: `${d} ${a}:00`, time_end: `${d} ${b}:00` });
  const v = (vn, end, stamps, over = {}) => visit({ vn, visit_date: d, time_regis: `${d} 08:00:00`, time_finished: `${d} ${end}:00`, opd_visit_timestamp: stamps, diagnosis_opd: [], ...over });
  const data = [
    v('C1', '10:30', [st('SCR', '08:10', '08:20'), st('PE', '10:20', '10:30')]), // ครบ 150 นาที
    v('C2', '08:00', []), // ไม่มีเวลาขั้นตอน: เดิมนับเป็น 0 นาทีและผ่านเป้า
    v('C3', '08:30', [st('PE', '08:20', '08:30')]), // ไม่มีคัดกรอง
    v('C4', '09:00', [st('PE', '08:50', '09:00')], { clinic_type: 'E' }), // ER ไม่ใช้เกณฑ์ OPD
  ];
  const r = await call('/api/his/service-time/save-service-time', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
  });
  assert.ok(r.body.result.rows.every((x) => x.status === 200));
  const get = async (q = '') => (await call(`/api/dashboard/summary?date_from=${d}&date_to=${d}${q}`)).body.result;
  const hosp = await getToken();
  const s = (await call(`/api/dashboard/summary?date_from=${d}&date_to=${d}`, { headers: { Authorization: `Bearer ${hosp}` } })).body.result;
  assert.strictEqual((await get()).longest, null); // ไม่ได้เข้าสู่ระบบ: ไม่มีรายการ visit
  assert.deepStrictEqual([s.overall.visits, s.overall.measured, s.overall.pct_complete, s.overall.avg, s.overall.pct_within], [3, 1, 33.3, 150, 0]);
  assert.deepStrictEqual(s.longest.map((x) => x.vn), ['C1']);
  const all = await get('&complete_only=0');
  assert.deepStrictEqual([all.overall.visits, all.overall.measured, all.overall.avg, all.overall.pct_within], [3, 3, 60, 66.7]);
  assert.strictEqual((await get('&kpi_only=0')).overall.measured, 2);
  const h = s.by_hospital.find((x) => x.hospcode === '10736');
  assert.deepStrictEqual([h.with_scr, h.with_pe, h.measured_days, h.no_avg], [1, 2, 1, null]);
});

test('dashboard บอกเหตุผลที่ รพ. ไม่มีค่าเฉลี่ย', async () => {
  const token = await getToken();
  const why = async (d, stampsList, over = {}, q = '') => {
    const data = stampsList.map((codes, i) => visit({
      vn: `W${d.slice(8)}${i}`, visit_date: d, time_regis: `${d} 08:00:00`, time_finished: `${d} 09:00:00`, diagnosis_opd: [], ...over,
      opd_visit_timestamp: codes.map((stage_code) => ({ stage_code, time_start: `${d} 08:10:00`, time_end: `${d} 09:00:00` })),
    }));
    if (data.length) {
      const r = await call('/api/his/service-time/save-service-time', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) });
      assert.ok(r.body.result.rows.every((x) => x.status === 200));
    }
    const s = (await call(`/api/dashboard/summary?date_from=${d}&date_to=${d}${q}`)).body.result;
    return s.by_hospital.find((x) => x.hospcode === '10736').no_avg;
  };
  assert.strictEqual(await why('2026-11-01', [['PE'], []]), 'no_scr');
  assert.strictEqual(await why('2026-11-01', [], {}, '&complete_only=0'), null);
  assert.strictEqual(await why('2026-11-02', [['SCR']]), 'no_pe');
  assert.strictEqual(await why('2026-11-03', [[]]), 'no_scr_pe');
  assert.strictEqual(await why('2026-11-04', [['SCR'], ['PE']]), 'not_both');
  assert.strictEqual(await why('2026-11-05', [[]], { clinic_type: 'E' }, '&kpi_only=0'), 'no_stage');
  assert.strictEqual(await why('2026-11-06', []), 'no_visits');
});

test('บันทึกเวอร์ชัน sender จาก header x-sender-version และแสดงในหน้า admin', async () => {
  const r = await call('/api/his/login/api-key', { headers: { api_key: creds.api_key, secret_key: creds.secret_key, 'x-sender-version': 'abc1234' } });
  assert.strictEqual(r.status, 200);
  const login = await call('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'admin123' }) });
  const list = await call('/api/admin/hospitals', { headers: { Authorization: `Bearer ${login.body.token}` } });
  assert.strictEqual(list.body.server_version, 'test-ver');
  const h = list.body.result.find((x) => x.hospcode === '10736');
  assert.strictEqual(h.sender_version, 'abc1234');
  assert.ok(h.sender_seen_at);
  const health = await call('/api/health');
  assert.strictEqual(health.body.version, 'test-ver');
});
