#!/usr/bin/env bash
# อัปเดต HISOPDDown sender ของ รพ. ให้เป็นเวอร์ชันล่าสุด (ใช้ใน cron ทุกคืน หรือรันเอง)
#   bash /opt/opddown/sender/update.sh
# ไม่แตะไฟล์ sender/.env · ถ้ามีไฟล์ที่แก้ในเครื่องจะไม่อัปเดตและแจ้งเตือน
set -uo pipefail

DIR="${OPDDOWN_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRANCH="${BRANCH:-main}"
git() { command git -c safe.directory="$DIR" -C "$DIR" "$@"; }
log() { echo "$(date '+%F %T') [update] $*"; }

cd "$DIR" || exit 1
[ -d .git ] || { log "โฟลเดอร์ $DIR ไม่ใช่ git (ติดตั้งจาก zip) — ดูหัวข้อ 'เปลี่ยนจาก zip เป็น git' ในคู่มือ"; exit 1; }

OLD="$(git rev-parse --short HEAD)"
if ! git fetch -q origin "$BRANCH"; then log "ดึงข้อมูลจาก GitHub ไม่ได้ (ตรวจอินเทอร์เน็ต/firewall)"; exit 1; fi
if [ "$(git rev-parse HEAD)" = "$(git rev-parse "origin/$BRANCH")" ]; then log "เป็นเวอร์ชันล่าสุดแล้ว ($OLD)"; exit 0; fi
if ! git diff --quiet; then
  log "มีไฟล์ที่ถูกแก้ในเครื่อง ไม่อัปเดตอัตโนมัติ:"; git status --short
  log "ถ้าแก้ SQL ให้คัดลอกไปเป็น sender/local.sql แล้วตั้ง HIS_SQL_FILE=sender/local.sql จากนั้นรัน git checkout -- . "
  exit 1
fi
git merge -q --ff-only "origin/$BRANCH" || { log "merge ไม่ได้"; exit 1; }
NEW="$(git rev-parse --short HEAD)"
if [ ! -d node_modules/mysql2 ] || ! git diff --quiet "$OLD" "$NEW" -- package-lock.json; then
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund -s || { log "npm ci ไม่สำเร็จ"; exit 1; }
fi
log "อัปเดตแล้ว $OLD -> $NEW"
git log --oneline "$OLD..$NEW" | sed 's/^/    + /'
