'use strict';
/* global helpBtn, el, fmt, todayISO, apiFetch, renderTable */
(function () {
  const form = document.getElementById('filters');
  const byId = (id) => document.getElementById(id);
  const DOW = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
  let data = null;

  const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('th-TH', { month: 'long', year: 'numeric' });
  const dayNo = (d) => Number(d.slice(8));
  const avg = (n) => (n === null || n === undefined ? '-' : fmt(n, 1));

  function monthOptions() {
    const [y, m] = todayISO().split('-').map(Number);
    for (let i = 0; i < 24; i++) {
      const d = new Date(y, m - 1 - i, 1);
      const v = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      form.month.append(el('option', { value: v }, monthName(v)));
    }
  }

  function renderSummary(r) {
    byId('monthName').textContent = monthName(r.filter.month);
    const num = (label, render) => ({ label, num: true, render });
    renderTable(byId('tbSummary'), [
      { label: 'โรงพยาบาล', render: (h) => `${h.hospcode} ${h.hospname}` },
      num('แพทย์ทั้งเดือน (ไม่ซ้ำคน)', (h) => (h.doctors ? fmt(h.doctors) : el('span', { class: 'pill bad' }, 'ไม่พบ'))),
      num('ในเวลา: เฉลี่ยต่อชั่วโมง', (h) => (h.doctors ? avg(h.avg_per_hour_in) : '-')),
      num('ในเวลา: มากสุดในช่วงเดียว', (h) => (h.doctors && h.peak_in !== null ? fmt(h.peak_in) : '-')),
      num('ในเวลา: ไม่ซ้ำคนต่อวัน', (h) => (h.doctors && h.workday ? avg(h.workday.doctors_in) : '-')),
      num('นอกเวลา วันทำการ: ไม่ซ้ำคนต่อวัน', (h) => (h.doctors && h.workday ? avg(h.workday.doctors_out) : '-')),
      num('วันหยุด: ไม่ซ้ำคนต่อวัน', (h) => (h.doctors && h.offday ? avg(h.offday.doctors_out) : '-')),
      num('วันที่มีข้อมูล', (h) => fmt(h.days.length)),
      num('visit ที่มีเวลาพบแพทย์', (h) => (h.visits ? `${fmt((h.pe_visits * 100) / h.visits)}%` : '-')),
    ], r.hospitals, (h) => (byId(`h${h.hospcode}`) || byId('remarkCard')).scrollIntoView({ behavior: 'smooth' }));
  }

  function renderRemarks(r) {
    const list = r.hospitals.filter((h) => h.remark);
    byId('remarkCard').hidden = !list.length;
    byId('remarks').replaceChildren(...list.map((h) => el('div', { class: 'remark' },
      el('b', {}, `${h.hospcode} ${h.hospname}`),
      el('div', { class: 'cause' }, `สาเหตุ: ${h.remark.title}`),
      el('ol', {}, h.remark.steps.map((s) => el('li', {}, s.text, s.cmd ? el('pre', {}, s.cmd) : null))))));
  }

  function hospitalCard(r, h) {
    const cal = new Map(r.calendar.map((c) => [c.date, c]));
    const byDate = new Map(h.days.map((d) => [d.date, d]));
    const peak = Math.max(1, ...h.days.flatMap((d) => d.slots));
    const cell = (n, office, text = fmt(n), title) => {
      const a = n ? 0.12 + 0.5 * Math.min(1, n / peak) : 0;
      return el('td', { class: `slot${office ? ' in' : ''}${n ? '' : ' zero'}`, title, style: a ? `background:rgba(${office ? '124,58,237' : '217,119,6'},${a.toFixed(2)})` : null }, text);
    };
    const inCount = r.slots.filter((s) => s.office).length;
    const before = r.slots.findIndex((s) => s.office);
    const head = el('thead', {},
      el('tr', {}, el('th', { rowspan: 2, class: 'day' }, 'วันที่'), el('th', { colspan: before, class: 'out-h' }, 'นอกเวลา'), el('th', { colspan: inCount, class: 'in-h' }, 'ในเวลาราชการ (วันทำการ)'),
        el('th', { colspan: r.slots.length - before - inCount, class: 'out-h' }, 'นอกเวลา'), el('th', { colspan: 3 }, 'แพทย์ไม่ซ้ำคน')),
      el('tr', {}, r.slots.map((s) => el('th', { class: `slot${s.office ? ' in-h' : ' out-h'}`, title: `${s.label}–${s.end}` }, s.label.endsWith(':00') ? s.label.slice(0, 2) : s.label)),
        el('th', { class: 'num' }, 'ในเวลา'), el('th', { class: 'num' }, 'นอกเวลา'), el('th', { class: 'num' }, 'ทั้งวัน')));
    const body = el('tbody');
    for (const c of r.calendar) {
      if (c.future) continue;
      const d = byDate.get(c.date);
      const label = el('td', { class: 'day', title: c.holiday }, `${dayNo(c.date)} ${DOW[c.dow]}`, c.holiday ? el('small', {}, c.holiday) : null);
      const tr = el('tr', { class: c.off ? 'off' : '' }, label);
      if (!d) tr.append(el('td', { colspan: r.slots.length + 3, class: 'none' }, 'ไม่มีข้อมูลส่งเข้ามา'));
      else if (!d.doctors) tr.append(el('td', { colspan: r.slots.length + 3, class: 'none' }, `มี ${fmt(d.visits)} visit แต่ไม่พบแพทย์`));
      else {
        d.slots.forEach((n, i) => {
          const s = r.slots[i];
          const office = s.office && !c.off;
          tr.append(cell(n, office, n ? fmt(n) : '0', `${dayNo(c.date)} ${DOW[c.dow]} ${s.label}–${s.end} ${office ? 'ในเวลา' : 'นอกเวลา'}: ${n} คน`));
        });
        tr.append(el('td', { class: 'num' }, c.off ? '-' : fmt(d.doctors_in)), el('td', { class: 'num' }, fmt(d.doctors_out)), el('td', { class: 'num' }, el('b', {}, fmt(d.doctors))));
      }
      body.append(tr);
    }
    const foot = el('tfoot', {}, [['เฉลี่ยวันทำการ', h.workday, true], ['เฉลี่ยวันหยุด', h.offday, false]].filter((x) => x[1]).map(([name, m, work]) =>
      el('tr', {}, el('td', { class: 'day' }, name, el('small', {}, `${m.days} วัน`)), m.slots.map((n, i) => cell(n, work && r.slots[i].office, avg(n))),
        el('td', { class: 'num' }, work ? avg(m.doctors_in) : '-'), el('td', { class: 'num' }, avg(m.doctors_out)), el('td', { class: 'num' }, avg(m.doctors)))));
    const notes = [];
    if (h.missing_days.length) notes.push(`มี visit แต่ไม่พบแพทย์ทั้งวัน: วันที่ ${h.missing_days.map(dayNo).join(', ')} ถ้าวันนั้นมีแพทย์ตรวจจริง ให้ตรวจว่ามีการบันทึกเวลาตรวจใน HOSxP`);
    if (h.long_exams) notes.push(`มี ${fmt(h.long_exams)} รายการตรวจที่ยาวเกิน 4 ชั่วโมง อาจลืมจบการตรวจ ทำให้จำนวนแพทย์ช่วงหลัง โดยเฉพาะนอกเวลา สูงกว่าจริง`);
    return el('section', { class: 'card gap hosp', id: `h${h.hospcode}` }, el('h2', {}, `${h.hospcode} ${h.hospname} `, el('span', { class: 'fy' }, monthName(r.filter.month)), ' ', helpBtn('h.daily')),
      el('p', { class: 'desc' }, 'จำนวนแพทย์ในแต่ละช่วง หัวตารางคือเวลาเริ่มช่วง · ', el('span', { class: 'key in' }), ' ในเวลา ', el('span', { class: 'key out' }), ' นอกเวลาและวันหยุด · สีเข้ม = แพทย์มาก'),
      notes.map((n) => el('div', { class: 'notice' }, n)),
      el('div', { class: 'table-wrap doctors' }, el('table', { class: 'heat' }, head, body, foot)));
  }

  function render(r) {
    data = r;
    byId('btnCsv').disabled = !r.hospitals.some((h) => h.doctors);
    byId('notes').replaceChildren(...(r.holidays_known ? [] : [el('div', { class: 'notice' }, 'ยังไม่มีรายการวันหยุดราชการของเดือนนี้ในระบบ จึงแยกเฉพาะเสาร์–อาทิตย์ วันหยุดราชการที่ตรงกับจันทร์–ศุกร์จะถูกนับเป็นวันทำการ')]));
    renderSummary(r);
    renderRemarks(r);
    byId('tables').replaceChildren(...r.hospitals.filter((h) => h.doctors).map((h) => hospitalCard(r, h)));
  }

  function downloadCsv() {
    const r = data;
    const cal = new Map(r.calendar.map((c) => [c.date, c]));
    const quote = (v) => {
      const s = String(v ?? '');
      return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
    };
    const rows = [['รหัส', 'โรงพยาบาล', 'วันที่', 'ประเภทวัน', 'วันหยุด', 'visit', 'visit ที่มีเวลาพบแพทย์', ...r.slots.map((s) => `${s.label}-${s.end}`), 'ไม่ซ้ำคน ในเวลา', 'ไม่ซ้ำคน นอกเวลา', 'ไม่ซ้ำคน ทั้งวัน', 'หมายเหตุ']];
    for (const h of r.hospitals) {
      if (h.remark) rows.push([h.hospcode, h.hospname, '', '', '', h.visits, h.pe_visits, ...r.slots.map(() => ''), '', '', '', h.remark.title]);
      else for (const d of h.days) {
        const c = cal.get(d.date);
        rows.push([h.hospcode, h.hospname, d.date, c.off ? 'วันหยุด' : 'วันทำการ', c.holiday, d.visits, d.pe_visits, ...d.slots, d.doctors_in, d.doctors_out, d.doctors, d.doctors ? '' : 'ไม่พบแพทย์']);
      }
    }
    const url = URL.createObjectURL(new Blob([`\ufeff${rows.map((x) => x.map(quote).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
    el('a', { href: url, download: `doctors-per-hour-${r.filter.month}${r.filter.hospcode ? `-${r.filter.hospcode}` : ''}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  let seq = 0;
  async function load(ev) {
    if (ev) ev.preventDefault();
    const mine = ++seq;
    const p = new URLSearchParams({ month: form.month.value, scope: form.scope.value });
    if (form.hospcode.value) p.set('hospcode', form.hospcode.value);
    try {
      const { result } = await apiFetch(`/api/dashboard/doctors?${p}`);
      if (mine !== seq) return;
      render(result);
      history.replaceState(null, '', `?${p}`);
    } catch (e) {
      if (mine !== seq) return;
      if (e.status === 401 || e.status === 403) byId('loginNotice').hidden = false;
      data = null;
      byId('btnCsv').disabled = true;
      byId('remarkCard').hidden = true;
      byId('tbSummary').replaceChildren();
      byId('tables').replaceChildren();
      byId('notes').replaceChildren(el('div', { class: 'notice' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    }
  }

  form.addEventListener('submit', load);
  for (const k of ['month', 'hospcode', 'scope']) form[k].addEventListener('change', () => load());
  byId('btnCsv').addEventListener('click', downloadCsv);
  byId('btnPrint').addEventListener('click', () => window.print());

  (async function init() {
    monthOptions();
    const q = new URLSearchParams(location.search);
    for (const k of ['month', 'scope']) if ([...form[k].options].some((o) => o.value === q.get(k))) form[k].value = q.get(k);
    try {
      const { result } = await apiFetch('/api/dashboard/hospitals');
      for (const h of result) form.hospcode.append(el('option', { value: h.hospcode }, `${h.hospcode} ${h.hospname}`));
      if (q.get('hospcode')) form.hospcode.value = q.get('hospcode');
    } catch {
      /* load() แสดงข้อผิดพลาดให้แล้ว */
    }
    load();
  })();
})();
