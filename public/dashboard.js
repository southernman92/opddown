'use strict';
/* global helpBtn, Chart, el, fmt, thDate, todayISO, apiFetch, pctPill, minPill, minBand, renderTable */
(function () {
  const form = document.getElementById('filters');
  const charts = {};
  const C = { good: '#16a34a', ok: '#facc15', near: '#f97316', warn: '#d97706', bad: '#dc2626', brand: '#5b21b6', brand2: '#7c3aed', blue: '#2563eb', gray: '#94a3b8' };
  Chart.defaults.font.family = getComputedStyle(document.documentElement).fontFamily;
  Chart.defaults.font.size = 12.5;
  Chart.defaults.maintainAspectRatio = false;

  function setRange(from, to) {
    form.date_from.value = from;
    form.date_to.value = to;
  }

  function params() {
    const p = new URLSearchParams();
    for (const k of ['date_from', 'date_to', 'hospcode', 'clinic_code', 'service_type', 'clinic_type', 'target']) {
      if (form[k].value) p.set(k, form[k].value);
    }
    p.set('kpi_only', form.kpi_only.checked ? '1' : '0');
    p.set('complete_only', form.complete_only.checked ? '1' : '0');
    return p;
  }

  function chart(id, config) {
    if (charts[id]) charts[id].destroy();
    charts[id] = new Chart(document.getElementById(id), config);
  }

  const colorFor = (m, target) => C[minBand(m, target)] || C.gray;

  function renderKpis(o, target) {
    const box = document.getElementById('kpis');
    const kpi = (topic, label, value, unit, hint, accent) =>
      el('div', { class: `kpi${accent ? ' accent' : ''}` }, el('div', { class: 'label' }, label, ' ', helpBtn(topic)), el('div', { class: 'value' }, value, unit ? el('small', {}, unit) : null), hint ? el('div', { class: 'hint' }, hint) : null);
    box.replaceChildren(
      kpi('d.visits', 'จำนวน Visit', fmt(o.visits), 'ครั้ง', form.kpi_only.checked ? 'นับทุก visit ที่ส่งมา ไม่รวม ER / Telemedicine' : 'นับทุก visit ที่ส่งมา'),
      kpi('d.complete', 'ข้อมูลครบถ้วน', fmt(o.pct_complete, 1), '%', `${fmt(o.complete)} จาก ${fmt(o.visits)} ครั้ง มีเวลาคัดกรองและพบแพทย์`),
      kpi('d.within', `ผ่านเป้าหมาย ≤ ${target} นาที`, o.pct_within === null ? '-' : fmt(o.pct_within, 1), '%', `${fmt(o.within_target)} จาก ${fmt(o.measured)} visit`, true),
      kpi('d.avg', 'เวลาเฉลี่ย', fmt(o.avg, 1), 'นาที', `มัธยฐาน ${fmt(o.median, 0)} · P90 ${fmt(o.p90, 0)} นาที`),
      kpi('d.service', 'เวลารับบริการจริง (เฉลี่ย)', fmt(o.avg_service, 1), 'นาที', 'ผลรวมช่วงเวลาที่มีบันทึก stage'),
      kpi('d.wait', 'เวลารอคอยระหว่างขั้นตอน', fmt(o.avg_wait, 1), 'นาที', 'รวมเวลาที่ไม่มีบันทึกขั้นตอน'),
      kpi('d.doctors', 'แพทย์ที่ตรวจรักษา', fmt(o.doctors || 0), 'คน', 'provider type 01 (นับไม่ซ้ำ)'),
      kpi('d.lab', 'ส่งตรวจ Lab/X-ray', o.visits ? fmt((o.with_investigation * 100) / o.visits, 1) : '-', '%', `Consult ${fmt(o.with_consult)} visit`),
    );
  }

  // เหตุที่ รพ. ไม่มีแท่ง: [ข้อความสั้นบนกราฟ, คำอธิบายใต้กราฟ]
  const NO_AVG = {
    never_sent: ['ยังไม่เคยส่งข้อมูล', () => 'ยังไม่เคยส่งข้อมูลเข้าระบบ'],
    no_visits: ['ไม่มี visit ช่วงนี้', () => 'ไม่มี visit ตามช่วงวันที่และตัวกรองที่เลือก'],
    no_scr: ['ไม่มีเวลาคัดกรอง', (h) => `ส่งมา ${fmt(h.visits)} visit มีเวลาพบแพทย์ ${fmt(h.with_pe)} visit แต่ไม่มีเวลาคัดกรองเลย`],
    no_pe: ['ไม่มีเวลาพบแพทย์', (h) => `ส่งมา ${fmt(h.visits)} visit มีเวลาคัดกรอง ${fmt(h.with_scr)} visit แต่ไม่มีเวลาพบแพทย์เลย`],
    no_scr_pe: ['ขาดทั้งสองเวลา', (h) => `ส่งมา ${fmt(h.visits)} visit แต่ไม่มีทั้งเวลาคัดกรองและเวลาพบแพทย์`],
    not_both: ['ไม่มี visit ที่เวลาครบ', (h) => `ส่งมา ${fmt(h.visits)} visit มีเวลาคัดกรอง ${fmt(h.with_scr)} visit และพบแพทย์ ${fmt(h.with_pe)} visit แต่ไม่มี visit ใดที่มีครบทั้งสองอย่างและใช้เวลาไม่เกิน 24 ชั่วโมง`],
    no_stage: ['ไม่มีเวลาขั้นตอน', (h) => `ส่งมา ${fmt(h.visits)} visit แต่ไม่มีเวลาของขั้นตอนใดเลย`],
  };
  const LOW_COMPLETE = 50; // % ข้อมูลครบที่ต่ำกว่านี้ ให้เตือนว่าค่าเฉลี่ยอาจไม่แทนผู้ป่วยทั้งหมด

  /** เขียนเหตุผลแนวตั้งตรงตำแหน่งที่ไม่มีแท่ง */
  const emptyLabels = (hosp) => ({
    id: 'emptyLabels',
    afterDatasetsDraw({ ctx, chartArea, scales }) {
      ctx.save();
      ctx.font = `12px ${Chart.defaults.font.family}`;
      ctx.fillStyle = '#475569';
      ctx.textBaseline = 'middle';
      hosp.forEach((h, i) => {
        if (!h.no_avg) return;
        ctx.save();
        ctx.translate(scales.x.getPixelForValue(i), chartArea.bottom - 6);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(NO_AVG[h.no_avg][0], 0, 0);
        ctx.restore();
      });
      ctx.restore();
    },
  });

  function renderWhy(r, hosp, shortName) {
    const box = document.getElementById('hospWhy');
    const missing = hosp.filter((h) => h.no_avg);
    const low = r.filter.complete_only ? hosp.filter((h) => h.measured && h.pct_complete < LOW_COMPLETE) : [];
    const list = (rows, text) => el('ul', {}, ...rows.map((h) => el('li', {}, el('b', {}, shortName(h.hospname)), ` ${text(h)}`)));
    const parts = [];
    if (missing.length) parts.push(el('h3', {}, 'โรงพยาบาลที่ไม่มีแท่ง'), list(missing, (h) => NO_AVG[h.no_avg][1](h)));
    if (low.length) {
      parts.push(
        el('h3', {}, 'ค่าเฉลี่ยที่ยังไม่แทนผู้ป่วยทั้งหมด'),
        list(low, (h) => `คิดจาก ${fmt(h.measured)} visit ที่ข้อมูลครบ จากทั้งหมด ${fmt(h.visits)} visit (${fmt(h.pct_complete, 1)}%) ใน ${fmt(h.measured_days)} วัน`),
      );
    }
    if (r.filter.complete_only && (low.length || missing.some((h) => h.visits))) {
      const all = el('button', { type: 'button', class: 'ghost' }, 'ดูค่าเฉลี่ยจากทุก visit');
      all.addEventListener('click', () => {
        form.complete_only.checked = false;
        load();
      });
      parts.push(
        el('p', {}, 'ค่าเฉลี่ยคิดเฉพาะ visit ที่มีทั้งเวลาคัดกรองและเวลาพบแพทย์ ตรวจสิ่งที่ขาดและวิธีแก้ได้ที่หน้า ', el('a', { href: '/quality.html' }, 'คุณภาพข้อมูล')),
        el('p', {}, all, ' ค่านี้อาจต่ำกว่าจริง เพราะ visit ที่ไม่มีเวลาขั้นตอนใดเลยนับเป็น 0 นาที'),
      );
    }
    box.replaceChildren(...parts);
    box.hidden = !parts.length;
  }

  function renderCharts(r) {
    const t = r.filter.target;
    const hosp = r.by_hospital;
    const shortName = (n) => String(n || '').replace(/^โรงพยาบาล/, 'รพ.');
    renderWhy(r, hosp, shortName);
    chart('chHosp', {
      type: 'bar',
      plugins: [emptyLabels(hosp)],
      data: {
        labels: hosp.map((h) => shortName(h.hospname)),
        datasets: [
          { label: 'เวลาเฉลี่ย (นาที)', data: hosp.map((h) => h.avg), backgroundColor: hosp.map((h) => colorFor(h.avg, t)), borderRadius: 4 },
          { type: 'line', label: `เป้าหมาย ${t} นาที`, data: hosp.map(() => t), borderColor: C.bad, borderDash: [6, 4], pointRadius: 0, borderWidth: 1.5 },
        ],
      },
      options: {
        plugins: { tooltip: { callbacks: { afterLabel: (ctx) => (ctx.datasetIndex === 0 ? `ผ่านเป้าหมาย ${fmt(hosp[ctx.dataIndex].pct_within, 1)}% · ${fmt(hosp[ctx.dataIndex].measured)} visit` : '') } } },
        scales: { y: { beginAtZero: true, title: { display: true, text: 'นาที' } }, x: { ticks: { autoSkip: false, maxRotation: 60, minRotation: 30 } } },
      },
    });

    const st = r.by_stage;
    // ขั้นตอนที่เวลาครบต่ำกว่า 80% ของ visit ที่มีรายการ: ค่าเฉลี่ยมาจากผู้ป่วยบางส่วน
    const part = st.filter((s) => s.incomplete && s.visits / (s.visits + s.incomplete) < 0.8);
    const note = document.getElementById('stageNote');
    note.hidden = !part.length;
    note.replaceChildren(
      ...part.map((s) => el('p', {}, `${s.stage_name}: เวลาครบ ${fmt(s.visits)} จาก ${fmt(s.visits + s.incomplete)} visit ที่มีรายการ (${fmt((s.visits * 100) / (s.visits + s.incomplete), 0)}%) ค่าเฉลี่ยจึงมาจากผู้ป่วยบางส่วน`)),
      part.some((s) => s.stage_code === 'DRUG') ? el('p', {}, 'visit ที่ไม่มีเวลาจ่ายยาเสร็จ เวลารวมสิ้นสุดที่ขั้นตอนก่อนหน้า จึงอาจสั้นกว่าจริง') : '',
    );
    chart('chStage', {
      type: 'bar',
      data: {
        labels: st.map((s) => `${s.stage_code} ${s.stage_name}`),
        datasets: [{ label: 'นาทีเฉลี่ย', data: st.map((s) => s.avg), backgroundColor: st.map((s) => (s.stage_code === 'WAIT' ? C.warn : C.brand2)), borderRadius: 4 }],
      },
      options: {
        indexAxis: 'y',
        plugins: { legend: { display: false }, tooltip: { callbacks: { afterLabel: (ctx) => `${fmt(st[ctx.dataIndex].visits)} visit${st[ctx.dataIndex].incomplete ? ` · บันทึกไม่ครบอีก ${fmt(st[ctx.dataIndex].incomplete)} visit` : ''}` } } },
        scales: { x: { beginAtZero: true, title: { display: true, text: 'นาที' } } },
      },
    });

    const days = r.by_day;
    chart('chDay', {
      type: 'line',
      data: {
        labels: days.map((d) => thDate(d.date)),
        datasets: [
          { label: 'เวลาเฉลี่ย (นาที)', data: days.map((d) => d.avg), borderColor: C.brand, backgroundColor: C.brand, yAxisID: 'y', tension: 0.25, spanGaps: true },
          { label: '% ผ่านเป้าหมาย', data: days.map((d) => d.pct_within), borderColor: C.blue, backgroundColor: C.blue, yAxisID: 'y1', tension: 0.25, spanGaps: true },
        ],
      },
      options: {
        interaction: { mode: 'index', intersect: false },
        scales: {
          y: { beginAtZero: true, title: { display: true, text: 'นาที' } },
          y1: { position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, title: { display: true, text: '%' } },
        },
      },
    });

    const hours = r.by_hour;
    chart('chHour', {
      data: {
        labels: hours.map((h) => `${String(h.hour).padStart(2, '0')}:00`),
        datasets: [
          { type: 'bar', label: 'จำนวน visit', data: hours.map((h) => h.visits), backgroundColor: '#ddd6fe', yAxisID: 'y', order: 2 },
          { type: 'line', label: 'เวลาเฉลี่ย (นาที)', data: hours.map((h) => h.avg), borderColor: C.brand, backgroundColor: C.brand, yAxisID: 'y1', order: 1, spanGaps: true, tension: 0.25 },
          {
            type: 'line',
            label: 'จำนวนแพทย์ที่ตรวจ (คน)',
            data: hours.map((h) => h.doctors || 0),
            borderColor: C.good,
            backgroundColor: C.good,
            borderDash: [5, 3],
            pointRadius: 3,
            yAxisID: 'y2',
            order: 0,
          },
        ],
      },
      options: {
        interaction: { mode: 'index', intersect: false },
        plugins: {
          tooltip: {
            callbacks: {
              afterLabel: (ctx) => {
                if (ctx.datasetIndex !== 2) return '';
                const h = hours[ctx.dataIndex];
                const lines = [`ตรวจ ${fmt(h.pe_visits || 0)} ครั้ง · ${h.patients_per_doctor === null || h.patients_per_doctor === undefined ? '-' : fmt(h.patients_per_doctor, 1)} ราย/แพทย์`];
                if (h.doctors_max && h.doctors_max !== h.doctors) lines.push(`สูงสุด ${fmt(h.doctors_max)} คน/วัน`);
                return lines;
              },
            },
          },
        },
        scales: {
          y: { beginAtZero: true, title: { display: true, text: 'visit' } },
          y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, title: { display: true, text: 'นาที' } },
          y2: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { precision: 0 }, title: { display: true, text: 'แพทย์ (คน)' } },
        },
      },
    });
  }

  function statCols(t) {
    return [
      { label: 'Visit', num: true, render: (r) => fmt(r.visits) },
      { label: 'ข้อมูลครบ', num: true, render: (r) => (r.pct_complete === null ? '-' : `${fmt(r.pct_complete, 1)}%`) },
      { label: 'เฉลี่ย (นาที)', num: true, render: (r) => minPill(r.avg, t) },
      { label: 'มัธยฐาน', num: true, render: (r) => fmt(r.median, 0) },
      { label: 'P90', num: true, render: (r) => fmt(r.p90, 0) },
      { label: `≤ ${t} นาที`, num: true, render: (r) => pctPill(r.pct_within) },
    ];
  }

  function renderTables(r) {
    const t = r.filter.target;
    renderTable(
      document.getElementById('tbHosp'),
      [
        { label: 'รหัส', key: 'hospcode' },
        { label: 'โรงพยาบาล', key: 'hospname' },
        ...statCols(t),
        {
          label: 'สัดส่วนผ่านเป้าหมาย',
          render: (h) => el('div', { class: 'bar' }, el('span', { style: `width:${h.pct_within || 0}%;background:${(h.pct_within || 0) >= 80 ? C.good : (h.pct_within || 0) >= 60 ? C.warn : C.bad}` })),
        },
      ],
      [...r.by_hospital].sort((a, b) => (b.pct_within ?? -1) - (a.pct_within ?? -1)),
      (h) => {
        form.hospcode.value = h.hospcode;
        loadClinics().then(load);
      },
    );
    renderTable(document.getElementById('tbTriage'), [{ label: 'Triage', key: 'name' }, ...statCols(t).slice(0, 3), statCols(t)[5]], r.by_triage);
    renderTable(document.getElementById('tbService'), [{ label: 'ประเภท', key: 'name' }, ...statCols(t).slice(0, 3), statCols(t)[5]], r.by_service_type);
    renderTable(document.getElementById('tbClinicType'), [{ label: 'ประเภท', key: 'name' }, ...statCols(t).slice(0, 3), statCols(t)[5]], r.by_clinic_type);
    renderTable(
      document.getElementById('tbClinic'),
      [{ label: 'โรงพยาบาล', key: 'hospname' }, { label: 'ห้องตรวจ', render: (c) => `${c.clinic_name} (${c.clinic_code})` }, ...statCols(t)],
      r.by_clinic,
    );
    renderTable(
      document.getElementById('tbLongest'),
      [
        { label: 'วันที่', render: (v) => thDate(v.visit_date) },
        { label: 'โรงพยาบาล', key: 'hospname' },
        { label: 'VN', key: 'vn' },
        { label: 'ห้องตรวจ', key: 'clinic' },
        { label: 'ประเภท', key: 'service_type' },
        { label: 'ลงทะเบียน', render: (v) => (v.time_regis || '').slice(11, 16) },
        { label: 'เสร็จสิ้น', render: (v) => (v.time_finished || '').slice(11, 16) },
        { label: 'รวม (นาที)', num: true, render: (v) => minPill(v.minute_usage, t) },
        { label: 'รอระหว่างขั้นตอน', num: true, render: (v) => fmt(v.wait, 0) },
        { label: 'ขั้นตอนที่นานที่สุด', render: (v) => (v.bottleneck ? `${v.bottleneck.stage_code} (${fmt(v.bottleneck.minutes, 0)} นาที)` : '-') },
      ],
      r.longest || [],
      (v) => openVisit(v.visit_id),
    );
    document.getElementById('tbLongest').hidden = !r.longest;
    document.getElementById('longestLogin').hidden = Boolean(r.longest);
  }

  async function openVisit(visitId) {
    const dlg = document.getElementById('dlgVisit');
    const body = document.getElementById('dlgBody');
    body.replaceChildren(el('div', { class: 'empty' }, 'กำลังโหลด...'));
    dlg.showModal();
    try {
      const { result: v } = await apiFetch(`/api/dashboard/visit/${encodeURIComponent(visitId)}`);
      document.getElementById('dlgTitle').textContent = `${v.hospname || v.hospcode} · VN ${v.vn}`;
      const d = v.minute_usage_detail || {};
      const finished = d.finished || v.time_finished;
      const meta = el(
        'div',
        { class: 'meta' },
        el('div', {}, el('b', {}, 'วันที่'), thDate(v.visit_date)),
        el('div', {}, el('b', {}, 'ห้องตรวจ'), `${v.clinic_code} (${v.clinic_type})`),
        el('div', {}, el('b', {}, 'Triage'), v.triage_level),
        el('div', {}, el('b', {}, 'เวลานัด'), v.time_appointment ? v.time_appointment.slice(11, 16) : '-'),
        el('div', {}, el('b', {}, 'มาถึง'), v.time_arrival ? v.time_arrival.slice(11, 16) : '-'),
        el('div', {}, el('b', {}, 'ลงทะเบียน'), v.time_regis.slice(11, 16)),
        el('div', {}, el('b', {}, 'เสร็จสิ้น'), finished.slice(11, 16)),
        el('div', {}, el('b', {}, 'รวม'), `${fmt(v.minute_usage)} นาที`),
        el('div', {}, el('b', {}, 'รับบริการจริง'), `${fmt(d.service, 0)} นาที`),
        el('div', {}, el('b', {}, 'รอระหว่างขั้นตอน'), `${fmt(d.wait, 0)} นาที`),
        el('div', {}, el('b', {}, 'เริ่มนับจาก'), d.start_basis === 'appointment' ? 'เวลานัด' : 'เวลาลงทะเบียน'),
        el('div', {}, el('b', {}, 'Lab/X-ray · Consult'), `${v.investigation} · ${v.consult}`),
      );
      const start = Date.parse(((d.start_basis === 'appointment' ? v.time_appointment : v.time_regis) || v.time_regis).replace(' ', 'T'));
      const end = Date.parse(finished.replace(' ', 'T'));
      const span = Math.max(end - start, 60000);
      const tl = el('div', { class: 'timeline' });
      for (const s of v.timestamps) {
        if (s.not_counted) {
          const day = s.time_end.slice(0, 10) === s.time_start.slice(0, 10) ? '' : `${thDate(s.time_end.slice(0, 10))} `;
          tl.append(el('div', { class: 'tl-row' }, el('div', {}, `${s.stage_code} ${s.stage_name}`), el('div', { class: 'muted' }, 'ไม่นับ: ผลออกหลังรับยา/ชำระเงิน'), el('div', { class: 'muted' }, `${s.time_start.slice(11, 16)}-${day}${s.time_end.slice(11, 16)}`)));
          continue;
        }
        const a = Date.parse(s.time_start.replace(' ', 'T'));
        const b = Date.parse(s.time_end.replace(' ', 'T'));
        const left = Math.max(0, ((a - start) / span) * 100);
        const width = Math.max(0.8, Math.min(100 - left, ((b - a) / span) * 100));
        tl.append(
          el(
            'div',
            { class: 'tl-row' },
            el('div', {}, `${s.stage_code} ${s.stage_name}`),
            el('div', { class: 'tl-track' }, el('div', { class: 'tl-seg', style: `left:${left}%;width:${width}%`, title: `${s.time_start.slice(11, 16)} - ${s.time_end.slice(11, 16)}` })),
            el('div', { class: 'muted' }, `${s.time_start.slice(11, 16)}-${s.time_end.slice(11, 16)} (${fmt((b - a) / 60000, 0)}′)`),
          ),
        );
      }
      if (!v.timestamps.length) tl.append(el('div', { class: 'empty' }, 'ไม่มีข้อมูล opd_visit_timestamp'));
      const dx = v.diagnosis.length ? el('p', { class: 'muted' }, `ICD-10: ${v.diagnosis.map((x) => `${x.diagcode || '-'} (type ${x.diagtype})`).join(', ')}`) : null;
      body.replaceChildren(meta, el('h4', {}, 'Timeline รายขั้นตอน'), tl, ...(dx ? [dx] : []));
    } catch (e) {
      body.replaceChildren(el('div', { class: 'empty' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    }
  }

  async function load(ev) {
    if (ev) ev.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const { result } = await apiFetch(`/api/dashboard/summary?${params()}`);
      document.getElementById('targetLabel').textContent = result.filter.target;
      renderKpis(result.overall, result.filter.target);
      renderCharts(result);
      renderTables(result);
      history.replaceState(null, '', `?${params()}`);
    } catch (e) {
      if (e.status === 401 || e.status === 403) document.getElementById('loginNotice').hidden = false;
      document.getElementById('kpis').replaceChildren(el('div', { class: 'kpi' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    } finally {
      btn.disabled = false;
    }
  }

  async function loadHospitals() {
    try {
      const { result } = await apiFetch('/api/dashboard/hospitals');
      for (const h of result) form.hospcode.append(el('option', { value: h.hospcode }, `${h.hospcode} ${h.hospname}`));
    } catch (e) {
      if (e.status === 401 || e.status === 403) document.getElementById('loginNotice').hidden = false;
    }
  }

  async function loadClinics() {
    const sel = form.clinic_code;
    sel.replaceChildren(el('option', { value: '' }, 'ทุกห้องตรวจ'));
    sel.disabled = !form.hospcode.value;
    if (!form.hospcode.value) return;
    const { result } = await apiFetch(`/api/dashboard/clinics?hospcode=${encodeURIComponent(form.hospcode.value)}`);
    for (const c of result) sel.append(el('option', { value: c.clinic_code }, `${c.clinic_name} (${c.clinic_code})`));
  }

  document.getElementById('btnToday').addEventListener('click', () => {
    setRange(todayISO(), todayISO());
    load();
  });
  document.getElementById('btnMonth').addEventListener('click', () => {
    const t = todayISO();
    setRange(`${t.slice(0, 8)}01`, t);
    load();
  });
  document.getElementById('dlgClose').addEventListener('click', () => document.getElementById('dlgVisit').close());
  form.hospcode.addEventListener('change', () => loadClinics());
  form.addEventListener('submit', load);

  (async function init() {
    const q = new URLSearchParams(location.search);
    const t = todayISO();
    const weekAgo = new Date(Date.now() - 13 * 86400000);
    const p = (n) => String(n).padStart(2, '0');
    setRange(q.get('date_from') || `${weekAgo.getFullYear()}-${p(weekAgo.getMonth() + 1)}-${p(weekAgo.getDate())}`, q.get('date_to') || t);
    for (const k of ['service_type', 'clinic_type', 'target']) if (q.get(k)) form[k].value = q.get(k);
    if (q.get('kpi_only') === '0') form.kpi_only.checked = false;
    if (q.get('complete_only') === '0') form.complete_only.checked = false;
    await loadHospitals();
    if (q.get('hospcode')) {
      form.hospcode.value = q.get('hospcode');
      await loadClinics().catch(() => {});
      if (q.get('clinic_code')) form.clinic_code.value = q.get('clinic_code');
    }
    load();
  })();
})();
