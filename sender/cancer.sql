-- =============================================================================
-- HOSxP -> ระบบข้อมูลผู้ป่วยมะเร็ง จังหวัดตรัง   ใช้กับ sender/cancer.js (อ่านอย่างเดียว)
-- พารามิเตอร์: :from, :to (วันแรก/วันสุดท้ายของเดือน), :hns (รายการ HN)
-- รพ. ที่โครงสร้างตารางต่างไป: คัดลอกเป็น sender/cancer-local.sql แล้วตั้ง CANCER_SQL_FILE
-- =============================================================================

-- name: hospcode
SELECT hospitalcode AS hospcode FROM opdconfig LIMIT 1;

-- name: history_start
SELECT MIN(vstdate) AS d FROM ovst WHERE vstdate >= '2000-01-01';

-- name: opd
SELECT o.hn, d.icd10 AS code, MIN(o.vstdate) AS first_date, MAX(o.vstdate) AS last_date, 0 AS ipd
FROM ovst o
JOIN ovstdiag d ON d.vn = o.vn
WHERE o.vstdate BETWEEN :from AND :to AND d.icd10 LIKE 'C%'
GROUP BY o.hn, d.icd10;

-- name: ipd
-- รหัสผู้ป่วยในมักลงหลังจำหน่าย จึงเลือกตามวันจำหน่าย แต่ใช้วันรับไว้เป็นวันที่พบ
SELECT i.hn, d.icd10 AS code, MIN(i.regdate) AS first_date, MAX(i.regdate) AS last_date, 1 AS ipd
FROM ipt i
JOIN iptdiag d ON d.an = i.an
WHERE i.dchdate BETWEEN :from AND :to AND d.icd10 LIKE 'C%'
GROUP BY i.hn, d.icd10;

-- name: refer
-- ส่งต่อออกจาก visit ที่มีรหัสมะเร็ง (ผู้ป่วยใน referout.vn เก็บเลข AN)
SELECT o.hn, d.icd10 AS code
FROM ovst o
JOIN referout r ON r.vn = o.vn
JOIN ovstdiag d ON d.vn = o.vn
WHERE o.vstdate BETWEEN :from AND :to AND d.icd10 LIKE 'C%'
UNION
SELECT i.hn, d.icd10
FROM ipt i
JOIN referout r ON r.vn = i.an
JOIN iptdiag d ON d.an = i.an
WHERE i.dchdate BETWEEN :from AND :to AND d.icd10 LIKE 'C%';

-- name: patients
-- cid และ hn ใช้สร้างรหัสลับในเครื่องนี้เท่านั้น ไม่ถูกส่งออก
SELECT hn, cid, sex, birthday, CONCAT(chwpart, amppart) AS district
FROM patient
WHERE hn IN (:hns);
