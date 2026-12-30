'use strict';
/* global helpBtn, Chart, el, fmt, todayISO, apiFetch, pctPill, renderTable */
(function () {
  const form = document.getElementById('filters');
  const charts = {};
  const BAR = '#7c3aed';
  const LIMIT = '#dc2626';
  Chart.defaults.font.family = getComputedStyle(document.documentElement).fontFamily;
  Chart.defaults.font.size = 12.5;
  Chart.defaults.maintainAspectRatio = false;

  const iso = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const hh = (h) => `${String(h).padStart(2, '0')}:00`;

  function setRange(from, to) {
    form.date_from.value = from;
    form.date_to.value = to;
  }
  function last30() {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    setRange(iso(d), todayISO());
  }
  function thisFiscalYear() {
    const t = todayISO();
    setRange(`${Number(t.slice(0, 4)) - (Number(t.slice(5, 7)) >= 10 ? 0 : 1)}-10-01`, t);
  }

  function params() {
    const p = new URLSearchParams();
    for (const k of ['date_from', 'date_to', 'hospcode', 'investigation']) if (form[k].value) p.set(k, form[k].value);
    const triage = [...form.triage].filter((c) => c.checked).map((c) => c.value);
    if (triage.length) p.set('triage', triage.join(','));
    return p;
  }

  function chart(id, config, hasData) {
    if (charts[id]) charts[id].destroy();
    delete charts[id];
    const canvas = document.getElementById(id);
    const box = canvas.parentElement;
    box.querySelectorAll('.nodata').forEach((n) => n.remove());
    canvas.hidden = !hasData;
    if (hasData) charts[id] = new Chart(canvas, config);
    else box.append(el('div', { class: 'nodata' }, 'ยังไม่มีข้อมูลในช่วงที่เลือก'));
  }

  function segBox(topic, title, sub, m, cls = '') {
    const tone = m.avg === null ? '' : m.avg <= m.target ? 'good' : 'bad';
    return el(
      'div',
      { class: `seg-box ${cls}` },
      el('div', { class: 'goal' }, m.target, el('small', {}, 'นาที')),
      el(
        'div',
        {},
        el('b', {}, title, ' ', helpBtn(topic)),
        el('div', { class: 'hint' }, sub),
        el('div', { class: `avg ${tone}` }, m.avg === null ? 'ยังไม่มีข้อมูล' : `เฉลี่ย ${fmt(m.avg, 1)} นาที`),
        el('div', { class: 'hint' }, m.n ? `ได้ตามเป้า ${fmt(m.pct_within, 1)}% · ฐาน ${fmt(m.n)} ราย` : 'รพ. ยังไม่ส่งเวลาช่วงนี้'),
      ),
    );
  }

  function renderSummary(o) {
    document.getElementById('axis').replaceChildren(
      segBox('e.door', 'เข้าประตู ER → แพทย์ตรวจ', 'รอคัดกรอง + รอตรวจ', o.door),
      segBox('e.exam', 'ตรวจ → ตรวจเสร็จ', 'รวมรอ Lab / X-ray', o.exam),
      segBox('e.leave', 'ตรวจเสร็จ → ออกจาก ER', 'ถึงขั้นตอนสุดท้ายที่บันทึก', o.leave),
      segBox('e.total', 'รวมทั้งหมด', 'เข้าประตู ER → ออกจาก ER', o.total, 'sum'),
    );
    const kpi = (topic, label, value, unit, hint) =>
      el('div', { class: 'kpi' }, el('div', { class: 'label' }, label, ' ', helpBtn(topic)), el('div', { class: 'value' }, value, unit ? el('small', {}, unit) : null), el('div', { class: 'hint' }, hint));
    const step = (topic, label, m) => kpi(topic, label, fmt(m.avg, 1), 'นาที', `ฐาน ${fmt(m.n)} ราย`);
    const a = o.admit;
    document.getElementById('kpis').replaceChildren(
      kpi('e.visits', 'ผู้ป่วย ER', fmt(o.visits), 'ราย', `${fmt(o.hospitals)} โรงพยาบาล`),
      step('e.waitScr', 'รอคัดกรอง', o.wait_scr),
      step('e.waitExam', 'รอตรวจ (หลังคัดกรอง)', o.wait_exam),
      step('e.lab', 'Lab', o.lab),
      step('e.xray', 'X-ray', o.xray),
      kpi('e.admit', 'Admit', fmt(a.pct, 1), '%', `${fmt(a.visits)} ราย`),
      kpi('e.admitTime', 'เวลาอยู่ใน ER (ผู้ป่วย Admit)', fmt(a.avg, 1), 'นาที', a.n ? `ภายใน 120 นาที ${fmt(a.pct_within, 1)}% · ฐาน ${fmt(a.n)} ราย` : 'ยังไม่มีข้อมูล'),
      kpi('e.peak', 'ช่วงผู้ป่วยมากที่สุด', o.peak_hour ? hh(o.peak_hour.hour) : '-', o.peak_hour ? 'น.' : '', o.peak_hour ? `${fmt(o.peak_hour.visits)} ราย` : ''),
    );
    const miss = o.visits - o.with_arrival;
    document.getElementById('notes').replaceChildren(
      ...(o.visits && miss ? [el('div', { class: 'notice' }, `ผู้ป่วย ${fmt(miss)} จาก ${fmt(o.visits)} ราย ไม่มีเวลาเข้าห้องฉุกเฉินที่ใช้ได้ จึงเริ่มนับที่เวลาลงทะเบียน`)] : []),
    );
  }

  function renderCharts(r) {
    const y = { beginAtZero: true, title: { display: true, text: 'นาที' } };
    const tri = r.by_triage;
    const triName = (t) => (t.code === 'N' ? t.name : `${t.code} ${t.name}`);
    const goal = (n) => ({ type: 'line', label: `เป้าหมาย ${r.targets.door} นาที`, data: Array(n).fill(r.targets.door), borderColor: LIMIT, backgroundColor: LIMIT, borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0 });
    const base = (list) => ({ label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 1)}`, afterLabel: (c) => (c.datasetIndex === 0 ? `ฐาน ${fmt(list[c.dataIndex].door.n)} ราย` : '') });
    chart('chTriage', {
      type: 'bar',
      data: { labels: tri.map(triName), datasets: [{ label: 'เวลาเฉลี่ย (นาที)', data: tri.map((t) => t.door.avg), backgroundColor: BAR, borderRadius: 4, maxBarThickness: 56 }, goal(tri.length)] },
      options: { plugins: { tooltip: { callbacks: base(tri) } }, scales: { x: { grid: { display: false } }, y } },
    }, r.overall.door.n > 0);
    const h = r.by_hour;
    chart('chHour', {
      type: 'bar',
      data: { labels: h.map((x) => hh(x.hour)), datasets: [{ label: 'ผู้ป่วย ER (ราย)', data: h.map((x) => x.visits), backgroundColor: BAR, borderRadius: 4 }] },
      options: { plugins: { legend: { display: false } }, scales: { x: { grid: { display: false } }, y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'ราย' } } } },
    }, r.overall.visits > 0);
    chart('chHourDoor', {
      type: 'line',
      data: { labels: h.map((x) => hh(x.hour)), datasets: [{ label: 'เวลาเฉลี่ย (นาที)', data: h.map((x) => x.door.avg), borderColor: BAR, backgroundColor: BAR, borderWidth: 2, pointRadius: 3 }, goal(24)] },
      options: { interaction: { mode: 'index', intersect: false }, plugins: { tooltip: { callbacks: base(h) } }, scales: { x: { grid: { display: false } }, y } },
    }, r.overall.door.n > 0);

    const goalPill = (m) => (m.avg === null ? '-' : el('span', { class: `pill ${m.avg <= m.target ? 'good' : 'bad'}` }, fmt(m.avg, 1)));
    const num = (label, render) => ({ label, num: true, render });
    const axisCols = [
      num('ราย', (x) => fmt(x.visits)),
      num('ถึงแพทย์ (20)', (x) => goalPill(x.door)),
      num('ตรวจ (70)', (x) => goalPill(x.exam)),
      num('ออก (30)', (x) => goalPill(x.leave)),
      num('รวม (120)', (x) => goalPill(x.total)),
      num('≤ 120 นาที', (x) => pctPill(x.total.pct_within)),
      num('Admit', (x) => (x.admit.pct === null ? '-' : `${fmt(x.admit.pct, 1)}%`)),
    ];
    renderTable(document.getElementById('tbTriage'), [{ label: 'Triage', render: triName }, ...axisCols], tri);
    renderTable(
      document.getElementById('tbHosp'),
      [{ label: 'รหัส', key: 'hospcode' }, { label: 'โรงพยาบาล', key: 'hospname' }, ...axisCols,
        ...[['รอคัดกรอง', 'wait_scr'], ['รอตรวจ', 'wait_exam'], ['Lab', 'lab'], ['X-ray', 'xray']].map(([label, k]) => num(label, (x) => fmt(x[k].avg, 1)))],
      r.by_hospital,
      (x) => {
        form.hospcode.value = x.hospcode;
        load();
        window.scrollTo({ top: form.offsetTop - 10, behavior: 'smooth' });
      },
    );
  }

  let seq = 0;
  async function load(ev) {
    if (ev) ev.preventDefault();
    const mine = ++seq;
    try {
      const { result } = await apiFetch(`/api/dashboard/er?${params()}`);
      if (mine !== seq) return; // มีการเลือกตัวกรองใหม่ระหว่างรอ
      setRange(result.filter.date_from, result.filter.date_to);
      renderSummary(result.overall);
      renderCharts(result);
      history.replaceState(null, '', `?${params()}`);
    } catch (e) {
      if (mine !== seq) return;
      if (e.status === 401 || e.status === 403) document.getElementById('loginNotice').hidden = false;
      document.getElementById('kpis').replaceChildren(el('div', { class: 'kpi' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    }
  }

  form.addEventListener('submit', load);
  form.hospcode.addEventListener('change', () => load());
  form.investigation.addEventListener('change', () => load());
  form.triage.forEach((c) => c.addEventListener('change', () => load()));
  document.getElementById('btn30').addEventListener('click', () => { last30(); load(); });
  document.getElementById('btnFy').addEventListener('click', () => { thisFiscalYear(); load(); });

  (async function init() {
    const q = new URLSearchParams(location.search);
    last30();
    for (const k of ['date_from', 'date_to', 'investigation']) if (q.get(k)) form[k].value = q.get(k);
    const triage = (q.get('triage') || '').split(',');
    form.triage.forEach((c) => { c.checked = triage.includes(c.value); });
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
