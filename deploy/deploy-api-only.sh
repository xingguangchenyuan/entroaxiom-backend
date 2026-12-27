#!/usr/bin/env bash
# 新产物放在 api/ 下，迁移与服务都从 api/node_modules 加载已安装的依赖。
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$SCRIPT_DIR/backup-before-deploy.sh"

case "${1:-}" in
  '') WITH_ADMIN=0 ;;
  --with-admin) WITH_ADMIN=1 ;;
  *) echo '用法 bash deploy-api-only.sh [--with-admin]' >&2; exit 2 ;;
esac

API_ROOT=$ROOT/api
API_SRC=/tmp/stage/api-dist
ADMIN_SRC=/tmp/stage/admin-dist
[[ -f $SCRIPT_DIR/verify-deploy.sh && -s $SCRIPT_DIR/verify-deploy.sh && -r $SCRIPT_DIR/verify-deploy.sh ]] || {
  echo '缺少同目录的 verify-deploy.sh，无法执行新版 API 自检。' >&2
  exit 1
}
lock_release
[[ -s $API_ROOT/dist/server.js && -d $API_ROOT/node_modules && -s $API_ROOT/package.json ]] || {
  echo '增量发布要求已安装后端及其运行时依赖。' >&2
  exit 1
}
RELEASE=$(mktemp -d "$API_ROOT/.release-XXXXXXXX")
NEW=$RELEASE/dist
MIGRATING=0
ADMIN_RELEASE=''
echo "本次发布目录 $RELEASE"

stage_build() {
  local src=$1 dst=$2
  mkdir -m 755 "$dst"
  rsync -rpt --chmod=D755,F644 "$src/" "$dst/"
}

restore_directory() {
  local live=$1 release=$2
  [[ -d $release/previous ]] || return 0
  if [[ -e $live ]]; then mv -T "$live" "$release/failed" || return 1; fi
  mv -T "$release/previous" "$live"
}

finish_release() {
  local rc=$? restart=1
  trap - EXIT
  if (( rc != 0 )); then
    echo "发布失败，退出码 $rc。快照 ${SNAPSHOT:-尚未完成}。数据库保留现状。" >&2
    if (( MIGRATING )); then
      # 中断 systemd-run 的客户端时，先确保迁移进程已经退出。
      if systemctl is-active --quiet entroaxiom-release-migrate.service; then
        systemctl stop entroaxiom-release-migrate.service || restart=0
      fi
    fi
    if [[ -d $RELEASE/previous ]]; then
      systemctl stop "$API_SERVICE" || restart=0
      if (( restart )); then restore_directory "$API_ROOT/dist" "$RELEASE" || restart=0; fi
    fi
    if [[ -n $ADMIN_RELEASE ]]; then
      restore_directory "$ROOT/admin" "$ADMIN_RELEASE" || echo "后台静态回退失败，请检查 $ADMIN_RELEASE。" >&2
    fi
    if (( ! restart )); then
      echo "无法安全恢复旧服务，请核对 $RELEASE 和迁移状态。" >&2
    elif (( API_WAS_ACTIVE )); then
      start_and_check_api || echo '旧服务自检失败，请检查 API 和数据库迁移日志。' >&2
    fi
  fi
  resume_timers || rc=1
  if (( rc == 0 )); then echo "后端发布完成，旧产物保存在 $RELEASE/previous"; fi
  exit "$rc"
}

chmod 755 "$RELEASE"
stage_build "$API_SRC" "$NEW"
for file in server.js scripts/migrate.js scripts/maintenance.js jobs/{archive-worker,queue-worker,queue,process-archive}.js \
  modules/imports/{assets,import,export,queue}.js \
  db/migrations/{0001_init,0002_shelf_published_cover,0003_members,0004_publication,0005_storage,0006_public_read,0007_archive_jobs}.sql; do
  [[ -f $NEW/$file && -s $NEW/$file ]] || { echo "后端产物缺少 $file" >&2; exit 1; }
done
if (( WITH_ADMIN )); then
  [[ -d $ROOT/admin && -s $ADMIN_SRC/index.html ]] || { echo '后台静态目录或新首页缺失。' >&2; exit 1; }
  ADMIN_RELEASE=$(mktemp -d "$ROOT/.admin-release-XXXXXXXX")
  stage_build "$ADMIN_SRC" "$ADMIN_RELEASE/admin"
  [[ -s $ADMIN_RELEASE/admin/index.html ]]
fi

trap finish_release EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pause_writers
take_snapshot

# 用 API 服务相同的环境文件和账号执行本次产物中的迁移。
MIGRATING=1
systemd-run --unit=entroaxiom-release-migrate --quiet --wait --collect --pipe \
  --uid=entroaxiom --gid=entroaxiom --property="WorkingDirectory=$API_ROOT" \
  --property=EnvironmentFile=/etc/entroaxiom/api.env \
  /usr/bin/env NODE_ENV=production MIGRATIONS_DIR="$NEW/db/migrations" \
  /usr/bin/node "$NEW/scripts/migrate.js"
MIGRATING=0

mv -T "$API_ROOT/dist" "$RELEASE/previous"
mv -T "$NEW" "$API_ROOT/dist"
start_and_check_api
# 仅在切换后的新版 API 上执行。回退和手动备份仍使用旧版支持的健康端点。
bash "$SCRIPT_DIR/verify-deploy.sh" --public-api-only
if (( WITH_ADMIN )); then
  mv -T "$ROOT/admin" "$ADMIN_RELEASE/previous"
  mv -T "$ADMIN_RELEASE/admin" "$ROOT/admin"
  echo "旧后台目录 $ADMIN_RELEASE/previous"
fi
