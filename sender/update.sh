#!/usr/bin/env bash
# อัปเดต HISOPDDown sender ของ รพ. ให้เป็นเวอร์ชันล่าสุด (cron ทุกคืน หรือรันเอง) งานจริงอยู่ใน update.js
#   bash /opt/opddown/sender/update.sh
export PATH="${PATH:-}:/usr/local/bin:/usr/bin:/bin"
exec "${NODE:-node}" "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/update.js" "$@"
