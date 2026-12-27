#!/usr/bin/env bash
# 手动备份与增量发布共用停写、快照和恢复逻辑。
set -euo pipefail

ROOT=/srv/entroaxiom
DAILY=$ROOT/shared/backups/daily
MANUAL=$ROOT/backups-manual
API_SERVICE=entroaxiom-api.service
PAUSED_TIMERS=()
API_WAS_ACTIVE=0
SNAPSHOT=''

lock_release() {
  exec 9>/run/lock/entroaxiom-release.lock
  flock -n 9 || { echo '已有发布或手动备份在进行。' >&2; return 1; }
}

pause_writers() {
  local timer job state deadline
  for timer in entroaxiom-maintenance.timer entroaxiom-backup.timer; do
    if systemctl is-active --quiet "$timer"; then
      PAUSED_TIMERS+=("$timer")
      systemctl stop "$timer"
    fi
  done
  # 等正在执行的单次任务自然结束，避免复用停写之前发起的快照。
  for job in entroaxiom-maintenance.service entroaxiom-backup.service; do
    deadline=$((SECONDS + 3600))
    while true; do
      if (( SECONDS >= deadline )); then
        echo "等待 $job 完成超时。" >&2
        return 1
      fi
      state=$(systemctl show -p ActiveState --value "$job")
      case "$state" in
        inactive|failed) break ;;
        activating|deactivating|active) sleep 1 ;;
        *) echo "无法确认 $job 的状态 ($state)" >&2; return 1 ;;
      esac
    done
  done
  if systemctl is-active --quiet "$API_SERVICE"; then
    API_WAS_ACTIVE=1
  fi
  systemctl stop "$API_SERVICE"
}

resume_timers() {
  local timer rc=0
  for timer in "${PAUSED_TIMERS[@]}"; do
    systemctl start "$timer" || rc=1
  done
  return "$rc"
}

start_and_check_api() {
  local code endpoint attempt
  systemctl start "$API_SERVICE" || return 1
  for endpoint in healthz readyz; do
    for ((attempt=1; attempt<=15; attempt++)); do
      if code=$(curl --silent --max-time 3 --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:8000/$endpoint"); then
        break
      fi
      sleep 1
    done
    echo "$endpoint=$code"
    if [[ $code != 200 || $attempt -gt 15 ]]; then
      echo "$endpoint 自检失败。" >&2
      return 1
    fi
  done
  systemctl is-active --quiet "$API_SERVICE"
}

latest_snapshot() {
  local snapshots=("$DAILY"/20??????-??????)
  if [[ -d ${snapshots[-1]} ]]; then
    echo "${snapshots[-1]}"
  fi
}

take_snapshot() {
  local previous stamp
  previous=$(latest_snapshot)
  systemctl start entroaxiom-backup.service
  SNAPSHOT=$(latest_snapshot)
  if [[ -z $SNAPSHOT || $SNAPSHOT == "$previous" || ! -s $SNAPSHOT/database.dump ||
        ! -f $SNAPSHOT/uploads.tsv || ! -f $SNAPSHOT/uploads.sha256 ||
        ! -d $SNAPSHOT/uploads/public || ! -d $SNAPSHOT/uploads/private ]] ||
      ! grep -qx 'database=entroaxiom' "$SNAPSHOT/manifest.txt" ||
      ! grep -qx 'result=ok' "$SNAPSHOT/manifest.txt"; then
    echo '未生成完整的新快照，请检查备份服务与 backup.sh 版本。' >&2
    return 1
  fi
  echo "数据库和上传文件快照 $SNAPSHOT"
  stamp=${SNAPSHOT##*/}
  mkdir -p "$MANUAL"
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -tA entroaxiom -c "
    select 'guestbook=' || count(*) from guestbook union all
    select 'replies=' || count(*) from guestbook_replies union all
    select 'articles=' || count(*) from articles union all
    select 'files=' || count(*) from files union all
    select 'shelf=' || count(*) from shelf_items;
  " | tee "$MANUAL/baseline-$stamp.txt"
  echo "$stamp" > "$MANUAL/last-ts.txt"
}

finish_backup() {
  local rc=$?
  trap - EXIT
  if (( API_WAS_ACTIVE )); then start_and_check_api || rc=1; fi
  resume_timers || rc=1
  exit "$rc"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  lock_release
  trap finish_backup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  pause_writers
  take_snapshot
  site_backup="$ROOT/site.bak-${SNAPSHOT##*/}"
  [[ ! -e $site_backup ]]
  cp -aT "$ROOT/site" "$site_backup"
  echo "站点备份 $site_backup"
fi
