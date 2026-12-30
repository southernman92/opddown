'use strict';
/* global helpBtn, Chart, el, fmt, thDate, apiFetch, pctPill, minPill, renderTable */
(function () {
  const form = document.getElementById('filters');
  const charts = {};
  const state = { fy: null };
  const INK = '#1f2a37';
  const VOLUME = '#7c3aed';
  // สีประจำขั้นตอน ใช้ชุดเดียวกันทุกกราฟ (เรียงตามชุดสีที่ผ่านการตรวจตาบอดสี) · Lab/X-ray สีเทาเพราะเป็นค่าอ้างอิง
  const STEP_COLOR = { wait_scr: '#257de0', scr: '#f47230', wait_doc: '#00b894', exam: '#f2a600', drug: '#ee7fac', lab: '#94a3b8', xray: '#94a3b8' };
  const TYPE_COLOR = { A: '#257de0', S: '#f47230', F: '#00b894' };
  const MAIN_STEPS = ['wait_scr', 'scr', 'wait_doc', 'exam', 'drug'];
  Chart.defaults.font.family = getComputedStyle(document.documentElement).fontFamily;
  Chart.defaults.font.size = 12.5;
  Chart.defaults.maintainAspectRatio = false;
  Chart.defaults.scale.grid.color = '#eef0f3';

  /** เขียนค่าบนหัวแท่ง */
  const barLabels = (digits) => ({
    id: 'barLabels',
    afterDatasetsDraw(c) {
      const { ctx } = c;
      ctx.save();
      ctx.fillStyle = INK;
      ctx.textAlign = 'center';
      ctx.font = `600 12.5px ${Chart.defaults.font.family}`;
      c.getDatasetMeta(0).data.forEach((bar, i) => {
        const v = c.data.datasets[0].data[i];
        const text = fmt(v, digits);
        // แท่งแคบ (จอมือถือ) ไม่เขียนค่า เพื่อไม่ให้ตัวเลขทับกัน ดูค่าได้จาก tooltip
        if (v !== null && v !== undefined && ctx.measureText(text).width <= c.chartArea.width / c.data.labels.length) ctx.fillText(text, bar.x, bar.y - 6);
      });
      ctx.restore();
    },
  });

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

  const hourRange = (h) => `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`;
  const monthName = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('th-TH', { month: 'short', year: '2-digit' });
  const dayName = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });

  function card(topic, label, value, unit, hints, cls = '') {
    return el(
      'div',
      { class: `kpi ${cls}` },
      el('div', { class: 'label' }, label, ' ', helpBtn(topic)),
      el('div', { class: 'value' }, value, unit ? el('small', {}, unit) : null),
      hints.filter(Boolean).map((h) => (h instanceof Node ? h : el('div', { class: 'hint' }, h))),
    );
  }

  /** การ์ดเวลา: ค่าล่าสุดเป็นตัวหลัก พร้อม % เปลี่ยนแปลงจากปีงบก่อน (ถ้ามีข้อมูลเทียบ) */
  function timeCard(topic, r, key, label, showCount) {
    const now = r.recent[key];
    const before = r.baseline[key];
    let delta;
    if (now.avg === null) delta = el('div', { class: 'delta none' }, `ไม่มีข้อมูล${r.recent.label}`);
    else if (before.avg === null) delta = el('div', { class: 'delta none' }, `ยังไม่มีข้อมูล${r.baseline.label} ให้เทียบ`);
    else {
      const diff = now.avg - before.avg;
      const pct = before.avg ? Math.abs((diff * 100) / before.avg) : null;
      const same = Math.abs(diff) < 0.05;
      const cls = same ? 'none' : diff < 0 ? 'down' : 'up';
      const txt = same ? 'เท่าเดิม' : `${diff < 0 ? '▼ ลดลง' : '▲ เพิ่มขึ้น'} ${pct === null ? '' : `${fmt(pct, 1)}%`}`;
      delta = el('div', {}, el('div', { class: `delta ${cls}` }, txt), el('div', { class: 'hint' }, `${fmt(before.avg, 1)} → ${fmt(now.avg, 1)} นาที`));
    }
    const count = showCount && (now.n || before.n) ? `จำนวน ${before.n ? `${fmt(before.n)} → ` : ''}${fmt(now.n)} ครั้ง` : null;
    return card(topic, label, fmt(now.avg, 1), 'นาที', [delta, count, before.avg !== null && now.avg !== null ? `${r.baseline.label} → ${r.recent.label}` : r.recent.label]);
  }

  function renderKpis(r) {
    const s = r.selected;
    const lh = r.recent.longest_hour;
    const lb = r.baseline.longest_hour;
    const pct = r.sending.active ? (r.sending.hospitals * 100) / r.sending.active : null;
    document.getElementById('kpis').replaceChildren(
      card('f.visits', 'จำนวนครั้งบริการ', fmt(s.visits), 'ครั้ง', [s.label], 'accent'),
      card('f.complete', 'ข้อมูลครบถ้วน', fmt(s.pct_complete, 1), '%', [`${fmt(s.complete)} จาก ${fmt(s.visits)} ครั้ง · ${s.label}`]),
      card('f.sending', 'โรงพยาบาลที่ส่งข้อมูล', fmt(pct, 1), '%', [`${fmt(r.sending.hospitals)}/${fmt(r.sending.active)} แห่ง · ${s.label}`]),
      card('f.within', 'ผ่านเป้าหมาย ≤ 120 นาที', fmt(s.pct_within, 1), '%', [s.label]),
      card('f.longest', 'ช่วงที่อยู่นานที่สุด', lh ? hourRange(lh.hour) : '-', lh ? 'น.' : '', [
        lh ? `เฉลี่ย ${fmt(lh.avg, 1)} นาที · ${r.recent.label}` : `ไม่มีข้อมูล${r.recent.label}`,
        lb ? `${r.baseline.label}: ${hourRange(lb.hour)} น. (${fmt(lb.avg, 1)} นาที)` : null,
      ], 'small'),
      timeCard('f.total', r, 'total', 'เวลารวมเฉลี่ย'),
      timeCard('f.waitScr', r, 'wait_scr', 'เวลารอคัดกรอง'),
      timeCard('f.scr', r, 'scr', 'เวลาคัดกรอง'),
      timeCard('f.waitDoc', r, 'wait_doc', 'เวลารอพบแพทย์'),
      timeCard('f.exam', r, 'exam', 'เวลาแพทย์ตรวจ'),
      timeCard('f.drug', r, 'drug', 'เวลารับยา'),
      timeCard('f.lab', r, 'lab', 'เวลา Lab เฉลี่ย *', true),
      timeCard('f.xray', r, 'xray', 'เวลา X-ray เฉลี่ย *', true),
    );
  }

  function renderNotes(r) {
    const notes = [];
    if (r.building_days) notes.push(`ระบบกำลังสรุปข้อมูลเดิมหลังอัปเดต เหลืออีก ${fmt(r.building_days)} ชุดวัน ตัวเลขจะครบเมื่อสรุปเสร็จ`);
    const b = r.baseline;
    if (!b.measured) notes.push(`ยังไม่มีข้อมูล${b.label} จึงยังแสดง % เปลี่ยนแปลงไม่ได้ ต้องให้ รพ. ส่งข้อมูลย้อนหลังก่อน (ดูตารางความครอบคลุมด้านล่าง)`);
    else if (r.recent.measured && (b.hospitals !== r.recent.hospitals || b.days < 200))
      notes.push(`ฐานเปรียบเทียบไม่เท่ากัน: ${b.label} มีข้อมูล ${fmt(b.hospitals)} แห่ง ${fmt(b.days)} วัน ส่วน${r.recent.label}มี ${fmt(r.recent.hospitals)} แห่ง ${fmt(r.recent.days)} วัน ควรอ่าน % เปลี่ยนแปลงด้วยความระมัดระวัง`);
    document.getElementById('notes').replaceChildren(...notes.map((n) => el('div', { class: 'notice' }, n)));
  }

  function renderCharts(r) {
    const names = r.step_names;
    const keys = [...MAIN_STEPS, 'lab', 'xray'];
    const s = r.selected;
    const yMin = { beginAtZero: true, grace: '10%', title: { display: true, text: 'นาที' } };
    const yCount = { beginAtZero: true, grace: '10%', ticks: { precision: 0 }, title: { display: true, text: 'ครั้ง' } };
    const noLegend = { legend: { display: false } };
    const x = { grid: { display: false } };

    chart('chSteps', {
      type: 'bar',
      data: { labels: keys.map((k) => names[k] + (k === 'lab' || k === 'xray' ? '*' : '')), datasets: [{ data: keys.map((k) => s[k].avg), backgroundColor: keys.map((k) => STEP_COLOR[k]), borderRadius: 4, maxBarThickness: 64 }] },
      options: { plugins: { ...noLegend, tooltip: { callbacks: { label: (c) => `${fmt(c.parsed.y, 1)} นาที`, afterLabel: (c) => `จาก ${fmt(s[keys[c.dataIndex]].n)} visit` } } }, scales: { x, y: yMin } },
      plugins: [barLabels(1)],
    }, s.measured > 0);

    const total = r.by_type.reduce((a, t) => a + t.visits, 0);
    const missing = r.by_type.some((t) => !t.type);
    document.getElementById('typeDesc').textContent = missing ? 'ระบุประเภท รพ. ได้ที่หน้า "จัดการโรงพยาบาล"' : 'ร้อยละของจำนวนครั้งบริการ';
    chart('chType', {
      type: 'doughnut',
      data: { labels: r.by_type.map((t) => `${t.name} ${fmt((t.visits * 100) / total, 1)}%`), datasets: [{ data: r.by_type.map((t) => t.visits), backgroundColor: r.by_type.map((t) => TYPE_COLOR[t.type] || '#94a3b8'), borderColor: '#fff', borderWidth: 2 }] },
      options: { cutout: '58%', plugins: { legend: { position: 'bottom' }, tooltip: { callbacks: { label: (c) => `${fmt(c.parsed)} ครั้ง · ${fmt(r.by_type[c.dataIndex].hospitals)} แห่ง` } } } },
    }, total > 0);

    const volume = (id, list, label, title, plugins) =>
      chart(id, {
        type: 'bar',
        data: { labels: list.map(label), datasets: [{ data: list.map((d) => d.visits), backgroundColor: VOLUME, borderRadius: 4, maxBarThickness: 56 }] },
        options: { plugins: { ...noLegend, tooltip: { callbacks: { title: (c) => title(list[c[0].dataIndex]), label: (c) => `${fmt(c.parsed.y)} ครั้ง` } } }, scales: { x, y: yCount } },
        plugins,
      }, s.visits > 0);
    volume('chMonth', r.by_month, (m) => monthName(m.start), (m) => monthName(m.start), [barLabels(0)]);
    const weekTitle = (w) => `สัปดาห์เริ่ม ${thDate(w.start)}`;
    volume('chWeek', r.by_week, (w) => dayName(w.start), weekTitle, []);

    const line = (color) => ({ borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 4, tension: 0 });
    chart('chWeekAvg', {
      type: 'line',
      data: {
        labels: r.by_week.map((w) => dayName(w.start)),
        datasets: [
          { label: 'เวลารวมเฉลี่ย (นาที)', data: r.by_week.map((w) => w.avg), ...line(VOLUME) },
          { label: 'เป้าหมาย 120 นาที', data: r.by_week.map(() => 120), borderColor: '#dc2626', backgroundColor: '#dc2626', borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0 },
        ],
      },
      options: { interaction: { mode: 'index', intersect: false }, plugins: { tooltip: { callbacks: { title: (c) => weekTitle(r.by_week[c[0].dataIndex]) } } }, scales: { x, y: yMin } },
    }, s.measured > 0);

    const fyLabels = r.trend.map((t) => `ปีงบ ${t.fy}`);
    chart('chTrend', {
      type: 'line',
      data: { labels: fyLabels, datasets: MAIN_STEPS.map((k) => ({ label: names[k], data: r.trend.map((t) => t[k].avg), ...line(STEP_COLOR[k]) })) },
      options: { interaction: { mode: 'index', intersect: false }, plugins: { tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 1)} นาที` } } }, scales: { x: { ...x, offset: true }, y: yMin } },
    }, r.trend.some((t) => t.measured));
    chart('chTrendVisits', {
      type: 'bar',
      data: { labels: fyLabels, datasets: [{ data: r.trend.map((t) => t.visits || null), backgroundColor: VOLUME, borderRadius: 4, maxBarThickness: 56 }] },
      options: { plugins: { ...noLegend, tooltip: { callbacks: { label: (c) => `${fmt(c.parsed.y)} ครั้ง`, afterLabel: (c) => `${fmt(r.trend[c.dataIndex].hospitals)} แห่ง · ${fmt(r.trend[c.dataIndex].days)} วัน` } } }, scales: { x, y: yCount } },
      plugins: [barLabels(0)],
    }, r.trend.some((t) => t.visits));
  }

  function pickHospital(h) {
    form.hospcode.value = h.hospcode;
    load();
    window.scrollTo({ top: form.offsetTop - 10, behavior: 'smooth' });
  }

  function renderTables(r) {
    renderTable(
      document.getElementById('tbHosp'),
      [
        { label: 'โรงพยาบาล', key: 'hospname' },
        { label: 'ประเภท', render: (h) => h.type || '-' },
        { label: 'ครั้งบริการ', num: true, render: (h) => fmt(h.visits) },
        { label: 'ข้อมูลครบ', num: true, render: (h) => (h.pct_complete === null ? '-' : `${fmt(h.pct_complete, 1)}%`) },
        { label: 'เวลารวม', num: true, render: (h) => minPill(h.total.avg) },
        { label: '≤ 120 นาที', num: true, render: (h) => pctPill(h.pct_within) },
        ...[...MAIN_STEPS, 'lab', 'xray'].map((k) => ({ label: r.step_names[k] + (k === 'lab' || k === 'xray' ? '*' : ''), num: true, render: (h) => fmt(h[k].avg, 1) })),
      ],
      r.by_hospital,
      pickHospital,
    );
    renderTable(
      document.getElementById('tbCoverage'),
      [
        { label: 'โรงพยาบาล', key: 'hospname' },
        { label: 'ข้อมูลเริ่มตั้งแต่', render: (h) => thDate(h.first_date) },
        ...r.years.map((y, i) => ({
          label: `ปีงบ ${y}`,
          num: true,
          render: (h) => (h.years[i].visits ? `${fmt(h.years[i].visits)} (${fmt(h.years[i].days)} วัน)` : el('span', { class: 'pill warn' }, 'ยังไม่มีข้อมูล')),
        })),
      ],
      r.coverage,
      pickHospital,
    );
  }

  function renderYears(r) {
    document.getElementById('yearSpan').textContent = `ปีงบ ${r.years[0]}–${r.years[2]}`;
    document.getElementById('fyButtons').replaceChildren(
      ...r.years.map((y) =>
        el('button', { type: 'button', class: y === r.filter.fy ? '' : 'ghost', 'aria-pressed': String(y === r.filter.fy), onclick: () => { state.fy = y; load(); } }, `ปีงบ ${y}`),
      ),
    );
    document.querySelectorAll('.fy').forEach((n) => { n.textContent = `(ปีงบ ${r.filter.fy})`; });
  }

  let seq = 0;
  async function load() {
    const mine = ++seq;
    const p = new URLSearchParams({ period: form.period.value, complete_only: form.complete_only.checked ? '1' : '0' });
    if (state.fy) p.set('fy', state.fy);
    if (form.hospcode.value) p.set('hospcode', form.hospcode.value);
    try {
      const { result } = await apiFetch(`/api/dashboard/fiscal?${p}`);
      if (mine !== seq) return; // มีการเลือกตัวกรองใหม่ระหว่างรอ
      state.fy = result.filter.fy;
      renderYears(result);
      renderNotes(result);
      renderKpis(result);
      renderCharts(result);
      renderTables(result);
      p.set('fy', state.fy);
      history.replaceState(null, '', `?${p}`);
    } catch (e) {
      if (mine !== seq) return;
      if (e.status === 401 || e.status === 403) document.getElementById('loginNotice').hidden = false;
      document.getElementById('kpis').replaceChildren(el('div', { class: 'kpi' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    }
  }

  form.addEventListener('submit', (ev) => ev.preventDefault());
  form.hospcode.addEventListener('change', load);
  form.period.addEventListener('change', load);
  form.complete_only.addEventListener('change', load);

  (async function init() {
    const q = new URLSearchParams(location.search);
    state.fy = q.get('fy');
    if (q.get('period') === 'all') form.period.value = 'all';
    if (q.get('complete_only') === '0') form.complete_only.checked = false;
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
