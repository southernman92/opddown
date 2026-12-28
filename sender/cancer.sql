-- =============================================================================
-- HOSxP -> ระบบข้อมูลผู้ป่วยมะเร็ง จังหวัดตรัง   ใช้กับ sender/cancer.js (อ่านอย่างเดียว)
-- พารามิเตอร์: :from, :to (ช่วงวันที่), :hns (รายการ HN), :vns (รายการ VN/AN)
-- รพ. ที่โครงสร้างตารางต่างไป: คัดลอกเป็น sender/cancer-local.sql แล้วตั้ง CANCER_SQL_FILE
-- =============================================================================

-- name: hospcode
SELECT hospitalcode AS hospcode FROM opdconfig LIMIT 1;

-- name: history_start
SELECT MIN(vstdate) AS d FROM ovst WHERE vstdate >= '2000-01-01';

-- name: opd
-- อ่านทีละวัน (:from = :to) ให้แต่ละคำสั่งสั้น เพราะ HOSxP รุ่นเก่าใช้ MyISAM ซึ่งการอ่านนานจะทำให้การบันทึกต้องรอ
SELECT o.vn, o.hn, d.icd10 AS code, o.vstdate AS first_date, 0 AS ipd
FROM ovst o
JOIN ovstdiag d ON d.vn = o.vn
WHERE o.vstdate BETWEEN :from AND :to AND UPPER(TRIM(d.icd10)) LIKE 'C%';

-- name: opd_fast
-- เหมือน opd แต่หาจากวันที่ใน ovstdiag จึงไม่ต้องเปิด ovst ทุก visit ใช้เฉพาะเดือนที่ probe_date ยืนยันว่าวันที่สองตารางตรงกัน
SELECT o.vn, o.hn, d.icd10 AS code, d.vstdate AS first_date, 0 AS ipd
FROM ovstdiag d
JOIN ovst o ON o.vn = d.vn
WHERE d.vstdate BETWEEN :from AND :to AND UPPER(TRIM(d.icd10)) LIKE 'C%';

-- name: probe_date
SELECT COUNT(*) AS n, COALESCE(SUM(NOT (d.vstdate <=> o.vstdate)), 0) AS bad
FROM ovst o
JOIN ovstdiag d ON d.vn = o.vn
WHERE o.vstdate BETWEEN :from AND :to;

-- name: ipd
-- รหัสผู้ป่วยในมักลงหลังจำหน่าย จึงเลือกตามวันจำหน่าย แต่ใช้วันรับไว้เป็นวันที่พบ
SELECT i.an AS vn, i.hn, d.icd10 AS code, i.regdate AS first_date, 1 AS ipd
FROM ipt i
JOIN iptdiag d ON d.an = i.an
WHERE i.dchdate BETWEEN :from AND :to AND UPPER(TRIM(d.icd10)) LIKE 'C%';

-- name: probe_opd
-- ใช้เมื่อไม่พบรหัสมะเร็งเลยทั้งเดือน เพื่อแยก "ไม่มีผู้ป่วยมะเร็ง" ออกจาก "ฐานข้อมูลไม่มีรหัสวินิจฉัย" (นับอย่างเดียว)
SELECT COUNT(DISTINCT o.vn) AS visits, COUNT(d.vn) AS diags,
       COALESCE(SUM(d.vn IS NOT NULL AND TRIM(COALESCE(d.icd10, '')) = ''), 0) AS blank,
       GROUP_CONCAT(DISTINCT UPPER(LEFT(TRIM(d.icd10), 1)) SEPARATOR '') AS letters
FROM ovst o
LEFT JOIN ovstdiag d ON d.vn = o.vn
WHERE o.vstdate BETWEEN :from AND :to;

-- name: probe_ipd
SELECT COUNT(DISTINCT i.an) AS visits, COUNT(d.an) AS diags,
       COALESCE(SUM(d.an IS NOT NULL AND TRIM(COALESCE(d.icd10, '')) = ''), 0) AS blank,
       GROUP_CONCAT(DISTINCT UPPER(LEFT(TRIM(d.icd10), 1)) SEPARATOR '') AS letters
FROM ipt i
LEFT JOIN iptdiag d ON d.an = i.an
WHERE i.dchdate BETWEEN :from AND :to;

-- name: refer
-- ส่งต่อออกจาก visit ที่มีรหัสมะเร็ง (ผู้ป่วยใน referout.vn เก็บเลข AN)
SELECT DISTINCT vn FROM referout WHERE vn IN (:vns);

-- name: patients
-- cid และ hn ใช้สร้างรหัสลับในเครื่องนี้เท่านั้น ไม่ถูกส่งออก
SELECT hn, cid, sex, birthday, CONCAT(chwpart, amppart) AS district
FROM patient
WHERE hn IN (:hns);
