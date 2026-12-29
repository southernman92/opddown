'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../src/db');
const { makeStore } = require('../src/service');
const { makeQuality } = require('../src/quality');
const { makeDashboard } = require('../src/dashboard');
const { buildPayload, drugSource, replaceStage } = require('../sender/build');

const D = '2026-12-21';
const at = (t) => t && `${D} ${t}:00`;
const row = (vn, stage_code, a, b) => ({ vn, stage_code, time_start: at(a), time_end: at(b) });
const care = (vn) => [row(vn, 'SCR', '08:05', '08:10'), { ...row(vn, 'PE', '08:30', '08:40'), reference_type: 'DR', reference_code: 'ว.1' }, row(vn, 'LAB', '08:15', '15:00')];

test('แหล่งเวลารับยา: ค่าเริ่มต้นคงเดิม และไม่ปนสองแหล่ง', () => {
  assert.deepStrictEqual([undefined, '', 'rx_stat', ' SERVICE_TIME ', 'service6'].map(drugSource), ['rx_stat', 'rx_stat', 'rx_stat', 'service_time', null]);
  const out = replaceStage([...care('a'), row('a', 'DRUG', '09:00', '09:05'), row('b', 'DRUG', '09:00', '09:05')], [row('a', 'DRUG', '09:10', '09:30')], 'DRUG');
  assert.deepStrictEqual(out.filter((t) => t.stage_code === 'DRUG'), [row('a', 'DRUG', '09:10', '09:30')]);
  assert.strictEqual(out.length, 4);
});

/** @param drug (i) => แถว DRUG ของ visit ที่ i หรือ null */
function setup(n, drug, report) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO hospital (hospcode, hospname) VALUES ('10001', 'รพ.ก')").run();
  if (report) db.prepare("INSERT INTO screen_report (hospcode, report) VALUES ('10001', ?)").run(JSON.stringify({ from: '2026-12-15', to: '2026-12-28', other: report }));
  const vns = Array.from({ length: n }, (_, i) => `v${i}`);
  const visits = vns.map((vn) => ({ vn, visit_date: D, time_regis: at('08:00'), clinic_code: '001', clinic_type: 'G', result_code: '1' }));
  const stamps = vns.flatMap((vn, i) => [...care(vn), ...(drug(i) ? [row(vn, 'DRUG', ...drug(i))] : [])]);
  const res = makeStore(db).saveServiceTime(buildPayload('10001', visits, stamps, vns.map((vn) => ({ vn, diagtype: 1, diagcode: 'I10' })), 'T', true), '10001', null);
  assert.ok(res.every((r) => r.status === 200));
  const q = makeQuality(db, { today: () => '2026-12-23' }).overview({ date_from: D, date_to: D });
  return { db, hints: q.by_hospital[0].hints, issues: Object.fromEntries(q.issues.map((i) => [i.code, i.visits])) };
}

test('ครบบางส่วน: บอกสัดส่วนบนหน้าคุณภาพข้อมูลและ Dashboard เวลาที่ไม่ครบไม่ถูกประมาณ', () => {
  const { db, hints, issues } = setup(200, (i) => (i < 60 ? ['08:50', '09:30'] : i < 160 ? ['08:50', null] : null));
  assert.strictEqual(issues.DRUG_no_end, 100);
  assert.strictEqual(hints.length, 1);
  assert.match(hints[0], /60 จาก 160 visit.*37\.5%/);
  const s = makeDashboard(db).summary({ date_from: D, date_to: D });
  const stage = Object.fromEntries(s.by_stage.map((x) => [x.stage_code, x]));
  assert.deepStrictEqual([stage.DRUG.visits, stage.DRUG.incomplete, stage.DRUG.avg, stage.PE.incomplete], [60, 100, 40, 0]);
  // เวลารวม: มีเวลารับยา = จบที่จ่ายยาเสร็จและไม่นับ outlab, ไม่ครบ = คิดแบบเดิม
  const usage = (vn) => db.prepare('SELECT minute_usage m FROM opd_visit WHERE vn = ?').get(vn).m;
  assert.deepStrictEqual([usage('v0'), usage('v100'), usage('v199')], [90, 420, 420]);
});

test('คำแนะนำแยกกรณี: ครบดี, ไม่ครบเลย, ไม่มีเลย และจำนวนที่ตัวส่งพบใน service_time', () => {
  assert.deepStrictEqual(setup(200, (i) => (i < 180 ? ['08:50', '09:30'] : ['08:50', null])).hints, []);
  assert.match(setup(200, () => ['08:50', null]).hints[0], /200 visit แต่ไม่มี visit ใดที่เวลารับยาครบ/);
  const none = (r) => setup(200, () => null, r).hints[0];
  assert.match(none(), /service6.*service16.*HOSXP_DRUG_SOURCE=service_time/);
  assert.doesNotMatch(none(), /ตัวส่งพบ/);
  assert.match(none([{ source: 'service_time.service6', visits: 1700 }]), /ตัวส่งพบ service6 1,700 visit และ service16 0 visit/);
  assert.match(none([{ source: 'service_time.service5', visits: 10 }]), /ไม่พบทั้งใน rx_stat และ service_time/);
});
