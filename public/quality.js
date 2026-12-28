'use strict';
/* global el, fmt, thDate, apiFetch, pctPill, renderTable, getToken */
(function () {
  const HOSP_KEY = 'opd_hosp_token'; // แยกจาก token ผู้ดูแล เก็บเฉพาะแท็บนี้ ไม่เก็บ Key
  const PAGE = 50;
  const $ = (id) => document.getElementById(id);
  const form = $('filters');
  let catalog = {};
  let clinic = null; // { hospcode, clinic_code, clinic_name }
  let offset = 0;
  let total = 0;

  const hospSession = () => {
    try {
      return JSON.parse(sessionStorage.getItem(HOSP_KEY));
    } catch {
      return null;
    }
  };
  const token = () => (hospSession() ? hospSession().token : getToken());
  // apiFetch ใส่ token ผู้ดูแลทับเสมอ หน้านี้ต้องเลือก token ของ รพ. ก่อน
  async function get(url) {
    const res = await fetch(url, { headers: token() ? { Authorization: `Bearer ${token()}` } : {} });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.message || `HTTP ${res.status}`), { status: res.status });
    return body.result;
  }

  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  function lastDays(n) {
    const to = new Date();
    to.setDate(to.getDate() - 1);
    const from = new Date(to);
    from.setDate(from.getDate() - n + 1);
    form.date_from.value = iso(from);
    form.date_to.value = iso(to);
  }
  const params = () => {
    const p = new URLSearchParams();
    for (const k of ['date_from', 'date_to', 'hospcode']) if (form[k].value) p.set(k, form[k].value);
    return p;
  };

  function renderOverview(r) {
    const o = r.overall;
    catalog = r.catalog;
    const kpi = (label, value, unit, hint, cls = '') =>
      el('div', { class: `kpi ${cls}` }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value, unit ? el('small', {}, unit) : null), el('div', { class: 'hint' }, hint));
    $('kpis').replaceChildren(
      kpi('Visit ที่ตรวจ', fmt(o.visits), 'visit', `${thDate(r.filter.date_from)} – ${thDate(r.filter.date_to)}`),
      kpi('ต้องแก้', fmt(o.fix), 'visit', `${fmt(o.pct_fix, 1)}% ของทั้งหมด`, 'accent'),
      kpi('ควรตรวจสอบเพิ่ม', fmt(o.check_only), 'visit', 'ไม่มีข้อที่ต้องแก้ แต่มีจุดผิดสังเกต'),
      kpi('เวลาครบถ้วน (OPD)', fmt(o.pct_complete, 1), '%', `ฐาน ${fmt(o.kpi_visits)} visit ไม่รวม ER`),
    );

    const withHints = r.by_hospital.filter((h) => h.hints.length);
    $('hintCard').hidden = !withHints.length;
    $('hints').replaceChildren(...withHints.map((h) => el('div', {}, el('b', {}, `${h.hospcode} ${h.hospname}`), el('ul', {}, h.hints.map((t) => el('li', {}, t))))));

    const level = (x) => el('span', { class: `pill ${x.level === 'fix' ? 'bad' : 'warn'}` }, x.level === 'fix' ? 'ต้องแก้' : 'ควรตรวจสอบ');
    renderTable($('tbIssue'), [
      { label: 'ปัญหา', key: 'label' },
      { label: '', render: (x) => el('span', { class: 'nowrap' }, level(x)) },
      { label: 'Visit', num: true, render: (x) => fmt(x.visits) },
      { label: '% ของทั้งหมด', num: true, render: (x) => `${fmt(x.pct, 1)}%` },
      { label: 'ตรวจใน HOSxP ที่', render: (x) => el('span', { class: 'muted' }, x.where) },
    ], r.issues, (x) => openList({ issue: x.code }));

    const g = (label, k) => ({ label, num: true, render: (x) => fmt(x.groups[k] || 0) });
    const cols = [
      { label: 'Visit', num: true, render: (x) => fmt(x.visits) },
      { label: 'ต้องแก้', num: true, render: (x) => fmt(x.fix) },
      { label: '% ต้องแก้', num: true, render: (x) => (x.pct_fix === null ? '-' : `${fmt(x.pct_fix, 1)}%`) },
      { label: 'เวลาครบถ้วน (OPD)', num: true, render: (x) => pctPill(x.pct_complete) },
      g('คัดกรอง', 'SCR'), g('พบแพทย์', 'PE'), g('วินิจฉัย', 'DX'), g('เวลาผิดปกติ', 'TIME'), g('Lab/X-ray/ยา/การเงิน', 'OPT'), g('อื่น ๆ', 'OTHER'),
    ];
    renderTable($('tbHosp'), [{ label: 'รหัส', key: 'hospcode' }, { label: 'โรงพยาบาล', key: 'hospname' }, ...cols], r.by_hospital, (h) => {
      form.hospcode.value = h.hospcode;
      clinic = null;
      refresh();
    });
    const whole = (c) => [c.no_scr && 'ไม่มีคัดกรองทั้งห้อง', c.no_pe && 'ไม่มีพบแพทย์ทั้งห้อง'].filter(Boolean).map((t) => [' ', el('span', { class: 'pill warn' }, t)]).flat();
    renderTable($('tbClinic'), [
      { label: 'โรงพยาบาล', render: (c) => c.hospname || c.hospcode },
      { label: 'ห้องตรวจ', render: (c) => el('span', {}, c.clinic_code === 'NA' ? 'ไม่ระบุห้องตรวจ' : c.clinic_name, whole(c)) },
      ...cols,
    ], r.by_clinic, (c) => openList({ clinic: c }));

    const keep = $('issue').value;
    const opts = (lv) => Object.values(catalog).filter((c) => c.level === lv).map((c) => el('option', { value: c.code }, c.label));
    $('issue').replaceChildren(
      el('option', { value: '' }, 'ทุกข้อที่ต้องแก้'), el('option', { value: '@check' }, 'ทุกข้อที่ควรตรวจสอบ'), el('option', { value: '@all' }, 'ทั้งหมด'),
      el('optgroup', { label: 'ต้องแก้' }, opts('fix')), el('optgroup', { label: 'ควรตรวจสอบ' }, opts('check')),
    );
    $('issue').value = keep;
  }

  function openList({ issue, clinic: c }) {
    if (issue !== undefined) $('issue').value = issue;
    if (c) {
      clinic = c;
      $('issue').value = '';
    }
    offset = 0;
    loadList();
    $('listCard').scrollIntoView({ behavior: 'smooth' });
  }

  function listParams() {
    const p = params();
    if (clinic) {
      p.set('hospcode', clinic.hospcode);
      p.set('clinic_code', clinic.clinic_code);
    }
    const v = $('issue').value;
    if (v.startsWith('@')) p.set('level', v.slice(1));
    else if (v) p.set('issue', v);
    return p;
  }

  function signOut(message) {
    sessionStorage.removeItem(HOSP_KEY);
    $('loginMsg').textContent = message || '';
    showSession();
  }

  function showSession() {
    const s = hospSession();
    const on = Boolean(token());
    $('hospLogin').hidden = on;
    $('listArea').hidden = !on;
    $('logout').hidden = !s;
    form.hospcode.disabled = Boolean(s);
    if (s) form.hospcode.value = s.hospcode;
    $('who').textContent = s ? `เข้าสู่ระบบในนาม ${s.hospcode}` : on ? 'เข้าสู่ระบบในนามผู้ดูแล สสจ.' : '';
    return on;
  }

  let listSeq = 0;
  async function loadList() {
    $('clinicTag').replaceChildren(...(clinic ? [el('button', { type: 'button', class: 'ghost', onclick: () => { clinic = null; offset = 0; loadList(); } }, `ห้องตรวจ ${clinic.clinic_name} ✕`)] : []));
    if (!showSession()) return;
    const mine = ++listSeq;
    const p = listParams();
    p.set('limit', PAGE);
    p.set('offset', offset);
    try {
      const r = await get(`/api/quality/visits?${p}`);
      if (mine !== listSeq) return;
      total = r.total;
      const tag = (code, v) => {
        const c = r.catalog[code];
        return el('span', { class: `pill ${c.level === 'fix' ? 'bad' : 'warn'}`, title: c.where }, code === 'REJECT' ? `${c.label}: ${v.message}` : c.label);
      };
      renderTable($('tbVisit'), [
        { label: 'วันที่', render: (v) => el('span', { class: 'nowrap' }, thDate(v.visit_date)) },
        { label: 'VN', render: (v) => el('code', {}, v.vn) },
        ...(hospSession() ? [] : [{ label: 'โรงพยาบาล', render: (v) => v.hospname || v.hospcode }]),
        { label: 'ห้องตรวจ', render: (v) => (v.clinic_code === 'NA' ? 'ไม่ระบุ' : v.clinic_name || '-') },
        { label: 'ลงทะเบียน', render: (v) => (v.time_regis ? v.time_regis.slice(11, 16) : '-') },
        { label: 'สิ่งที่ขาดหรือผิด', render: (v) => el('div', { class: 'tags' }, v.issues.map((c) => tag(c, v))) },
      ], r.rows);
      $('pageInfo').textContent = total ? `${fmt(offset + 1)}–${fmt(offset + r.rows.length)} จาก ${fmt(total)} visit` : 'ไม่มีรายการ';
      $('prev').disabled = offset === 0;
      $('next').disabled = offset + PAGE >= total;
      $('btnCsv').disabled = !total;
    } catch (e) {
      if (mine !== listSeq) return;
      if (e.status === 401 || e.status === 403) {
        sessionStorage.removeItem(hospSession() ? HOSP_KEY : 'opd_admin_token');
        signOut('หมดเวลาใช้งาน กรุณาเข้าสู่ระบบใหม่');
      } else $('pageInfo').textContent = `โหลดรายการไม่สำเร็จ: ${e.message}`;
    }
  }

  // ค่าที่ รพ. ส่งมาอาจขึ้นต้นด้วยเครื่องหมายสูตร จึงกัน Excel ตีความ ส่วนรหัสตัวเลขยาวใส่ ="..." เพื่อไม่ให้เลขเพี้ยน
  const cell = (v) => {
    const s = String(v ?? '');
    return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  const code = (v) => (/^[0-9A-Za-z]+$/.test(v || '') ? `"=""${v}"""` : cell(v));

  async function downloadCsv() {
    const btn = $('btnCsv');
    btn.disabled = true;
    try {
      const p = listParams();
      p.set('limit', 20000);
      const r = await get(`/api/quality/visits?${p}`);
      const lines = [['รหัส รพ.', 'โรงพยาบาล', 'วันที่รับบริการ', 'VN', 'รหัสห้องตรวจ', 'ห้องตรวจ', 'เวลาลงทะเบียน', 'ต้องแก้', 'ควรตรวจสอบ', 'ตรวจใน HOSxP ที่'].map(cell).join(',')];
      for (const v of r.rows) {
        const pick = (lv) => v.issues.filter((c) => r.catalog[c].level === lv).map((c) => (c === 'REJECT' ? `${r.catalog[c].label}: ${v.message}` : r.catalog[c].label)).join(' | ');
        const where = [...new Set(v.issues.map((c) => r.catalog[c].where))].join(' | ');
        lines.push([code(v.hospcode), cell(v.hospname), cell(v.visit_date), code(v.vn), code(v.clinic_code), cell(v.clinic_name), cell(v.time_regis), cell(pick('fix')), cell(pick('check')), cell(where)].join(','));
      }
      const url = URL.createObjectURL(new Blob([`\ufeff${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
      const a = el('a', { href: url, download: `data-quality_${r.filter.hospcode || 'all'}_${r.filter.date_from}_${r.filter.date_to}.csv` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (r.total > r.rows.length) $('pageInfo').textContent = `ไฟล์มี ${fmt(r.rows.length)} จาก ${fmt(r.total)} visit เลือกช่วงวันที่ให้สั้นลงเพื่อให้ได้ครบ`;
    } catch (e) {
      $('pageInfo').textContent = `ดาวน์โหลดไม่สำเร็จ: ${e.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  let seq = 0;
  async function refresh(ev) {
    if (ev) ev.preventDefault();
    const mine = ++seq;
    offset = 0;
    showSession();
    try {
      const r = await get(`/api/dashboard/quality?${params()}`);
      if (mine !== seq) return; // มีการเลือกตัวกรองใหม่ระหว่างรอ
      form.date_from.value = r.filter.date_from;
      form.date_to.value = r.filter.date_to;
      $('loginNotice').hidden = true;
      renderOverview(r);
      history.replaceState(null, '', `?${params()}`);
    } catch (e) {
      if (mine !== seq) return;
      if (e.status === 401 || e.status === 403) $('loginNotice').hidden = false;
      $('kpis').replaceChildren(el('div', { class: 'kpi' }, `โหลดข้อมูลไม่สำเร็จ: ${e.message}`));
    }
    loadList();
  }

  form.addEventListener('submit', refresh);
  form.hospcode.addEventListener('change', () => { clinic = null; refresh(); });
  form.querySelectorAll('[data-days]').forEach((b) => b.addEventListener('click', () => { lastDays(Number(b.dataset.days)); refresh(); }));
  $('issue').addEventListener('change', () => { offset = 0; loadList(); });
  $('prev').addEventListener('click', () => { offset = Math.max(0, offset - PAGE); loadList(); });
  $('next').addEventListener('click', () => { offset += PAGE; loadList(); });
  $('btnCsv').addEventListener('click', downloadCsv);
  $('logout').addEventListener('click', () => {
    signOut();
    form.hospcode.disabled = false;
    refresh();
  });
  $('hospLogin').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    $('loginMsg').textContent = '';
    try {
      const res = await fetch('/api/his/login/api-key', { headers: { 'x-api-key': f.api_key.value.trim(), 'x-secret-key': f.secret_key.value.trim() } });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message);
      sessionStorage.setItem(HOSP_KEY, JSON.stringify({ token: body.token, hospcode: body.hospcode }));
      f.reset();
      clinic = null;
      showSession();
      refresh();
    } catch (e) {
      $('loginMsg').textContent = `เข้าสู่ระบบไม่สำเร็จ: ${e.message}`;
    }
  });

  (async function init() {
    const q = new URLSearchParams(location.search);
    lastDays(7);
    for (const k of ['date_from', 'date_to']) if (q.get(k)) form[k].value = q.get(k);
    try {
      for (const h of await get('/api/dashboard/hospitals')) form.hospcode.append(el('option', { value: h.hospcode }, `${h.hospcode} ${h.hospname}`));
      if (q.get('hospcode')) form.hospcode.value = q.get('hospcode');
    } catch {
      const s = hospSession();
      if (s) form.hospcode.append(el('option', { value: s.hospcode }, s.hospcode)); // ระบบที่บังคับเข้าสู่ระบบ: รายชื่อ รพ. เปิดเฉพาะผู้ดูแล
    }
    refresh();
  })();
})();
