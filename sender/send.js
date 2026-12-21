#!/usr/bin/env node
'use strict';
/**
 * โปรแกรมส่งข้อมูลระยะเวลารอคอย OPD จากฐานข้อมูล HIS (HOSxP XE V.4) ไปยัง API
 *  - ระบบจังหวัด (แอปนี้)        API_URL=http://<server>:3000/api/his
 *  - MOPH HIS Connect ส่วนกลาง  API_URL=https://nrefer.moph.go.th/api/his
 *
 * ใช้:
 *   node sender/send.js                       # ส่งข้อมูลวันนี้
 *   node sender/send.js --date 2026-12-18     # ส่งวันที่ระบุ
 *   node sender/send.js --days 7              # ส่งย้อนหลัง 7 วัน (รวมวันนี้)
 *   node sender/send.js --clinics             # ส่งทะเบียนห้องตรวจ (lib_opd_clinic) ด้วย
 *   node sender/send.js --dry-run             # แสดง JSON ไม่ส่งจริง
 *   node sender/send.js --check-doctors       # ตรวจจำนวนแพทย์ตาม provider_type_code (ไม่ส่งข้อมูล)
 *   node sender/send.js --version             # แสดงเวอร์ชัน (commit) ของ sender
 *
 * ตั้งค่าผ่าน environment หรือไฟล์ sender/.env (ดู sender/.env.example)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { parseSqlFile, buildPayload, chunkBySize } = require('./build');
const { gitVersion } = require('../src/version');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function parseArgs(argv) {
  const a = { days: 1, date: null, clinics: false, dryRun: false, checkDoctors: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--date') a.date = argv[++i];
    else if (argv[i] === '--days') a.days = Math.max(1, Number(argv[++i]) || 1);
    else if (argv[i] === '--clinics') a.clinics = true;
    else if (argv[i] === '--dry-run') a.dryRun = true;
    else if (argv[i] === '--check-doctors') a.checkDoctors = a.dryRun = true;
  }
  return a;
}

function dates({ date, days }) {
  const base = date ? new Date(`${date}T12:00:00+07:00`) : new Date();
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400000 + 7 * 3600000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { status: res.status, message: text.slice(0, 300) };
  }
  if (!res.ok) throw new Error(`${res.status} ${body.message || ''}`.trim());
  return body;
}

async function postJson(url, token, payload) {
  const raw = Buffer.from(JSON.stringify(payload));
  const gz = zlib.gzipSync(raw);
  return api(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: gz,
  });
}

async function main() {
  if (process.argv.includes('--version')) return console.log(gitVersion());
  loadEnv(path.join(__dirname, '.env'));
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const apiUrl = (env.API_URL || 'http://localhost:3000/api/his').replace(/\/$/, '');
  const sqlFile = env.HIS_SQL_FILE || path.join(__dirname, 'hosxp-xe4.sql');
  const queries = parseSqlFile(fs.readFileSync(sqlFile, 'utf8'));

  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: env.HIS_DB_HOST || '127.0.0.1',
    port: Number(env.HIS_DB_PORT || 3306),
    user: env.HIS_DB_USER,
    password: env.HIS_DB_PASSWORD,
    database: env.HIS_DB_NAME || 'hos',
    namedPlaceholders: true,
    dateStrings: true,
    charset: 'utf8mb4',
  });

  try {
    const hospcode = env.HOSPCODE || String((await conn.query(queries.hospcode))[0][0].hospcode);
    let token = null;
    if (!args.dryRun) {
      const login = await api(`${apiUrl}/login/api-key`, { headers: { api_key: env.API_KEY || '', secret_key: env.SECRET_KEY || '', 'x-sender-version': gitVersion() } });
      token = login.token;
    }
    try {
      if (args.clinics && queries.clinics) {
        const [rows] = await conn.query(queries.clinics);
        const data = rows.map((r) => ({ hospcode, clinic_code: String(r.clinic_code), clinic_name: String(r.clinic_name || r.clinic_code).slice(0, 50), standard_code: String(r.standard_code || '99').slice(0, 6) }));
        if (args.dryRun) console.log(JSON.stringify({ clinics: data }, null, 2));
        else {
          const r = await postJson(`${apiUrl}/service-time/save-clinic`, token, { data });
          const bad = r.result.rows.filter((x) => x.status !== 200);
          console.log(`ห้องตรวจ: ส่ง ${data.length} รายการ ผิดพลาด ${bad.length}`);
        }
      }
      const p = { screen_dep: env.HOSXP_SCREEN_DEPCODE || '002' };
      for (const d of dates(args)) {
        const q = { ...p, vstdate: d };
        if (args.checkDoctors) {
          const [rows] = await conn.execute(queries.check_doctors, q);
          console.log(`${d}: แพทย์ที่ตรวจ (ovst_service_time DOCTOR) แยกตาม provider_type_code — นับเป็นแพทย์เฉพาะ 01`);
          console.table(rows);
          continue;
        }
        const [visits] = await conn.execute(queries.visits, q);
        const [stamps] = await conn.execute(queries.stamps, q);
        const [diags] = await conn.execute(queries.diagnosis, q);
        const data = buildPayload(hospcode, visits, stamps, diags, env.DATA_SOURCE || 'HOSxP XE');
        if (args.dryRun) {
          console.log(JSON.stringify({ date: d, count: data.length, sample: data.slice(0, 3) }, null, 2));
          continue;
        }
        let ok = 0;
        let fail = 0;
        for (const chunk of chunkBySize(data)) {
          const r = await postJson(`${apiUrl}/service-time/save-service-time`, token, { data: chunk });
          for (const row of r.result.rows) {
            if (row.status === 200) ok++;
            else {
              fail++;
              if (fail <= 20) console.warn(`  [${d}] vn ${row.vn}: ${row.message}`);
            }
          }
        }
        console.log(`${d}: ส่ง ${data.length} visit สำเร็จ ${ok} ผิดพลาด ${fail}`);
      }
    } finally {
      if (token) await api(`${apiUrl}/login/token-expire`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    }
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('ส่งข้อมูลไม่สำเร็จ:', e.message);
  process.exit(1);
});
