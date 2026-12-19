'use strict';
const { createApp } = require('./app');

const port = Number(process.env.PORT || 3000);
const app = createApp();
app.listen(port, () => {
  console.log(`OPD Service Time (จังหวัดตรัง) พร้อมใช้งานที่ http://localhost:${port}`);
  if (!process.env.ADMIN_PASSWORD) console.warn('คำเตือน: ยังไม่ได้ตั้ง ADMIN_PASSWORD หน้าจัดการโรงพยาบาลจะใช้งานไม่ได้');
});
