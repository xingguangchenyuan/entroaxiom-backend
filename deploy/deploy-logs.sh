#!/usr/bin/env bash
# 同一进程复用增量发布的停写、快照、迁移与失败回退，覆盖后台静态自检。
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$SCRIPT_DIR/deploy-api-only.sh" --with-admin

PID=$(systemctl show -p MainPID --value "$API_SERVICE")
ps -o pid,user,group,args -p "$PID"
grep -E '^Groups:' "/proc/$PID/status" || true
for logfile in /var/log/nginx/access.log /var/log/entroaxiom/api.log; do
  if sudo -u entroaxiom test -r "$logfile"; then
    echo "$logfile 可读"
  else
    echo "$logfile 不可读" >&2
  fi
done

admin_request() {
  local path=$1 expected=$2 code
  code=$(curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' \
    --resolve admin.entroaxiom.com:443:127.0.0.1 "https://admin.entroaxiom.com$path")
  echo "admin$path=$code"
  [[ $code == "$expected" ]]
}
admin_request / 200
admin_request /api/admin/logs 401
