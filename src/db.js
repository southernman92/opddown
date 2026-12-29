'use strict';
/**
 * ฐานข้อมูลกลางระยะเวลารอคอยผู้ป่วยนอก (Service Time)
 * โครงสร้างตามเอกสาร "การพัฒนาลดรอคอย HIS" กองบริหารการสาธารณสุข 15 ธ.ค. 2569
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const ref = require('./reference');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hospital (
  hospcode      VARCHAR(9) PRIMARY KEY,
  hospname      VARCHAR(100) NOT NULL,
  district      VARCHAR(50),
  api_key       VARCHAR(64) UNIQUE,
  secret_hash   VARCHAR(128),
  secret_salt   VARCHAR(32),
  isactive      TINYINT NOT NULL DEFAULT 1,
  lastupdate    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS opd_visit (
  visit_id            VARCHAR(32) PRIMARY KEY,
  hospcode            VARCHAR(9)  NOT NULL,
  vn                  VARCHAR(16) NOT NULL,
  visit_date          DATE        NOT NULL,
  prescription_no     VARCHAR(20),
  triage_level        CHAR(1)     NOT NULL DEFAULT '5',
  service_type        VARCHAR(2)  NOT NULL DEFAULT '1',
  register_type       VARCHAR(2)  DEFAULT '1',
  clinic_code         VARCHAR(10) NOT NULL,
  clinic_type         CHAR(1)     NOT NULL DEFAULT 'G',
  time_appointment    DATETIME,
  time_arrival        DATETIME,
  time_regis          DATETIME    NOT NULL,
  time_finished       DATETIME    NOT NULL,
  result_code         VARCHAR(2),
  detail              TEXT,
  data_source         VARCHAR(50),
  consult             TINYINT DEFAULT 0,
  investigation       TINYINT DEFAULT 0,
  minute_usage        INT,
  minute_usage_detail JSON,
  client_ip           VARCHAR(32),
  lastupdate          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (hospcode, vn)
);
CREATE INDEX IF NOT EXISTS idx_visit_date ON opd_visit (visit_date);
CREATE INDEX IF NOT EXISTS idx_visit_hosp_date ON opd_visit (hospcode, visit_date);
CREATE INDEX IF NOT EXISTS idx_visit_rx ON opd_visit (prescription_no);

CREATE TABLE IF NOT EXISTS opd_visit_timestamp (
  log_id          INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id        VARCHAR(32) NOT NULL REFERENCES opd_visit(visit_id) ON DELETE CASCADE,
  vn              VARCHAR(16),
  stage_code      VARCHAR(5)  NOT NULL,
  reference_type  VARCHAR(10),
  reference_code  VARCHAR(20),
  clinic_code     VARCHAR(10) NOT NULL,
  clinic_type     CHAR(1)     NOT NULL DEFAULT 'G',
  time_start      DATETIME    NOT NULL,
  time_end        DATETIME    NOT NULL,
  detail          TEXT,
  lastupdate      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ts_visit ON opd_visit_timestamp (visit_id);

CREATE TABLE IF NOT EXISTS lib_opd_clinic (
  hospcode       VARCHAR(9)  NOT NULL,
  clinic_code    VARCHAR(10) NOT NULL,
  clinic_name    VARCHAR(50) NOT NULL,
  standard_code  VARCHAR(6)  NOT NULL,
  detail         TEXT,
  isactive       TINYINT DEFAULT 1,
  lastupdate     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (hospcode, clinic_code)
);
CREATE INDEX IF NOT EXISTS idx_clinic_name ON lib_opd_clinic (clinic_name);

CREATE TABLE IF NOT EXISTS diagnosis_opd (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  hospcode       VARCHAR(9)  NOT NULL,
  visit_id       VARCHAR(32) NOT NULL REFERENCES opd_visit(visit_id) ON DELETE CASCADE,
  diagtype       TINYINT     NOT NULL,
  diagcode_type  VARCHAR(5)  NOT NULL,
  diagcode       VARCHAR(10),
  lastupdate     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_diag_visit ON diagnosis_opd (visit_id);

CREATE TABLE IF NOT EXISTS revoked_token (
  jti        VARCHAR(64) PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

-- visit ที่ระบบไม่รับครั้งล่าสุด (ลบเองเมื่อส่งซ้ำแล้วผ่าน)
CREATE TABLE IF NOT EXISTS visit_reject (
  hospcode    VARCHAR(9)  NOT NULL,
  vn          VARCHAR(16) NOT NULL,
  visit_date  DATE        NOT NULL,
  message     TEXT        NOT NULL,
  lastupdate  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (hospcode, vn)
);
CREATE INDEX IF NOT EXISTS idx_reject_date ON visit_reject (visit_date, hospcode);

-- ผลตรวจจุดคัดกรองล่าสุดจากตัวส่ง (ชื่อแผนกและจำนวนเท่านั้น)
CREATE TABLE IF NOT EXISTS screen_report (
  hospcode    VARCHAR(9) PRIMARY KEY,
  report      TEXT NOT NULL,
  lastupdate  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS submission_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  hospcode    VARCHAR(9),
  rows_total  INT,
  rows_ok     INT,
  rows_error  INT,
  client_ip   VARCHAR(32),
  created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`;

function createRefTables(db) {
  const defs = {
    service_type: ['service_code', 'service_name', 'hdc_code'],
    register_type: ['type_code', 'type_name', 'hdc_code'],
    opd_clinic_type: ['type_code', 'type_name', 'isactive'],
    triage: ['triage_code', 'triage_name', 'color'],
    staging: ['stage_code', 'stage_name', 'isactive'],
    reference_type: ['type_code', 'type_name', 'isactive'],
    lib_result: ['result_code', 'result_name', 'hdc_code'],
  };
  for (const [table, cols] of Object.entries(defs)) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${cols[0]} VARCHAR(10) PRIMARY KEY, ${cols[1]} VARCHAR(100) NOT NULL, ${cols[2]} VARCHAR(20))`);
    const ins = db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (?,?,?)`);
    for (const row of ref[table]) ins.run(...cols.map((c) => (row[c] === undefined || row[c] === null ? null : String(row[c]))));
  }
}

// เพิ่มคอลัมน์ใหม่ให้ฐานข้อมูลที่สร้างจากเวอร์ชันก่อน
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(hospital)').all().map((c) => c.name));
  if (!cols.has('sender_version')) db.exec('ALTER TABLE hospital ADD COLUMN sender_version VARCHAR(40)');
  // ประเภท รพ.: A = ศูนย์, S = ทั่วไป, F = ชุมชน (NULL = ยังไม่ระบุ)
  if (!cols.has('hosp_type')) db.exec('ALTER TABLE hospital ADD COLUMN hosp_type CHAR(1)');
  if (!cols.has('sender_seen_at')) db.exec('ALTER TABLE hospital ADD COLUMN sender_seen_at TIMESTAMP');
  // จุดคัดกรองที่ สสจ. เลือกให้ตัวส่ง: NULL = ตัวส่งหาเอง, '-' = ไม่ใช้รหัสอื่นนอกจากที่ รพ. ตั้ง, 'a,b' = depcode
  if (!cols.has('screen_depcode')) db.exec('ALTER TABLE hospital ADD COLUMN screen_depcode VARCHAR(120)');
  // ผลตรวจจากตัวส่ง: NULL = ตัวส่งรุ่นเดิมไม่ได้รายงาน, JSON เช่น {"SCR":"no_end"}
  const visitCols = db.prepare('PRAGMA table_info(opd_visit)').all().map((c) => c.name);
  if (!visitCols.includes('data_quality')) db.exec('ALTER TABLE opd_visit ADD COLUMN data_quality TEXT');
}

function openDb(file) {
  const target = file || process.env.DB_FILE || path.join(__dirname, '..', 'data', 'opd.sqlite');
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  createRefTables(db);
  return db;
}

module.exports = { openDb };
