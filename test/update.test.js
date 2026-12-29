'use strict';
/** จำลองเครื่อง รพ. (Windows/Linux) แล้วอัปเดตจาก repo ชั่วคราว ไม่ใช้อินเทอร์เน็ต */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const zlib = require('zlib');

const SRC = path.join(__dirname, '..');
const WIN = process.platform === 'win32';
const SQL = 'sender/hosxp-xe4.sql';
const OLD_UPDATER = '8f1b4d9'; // main ก่อนมี update.js

function sh(cwd, cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, OPDDOWN_REPO: '', ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function git(cwd, ...a) {
  const r = sh(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  assert.strictEqual(r.code, 0, r.out);
  return r.out.trim();
}
const copyTree = (to) => {
  for (const f of git(SRC, 'ls-files', '-co', '--exclude-standard').split('\n')) {
    if (!fs.existsSync(path.join(SRC, f))) continue;
    fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true });
    fs.copyFileSync(path.join(SRC, f), path.join(to, f));
  }
};
/** library ปลอม: mysql2 คืน visit วันละ 2 ราย */
function fakeModules(dir) {
  const nm = path.join(dir, 'node_modules');
  fs.mkdirSync(path.join(nm, 'mysql2'), { recursive: true });
  fs.copyFileSync(path.join(SRC, 'package-lock.json'), path.join(nm, '.package-lock.json'));
  fs.writeFileSync(path.join(nm, 'mysql2', 'promise.js'), `
    exports.createConnection = async () => ({ end: async () => {}, query: async () => [[{ hospcode: '10001' }]],
      execute: async (sql, q) => [/AS time_regis/.test(sql) ? [1, 2].map((n) => ({ vn: q.vstdate.replace(/-/g, '') + n, visit_date: q.vstdate, time_regis: q.vstdate + ' 08:00:00', clinic_code: '001' })) : []] });`);
}

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'opd-up-'));
  const origin = path.join(base, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  copyTree(origin);
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'v1');
  const hosp = path.join(base, 'opddown');
  git(base, 'clone', '-q', origin, hosp);
  fakeModules(hosp);
  const release = (file = 'README.md', text = '\nv2\n') => {
    fs.appendFileSync(path.join(origin, file), text);
    git(origin, 'commit', '-qam', 'v2');
  };
  const p = (...x) => path.join(hosp, ...x);
  const run = (env) => sh(hosp, process.execPath, [p('sender', 'update.js')], env);
  const synced = () => assert.strictEqual(git(hosp, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'));
  return { base, origin, hosp, release, p, run, synced, read: (f) => fs.readFileSync(p(f), 'utf8') };
}
const edits = (h) => (fs.existsSync(h.p('backup')) ? fs.readdirSync(h.p('backup')) : []);

test('มีคนแก้ send.js ในเครื่อง: สำรองแล้วอัปเดตต่อได้ ไม่แตะ .env และ send-opd.bat', () => {
  const h = setup();
  h.release();
  fs.appendFileSync(h.p('sender/send.js'), '\n// แก้ตอนติดตั้ง\n');
  fs.writeFileSync(h.p('send-opd.bat'), 'mine');
  fs.writeFileSync(h.p('sender/.env'), 'API_URL=http://127.0.0.1:1/api/his\nAUTO_BACKFILL=0\n');
  const r = h.run();
  assert.strictEqual(r.code, 0, r.out);
  h.synced();
  assert.strictEqual(git(h.hosp, 'status', '--porcelain'), '');
  assert.match(fs.readFileSync(h.p('backup', edits(h)[0], 'sender/send.js'), 'utf8'), /แก้ตอนติดตั้ง/);
  assert.strictEqual(h.read('send-opd.bat'), 'mine');
  assert.strictEqual(h.read('sender/.env'), 'API_URL=http://127.0.0.1:1/api/his\nAUTO_BACKFILL=0\n');
  assert.match(h.run().out, /เป็นเวอร์ชันล่าสุดแล้ว/);
  assert.strictEqual(edits(h).length, 1);
});

test('รพ. แก้ SQL มาตรฐานโดยตรง: ย้ายเป็น local.sql และใช้ต่อ', () => {
  const h = setup();
  h.release(SQL, '\n-- ใหม่\n');
  fs.appendFileSync(h.p(SQL), '\n-- ของ รพ.\n');
  fs.writeFileSync(h.p('sender/.env'), '# HIS_SQL_FILE=x\r\nHIS_SQL_FILE=\r\nAUTO_BACKFILL=0');
  const r = h.run();
  assert.strictEqual(r.code, 0, r.out);
  h.synced();
  assert.match(h.read('sender/local.sql'), /ของ รพ\./);
  assert.match(h.read(SQL), /ใหม่/);
  assert.match(h.read('sender/.env'), /^# HIS_SQL_FILE=x\r\nHIS_SQL_FILE=sender\/local\.sql\r?\nAUTO_BACKFILL=0$/);
});

test('แก้ SQL แค่ช่องว่าง หรือใช้ SQL ไฟล์อื่นอยู่แล้ว: สำรองอย่างเดียว', () => {
  for (const [text, dotenv] of [['   \n', 'AUTO_BACKFILL=0\n'], ['-- x\n', 'HIS_SQL_FILE=sender/my.sql\nAUTO_BACKFILL=0\n']]) {
    const h = setup();
    fs.writeFileSync(h.p(SQL), h.read(SQL).replace('\n', text));
    fs.writeFileSync(h.p('sender/.env'), dotenv);
    assert.strictEqual(h.run().code, 0);
    assert.strictEqual(edits(h).length, 1);
    assert.ok(!fs.existsSync(h.p('sender/local.sql')));
    assert.strictEqual(h.read('sender/.env'), dotenv);
  }
});

test('ติดตั้งจาก zip รุ่นเก่า: เปลี่ยนเป็น git และไม่เข้าใจผิดว่า รพ. แก้ SQL', () => {
  const h = setup();
  h.release(SQL, '\n-- ใหม่\n');
  fs.rmSync(h.p('.git'), { recursive: true, force: true });
  const r = h.run({ OPDDOWN_REPO: h.origin });
  assert.strictEqual(r.code, 0, r.out);
  h.synced();
  assert.ok(!fs.existsSync(h.p('sender/local.sql')));
  h.release();
  assert.strictEqual(h.run().code, 0);
  h.synced();
});

test('commit ในเครื่องบน main ถูกเก็บเป็น branch ส่วนเครื่องพัฒนาไม่ถูกแตะ', () => {
  const h = setup();
  h.release();
  fs.appendFileSync(h.p('README.md'), 'local');
  git(h.hosp, 'commit', '-qam', 'local');
  assert.strictEqual(h.run().code, 0);
  h.synced();
  assert.match(git(h.hosp, 'branch'), /local-backup-/);
  git(h.hosp, 'checkout', '-qb', 'feature');
  fs.appendFileSync(h.p('README.md'), 'dev');
  git(h.hosp, 'commit', '-qam', 'dev');
  assert.strictEqual(h.run().code, 1);
  assert.match(h.read('README.md'), /dev$/);
});

test('เวอร์ชันใหม่รันไม่ได้: ย้อนกลับเวอร์ชันเดิม', () => {
  const h = setup();
  const old = git(h.hosp, 'rev-parse', 'HEAD');
  h.release('sender/build.js', '\n}}} พัง\n');
  const r = h.run();
  assert.strictEqual(r.code, 1);
  assert.strictEqual(git(h.hosp, 'rev-parse', 'HEAD'), old);
  assert.match(r.out, /ย้อนกลับ/);
});

test('index.lock ค้างจากเครื่องดับ ไม่ทำให้อัปเดตติดถาวร', () => {
  const h = setup();
  h.release();
  const lock = h.p('.git/index.lock');
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, new Date(Date.now() - 7200000), new Date(Date.now() - 7200000));
  assert.strictEqual(h.run().code, 0);
  h.synced();
});

test('update.cmd ใหม่รับช่วงต่อจาก update.cmd เดิมที่กำลังรันอยู่ได้ (ตำแหน่ง byte ตรงกัน)', (t) => {
  const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
  const old = spawnSync('git', ['show', `${OLD_UPDATER}:sender/update.cmd`], { cwd: SRC, encoding: 'utf8' });
  if (old.status !== 0) return t.skip('ไม่มีประวัติ git');
  const text = crlf(old.stdout);
  const pos = text.indexOf('\r\n', text.indexOf('merge -q --ff-only')) + 2;
  assert.strictEqual(crlf(fs.readFileSync(path.join(SRC, 'sender/update.cmd'), 'utf8')).slice(pos), 'node sender\\update.js & exit /b\r\n');
});

/** อัปเดตจากเวอร์ชันที่ รพ. ใช้อยู่จริง ผ่านสคริปต์เดิมของเวอร์ชันนั้น แล้วต้องเริ่มส่งย้อนหลังได้ */
test('เครื่อง รพ. รุ่นปัจจุบันได้เวอร์ชันนี้ผ่านสคริปต์เดิม และส่งย้อนหลังตั้งแต่ 1 ต.ค. ครั้งเดียว', async (t) => {
  if (spawnSync('git', ['cat-file', '-e', `${OLD_UPDATER}^{commit}`], { cwd: SRC }).status !== 0) return t.skip('ไม่มีประวัติ git');
  const h = setup();
  fs.rmSync(h.origin, { recursive: true, force: true });
  git(h.base, 'clone', '-q', SRC, h.origin);
  git(h.origin, 'checkout', '-qB', 'main', OLD_UPDATER);
  fs.rmSync(h.hosp, { recursive: true, force: true });
  git(h.base, 'clone', '-q', h.origin, h.hosp);
  fakeModules(h.hosp);
  copyTree(h.origin);
  git(h.origin, 'add', '-A');
  git(h.origin, 'commit', '-qm', 'new', '--allow-empty');

  // API จำลอง (เครื่อง รพ. ไม่มี better-sqlite3 จึงรัน server จริงไม่ได้) การส่งซ้ำแล้วแทนที่ทดสอบใน fiscal.test.js
  const saved = [];
  const server = http.createServer((req, res) => {
    const body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      if (!req.url.startsWith('/api/his/')) return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<!DOCTYPE html><pre>Cannot GET</pre>');
      if (!req.url.endsWith('/save-service-time')) return res.end(JSON.stringify({ status: 200, token: 't' }));
      const rows = JSON.parse(zlib.gunzipSync(Buffer.concat(body))).data;
      saved.push(...rows.map((v) => v.vn));
      return res.end(JSON.stringify({ result: { rows: rows.map((v) => ({ status: 200, vn: v.vn })) } }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  fs.writeFileSync(h.p('sender/.env'), `API_URL=http://127.0.0.1:${server.address().port}/api/his\nAPI_KEY=k\nSECRET_KEY=s\nHOSPCODE=10001\n`);
  fs.mkdirSync(h.p('logs'));
  if (WIN) fs.writeFileSync(h.p('send-opd.bat'), `@echo off\r\ncd /d ${h.hosp}\r\n"${process.execPath}" sender\\send.js %* >> ${h.p('logs', 'send.log')} 2>&1\r\n`);
  // ตั้งนาฬิกาของตัวส่งเป็นตี 2 ครึ่ง ของ 25 ธ.ค. 2569
  const clock = path.join(h.base, 'clock.js');
  fs.writeFileSync(clock, `const d = Date.parse('2026-12-25T02:30:00+07:00') - Date.now(); const now = Date.now; Date.now = () => now() + d;
    const D = Date; global.Date = class extends D { constructor(...a) { a.length ? super(...a) : super(D.now()); } };
    const st = global.setTimeout; global.setTimeout = (f, ms, ...a) => st(f, ms === 1000 ? 0 : ms, ...a);`);
  // server อยู่ใน process นี้ จึงต้องเรียกแบบไม่บล็อก
  const run = (cmd, args) => new Promise((ok) => {
    const c = spawn(cmd, args, { cwd: h.hosp, env: { ...process.env, NODE: process.execPath, NODE_OPTIONS: `--require=${clock.replace(/\\/g, '/')}` } });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (code) => ok({ code, out }));
  });
  const update = () => (WIN ? run('cmd', ['/c', h.p('sender', 'update.cmd')]) : run('/bin/bash', [h.p('sender', 'update.sh')]));

  let r = await update();
  assert.strictEqual(git(h.hosp, 'rev-parse', 'HEAD'), git(h.origin, 'rev-parse', 'HEAD'), r.out);
  // Windows: cmd อ่านไฟล์ใหม่ต่อและส่งย้อนหลังในคืนแรก · Linux: bash ยังใช้ไฟล์เดิมจนจบ เริ่มรอบถัดไป
  if (!WIN) r = await update();
  assert.strictEqual(r.code, 0, r.out);
  const sendLog = () => (fs.existsSync(h.p('logs/send.log')) ? h.read('logs/send.log') : '');
  assert.match(sendLog(), /ส่งย้อนหลังครบแล้ว 85 วัน \(2026-10-01 ถึง 2026-12-24\) รวม 170 visit/, `${r.out}\n${sendLog()}`);
  assert.strictEqual(saved.length, 170);
  assert.strictEqual(new Set(saved).size, 170);

  const before = sendLog().length;
  r = await update();
  assert.match(r.out, /เป็นเวอร์ชันล่าสุดแล้ว/);
  assert.strictEqual(sendLog().length, before); // คืนถัดไปไม่ส่งย้อนหลังอีก
  r = await run(process.execPath, [h.p('sender', 'send.js')]); // รอบปกติส่งเฉพาะวันนี้
  assert.match(r.out, /^2026-12-25: ส่ง 2 visit สำเร็จ 2 ผิดพลาด 0\s*$/);
  assert.strictEqual(saved.length, 172);

  fs.writeFileSync(h.p('sender/.env'), h.read('sender/.env').replace('/api/his', '/api/hi'));
  assert.match((await run(process.execPath, [h.p('sender', 'send.js')])).out, /ตรวจ API_URL ใน sender\/\.env/);
});

test('ฐานข้อมูลไม่ตอบ: รอบที่ค้างจบเองและปลดล็อก รอบถัดไปจึงส่งต่อได้', () => {
  const h = setup();
  const mod = h.p('node_modules/mysql2/promise.js');
  fs.writeFileSync(mod, "exports.createConnection = async () => ({ end: async () => {}, query: async () => [[]], execute: () => new Promise(() => {}) });");
  const http = h.p('fetch.js');
  fs.writeFileSync(http, "global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) });");
  fs.writeFileSync(h.p('sender/.env'), 'API_URL=http://x/api/his\nHOSPCODE=10001\nAUTO_UPDATE=0\n');
  const r = sh(h.hosp, process.execPath, ['-r', http, h.p('sender/send.js'), '--backfill'], { SEND_STALL_MIN: '0.01' });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /หยุดรอบนี้: ฐานข้อมูลหรือปลายทางไม่ตอบ/);
  assert.ok(!fs.existsSync(h.p('sender/.state/backfill.lock')));
});

test('อัปเดต 02:30 ที่ถูกข้ามขณะส่งย้อนหลัง จะทำต่อเมื่อรอบนั้นจบ แม้จบหลัง 06:00', () => {
  const h = setup();
  h.release();
  const lock = h.p('sender/.state/backfill.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(h.p('sender/.state/update-check'), '');
  fs.writeFileSync(lock, '1');
  assert.match(h.run().out, /จะอัปเดตเมื่อรอบนั้นส่งเสร็จ/);
  const { updateDue } = require('../sender/backfill');
  assert.strictEqual(updateDue(Date.parse('2026-12-29T01:00:00+07:00'), path.dirname(lock)), true); // เวลาเริ่มรอบ
  fs.rmSync(lock);
  assert.strictEqual(h.run().code, 0);
  h.synced();
});
