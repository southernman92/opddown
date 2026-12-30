'use strict';
/** คำอธิบายบนเว็บต้องตรงกับโค้ดคำนวณจริง และทุกปุ่ม ? ต้องมีคำอธิบาย */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EX, TOPICS } = require('../public/explain');
const { computeUsage, computeSteps, computeErSteps } = require('../src/calc');
const { quantile } = require('../src/dashboard');

const at = (t) => `2026-12-21 ${t}:00`;
const stamps = (v) => v.stages.map(([stage_code, , a, b]) => ({ stage_code, time_start: at(a), time_end: at(b) }));
const exampleOf = (key) => TOPICS[key].ex.join(' ');

test('ตัวอย่างผู้ป่วย 11 คน: เฉลี่ย มัธยฐาน P90 ร้อยละผ่านเป้าหมาย', () => {
  const p = EX.people;
  assert.strictEqual(p.reduce((a, b) => a + b, 0) / p.length, 110);
  assert.strictEqual(quantile(p, 0.5), 90);
  assert.strictEqual(quantile(p, 0.9), 200);
  assert.strictEqual(((p.filter((m) => m <= 120).length * 100) / p.length).toFixed(1), '72.7');
  for (const s of ['= 110 นาที', '= 90 นาที', '= 200 นาที']) assert.ok(exampleOf('d.avg').includes(s));
});

test('ตัวอย่าง visit OPD: เวลารวม รับบริการจริง และแต่ละขั้นตอน', () => {
  const v = { service_type: '1', clinic_type: 'G', time_regis: at(EX.opd.regis), time_finished: at(EX.opd.end) };
  const d = computeUsage(v, stamps(EX.opd)).minute_usage_detail;
  assert.deepStrictEqual([d.total, d.service, d.wait], [120, 60, 60]);
  assert.deepStrictEqual(d.stages, { SCR: 5, LAB: 30, XRAY: 20, PE: 10, DRUG: 5 });
  assert.deepStrictEqual(computeSteps(v, stamps(EX.opd)), { complete: true, total: 120, wait_scr: 20, scr: 5, wait_doc: 75, exam: 10, drug: 10, lab: 30, xray: 20 });
});

test('ตัวอย่างผู้ป่วยนัดที่มาก่อนเวลา นับจากเวลานัด', () => {
  const v = { service_type: '2', clinic_type: 'G', time_appointment: at('09:00'), time_regis: at('08:15'), time_finished: at('10:30') };
  assert.strictEqual(computeUsage(v, []).minute_usage, 90);
});

test('ตัวอย่าง visit ER', () => {
  const v = { clinic_type: 'E', time_arrival: at(EX.er.arrival), time_regis: at(EX.er.regis), time_finished: at(EX.er.end) };
  const { start, basis, ...s } = computeErSteps(v, stamps(EX.er));
  assert.ok(start && basis === 'arrival');
  assert.deepStrictEqual(s, { door: 15, exam: 65, leave: 20, total: 100, wait_scr: 6, wait_exam: 7, lab: 40, xray: null });
});

test('ทุกปุ่ม ? มีคำอธิบาย ทุกคำอธิบายมีปุ่ม และมีวิธีคิดกับตัวอย่างครบ', () => {
  const dir = path.join(__dirname, '..', 'public');
  const used = new Set();
  for (const f of ['index', 'dashboard', 'fiscal', 'er', 'quality', 'doctors'].flatMap((n) => [`${n}.html`, `${n}.js`])) {
    if (!fs.existsSync(path.join(dir, f))) continue;
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/['"]([dfeqh]\.[A-Za-z]+)['"]/g)) if (m[1] !== 'h.hospcode') used.add(m[1]);
  }
  assert.deepStrictEqual([...used].sort(), Object.keys(TOPICS).sort());
  for (const [k, t] of Object.entries(TOPICS)) assert.ok(t.title && t.what && t.how.length && t.ex.length, k);
  for (const f of ['index', 'fiscal', 'er', 'quality', 'doctors']) {
    for (const h of fs.readFileSync(path.join(dir, `${f}.html`), 'utf8').matchAll(/<h2[^>]*>/g)) assert.match(h[0], /data-topic=/, f);
  }
});
