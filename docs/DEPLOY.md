# 生产部署手册（Node.js 22+ / Fastify 5 / PostgreSQL 16 / Kysely / systemd）

本文是**当前有效**的部署说明。仓库里任何提到 FastAPI / uvicorn / Python 后端的文字都属于历史说明或对错误格式的描述
（`error.details` 沿用 FastAPI 风格的 `[{loc,msg}]`），不是本项目的运行时依赖。

## 0. 拓扑

| 域名 | 静态根 | 说明 |
| --- | --- | --- |
| `https://entroaxiom.com` | `/srv/entroaxiom/site` | 前台站点（Vite/React 产物，history 路由） |
| `https://admin.entroaxiom.com` | `/srv/entroaxiom/admin` | 后台（`pnpm build:admin:subdomain` 产物，hash 路由） |

- 两个域名的 `/api/` 都反代到同一个 `127.0.0.1:8000`（Node/Fastify 只监听本机）。
- `/uploads/public/` 在两个域名下都只读提供；`/uploads/private/` 在两个域名下都直接 404。
- 会话 Cookie `sid` 是 **host-only**（后端不设 `Domain`），所以两个域名各自持有自己的会话，但指向同一份数据。
- 后端 `PUBLIC_ORIGIN=https://entroaxiom.com`，`ALLOWED_ORIGINS=https://admin.entroaxiom.com`（否则后台写请求会被 403）。
- Node 只监听 `127.0.0.1:8000`，公网入口只有 Nginx。

## 1. 目录、属主与权限（先建好，再装服务）

后端 systemd 单元用了 `ProtectSystem=strict` + `ReadWritePaths`，**下面这些路径必须提前存在**，否则服务会因为沙箱无法挂载/写入而启动失败。

| 路径 | 属主:属组 | 权限 | 用途 |
| --- | --- | --- | --- |
| `/etc/entroaxiom` | `root:root` | `750` | 存放生产 env 文件，只有 root 可进 |
| `/etc/entroaxiom/api.env` | `root:root` | `600` | **唯一**的生产配置来源（systemd `EnvironmentFile`） |
| `/srv/entroaxiom/api` | `entroaxiom:entroaxiom` | `750` | 后端源码 + `dist/` + `node_modules/` + `deploy/` |
| `/srv/entroaxiom/site` | `root:root`（Nginx 只读） | `755` | 前台静态产物 |
| `/srv/entroaxiom/admin` | `root:root`（Nginx 只读） | `755` | 后台静态产物 |
| `/srv/entroaxiom/shared/uploads` | `entroaxiom:entroaxiom` | `750` | 上传根目录，以下三个子目录放在同一文件系统，供原子改名 |
| `/srv/entroaxiom/shared/uploads/public` | `entroaxiom:entroaxiom` | `750` | 公开上传（Nginx 只读提供） |
| `/srv/entroaxiom/shared/uploads/private` | `entroaxiom:entroaxiom` | `700` | 私密上传（Nginx 永不提供，只走鉴权接口） |
| `/srv/entroaxiom/shared/uploads/.staging` | `entroaxiom:entroaxiom` | `700` | 上传暂存、写入标记、异步任务输入和导出 ZIP |
| `/srv/entroaxiom/shared/imports` | `entroaxiom:entroaxiom` | `750` | ZIP/单文件导入的临时解包目录 |
| `/srv/entroaxiom/shared/backups` | `entroaxiom:entroaxiom` | `700` | 备份快照根目录 |
| `/var/log/entroaxiom` | `entroaxiom:entroaxiom` | `750` | api.log / backup.log（logrotate 目标） |

```bash
sudo install -d -m 750 -o root -g root /etc/entroaxiom
sudo useradd --system --home /srv/entroaxiom --shell /usr/sbin/nologin entroaxiom
sudo install -d -m 750 -o entroaxiom -g entroaxiom /srv/entroaxiom/api
sudo install -d -m 755 -o root -g root /srv/entroaxiom/site /srv/entroaxiom/admin
sudo install -d -m 750 -o entroaxiom -g entroaxiom /srv/entroaxiom/shared /srv/entroaxiom/shared/uploads
sudo install -d -m 750 -o entroaxiom -g entroaxiom /srv/entroaxiom/shared/uploads/public
sudo install -d -m 700 -o entroaxiom -g entroaxiom /srv/entroaxiom/shared/uploads/{private,.staging}
sudo install -d -m 750 -o entroaxiom -g entroaxiom /srv/entroaxiom/shared/imports
sudo install -d -m 700 -o entroaxiom -g entroaxiom /srv/entroaxiom/shared/backups
sudo install -d -m 750 -o entroaxiom -g entroaxiom /var/log/entroaxiom
sudo install -m 640 -o entroaxiom -g entroaxiom /dev/null /var/log/entroaxiom/api.log
sudo install -m 640 -o entroaxiom -g entroaxiom /dev/null /var/log/entroaxiom/backup.log
```

`ReadWritePaths` 已覆盖三个数据根目录。给 Nginx 工作用户授予通往公开附件的目录穿越权限。
例如使用 `www-data` 和 `acl` 工具时，执行 `sudo setfacl -m u:www-data:--x /srv/entroaxiom/shared{,/uploads,/uploads/public}`。API 将公开文件权限设为 `644`。

## 2. 安装 PostgreSQL 16

```bash
# Debian/Ubuntu，使用 PGDG 官方源，确保拿到 16.x 而不是发行版自带的旧版本
sudo install -d /usr/share/postgresql-common/pgdg
sudo curl -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list
sudo apt update && sudo apt install -y postgresql-16 postgresql-client-16
```

2C2G 机器的建议参数（`/etc/postgresql/16/main/conf.d/entroaxiom.conf`）：

```ini
shared_buffers = 256MB
max_connections = 30
effective_cache_size = 768MB
work_mem = 8MB
maintenance_work_mem = 64MB
```

## 3. 建库与最小权限用户

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE entroaxiom LOGIN PASSWORD '换成强口令';
CREATE DATABASE entroaxiom OWNER entroaxiom ENCODING 'UTF8' TEMPLATE template0;
\c entroaxiom
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO entroaxiom;
SQL
```

> 本项目**不做** SQLite → PostgreSQL 的数据迁移。旧 SQLite 只做离线备份（`sqlite3 old.db ".backup old-$(date).db"` 并记下
> `sha256sum`），旧后端与旧上传目录保持原样，不删除、不覆盖。

## 4. 生产 env：`/etc/entroaxiom/api.env`

```bash
sudo install -m 600 -o root -g root /dev/null /etc/entroaxiom/api.env
sudoedit /etc/entroaxiom/api.env
```

以仓库 `.env.example` 为模板，生产**必须**显式设置的项：

```ini
NODE_ENV=production
PORT=8000
PUBLIC_ORIGIN=https://entroaxiom.com
ALLOWED_ORIGINS=https://admin.entroaxiom.com
DATABASE_URL=postgres://entroaxiom:强口令@127.0.0.1:5432/entroaxiom
SESSION_SECRET=<openssl rand -base64 48>
IP_HASH_SECRET=<openssl rand -base64 32>
UPLOAD_ROOT=/srv/entroaxiom/shared/uploads
IMPORT_ROOT=/srv/entroaxiom/shared/imports
BACKUP_ROOT=/srv/entroaxiom/shared/backups
LOG_LEVEL=info
# 只有 Node 只监听 127.0.0.1、前面确实是本机 Nginx 时才打开（代码默认 false）
TRUST_PROXY=true
```

- 生产缺失 `SESSION_SECRET` / `IP_HASH_SECRET` / `DATABASE_URL` 时进程直接退出（`src/config.ts` 启动即校验），不会用开发默认值顶替。
- `ADMIN_PASSWORD` **不要**常驻在这个文件里：它只用于一次性初始化，用完就删（见第 5 步）。
- `TRUST_PROXY` 代码默认 `false`：直连 Node 端口时客户端可以随便写 `X-Forwarded-For`，
  一旦被信任，留言与登录限流就会按伪造 IP 计数。生产环境因为 Node 只监听 `127.0.0.1`
  且请求一定经过本机 Nginx，才显式设成 `true`；不要在没有反代的机器上打开。
- 刷新凭证只认 HttpOnly 的 `sid`：`/api/admin/refresh-token` 读的是 Cookie，
  不接受请求体里的 `refreshToken`；`/login` 返回的 `accessToken`/`refreshToken`
  只是给前端存放的占位串，与 `sid` 无关，也不是服务端凭证。
- 文章删除是**硬删除**（直接删行），不提供回收站/恢复接口；只有 `files` 表有
  `deleted_at` 这一列。文档里不要把它描述成软删除。
- 服务和第 5 步的管理命令都由 systemd 读取 `root:root 600` 的 `/etc/entroaxiom/api.env` 并注入环境。

## 5. 构建、迁移和初始化管理员

将源码放到 `/srv/entroaxiom/api` 并交给 `entroaxiom` 用户。首次安装时在 Bash 中执行以下命令。

```bash
sudo -u entroaxiom /bin/bash -e <<'BUILD'
cd /srv/entroaxiom/api
node --version                 # >= 22.0.0
export npm_config_cache=/srv/entroaxiom/api/.npm-cache
npm ci --include=dev
npm run build
for entry in jobs/queue-worker.js jobs/archive-worker.js scripts/{migrate,maintenance,create-admin}.js db/migrations/0007_archive_jobs.sql; do
  test -s "dist/$entry"
done
npm run admin:password          # 生成一个 16 位口令，供下方交互输入
BUILD
```

构建成功后，在启动 API 前执行迁移，再创建管理员。将 `webmaster` 换成实际用户名。

```bash
run_api=(sudo systemd-run --quiet --wait --collect --pty --uid=entroaxiom --gid=entroaxiom
  -p WorkingDirectory=/srv/entroaxiom/api -p EnvironmentFile=/etc/entroaxiom/api.env /usr/bin/node)
"${run_api[@]}" dist/scripts/migrate.js && \
  "${run_api[@]}" dist/scripts/create-admin.js --username webmaster
```

- 构建会逐一核对并打包 `0001_init` 至 `0007_archive_jobs` 共 7 个迁移。增量发布时同步运行时依赖和整个 `dist/`，先停写、备份，再用新产物迁移。
- 迁移按文件分事务执行。`schema_migrations` 中已有的版本会跳过，校验和变化会告警。变更结构时新增迁移文件。
- 交互输入并确认 8–18 位、至少两类字符的口令。重置已有账号口令使用 `--force`。源码入口 `npm run migrate` 和 `npm run admin:init` 依赖 `tsx`，使用时保留开发依赖。

## 6. systemd 服务与备份、维护定时器

以下命令适用于新环境。旧环境首次[增量发布](#增量发布)时先更新 `deploy/backup.sh` 和下列单元，待新 API 通过自检后再启用维护定时器。

```bash
sudo cp /srv/entroaxiom/api/deploy/entroaxiom-api.service /etc/systemd/system/
sudo cp /srv/entroaxiom/api/deploy/entroaxiom-{backup,maintenance}.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now entroaxiom-api
sudo systemctl status entroaxiom-api --no-pager
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:8000/readyz && \
  sudo systemctl enable --now entroaxiom-{backup,maintenance}.timer
systemctl list-timers entroaxiom-{backup,maintenance}.timer
```

- 服务以非 root 的 `entroaxiom` 用户运行、`Restart=on-failure`、`UMask=0027`、`--max-old-space-size=384`（2C2G）。
- 单元里的 `ExecStart=/usr/bin/node` 是 Debian/Ubuntu 上 `apt` 安装的路径；换机器前先 `command -v node` 确认，
  用 nvm/asdf 安装的 Node 路径不同，需要同步修改单元。
- 日志写 `/var/log/entroaxiom/api.log`、`/var/log/entroaxiom/backup.log`；`deploy/logrotate.conf` 按日轮转保留 14 天：
  `sudo cp /srv/entroaxiom/api/deploy/logrotate.conf /etc/logrotate.d/entroaxiom`
- `entroaxiom-backup.timer` 每天 03:30（`RandomizedDelaySec=600`）触发 `entroaxiom-backup.service`，
  后者用 `flock` 防重入。排查备份失败：`journalctl -u entroaxiom-backup -n 100` + `tail /var/log/entroaxiom/backup.log`。
- API 从 `archive_jobs` 调度异步预览、导入提交和 ZIP 导出。每个实例同时派发 1 个作业，与同步传输共用 `MAX_CONCURRENT_UPLOADS`（默认 3）。服务中断后，未过期作业可在租约到期后重新认领。
  排队、运行中和导出成功且仍有效的任务合计达到并发上限的 4 倍（默认 12）时，新任务返回 429。
- `entroaxiom-maintenance.timer` 每 15 分钟执行 `dist/scripts/maintenance.js`，清理过期任务、无任务引用的 `.archive-*` 文件、过期预览、发布预检、会话和超额文章版本。任务及预览的有效期由 `IMPORT_TTL_MINUTES` 控制（默认 30 分钟）。
- API 启动和定时维护都会恢复文件写入标记、重试 `storage_cleanup`。单机部署时二者共享 PID 命名空间，确认创建进程退出后才回收已搁置至少 15 分钟的 `UPLOAD_ROOT/.staging/.upload-*` 和未登记的 `IMPORT_ROOT/.preview-*`。
  通过 `journalctl -u entroaxiom-maintenance.service -n 100` 查看 `expiredArchiveJobs`、`removedStagingEntries` 等计数。

## 7. 前端产物与 Nginx

```bash
# 前台（在 site 仓库里）
npm ci && npm run build          # 产物 dist/ → /srv/entroaxiom/site
sudo rsync -a --delete dist/ /srv/entroaxiom/site/

# 后台（在 admin 仓库里）
pnpm install --frozen-lockfile
pnpm build:admin:subdomain       # 独立子域名：VITE_PUBLIC_PATH=/、hash 路由，产物 dist/ → /srv/entroaxiom/admin
sudo rsync -a --delete dist/ /srv/entroaxiom/admin/
# 若改为 https://entroaxiom.com/admin/ 子路径：改用 pnpm build:admin（VITE_PUBLIC_PATH=/admin/）
```

> `rsync --delete` **只对各自的静态目录**使用，绝对不要对 `/srv/entroaxiom/shared` 使用 `--delete`——那里是上传与备份。

```bash
sudo cp /srv/entroaxiom/api/deploy/nginx.conf /etc/nginx/conf.d/entroaxiom.conf
sudo nginx -t && sudo systemctl reload nginx
```

- 两个域名都设 `client_max_body_size 51m`，为 multipart 边界和字段留出空间。API 默认限制普通上传 50 MiB、导入文件 40 MiB。调整上限时同步核对反代和 CDN 的请求体限制。
- `/api/` 转发 Host、客户端地址、协议和 Cookie，读写超时均为 180 秒，`proxy_request_buffering` 和 `proxy_buffering` 均为 `off`。API 返回 `Cache-Control: no-store`。使用 CDN 时，将整个 `/api/` 设为绕过缓存，包括 `/api/public/content-version` 和任务下载。
- `index.html` 使用 `no-cache`，带哈希的 `/assets/` 和 `/static/` 资源使用一年 `immutable` 缓存。
- `/uploads/public/` 在 Nginx 与 Node 均使用 `public, max-age=300`。CDN 应遵循源站缓存头。转私密后，已有的浏览器或 CDN 副本可能继续命中至过期，清除 CDN 缓存只能影响边缘节点。
- `/uploads/public/` 只读静态、`autoindex off`；`/uploads/private/` 与 `/uploads/` 显式 `return 404`。
- `/uploads/{public,private}/**.svg|svgz` 用正则 location 直接 `return 404`（正则优先于前缀 location），
  所以历史遗留 SVG 即使还在磁盘上也拿不到；站点根自己的 `favicon.svg` 不受影响。
- 任何 location 里只要写了 `add_header`，就不会再继承上层的头，所以 `X-Content-Type-Options: nosniff` 在每个 location 里重复声明。
- 不给 `/api/` 配 `Access-Control-Allow-Origin: *`。

### 证书（Cloudflare 代理场景）

源站前面挂了 Cloudflare 代理（橙云）时，HTTP-01 照样能用：Cloudflare 会把
`/.well-known/acme-challenge/` 透传到源站。所以用 webroot 签发与续期最省事，
不需要 DNS 插件，也不要去动 Cloudflare 的 API Token。

```bash
sudo mkdir -p /var/www/html/.well-known/acme-challenge
sudo certbot certonly --webroot -w /var/www/html \
  -d entroaxiom.com -d www.entroaxiom.com -d admin.entroaxiom.com \
  --cert-name entroaxiom.com --non-interactive --agree-tos
# 演练续期（真正验证 .well-known 能被公网拿到）
sudo certbot renew --cert-name entroaxiom.com --webroot -w /var/www/html --dry-run
```

一张多 SAN 证书即可覆盖三个域名，`deploy/nginx.conf` 里三个 `server` 块共用
`/etc/letsencrypt/live/entroaxiom.com/`。续期由 certbot 自带的 snap timer 完成，
签发命令会被记进 `/etc/letsencrypt/renewal/entroaxiom.com.conf`。

### 增量发布

使用后端仓库 [deploy](../deploy/) 中同一版本的 `backup-before-deploy.sh`、`deploy-api-only.sh`、`deploy-logs.sh` 和 `verify-deploy.sh`。将四个文件放在服务器同一目录，在该目录以 root 身份执行发布命令。

1. 将后端 `dist/` 的内容上传至 `/tmp/stage/api-dist/`。发布脚本复用 `/srv/entroaxiom/api/node_modules/`，依赖有变动时先同步安装。
2. 单独升级 API 时执行 `bash deploy-api-only.sh`。同步升级后台时，将后台 `dist/` 的内容上传至 `/tmp/stage/admin-dist/`，执行 `bash deploy-logs.sh`。
3. 发布脚本检查产物、停写、备份、迁移并切换 API。自检失败时回退已切换的产物，已提交的数据库迁移继续生效。恢复数据库和附件见[恢复手册](../deploy/RESTORE.md)。
4. 新 API 通过自检后发布前台静态文件，执行 `bash verify-deploy.sh` 核对域名、静态资源和公开接口。

## 8. 验证

`/readyz` 检查 `schema_migrations` 中的 7 个迁移版本和 23 张必需业务表（含 `archive_jobs`）。数据库异常或任一项缺失时返回 503。

```bash
curl -fsS http://127.0.0.1:8000/healthz   # {"status":"ok",...}
curl -fsS http://127.0.0.1:8000/readyz    # {"status":"ready"}

curl -fsSI https://entroaxiom.com/api/public/content-version       # Cache-Control: no-store
curl -fsS https://entroaxiom.com/api/public/notes | head -c 200
curl -sSI https://entroaxiom.com/uploads/private/anything.png      # 期望 404
curl -sSI https://admin.entroaxiom.com/uploads/private/anything.png  # 期望 404
curl -sSI https://entroaxiom.com/uploads/public/legacy.svg         # 期望 404（历史 SVG 被阻断）
curl -fsS https://admin.entroaxiom.com/ | head -c 200              # 后台 HTML，资源引用 /static/...
```

增量发布在切换后先检查两个健康端点，再从运维脚本目录执行 `bash verify-deploy.sh --public-api-only`。
它直连本机 API 验证内容版本、首页、索引、收藏计数、留言和随笔。即使 HTTP 返回 200，首页或索引出现失败栏目也会触发回退。
回退旧版时只检查两个健康端点。完整域名和静态资源检查使用 `bash verify-deploy.sh`。

浏览器验收：前台能读文章/书架/留言；后台登录后 cookie `sid` 为 `HttpOnly; Secure; SameSite=Strict`；
上传 >64KB 的图片时 `visibility` 与请求一致（这是 2026-11-01 修复的 P0 回归点）。

## 9. 备份与恢复

备份由 `entroaxiom-backup.timer` 驱动，**每次生成一个独立时间戳快照**：

```text
/srv/entroaxiom/shared/backups/daily/20261101-033000/
├── database.dump        # pg_dump --format=custom，含表结构、索引及业务数据
├── uploads.tsv          # 与数据库备份共用同一快照的附件路径、字节数
├── uploads.sha256       # 源附件的 SHA-256，路径相对于快照根目录
├── uploads/public/      # 与该时间点一致的公开上传
├── uploads/private/     # 与该时间点一致的私密上传
└── manifest.txt         # 时间戳 / 库名 / PG 版本 / 上传源路径 / 文件数 / sha256 / result=ok
```

- `pg_dump --exclude-table-data=public.archive_jobs` 排除异步任务行，保留 `0007` 的表结构和索引。附件仅复制 `files.deleted_at IS NULL` 对应实体。`UPLOAD_ROOT/.staging` 和 `IMPORT_ROOT` 均在快照范围外。
- 脚本用 `pg_restore --list` 检查归档目录，记录数据库备份的 SHA-256，并逐个核对附件路径、大小和内容校验和。
  完成校验、写好 `manifest.txt` 后，日备和周备各自由临时目录原子改名为正式快照。
- 保留 `KEEP_DAILY=7` 个日备 + `KEEP_WEEKLY=4` 个周备（周日用 `rsync --link-dest` 生成硬链接快照省空间），按快照目录整体清理。
- 备份目录设为 `700`，环境文件、Cookie 和私钥单独存放。脚本会检查 `.env*` 与 `*.cookie` 文件。
- 手动验证备份服务，将示例时间戳替换为刚生成的目录名。

  ```bash
  sudo systemctl start entroaxiom-backup.service
  sudo systemctl status entroaxiom-backup.service --no-pager
  sudo ls -l /srv/entroaxiom/shared/backups/daily/
  sudo cat /srv/entroaxiom/shared/backups/daily/20261101-033000/manifest.txt
  ```

- 取同一时间戳的库和文件，先恢复到隔离环境验证。目标为 RTO 4h / RPO 24h。详见[恢复演练](../deploy/RESTORE.md)。
- 也可改由 root 的 crontab 调度同一个备份服务，沿用其环境文件和 `flock` 锁，示例为 `30 3 * * * /usr/bin/systemctl start entroaxiom-backup.service`。

`backup.sh` 使用 PostgreSQL 16 的 `psql`、`pg_dump` 和 `pg_restore`。备份连接先获取排他咨询锁
`(42797, 2)`，再开启只读事务，导出 `files` 清单和 `pg_dump` 共用的快照。文件清理使用同一编号的共享锁，
确保从取得快照到复制结束期间，清理任务保留备份需要的实体。
旧版本 API 首次升级时须先停写，等待已有维护任务结束后再备份。手工直接改动上传目录的操作也应避开备份窗口。

## 10. 历史 SVG 的处理

上传接口已经拒收 SVG（`UNSUPPORTED_TYPE`），旧上传目录里可能还留着 2026-11-01 之前的 `.svg` / `.svgz`。

```bash
# 只读盘点（不会删改任何文件）
sudo UPLOAD_ROOT=/srv/entroaxiom/shared/uploads /usr/bin/bash /srv/entroaxiom/api/deploy/find-legacy-svg.sh
```

处置顺序：

1. **先备份**：`sudo rsync -a /srv/entroaxiom/shared/uploads/ /path/to/offline-backup/uploads/`
2. Nginx 已经在两个域名上把所有 `/uploads/**/**.svg|svgz` 返回 404，所以这些文件无法被当作同源文档执行——这一步不需要额外操作。
3. 有业务引用的（正文/封面里还能点开的）：转成 PNG/WebP 后重新上传，并把引用改成新的 `asset:<fileId>`。
4. 无法安全转换的（含脚本、外部引用、字体等）：保持隔离（继续 404），把文件清单登记进工单人工处理。
5. **不要**批量删除：这些是用户的历史内容，删除应由内容所有者决定。

## 11. 正式上线前必须在真 PG16 上重跑

集成测试默认使用 PGlite。`concurrency.test.ts` 默认执行发布凭据顺序重放和异步队列测试，跳过 5 条多连接用例。
完整验收需要单独的 PostgreSQL 16 空测试库。该套件会执行迁移并写入测试账号、文章和附件，每轮重跑使用新建的测试库。
设置 `PG_REAL_INTEGRATION=1` 后，并发套件使用上限为 5 的连接池，其余集成套件使用各自的 PGlite。

```bash
cd /srv/entroaxiom/api
# TEST_DATABASE_URL 指向本轮新建的 PostgreSQL 16 测试库
DATABASE_URL="${TEST_DATABASE_URL:?请先设置独立测试库连接串}" PG_REAL_INTEGRATION=1 npm run test:all
```

完整验收要求全部测试通过，跳过 0 条。测试数量和演练结果见[验收记录](ACCEPTANCE.md)。多连接用例覆盖并发刷新、
同版本保存、同一预检凭据发布、并发创建公开副本、文件恢复与备份锁协调。
若要在 CI 里加真实 PG16，可用 `services: postgres:16` 的 GitHub Actions job，命令同上（另需 `npm ci`）。
