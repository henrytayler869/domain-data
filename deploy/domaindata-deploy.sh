#!/usr/bin/env bash
# Deploy dashboard DomainData trên VPS. Cài ở /usr/local/sbin/domaindata-deploy.
#
# GitHub Actions gọi script này qua một khoá SSH chỉ được chạy đúng lệnh này (forced
# command), không mở được shell. VPS tự kéo main bằng deploy key chỉ đọc, chép thư mục
# dashboard/ vào /opt/domaindata/dashboard, build lại container rồi kiểm tra trang.
# Lỗi thì quay về image trước. Phần còn lại của /opt/domaindata không bị đụng tới.
NAME=domaindata
APP=/opt/domaindata
DEST=/opt/domaindata/dashboard
SRC=dashboard
REPO=git@github-domaindata:henrytayler869/domain-data.git
SERVICE=dashboard
IMAGE=domaindata-dashboard:latest
SITE=domaindata.project896.com
EXCLUDES=(.git node_modules .next .env.local '*.log' '*.bak*')
set -euo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
MIRROR="$APP/.deploy.git"
COMPOSE=/opt/n8n/docker-compose.yml

exec 9>"/var/lock/$NAME-deploy.lock"
flock -w 600 9

# Bản sao chỉ đọc của repo (deploy key), không đụng tới thư mục đang chạy.
[ -d "$MIRROR" ] || git clone --quiet --bare "$REPO" "$MIRROR"
git --git-dir="$MIRROR" fetch --quiet origin +refs/heads/main:refs/heads/main
NEW=$(git --git-dir="$MIRROR" rev-parse main)
PREV=$(cat "$APP/.deployed" 2>/dev/null || true)
echo "==> main ở $(git --git-dir="$MIRROR" log -1 --format='%h %s' main)${PREV:+ (đang chạy ${PREV:0:7})}"

# Chép mã của một commit vào thư mục chạy, giống rsync --delete trước đây.
# Các file bị loại trừ (.env, log, dữ liệu...) không bị chép đè cũng không bị xoá.
sync_code() {
  local tmp; tmp=$(mktemp -d)
  git --git-dir="$MIRROR" archive "$1" $SRC | tar -x -C "$tmp"
  rsync -a --delete --exclude=.deploy.git --exclude=.deployed "${EXCLUDES[@]/#/--exclude=}" "$tmp/${SRC:+$SRC/}" "$DEST/"
  rm -rf "$tmp"
}

healthy() {
  for _ in $(seq 1 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $SITE" http://127.0.0.1:8080/ || true)
    case "$code" in 2??|3??|401) return 0 ;; esac
    sleep 2
  done
  return 1
}

echo "==> Chép mã"
sync_code "$NEW"
# Bản mới của chính script này, thay vào sau khi deploy tốt (không ghi đè script đang chạy).
git --git-dir="$MIRROR" show "main:deploy/$NAME-deploy.sh" > "/usr/local/sbin/$NAME-deploy.next" 2>/dev/null || rm -f "/usr/local/sbin/$NAME-deploy.next"
echo "==> Build $SERVICE"
docker image inspect "$IMAGE" >/dev/null 2>&1 && docker tag "$IMAGE" "${IMAGE%:*}:previous"
if docker compose -f "$COMPOSE" build "$SERVICE" && docker compose -f "$COMPOSE" up -d --no-deps "$SERVICE" && healthy; then
  echo "$NEW" > "$APP/.deployed"
  if [ -s "/usr/local/sbin/$NAME-deploy.next" ]; then
    chmod 755 "/usr/local/sbin/$NAME-deploy.next"
    mv -f "/usr/local/sbin/$NAME-deploy.next" "/usr/local/sbin/$NAME-deploy"
  fi
  docker image prune -f >/dev/null
  echo "==> Đã lên: ${NEW:0:7}"
  exit 0
fi

rm -f "/usr/local/sbin/$NAME-deploy.next"
echo "!! Build lỗi hoặc trang không lên. Log gần nhất:"
docker compose -f "$COMPOSE" logs --tail 30 "$SERVICE" || true
if docker image inspect "${IMAGE%:*}:previous" >/dev/null 2>&1; then
  echo "==> Quay về image trước"
  docker tag "${IMAGE%:*}:previous" "$IMAGE"
  docker compose -f "$COMPOSE" up -d --no-deps --no-build "$SERVICE"
  [ -n "$PREV" ] && sync_code "$PREV"
  healthy && echo "==> Đã quay về bản trước, trang chạy lại." || echo "!! Quay về rồi mà trang vẫn chưa lên."
fi
exit 1
