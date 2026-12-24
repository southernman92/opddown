#!/usr/bin/env bash
# สำรองฐานข้อมูล SQLite แบบปลอดภัยขณะระบบทำงาน (เครื่อง สสจ.)
#   bash scripts/backup-db.sh                 # opd-YYYY-MM-DD.sqlite และลบไฟล์รายวันที่เก่ากว่า KEEP_DAYS (14)
#   bash scripts/backup-db.sh before-update   # opd-before-update.sqlite
# cron: 0 3 * * * /bin/bash /opt/opddown/app/scripts/backup-db.sh
set -euo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_FILE="${DB_FILE:-$APP_DIR/data/opd.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$APP_DIR")/backup}"
KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p "$BACKUP_DIR"
NAME="${1:-$(date +%F)}"
DEST="$BACKUP_DIR/opd-$NAME.sqlite"
cd "$APP_DIR"
node -e "require('better-sqlite3')(process.argv[1],{readonly:true}).backup(process.argv[2]).then(()=>console.log('backup ->',process.argv[2]))" "$DB_FILE" "$DEST"
if [ -z "${1:-}" ]; then
  find "$BACKUP_DIR" -name 'opd-20??-??-??.sqlite' -mtime +"$KEEP_DAYS" -delete
fi
