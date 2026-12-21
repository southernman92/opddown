#!/usr/bin/env bash
# อัปเดตเซิร์ฟเวอร์ สสจ. (dashboard + API) เป็นเวอร์ชันล่าสุดจาก GitHub
#   sudo bash /opt/opddown/app/scripts/update-server.sh
# ขั้นตอน: สำรองฐานข้อมูล -> git pull -> npm ci (ถ้า package-lock เปลี่ยน) -> restart service -> ตรวจ /api/health
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE="${SERVICE:-opddown}"
BRANCH="${BRANCH:-main}"
PORT="${PORT:-$(grep -E "^PORT=" "$APP_DIR/.env" 2>/dev/null | cut -d= -f2-)}"; PORT="${PORT:-3000}"
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$APP_DIR")/backup}"
KEEP_DAYS="${KEEP_DAYS:-14}"
OWNER="$(stat -c %U "$APP_DIR")"
git() { command git -c safe.directory="$APP_DIR" -C "$APP_DIR" "$@"; }

[ "$(id -u)" -eq 0 ] || { echo "ต้องรันด้วย root (sudo)"; exit 1; }
cd "$APP_DIR"
echo "== โฟลเดอร์แอป: $APP_DIR (เจ้าของ $OWNER) =="

# 1) สำรองฐานข้อมูล SQLite แบบปลอดภัยขณะระบบทำงาน
mkdir -p "$BACKUP_DIR"
DB_FILE="$(grep -E '^DB_FILE=' .env 2>/dev/null | cut -d= -f2- || true)"
DB_FILE="${DB_FILE:-./data/opd.sqlite}"
case "$DB_FILE" in /*) ;; *) DB_FILE="$APP_DIR/${DB_FILE#./}" ;; esac
if [ -f "$DB_FILE" ]; then
  DEST="$BACKUP_DIR/opd-$(date +%F-%H%M).sqlite"
  node -e "require('better-sqlite3')(process.argv[1],{readonly:true}).backup(process.argv[2]).then(()=>console.log('สำรองฐานข้อมูล ->',process.argv[2]))" "$DB_FILE" "$DEST"
  cp -a .env "$BACKUP_DIR/env-$(date +%F-%H%M)" 2>/dev/null || true
  find "$BACKUP_DIR" -type f -mtime +"$KEEP_DAYS" -delete
else
  echo "ไม่พบไฟล์ฐานข้อมูล $DB_FILE (ข้ามการสำรอง)"
fi

# 2) ดึงโค้ดใหม่
OLD="$(git rev-parse --short HEAD)"
git fetch -q origin "$BRANCH"
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "พบไฟล์ที่ถูกแก้ในเครื่อง (git status) — เก็บไว้ด้วย git stash ก่อนอัปเดต"
  git stash push -q -m "auto-stash ก่อนอัปเดต $(date +%F-%H%M)"
fi
git merge -q --ff-only "origin/$BRANCH"
NEW="$(git rev-parse --short HEAD)"
echo "เวอร์ชัน: $OLD -> $NEW"
git log --oneline "$OLD..$NEW" | sed 's/^/  + /'

# 3) ติดตั้ง dependency เฉพาะเมื่อ package-lock.json เปลี่ยน หรือยังไม่มี node_modules
if [ ! -d node_modules ] || ! git diff --quiet "$OLD" "$NEW" -- package-lock.json; then
  echo "ติดตั้ง dependency (npm ci --omit=dev)"
  npm ci --omit=dev --no-audit --no-fund
fi
chown -R "$OWNER": "$APP_DIR"

# 4) restart และตรวจสุขภาพ
systemctl restart "$SERVICE"
for i in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
    echo; echo "== อัปเดตสำเร็จ: $NEW =="
    exit 0
  fi
  sleep 1
done
echo "!! service ไม่ตอบที่พอร์ต $PORT — ดู log: journalctl -u $SERVICE -n 50 --no-pager"
echo "   ย้อนกลับเวอร์ชันเดิม: git -C $APP_DIR reset --hard $OLD && systemctl restart $SERVICE"
exit 1
