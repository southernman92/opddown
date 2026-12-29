#!/usr/bin/env node
'use strict';
/**
 * อัปเดต HISOPDDown sender ให้ตรงกับ main บน GitHub เสมอ (เรียกจาก update.cmd / update.sh ทุกคืน หรือรันเอง)
 *  - ไฟล์โปรแกรมที่ถูกแก้ในเครื่อง: สำรองไว้ที่ backup/ แล้วใช้ไฟล์มาตรฐาน ไม่หยุดอัปเดต
 *  - ถ้าแก้ sender/hosxp-xe4.sql ไว้จริง: ย้ายเป็น sender/local.sql แล้วตั้ง HIS_SQL_FILE ให้ ใช้ SQL เดิมของ รพ. ต่อ
 *  - ติดตั้งจาก zip: เปลี่ยนเป็น git ให้เอง
 *  - อัปเดตแล้วรันไม่ได้: ย้อนกลับเวอร์ชันเดิม
 *  - ไม่แตะค่าอื่นใน sender/.env และไม่แตะ send-opd.bat, logs/
 *
 * ไฟล์นี้ต้องทำงานได้ด้วยตัวเอง (ใช้เฉพาะโมดูลของ Node) เพราะดาวน์โหลดไฟล์เดียวไปซ่อมเครื่องรุ่นเก่าได้:
 *   curl.exe -fLO https://raw.githubusercontent.com/southernman92/opddown/main/sender/update.js
 *   node update.js
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = process.env.OPDDOWN_REPO || 'https://github.com/southernman92/opddown.git';
const ROOT = path.join(__dirname, '..');
const SQL = 'sender/hosxp-xe4.sql';
const WIN = process.platform === 'win32';
const at = (...p) => path.join(ROOT, ...p);
const stamp = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const log = (msg) => console.log(`${new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ')} [update] ${msg}`);

class Stop extends Error {}

const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', PATH: `${process.env.PATH || process.env.Path || ''}${path.delimiter}${path.dirname(process.execPath)}` };

function tryGit(...args) {
  const r = spawnSync('git', ['-c', 'safe.directory=*', '-c', 'core.quotepath=false', ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 180000, maxBuffer: 64 << 20 });
  if (r.error && r.error.code === 'ENOENT') throw new Stop('ไม่พบโปรแกรม git ติดตั้ง Git ก่อน (https://git-scm.com)');
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || (r.error && r.error.message) || '').trim() };
}

function git(...args) {
  const r = tryGit(...args);
  if (!r.ok) throw new Stop(`git ${args[0]} ไม่สำเร็จ: ${r.err.split('\n').slice(-2).join(' ')}`);
  return r.out;
}

const ageMs = (file) => (fs.existsSync(file) ? Date.now() - fs.statSync(file).mtimeMs : null);

/** ดึง main ล่าสุด คืน { old, target } โดย old = null เมื่อติดตั้งจาก zip */
function fetchLatest() {
  if (!fs.existsSync(at('.git'))) {
    log('ติดตั้งจาก zip: เปลี่ยนเป็น git เพื่อให้อัปเดตอัตโนมัติได้');
    git('init', '-q');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
  }
  // ไฟล์ล็อกที่ค้างจากเครื่องดับกลางคัน ทำให้ git ใช้ไม่ได้ตลอดไป
  const lockAge = ageMs(at('.git', 'index.lock'));
  if (lockAge !== null && lockAge > 3600000) fs.rmSync(at('.git', 'index.lock'), { force: true });
  if (!tryGit('remote', 'get-url', 'origin').ok) git('remote', 'add', 'origin', REPO);
  const f = tryGit('fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  if (!f.ok) throw new Stop(`ดึงข้อมูลจาก GitHub ไม่ได้ ตรวจอินเทอร์เน็ต / firewall (github.com:443): ${f.err.split('\n')[0]}`);
  const target = git('rev-parse', 'refs/remotes/origin/main');
  const head = tryGit('rev-parse', '-q', '--verify', 'HEAD^{commit}');
  if (!head.ok) {
    git('reset', '-q', target); // ตั้ง index ให้เทียบไฟล์ในเครื่องกับ main ได้ ยังไม่แตะไฟล์
    return { old: null, target };
  }
  if (!tryGit('merge-base', '--is-ancestor', 'HEAD', target).ok) {
    const branch = tryGit('symbolic-ref', '-q', '--short', 'HEAD').out;
    if (branch !== 'main') throw new Stop(`อยู่ที่ branch "${branch || 'detached'}" ซึ่งมี commit ที่ไม่อยู่ใน main (เครื่องพัฒนา?) ไม่อัปเดต`);
    git('branch', `local-backup-${stamp}`, 'HEAD');
    log(`มี commit ในเครื่อง เก็บไว้ที่ branch local-backup-${stamp}`);
  }
  return { old: head.out, target };
}

const blobOf = (file) => tryGit('hash-object', '--', file).out;

/** ไฟล์โปรแกรมที่ถูกแก้ในเครื่อง (ไม่นับไฟล์ที่ตรงกับเวอร์ชันใหม่อยู่แล้ว) */
function localEdits(target) {
  return git('diff', '--name-only', '-z', 'HEAD')
    .split('\0')
    .filter((f) => f && fs.existsSync(at(f)) && blobOf(f) !== tryGit('rev-parse', `${target}:${f}`).out);
}

function backup(files) {
  const dir = path.join('backup', `local-edits-${stamp}`);
  for (const f of files) {
    fs.mkdirSync(path.dirname(at(dir, f)), { recursive: true });
    fs.copyFileSync(at(f), at(dir, f));
  }
  log(`พบไฟล์ที่ถูกแก้ในเครื่อง สำรองไว้ที่ ${dir} แล้วใช้ไฟล์มาตรฐานแทน: ${files.join(', ')}`);
}

/** รพ. ที่แก้ SQL มาตรฐานโดยตรง: ย้ายเป็น local.sql ให้ใช้ต่อได้เหมือนเดิม */
function keepLocalSql(target) {
  // ไฟล์ที่ตรงกับเวอร์ชันเก่าใน git (เช่น zip รุ่นก่อน) หรือต่างแค่ช่องว่าง ไม่ใช่การแก้ของ รพ.
  const known = git('rev-list', '--objects', target, '--', SQL).split('\n').some((l) => l.startsWith(blobOf(SQL)));
  if (known || !git('diff', '-w', 'HEAD', '--', SQL)) return;
  const envFile = at('sender', '.env');
  const text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : null;
  const line = /^[ \t]*HIS_SQL_FILE[ \t]*=[ \t]*(.*?)[ \t]*\r?$/m;
  const current = process.env.HIS_SQL_FILE || ((text || '').match(line) || [])[1] || '';
  if (current && !/hosxp-xe4\.sql["']?$/.test(current)) return; // ใช้ SQL ไฟล์อื่นอยู่แล้ว
  const name = fs.existsSync(at('sender', 'local.sql')) ? `sender/local-${stamp}.sql` : 'sender/local.sql';
  fs.copyFileSync(at(SQL), at(name));
  if (text === null) return log(`เก็บ SQL ที่แก้ไว้ที่ ${name} (ยังไม่มี sender/.env จึงยังไม่ได้ตั้ง HIS_SQL_FILE)`);
  const set = `HIS_SQL_FILE=${name}`;
  fs.copyFileSync(envFile, at('sender', '.state', `env-${stamp}`));
  fs.writeFileSync(envFile, line.test(text) ? text.replace(line, () => set) : `${text}${/\n$/.test(text) || !text ? '' : '\n'}${set}\n`);
  log(`SQL ที่ รพ. แก้ไว้ถูกย้ายเป็น ${name} และตั้ง ${set} ใน sender/.env แล้ว (ใช้ SQL เดิมต่อ)`);
}

/** library ที่ติดตั้งอยู่ตรงกับ package-lock.json หรือไม่ */
function depsOk() {
  try {
    const want = JSON.parse(fs.readFileSync(at('package-lock.json'), 'utf8')).packages;
    const have = JSON.parse(fs.readFileSync(at('node_modules', '.package-lock.json'), 'utf8')).packages;
    return fs.existsSync(at('node_modules', 'mysql2')) && Object.entries(want).every(([k, p]) => !k || p.dev || p.optional || p.devOptional || (have[k] && have[k].version === p.version));
  } catch {
    return false;
  }
}

/** npm ci ลบ node_modules ก่อนดาวน์โหลด จึงพักของเดิมไว้ ถ้าติดตั้งไม่สำเร็จจะได้ส่งข้อมูลต่อได้ */
function installDeps() {
  const cur = at('node_modules');
  const old = at('node_modules.old');
  if (fs.existsSync(cur)) {
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(cur, old);
  }
  log('ติดตั้ง library (npm ci)');
  const r = spawnSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: ROOT, env, shell: true, stdio: ['ignore', 'ignore', 'inherit'], timeout: 900000 });
  const ok = r.status === 0 && depsOk();
  if (!ok && fs.existsSync(old)) {
    fs.rmSync(cur, { recursive: true, force: true });
    fs.renameSync(old, cur);
  }
  fs.rmSync(old, { recursive: true, force: true });
  if (!ok) throw new Stop('npm ci ไม่สำเร็จ ตรวจว่าเครื่องออกไป registry.npmjs.org ได้');
}

function update() {
  const { old, target } = fetchLatest();
  const edits = localEdits(target);
  if (edits.length) {
    backup(edits);
    if (edits.includes(SQL)) keepLocalSql(target);
  }
  const short = (c) => c.slice(0, 7);
  git('reset', '-q', '--hard', target);
  try {
    if (!depsOk()) installDeps();
    const r = spawnSync(process.execPath, [at('sender', 'send.js'), '--version'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) throw new Stop(`เวอร์ชันใหม่รันไม่ได้: ${(r.stderr || '').trim().split('\n').slice(0, 5).join(' ')}`);
  } catch (e) {
    if (old && old !== target) {
      git('reset', '-q', '--hard', old);
      log(`ย้อนกลับเป็นเวอร์ชันเดิม ${short(old)}`);
    }
    throw e;
  }
  if (old === target) return log(`เป็นเวอร์ชันล่าสุดแล้ว (${short(target)})`);
  log(`อัปเดตแล้ว ${old ? short(old) : 'zip'} -> ${short(target)}`);
  if (old) for (const l of git('log', '--oneline', '--no-merges', '-20', `${old}..${target}`).split('\n').filter(Boolean)) log(`  + ${l}`);
}

/** ส่งย้อนหลังต่อทันทีถ้าอยู่ในช่วงกลางคืน ผ่านตัวรันเดิมของ รพ. (log และตัวแปรที่ตั้งไว้เหมือนรอบส่งปกติ) */
function startBackfill() {
  if (!fs.existsSync(at('sender', '.env'))) return;
  const opts = { cwd: ROOT, stdio: 'inherit', env: { ...env, NODE: process.execPath } };
  if (WIN && fs.existsSync(at('send-opd.bat'))) spawnSync('send-opd.bat --backfill-auto', { ...opts, shell: true });
  else if (WIN) spawnSync(process.execPath, [at('sender', 'send.js'), '--backfill-auto'], opts);
  else spawnSync('/bin/bash', [at('sender', 'run.sh'), '--backfill-auto'], opts);
}

try {
  const state = at('sender', '.state');
  fs.mkdirSync(state, { recursive: true });
  const busy = ageMs(path.join(state, 'backfill.lock'));
  if (busy !== null && busy < 1800000) {
    log('กำลังส่งข้อมูลย้อนหลังอยู่ จะอัปเดตเมื่อรอบนั้นส่งเสร็จ');
    fs.rmSync(path.join(state, 'update-check'), { force: true }); // ให้ send.js รอบนั้นเรียกอัปเดตต่อเองตอนจบ
  }
  else {
    fs.writeFileSync(path.join(state, 'update-check'), '');
    update();
    if (!process.argv.includes('--no-backfill')) startBackfill();
  }
} catch (e) {
  log(e instanceof Stop ? e.message : `ผิดพลาด: ${e.stack}`);
  process.exitCode = 1;
}
