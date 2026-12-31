'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { openDb } = require('./db');
const auth = require('./auth');
const { makeStore } = require('./service');
const { makeDashboard } = require('./dashboard');
const { makeFiscal, HOSP_TYPES } = require('./fiscal');
const { makeEr } = require('./er');
const { makeQuality } = require('./quality');
const { makeDoctors } = require('./doctors');
const { makeScreen, parseSetting } = require('./screen');
const ref = require('./reference');
const { gitVersion } = require('./version');

function createApp(opts = {}) {
  const db = opts.db || openDb(opts.dbFile);
  const jwtSecret = opts.jwtSecret || auth.loadJwtSecret();
  const adminPassword = opts.adminPassword ?? process.env.ADMIN_PASSWORD ?? '';
  const requireDashLogin = String(opts.dashboardRequireLogin ?? process.env.DASHBOARD_REQUIRE_LOGIN ?? '0') === '1';
  const bodyLimit = opts.bodyLimit || process.env.BODY_LIMIT || '6mb'; // เอกสารกำหนด data ไม่ควรเกิน 5 MiB
  const version = opts.version || gitVersion();
  const fiscal = makeFiscal(db, { today: opts.today });
  const store = makeStore(db, { onDayChanged: fiscal.refreshDay });
  const dash = makeDashboard(db);
  const er = makeEr(db, { today: opts.today });
  const quality = makeQuality(db, { today: opts.today });
  const doctors = makeDoctors(db, { today: opts.today, holidaysExtra: opts.holidaysExtra });

  const screen = makeScreen(db);

  const app = express();
  app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
  app.disable('x-powered-by');

  // body-parser รองรับ Content-Encoding: gzip / deflate โดยอัตโนมัติ (inflate)
  const json = express.json({ limit: bodyLimit, inflate: true, type: ['application/json', 'application/*+json', 'text/plain'] });

  const fail = (res, status, message) => res.status(status).json({ status, message });
  const clientIp = (req) => (req.ip || '').replace(/^::ffff:/, '');

  const isRevoked = db.prepare('SELECT 1 FROM revoked_token WHERE jti = ?');
  const revoke = db.prepare('INSERT OR IGNORE INTO revoked_token (jti, expires_at) VALUES (?, ?)');
  const purgeRevoked = db.prepare('DELETE FROM revoked_token WHERE expires_at < ?');

  // ผู้ดูข้อมูลราย visit จาก token (ถ้ามี) ไม่ปฏิเสธคำขอที่ไม่มี token เพราะยอดรวมยังเปิดดูได้
  function visitViewer(req) {
    const body = auth.verifyToken(auth.bearer(req), jwtSecret);
    if (!body || isRevoked.get(body.jti)) return null;
    return { hospcode: body.role === 'admin' ? null : body.hospcode };
  }

  function requireToken(role) {
    return (req, res, next) => {
      const tok = auth.bearer(req);
      if (!tok) return fail(res, 401, 'ไม่พบ Authorization: Bearer token');
      const body = auth.verifyToken(tok, jwtSecret);
      if (!body || isRevoked.get(body.jti)) return fail(res, 401, 'token ไม่ถูกต้องหรือหมดอายุ');
      if (role && body.role !== role) return fail(res, 403, 'ไม่มีสิทธิ์เข้าถึง');
      req.auth = body;
      next();
    };
  }

  // ---------------------------------------------------------------------------
  // MOPH HIS Connect compatible API  (Production: https://nrefer.moph.go.th/api/his)
  // ---------------------------------------------------------------------------
  const his = express.Router();
  const getHosp = db.prepare('SELECT * FROM hospital WHERE api_key = ? AND isactive = 1');
  const markSender = db.prepare('UPDATE hospital SET sender_version = ?, sender_seen_at = CURRENT_TIMESTAMP WHERE hospcode = ?');

  his.get('/login/api-key', (req, res) => {
    const apiKey = req.get('api_key') || req.get('api-key') || req.get('x-api-key');
    const secretKey = req.get('secret_key') || req.get('secret-key') || req.get('x-secret-key');
    if (!apiKey || !secretKey) return fail(res, 400, 'ต้องระบุ headers api_key และ secret_key');
    const h = getHosp.get(apiKey);
    if (!h || !auth.checkSecret(secretKey, h.secret_hash, h.secret_salt)) return fail(res, 401, 'api_key หรือ secret_key ไม่ถูกต้อง');
    const senderVersion = String(req.get('x-sender-version') || '').slice(0, 40);
    if (senderVersion) markSender.run(senderVersion, h.hospcode);
    const { token, exp } = auth.signToken({ role: 'hospital', hospcode: h.hospcode }, jwtSecret);
    res.json({ status: 200, token, hospcode: h.hospcode, features: ['data_quality', 'screen_report'], sender_config: { screen_depcode: h.screen_depcode || '' }, expire: new Date(exp * 1000).toISOString() });
  });

  his.get('/login/token-expire', requireToken(), (req, res) => {
    revoke.run(req.auth.jti, req.auth.exp);
    purgeRevoked.run(Math.floor(Date.now() / 1000));
    res.json({ status: 200, message: 'token expired' });
  });

  const extractData = (body) => {
    if (Array.isArray(body)) return body;
    if (body && Array.isArray(body.data)) return body.data;
    if (body && typeof body.data === 'string') {
      try {
        const d = JSON.parse(body.data);
        if (Array.isArray(d)) return d;
      } catch {
        /* ignore */
      }
    }
    return null;
  };

  his.post('/service-time/save-service-time', requireToken('hospital'), json, (req, res) => {
    const data = extractData(req.body);
    if (!data) return fail(res, 400, 'ต้องส่ง data เป็น array ของ opd_visit');
    if (data.length > 20000) return fail(res, 413, 'จำนวน visit ต่อครั้งมากเกินไป (สูงสุด 20,000)');
    const rows = store.saveServiceTime(data, req.auth.hospcode, clientIp(req));
    res.json({ status: 200, hospcode: req.auth.hospcode, result: { rows } });
  });

  his.post('/service-time/get-service-time', requireToken('hospital'), json, (req, res) => {
    const q = { ...req.query, ...(req.body || {}) };
    if (!q.vn && !q.date_start) return fail(res, 400, 'ต้องระบุ date_start (และ date_end) หรือ vn');
    const data = store.getServiceTime(req.auth.hospcode, q);
    res.json({ status: 200, hospcode: req.auth.hospcode, result: { count: data.length, rows: data } });
  });

  his.post('/service-time/save-clinic', requireToken('hospital'), json, (req, res) => {
    const data = extractData(req.body);
    if (!data) return fail(res, 400, 'ต้องส่ง data เป็น array ของ lib_opd_clinic');
    const rows = store.saveClinics(data, req.auth.hospcode);
    res.json({ status: 200, hospcode: req.auth.hospcode, result: { rows } });
  });

  his.post('/service-time/save-screen-report', requireToken('hospital'), json, (req, res) => {
    if (!screen.saveReport(req.auth.hospcode, req.body && req.body.data)) return fail(res, 400, 'รูปแบบรายงานจุดคัดกรองไม่ถูกต้อง');
    res.json({ status: 200, hospcode: req.auth.hospcode });
  });

  his.get('/reference', (req, res) => {
    const { INVESTIGATION_STAGES, CONSULT_STAGES, ...tables } = ref;
    res.json({ status: 200, result: tables });
  });

  app.use('/api/his', his);

  // ---------------------------------------------------------------------------
  // ปิดปรับปรุง: เปิด/ปิดด้วย scripts/maintenance.sh (มีไฟล์ = ปิดปรับปรุง) มีผลทันทีไม่ต้อง restart
  // คนทั่วไปเห็นหน้าปิดปรับปรุงทุกหน้าและเรียกข้อมูลไม่ได้ ผู้ดูแลเข้าสู่ระบบที่ /admin.html แล้วใช้ได้ทั้งเว็บ
  // /api/his อยู่ก่อนด่านนี้ รพ. จึงส่งข้อมูลได้ตามปกติ
  // ---------------------------------------------------------------------------
  const publicDir = path.join(__dirname, '..', 'public');
  const maintenanceFile = opts.maintenanceFile || path.join(__dirname, '..', 'data', 'maintenance.on');
  const ADMIN_COOKIE = 'opd_admin'; // ใช้ผ่านด่านนี้เท่านั้น (เปิดหน้าเว็บตรง ๆ ส่ง Bearer ไม่ได้) สิทธิ์อื่นยังใช้ Bearer
  const OPEN_PATHS = /^\/(admin\.html|admin\.js|common\.js|style\.css|img\/[\w-]+\.\w+|api\/health|api\/admin\/(login|logout))$/;
  const cookieOpts = (req) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });
  const setAdminCookie = (req, res, token, exp) => res.cookie(ADMIN_COOKIE, token, { ...cookieOpts(req), expires: new Date(exp * 1000) });
  const adminToken = (tok) => {
    const body = auth.verifyToken(tok, jwtSecret);
    return body && body.role === 'admin' && !isRevoked.get(body.jti) ? body : null;
  };

  function maintenanceGate(req, res, next) {
    if (!fs.existsSync(maintenanceFile) || OPEN_PATHS.test(req.path)) return next();
    const cookie = (req.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(`${ADMIN_COOKIE}=`));
    if (cookie && adminToken(cookie.slice(ADMIN_COOKIE.length + 1))) return next();
    const tok = auth.bearer(req);
    const body = adminToken(tok);
    if (body) {
      // เข้าสู่ระบบไว้ก่อนมี cookie: ออกให้ตอนนี้ เพื่อให้เปิดหน้าอื่นได้โดยไม่ต้องเข้าสู่ระบบใหม่
      setAdminCookie(req, res, tok, body.exp);
      return next();
    }
    res.set('Cache-Control', 'no-store');
    if (/^\/api(\/|$)/i.test(req.path)) return fail(res, 503, 'ปิดปรับปรุงระบบ');
    res.status(503).sendFile(path.join(publicDir, 'maintenance.html'), { cacheControl: false, etag: false, lastModified: false });
  }

  // ---------------------------------------------------------------------------
  // Admin & Dashboard API
  // ---------------------------------------------------------------------------
  const api = express.Router();
  api.use(json);

  api.post('/admin/login', (req, res) => {
    const pw = req.body && req.body.password;
    if (!adminPassword) return fail(res, 503, 'ยังไม่ได้ตั้งค่า ADMIN_PASSWORD บนเซิร์ฟเวอร์');
    const a = Buffer.from(String(pw || ''));
    const b = Buffer.from(adminPassword);
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return fail(res, 401, 'รหัสผ่านไม่ถูกต้อง');
    const { token, exp } = auth.signToken({ role: 'admin' }, jwtSecret);
    setAdminCookie(req, res, token, exp);
    res.json({ status: 200, token, expire: new Date(exp * 1000).toISOString() });
  });

  api.post('/admin/logout', (req, res) => {
    res.clearCookie(ADMIN_COOKIE, cookieOpts(req));
    res.json({ status: 200 });
  });

  const admin = requireToken('admin');
  const dashGuard = requireDashLogin ? admin : (req, res, next) => next();

  api.get('/admin/hospitals', admin, (req, res) => {
    res.json({ status: 200, server_version: version, result: dash.dataStatus().map((h) => ({ ...h, has_key: !!db.prepare('SELECT api_key FROM hospital WHERE hospcode=?').get(h.hospcode).api_key })) });
  });

  const upsertHosp = db.prepare(`INSERT INTO hospital (hospcode, hospname, district, isactive, hosp_type) VALUES (@hospcode, @hospname, @district, @isactive, @hosp_type)
    ON CONFLICT(hospcode) DO UPDATE SET hospname=excluded.hospname, district=excluded.district, isactive=excluded.isactive,
      hosp_type=COALESCE(excluded.hosp_type, hosp_type), lastupdate=CURRENT_TIMESTAMP`);

  api.post('/admin/hospitals', admin, (req, res) => {
    const b = req.body || {};
    const hospcode = String(b.hospcode || '').trim();
    const hospname = String(b.hospname || '').trim();
    if (!/^[0-9A-Za-z]{5,9}$/.test(hospcode)) return fail(res, 400, 'hospcode ต้องเป็นรหัส 5-9 หลัก');
    if (!hospname) return fail(res, 400, 'ต้องระบุชื่อโรงพยาบาล');
    const hosp_type = b.hosp_type ? String(b.hosp_type) : null;
    if (hosp_type && !HOSP_TYPES[hosp_type]) return fail(res, 400, 'hosp_type ต้องเป็น A (ศูนย์), S (ทั่วไป) หรือ F (ชุมชน)');
    upsertHosp.run({ hosp_type, hospcode, hospname, district: b.district ? String(b.district).trim() : null, isactive: String(b.isactive ?? '1') === '0' ? 0 : 1 });
    res.json({ status: 200, hospcode });
  });

  api.post('/admin/hospitals/:hospcode/credentials', admin, (req, res) => {
    const h = db.prepare('SELECT hospcode FROM hospital WHERE hospcode = ?').get(req.params.hospcode);
    if (!h) return fail(res, 404, 'ไม่พบโรงพยาบาล');
    const cred = auth.generateCredentials();
    const { hash, salt } = auth.hashSecret(cred.secret_key);
    db.prepare('UPDATE hospital SET api_key=?, secret_hash=?, secret_salt=?, lastupdate=CURRENT_TIMESTAMP WHERE hospcode=?').run(cred.api_key, hash, salt, h.hospcode);
    res.json({ status: 200, hospcode: h.hospcode, ...cred, message: 'เก็บ secret_key ไว้อย่างปลอดภัย ระบบจะไม่แสดงซ้ำ' });
  });

  api.get('/admin/screen', admin, (req, res) => res.json({ status: 200, result: screen.overview() }));
  api.post('/admin/hospitals/:hospcode/screen', admin, (req, res) => {
    const value = parseSetting(req.body && req.body.screen_depcode);
    if (value === undefined) return fail(res, 400, 'depcode ต้องเป็นตัวเลขหรือตัวอักษร คั่นด้วยจุลภาค ไม่เกิน 10 รหัส');
    if (!screen.setCodes(req.params.hospcode, value)) return fail(res, 404, 'ไม่พบโรงพยาบาล');
    res.json({ status: 200, hospcode: req.params.hospcode, screen_depcode: value });
  });

  api.get('/dashboard/summary', dashGuard, (req, res) => res.json({ status: 200, result: dash.summary(req.query, visitViewer(req)) }));
  api.get('/dashboard/fiscal', dashGuard, (req, res) => res.json({ status: 200, result: fiscal.overview(req.query) }));
  api.get('/dashboard/er', dashGuard, (req, res) => res.json({ status: 200, result: er.overview(req.query) }));
  api.get('/dashboard/doctors', dashGuard, (req, res) => res.json({ status: 200, result: doctors.report(req.query) }));
  // คุณภาพข้อมูล: ยอดรวมเปิดเท่ากับ Dashboard ส่วนรายการราย visit ต้องเข้าสู่ระบบเสมอ และ รพ. เห็นเฉพาะของตนเอง
  const viewer = requireToken();
  const ownHospital = (req) => (req.auth && req.auth.role !== 'admin' ? { ...req.query, hospcode: req.auth.hospcode } : req.query);
  api.get('/dashboard/quality', requireDashLogin ? viewer : (req, res, next) => next(), (req, res) => res.json({ status: 200, result: quality.overview(ownHospital(req)) }));
  api.get('/quality/visits', viewer, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 200, result: quality.visits(ownHospital(req)) });
  });
  // มี VN และรหัสวินิจฉัย: ต้องเข้าสู่ระบบเสมอ ไม่ขึ้นกับ DASHBOARD_REQUIRE_LOGIN
  api.get('/dashboard/visit/:visitId', viewer, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const v = dash.visitDetail(req.params.visitId);
    if (!v || (req.auth.role !== 'admin' && v.hospcode !== req.auth.hospcode)) return fail(res, 404, 'ไม่พบ visit');
    res.json({ status: 200, result: v });
  });
  api.get('/dashboard/hospitals', dashGuard, (req, res) => {
    res.json({ status: 200, result: db.prepare('SELECT hospcode, hospname, district FROM hospital WHERE isactive = 1 ORDER BY hospcode').all() });
  });
  api.get('/dashboard/clinics', dashGuard, (req, res) => {
    const rows = req.query.hospcode
      ? db.prepare('SELECT clinic_code, clinic_name, standard_code FROM lib_opd_clinic WHERE hospcode = ? AND isactive = 1 ORDER BY clinic_name').all(String(req.query.hospcode))
      : [];
    res.json({ status: 200, result: rows });
  });
  api.get('/config', (req, res) => res.json({ status: 200, result: { dashboard_require_login: requireDashLogin, target_minutes: 120 } }));
  api.get('/health', (req, res) => res.json({ status: 200, message: 'ok', version }));

  app.use(maintenanceGate);
  app.use('/api', api);

  const chartJs = path.join(path.dirname(require.resolve('chart.js')), 'chart.umd.min.js');
  app.get('/vendor/chart.umd.min.js', (req, res) => res.sendFile(chartJs));
  app.use(express.static(publicDir));

  // error handler (JSON)
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return fail(res, 413, `ขนาดข้อมูลเกิน ${bodyLimit} (แนะนำแบ่งส่ง / gzip)`);
    if (err.type === 'entity.parse.failed') return fail(res, 400, 'JSON ไม่ถูกต้อง');
    if (err.type === 'encoding.unsupported') return fail(res, 415, 'Content-Encoding ไม่รองรับ (รองรับ gzip, deflate)');
    console.error(err);
    fail(res, 500, 'เกิดข้อผิดพลาดภายในระบบ');
  });

  // สรุปข้อมูลที่มีอยู่ก่อนอัปเดตเวอร์ชัน โดยไม่หน่วงการเริ่มระบบ
  fiscal.startBackfill().catch((e) => console.error('สรุปข้อมูลรายวันไม่สำเร็จ:', e));

  app.locals.db = db;
  return app;
}

module.exports = { createApp };
