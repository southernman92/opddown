#!/usr/bin/env node
'use strict';
/**
 * สร้างข้อมูลตัวอย่าง (DEMO) สำหรับทดลอง Dashboard
 * - โรงพยาบาลสังกัด สป.สธ. จังหวัดตรัง 10 แห่ง (ใช้รหัสสมมติ 999xx — ให้แก้เป็นรหัส 5 หลักจริงในหน้า "จัดการโรงพยาบาล")
 * - ข้อมูล visit สุ่มย้อนหลัง N วัน (ค่าเริ่มต้น 14 วัน)
 *
 * ใช้: node scripts/seed-demo.js [days]
 */
const { openDb } = require('../src/db');
const { makeStore } = require('../src/service');
const { formatTime, parseTime } = require('../src/calc');

const HOSPITALS = [
  ['99901', 'โรงพยาบาลตรัง (DEMO)', 'เมืองตรัง', 1.6],
  ['99902', 'โรงพยาบาลกันตัง (DEMO)', 'กันตัง', 1.2],
  ['99903', 'โรงพยาบาลย่านตาขาว (DEMO)', 'ย่านตาขาว', 1.0],
  ['99904', 'โรงพยาบาลปะเหลียน (DEMO)', 'ปะเหลียน', 0.9],
  ['99905', 'โรงพยาบาลสิเกา (DEMO)', 'สิเกา', 0.85],
  ['99906', 'โรงพยาบาลห้วยยอด (DEMO)', 'ห้วยยอด', 1.1],
  ['99907', 'โรงพยาบาลวังวิเศษ (DEMO)', 'วังวิเศษ', 0.8],
  ['99908', 'โรงพยาบาลนาโยง (DEMO)', 'นาโยง', 0.75],
  ['99909', 'โรงพยาบาลรัษฎา (DEMO)', 'รัษฎา', 0.7],
  ['99910', 'โรงพยาบาลหาดสำราญเฉลิมพระเกียรติ (DEMO)', 'หาดสำราญ', 0.6],
];
const CLINICS = [
  ['001', 'อายุรกรรม', '01'],
  ['002', 'ศัลยกรรม', '02'],
  ['003', 'กุมารเวชกรรม', '04'],
  ['004', 'NCD คลินิก', '01'],
  ['005', 'ทันตกรรม', '10'],
  ['006', 'แพทย์แผนไทย', '11'],
  ['010', 'ER อุบัติเหตุฉุกเฉิน', '99'],
];

// mulberry32 PRNG (ผลลัพธ์ซ้ำได้ทุกครั้ง)
let seed = 20261219;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const randn = (mean, sd) => {
  const u = 1 - rand();
  const v = rand();
  return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};
const mins = (m) => Math.max(1, Math.round(m)) * 60000;

/** ผู้ป่วย ER ตลอด 24 ชั่วโมง (บางรายไม่ระบุ triage หรือไม่มีเวลาบางขั้นตอน เหมือนข้อมูลจริง) */
function erVisits(hospcode, date, n, load) {
  return Array.from({ length: n }, (_, i) => {
    const vn = `${date.replace(/-/g, '').slice(2)}E${String(i + 1).padStart(3, '0')}`;
    const triage = pick(['1', '2', '3', '3', '4', '4', '5', 'N', 'N']);
    const arrive = parseTime(`${date} 00:00:00`) + Math.floor((rand() < 0.3 ? rand() * 24 : Math.min(23.9, Math.max(0, randn(13, 5)))) * 60) * 60000;
    const stamps = [];
    const stage = (code, s, len, extra = {}) => {
      stamps.push({ stage_code: code, time_start: formatTime(s), time_end: formatTime(s + mins(len)), ...extra });
      return s + mins(len);
    };
    let t = arrive + mins(randn(4, 2));
    if (rand() < 0.6) t = stage('SCR', t, randn(4, 1));
    t += mins((triage === 'N' ? 15 : Number(triage) * 6) * load * (0.5 + rand()));
    if (rand() < 0.85) {
      const s = t;
      let e = s + mins(randn(12, 5));
      if (rand() < 0.45) e = stage('LAB', s + 5 * 60000, randn(45, 12) * load) + mins(5);
      if (rand() < 0.25) e = Math.max(e, stage('XRAY', s + 5 * 60000, randn(25, 8)) + mins(5));
      t = stage('PE', s, (e - s) / 60000, { reference_type: 'DR', reference_code: `ว.${hospcode.slice(-2)}E${Math.floor(rand() * 3)}` });
      if (rand() < 0.7) t = stage('DRUG', t + mins(5), randn(20, 8) * load, { reference_type: 'AREA', reference_code: 'RX-ER' });
    }
    return {
      hospcode, vn, visit_date: date, triage_level: triage, service_type: '1', clinic_code: '010', clinic_type: 'E',
      time_arrival: formatTime(arrive), time_regis: formatTime(arrive + 2 * 60000), time_finished: formatTime(Math.max(t, arrive + 2 * 60000)),
      result_code: rand() < 0.15 ? '2' : '1', data_source: 'DEMO', opd_visit_timestamp: stamps, diagnosis_opd: [],
    };
  });
}

function main() {
  const days = Number(process.argv[2] || 14);
  const db = openDb();
  const store = makeStore(db);
  const insH = db.prepare('INSERT OR IGNORE INTO hospital (hospcode, hospname, district, hosp_type) VALUES (?,?,?,?)');
  const insC = db.prepare('INSERT OR REPLACE INTO lib_opd_clinic (hospcode, clinic_code, clinic_name, standard_code) VALUES (?,?,?,?)');
  for (const [code, name, district] of HOSPITALS) {
    insH.run(code, name, district, code === '99901' ? 'A' : 'F');
    for (const c of CLINICS) insC.run(code, ...c);
  }

  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  let total = 0;
  for (let d = days - 1; d >= 0; d--) {
    const date = new Date(parseTime(today) - d * 86400000 + 7 * 3600000).toISOString().slice(0, 10);
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    for (const [hospcode, , , load] of HOSPITALS) {
      const n = Math.round((hospcode === '99901' ? 160 : 60) * (0.8 + rand() * 0.4));
      const data = [];
      for (let i = 0; i < n; i++) {
        const vn = `${date.replace(/-/g, '').slice(2)}${String(i + 1).padStart(4, '0')}`;
        const clinic = pick(CLINICS.slice(0, 6));
        const service_type = rand() < 0.35 ? '2' : rand() < 0.04 ? '5' : '1';
        const register_type = rand() < 0.3 ? '2' : rand() < 0.1 ? '3' : '1';
        const regHour = Math.min(15, Math.max(6.5, randn(8.6, 1.4)));
        let t = parseTime(`${date} 00:00:00`) + Math.round(regHour * 60) * 60000;
        const regis = t;
        const appt = service_type === '2' ? regis + mins(randn(30, 25)) : null;
        const stamps = [];
        const stage = (code, len, extra = {}) => {
          const s = t + mins(randn(8, 4) * load);
          const e = s + mins(len);
          stamps.push({ stage_code: code, time_start: formatTime(s), time_end: formatTime(e), ...extra });
          t = e;
        };
        if (service_type !== '5') stage('SCR', randn(8, 3), { reference_type: 'NURSE', reference_code: `N${1000 + Math.floor(rand() * 50)}` });
        if (service_type !== '5' && rand() < 0.4) stage('LAB', randn(55, 15) * load, { reference_type: 'ORDNO', reference_code: `L${vn}` });
        if (service_type !== '5' && rand() < 0.15) stage('XRAY', randn(30, 10) * load, { reference_type: 'ORDNO', reference_code: `X${vn}` });
        t += mins(randn(20, 10) * load); // รอพบแพทย์
        stage('PE', randn(9, 4), { reference_type: clinic[0] === '005' ? 'DENT' : 'DR', reference_code: `ว.${hospcode.slice(-2)}${clinic[0]}${Math.floor(rand() * (hospcode === '99901' ? 4 : 2))}` }); // แพทย์ประจำห้องตรวจ 2-4 คน
        if (rand() < 0.05) stage('CONS', randn(40, 15), { reference_type: 'DESVN', reference_code: `${vn}9` });
        stage('CASH', randn(4, 2));
        stage('DRUG', randn(18, 8) * load, { reference_type: 'AREA', reference_code: 'RX-OPD' });
        data.push({
          hospcode,
          vn,
          visit_date: date,
          prescription_no: `RX${vn}`,
          triage_level: pick(['3', '4', '4', '5', '5', '5']),
          service_type,
          register_type,
          clinic_code: clinic[0],
          clinic_type: regHour > 16 ? 'O' : 'G',
          time_appointment: appt ? formatTime(appt) : null,
          time_arrival: formatTime(regis - mins(randn(15, 10))),
          time_regis: formatTime(regis),
          time_finished: formatTime(t + 60000),
          result_code: rand() < 0.03 ? '2' : '1',
          data_source: 'DEMO',
          opd_visit_timestamp: stamps,
          diagnosis_opd: [{ diagtype: 1, diagcode_type: 'WHO', diagcode: pick(['I10', 'E119', 'J00', 'K297', 'M545', 'K021']) }],
        });
      }
      data.push(...erVisits(hospcode, date, hospcode === '99901' ? 70 : 20, load));
      const rows = store.saveServiceTime(data, hospcode, '127.0.0.1');
      total += rows.filter((r) => r.status === 200).length;
    }
  }
  console.log(`สร้างข้อมูลตัวอย่าง ${total} visits ใน ${HOSPITALS.length} โรงพยาบาล (${days} วันย้อนหลัง)`);
}

main();
