'use strict';
/* global el, fmt, thDate, apiFetch, renderTable, getToken, TOKEN_KEY */
(function () {
  const loginCard = document.getElementById('loginCard');
  const area = document.getElementById('adminArea');
  const hospForm = document.getElementById('hospForm');

  function showArea(on) {
    loginCard.hidden = on;
    area.hidden = !on;
  }

  function ago(ts) {
    if (!ts) return el('span', { class: 'pill bad' }, 'ยังไม่เคยส่ง');
    const t = Date.parse(`${ts.replace(' ', 'T')}Z`);
    const h = (Date.now() - t) / 3600000;
    const cls = h <= 24 ? 'good' : h <= 72 ? 'warn' : 'bad';
    const txt = h < 1 ? `${Math.round(h * 60)} นาทีที่แล้ว` : h < 48 ? `${Math.round(h)} ชม.ที่แล้ว` : `${Math.round(h / 24)} วันที่แล้ว`;
    return el('span', { class: `pill ${cls}`, title: new Date(t).toLocaleString('th-TH') }, txt);
  }

  // เทียบ commit ของ sender ที่ รพ. กับเซิร์ฟเวอร์ สสจ. เพื่อดูว่า รพ. ไหนยังไม่อัปเดต
  function senderVer(h, serverVersion) {
    if (!h.sender_version) return el('span', { class: 'muted', title: 'sender รุ่นเก่าไม่ส่งเวอร์ชันมา หรือยังไม่เคยส่ง' }, '-');
    const same = h.sender_version === serverVersion;
    const seen = h.sender_seen_at ? new Date(`${h.sender_seen_at.replace(' ', 'T')}Z`).toLocaleString('th-TH') : '';
    return el('span', { class: `pill ${same ? 'good' : 'warn'}`, title: `${same ? 'ตรงกับเซิร์ฟเวอร์ สสจ.' : `เซิร์ฟเวอร์ สสจ. = ${serverVersion}`} · ล่าสุด ${seen}` }, h.sender_version);
  }

  async function loadHospitals() {
    const { result, server_version: serverVersion } = await apiFetch('/api/admin/hospitals');
    const verNote = document.getElementById('serverVersion');
    if (verNote) verNote.textContent = serverVersion || '-';
    renderTable(
      document.getElementById('tbHosp'),
      [
        { label: 'รหัส', key: 'hospcode' },
        { label: 'โรงพยาบาล', key: 'hospname' },
        { label: 'อำเภอ', render: (h) => h.district || '-' },
        { label: 'ประเภท', render: (h) => ({ A: 'รพ.ศูนย์', S: 'รพ.ทั่วไป', F: 'รพ.ชุมชน' })[h.hosp_type] || el('span', { class: 'pill warn' }, 'ยังไม่ระบุ') },
        { label: 'สถานะ', render: (h) => (h.isactive ? 'ใช้งาน' : 'ปิด') },
        { label: 'API Key', render: (h) => (h.has_key ? 'มีแล้ว' : el('span', { class: 'muted' }, 'ยังไม่มี')) },
        { label: 'ส่งข้อมูลล่าสุด', render: (h) => ago(h.last_submit) },
        { label: 'visit_date ล่าสุด', render: (h) => thDate(h.last_visit_date) },
        { label: 'Visit ทั้งหมด', num: true, render: (h) => fmt(h.total_visits) },
        { label: 'ห้องตรวจ', num: true, render: (h) => fmt(h.clinics) },
        { label: 'เวอร์ชัน sender', render: (h) => senderVer(h, serverVersion) },
        {
          label: '',
          render: (h) =>
            el(
              'span',
              {},
              el('button', { type: 'button', class: 'ghost', onclick: () => fillForm(h) }, 'แก้ไข'),
              ' ',
              el('button', { type: 'button', onclick: () => genKey(h) }, 'สร้าง Key'),
            ),
        },
      ],
      result,
    );
  }

  const SCREEN_STATUS = {
    configured: ['good', 'รหัสที่ รพ. ตั้งใช้ได้'],
    auto: ['good', 'ตัวส่งพบจุดคัดกรองเอง'],
    candidates: ['warn', 'ต้องเลือกแผนก'],
    configured_no_time: ['bad', 'มีคิวแต่ไม่กดรับ/กดเสร็จ'],
    no_queue: ['bad', 'รพ. ไม่ได้ใช้คิวแผนก'],
    few_visits: ['warn', 'visit น้อย ยังสรุปไม่ได้'],
  };

  async function loadScreen(openCode) {
    const { result } = await apiFetch('/api/admin/screen');
    const using = (h) => {
      if (h.screen_depcode === '-') return `${h.report ? h.report.configured : '-'} (ปิดการหาเอง)`;
      if (h.screen_depcode) return `${h.screen_depcode} (สสจ. เลือก)`;
      if (!h.report) return '-';
      if (h.report.custom_sql) return 'ตาม SQL ของ รพ.';
      return h.report.codes.length ? `${h.report.codes.join(', ')} (หาเอง)` : h.report.configured;
    };
    renderTable(document.getElementById('tbScreen'), [
      { label: 'รหัส', key: 'hospcode' },
      { label: 'โรงพยาบาล', key: 'hospname' },
      { label: 'ผลตรวจ', render: (h) => {
        const [cls, label] = h.report ? SCREEN_STATUS[h.report.status] : ['warn', 'รอตัวส่งรุ่นใหม่'];
        return el('span', {}, el('span', { class: `pill ${cls}` }, label), h.report && h.report.custom_sql ? el('div', { class: 'muted' }, 'ใช้ SQL ของ รพ. เอง') : null);
      } },
      { label: 'รหัสที่ รพ. ตั้ง', render: (h) => (h.report ? h.report.configured : '-') },
      { label: 'รหัสที่ใช้', render: using },
      { label: 'มีเวลาคัดกรอง 7 วัน', num: true, render: (h) => (h.visits ? `${fmt((h.with_scr * 100) / h.visits)}% ของ ${fmt(h.visits)}` : '-') },
      { label: '', render: (h) => el('button', { type: 'button', class: 'ghost', onclick: () => showScreen(h) }, 'ดูแผนก / เลือก') },
    ], result);
    const open = result.find((h) => h.hospcode === openCode);
    if (open) showScreen(open);
  }

  function showScreen(h) {
    const box = document.getElementById('screenDetail');
    const deps = h.report ? h.report.departments : [];
    const chosen = h.screen_depcode === '-' ? [] : h.screen_depcode.split(',').filter(Boolean);
    const input = el('input', { value: chosen.join(','), placeholder: 'เช่น 010,011', style: 'width:200px', 'aria-label': 'depcode ที่เลือก' });
    const msg = el('span', { class: 'muted', role: 'status' });
    const save = async (value) => {
      try {
        await apiFetch(`/api/admin/hospitals/${encodeURIComponent(h.hospcode)}/screen`, { method: 'POST', body: { screen_depcode: value } });
        await loadScreen(h.hospcode);
      } catch (e) {
        msg.textContent = e.message;
      }
    };
    const toggle = (code, on) => {
      const cur = input.value.split(',').map((x) => x.trim()).filter((x) => x && x !== code);
      input.value = (on ? [...cur, code] : cur).join(',');
    };
    const table = el('table', {});
    renderTable(table, [
      { label: 'เลือก', render: (d) => el('input', { type: 'checkbox', checked: chosen.includes(d.depcode), 'aria-label': `เลือก ${d.depcode}`, onchange: (ev) => toggle(d.depcode, ev.target.checked) }) },
      { label: 'depcode', key: 'depcode' },
      { label: 'แผนก', render: (d) => el('span', {}, d.name || '-', ' ', d.screen_name ? el('span', { class: 'pill good' }, 'ชื่อเป็นจุดคัดกรอง') : null) },
      { label: 'visit ที่มีคิว', num: true, render: (d) => fmt(d.visits) },
      { label: 'เวลาครบ', num: true, render: (d) => fmt(d.usable) },
      { label: 'เสร็จก่อนพบแพทย์', num: true, render: (d) => (d.pairs ? `${fmt((d.before * 100) / d.pairs)}%` : '-') },
      { label: 'ใช้เวลา (มัธยฐาน)', num: true, render: (d) => (d.median_min === null ? '-' : `${fmt(d.median_min)} นาที`) },
    ], deps);
    const r = h.report;
    box.replaceChildren(
      el('h3', { style: 'margin:18px 0 4px' }, `${h.hospname} (${h.hospcode})`),
      el('p', { class: 'desc' }, r ? `คิวของ ${thDate(r.from)} ถึง ${thDate(r.to)} · visit OPD ${fmt(r.visits)} · จุดคัดกรองที่ถูกต้องควรเสร็จก่อนพบแพทย์เกือบทุกราย` : 'ยังไม่มีผลตรวจ จะแสดงหลัง รพ. ได้ตัวส่งรุ่นใหม่ ถ้าทราบรหัสแล้วระบุได้เลย'),
      deps.length ? el('div', { class: 'table-wrap' }, table) : '',
      el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px' },
        el('label', {}, 'depcode ที่ใช้ ', input),
        el('button', { type: 'button', onclick: () => (input.value.trim() ? save(input.value) : (msg.textContent = 'เลือกแผนกหรือพิมพ์ depcode ก่อน')) }, 'บันทึกรหัส'),
        el('button', { type: 'button', class: 'ghost', onclick: () => save('') }, 'ให้ตัวส่งหาเอง'),
        el('button', { type: 'button', class: 'ghost', onclick: () => save('-') }, 'ใช้เฉพาะรหัสที่ รพ. ตั้ง'), msg),
      r && r.other.length ? el('details', { style: 'margin-top:10px' }, el('summary', {}, 'แหล่งเวลาอื่นใน HOSxP (จำนวน visit ยังไม่ได้นำมาใช้)'), el('p', { class: 'muted' }, r.other.map((o) => `${o.source} ${fmt(o.visits)}`).join(' · '))) : '',
    );
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function fillForm(h) {
    hospForm.hospcode.value = h.hospcode;
    hospForm.hospname.value = h.hospname;
    hospForm.district.value = h.district || '';
    hospForm.hosp_type.value = h.hosp_type || '';
    hospForm.isactive.value = h.isactive ? '1' : '0';
    hospForm.scrollIntoView({ behavior: 'smooth' });
  }

  async function genKey(h) {
    const box = document.getElementById('credBox');
    try {
      const r = await apiFetch(`/api/admin/hospitals/${encodeURIComponent(h.hospcode)}/credentials`, { method: 'POST', body: {} });
      box.replaceChildren(
        el(
          'div',
          { class: 'ok-box' },
          el('b', {}, `Key ใหม่ของ ${h.hospname} (${h.hospcode})`),
          el('div', {}, 'api_key: ', el('code', {}, r.api_key)),
          el('div', {}, 'secret_key: ', el('code', {}, r.secret_key)),
          el('div', { class: 'muted' }, r.message),
        ),
      );
      box.scrollIntoView({ behavior: 'smooth' });
      loadHospitals();
    } catch (e) {
      box.replaceChildren(el('div', { class: 'notice' }, e.message));
    }
  }

  document.getElementById('loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById('loginMsg');
    msg.textContent = '';
    try {
      const r = await apiFetch('/api/admin/login', { method: 'POST', body: { password: ev.target.password.value } });
      sessionStorage.setItem(TOKEN_KEY, r.token);
      ev.target.reset();
      showArea(true);
      loadHospitals();
      loadScreen();
    } catch (e) {
      msg.textContent = e.message;
    }
  });

  hospForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const box = document.getElementById('credBox');
    try {
      await apiFetch('/api/admin/hospitals', {
        method: 'POST',
        body: { hospcode: hospForm.hospcode.value, hospname: hospForm.hospname.value, district: hospForm.district.value, hosp_type: hospForm.hosp_type.value, isactive: hospForm.isactive.value },
      });
      box.replaceChildren(el('div', { class: 'ok-box' }, `บันทึก ${hospForm.hospcode.value} เรียบร้อย`));
      hospForm.reset();
      loadHospitals();
    } catch (e) {
      box.replaceChildren(el('div', { class: 'notice' }, e.message));
    }
  });

  document.getElementById('logout').addEventListener('click', () => {
    sessionStorage.removeItem(TOKEN_KEY);
    fetch('/api/admin/logout', { method: 'POST' }).catch(() => {});
    showArea(false);
  });

  if (getToken()) {
    showArea(true);
    loadScreen().catch(() => {});
    loadHospitals().catch(() => {
      sessionStorage.removeItem(TOKEN_KEY);
      showArea(false);
    });
  }
})();
