#!/usr/bin/env bash
# ตัวช่วยสำหรับ cron (บรรทัด crontab สั้น คัดลอกจาก PDF ได้ไม่ขาด)
#   */30 7-20 * * * /bin/bash /opt/opddown/sender/run.sh
#   0 1 * * *       /bin/bash /opt/opddown/sender/run.sh --days 2 --clinics
#   30 2 * * *      /bin/bash /opt/opddown/sender/run.sh update
# ส่งข้อมูล -> logs/send.log · update -> logs/update.log (ใช้ node จาก $NODE หรือ PATH)
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$DIR/logs"
cd "$DIR" || exit 1
if [ "${1:-}" = "update" ]; then
  exec /bin/bash "$DIR/sender/update.sh" >> "$DIR/logs/update.log" 2>&1
fi
exec "${NODE:-node}" sender/send.js "$@" >> "$DIR/logs/send.log" 2>&1
