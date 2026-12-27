#!/usr/bin/env bash
# 快照式备份：每次一个时间戳目录，数据库与上传文件严格配对
#
#   BACKUP_ROOT/daily/YYYYMMDD-HHMMSS/
#     database.dump        pg_dump --format=custom
#     uploads.tsv          与 dump 共用同一数据库快照的文件清单（路径、字节数）
#     uploads.sha256       源附件逐个计算的校验和，可在快照根目录复核
#     uploads/public/…     公开上传文件（rsync 镜像）
#     uploads/private/…    私密上传文件（不要放到任何可公开目录）
#     manifest.txt         时间戳/库名/PG 版本/源路径/文件数/校验和/结果
#
# 设计要点：
#   1. 先写 .tmp-<stamp> 临时目录，全部校验通过后再原子改名为正式快照，
#      失败时清理临时目录并 exit 非 0 —— 绝不留下"看起来成功"的半成品。
#   2. 每一份快照都自带 db + uploads，恢复时不会出现"今天的库配昨天的文件"。
#   3. 周备（周日）用 --link-dest 硬链接到当日快照，省空间且旧快照不会被后续写入改动。
#   4. 清理按快照目录整体进行：日备保留 7 份、周备保留 4 份。
#
# 用法：由 entroaxiom-backup.service 调用（EnvironmentFile=/etc/entroaxiom/api.env），
#       手工触发：sudo systemctl start entroaxiom-backup.service
set -euo pipefail
export LC_ALL=C
umask 077

: "${DATABASE_URL:?需要 DATABASE_URL（来自 /etc/entroaxiom/api.env）}"
: "${BACKUP_ROOT:?需要 BACKUP_ROOT（来自 /etc/entroaxiom/api.env）}"
: "${UPLOAD_ROOT:?需要 UPLOAD_ROOT（来自 /etc/entroaxiom/api.env）}"

KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"
BACKUP_ROOT="$(realpath -m -- "$BACKUP_ROOT")"

STAMP="$(date +%Y%m%d-%H%M%S)"
DAY_OF_WEEK="$(date +%u)"            # 1..7，周日是 7
DAILY_DIR="${BACKUP_ROOT}/daily"
WEEKLY_DIR="${BACKUP_ROOT}/weekly"
TARGET="${DAILY_DIR}/${STAMP}"
TMP=""

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

finish() {
  local rc=$?
  if [ -n "${TMP}" ] && [ -d "${TMP}" ]; then
    rm -rf "${TMP}"
    log "已清理未完成的临时目录 ${TMP}"
  fi
  if (( rc != 0 )); then log "备份失败（exit ${rc}）"; fi
}
trap finish EXIT

for source in public private; do
  if [[ ! -d "$UPLOAD_ROOT/$source" || -L "$UPLOAD_ROOT/$source" ]]; then
    log "上传目录缺失或不是实际目录 $UPLOAD_ROOT/$source"
    exit 2
  fi
done
if [[ ! "$KEEP_DAILY" =~ ^[1-9][0-9]*$ || ! "$KEEP_WEEKLY" =~ ^[1-9][0-9]*$ ]]; then
  log "备份保留数量必须为正整数"
  exit 2
fi
mkdir -p "${DAILY_DIR}" "${WEEKLY_DIR}"
if [ -e "${TARGET}" ]; then
  log "目标快照目录已存在，拒绝覆盖：${TARGET}"
  exit 3
fi
TMP="$(mktemp -d "$DAILY_DIR/.tmp-$STAMP-XXXXXXXX")"
mkdir -p "${TMP}/uploads/public" "${TMP}/uploads/private"

log "开始备份 ${STAMP}"

# 1) 数据库与附件使用一致的快照。
# 锁号与 retryStorageCleanups 共用。先等已开始的删除结束，再取快照。
# pg_dump 结束即提交只读事务，会话锁保留到计算源附件校验和并完成复制。
UPLOAD_ROOT="$(realpath -- "$UPLOAD_ROOT")"
export UPLOAD_ROOT
(
  cd "$TMP"
  export BACKUP_PATH_FILTER='
    NF != 2 || $1 !~ /^(private|public)\/[A-Za-z0-9][A-Za-z0-9._-]*$/ || $2 !~ /^[0-9]+$/ { exit 1 }
    { print $1 }
  '
  # ON_ERROR_STOP 不处理 \! 的退出码。子命令出错即退出，最后一步成功才会生成 database.dump。
  psql -X -q -v ON_ERROR_STOP=1 "$DATABASE_URL" <<'SQL'
select pg_advisory_lock(42797, 2) as backup_lock \gset
begin isolation level repeatable read read only;
select pg_export_snapshot() as snapshot_id \gset
\setenv DB_SNAPSHOT :snapshot_id
\copy (select current_database(), current_setting('server_version')) to 'database.tsv'
\copy (select (visibility || '/' || storage_key) collate "C" as name, size from files where deleted_at is null order by 1) to 'uploads.tsv'
\! pg_dump --snapshot="$DB_SNAPSHOT" --format=custom --no-owner --no-privileges --exclude-table-data=public.archive_jobs --file=database.part "$DATABASE_URL"
\if :SHELL_ERROR
  \quit
\endif
commit;
\! awk -F '\t' "$BACKUP_PATH_FILTER" uploads.tsv > paths
\if :SHELL_ERROR
  \warn 上传文件清单包含非法路径或大小
  \quit
\endif
\! (cd "$UPLOAD_ROOT" && while IFS= read -r p; do test -f "$p" && test ! -L "$p" || exit 1; done) < paths
\if :SHELL_ERROR
  \warn 上传文件缺失或类型异常
  \quit
\endif
\! (cd "$UPLOAD_ROOT" && xargs -r -d '\n' sha256sum) < paths > source.sha256
\if :SHELL_ERROR
  \quit
\endif
\! rsync -a --files-from=paths "$UPLOAD_ROOT/" uploads/ && mv database.part database.dump
select pg_advisory_unlock(42797, 2) as unlocked \gset
SQL
)

# 2) 核对 dump 和快照内的实体，仅包含快照引用的文件。
[ -s "${TMP}/database.dump" ] || { log "数据库或附件备份未完成"; exit 4; }
pg_restore --list "${TMP}/database.dump" > /dev/null
find "$TMP/uploads" -type f -printf '%P\t%s\n' | sort > "$TMP/copied.tsv"
if ! cmp -s "$TMP/uploads.tsv" "$TMP/copied.tsv"; then
  log "上传文件与数据库快照中的路径或大小不一致"
  exit 4
fi
# 3) 把源路径改成相对快照根目录的路径，逐个比对源附件和副本的实际内容。
sed 's#  #  uploads/#' "$TMP/source.sha256" > "$TMP/uploads.sha256"
if [[ -s "$TMP/uploads.tsv" ]]; then
  (cd "$TMP" && sha256sum --check --strict --quiet uploads.sha256)
fi
IFS=$'\t' read -r DB_NAME SERVER_VERSION < "$TMP/database.tsv"
rm "$TMP/paths" "$TMP/copied.tsv" "$TMP/source.sha256" "$TMP/database.tsv"
PUBLIC_COUNT="$(find "${TMP}/uploads/public" -type f | wc -l | tr -d ' ')"
PRIVATE_COUNT="$(find "${TMP}/uploads/private" -type f | wc -l | tr -d ' ')"
DUMP_SHA="$(sha256sum "${TMP}/database.dump" | awk '{print $1}')"
DUMP_SIZE="$(wc -c < "${TMP}/database.dump" | tr -d ' ')"

# 4) manifest：只写元信息，不写口令/连接串
{
  printf 'snapshot=%s\n' "${STAMP}"
  printf 'created_at=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'database=%s\n' "${DB_NAME}"
  printf 'pg_dump_version=%s\n' "$(pg_dump --version | head -n 1)"
  printf 'server_version=%s\n' "$SERVER_VERSION"
  printf 'upload_source=%s\n' "${UPLOAD_ROOT}"
  printf 'database_dump_sha256=%s\n' "${DUMP_SHA}"
  printf 'database_dump_bytes=%s\n' "${DUMP_SIZE}"
  printf 'uploads_public_files=%s\n' "${PUBLIC_COUNT}"
  printf 'uploads_private_files=%s\n' "${PRIVATE_COUNT}"
  printf 'result=ok\n'
} > "${TMP}/manifest.txt"

if find "${BACKUP_ROOT}" \( -name '.env*' -o -name '*.cookie' \) -print -quit | grep -q .; then
  log "备份目录出现敏感文件，请立即清理"
  exit 5
fi

# 5) 原子改名：到这一步才算成功
mv -T "${TMP}" "${TARGET}"
log "快照完成：${TARGET}（库 ${DB_NAME}，dump ${DUMP_SIZE} 字节，公共文件 ${PUBLIC_COUNT}，私密文件 ${PRIVATE_COUNT}）"

# 6) 周备：周日再做一份硬链接副本（不复制数据，旧快照不受影响）
if [ "${DAY_OF_WEEK}" = "7" ]; then
  WEEKLY_TARGET="${WEEKLY_DIR}/${STAMP}"
  if [ ! -e "${WEEKLY_TARGET}" ]; then
    TMP="$(mktemp -d "$WEEKLY_DIR/.tmp-$STAMP-XXXXXXXX")"
    rsync -a --link-dest="${TARGET}" "${TARGET}/" "${TMP}/"
    mv -T "${TMP}" "${WEEKLY_TARGET}"
    log "周备完成：${WEEKLY_TARGET}"
  fi
fi

# 7) 清理：按快照目录整体删除（而不是删目录里的某个文件）
prune() {
  local dir="$1" keep="$2" i
  local -a snapshots
  mapfile -d '' -t snapshots < <(
    find "$dir" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended \
      -regex '.*/20[0-9]{6}-[0-9]{6}' -print0 | sort -z
  )
  local total="${#snapshots[@]}"
  if [ "${total}" -le "${keep}" ]; then return 0; fi
  local remove_count=$((total - keep))
  for ((i = 0; i < remove_count; i++)); do
    rm -rf "${snapshots[$i]}"
    log "清理旧快照 $((i + 1))/${remove_count}：${snapshots[$i]}"
  done
}
prune "${DAILY_DIR}" "${KEEP_DAILY}"
prune "${WEEKLY_DIR}" "${KEEP_WEEKLY}"

log "备份成功：${TARGET}"
