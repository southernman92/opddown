'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');

test('สสจ. เห็นรายงานจุดคัดกรอง และเลือกรหัสให้ตัวส่งได้ เฉพาะผู้ดูแล', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO hospital (hospcode, hospname) VALUES ('10001', 'รพ.ก')").run();
  const server = await new Promise((ok) => { const s = createApp({ db, jwtSecret: 's', adminPassword: 'pw', version: 't' }).listen(0, () => ok(s)); });
  const call = async (url, headers = {}, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers: { ...headers, 'Content-Type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(await r.json()) };
  };
  try {
    const adm = { Authorization: `Bearer ${(await call('/api/admin/login', {}, { password: 'pw' })).token}` };
    const cred = await call('/api/admin/hospitals/10001/credentials', adm, {});
    const signIn = () => call('/api/his/login/api-key', { 'x-api-key': cred.api_key, 'x-secret-key': cred.secret_key });
    const first = await signIn();
    assert.deepStrictEqual(first.sender_config, { screen_depcode: '' });
    const hosp = { Authorization: `Bearer ${first.token}` };
    const report = { status: 'candidates', from: '2026-12-15', to: '2026-12-28', visits: 900, configured: '002', codes: [], custom_sql: false, vn: '123', departments: [{ depcode: '011', name: 'ห้องตรวจ', visits: 800, usable: 790, pairs: 700, before: 3, median_min: 9, screen_name: false, hn: '9' }], other: [{ source: 'service_time.service3', visits: 850 }] };
    assert.strictEqual((await call('/api/his/service-time/save-screen-report', hosp, { data: { status: 'x' } })).status, 400);
    assert.strictEqual((await call('/api/his/service-time/save-screen-report', adm, { data: report })).status, 403);
    assert.strictEqual((await call('/api/his/service-time/save-screen-report', hosp, { data: report })).status, 200);
    assert.strictEqual((await call('/api/admin/screen')).status, 401);
    assert.strictEqual((await call('/api/admin/screen', hosp)).status, 403);
    const [row] = (await call('/api/admin/screen', adm)).result;
    const { vn, ...clean } = report;
    assert.deepStrictEqual(row.report, { ...clean, departments: [{ depcode: '011', name: 'ห้องตรวจ', visits: 800, usable: 790, pairs: 700, before: 3, median_min: 9, screen_name: false }] });

    const set = (h, v, code = '10001') => call(`/api/admin/hospitals/${code}/screen`, h, { screen_depcode: v });
    assert.strictEqual((await set(hosp, '011')).status, 403);
    assert.strictEqual((await set(adm, "0'1")).status, 400);
    assert.strictEqual((await set(adm, '011', '99999')).status, 404);
    for (const [v, want] of [[' 011, 012 ', '011,012'], ['-', '-'], ['', '']]) {
      assert.strictEqual((await set(adm, v)).screen_depcode, want);
      assert.deepStrictEqual((await signIn()).sender_config, { screen_depcode: want });
    }
  } finally {
    server.close();
  }
});
