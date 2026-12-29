'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { makeStore } = require('../src/service');
const { buildPayload, mergeFallbackPe } = require('../sender/build');
const { runRefresh } = require('../sender/backfill');

const D = '2026-12-21';
const at = (t) => `${D} ${t}:00`;
const row = (vn, stage_code, a, b, extra = {}) => ({ vn, stage_code, time_start: a && at(a), time_end: b && at(b), ...extra });
const hisVisit = (vn, over = {}) => ({ vn, visit_date: D, time_regis: at('08:00'), clinic_code: '001', clinic_type: 'G', result_code: '1', ...over });
const DR = { reference_type: 'DR', reference_code: 'ว.1' };
const good = (vn) => [row(vn, 'SCR', '08:05', '08:10'), row(vn, 'PE', '08:30', '08:40', DR)];

const visits = [
  hisVisit('ok'), hisVisit('noend'), hisVisit('none'), hisVisit('rev'), hisVisit('lab'), hisVisit('noregis', { time_regis: null }),
  hisVisit('fled', { result_code: '8' }), hisVisit('er', { clinic_type: 'E', triage_level: 'N' }), hisVisit('notype'), hisVisit('early'),
];
const stamps = [
  ...good('ok'), row('noend', 'SCR', '08:05', null), row('noend', 'PE', '08:30', '08:40', DR),
  row('rev', 'SCR', '08:05', '08:10'), row('rev', 'PE', '08:40', '08:30', DR),
  ...good('lab'), row('lab', 'LAB', '08:11', null), row('fled', 'SCR', '08:05', '08:10'), row('er', 'PE', '08:20', '08:40'),
  ...good('notype'), row('early', 'SCR', '08:20', '08:20'), row('early', 'PE', '07:50', '08:00', DR),
];
const diags = visits.filter((v) => !['none', 'fled', 'notype'].includes(v.vn)).map((v) => ({ vn: v.vn, diagtype: v.vn === 'rev' ? 2 : 1, diagcode: 'I10' }));
diags.push({ vn: 'notype', diagtype: null, diagcode: 'I10' });
const build = (quality) => buildPayload('10001', visits, stamps, diags, 'T', quality);

test('ตัวส่งรายงานเหตุที่เวลาใช้ไม่ได้ และปลายทางที่ไม่รองรับได้ payload เดิม', () => {
  const q = Object.fromEntries(build(true).map((v) => [v.vn, v]));
  assert.deepStrictEqual(q.ok.data_quality, {});
  assert.deepStrictEqual(q.noend.data_quality, { SCR: 'no_end' });
  assert.deepStrictEqual(q.rev.data_quality, { PE: 'reversed' });
  assert.deepStrictEqual(q.lab.data_quality, { LAB: 'no_end' });
  assert.deepStrictEqual(q.notype.data_quality, { DX: 'no_type' });
  assert.deepStrictEqual(q.noend.opd_visit_timestamp.map((t) => t.stage_code), ['PE']);
  const plain = build(false);
  assert.ok(plain.every((v) => !('data_quality' in v) && v.vn !== 'noregis'));
  const { data_quality, ...rest } = q.lab;
  assert.deepStrictEqual(plain.find((v) => v.vn === 'lab'), rest);
});

test('PE ที่ไม่ครบใน ovst_service_time ใช้ service_time แทนได้ และไม่รายงานว่าขาด', () => {
  const m = mergeFallbackPe([row('a', 'PE', '08:30', null), row('b', 'PE', '08:30', '08:40')], [row('a', 'PE', '08:31', '08:45'), row('b', 'PE', '09:00', '09:10'), row('c', 'PE', '09:00', null)]);
  assert.strictEqual(m.added, 1);
  const p = buildPayload('10001', ['a', 'b', 'c'].map((vn) => hisVisit(vn)), m.stamps, [], 'T', true);
  assert.deepStrictEqual(p.map((v) => [v.opd_visit_timestamp.length, v.data_quality]), [[1, {}], [1, {}], [0, { PE: 'no_end' }]]);
});

test('ส่งซ้ำ 30 วันล่าสุดคืนละครั้ง เฉพาะช่วงกลางคืน', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opd-rf-'));
  const sent = [];
  const send = async (d) => { sent.push(d); };
  const go = (now) => runRefresh(send, { dir, pause: 0, log: () => {}, now: () => now });
  const night = Date.now() - ((Date.now() + 7 * 3600000) % 86400000) + 3600000; // 01:00 เวลาไทย
  await go(night + 11 * 3600000);
  assert.strictEqual(sent.length, 0);
  await go(night);
  const n = sent.length;
  assert.ok(n >= 1 && n <= 30 && new Set(sent).size === n);
  await go(night);
  assert.strictEqual(sent.length, n);
});

test('หน้าคุณภาพข้อมูล: ปัญหาราย visit, สิทธิ์ราย รพ. และไม่เปิด VN ให้ผู้ไม่เข้าสู่ระบบ', async () => {
  const db = openDb(':memory:');
  for (const h of ['10001', '10002']) db.prepare('INSERT INTO hospital (hospcode, hospname) VALUES (?, ?)').run(h, `รพ.${h}`);
  const store = makeStore(db);
  const res = store.saveServiceTime(build(true), '10001', null);
  assert.deepStrictEqual(res.filter((r) => r.status !== 200).map((r) => r.vn), ['noregis']);
  store.saveServiceTime(buildPayload('10002', [hisVisit('old')], [], []), '10002', null); // ตัวส่งรุ่นเดิม
  const server = await new Promise((ok) => {
    const s = createApp({ db, jwtSecret: 's', adminPassword: 'pw', version: 't', today: () => '2026-12-23' }).listen(0, () => ok(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, headers = {}, body) => {
    const r = await fetch(base + url, { headers: { ...headers, 'Content-Type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    return { status: r.status, text: await r.text() };
  };
  const json = async (...a) => JSON.parse((await call(...a)).text);
  try {
    const open = await call('/api/dashboard/quality');
    const o = JSON.parse(open.text).result;
    assert.deepStrictEqual([o.filter.date_from, o.filter.date_to], ['2026-12-16', '2026-12-22']);
    assert.deepStrictEqual([o.overall.visits, o.overall.fix, o.overall.check_only], [11, 7, 2]);
    assert.ok(!open.text.includes('noend') && !open.text.includes('"vn"'));
    assert.strictEqual((await call('/api/quality/visits')).status, 401);

    const adm = { Authorization: `Bearer ${(await json('/api/admin/login', {}, { password: 'pw' })).token}` };
    const all = (await json('/api/quality/visits?level=all', adm)).result;
    const by = Object.fromEntries(all.rows.map((v) => [v.vn, v.issues]));
    assert.deepStrictEqual(by, {
      noregis: ['REJECT'], noend: ['SCR_no_end'], none: ['SCR_none', 'PE_none', 'DX_none'], rev: ['PE_reversed', 'DX_no_principal'], lab: ['LAB_no_end'],
      er: ['TRIAGE_none', 'ER_no_arrival', 'PE_no_doctor'], notype: ['DX_no_type'], early: ['SCR_zero', 'PE_before_regis', 'PE_before_SCR'],
      old: ['SCR_unknown', 'PE_unknown', 'DX_none'],
    });
    const cred = await json('/api/admin/hospitals/10002/credentials', adm, {});
    const login = await json('/api/his/login/api-key', { 'x-api-key': cred.api_key, 'x-secret-key': cred.secret_key });
    assert.deepStrictEqual(login.features, ['data_quality', 'screen_report']);
    const own = { Authorization: `Bearer ${login.token}` };
    const mine = (await json('/api/quality/visits?level=all&hospcode=10001', own)).result; // ขอของ รพ. อื่น
    assert.deepStrictEqual(mine.rows.map((v) => v.vn), ['old']);
    assert.deepStrictEqual((await json('/api/quality/visits?issue=PE_none', adm)).result.rows.map((v) => v.vn), ['none']);
    const p = (await json('/api/quality/visits?limit=2&offset=2', adm)).result;
    assert.deepStrictEqual([p.total, p.rows.length], [7, 2]);
    // Dashboard เดิม: ราย visit ต้องเข้าสู่ระบบ และ รพ. เห็นเฉพาะของตนเอง
    assert.strictEqual((await call('/api/dashboard/visit/10001-noend')).status, 401);
    assert.strictEqual((await call('/api/dashboard/visit/10001-noend', own)).status, 404);
    assert.strictEqual((await call('/api/dashboard/visit/10002-old', own)).status, 200);
    assert.ok(!('data_quality' in (await json('/api/dashboard/visit/10001-noend', adm)).result));
    const sum = async (h) => (await json(`/api/dashboard/summary?date_from=${D}&complete_only=0`, h)).result.longest;
    assert.strictEqual(await sum({}), null);
    assert.deepStrictEqual((await sum(own)).map((v) => v.vn), ['old']);
    assert.ok((await sum(adm)).length > 1);

    // visit เดิมที่ส่งครั้งล่าสุดไม่ผ่าน นับครั้งเดียว
    store.saveServiceTime([{ ...build(true)[0], result_code: 'X' }], '10001', null);
    const again = (await json('/api/quality/visits?issue=REJECT', adm)).result;
    assert.deepStrictEqual(again.rows.map((v) => v.vn).sort(), ['noregis', 'ok']);

    // แก้แล้วส่งซ้ำ: หายจากรายการเอง
    store.saveServiceTime(buildPayload('10001', [hisVisit('noregis')], good('noregis'), [{ vn: 'noregis', diagtype: 1, diagcode: 'I10' }], 'T', true), '10001', null);
    assert.ok(!(await json('/api/quality/visits?level=all', adm)).result.rows.some((v) => v.vn === 'noregis'));
  } finally {
    server.close();
  }
});

test('DASHBOARD_REQUIRE_LOGIN: รพ. เห็นเฉพาะยอดของตนเอง', async () => {
  const db = openDb(':memory:');
  for (const h of ['10001', '10002']) db.prepare('INSERT INTO hospital (hospcode, hospname) VALUES (?, ?)').run(h, `รพ.${h}`);
  makeStore(db).saveServiceTime(build(true), '10001', null);
  const app = createApp({ db, jwtSecret: 's', adminPassword: 'pw', version: 't', today: () => '2026-12-23', dashboardRequireLogin: '1' });
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const { signToken } = require('../src/auth');
  const get = (h) => fetch(`http://127.0.0.1:${server.address().port}/api/dashboard/quality?hospcode=10001`, { headers: h });
  try {
    assert.strictEqual((await get({})).status, 401);
    const r = (await (await get({ Authorization: `Bearer ${signToken({ role: 'hospital', hospcode: '10002' }, 's').token}` })).json()).result;
    assert.deepStrictEqual([r.overall.visits, r.by_hospital.map((h) => h.hospcode)], [0, ['10002']]);
  } finally {
    server.close();
  }
});
