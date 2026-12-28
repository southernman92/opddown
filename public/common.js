'use strict';
/* eslint-disable no-unused-vars */
const TOKEN_KEY = 'opd_admin_token';
const HOSP_KEY = 'opd_hosp_token'; // รพ. เข้าสู่ระบบที่หน้าคุณภาพข้อมูล เก็บเฉพาะแท็บนี้ ไม่เก็บ Key

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

function fmt(n, digits = 0) {
  if (n === null || n === undefined || isNaN(n)) return '-';
  return Number(n).toLocaleString('th-TH', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function thDate(iso) {
  if (!iso) return '-';
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' });
}

function todayISO() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function getToken() {
  return sessionStorage.getItem(TOKEN_KEY);
}

function hospSession() {
  try {
    return JSON.parse(sessionStorage.getItem(HOSP_KEY));
  } catch {
    return null;
  }
}

async function apiFetch(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const tok = getToken() || (hospSession() || {}).token;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  if (opts.body && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { ...opts, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { status: res.status, message: res.statusText };
  }
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function pctPill(p, target = 80) {
  if (p === null || p === undefined) return el('span', { class: 'muted' }, '-');
  const cls = p >= target ? 'good' : p >= target - 20 ? 'warn' : 'bad';
  return el('span', { class: `pill ${cls}` }, `${fmt(p, 1)}%`);
}

/** ช่วงเวลาตามแนวทาง 22 ธ.ค. 2569: <= 60 / 61-90 / 91-120 / > 120 นาที (เป้าหมายอื่นใช้สัดส่วนเดียวกัน) */
function minBand(m, target = 120) {
  if (m === null || m === undefined) return null;
  return m <= target / 2 ? 'good' : m <= target * 0.75 ? 'ok' : m <= target ? 'near' : 'bad';
}

function minPill(m, target = 120) {
  if (m === null || m === undefined) return el('span', { class: 'muted' }, '-');
  return el('span', { class: `pill ${minBand(m, target)}` }, fmt(m, 1));
}

function renderTable(table, columns, rows, onRowClick) {
  table.replaceChildren();
  const thead = el('thead', {}, el('tr', {}, columns.map((c) => el('th', { class: c.num ? 'num' : '' }, c.label))));
  const tbody = el('tbody');
  if (!rows.length) tbody.append(el('tr', {}, el('td', { colspan: columns.length, class: 'empty' }, 'ไม่มีข้อมูล')));
  for (const r of rows) {
    const tr = el('tr', { class: onRowClick ? 'click' : '' }, columns.map((c) => el('td', { class: c.num ? 'num' : '' }, c.render ? c.render(r) : r[c.key] ?? '-')));
    if (onRowClick) tr.addEventListener('click', () => onRowClick(r));
    tbody.append(tr);
  }
  table.append(thead, tbody);
}
