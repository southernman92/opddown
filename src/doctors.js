'use strict';
/**
 * รายงานจำนวนแพทย์ตรวจรายชั่วโมง ราย รพ. รายวัน ในแต่ละเดือน แยกในเวลา/นอกเวลาราชการ
 *  - ใช้กฎนับเดียวกับกราฟรายชั่วโมงบน Dashboard (doctorLoad): stage PE ที่ reference_type = DR (provider type 01)
 *    แยกคนด้วย reference_code และนับในทุกช่วงที่เวลาตรวจคาบเกี่ยว
 *  - ในเวลาราชการ = จันทร์-ศุกร์ที่ไม่ใช่วันหยุดราชการ 08:30-16:29 จึงแบ่งชั่วโมง 08 และ 16 เป็นช่วงละ 30 นาที
 *  - แพทย์คนเดียวอยู่ได้หลายช่วง จึงห้ามบวกข้ามช่วงเป็นจำนวนคน จำนวนคนต่อวัน/เดือนนับไม่ซ้ำแยกต่างหาก
 */
const { formatTime, parseTime } = require('./calc');
const { makeHolidays } = require('./holidays');

const OFFICE_START = 8 * 60 + 30;
const OFFICE_END = 16 * 60 + 30;
const LONG_EXAM = 4 * 60;
const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const r1 = (n) => Math.round(n * 10) / 10;

/** ช่วงเวลาในหนึ่งวัน (นาทีเริ่ม, นาทีสิ้นสุดแบบรวม) */
const SLOTS = [];
for (let h = 0; h < 24; h++) {
  const cuts = [h * 60, ...[OFFICE_START, OFFICE_END].filter((c) => c > h * 60 && c < h * 60 + 60), h * 60 + 60];
  for (let i = 0; i + 1 < cuts.length; i++) {
    SLOTS.push({ label: hm(cuts[i]), from: cuts[i], to: cuts[i + 1] - 1, hours: (cuts[i + 1] - cuts[i]) / 60, office: cuts[i] >= OFFICE_START && cuts[i] < OFFICE_END });
  }
}
const OFFICE_HOURS = (OFFICE_END - OFFICE_START) / 60;
const SCOPES = { all: '', opd: " AND v.clinic_type <> 'E'", er: " AND v.clinic_type = 'E'" };

const send = (args) => `node sender/send.js ${args}`;
const RECORD = 'เวลาพบแพทย์มาจาก ovst_service_time (DOCTOR) หรือ service_time (service5 = เริ่มตรวจ, service12 = ตรวจเสร็จ)';

/**
 * เหตุที่ไม่พบจำนวนแพทย์ เท่าที่ข้อมูลบนเซิร์ฟเวอร์บอกได้ และวิธีแก้  คืน null ถ้าพบแพทย์
 * สิ่งที่เซิร์ฟเวอร์เห็นไม่ได้ จะบอกว่ายังไม่ทราบ และให้คำสั่งตรวจที่ รพ.
 * steps: { text, cmd? }  คำสั่งรันจากโฟลเดอร์หลักของตัวส่ง
 */
function diagnose(s) {
  if (s.doctors) return null;
  const resend = { text: `แก้แล้ว ตัวส่งจะส่ง 30 วันล่าสุดซ้ำให้เองในคืนถัดไป ถ้าต้องการทันทีหรือเกิน 30 วัน ให้สั่งส่งใหม่`, cmd: send(`--from ${s.from} --to ${s.to}`) };
  const day = `--date ${s.sample || s.to}`;
  const update = { text: 'อัปเดตตัวส่งก่อน (คู่มือตัวส่งหัวข้อ 4.9 / 5.8 ถ้าอัปเดตไม่ผ่านทำหัวข้อ 4.10)' };
  const out = (code, title, steps) => ({ code, title, steps });

  if (!s.visits) {
    if (s.rejects) {
      return out('rejected', `ส่งมาแล้วแต่ระบบไม่รับทั้งหมด (${s.rejects} visit)`, [
        { text: `ข้อความล่าสุดจากระบบ: ${s.reject_message}` },
        { text: 'ตรวจว่า HOSPCODE และ API_KEY ใน sender/.env เป็นของ รพ. นี้ และแก้ข้อมูลตามข้อความ รายการอยู่ที่หน้าคุณภาพข้อมูล' }, resend]);
    }
    if (!s.ever_sent) {
      if (!s.has_key) return out('no_key', 'ยังไม่ได้สร้าง API Key ให้ รพ. นี้ จึงส่งข้อมูลไม่ได้', [{ text: 'สสจ. สร้าง Key ที่หน้าจัดการโรงพยาบาล แล้วส่งให้ทีม IT ของ รพ.' }, { text: 'รพ. ติดตั้งตัวส่งตามคู่มือหัวข้อ 4 (Linux) หรือ 5 (Windows)' }]);
      return s.seen
        ? out('never_sent_login', 'ตัวส่งเข้าสู่ระบบได้แล้ว แต่ยังไม่เคยมี visit เข้าระบบ', [{ text: 'ตรวจว่าอ่าน visit จาก HOSxP ได้ (count ต้องมากกว่า 0) ถ้าเป็น 0 ให้ตรวจชื่อฐานข้อมูลและว่าไม่ใช่ฐานสำเนาเก่า', cmd: send(`--dry-run ${day}`) }, { text: 'ดูข้อความผิดพลาดใน logs/send.log' }])
        : out('never_sent', 'ยังไม่เคยส่งข้อมูล และตัวส่งยังไม่เคยเข้าสู่ระบบสำเร็จ', [
          { text: 'ตรวจว่าเครื่องตัวส่งเข้าถึงเซิร์ฟเวอร์ สสจ. ได้ ถ้า timeout หรือ refused ให้ฝ่ายเครือข่ายเปิดทางออกพอร์ต 443 (Windows พิมพ์ curl.exe แทน curl)', cmd: 'curl -I https://wait-opd.tro.moph.go.th' },
          { text: 'ถ้าเข้าถึงได้ ให้สั่งส่งแล้วดูข้อความ: 401 = API_KEY / SECRET_KEY ผิด, fetch failed = เครือข่ายหรือใบรับรอง (คู่มือตัวส่งหัวข้อ 6)', cmd: send('--clinics') }]);
    }
    return out('no_visits', `ไม่มีข้อมูลส่งเข้ามาในเดือนนี้ (visit ล่าสุดในระบบ ${s.last_visit})`, [
      { text: 'ตรวจว่าเครื่องตัวส่งเปิดอยู่ และ cron / Task Scheduler ยังทำงาน' },
      { text: 'สั่งส่งเองแล้วดูข้อความ: 401 = Key ผิดหรือถูกเปลี่ยน, timeout = เครือข่ายหรือฐานข้อมูล', cmd: send(day) }, resend]);
  }

  if (!s.pe_visits) {
    const q = s.pe_reasons;
    const known = q.none + q.no_start + q.no_end + q.reversed;
    const title = `มี ${s.visits.toLocaleString('en-US')} visit แต่ไม่มีเวลาพบแพทย์ที่ใช้ได้เลย`;
    if (!known) {
      return out('no_pe_unknown', `${title} (ยังไม่ทราบสาเหตุ เพราะข้อมูลมาจากตัวส่งรุ่นเดิมหรือ sender/local.sql เดิม)`, [
        update,
        { text: `ตรวจว่า HOSxP มีเวลาพบแพทย์หรือไม่ ${RECORD}`, cmd: send(`--check-schema ${day}`) },
        { text: 'ถ้าบรรทัด "ovst_service_time DOCTOR" และ "service_time มี service5+service12" เป็น 0 ทั้งคู่: HOSxP ไม่ได้บันทึก ต้องให้ห้องตรวจเรียกคิวและจบการตรวจใน HOSxP ถ้าใช้อยู่แล้วให้แจ้งผู้ดูแล HOSxP เปิดการบันทึก' },
        { text: 'ถ้าบรรทัดใดมากกว่า 0: ข้อมูลมีอยู่ ปัญหาอยู่ที่ตัวส่ง ให้ตรวจว่าไม่ได้ตั้ง HOSXP_PE_SOURCE หรือ HIS_SQL_FILE ใน sender/.env ค้างไว้ แล้วส่งใหม่' }, resend]);
    }
    const parts = [['none', 'ไม่พบบันทึก'], ['no_start', 'ไม่มีเวลาเริ่ม'], ['no_end', 'ไม่มีเวลาตรวจเสร็จ'], ['reversed', 'เวลาเสร็จก่อนเวลาเริ่ม']].filter(([k]) => q[k]).map(([k, t]) => `${t} ${q[k].toLocaleString('en-US')}`);
    const steps = [];
    if (q.none) steps.push({ text: `ไม่พบบันทึก: HOSxP ไม่ได้บันทึกเวลาตรวจของ visit นั้น ให้แพทย์เรียกคิวและจบการตรวจในห้องตรวจของ HOSxP แล้วตรวจจำนวนแถว ${RECORD}`, cmd: send(`--check-schema ${day}`) });
    if (q.no_start) steps.push({ text: 'ไม่มีเวลาเริ่ม: ห้องตรวจไม่ได้กดเรียกผู้ป่วยเข้าตรวจ ให้กดเรียกคิวก่อนเริ่มตรวจทุกราย' });
    if (q.no_end) steps.push({ text: 'ไม่มีเวลาตรวจเสร็จ: ไม่ได้จบการตรวจในระบบ ให้บันทึกจบการตรวจทุกราย' });
    if (q.reversed) steps.push({ text: 'เวลาเสร็จก่อนเวลาเริ่ม: ตรวจนาฬิกาของเครื่องในห้องตรวจให้ตรงกับเซิร์ฟเวอร์' });
    return out('no_pe', `${title} (${parts.join(', ')})`, [...steps, resend]);
  }

  if (s.dr_no_code) {
    return out('no_code', `มีแพทย์ประเภท 01 แต่ไม่มีเลข ว. หรือรหัสแพทย์ จึงแยกคนไม่ได้ (${s.dr_no_code.toLocaleString('en-US')} รายการตรวจ)`, [
      { text: 'อัปเดตตัวส่ง รุ่นใหม่ใช้รหัสแพทย์ใน HOSxP แทนเมื่อไม่มีเลข ว. (คู่มือตัวส่งหัวข้อ 4.9 / 5.8)' }, { text: 'และเติมเลข ว. ในทะเบียนแพทย์ (doctor.licenseno)' }, resend]);
  }
  const t = s.pe_types;
  const parts = [['DENT', 'ทันตแพทย์ (02)'], ['LIC', 'มีเลขใบอนุญาตแต่ประเภทไม่ใช่ 01/02'], ['other', 'ไม่ระบุทั้งประเภทและเลขใบอนุญาต']].filter(([k]) => t[k]).map(([k, x]) => `${x} ${t[k].toLocaleString('en-US')}`);
  return out('no_type01', `มีเวลาพบแพทย์ แต่ไม่มีผู้ตรวจที่เป็นแพทย์ประเภท 01 (รายการตรวจ: ${parts.join(', ')})`, [
    { text: 'ดูว่าผู้ตรวจถูกกำหนดเป็นประเภทใด แถว (ว่าง) หรือรหัสอื่นที่มีแพทย์อยู่ คือรายที่ต้องแก้', cmd: send(`--check-doctors ${day}`) },
    { text: 'ผู้ดูแล HOSxP แก้ทะเบียนแพทย์ (ตาราง doctor) ของแพทย์ทุกคนให้ provider_type_code = 01 และใส่เลข ว. ใน licenseno' },
    ...(t.other ? [{ text: 'ถ้าตาราง [2] มี doctor_not_found มาก แปลว่า ovst.doctor ว่างหรือไม่มีในทะเบียนแพทย์ ต้องบันทึกแพทย์ผู้ตรวจของ visit' }] : []), resend]);
}

function makeDoctors(db, opts = {}) {
  const today = opts.today || (() => formatTime(Date.now()).slice(0, 10));
  const holidays = makeHolidays(opts.holidaysExtra);
  const cache = new Map();

  function report(q = {}) {
    const now = today();
    let month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q.month || '') ? q.month : now.slice(0, 7);
    if (month > now.slice(0, 7)) month = now.slice(0, 7);
    const scope = Object.hasOwn(SCOPES, q.scope || '') ? q.scope : 'all';
    const hospcode = q.hospcode ? String(q.hospcode) : null;
    const key = `${now}|${month}|${scope}|${hospcode}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.result;
    const result = build(month, scope, hospcode, now);
    if (cache.size >= 50) cache.clear();
    cache.set(key, { at: Date.now(), result });
    return result;
  }

  function build(month, scope, hospcode, now) {
    const first = `${month}-01`;
    const [y, m] = month.split('-').map(Number);
    const nDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const last = `${month}-${nDays}`;
    const to = last < now ? last : now;
    // เวรดึก: visit วันก่อนหน้าอาจตรวจหลังเที่ยงคืน จึงอ่านเผื่อ 1 วัน แล้วจัดวันตามเวลาที่เริ่มตรวจจริง
    const before = formatTime(parseTime(first) - 86400000).slice(0, 10);
    const calendar = [];
    for (let d = 1; d <= nDays; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`;
      calendar.push({ date, ...holidays.day(date), future: date > now });
    }
    const cal = new Map(calendar.map((c) => [c.date, c]));
    const only = hospcode ? ' AND v.hospcode = ?' : '';
    const args = hospcode ? [hospcode] : [];
    const group = (rows) => {
      const g = new Map();
      for (const r of rows) {
        if (!g.has(r.hospcode)) g.set(r.hospcode, []);
        g.get(r.hospcode).push(r);
      }
      return (code) => g.get(code) || [];
    };

    const visitsOf = group(db.prepare(`SELECT v.hospcode, v.visit_date, COUNT(*) AS visits,
        SUM(EXISTS (SELECT 1 FROM opd_visit_timestamp t WHERE t.visit_id = v.visit_id AND t.stage_code = 'PE')) AS pe_visits
      FROM opd_visit v WHERE v.visit_date BETWEEN ? AND ?${only}${SCOPES[scope]} GROUP BY v.hospcode, v.visit_date ORDER BY v.visit_date`).all(first, last, ...args));

    const acc = new Map(); // hospcode -> { days: Map(date -> {slots, in, out}), in, out, all, long }
    const exams = db.prepare(`SELECT v.hospcode, t.reference_code, t.time_start, t.time_end
      FROM opd_visit v JOIN opd_visit_timestamp t ON t.visit_id = v.visit_id
      WHERE v.visit_date BETWEEN ? AND ?${only}${SCOPES[scope]} AND t.stage_code = 'PE' AND t.reference_type = 'DR'
        AND t.reference_code IS NOT NULL AND t.reference_code <> ''`).iterate(before, last, ...args);
    const minute = (s) => Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16));
    for (const e of exams) {
      const date = e.time_start.slice(0, 10);
      const c = cal.get(date);
      if (!c) continue;
      if (!acc.has(e.hospcode)) acc.set(e.hospcode, { days: new Map(), in: new Set(), out: new Set(), all: new Set(), long: 0 });
      const a = acc.get(e.hospcode);
      if (!a.days.has(date)) a.days.set(date, { slots: SLOTS.map(() => new Set()), in: new Set(), out: new Set(), all: new Set() });
      const d = a.days.get(date);
      const m0 = minute(e.time_start);
      const m1 = e.time_end.slice(0, 10) === date ? minute(e.time_end) : 1439;
      if (parseTime(e.time_end) - parseTime(e.time_start) > LONG_EXAM * 60000) a.long += 1;
      SLOTS.forEach((s, i) => {
        if (m0 > s.to || m1 < s.from) return;
        d.slots[i].add(e.reference_code);
        const side = s.office && !c.off ? 'in' : 'out';
        d[side].add(e.reference_code);
        a[side].add(e.reference_code);
      });
      d.all.add(e.reference_code);
      a.all.add(e.reference_code);
    }

    const hospitals = db.prepare(`SELECT h.hospcode, h.hospname, h.api_key IS NOT NULL AS has_key, h.sender_seen_at IS NOT NULL AS seen,
      (SELECT MAX(visit_date) FROM opd_visit v WHERE v.hospcode = h.hospcode) AS last_visit
      FROM hospital h WHERE h.isactive = 1 ORDER BY h.hospcode`).all().filter((h) => !hospcode || h.hospcode === hospcode);

    return {
      filter: { month, date_from: first, date_to: last, scope, hospcode },
      office: { start: hm(OFFICE_START), end: hm(OFFICE_END) },
      holidays_known: holidays.known(month),
      slots: SLOTS.map(({ label, to: end, hours, office }) => ({ label, end: hm(end), hours, office })),
      calendar,
      hospitals: hospitals.map((h) => {
        const a = acc.get(h.hospcode) || { days: new Map(), in: new Set(), out: new Set(), all: new Set(), long: 0 };
        const sent = new Map(visitsOf(h.hospcode).map((r) => [r.visit_date, r]));
        const days = calendar.filter((c) => sent.has(c.date) || a.days.has(c.date)).map((c) => {
          const v = sent.get(c.date) || { visits: 0, pe_visits: 0 };
          const d = a.days.get(c.date);
          return {
            date: c.date, visits: v.visits, pe_visits: v.pe_visits,
            slots: SLOTS.map((_, i) => (d ? d.slots[i].size : 0)),
            doctors_in: d ? d.in.size : 0, doctors_out: d ? d.out.size : 0, doctors: d ? d.all.size : 0,
          };
        });
        const sum = (k) => days.reduce((n, d) => n + d[k], 0);
        // วันนี้ยังไม่จบ ไม่นำมาเฉลี่ย
        const averages = (list) => (list.length ? {
          days: list.length,
          slots: SLOTS.map((_, i) => r1(list.reduce((n, d) => n + d.slots[i], 0) / list.length)),
          doctors_in: r1(list.reduce((n, d) => n + d.doctors_in, 0) / list.length),
          doctors_out: r1(list.reduce((n, d) => n + d.doctors_out, 0) / list.length),
          doctors: r1(list.reduce((n, d) => n + d.doctors, 0) / list.length),
        } : null);
        const full = days.filter((d) => d.date < now);
        const work = full.filter((d) => !cal.get(d.date).off);
        const perHour = (d) => SLOTS.reduce((n, s, i) => n + (s.office ? d.slots[i] * s.hours : 0), 0) / OFFICE_HOURS;
        const officePeak = days.filter((d) => !cal.get(d.date).off).flatMap((d) => d.slots.filter((_, i) => SLOTS[i].office));
        return {
          hospcode: h.hospcode, hospname: h.hospname, visits: sum('visits'), pe_visits: sum('pe_visits'),
          doctors: a.all.size, doctors_in: a.in.size, doctors_out: a.out.size, long_exams: a.long,
          avg_per_hour_in: work.length ? r1(work.reduce((n, d) => n + perHour(d), 0) / work.length) : null,
          peak_in: officePeak.length ? Math.max(...officePeak) : null,
          workday: averages(work), offday: averages(full.filter((d) => cal.get(d.date).off)),
          days,
          // มี visit แต่ไม่พบแพทย์เลยทั้งวัน ทั้งที่วันอื่นมี
          missing_days: a.all.size ? full.filter((d) => d.visits && !d.doctors).map((d) => d.date) : [],
          remark: a.all.size ? null : remark(h, first, to, scope),
        };
      }),
    };
  }

  /** ตรวจเหตุจากทุกห้องตรวจในเดือน ไม่ขึ้นกับตัวกรอง */
  function remark(h, first, to, scope) {
    const range = [h.hospcode, first, to];
    const base = db.prepare(`SELECT COUNT(*) AS visits FROM opd_visit WHERE hospcode = ? AND visit_date BETWEEN ? AND ?`).get(...range);
    const pe = db.prepare(`SELECT t.reference_type AS type, COUNT(*) AS n, COUNT(DISTINCT v.visit_id) AS visits, SUM(COALESCE(t.reference_code, '') = '') AS no_code
      FROM opd_visit v JOIN opd_visit_timestamp t ON t.visit_id = v.visit_id AND t.stage_code = 'PE'
      WHERE v.hospcode = ? AND v.visit_date BETWEEN ? AND ? GROUP BY t.reference_type`).all(...range);
    const dr = pe.find((r) => r.type === 'DR');
    if (dr && dr.n > dr.no_code) {
      return { code: 'scope', title: `ไม่พบแพทย์ใน${scope === 'er' ? 'ห้องฉุกเฉิน' : 'ห้องตรวจที่ไม่ใช่ ER'} แต่พบในห้องตรวจประเภทอื่น`, steps: [{ text: 'เลือก "ทุกห้องตรวจ" เพื่อดูแพทย์ทั้งหมด ถ้าไม่ตรงกับที่ปฏิบัติงานจริง ให้ตรวจห้องตรวจของ visit (ovst.main_dep) และทะเบียน ER (er_regist)' }] };
    }
    const pe_reasons = { none: 0, no_start: 0, no_end: 0, reversed: 0 };
    if (base.visits && !pe.length) {
      const rows = db.prepare(`SELECT COALESCE(json_extract(data_quality, '$.PE'), 'none') AS reason, COUNT(*) AS n FROM opd_visit
        WHERE hospcode = ? AND visit_date BETWEEN ? AND ? AND data_quality IS NOT NULL GROUP BY 1`).all(...range);
      for (const r of rows) if (r.reason in pe_reasons) pe_reasons[r.reason] += r.n;
    }
    const pe_types = { DENT: 0, LIC: 0, other: 0 };
    for (const r of pe) if (r.type !== 'DR') pe_types[r.type in pe_types ? r.type : 'other'] += r.n;
    const rej = db.prepare('SELECT COUNT(*) AS n, MAX(lastupdate), message FROM visit_reject WHERE hospcode = ? AND visit_date BETWEEN ? AND ?').get(...range);
    // ตัวอย่างวันที่ในคำสั่งตรวจ: วันทำการล่าสุดที่จบแล้ว
    let sample = to;
    const now = today();
    for (let t = parseTime(to); t >= parseTime(first); t -= 86400000) {
      const d = formatTime(t).slice(0, 10);
      if (d < now && !holidays.day(d).off) {
        sample = d;
        break;
      }
    }
    return diagnose({
      from: first, to, sample, doctors: 0, visits: base.visits, pe_visits: pe.reduce((n, r) => n + r.visits, 0), pe_reasons, pe_types,
      dr_no_code: dr ? dr.no_code : 0, rejects: rej.n, reject_message: rej.message,
      ever_sent: Boolean(h.last_visit), last_visit: h.last_visit, has_key: Boolean(h.has_key), seen: Boolean(h.seen),
    });
  }

  return { report };
}

module.exports = { makeDoctors, diagnose, SLOTS };
