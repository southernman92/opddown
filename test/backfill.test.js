'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inWindow, openState, pendingDays, allowance, runBackfill, updateDue, applyScreen, RESEND } = require('../sender/backfill');

const at = (s) => Date.parse(`${s}:00+07:00`);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'opd-bf-'));
const NIGHT = at('2026-12-25T01:00');
const quiet = { pause: 0, log: () => {} };

test('ช่วงเวลาส่งย้อนหลัง 20:00-06:00 เวลาไทย', () => {
  assert.deepStrictEqual(['19:59', '20:00', '01:00', '05:59', '06:00', '12:00'].map((t) => inWindow(at(`2026-12-24T${t}`))), [false, true, true, true, false, false]);
});

test('ส่งทุกวันตั้งแต่ 1 ต.ค. ถึงเมื่อวานครั้งเดียว แล้วไม่ส่งซ้ำอีก', async () => {
  const dir = tmp();
  const sent = [];
  const send = async (d) => { sent.push(d); return { ok: 5, fail: 0 }; };
  assert.strictEqual(await runBackfill(openState('a', NIGHT, dir), send, { ...quiet, now: () => NIGHT }), true);
  assert.strictEqual(sent.length, 85);
  assert.deepStrictEqual([sent[0], sent[84]], ['2026-10-01', '2026-12-24']);
  const later = openState('a', NIGHT + 86400000, dir);
  assert.deepStrictEqual(pendingDays(later), []);
  assert.strictEqual(allowance(later, NIGHT + 86400000), 0);
  assert.strictEqual(pendingDays(openState('b', NIGHT, dir)).length, 85); // เปลี่ยนปลายทาง = เริ่มใหม่
});

test('เครื่องที่ส่งรอบ 1 ธ.ค. ครบแล้ว ส่งเพิ่มเฉพาะ ต.ค.-พ.ย.', async () => {
  const dir = tmp();
  const done = Array.from({ length: 24 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  const old = { firstSeen: 1, to: '2026-12-24', done, visits: 48, completedAt: 'x', resend: RESEND };
  fs.writeFileSync(path.join(dir, 'backfill.json'), JSON.stringify({ 'a|2026-12-01': old, 'b|2026-12-01': old }));
  const days = pendingDays(openState('a', NIGHT, dir));
  assert.deepStrictEqual([days.length, days[0], days[60]], [61, '2026-10-01', '2026-11-30']);
  assert.strictEqual(pendingDays(openState('c', NIGHT, dir)).length, 85);
});

test('รุ่นที่หาจุดคัดกรองเองส่งย้อนหลังใหม่ครั้งเดียว และส่งใหม่อีกเมื่อจุดคัดกรองเปลี่ยน เริ่มจากวันล่าสุด', async () => {
  const dir = tmp();
  const key = 'a|2026-10-01';
  fs.writeFileSync(path.join(dir, 'backfill.json'), JSON.stringify({ [key]: { firstSeen: 1, to: '2026-12-20', done: ['2026-10-01'], visits: 9, completedAt: 'x' } }));
  const sent = [];
  const run = (st) => runBackfill(st, async (d) => { sent.push(d); return { ok: 1, fail: 0 }; }, { ...quiet, now: () => NIGHT });
  const st = openState('a', NIGHT, dir);
  assert.strictEqual(allowance(st, NIGHT), Infinity);
  assert.strictEqual(allowance(st, at('2026-12-25T09:00')), 0); // เวลาราชการยังไม่ส่ง
  assert.strictEqual(applyScreen(st, '002|auto|010', NIGHT), true);
  await run(st);
  assert.deepStrictEqual([sent.length, sent[0], sent[84]], [85, '2026-12-24', '2026-10-01']);
  const again = openState('a', NIGHT, dir);
  assert.strictEqual(applyScreen(again, '002|auto|010', NIGHT), false);
  assert.strictEqual(pendingDays(again).length, 0);
  assert.strictEqual(applyScreen(again, '002|central|011', NIGHT), true);
  assert.strictEqual(pendingDays(openState('a', NIGHT, dir)).length, 85);
});

test('หยุดกลางคัน / พ้นช่วงเวลา แล้วทำต่อเฉพาะวันที่เหลือ', async () => {
  const dir = tmp();
  let clock = NIGHT;
  const sent = [];
  const send = async (d) => {
    if (d === '2026-10-03' && sent.length < 5) throw new Error('หลุด');
    sent.push(d);
    if (sent.length === 5) clock = at('2026-12-25T06:00');
    return { ok: 1, fail: 0 };
  };
  await runBackfill(openState('a', NIGHT, dir), send, { ...quiet, now: () => clock });
  assert.deepStrictEqual(sent, ['2026-10-01', '2026-10-02', '2026-10-04', '2026-10-05', '2026-10-06']);
  clock = at('2026-12-26T01:00');
  await runBackfill(openState('a', clock, dir), send, { ...quiet, now: () => clock });
  assert.strictEqual(sent.length, 85);
  assert.strictEqual(new Set(sent).size, 85);
});

test('ผิดพลาดติดกัน 3 วันหยุดรอบนี้ และวันที่ปลายทางไม่รับเลยไม่นับว่าส่งแล้ว', async () => {
  const dir = tmp();
  let n = 0;
  const st = openState('a', NIGHT, dir);
  assert.strictEqual(await runBackfill(st, async () => { n++; return { ok: 0, fail: 9 }; }, { ...quiet, now: () => NIGHT }), false);
  assert.strictEqual(n, 3);
  assert.strictEqual(pendingDays(st).length, 85);
  assert.ok(!fs.existsSync(path.join(dir, 'backfill.lock')));
});

test('ไม่พบ visit เลยทุกวัน ไม่ถือว่าเสร็จ', async () => {
  const st = openState('a', NIGHT, tmp());
  await runBackfill(st, async () => ({ ok: 0, fail: 0 }), { ...quiet, now: () => NIGHT });
  assert.strictEqual(pendingDays(st).length, 85);
});

test('เวลาราชการไม่ส่ง แต่เครื่องที่ปิดกลางคืนเกิน 3 วันจะส่งรอบละ 1 วัน', async () => {
  const dir = tmp();
  const day = at('2026-12-24T09:00');
  assert.strictEqual(allowance(openState('a', day, dir), day), 0);
  const later = day + 4 * 86400000;
  const st = openState('a', later, dir);
  let n = 0;
  await runBackfill(st, async () => { n++; return { ok: 1, fail: 0 }; }, { ...quiet, now: () => later });
  assert.strictEqual(n, 1);
});

test('ไม่ส่งย้อนหลังซ้อนกันสองรอบ แต่ล็อกค้างเก่าถูกล้าง', async () => {
  const dir = tmp();
  const st = openState('a', NIGHT, dir);
  const lock = path.join(dir, 'backfill.lock');
  fs.writeFileSync(lock, '1');
  let n = 0;
  const send = async () => { n++; return { ok: 1, fail: 0 }; };
  await runBackfill(st, send, { ...quiet, now: () => NIGHT });
  assert.strictEqual(n, 0);
  fs.utimesSync(lock, new Date(Date.now() - 7200000), new Date(Date.now() - 7200000));
  await runBackfill(st, send, { ...quiet, now: () => NIGHT });
  assert.strictEqual(n, 85);
});

test('ตรวจอัปเดตเองเมื่อไม่มีงาน 02:30', () => {
  const dir = tmp();
  assert.strictEqual(updateDue(at('2026-12-24T10:00'), dir), false);
  const f = path.join(dir, 'update-check');
  const seen = at('2026-12-24T10:00');
  fs.utimesSync(f, new Date(seen), new Date(seen));
  assert.strictEqual(updateDue(at('2026-12-24T20:00'), dir), false);
  assert.strictEqual(updateDue(at('2026-12-25T10:30'), dir), false);
  assert.strictEqual(updateDue(at('2026-12-25T20:00'), dir), true);
  assert.strictEqual(updateDue(at('2026-12-28T10:30'), dir), true);
});
