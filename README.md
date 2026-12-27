# EntroAxiom 后端

站点 <https://entroaxiom.com> 与后台 <https://admin.entroaxiom.com> 共用的 API 服务：TypeScript + Fastify 5 + PostgreSQL 16 + 本地磁盘，一套进程同时提供公开接口 `/api/public/*` 与后台接口 `/api/admin/*`。

![Node](https://img.shields.io/badge/node-%E2%89%A522-3c873a)
![TypeScript](https://img.shields.io/badge/typescript-5.9-3178c6)
![Fastify](https://img.shields.io/badge/fastify-5-000000)
![PostgreSQL](https://img.shields.io/badge/postgresql-16-336791)
![Tests](https://img.shields.io/badge/tests-43%20unit%20%2B%20109%20integration-brightgreen)

## 三个仓库

| 仓库 | 作用 | 技术栈 |
| --- | --- | --- |
| **entroaxiom-backend**（本仓库） | 公开 API + 后台 API、业务规则、存储、备份 | TypeScript · Fastify 5 · PostgreSQL 16 |
| [entroaxiom-site](https://github.com/xingguangchenyuan/entroaxiom-site) | 前台站点（星仪主题） | React 18 · Vite · TypeScript |
| [entroaxiom-admin](https://github.com/xingguangchenyuan/entroaxiom-admin) | 内容管理后台 | Vue 3 · Vite · Element Plus |

前台和后台通过 HTTP 访问服务。后端统一定义响应信封、公开内容与收藏类型以及常用接口路径，见[共享契约](src/contracts/public.generated.ts)。
后端从 Fastify 注册的路由、输入校验和 TypeScript 返回类型生成 [OpenAPI 3.1](docs/openapi.json)，覆盖 63 条业务路径上的 82 个操作。
跨仓库同步时，将前台和后台分别克隆到后端的同级目录 `entroaxiom-site-20261101` 和 `entroaxiom-admin-20261101`。
在后端仓库执行 `npm run contracts:sync`，会把共享类型同步到前台 `src/content/contract.generated.ts` 和后台 `src/api/types/public.generated.ts`。
`npm run contracts:check` 核对路由清单、公开读取类型、规范及引用，并比对三份产物。

## 能做什么

- **随笔、笔记和书影音**各自保存工作稿与发布快照。修改标题、正文、评分或封面后，前台在下次发布时读取新内容。撤回会保留工作稿。
- **文章版本**在手动保存和发布时记录，导入覆盖和历史恢复前留存当前稿。可恢复到保留的任一版本。
- **文件**：公开/私密两种可见性，引用追踪；发布时逐个决定私密资源 `keep-private` / `copy-public` / `make-public`。
- **留言**：IP 只存 HMAC 哈希，滑动窗口限流 + 规则命中审核，站长回复。
- **前台会员**：邮箱注册 / 登录 / 登出 / 改资料，独立于后台会话的 30 天 HttpOnly cookie；收藏文章、笔记、书影音与公开文件，并提供批量收藏计数。
- **导入导出**支持 ZIP 和 Markdown。管理后台将预检、导入提交和 ZIP 导出交给 PostgreSQL 持久队列，下载前可按任务号查询结果。
- **运维**提供健康与就绪检查、每日数据库和附件快照、每 15 分钟一次的存储及过期数据维护，以及 systemd 单元和 Nginx 配置。

## 技术栈

TypeScript 5 · Fastify 5 · Kysely（类型安全 SQL，无 ORM）· PostgreSQL 16 · Argon2id（`@node-rs/argon2`）· pino 日志 · `node:test` 测试 · PGlite 做无服务端集成测试。

路由层负责参数解析与身份映射。服务层管理事务与乐观锁，内容和发布模块复用工作稿写入、预检与附件处理逻辑。
每个 Fastify 实例持有各自的配置、数据库连接池、限流器和文件并发计数。异步请求与维护任务通过 `AsyncLocalStorage` 绑定对应的应用上下文。

## 目录

```
src/
  app.ts              组装（配置 → 日志 → 数据库 → 插件 → 路由）
  server.ts           进程入口（校验配置、监听 127.0.0.1:8000、优雅关闭）
  config.ts           环境变量校验，生产缺失即退出
  context.ts          实例上下文、请求绑定和限流器
  contracts/          共享 HTTP 类型和接口路径
  http/               信封、错误码、字段校验、二进制响应、multipart 读取
  plugins/            errors / auth / multipart / security / static
  routes/public/      公开路由（内容只读、留言、会员注册登录与收藏）
  routes/admin/       后台路由（除 login / refresh-token / logout 外都要会话）
  modules/assets/     文件、引用、暂存、存储事务与中断恢复
  modules/content/    文章、历史版本和共用的工作稿写入
  modules/shelf/      书影音工作稿与列表
  modules/publication/ 文章和书影音的快照、发布预检、凭据消费和附件决策
  modules/imports/    Markdown 及 ZIP 预检、资源匹配、提交、导出和任务状态
  modules/public/     公开内容、首页、索引和版本查询
  modules/admin/      后台用户、会话与工作台
  modules/{members,favorites,guestbook,moderation,audit,logs}/ 会员、收藏、留言、审核、审计和日志
  jobs/               队列调度、独立任务进程和 ZIP 解压打包子进程
  lib/                crypto / ids / markdown / frontmatter / mime / zip / time / password-policy / member-policy / rate-limit
  db/                 Kysely 表类型、连接、迁移器、SQL 迁移
  scripts/            迁移、管理员初始化、口令生成、本地联调和维护任务
scripts/              契约同步、迁移打包和预览启动脚本
tests/unit/           单元测试（43 条）
tests/integration/    集成测试（109 条，其中 5 条多连接用例需独立 PostgreSQL）
deploy/               nginx / systemd / logrotate / 备份与恢复演练
docs/                 部署手册、验收清单、上线记录
```

## 快速开始

```bash
npm ci
cp .env.example .env                       # 至少改 DATABASE_URL / SESSION_SECRET / IP_HASH_SECRET
set -a; . ./.env; set +a                   # 在当前 Bash 会话加载编辑后的本地配置
npm run migrate                            # 建表（只前进，不 drop）
npm run admin:password                     # 打印一个 16 位口令（后台登录表单只收 8–18 位）
npm run admin:init -- --username admin --nickname 站长   # 交互式隐藏输入上面那个口令
npm run dev                                # 开发：tsx watch
npm run build && npm start                 # 生产：node dist/server.js
```

- 每个 SQL 迁移文件单独提交。失败时回滚当前文件并退出，已提交的迁移继续生效。已应用迁移的校验和发生变化时会告警并跳过该文件。
- `admin:init` 遇到同名用户默认拒绝，确需重置口令加 `--force`。
- 口令必须 **8–18 位、至少两类字符**——后台登录页有前端校验，超长口令接口能登但网页提交不上去，所以用 `admin:password` 生成。
- 2C2G 机器上用 `node --max-old-space-size=384 dist/server.js`。

只想先联调前端、不想装 PostgreSQL：

```bash
npm run dev:local     # PGlite 在 5433 起 Postgres 兼容端口，跑迁移，Fastify 起在 8000
```

脚本自动配好 `PUBLIC_ORIGIN=http://127.0.0.1:5199`（前端站点 dev server）并把 `http://127.0.0.1:8000` 加进 `ALLOWED_ORIGINS`，seed 了管理员与 2 随笔 + 1 笔记 + 1 书影音 + 1 个演示会员；最后打印一行 `dev:local ready http://127.0.0.1:8000`。数据在内存里，`Ctrl+C` 干净退出、下次启动重新 seed。

常用脚本：

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | `tsx watch src/server.ts`（需要真实 PostgreSQL） |
| `npm run dev:local` | PGlite 本地联调环境（无需 PostgreSQL，端口 5433 / 8000） |
| `npm run build` / `npm start` | 编译到 `dist/`，核对并复制迁移 SQL / 从编译产物启动服务 |
| `npm run migrate` | 应用待执行的 SQL 并检查必要的迁移和业务表，`MIGRATIONS_DIR` 可指定迁移目录 |
| `npm run maintenance` | 从编译产物执行一次存储恢复、清理重试及过期数据维护 |
| `npm run contracts:openapi` | 在后端仓库单独生成并校验 `docs/openapi.json` |
| `npm run contracts:sync` / `npm run contracts:check` | 生成或核对 OpenAPI 及前后台共享类型 |
| `npm run admin:init` / `npm run admin:password` | 建管理员 / 生成合规口令 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` / `npm run test:integration` / `npm run test:all` | 单元 / 集成 / 全部 |

## 配置

生产只有一个来源：`/etc/entroaxiom/api.env`（`600 root:root`，由 systemd `EnvironmentFile` 载入）。Node 不读 `.env`，手工跑迁移时用 `set -a; . /etc/entroaxiom/api.env; set +a`。

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `NODE_ENV` | `development` / `production` / `test` | `development` |
| `PORT` | 监听端口，只绑 `127.0.0.1` | `8000` |
| `PUBLIC_ORIGIN` | 前台地址，决定 cookie `Secure` 与 Origin 校验 | 必填 |
| `ALLOWED_ORIGINS` | 额外允许来源（逗号分隔），后台独立子域时**必须**写 | 空 |
| `DATABASE_URL` | PostgreSQL 连接串 | 必填 |
| `PG_POOL_MAX` | 连接池上限（2C2G 建议 10） | `10` |
| `SESSION_SECRET` | 会话密钥，≥32 字节 | 必填 |
| `SESSION_TTL_HOURS` / `SESSION_IDLE_HOURS` | 后台会话总时长 / 空闲失效 | `168` / `24` |
| `MEMBER_SESSION_COOKIE_NAME` | 前台会员会话 cookie 名（与后台 `sid` 分开） | `mid` |
| `MEMBER_SESSION_TTL_HOURS` | 前台会员会话时长（小时） | `720`（30 天） |
| `PASSWORD_HASH_MEMORY_KIB` | Argon2id 内存 | `65536` |
| `UPLOAD_ROOT` / `IMPORT_ROOT` / `BACKUP_ROOT` | 存储根目录 | `./var/*` |
| `MAX_BODY_BYTES` / `MAX_FILE_BYTES` | JSON 体积 / 单文件上限 | 2 MiB / 50 MiB |
| `MAX_ARCHIVE_BYTES` / `MAX_EXPANDED_BYTES` / `MAX_ARCHIVE_ENTRIES` | 导入归档 / 展开 / 条目上限 | 40 MiB / 200 MiB / 2000 |
| `MAX_CONCURRENT_UPLOADS` | 每个 API 实例的上传、导入预览、导入提交和 ZIP 导出共享并发上限（1–32） | `3` |
| `IMPORT_TIMEOUT_MS` / `IMPORT_TTL_MINUTES` | 解压超时（毫秒） / 导入预览及异步任务有效期（分钟） | `60000` / `30` |
| `VERSION_RETENTION` | 每篇文章保留的历史版本数 | `20` |
| `IP_HASH_SECRET` | 留言 IP 的 HMAC 密钥（换掉即失去历史可比性） | 必填 |
| `TRUST_PROXY` | 是否信任反代传来的 `X-Forwarded-For` | `false` |
| `LOG_LEVEL` | pino 级别 | `info` |

## API 约定

- 基址：生产 `https://<域名>/api`；开发 `http://127.0.0.1:8000/api`。
- 信封：`{"success":true,"data":…,"error":null}` 或 `{"success":false,"data":null,"error":{"code","message","details"}}`，业务失败一律 4xx/5xx，绝不包成 200。
- 字段使用 camelCase，日期为 `YYYY-MM-DD`，时间为带时区的 ISO 8601。后台列表使用 `page` 和 `page_size` 分页，公开列表见下节。
- 乐观锁：写 JSON 带 `baseRevision`，`DELETE` 带 `If-Match: <revision>`；冲突返回 409 `REVISION_CONFLICT` 且 `data.currentRevision` 给出当前版本，绝不静默覆盖。
- 删除语义：文章/书架/留言是**硬删除**（不留回收站）；只有 `files` 表有 `deleted_at`。
- 错误码：`VALIDATION_ERROR`、`INVALID_CREDENTIALS`、`INVALID_REFRESH_TOKEN`、`UNAUTHORIZED`、`SESSION_EXPIRED`、`FORBIDDEN`、`NOT_FOUND`、`REVISION_CONFLICT`、`FILE_IN_USE`、`CONTENT_REJECTED`、`CHECK_EXPIRED`、`CHECK_MISMATCH`、`CONFIRM_REQUIRED`、`DUPLICATE_ID`、`DUPLICATE_RULE`、`EMAIL_TAKEN`、`NOT_PUBLISHED`、`IMPORT_EXPIRED`、`ARCHIVE_TOO_LARGE`、`ENTRY_UNREADABLE`、`UNSUPPORTED_TYPE`、`FILE_TOO_LARGE`、`RATE_LIMITED`、`INTERNAL_ERROR`。

## 公开内容与分页

| GET 路径 | `data` 内容 |
| --- | --- |
| `/api/public/home` | `stats` 提供四个栏目的统计，`latest` 提供最近的随笔、笔记和书影音，另含 `tagCount`、`totalBytes` 和 `failed` |
| `/api/public/content-index` | `entries` 包含搜索、星图与随机浏览使用的轻量索引，`failed` 列出查询失败的栏目 |
| `/api/public/content-version` | `{version: string}` 标识公开内容版本，响应带 `Cache-Control: no-store`，供前台判断何时刷新缓存 |

首页和索引按栏目独立查询。部分栏目异常时仍返回 HTTP 200 和可用结果，客户端按 `failed` 标记异常栏目。
数据库触发器在公开内容变更的事务中更新版本，单独保存文章或书影音工作稿时保留原公开版本。

`/api/public/` 下的 `essays`、`notes`、`files` 和 `shelf` 四个列表默认返回完整数组。传入 `page`、`offset` 或 `limit` 后仍返回数组，响应头 `X-Total-Count` 给出同一快照内的总数。
页码从 1 开始，`offset` 优先于页码，`limit` 默认 24、最大 100。文章公开列表按发布时间排序，正文由详情接口提供。

## 鉴权与安全

- 唯一凭证是 HttpOnly cookie `sid`（`Secure`、`SameSite=Strict`、`Path=/`），服务端只存 `sha256(sid)`；7 天有效、24 小时空闲失效；刷新即轮换旧会话。
- 服务端**不接受** `Authorization: Bearer`：`/login` 与 `/refresh-token` 返回的 `accessToken` / `refreshToken` 只是给前端存放的占位串，与 `sid` 无关。
- `/api/admin/refresh-token` 只读 Cookie 里的 `sid`，请求体里的 `refreshToken` 不是凭证。
- 后台非 GET 请求校验 `Origin`（缺失退回 `Referer`）必须命中 `PUBLIC_ORIGIN` / `ALLOWED_ORIGINS`；`/api/admin/*` 永不返回 `Access-Control-Allow-Origin: *`。
- `TRUST_PROXY` 默认 `false`：不在反代后面时打开它，客户端就能伪造 `X-Forwarded-For` 绕过留言/登录限流。
- 口令 Argon2id；用户不存在时也跑一次假校验，避免用时间差枚举账号。
- 登录失败限流 10 次/IP/5 分钟；留言 5 次/10 分钟、30 次/天，10 分钟内重复内容直接拒绝。
- 会员注册限流 5 次/IP/小时（含失败尝试）；会员登录 20 次/IP/10 分钟 + 单邮箱 10 次失败/15 分钟，超限 429 `RATE_LIMITED` 且 `error.details.retryAfter` 给出秒数。
- 留言 IP 只存 `HMAC-SHA256(IP_HASH_SECRET, ip)`；公开接口不返回邮箱、IP、审核证据。

## 前台会员与收藏

会员与后台管理员是两套完全独立的身份：cookie 默认 `mid`（后台是 `sid`），互不覆盖；会员接口全部在 `/api/public` 下，响应信封与其它接口一致。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/public/auth/register` | `{email, password, nickname?, avatar?}` → 201 `{member}` + Set-Cookie；`avatar` 为七个印记 key 之一，不传则 `null`；重复邮箱 409 `EMAIL_TAKEN` |
| `POST` | `/api/public/auth/login` | `{email, password}` → 200 `{member}` + Set-Cookie；失败统一 401 `INVALID_CREDENTIALS`（不区分邮箱不存在/口令错误） |
| `POST` | `/api/public/auth/logout` | 200 `{ok:true}`，清 cookie；未登录、重复登出也是 200 |
| `GET` | `/api/public/auth/me` | 200 `{member}`；无有效会话 401 `UNAUTHORIZED` |
| `PATCH` | `/api/public/auth/me` | `{nickname?, avatar?}` → 200 `{member}`；`avatar` 显式传 `null` 清空 |
| `GET` | `/api/public/favorites` | 200 `{items:[{type,id,createdAt,summary}]}`，按收藏时间倒序。`summary` 为公开内容的 `{title,date}`，撤回或转私密后为 `null` |
| `PUT` / `DELETE` | `/api/public/favorites/:type/:id` | 200 `{active:true/false}`，收藏与取消都幂等 |
| `GET` | `/api/public/favorites/counts?type=essay&ids=a,b,c` | **无需登录**：200 `{counts:{<id>:<n>}}`；`type` 必填、`ids` 最多 60 个，未收藏记 0（纯聚合数字，不含任何会员身份） |

- `member` 形状固定为 `{id, email, nickname, avatar, createdAt}`，`avatar` 是七个印记 key（`sun/moon/mercury/venus/mars/jupiter/saturn`）或 `null`；任何接口都不返回 `password_hash`、会话 token 或 IP。
- 邮箱 trim + 小写后校验（≤254），唯一性由 `lower(email)` 唯一索引保证；昵称 trim 后 2–24 字符并剥掉控制字符，不传则取邮箱 `@` 前缀前 16 个字符；口令 10–72 位且至少含一个字母与一个数字，Argon2id 存储。
- 新增收藏时在事务中锁定并检查目标。文章和书影音须已发布且公开，文件须公开、处于 `ready` 状态且 `deleted_at` 为空。目标不可用时返回 404 `NOT_FOUND`。
- `member_favorites` 通过外键关联文章、书影音和文件。硬删除会级联清除对应收藏，同一 ID 重建后从零开始计数。迁移 `0004_publication` 将旧库中目标缺失或类型不匹配的收藏转存至 `member_favorites_legacy`。
- 所有写接口（POST/PUT/PATCH/DELETE）都必须带同源 `Origin`（或 `Referer`）**且** `X-Requested-With: entroaxiom`，否则 403 `FORBIDDEN`；会员 cookie 是 `HttpOnly` + `SameSite=Lax` + `Path=/`，`PUBLIC_ORIGIN` 为 https 时自动加 `Secure`。
- 本地联调演示账号：管理员 `admin / Admin-Pass-2026`，会员 `demo@entroaxiom.test / Demo-Pass-2026`。

## 文件

- 公开文件地址固定为 `/uploads/public/<fileId>.<ext>`；物理文件名是服务端生成的 `storage_key`，从不采用客户端文件名。
- 私密文件放在 `UPLOAD_ROOT/private/`，Nginx 不为该路径建 location（`deploy/nginx.conf` 里显式 `return 404`）。
- 删除工作稿、封面或发布快照仍在引用的文件时返回 409 `FILE_IN_USE`。发布快照仍在使用的公开附件转私密时也会返回 409。仅有历史版本引用时允许删除。
- 公开文件缓存 `public, max-age=300`（Nginx 与 Node 一致）：URL 不随可见性变化，撤回后浏览器/CDN 可能保留到 TTL 结束。
- 上传流先写入 `UPLOAD_ROOT/.staging/`。事务持有目标路径锁时创建写入标记，再原子移动到公开或私密目录。文件记录、相关引用、审计和旧文件清理任务一起提交。私密下载通过鉴权后从已打开的文件描述符流式读取。
- 提交后优先清理本次变更的旧路径。回滚或提交结果不确定时，将新增路径交给 `storage_cleanup` 复核。删除前按可见性与 `storage_key` 核对当前归属，保留仍有记录的文件。删除失败会记录尝试次数并稍后重试。
- 应用启动时，若数据库结构已就绪，先把宕机遗留的写入标记转换为持久化清理任务，再处理至多 256 条队列记录。恢复会跳过仍持有路径锁的写入。启动阶段未完成的工作由定时维护任务继续处理。
- 对于写入标记创建前中断的上传和入库前中断的导入预览，启动与定时维护会检查专用暂存名称、修改时间及创建进程。满 15 分钟并确认原进程已退出后才回收。导入目录还会核对登记事务和数据库记录，已登记的预览按原有到期时间处理。
- 文件上传、同步导入、ZIP 打包、成品下载与后台任务共用 `MAX_CONCURRENT_UPLOADS`。占满时直接传输返回 429 和 `error.details.retryAfter=2`，已排队任务会等空位。
- 上传超限 413 `FILE_TOO_LARGE`；扩展名/MIME 不在白名单 422 `UNSUPPORTED_TYPE`；SVG 与伪装成图片的 SVG/HTML 一律拒绝。

## 发布流程

1. `POST /api/admin/articles/{res}/{id}/publication-check`（书架同名接口）→ 返回 `checkId`、`checks`、`assetDecisions`、`canProceed`。
2. `checkId` 绑定：用户 + 对象 + 动作 + 目标可见性 + `baseRevision` + 排序后的私密资源集合，5 分钟过期，校验与消费在同一事务内完成。
3. `POST …/publish` 必须带 `confirmed:true`，否则 409 `CONFIRM_REQUIRED`；`checkId` 过期 409 `CHECK_EXPIRED`、不匹配 409 `CHECK_MISMATCH`。
4. 资源三选一：`keep-private`（正文图片变 `*[图片未公开：alt]*`、链接降级为文字）、`copy-public`（生成公开副本，原文件不动）、`make-public`（原文件转公开）。不传决策一律按 `keep-private`。
5. 发布事务写入快照、发布版本、附件引用和审计。文章快照保存解析过 `asset:` 的正文，书影音快照保存发布时的评分、评论和最终封面地址。文章还会记录 `source=publish` 的历史版本，连续发布相同内容时复用上一份发布版本。

省略 `targetVisibility` 时沿用当前可见性。单独切换可见性需要以 `action:"visibility"` 做预检，随后更新可见性和乐观锁 `revision`。
工作稿有失效引用时仍可将已发布快照设为私密，再次发布前须补齐或移除失效引用。删除内容会一并清除其预检凭据。
后台对已发布内容比较 `content_revision` 和 `published_content_revision` 来计算 `hasUnpublishedChanges`，只有内容字段变化才会产生新的内容版本。

## 导入与导出

后台接口以 `/api/admin` 为前缀。预检和提交在请求头带 `Prefer: respond-async` 时，服务返回 202、`Preference-Applied: respond-async` 和任务状态。省略该请求头时，预检同步返回 201，提交同步返回 200。

| 方法与路径 | 用途 |
| --- | --- |
| `POST /imports/preview` | 上传 Markdown 或 ZIP。默认归档上限 40 MiB、展开上限 200 MiB、最多 2000 条目。普通 Markdown 可直接填写标题和正文 |
| `POST /imports/:importId/select` | 为多篇 Markdown 选择文件，获取该篇的草稿、附件匹配结果和冲突列表 |
| `POST /imports/:importId/commit` | 新建或更新工作稿。更新时检查目标的版本，异步任务另校验入队时的选稿路径和文章创建时间 |
| `DELETE /imports/:importId` | 放弃导入，释放预览临时目录 |
| `POST /articles/:res/:id/export` | 按 `source` 选择 `working` 或 `published`，返回 202 和 ZIP 任务。保留同步 GET 导出，支持 `format=md` 和 `format=zip` |
| `GET /archive-jobs/:id` | 创建者查询任务，成功时读取预览、提交结果或 ZIP 文件信息。失败时读取 `error`，任务过期或无权查看时返回 404 |
| `GET /archive-jobs/:id/download` | 下载当前账号已完成的 ZIP |
| `DELETE /archive-jobs/:id` | 取消排队或运行中的任务，或释放已完成的 ZIP。已提交的工作稿保留 |

每个 API 实例最多同时派发一个任务。新任务入队后立即唤醒队列，每 10 秒复查一次。排队中、执行中及待下载的成品合计达到 `MAX_CONCURRENT_UPLOADS × 4` 时，新任务返回 429，建议等待 10 秒。
任务进程以 60 秒租约认领，运行期间每 15 秒续租，进程中断后可重新认领，最多执行 3 次。任务成功状态与导入写入在同一事务中提交。开发环境采用单连接 PGlite 时复用 API 连接池。

ZIP 解压与打包由独立子进程执行。上传原件和 ZIP 成品暂存于 `UPLOAD_ROOT/.staging/`，预览内容放在 `IMPORT_ROOT`。任务默认有效 30 分钟，成功后重新计时。维护任务清理过期任务、预览和遗留成品。

提交时按选中 Markdown 的相对路径重新匹配最终正文引用，缺失引用返回 422。通过 `includeUnreferencedPaths` 选择附带资源。附件先暂存，与工作稿和引用一起提交。覆盖已有文章前保留原稿版本。单份 Markdown 导出保留原有引用，ZIP 包含 Markdown、`assets/` 和 `README.txt` 清单。

## 测试

```bash
npm test                    # 单元：slug、资源占位符、frontmatter、zip 路径安全、口令策略、会员字段规则、限流、LIKE 转义
npm run test:integration    # 默认为 PGlite，包含真实 HTTP 请求和 Fastify 注入测试
npm run test:all            # 单元与集成测试
npm run typecheck
```

- 共 152 条，其中单元 43 条、集成 109 条。默认运行 147 条，另 5 条多连接用例在独立 PostgreSQL 环境执行。
- 会员集成用例覆盖：注册 201 与 HttpOnly+Lax cookie、重复邮箱 409、弱口令 422、Argon2id 哈希不落明文、登录成功/失败、`me` 带与不带 cookie、改昵称/avatar 与非法 avatar 422、登出后 401、收藏 401/增删查/幂等/计数/404、缺 `X-Requested-With` 403、注册限流 429。
- `concurrency.test.ts` 默认执行 5 条用例，覆盖凭据单次消费、异步任务往返与隔离、文章 ID 复用、失败清理和租约回收。另 5 条多连接测试覆盖并发刷新、同版本保存、同凭据发布、共享公开副本，以及恢复与写入锁、备份锁的协调。
- 将 `DATABASE_URL` 指向独立的空测试库并设置 `PG_REAL_INTEGRATION=1` 后执行 `npm run test:all`。并发套件会使用上限为 5 的连接池，其余集成套件仍使用各自的 PGlite。完整运行命令见 [部署手册第 11 节](docs/DEPLOY.md#11-正式上线前必须在真-pg16-上重跑)。
- 覆盖范围：登录/日志与 HttpOnly cookie、草稿不可见→发布可见→撤回消失、409 版本冲突、公开图片与私密 PDF 可见性、`FILE_IN_USE`、留言拦截与公开载荷脱敏、Markdown/zip 导出、发布资源决策、版本历史与恢复、日期列时区、越界分页、ZIP 嵌套引用、前台会员注册/登录/资料/收藏。

## 部署

完整手册见 [`docs/DEPLOY.md`](docs/DEPLOY.md)，实际生产记录（规格、目录、偏离项、上线后发现并修掉的问题；公网 IP 与运维账号已隐去）见 [`docs/DEPLOYMENT-RECORD.md`](docs/DEPLOYMENT-RECORD.md)。

拓扑：两个域名共用一套后端。

- 前台 `https://entroaxiom.com` → `/srv/entroaxiom/site`（history 路由）
- 后台 `https://admin.entroaxiom.com` → `/srv/entroaxiom/admin`（hash 路由）
- 两个域名都把 `/api/` 反代到 `127.0.0.1:8000`；`PUBLIC_ORIGIN=https://entroaxiom.com`，`ALLOWED_ORIGINS` 必须含 `https://admin.entroaxiom.com`，否则后台写请求全 403。
- `/uploads/public/` 两边只读提供，`/uploads/private/` 与 `/uploads/` 显式 404。

`deploy/` 下：

- `nginx.conf`：两个独立 `server` 块 + `www` 的 301、`/api/` 反代、`/uploads/public/` 只读静态且 `autoindex off`、`/uploads/private/` 与 `/uploads/` 直接 404、`/uploads/**/**.svg|svgz` 正则阻断、SPA 回退、`/assets/`（前台）与 `/static/`（后台）长缓存 + `index.html` 不缓存。
- `entroaxiom-api.service`：非 root、`Restart=on-failure`、`ProtectSystem=strict`、`UMask=0027`、`--max-old-space-size=384`。
- `entroaxiom-backup.service` + `.timer`：每天 03:30 触发（`flock` 防重入、`RuntimeDirectory=entroaxiom` 放锁文件）。
- `backup.sh` 将数据库备份和附件清单绑定到同一个 PostgreSQL 快照，复制完成前持有文件清理排他锁。逐一校验附件路径、大小和 SHA-256 后，将临时目录原子改名为 `BACKUP_ROOT/daily/<YYYYMMDD-HHMMSS>/`。每份快照包含 `database.dump`、`uploads/`、`uploads.tsv`、`uploads.sha256` 和 `manifest.txt`，默认保留 7 份日备和 4 份周备。
- `backup.sh` 保留 `archive_jobs` 的表结构与索引，排除任务行及暂存文件。恢复后可重新提交需要的文件任务。
- `entroaxiom-maintenance.service` 和 `.timer` 每 15 分钟恢复遗留文件操作、重试清理，回收过期任务、导入预览、发布预检、会话及超出保留数量的文章版本和对应引用。
- `RESTORE.md`：从同一时间戳快照恢复到隔离环境、逐项验证后再回生产。
- `logrotate.conf`：按日轮转保留 14 天。

`/healthz` 报告进程存活和运行时间。`/readyz` 检查数据库连接、7 个必要迁移记录和 23 张业务表，成功返回 200 `{"status":"ready"}`，缺项或数据库异常返回 503。

## 文档

| 文件 | 内容 |
| --- | --- |
| [`docs/DEPLOY.md`](docs/DEPLOY.md) | 从空机器到上线：PG16、目录权限、env、构建、systemd、Nginx、证书、备份恢复 |
| [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) | 自动化、故障恢复、浏览器和部署验收记录 |
| [`docs/openapi.json`](docs/openapi.json) | 公开和管理业务接口的 OpenAPI 3.1 描述 |
| [`docs/DEPLOYMENT-RECORD.md`](docs/DEPLOYMENT-RECORD.md) | 这台生产机的实际记录：规格、目录、与手册的偏离、上线后修复（公网 IP、账号与密钥文件名已隐去） |

## 与方案的差异、未实现项

有意的实现选择（代码里有注释）：

1. 公开接口读私密文件返回 404 而不是 `src:null`，避免通过列表泄露私密文件名。
2. 把文章可见性改成 public 也要先做一次 `publication-check`（`action:"visibility"`），与后台客户端的调用顺序一致。
3. 留言被规则命中时，公开 POST 响应统一报 `pending`，避免向试探者暴露规则是否生效；后台能看到真实 `blocked` 与证据。
4. 限流器按 Fastify 实例维护滑动窗口，键数超过 2 万时自动淘汰，重启清零。多实例间需要统一限制时可使用共享计数。
5. 会员注册的限流按「尝试」计数（重复邮箱与弱口令也消耗配额）；收藏取消不校验目标是否仍公开，内容撤回后用户仍能清掉自己的收藏。

未实现：邮件通知、缩略图、全文检索（方案未要求）；会员的找回密码 / 邮箱验证（当前没有发信通道，忘记口令只能由运维处理）。

风险：

- ZIP 导出的总字节数随引用附件增多而增加。`MAX_CONCURRENT_UPLOADS` 控制并发数，`MAX_ARCHIVE_BYTES` 控制导入包大小。
- 每篇文章默认保留最近 20 份历史版本。保存新版本时清理当前文章的旧版本，调低 `VERSION_RETENTION` 后维护任务会批量处理其余文章。
- `IP_HASH_SECRET` 一旦更换，历史 `ip_hash` 失去可比性（有意的不可逆设计）。
- 公开文件缓存 5 分钟，撤回后最长 5 分钟仍可能被 CDN/浏览器命中（Cloudflare 需要在面板把 Browser Cache TTL 设为 Respect Existing Headers，否则它会把 TTL 改写成 4 小时）。

## 许可

个人站点自用代码，未附开源许可证；引用或复用请先联系作者。
