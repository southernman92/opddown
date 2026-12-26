'use strict';
/** ส่วนที่ send.js และ cancer.js ใช้ร่วมกัน */
const fs = require('fs');
const zlib = require('zlib');

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

async function api(url, opts, hint = 'ตรวจ API_URL ใน sender/.env ต้องลงท้ายด้วย /api/his') {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    if (/^\s*</.test(text) && (res.ok || res.status === 404)) {
      throw new Error(`${res.status} ปลายทางตอบเป็นหน้าเว็บ ไม่ใช่ API ${hint} (ตอนนี้เรียก ${url})`);
    }
    body = { status: res.status, message: text.slice(0, 300) };
  }
  if (!res.ok) throw new Error(`${res.status} ${body.message || ''}`.trim());
  return body;
}

async function postJson(url, headers, payload, hint) {
  return api(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: zlib.gzipSync(Buffer.from(JSON.stringify(payload))),
  }, hint);
}

function describeError(e) {
  // fetch failed ของ Node ซ่อนสาเหตุจริงไว้ใน e.cause (DNS, certificate, timeout, proxy)
  const c = e && e.cause;
  if (!c) return e.message;
  const code = c.code || (c.errors && c.errors[0] && c.errors[0].code) || '';
  let hint = '';
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) hint = ' → DNS หาชื่อเซิร์ฟเวอร์ไม่เจอ ตรวจ DNS ของเครื่อง';
  else if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|ENETUNREACH/.test(code)) hint = ' → เชื่อมต่อพอร์ต 443 ไม่ได้ ตรวจ firewall / proxy ของ รพ.';
  else if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) hint = ' → ตรวจใบรับรอง SSL ไม่ผ่าน (มักเกิดเมื่อ รพ. มีอุปกรณ์ตรวจ HTTPS) ลองตั้ง NODE_OPTIONS=--use-system-ca';
  return `${e.message}: ${code || c.message}${hint}`;
}

module.exports = { loadEnv, api, postJson, describeError };
