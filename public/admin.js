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

  async function loadHospitals() {
    const { result } = await apiFetch('/api/admin/hospitals');
    renderTable(
      document.getElementById('tbHosp'),
      [
        { label: 'รหัส', key: 'hospcode' },
        { label: 'โรงพยาบาล', key: 'hospname' },
        { label: 'อำเภอ', render: (h) => h.district || '-' },
        { label: 'สถานะ', render: (h) => (h.isactive ? 'ใช้งาน' : 'ปิด') },
        { label: 'API Key', render: (h) => (h.has_key ? 'มีแล้ว' : el('span', { class: 'muted' }, 'ยังไม่มี')) },
        { label: 'ส่งข้อมูลล่าสุด', render: (h) => ago(h.last_submit) },
        { label: 'visit_date ล่าสุด', render: (h) => thDate(h.last_visit_date) },
        { label: 'Visit ทั้งหมด', num: true, render: (h) => fmt(h.total_visits) },
        { label: 'ห้องตรวจ', num: true, render: (h) => fmt(h.clinics) },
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

  function fillForm(h) {
    hospForm.hospcode.value = h.hospcode;
    hospForm.hospname.value = h.hospname;
    hospForm.district.value = h.district || '';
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
        body: { hospcode: hospForm.hospcode.value, hospname: hospForm.hospname.value, district: hospForm.district.value, isactive: hospForm.isactive.value },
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
    showArea(false);
  });

  if (getToken()) {
    showArea(true);
    loadHospitals().catch(() => {
      sessionStorage.removeItem(TOKEN_KEY);
      showArea(false);
    });
  }
})();
