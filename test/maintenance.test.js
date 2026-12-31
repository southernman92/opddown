'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createApp } = require('../src/app');

test('ปิดปรับปรุง: สคริปต์ on/off มีผลทันที คนทั่วไปเข้าไม่ได้ ผู้ดูแลใช้ได้ทั้งเว็บ และ รพ. ยังส่งข้อมูลได้', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  const script = path.join(dir, 'scripts', 'maintenance.sh');
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'maintenance.sh'), script);
  const run = (arg) => execFileSync('bash', [script, arg], { encoding: 'utf8' });

  const app = createApp({ dbFile: ':memory:', jwtSecret: 's', adminPassword: 'pw', version: 't', maintenanceFile: path.join(dir, 'data', 'maintenance.on') });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body, headers) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await fetch(base + '/')).status, 200);

  assert.match(run('on'), /ปิดปรับปรุง/);
  const PAGES = ['/', '/index.html', '/?date_from=2026-12-01', '/fiscal.html', '/er.html', '/doctors.html', '/quality.html', '/api-docs.html'];
  const DATA = ['/api/dashboard/summary?date_from=2026-12-01&date_to=2026-12-01', '/api/dashboard/hospitals', '/api/dashboard/quality', '/API/dashboard/hospitals'];
  for (const url of [...PAGES, '/img/..%2findex.html', '/INDEX.html', '/dashboard.js']) {
    const r = await fetch(base + url);
    assert.equal(r.status, 503, url);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(await r.text(), /<h1>ปิดปรับปรุงระบบ/, url);
  }
  for (const url of DATA) {
    const r = await fetch(base + url);
    assert.equal(r.status, 503, url);
    assert.deepEqual(await r.json(), { status: 503, message: 'ปิดปรับปรุงระบบ' });
  }
  for (const url of ['/admin.html', '/admin.js', '/common.js', '/style.css', '/img/banner.webp', '/api/health']) assert.equal((await fetch(base + url)).status, 200, url);

  assert.equal((await post('/api/admin/login', { password: 'x' })).headers.get('set-cookie'), null);
  const signin = await post('/api/admin/login', { password: 'pw' });
  const { token } = await signin.json();
  const setCookie = signin.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  for (const url of [...PAGES, ...DATA]) {
    const r = await fetch(base + url, { headers: { cookie } });
    assert.equal(r.status, 200, url);
    assert.doesNotMatch(await r.text(), /<h1>ปิดปรับปรุงระบบ/);
  }
  // cookie ผ่านด่านปิดปรับปรุงได้ แต่ไม่ให้สิทธิ์จัดการแทน Bearer
  assert.equal((await fetch(base + '/api/admin/hospitals', { headers: { cookie } })).status, 401);
  // ผู้ดูแลที่เข้าสู่ระบบค้างไว้ก่อนมี cookie ได้ cookie จากคำขอแรก
  const old = await fetch(base + '/api/admin/hospitals', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(old.status, 200);
  assert.ok(old.headers.get('set-cookie').startsWith(cookie));
  assert.match((await post('/api/admin/logout', {})).headers.get('set-cookie'), /^opd_admin=;/);
  const admin = { authorization: `Bearer ${token}` };
  await post('/api/admin/hospitals', { hospcode: '99901', hospname: 'ทดสอบ' }, admin);
  const cred = await (await post('/api/admin/hospitals/99901/credentials', {}, admin)).json();
  const login = await fetch(base + '/api/his/login/api-key', { headers: { api_key: cred.api_key, secret_key: cred.secret_key } });
  assert.equal(login.status, 200);
  const his = { authorization: `Bearer ${(await login.json()).token}` };
  // token ของ รพ. ใช้ส่งข้อมูลได้ แต่ไม่ผ่านด่านเข้าหน้าเว็บ
  assert.equal((await fetch(base + '/api/dashboard/quality', { headers: his })).status, 503);
  assert.equal((await fetch(base + '/', { headers: { cookie: `opd_admin=${his.authorization.slice(7)}` } })).status, 503);
  const saved = await post('/api/his/service-time/save-clinic', { data: [{ clinic_code: '001', clinic_name: 'OPD' }] }, his);
  assert.equal(saved.status, 200);
  assert.equal((await post('/api/his/service-time/save-service-time', { data: [] }, his)).status, 200);

  assert.match(run('off'), /เปิดใช้งานปกติ/);
  const back = await fetch(base + '/');
  assert.equal(back.status, 200);
  assert.match(await back.text(), /id="filters"/);
});
