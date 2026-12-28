'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { monthsBack, lastDay, validCid, ageAt, sampleDays, sumProbe, missingDiag, lowVolume, keyCheck, buildRows, plan, openState, run } = require('../sender/cancer');

const KEY = 'ab'.repeat(32);
const at = (s) => Date.parse(`${s}:00+07:00`);
const NIGHT = at('2026-12-26T01:00');
const DAY = at('2026-12-26T10:00');
const quiet = { pause: 0, log: () => {} };
const tmpState = (now = NIGHT) => openState('t', now, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cancer-')), 's.json'));

test('เลขบัตร อายุ และเดือน', () => {
  assert.strictEqual(validCid('1-1017-00230-70-8'), '1101700230708');
  assert.deepStrictEqual(['1101700230709', '1111111111119', '0000000000000', '', null, '110170023070'].map(validCid), [null, null, null, null, null, null]);
  assert.deepStrictEqual([ageAt('1970-12-27', '2026-12-26'), ageAt('1970-12-26', '2026-12-26'), ageAt(null, '2026-12-26'), ageAt('0000-00-00', '2026-12-26')], [55, 56, null, null]);
  assert.deepStrictEqual(monthsBack('2025-11', '2026-02'), ['2026-02', '2026-01', '2025-12', '2025-11']);
  assert.deepStrictEqual([lastDay('2028-02'), lastDay('2026-12')], ['2028-02-29', '2026-12-31']);
  assert.match(keyCheck(KEY), /^[0-9a-f]{16}$/);
});

test('ข้อมูลที่ส่งไม่มีชื่อ HN หรือเลขบัตร และรวมคนเดียวกันที่มีหลาย HN', () => {
  const input = {
    hospcode: '11111', key: KEY, detail: true,
    diags: [{ vn: 'v1', hn: '000123', code: 'c50.9', first_date: '2026-11-09', last_date: '2026-11-12', ipd: 0 }, { vn: 'v2', hn: '000999', code: 'C509', first_date: '2026-11-03' }, { vn: 'v3', hn: '000555', code: 'C20', first_date: '2026-11-04', ipd: 1 }, { vn: 'v3', hn: '000555', code: 'CXX', first_date: '2026-11-04' }],
    refers: [{ vn: 'v1' }],
    patients: [{ hn: '000123', cid: '1101700230708', sex: '2', birthday: '1970-01-01', district: '9206' }, { vn: 'v2', hn: '000999', cid: '1101700230708', sex: '2', birthday: '1970-01-01', district: '9206' }, { hn: '000555', cid: '', sex: 1, birthday: null, district: null }],
  };
  const rows = buildRows(input);
  assert.deepStrictEqual(rows.map(({ pid, ...r }) => r), [
    { code: 'C509', first_date: '2026-11-03', matchable: true, sex: '2', age: 56, district: '9206', last_date: '2026-11-12', ipd: false, referred: true },
    { code: 'C20', first_date: '2026-11-04', matchable: false, sex: '1', age: null, district: null, last_date: '2026-11-04', ipd: true, referred: false },
  ]);
  assert.ok(!/1101700230708|000123|000999|000555/.test(JSON.stringify(rows)));
  // รหัสลับของคนเดียวกันตรงกันทุก รพ. แต่คนที่ไม่มีเลขบัตรต้องไม่ถูกรวมกับ HN เดียวกันของ รพ. อื่น
  const other = buildRows({ ...input, hospcode: '22222' });
  assert.strictEqual(other[0].pid, rows[0].pid);
  assert.notStrictEqual(other[1].pid, rows[1].pid);
  // เดือนประวัติเดิมส่งเท่าที่จำเป็น
  assert.deepStrictEqual(Object.keys(buildRows({ ...input, detail: false })[0]).sort(), ['code', 'first_date', 'matchable', 'pid']);
});

test('แยกเดือนที่ไม่มีผู้ป่วยมะเร็ง ออกจากฐานข้อมูลที่ไม่มีรหัสวินิจฉัย', () => {
  const t = sumProbe([{ visits: 60, diags: '80', blank: '2', letters: 'JI' }, { visits: 40, diags: 30, blank: 0, letters: null }]);
  assert.deepStrictEqual(t, { visits: 100, diags: 110, blank: 2, letters: 'IJ' });
  assert.strictEqual(missingDiag(t), null);
  assert.match(missingDiag({ visits: 500, diags: 0, blank: 0 }), /500/);
  assert.match(missingDiag({ visits: 500, diags: 500, blank: 500 }), / 0 รายการ/);
  assert.strictEqual(missingDiag({ visits: 3, diags: 0, blank: 0 }), null); // น้อยเกินกว่าจะสรุป
});

test('เดือนที่รหัสวินิจฉัยหายไปบางส่วน (ตัวเลขผู้ป่วยในจริงของ รพ. หนึ่ง ปี 2569)', () => {
  const n = [1614, 1575, 1587, 1402, 1239, 1420, 93, 0, 5, 37, 7];
  const low = n.map((x, i) => Boolean(lowVolume('', x, [1500, 1450, 1550, 1480, 1520, 1500, ...n.slice(0, i)])));
  assert.deepStrictEqual(low, [false, false, false, false, false, false, true, true, true, true, true]);
  assert.strictEqual(lowVolume('', 0, [3, 5, 2]), null); // รพ. เล็กหรือไม่มีผู้ป่วยใน
  assert.strictEqual(lowVolume('', 0, []), null);
});

test('เดือนที่ข้อมูลขาดไม่หยุดเดือนอื่น และเมื่อครบแล้วส่งซ้ำ 12 เดือนสัปดาห์ละครั้ง', async () => {
  const st = tmpState();
  const months = monthsBack('2025-01', '2026-12');
  let sent = [];
  const bad = new Set(['2026-12', '2026-11', '2026-10', '2026-09']);
  const send = async (m) => {
    if (bad.has(m)) throw Object.assign(new Error('ขาด'), { incomplete: true });
    sent.push(m);
    return 1;
  };
  const go = async (day) => { sent = []; await run(st, months, { refresh: true, history: Infinity }, send, { ...quiet, now: () => NIGHT + day * 86400000 }); return sent.length; };
  assert.strictEqual(await go(0), 20);
  assert.strictEqual(st.state.historyDone, false);
  bad.clear();
  assert.strictEqual(await go(1), 4); // เดือนที่เคยขาดส่งได้เอง
  assert.strictEqual(await go(2), 3);
  assert.strictEqual(await go(8), 12);
});

test('วันตัวอย่างเป็นวันพุธที่ 2 และ 3 ของเดือน', () => {
  assert.deepStrictEqual(sampleDays('2026-06'), ['2026-06-10', '2026-06-17']);
  assert.deepStrictEqual(sampleDays('2026-07'), ['2026-07-08', '2026-07-15']); // วันที่ 1 เป็นวันพุธ
  assert.deepStrictEqual(sampleDays('2026-02'), ['2026-02-11', '2026-02-18']);
});

test('รอบเวลา: กลางคืนทำเต็มที่ กลางวันทำเฉพาะเครื่องที่ปิดกลางคืนเกิน 3 วัน', () => {
  const fresh = { lastNight: DAY, refreshedAt: 0, historyDone: false };
  assert.strictEqual(plan(fresh, DAY, true), null);
  assert.deepStrictEqual(plan(fresh, NIGHT, true), { refresh: true, history: Infinity });
  assert.deepStrictEqual(plan({ ...fresh, lastNight: DAY - 80 * 3600000 }, DAY, true), { refresh: true, history: 1 });
  assert.strictEqual(plan({ lastNight: NIGHT, refreshedAt: NIGHT - 3600000, historyDone: true }, NIGHT, true), null);
});

test('ส่งเดือนล่าสุดก่อน แล้วไล่ประวัติจนครบ หยุดกลางคันแล้วทำต่อได้', async () => {
  const st = tmpState();
  const months = monthsBack('2026-01', '2026-12');
  const sent = [];
  let clock = NIGHT;
  const send = async (m, done) => { sent.push([m, done]); clock += 20 * 60000; return 1; };
  await run(st, months, { refresh: true, history: Infinity }, send, { ...quiet, now: () => clock });
  assert.deepStrictEqual(sent.map((s) => s[0]), ['2026-12', '2026-11', '2026-10', '2026-09']); // ครบเวลาที่กำหนด
  assert.strictEqual(st.state.historyDone, false);
  await run(st, months, { refresh: false, history: Infinity }, async (m, done) => { sent.push([m, done]); return 1; }, { ...quiet, now: () => NIGHT });
  assert.strictEqual(sent.length, 12);
  assert.deepStrictEqual(sent.filter((s) => s[1]), [['2026-01', true]]);
  assert.strictEqual(st.state.historyDone, true);
});

test('เดือนที่ส่งไม่สำเร็จไม่นับว่าส่งแล้ว และผิดติดกัน 3 เดือนหยุดรอบนี้', async () => {
  const st = tmpState();
  let n = 0;
  const ok = await run(st, monthsBack('2026-01', '2026-12'), { refresh: true, history: Infinity }, async () => { n++; throw new Error('หลุด'); }, { ...quiet, now: () => NIGHT });
  assert.deepStrictEqual([ok, n, st.state.done.length, st.state.refreshedAt], [false, 3, 0, 0]);
});

test('ไม่ตั้ง CANCER_API_URL = ไม่ทำอะไรเลย และไม่ยอมส่งผ่าน http', () => {
  const go = (env, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'sender', 'cancer.js'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CANCER_API_URL: '', ...env } });
  const off = go({}, '--auto');
  assert.deepStrictEqual([off.status, off.stdout, off.stderr], [0, '', '']);
  assert.match(go({ CANCER_API_URL: 'http://example.org', CANCER_API_KEY: 'a', CANCER_SECRET_KEY: 'b', CANCER_ID_KEY: KEY }).stderr, /https/);
});
