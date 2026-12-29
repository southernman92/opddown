-- =============================================================================
-- HOSxP XE V.4  ->  OPD Service Time (MOPH HIS Connect)
-- ใช้กับ sender/send.js  (แต่ละ query คั่นด้วยบรรทัด "-- name: <ชื่อ>")
-- พารามิเตอร์: :vstdate (YYYY-MM-DD), :screen_dep (depcode จุดคัดกรอง ค่าเริ่มต้น 002)
--
-- อ้างอิง ER Diagram ตาราง HOSxP XE (v4) ในเอกสาร "การพัฒนาลดรอคอย HIS" (15 ธ.ค. 2569)
-- ** โครงสร้าง/การใช้งานตารางแต่ละ รพ. อาจต่างกัน กรุณาตรวจสอบก่อนใช้งานจริง **
-- =============================================================================

-- name: hospcode
SELECT hospitalcode AS hospcode FROM opdconfig LIMIT 1;

-- name: clinics
-- ทะเบียนห้องตรวจ (lib_opd_clinic) : kskdepartment + spclty.provis_code เป็น standard_code
SELECT k.depcode AS clinic_code,
       k.department AS clinic_name,
       COALESCE(NULLIF(s.provis_code, ''), k.spclty, '99') AS standard_code
FROM kskdepartment k
LEFT JOIN spclty s ON s.spclty = k.spclty;

-- name: visits
SELECT o.vn,
       o.vstdate AS visit_date,
       CONCAT(o.vstdate, ' ', o.vsttime) AS time_regis,
       o.main_dep AS clinic_code,
       CASE WHEN er.vn IS NOT NULL THEN 'E'
            WHEN o.visit_type = 'O' THEN 'O'
            ELSE 'G' END AS clinic_type,
       CASE WHEN oa.hn IS NOT NULL THEN '2' ELSE '1' END AS service_type,
       CASE WHEN er.er_emergency_level_id BETWEEN 1 AND 5 THEN CAST(er.er_emergency_level_id AS CHAR)
            WHEN er.vn IS NOT NULL THEN 'N' -- ER ที่ไม่บันทึกระดับ = ไม่สามารถระบุได้
            ELSE '5' END AS triage_level,
       CASE WHEN oa.hn IS NOT NULL THEN CONCAT(oa.nextdate, ' ', COALESCE(oa.nexttime, '08:00:00')) END AS time_appointment,
       CASE WHEN o.an IS NOT NULL AND o.an <> '' THEN '2'
            WHEN EXISTS (SELECT 1 FROM referout r WHERE r.vn = o.vn) THEN '3'
            ELSE COALESCE(NULLIF(ot.export_code, ''), '1') END AS result_code,
       er.enter_er_time AS er_enter_time
FROM ovst o
LEFT JOIN er_regist er ON er.vn = o.vn
LEFT JOIN ovstost ot ON ot.ovstost = o.ovstost
LEFT JOIN (SELECT hn, nextdate, MIN(nexttime) AS nexttime
           FROM oapp WHERE nextdate = :vstdate GROUP BY hn, nextdate) oa ON oa.hn = o.hn
WHERE o.vstdate = :vstdate;

-- name: stamps_incomplete
-- บอก send.js ว่า query stamps คืนแถวที่เวลาไม่ครบด้วย จึงรายงานได้ว่า "มีบันทึกแต่ไม่ครบ" หรือ "ไม่มีบันทึกเลย"
-- (sender/local.sql ที่ยังกรองแถวเวลาไม่ครบออก ไม่ต้องมี query นี้)
SELECT 1;

-- name: stamps
-- ไม่กรองแถวที่เวลาเริ่มหรือสิ้นสุดว่าง: build.js ไม่ส่งเวลาที่ไม่ครบ แต่ใช้บอก รพ. ว่าขาดเวลาใด (data_quality)
-- คัดกรอง (SCR) : opd_dep_queue ของจุดคัดกรอง (accept_datetime เริ่มใช้ 28 ก.ย. 69)
SELECT q.vn, 'SCR' AS stage_code, NULL AS reference_type, NULL AS reference_code,
       q.depcode AS clinic_code,
       COALESCE(q.accept_datetime, q.queue_datetime) AS time_start,
       q.finish_datetime AS time_end
FROM opd_dep_queue q
JOIN ovst o ON o.vn = q.vn
WHERE o.vstdate = :vstdate AND q.depcode = :screen_dep

UNION ALL
-- พบแพทย์ (PE) : ovst_service_time ประเภท DOCTOR + เลขที่ ว. ของแพทย์
-- reference_type DR = เฉพาะ doctor.provider_type_code = '01' (แพทย์) ใช้นับจำนวนแพทย์ต่อชั่วโมงบน dashboard
-- reference_code = เลข ว. ถ้าไม่มีใช้รหัสแพทย์ใน HOSxP (doctor.code) เพื่อให้นับแยกคนได้
SELECT st.vn, 'PE',
       CASE WHEN d.provider_type_code = '01' THEN 'DR'
            WHEN d.provider_type_code = '02' THEN 'DENT'
            WHEN NULLIF(TRIM(d.licenseno), '') IS NOT NULL THEN 'LIC' END,
       CASE WHEN d.provider_type_code IN ('01', '02') THEN COALESCE(NULLIF(TRIM(d.licenseno), ''), CONCAT('HX', d.code))
            ELSE NULLIF(TRIM(d.licenseno), '') END,
       st.depcode,
       st.service_begin_datetime, st.service_end_datetime
FROM ovst_service_time st
JOIN ovst o ON o.vn = st.vn
LEFT JOIN doctor d ON d.code = st.doctor
WHERE o.vstdate = :vstdate AND st.ovst_service_time_type_code = 'DOCTOR'

UNION ALL
-- ส่งตรวจทางห้องปฏิบัติการ (LAB) : lab_head สั่ง -> รายงานผล
SELECT l.vn, 'LAB', 'ORDNO', CAST(l.lab_order_number AS CHAR), NULL,
       CONCAT(l.order_date, ' ', l.order_time),
       CONCAT(l.report_date, ' ', l.report_time)
FROM lab_head l
JOIN ovst o ON o.vn = l.vn
WHERE o.vstdate = :vstdate

UNION ALL
-- ส่งตรวจทางรังสี (XRAY) : xray_report ขอ -> ถ่ายภาพ (ไม่มีเวลาอ่านผล)
SELECT x.vn, 'XRAY', 'ORDNO', CAST(x.xn AS CHAR), NULL,
       CONCAT(x.request_date, ' ', x.request_time),
       CONCAT(x.accept_date, ' ', x.accept_time)
FROM xray_report x
JOIN ovst o ON o.vn = x.vn
WHERE o.vstdate = :vstdate

UNION ALL
-- Consult (CONS) : doctor_consult ส่งปรึกษา -> ตอบกลับ
SELECT c.vn, 'CONS', NULL, NULL, NULL,
       CONCAT(c.consult_date, ' ', c.consult_time),
       CONCAT(c.reply_date, ' ', c.reply_time)
FROM doctor_consult c
JOIN ovst o ON o.vn = c.vn
WHERE o.vstdate = :vstdate

UNION ALL
-- รับยา (DRUG) : rx_stat ตรวจสอบใบสั่งยา -> จ่ายยา  (รพ. ที่ไม่ใช้ rx_stat ดู query stamps_drug_service_time)
SELECT r.vn, 'DRUG', 'AREA', 'RX-OPD', NULL,
       COALESCE(r.review_start_datetime, r.review_finish_datetime),
       r.dispense_datetime
FROM rx_stat r
JOIN ovst o ON o.vn = r.vn
WHERE o.vstdate = :vstdate

UNION ALL
-- ชำระเงิน (CASH) : rcpt_print เวลาพิมพ์ใบเสร็จ (เฉพาะผู้จ่ายเงิน)
SELECT p.vn, 'CASH', NULL, NULL, NULL,
       CONCAT(p.bill_date, ' ', p.bill_time),
       CONCAT(p.bill_date, ' ', p.bill_time)
FROM rcpt_print p
JOIN ovst o ON o.vn = p.vn
WHERE o.vstdate = :vstdate AND p.bill_date IS NOT NULL;

-- name: diagnosis
SELECT d.vn, d.diagtype, 'WHO' AS diagcode_type, d.icd10 AS diagcode
FROM ovstdiag d
JOIN ovst o ON o.vn = d.vn
WHERE o.vstdate = :vstdate;

-- name: check_doctors
-- ใช้ตรวจสอบด้วย --check-doctors : แพทย์ที่ตรวจในวันนั้นแยกตาม provider_type_code
SELECT COALESCE(d.provider_type_code, '(ว่าง)') AS provider_type_code,
       COUNT(DISTINCT st.doctor) AS doctors,
       COUNT(*) AS pe_rows,
       SUM(NULLIF(TRIM(d.licenseno), '') IS NULL) AS no_licenseno
FROM ovst_service_time st
JOIN ovst o ON o.vn = st.vn
LEFT JOIN doctor d ON d.code = st.doctor
WHERE o.vstdate = :vstdate AND st.ovst_service_time_type_code = 'DOCTOR'
GROUP BY d.provider_type_code
ORDER BY provider_type_code;

-- name: stamps_pe_service_time
-- พบแพทย์ (PE) สำรอง สำหรับ รพ. ที่ไม่บันทึก ovst_service_time (เช่น HOSxP v.3 / หยุดบันทึกตั้งแต่ มี.ค. 69)
-- service_time.service5 = เริ่มตรวจ (แพทย์เรียกเข้าห้องตรวจ), service12 = ตรวจเสร็จ (บันทึกสั่งยา/จบการตรวจ)
-- แพทย์ = ovst.doctor (แพทย์ผู้ตรวจของ visit) ; send.js ใช้เฉพาะ vn ที่ไม่มี PE จาก ovst_service_time
-- เป็นเวลาที่ HOSxP บันทึกจริง ไม่ใช่ค่าประมาณ; ถ้าไม่มีเวลาครบทั้งสองค่า หรือเวลาจบก่อนเวลาเริ่ม จะไม่ส่งเป็นเวลา แต่รายงานใน data_quality
SELECT o.vn, 'PE' AS stage_code,
       CASE WHEN d.provider_type_code = '01' THEN 'DR'
            WHEN d.provider_type_code = '02' THEN 'DENT'
            WHEN NULLIF(TRIM(d.licenseno), '') IS NOT NULL THEN 'LIC' END AS reference_type,
       CASE WHEN d.provider_type_code IN ('01', '02') THEN COALESCE(NULLIF(TRIM(d.licenseno), ''), CONCAT('HX', d.code))
            ELSE NULLIF(TRIM(d.licenseno), '') END AS reference_code,
       o.main_dep AS clinic_code,
       CASE WHEN s.service5 > '00:00:00' THEN CONCAT(o.vstdate, ' ', s.service5) END AS time_start,
       CASE WHEN s.service12 > '00:00:00' THEN CONCAT(o.vstdate, ' ', s.service12) END AS time_end
FROM service_time s
JOIN ovst o ON o.vn = s.vn
LEFT JOIN doctor d ON d.code = o.doctor
WHERE o.vstdate = :vstdate
  AND (s.service5 > '00:00:00' OR s.service12 > '00:00:00');

-- name: stamps_drug_service_time
-- รับยา (DRUG) จาก service_time ใช้แทน rx_stat เฉพาะ รพ. ที่ตั้ง HOSXP_DRUG_SOURCE=service_time
-- service6 = ห้องยารับใบสั่งยา, service16 = จ่ายยาเสร็จ : ยืนยันความหมายแล้วเฉพาะ รพ.ตรัง รพ. อื่นต้องให้ห้องยายืนยันก่อนเปิดใช้
-- มีเวลาไม่ครบคู่: ไม่ส่งเป็นเวลา ไม่ประมาณค่าแทน แต่รายงานใน data_quality
SELECT o.vn, 'DRUG' AS stage_code, 'AREA' AS reference_type, 'RX-OPD' AS reference_code, NULL AS clinic_code,
       CASE WHEN s.service6 > '00:00:00' THEN CONCAT(o.vstdate, ' ', s.service6) END AS time_start,
       CASE WHEN s.service16 > '00:00:00' THEN CONCAT(o.vstdate, ' ', s.service16) END AS time_end
FROM service_time s
JOIN ovst o ON o.vn = s.vn
WHERE o.vstdate = :vstdate
  AND (s.service6 > '00:00:00' OR s.service16 > '00:00:00');

-- name: check_doctors_service_time
-- ใช้กับ --check-doctors : แพทย์จาก ovst.doctor ของ visit ที่มีเวลาใน service_time
SELECT COALESCE(NULLIF(d.provider_type_code, ''), '(ว่าง)') AS provider_type_code,
       COUNT(DISTINCT o.doctor) AS doctors,
       COUNT(*) AS visits,
       SUM(s.service5 IS NOT NULL AND s.service5 > '00:00:00' AND s.service12 >= s.service5) AS with_exam_time,
       SUM(d.code IS NULL) AS doctor_not_found
FROM ovst o
LEFT JOIN service_time s ON s.vn = o.vn
LEFT JOIN doctor d ON d.code = o.doctor
WHERE o.vstdate = :vstdate
GROUP BY COALESCE(NULLIF(d.provider_type_code, ''), '(ว่าง)')
ORDER BY provider_type_code;

-- name: check_schema
-- ใช้กับ --check-schema : ตรวจว่ามีตาราง/คอลัมน์ที่ sender ใช้หรือไม่ (อ่าน information_schema เท่านั้น)
SELECT c.table_name, c.column_name
FROM information_schema.columns c
WHERE c.table_schema = DATABASE()
  AND ((c.table_name = 'ovst_service_time' AND c.column_name IN ('vn', 'doctor', 'ovst_service_time_type_code', 'service_begin_datetime', 'service_end_datetime'))
    OR (c.table_name = 'service_time' AND c.column_name IN ('vn', 'service5', 'service6', 'service12', 'service16'))
    OR (c.table_name = 'rx_stat' AND c.column_name IN ('vn', 'review_start_datetime', 'review_finish_datetime', 'dispense_datetime'))
    OR (c.table_name = 'ovst' AND c.column_name IN ('vn', 'doctor', 'main_dep', 'vstdate'))
    OR (c.table_name = 'doctor' AND c.column_name IN ('code', 'licenseno', 'provider_type_code'))
    OR (c.table_name = 'opd_dep_queue' AND c.column_name IN ('accept_datetime', 'finish_datetime')))
ORDER BY c.table_name, c.column_name;
