#!/usr/bin/env bash
# เปิด/ปิดข้อความ "ปิดปรับปรุง" ของเว็บ (มีผลทันที ไม่ต้อง restart)
#   sudo bash /opt/opddown/app/scripts/maintenance.sh on|off|status
# คนทั่วไปเห็นหน้าปิดปรับปรุงทุกหน้า ผู้ดูแลเข้าสู่ระบบที่ /admin.html แล้วใช้ได้ตามปกติ ไม่กระทบการส่งข้อมูลของ รพ. (/api/his)
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FLAG="$APP_DIR/data/maintenance.on"

case "${1:-status}" in
  on)
    if [ ! -d "$APP_DIR/data" ]; then
      mkdir "$APP_DIR/data"
      chown --reference="$APP_DIR" "$APP_DIR/data"
    fi
    touch "$FLAG" ;;
  off) rm -f "$FLAG" ;;
  status) ;;
  *) echo "วิธีใช้: maintenance.sh on|off|status"; exit 2 ;;
esac

if [ -e "$FLAG" ]; then echo "เว็บ: ปิดปรับปรุง (ผู้ดูแลเข้าใช้ที่ /admin.html)"; else echo "เว็บ: เปิดใช้งานปกติ"; fi
