'use strict';
/**
 * ส่งข้อมูลย้อนหลังอัตโนมัติ "ครั้งเดียว" ตั้งแต่ BACKFILL_FROM ถึงเมื่อวาน (ณ วันที่เริ่ม)
 *  - ทำงานต่อจากรอบส่งตามเวลาปกติ เฉพาะช่วง 20:00-06:00 เพื่อไม่รบกวน HIS ในเวลาบริการ
 *  - จำวันที่ส่งแล้วไว้ใน sender/.state/backfill.json หยุดกลางคันแล้วทำต่อได้ ครบแล้วไม่ส่งซ้ำอีก
 *  - เครื่องที่ปิดกลางคืนทุกวัน: หลัง 3 วันจะทยอยส่งรอบละ 1 วันในเวลาปกติแทน
 *
 * ขยายช่วงให้ทุก รพ.: เปลี่ยน BACKFILL_FROM แล้วปล่อยผ่านการอัปเดตอัตโนมัติ (วันที่เคยส่งแล้วไม่ส่งซ้ำ)
 */
const fs = require('fs');
const path = require('path');
const { backfillDates } = require('./build');

const BACKFILL_FROM = '2026-10-01'; // 1 ต.ค. 2569 (เริ่มปีงบ 2570)
const WINDOW = { start: 20, end: 6 }; // เวลาไทย
const HOUR = 3600000;
const PATIENCE = 72 * HOUR;
const LOCK_STALE = HOUR / 2;
// เปลี่ยนค่านี้ = ทุก รพ. ส่งย้อนหลังใหม่ทั้งช่วงหนึ่งครั้ง (กลางคืน) ใช้เมื่อรุ่นใหม่ทำให้ข้อมูลเดิมถูกต้องขึ้น
const RESEND = 'screen-1';
const STATE_DIR = path.join(__dirname, '.state');

const thai = (ms) => new Date(ms + 7 * HOUR);
const thaiDay = (ms) => thai(ms).toISOString().slice(0, 10);

function inWindow(ms) {
  const h = thai(ms).getUTCHours();
  return h >= WINDOW.start || h < WINDOW.end;
}

function ageOf(file, now) {
  try {
    return now - fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** ความคืบหน้าแยกตามปลายทาง (target) เพื่อให้เริ่มใหม่เองเมื่อแก้ API_URL / HOSPCODE */
function openState(target, now, dir = STATE_DIR) {
  const file = path.join(dir, 'backfill.json');
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    /* ยังไม่มีไฟล์ หรือไฟล์เสีย: เริ่มใหม่ (ส่งซ้ำไม่เกิดข้อมูลซ้ำ) */
  }
  const key = `${target}|${BACKFILL_FROM}`;
  const entry = all[key] || { firstSeen: now, to: thaiDay(now - 24 * HOUR), done: [], visits: 0, completedAt: null };
  if (!all[key]) {
    // เปลี่ยนวันเริ่ม: นับวันที่ส่งไปแล้วในรอบก่อนของปลายทางเดียวกัน
    const before = Object.keys(all).filter((k) => k.startsWith(`${target}|`)).map((k) => all[k]);
    entry.done = [...new Set(before.flatMap((e) => e.done))].filter((d) => d >= BACKFILL_FROM).sort();
    entry.visits = before.reduce((n, e) => n + e.visits, 0);
    if (before.length && before.every((e) => e.resend === RESEND)) entry.resend = RESEND;
  }
  const save = () => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...all, [key]: entry }, null, 1));
    fs.renameSync(tmp, file);
  };
  const isNew = !all[key];
  const state = { entry, save, dir };
  if (entry.resend !== RESEND) {
    entry.resend = RESEND;
    if (entry.done.length) restart(state, now);
    else save();
  } else if (isNew) save();
  return state;
}

/** ส่งย้อนหลังใหม่ทั้งช่วง (ข้อมูลเดิมถูกแทนที่ ไม่ซ้ำ) เริ่มจากวันล่าสุดเพื่อให้ Dashboard ช่วงปัจจุบันถูกต้องก่อน */
function restart({ entry, save }, now) {
  Object.assign(entry, { firstSeen: now, to: thaiDay(now - 24 * HOUR), done: [], visits: 0, completedAt: null, newestFirst: true });
  save();
}

/** จุดคัดกรองที่ใช้เปลี่ยนไป (ตัวส่งพบเอง, สสจ. เลือก หรือแก้ sender/.env): ส่งย้อนหลังใหม่ด้วยรหัสใหม่ */
function applyScreen(state, key, now) {
  if (state.entry.screen === key) return false;
  const first = state.entry.screen === undefined;
  state.entry.screen = key;
  if (first && !state.entry.done.length) state.save();
  else restart(state, now);
  return true;
}

function pendingDays({ entry }) {
  if (entry.completedAt || entry.to < BACKFILL_FROM) return [];
  const done = new Set(entry.done);
  return backfillDates({ from: BACKFILL_FROM, to: entry.to }, entry.to).filter((d) => !done.has(d));
}

/** จำนวนวันที่ส่งได้ในรอบนี้ */
function allowance(state, now) {
  if (!pendingDays(state).length) return 0;
  if (inWindow(now)) return Infinity;
  return now - state.entry.firstSeen > PATIENCE ? 1 : 0;
}

/** กันสองรอบส่งย้อนหลังพร้อมกัน คืนฟังก์ชันปลดล็อก หรือ null ถ้ามีรอบอื่นทำอยู่ */
function acquireLock(dir = STATE_DIR) {
  const file = path.join(dir, 'backfill.lock');
  fs.mkdirSync(dir, { recursive: true });
  const age = ageOf(file, Date.now());
  if (age !== null && age > LOCK_STALE) fs.rmSync(file, { force: true });
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') return null;
    throw e;
  }
  return { touch: () => fs.writeFileSync(file, String(process.pid)), release: () => fs.rmSync(file, { force: true }) };
}

/** ปลดล็อกของ process นี้ก่อนจบแบบฉุกเฉิน */
function releaseOwnLock(dir = STATE_DIR) {
  const file = path.join(dir, 'backfill.lock');
  try {
    if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file, { force: true });
  } catch {
    /* ไม่มีล็อก */
  }
}

/**
 * @param sendDay async (วันที่) => { ok, fail }
 * @param force   ผู้ใช้สั่งเอง (--backfill): ไม่สนใจช่วงเวลา
 */
async function runBackfill(state, sendDay, { force = false, now = Date.now, pause = 1000, log = console.log, describe = (e) => e.message } = {}) {
  const { entry, save, dir } = state;
  const days = pendingDays(state);
  if (entry.newestFirst) days.reverse();
  if (!days.length) {
    if (force) log(`ส่งย้อนหลังตั้งแต่ ${BACKFILL_FROM} ครบแล้ว ไม่มีวันที่ค้าง`);
    return true;
  }
  const lock = acquireLock(dir);
  if (!lock) {
    log('ส่งย้อนหลัง: มีอีกรอบกำลังทำงานอยู่ ข้ามรอบนี้');
    return true;
  }
  let sent = 0;
  let failed = 0;
  let streak = 0;
  try {
    log(`ส่งย้อนหลังอัตโนมัติ: เหลือ ${days.length} วัน (เริ่มจาก ${days[0]} ถึง ${days[days.length - 1]})`);
    for (const d of days) {
      if (!force && sent >= allowance(state, now())) break;
      lock.touch();
      try {
        const r = await sendDay(d);
        if (r.fail && !r.ok) throw new Error('ปลายทางไม่รับข้อมูลเลยทั้งวัน ดูสาเหตุในบรรทัดก่อนหน้า');
        entry.done.push(d);
        entry.visits += r.ok;
        sent++;
        streak = 0;
        save();
      } catch (e) {
        failed++;
        streak++;
        log(`${d}: ส่งย้อนหลังไม่สำเร็จ จะลองใหม่รอบถัดไป: ${describe(e)}`);
        if (e.fatal || streak >= 3) break;
      }
      await new Promise((ok) => setTimeout(ok, pause)); // เว้นจังหวะ ลดภาระฐานข้อมูล HIS
    }
    const left = pendingDays(state).length;
    if (left) log(`ส่งย้อนหลัง: รอบนี้ได้ ${sent} วัน เหลือ ${left} วัน จะทำต่อเองรอบถัดไป`);
    else if (!entry.visits) {
      // ไม่มี visit เลยทุกวัน มักเกิดจากชี้ฐานข้อมูลผิดหรือเป็นสำเนาเก่า จึงไม่ถือว่าเสร็จ
      entry.done = [];
      save();
      log('ส่งย้อนหลัง: ไม่พบ visit เลยทุกวัน ตรวจ HIS_DB_HOST / HIS_DB_NAME ใน sender/.env');
    } else {
      entry.completedAt = new Date(now()).toISOString();
      save();
      log(`ส่งย้อนหลังครบแล้ว ${entry.done.length} วัน (${BACKFILL_FROM} ถึง ${entry.to}) รวม ${entry.visits} visit`);
    }
  } finally {
    lock.release();
  }
  return failed === 0;
}

const REFRESH_DAYS = 30;

/**
 * ส่ง 30 วันล่าสุดซ้ำคืนละครั้ง เพื่อให้รายการที่ รพ. แก้ไขใน HIS ภายหลัง (เวลาที่ขาด, รหัสวินิจฉัยที่ลงช้า) เข้าระบบเอง
 * ทำเฉพาะช่วง 20:00-06:00 หลังส่งย้อนหลังครั้งแรกครบแล้ว หยุดเมื่อพ้นช่วงเวลา และเริ่มรอบใหม่ในคืนถัดไป
 */
async function runRefresh(sendDay, { now = Date.now, dir = STATE_DIR, pause = 1000, log = console.log, describe = (e) => e.message } = {}) {
  const file = path.join(dir, 'refresh');
  const age = ageOf(file, now());
  if (!inWindow(now()) || (age !== null && age < 20 * HOUR)) return true;
  const lock = acquireLock(dir);
  if (!lock) return true;
  let sent = 0;
  let failed = 0;
  try {
    // ไล่จากวันล่าสุดย้อนไป เผื่อหมดช่วงเวลาก่อนครบ
    for (let i = 1; i <= REFRESH_DAYS && inWindow(now()); i++) {
      const d = thaiDay(now() - i * 24 * HOUR);
      if (d < BACKFILL_FROM) break;
      lock.touch();
      try {
        await sendDay(d);
        sent++;
      } catch (e) {
        failed++;
        log(`${d}: ส่งซ้ำไม่สำเร็จ: ${describe(e)}`);
        if (e.fatal || failed >= 3) break;
      }
      await new Promise((ok) => setTimeout(ok, pause));
    }
    if (sent) fs.writeFileSync(file, '');
    log(`ส่งซ้ำ ${REFRESH_DAYS} วันล่าสุดเพื่อรับรายการที่แก้ไข: สำเร็จ ${sent} วัน ผิดพลาด ${failed} วัน`);
  } finally {
    lock.release();
  }
  return failed === 0;
}

/** ไม่ได้ตรวจอัปเดตนานเกินไปหรือยัง (เผื่อ รพ. ที่ไม่ได้ตั้งงาน 02:30 หรือเครื่องปิดตอนนั้น) */
function updateDue(now, dir = STATE_DIR) {
  const file = path.join(dir, 'update-check');
  const age = ageOf(file, now);
  if (age === null && !inWindow(now)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, '');
    return false;
  }
  return age === null || age > (inWindow(now) ? 20 * HOUR : PATIENCE);
}

module.exports = { BACKFILL_FROM, STATE_DIR, RESEND, applyScreen, inWindow, acquireLock, openState, pendingDays, allowance, runBackfill, runRefresh, releaseOwnLock, updateDue };
