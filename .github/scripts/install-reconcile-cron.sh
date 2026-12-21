#!/usr/bin/env bash
# Cài "nhịp tim" cho bộ điều phối tự lành bằng NATIVE VPS cron.
# Chạy TRÊN VPS (được pipe qua `ssh ... bash -s`). Idempotent — chạy lại an toàn.
#
# Tick gọi /api/n8n/wayback-dispatch TỪ BÊN TRONG container dashboard:
#   - dùng N8N_API_TOKEN + PORT sẵn có trong container (không cần biết/không lộ token)
#   - hit http://127.0.0.1 → bỏ qua Cloudflare hoàn toàn
# Chạy bằng root qua lệnh "reconcile-cron" của /usr/local/sbin/domaindata-deploy.
set -euo pipefail

# Mọi thứ của dự án nằm trong /srv/domaindata (quy ước VPS: dự án chỉ ở /srv/<tên>).
APP_DIR="/srv/domaindata"
TICK="$APP_DIR/scripts/reconcile-tick.sh"
LOG_DIR="$APP_DIR/logs"
mkdir -p "$APP_DIR/scripts" "$LOG_DIR"

cat > "$TICK" <<'OUTER_EOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
# Tham số 1 = "wayback" → tick NHẸ (chỉ sweep + nạp slot Wayback); bỏ trống → tick đầy đủ.
QS=""; [ "${1:-}" = "wayback" ] && QS="?only=wayback"
CID="$(docker compose -f /srv/domaindata/dashboard/docker-compose.yml ps -q dashboard)"
[ -n "$CID" ] || { echo "$(date -Is) ERROR: dashboard container not found"; exit 1; }
docker exec -i -e TICK_QS="$QS" "$CID" node <<'NODE'
const port = process.env.PORT || 3000;
const token = process.env.N8N_API_TOKEN;
// Giờ log theo GMT+7 (Asia/Ho_Chi_Minh), vd 2026-12-16T08:45:05.430+07:00.
const ts = () => new Date(Date.now() + 7 * 3600e3).toISOString().replace("Z", "+07:00");
if (!token) { console.error(ts(), "ERROR: no N8N_API_TOKEN in container"); process.exit(1); }
fetch("http://127.0.0.1:" + port + "/api/n8n/wayback-dispatch" + (process.env.TICK_QS || ""), {
  method: "POST",
  headers: { Authorization: "Bearer " + token },
})
  .then(async (r) => { console.log(ts(), "HTTP", r.status, await r.text()); if (!r.ok) process.exit(1); })
  .catch((e) => { console.error(ts(), String(e)); process.exit(1); });
NODE
OUTER_EOF
chmod +x "$TICK"

# Crontab của user: tick đầy đủ mỗi 20' (khớp ngưỡng heartbeat 75') + tick nhẹ Wayback
# mỗi 5' ở các phút LỆCH tick đầy đủ (không chạy chồng → không gửi trùng / vượt cap slot).
# Xoá dòng cũ rồi thêm lại.
# Lưu ý: `crontab -l` trả exit 1 khi user CHƯA có crontab → phải bọc `|| true` để
# không bị set -e/pipefail giết trước khi cài.
EXISTING="$(crontab -l 2>/dev/null || true)"
FILTERED="$(printf '%s\n' "$EXISTING" | grep -v 'reconcile-tick.sh' || true)"
{ printf '%s\n' "$FILTERED"
  echo "*/20 * * * * $TICK >> $LOG_DIR/reconcile-tick.log 2>&1"
  echo "5,10,15,25,30,35,45,50,55 * * * * $TICK wayback >> $LOG_DIR/reconcile-tick-wayback.log 2>&1"
} | crontab -

# Bản cũ nằm trong $HOME: chuyển log sang $LOG_DIR rồi xoá script cũ.
for f in reconcile-tick.log reconcile-tick-wayback.log; do
  if [ -f "$HOME/$f" ]; then cat "$HOME/$f" >> "$LOG_DIR/$f" && rm -f "$HOME/$f"; fi
done
rm -f "$HOME/reconcile-tick.sh"

# Log tự xoay vòng, giữ 4 bản (cần root; bỏ qua nếu không ghi được).
if [ -w /etc/logrotate.d ]; then
  cat > /etc/logrotate.d/domaindata-reconcile <<ROT
$LOG_DIR/reconcile-tick*.log {
    weekly
    rotate 4
    compress
    missingok
    notifempty
    copytruncate
}
ROT
fi

echo "=== crontab đã cài ==="
crontab -l | grep 'reconcile-tick.sh' || { echo "ERROR: cron chưa vào"; exit 1; }

echo "=== chạy thử 1 lần ngay ==="
if "$TICK"; then echo "=== tick OK ==="; else echo "=== tick FAILED (xem output trên) ==="; exit 1; fi
