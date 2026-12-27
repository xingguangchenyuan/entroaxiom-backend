# 恢复演练（RTO 4h / RPO 24h）

从 `BACKUP_ROOT` 的 `daily` 或 `weekly` 下选取**同一时间戳**的整份快照。目录内有 `database.dump`、
`uploads/public/`、`uploads/private/` 和 `manifest.txt`。新版备份另含附件清单 `uploads.tsv` 和逐文件校验和 `uploads.sha256`。

当前 `backup.sh` 通过 `--exclude-table-data=public.archive_jobs` 排除任务行，`0007` 快照保留空表和索引。
`UPLOAD_ROOT/.staging`、`IMPORT_ROOT` 仅存放临时数据。恢复后先核对已提交的文章及附件，再重新上传未提交的导入、重新发起所需的导出。

## 0. 准备隔离环境并校验数据库备份

以下命令在装有 PostgreSQL 16 和已构建 API 的隔离主机上执行。
将整份快照复制到测试主机，并让 `entroaxiom` 用户可读。先创建由该用户拥有的空库，
确认创建成功后开启独立的 Bash 会话。示例使用本地 Unix 套接字及同名用户认证。

```bash
sudo -u postgres createdb --owner=entroaxiom entroaxiom_restore && sudo -u entroaxiom bash
```

在新会话中选择要恢复的快照，后续各节沿用此会话。

```bash
set -euo pipefail
umask 077
export LC_ALL=C
SNAP=/srv/entroaxiom/shared/backups/daily/20261226-163737
RESTORE_DB='postgresql://entroaxiom@localhost/entroaxiom_restore?host=/var/run/postgresql'
RESTORE_DIR=$(mktemp -d /tmp/entroaxiom-restore.XXXXXXXX)
echo "$RESTORE_DIR"
(
  cd "$SNAP"
  cat manifest.txt
  grep -qx 'result=ok' manifest.txt
  awk -F= '$1 == "database_dump_sha256" {print $2 "  database.dump"}' manifest.txt | sha256sum --check --strict
)
```

## 1. 将库恢复到空库并导出所需附件

```bash
pg_restore --single-transaction --exit-on-error --no-owner --no-privileges \
  -d "$RESTORE_DB" "$SNAP/database.dump"
psql -X -v ON_ERROR_STOP=1 "$RESTORE_DB" -c 'SELECT version FROM schema_migrations ORDER BY version'
psql -XqAt -v ON_ERROR_STOP=1 "$RESTORE_DB" > "$RESTORE_DIR/expected.tsv" <<'SQL'
copy (select (visibility || '/' || storage_key) collate "C", size
      from files where deleted_at is null order by 1) to stdout;
SQL
```

## 2. 在新目录恢复附件并核对路径、大小和内容

新版快照执行以下检查，零附件也适用。对于缺少两份附件清单的早期快照，跳过依赖 `uploads.tsv` 和 `uploads.sha256` 的两行，仍核对数据库导出的路径和字节数，另行核查内容并记录差异。

```bash
cd "$RESTORE_DIR"
cmp expected.tsv "$SNAP/uploads.tsv"
rsync -a "$SNAP/uploads/" uploads/
find uploads -type f -printf '%P\t%s\n' | sort | cmp expected.tsv -
find uploads -type f -print0 | sort -z | xargs -0 -r sha256sum | cmp "$SNAP/uploads.sha256" -
```

## 3. 在隔离环境验证当前 API

先按原版本核对业务数据。验证当前 API 时，在恢复库上运行当前构建的迁移程序。`0003`、`0006` 快照会补齐至 `0007_archive_jobs`，已应用的版本会跳过。若仅演练历史版本，按对应版本的手册启动和验收。

```bash
cd /srv/entroaxiom/api
restore_api=(env -i PATH="$PATH" NODE_ENV=test HOST=127.0.0.1 PORT=18000
  PUBLIC_ORIGIN=http://127.0.0.1:18000 DATABASE_URL="$RESTORE_DB"
  SESSION_SECRET="$(openssl rand -hex 32)" IP_HASH_SECRET="$(openssl rand -hex 32)"
  UPLOAD_ROOT="$RESTORE_DIR/uploads" IMPORT_ROOT="$RESTORE_DIR/imports"
  BACKUP_ROOT="$RESTORE_DIR/backups" /usr/bin/node)
"${restore_api[@]}" dist/scripts/migrate.js
psql -X -v ON_ERROR_STOP=1 "$RESTORE_DB" -c '\d public.archive_jobs'
test "$(psql -XqAt -v ON_ERROR_STOP=1 "$RESTORE_DB" -c 'SELECT count(*) FROM public.archive_jobs')" = 0
```

确认任务表为空，主键及 `archive_jobs_pending_idx`、`archive_jobs_expiry_idx`、`archive_jobs_owner_idx` 三个索引齐全后启动 API。服务开始监听后会自动认领待处理任务。

```bash
"${restore_api[@]}" --max-old-space-size=384 dist/server.js
```

在另一个终端和浏览器中验证以下项目。

1. `curl -fsS http://127.0.0.1:18000/readyz` 返回 `{"status":"ready"}`。当前版本检查 7 个迁移和 23 张必需业务表。
2. 公开文章/书架条数与备份前一致（`/api/public/essays`、`/api/public/shelf`）。
3. `/api/public/files` 里随机挑一个，`curl -I http://127.0.0.1:18000/uploads/public/<id>.<ext>` 返回 200。
   （验证阶段由 Node 直接提供静态文件，正式环境由 Nginx 提供。）
4. 用私密文件的完整文件名访问 `/uploads/public/<私密id>.<ext>` 和 `/uploads/private/<私密id>.<ext>` 都应返回 404，
   后台 `/api/admin/files/<id>/content` 用管理员 Cookie 能读到。
5. 后台能登录，打开一篇草稿能看到正文与版本列表，发布时间/发布版本号与备份前一致。
6. 抽查一条留言的审核证据仍在（`moderation_evidence` 是快照，不受规则改名影响）。

## 4. 记录

WSL2 上的 PostgreSQL 16.16 已使用合成数据验证 `0003`、`0006`、`0007` 三种版本的备份和还原。各版本业务数据与附件一致，`0007` 恢复后任务表为空且保留索引。生产机部署和验收待执行。

把下面几项写进变更记录（也追加到 `docs/ACCEPTANCE.md` 的演练小节）：

- 用的是哪一份快照（目录名）、manifest 里的 `created_at` 与 `database_dump_sha256`
- 开始与结束时间、总耗时（RTO 目标 4h）
- 与生产环境的差异（条数、缺失文件、时区/编码差异）
- 遇到的问题与改进项

## 5. 恢复到生产环境

1. 暂停备份和维护定时器，停止接收写请求，等待在途作业完成后停 `entroaxiom-api.service`。
2. 用 `systemctl start entroaxiom-backup.service` 保存当前状态，核对新快照的 `manifest.txt` 和 `result=ok`。
3. 从已验证的目标快照恢复到新库和新上传目录，按目标 API 版本执行迁移和队列检查。保留旧库及原目录，切换数据库和附件时一并启用空的 `.staging` 与 `IMPORT_ROOT`，按[部署手册](../docs/DEPLOY.md)复核权限。
4. 启动 API，在生产端口和域名重复第 3 节的 1–6 项验证，确认通过后恢复写入和原先启用的定时器。

## 6. 不要做的事

- 不要用 `pg_dump --clean` 直连生产库；也不要在生产库上 `pg_restore --clean`。
- 快照中包含私密附件及数据库中的账户、会话哈希。限制读取权限，环境文件和 Cookie 单独管理。
- 不要把备份目录放在任何 Nginx 可以读到的静态根目录下。
- 不要只恢复数据库而不恢复 uploads —— 引用会全部变成悬空。
