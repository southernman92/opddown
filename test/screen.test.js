'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isScreenName, newStats, addDay, decide, planOf, remember, analysisDue, screenRows, codeList } = require('../sender/screen');

const D = '2026-12-21';
const names = { '002': 'เวชระเบียน', '010': 'จุดซักประวัติ OPD', '011': 'ห้องตรวจโรค 1', '020': 'ห้องยา', '030': 'คัดกรองมะเร็งปากมดลูก' };
/** n visit: แต่ละแผนกให้ [depcode, นาทีเริ่ม, นาทีเสร็จ | null, จำนวน visit] พบแพทย์ 09:00 */
function stats(n, deps, exams = n) {
  const s = newStats();
  const at = (m) => `${D} ${String(8 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
  const vns = Array.from({ length: n }, (_, i) => `v${i}`);
  const queue = deps.flatMap(([depcode, a, b, k = n]) => vns.slice(0, k).map((vn) => ({ vn, depcode, time_start: at(a), time_end: b === null ? null : at(b) })));
  addDay(s, vns, queue, vns.slice(0, exams).map((vn) => ({ vn, time_start: at(60) })));
  return s;
}
const run = (...a) => { const r = decide(stats(...a), '002', names); return [r.status, r.codes]; };

test('ชื่อแผนกที่ถือว่าเป็นจุดคัดกรอง', () => {
  for (const n of ['จุดคัดกรอง', 'ซักประวัติ OPD', 'งานซักประวัติพยาบาล', 'Screening', 'ซักประวัติ NCD']) assert.ok(isScreenName(n), n);
  for (const n of ['ห้องตรวจโรค 1', 'ห้องยา', 'คัดกรองมะเร็งเต้านม', 'คัดกรองเบาหวาน', 'คัดกรอง ER', 'ซักประวัติทันตกรรม', 'ห้องตรวจ/ซักประวัติ', 'เวชระเบียน', '', null]) assert.ok(!isScreenName(n), String(n));
});

test('เลือกจุดคัดกรองเฉพาะเมื่อมั่นใจ ไม่เลือกแผนกที่คิวมากที่สุด', () => {
  assert.deepStrictEqual(run(100, [['010', 5, 10, 60], ['011', 60, 70], ['020', 90, 95]]), ['auto', ['010']]);
  assert.deepStrictEqual(run(100, [['011', 5, 10], ['020', 90, 95]]), ['candidates', []]); // ไม่มีชื่อจุดคัดกรอง
  assert.deepStrictEqual(run(100, [['010', 5, 80]]), ['candidates', []]); // เสร็จหลังเริ่มพบแพทย์
  assert.deepStrictEqual(run(100, [['010', 5, 10]], 10), ['candidates', []]); // เทียบกับเวลาพบแพทย์ไม่ได้พอ
  assert.deepStrictEqual(run(100, [['010', 5, null]]), ['candidates', []]); // ไม่กดเสร็จ
  assert.deepStrictEqual(run(400, [['010', 5, 10, 40]]), ['candidates', []]); // ครอบคลุมน้อยเกินไป
  assert.deepStrictEqual(run(100, [['030', 5, 10]]), ['candidates', []]);
});

test('รหัสที่ตั้งไว้ใช้ได้ต้องไม่ถูกแทน และแยกกรณีไม่ใช้คิว / ไม่กดเสร็จ', () => {
  assert.deepStrictEqual(run(100, [['002', 5, 10, 50], ['010', 5, 10]]), ['configured', []]);
  assert.deepStrictEqual(run(100, [['002', 5, null], ['010', 5, 10]]), ['configured_no_time', []]);
  assert.deepStrictEqual(run(100, []), ['no_queue', []]);
  assert.deepStrictEqual(run(5, [['010', 5, 10]]), ['few_visits', []]);
});

test('ลำดับสิทธิ์: สสจ. เลือก > ตัวส่งหาเอง และรหัสที่หาเองไม่ถูกถอนเอง', () => {
  const st = remember({ auto: ['010'] }, { configured: '002', codes: [], status: 'candidates' }, 1);
  assert.deepStrictEqual(planOf(st, ''), { mode: 'auto', codes: ['010'] });
  assert.deepStrictEqual(planOf(st, undefined), { mode: 'auto', codes: ['010'] });
  assert.deepStrictEqual(planOf(st, '012, 011'), { mode: 'central', codes: ['011', '012'] });
  assert.deepStrictEqual(planOf(st, '-'), { mode: 'off', codes: [] });
  assert.deepStrictEqual(planOf({}, ''), { mode: 'none', codes: [] });
  assert.deepStrictEqual(codeList("010,0'1, ,010"), ['010']);
});

test('วิเคราะห์คืนละครั้ง และใหม่ทันทีเมื่อ รพ. แก้รหัส', () => {
  const t = (s) => Date.parse(`${s}:00+07:00`);
  const st = { at: t('2026-12-24T02:40'), configured: '002' };
  assert.strictEqual(analysisDue({}, '002', t('2026-12-24T10:00')), true);
  assert.strictEqual(analysisDue(st, '002', t('2026-12-24T10:00')), false);
  assert.strictEqual(analysisDue(st, '002', t('2026-12-25T00:00')), true);
  assert.strictEqual(analysisDue(st, '002', t('2026-12-25T10:00')), false);
  assert.strictEqual(analysisDue(st, '010', t('2026-12-24T10:00')), true);
});

test('เติมเวลาคัดกรองเฉพาะวันที่รหัสเดิมแทบไม่มีคิว ส่วนที่ สสจ. เลือกเติมได้ทุกวัน', async () => {
  let params = null;
  const conn = { execute: async (sql, q) => { params = q; return [[{ vn: '1', stage_code: 'SCR' }]]; } };
  const scr = Array.from({ length: 50 }, () => ({ stage_code: 'SCR' }));
  assert.strictEqual((await screenRows(conn, D, scr, { mode: 'auto', codes: ['010'] }, 100)).length, 0);
  assert.strictEqual(params, null);
  assert.strictEqual((await screenRows(conn, D, scr.slice(0, 1), { mode: 'auto', codes: ['010', '011'] }, 100)).length, 1);
  assert.deepStrictEqual(params, { vstdate: D, c0: '010', c1: '011' });
  assert.strictEqual((await screenRows(conn, D, scr, { mode: 'central', codes: ['010'] }, 100)).length, 1);
  assert.strictEqual((await screenRows(conn, D, [], { mode: 'none', codes: [] }, 100)).length, 0);
});
