# 验收记录

## 1. 自动化验收（本机实测）

2026-12-26 的隔离备份恢复见 §1.5，首次架构联动验收见 §1.6，最新测试统计与故障演练见 §1.7。
以下 §1.1 至 §1.4 保留 2026-11-01 的初次验收记录。

初次验收环境为 Windows 11 / Node v24.18.0 / npm 11.16.0。当时本地未安装 PostgreSQL 服务，集成测试用
`@electric-sql/pglite`（PostgreSQL 18 内核的 WASM 构建）+ `pglite-socket` 起在 127.0.0.1，
由未修改的 `pg` 驱动直连，迁移脚本与业务 SQL 未做任何方言适配。

```
npm run typecheck           → 无错误
npm test                    → 10 passed / 0 failed
npm run test:integration    → 38 passed / 3 skipped / 0 failed
                              （acceptance 11 + repair 17 + publish-decisions 9 + concurrency 1）
npm run build               → 通过
```

> 初次验收跳过了 `concurrency.test.ts` 中的 3 项并发用例。当时 `pglite-socket` 只接受单连接，
> 多连接会触发 `ECONNRESET`。2026-12-26 已在独立 PostgreSQL 16.14 实例上补测，详见 §1.6。

### 1.1 方案第 14 节逐项（`tests/integration/acceptance.test.ts`）

| 方案条目 | 用例 | 结果 |
| --- | --- | --- |
| 1 登录/会话 | `登录成功并拿到 HttpOnly 会话 cookie`、`错误口令返回 401 INVALID_CREDENTIALS`、`登出后 cookie 失效，后台接口 401` | 通过 |
| 2 建稿→发布→撤回 | `建稿后公开接口看不到，发布后才出现，撤回后消失` | 通过 |
| 3 私密文章公开 404 | 同上（发布前 `GET /api/public/notes/it-note-1` = 404） | 通过 |
| 4 revision 冲突 | `并发保存触发 409 并返回 currentRevision` | 通过 |
| 5 公开图片 / 私密 PDF | `上传公开图片与私密 PDF，公开地址只对公开文件有效` | 通过 |
| 6 删除被引用文件 | `删除被正文引用的文件返回 409 FILE_IN_USE` | 通过 |
| 7 三种资源决策 | 单测覆盖 `replaceAssetRefs` 的占位符与链接降级；发布链路见第 2 项 | 部分（见 §3） |
| 8 留言正常/被拦 | `留言命中规则后被拦下，公开载荷不含邮箱与证据` | 通过 |
| 9 ZIP 导入 | `ZIP 导入：预览 → 提交建稿，资源改写成 asset 引用且不自动发布` | 通过（含缩小断言，见 §3） |
| 10 md 导出 | `导出 Markdown 带 frontmatter 与下载文件名` | 通过 |
| 11 备份恢复演练 | 2026-12-26 在 Ubuntu 22.04 和 PostgreSQL 16.16 上补测，见 §1.5 | 隔离恢复通过 |

### 1.2 修复文档逐项（`tests/integration/repair.test.ts`，全部为真实 HTTP + 真实 multipart 解析）

环境约束写在文件头：PGlite 起在 5597、`app.listen` 在 5596、用 `fetch`/`FormData` 发真请求
（`app.inject` 传 multipart 会触发 dicer 的 `Unexpected end of multipart data`）。

| 修复章节 | 用例 | 结果 |
| --- | --- | --- |
| §2 上传顺序 | 字段在前的 300KB 公开上传、字段在后的 300KB 公开上传、私密文件公开 404 而 `/content` 200、缺省 visibility→private、非法 visibility→422 且不留记录/不留盘、超大小→413 且无半成品、一次两个文件→422 | 7/7 通过 |
| §3 导入顺序 | notes type 在前/在后、essays type 在前/在后、缺 type→422、非法 type→422、预览不建正式文章、commit 后仍草稿+私密 | 4/4 通过 |
| §4 SVG | 即使 `allowedExtensions` 含 `svg` 也拒（422 `UNSUPPORTED_TYPE`）、png/jpg/webp 正常、把 SVG 改名成 `.png` 被内容嗅探拦下、存量 `legacy-2025.svg` 不被自动删除 | 4/4 通过 |
| §6 refresh 原子轮换 | 同一 Cookie 并发两次 refresh 恰好一个成功（失败侧不下发 Cookie）、旧 Cookie 失效而新 Cookie 可用、有效会话数不增加、过期会话 refresh→401 | 2/2 通过（含多断言） |

> 关键设计：§2/§3 的体积用 **300KB**，刻意超过 busboy 约 64KB 的单块缓冲阈值——真正的缺陷只在
> "文件大于一个 chunk 且普通字段排在文件之后"时出现，8 字节的小文件是假通过。§4 的用例把
> `allowedExtensions` 人为加上 `svg` 再跑，证明拒绝发生在业务校验而不是配置默认值。

### 1.3 第二轮修复文档逐项

`tests/integration/publish-decisions.test.ts`（9/9 通过，真 HTTP）：

| 章节 | 用例 | 结果 |
| --- | --- | --- |
| §5 文章 | publish 预检返回资源决策（`sharedWithPrivate=false`）；`action:"visibility"` 预检 `assetDecisions` 为空数组 | 2/2 通过 |
| §5 可见性不改文件 | 切到 public 后 `assets[].visibility` 仍 private、`publicSrc===null`、磁盘文件数不变 | 通过（与上一行同一用例） |
| §6 `sharedWithPrivate` | 只被自身 cover 引用→false；再被另一篇私密文章引用→true 且 reason 含 `copy-public`；书架 visibility 预检空决策 | 3/3 通过 |
| §6 决策严格校验 | 未知决策→422 `未知的资源处理方式` 且文件仍 private、无孤儿副本、`publicationStatus==="draft"`；非封面 fileId→422 `不是本条目的封面`；重复 fileId→422 `多条处理决策`；不传 decisions→发布成功但 `coverUrl===null`、`coverVisibility==="private"` | 4/4 通过 |

`tests/integration/concurrency.test.ts`（1 通过 / 3 跳过）：

| 用例 | 初次默认运行 | PostgreSQL 16.14 补测 |
| --- | --- | --- |
| 发布 `checkId` 只能消费一次（顺序重放→409 `CHECK_MISMATCH`/`CHECK_EXPIRED`/`REVISION_CONFLICT`） | 通过 | 通过 |
| 并发两个 refresh：恰好一个 200、另一个 401 `INVALID_REFRESH_TOKEN` 且不下发 Cookie | 跳过 | 通过 |
| 并发保存同一 revision：一个 200、一个 409 `REVISION_CONFLICT` 且 `data.currentRevision` 是数字 | 跳过 | 通过 |
| 并发发布同一 checkId：一个 200、一个 409，最终 revision 只 +1 | 跳过 | 通过 |

### 1.4 第三轮修复文档逐项

`tests/integration/consistency.test.ts`（15/15 通过，PGlite + 真 HTTP）：

| 章节 | 用例 | 结果 |
| --- | --- | --- |
| §3.1 预检 error | 直接构造带 `severity:"error"` 的预检 → `consumeCheck` 抛 `CHECK_MISMATCH`（消息含「预检未通过」）；只有 warning 的预检可正常消费 | 通过 |
| §3.1 悬空附件 | 正文引用不存在的 `asset:` → 预检 `canProceed=false`、发布 409、无快照 | 通过 |
| §3.1 书架悬空封面 | `DANGLING_COVER` → 发布 409，`publicationStatus` 仍 draft、revision 不变 | 通过 |
| §3.1 正常路径不回归 | 正常预检仍可发布文章与书架 | 通过 |
| §3.2 公开封面 | 私密封面 `copy-public` 发布后公开详情/列表都返回 `/uploads/public/...`，公开副本 200、原件公开地址 404、原件后台可读 200 | 通过 |
| §3.2 撤回 | 撤回后公开详情 404、公开列表不再包含该条目 | 通过 |
| §3.3 发布回滚 | `file_references` 写入注入失败 → 发布失败但公开目录文件数不变（副本已清）、无快照、仍旧 draft、原私密文件仍可读 | 通过 |
| §3.3 删除回滚 | `audit_logs` 写入注入失败 → 文件记录仍在、磁盘文件仍在 | 通过 |
| §3.3 可见性回滚 | 同上注入 → `visibility` 仍 private，公开目录无新副本 | 通过 |
| §3.4 ZIP 根目录 | 根 md 引用根资源 → 正文变 `asset:<id>` | 通过 |
| §3.4 ZIP 子目录 | `notes/article.md` 引用 `assets/pic.png` 与 `../assets/up.png` → 两处都变 `asset:<id>` | 通过 |
| §3.4 缺资源 | `missingCount=1` 时提交 422，不会编造 `asset:<id>`、也不会建文章 | 通过 |
| §4.1 refresh | 无 cookie 只带 body `refreshToken` → 401 `INVALID_REFRESH_TOKEN`；有 sid 时正常 200 | 通过 |
| §4.2 缓存 | `/uploads/public/<id>.png` 的 `Cache-Control` 含 `max-age=300` 且不含 `immutable` | 通过 |
| §4.3 trustProxy | `config.trustProxy === false`，伪造 `X-Forwarded-For` 不改变客户端地址 | 通过 |

> 说明：`EMPTY_BODY` 在 API 层不可达（保存草稿时正文为空会被 422 拒绝），所以「带 error 的预检」用
> 直接构造的 `publication_checks` 记录 + 悬空引用两条路径证明拦截有效。

纯函数单测（`tests/unit/lib.test.ts`）：slug 稳定性与非法 id、`asset:` 提取、私密图片占位符与链接降级、
frontmatter 往返、zip 路径穿越/绝对路径/盘符、文件名清洗、`Content-Disposition` 的 UTF-8 文件名。

### 1.5 备份与隔离恢复演练（2026-12-26）

在 WSL2 Ubuntu 22.04 的临时 PostgreSQL 16.16 集群内，对应用全部 6 项迁移的合成数据运行
`bash deploy/backup.sh`。快照 `20261226-163737` 创建于 `2026-12-26T08:37:37Z`。
`database.dump` 共 71,359 字节，SHA-256 为 `d5a8aaa8abf4aed9f308ff61315fa3c530cfd4b5b16a1374b8f75dd9c2b1ff47`。

- 08:37:37 至 08:37:38 UTC，使用 `pg_restore --single-transaction --exit-on-error` 恢复到独立空库，
  `rsync` 恢复附件到新目录。24 张业务及迁移表逐行比较通过。2 件公开附件和 1 件私密附件的路径、大小、
  SHA-256 与字节内容全部匹配，已删除记录、孤立文件和在途文件对应的实体均未进入快照。
- 在恢复目录启动 Node.js 22.23.4 API，通过 HTTP 验证 `/readyz`、公开笔记及书影音快照、公开文件、管理员登录、
  私密附件下载、工作稿和版本列表。两个公开路径访问私密文件都返回 404。还原出的留言审核证据与源库相同。
- 导出快照后用独立连接提交附件可见性变更，核实复制期间文件清理锁被占用，结束后可再次获取。
  恢复结果保留变更前的可见性与实体。另测过 0003 旧库、空附件清单、周备硬链接和保留数量。
- 模拟 `pg_dump` 失败、`rsync` 失败、等长内容损坏、附件缺失、符号链接、大小不符、非法路径和备份目录含环境文件。
  8 种情况均返回非零退出码，释放锁并清理未完成快照。

合成数据的恢复和接口验证用时约 1 秒。生产规模的恢复用时和定时器执行情况仍需在部署环境记录。

### 1.6 架构改造与联动回归（2026-12-26）

在 Windows 11、Node.js 24.18.0 上使用隔离的 PostgreSQL 16.14 测试库及独立文件目录。
设置 `PG_REAL_INTEGRATION=1` 后，`concurrency.test.ts` 使用真实多连接，其他集成套件各自使用 PGlite。

| 范围 | 执行结果 |
| --- | --- |
| 后端 `npm run test:all` | 43 条单元测试、103 条集成测试通过，0 失败、0 跳过 |
| 并发套件（计入后端总数） | 1 条顺序重放、5 条多连接测试通过，覆盖刷新、保存、发布、共享公开副本、写入与备份锁 |
| 前台 `npm test` | 58 条回归测试、70 条单元测试通过 |
| 后台 `pnpm verify` | 263 项 Mock、32 项渲染、30 项回归通过 |
| 构建与契约 | 后端类型检查、`npm run contracts:check`、三个仓库生产构建通过，后台使用 `pnpm build:admin:subdomain` |
| 增量部署 | 27 项隔离模拟通过，包括停写、备份、迁移、接口异常与回退 |

**迁移与恢复**

- 空库首次应用 6 个迁移，第二次运行跳过全部 6 个。将 `member_sessions` 临时改名再还原，`/readyz` 依次返回 200、503、200。
- 两次在文件落盘后、数据库事务提交前强制终止写入子进程。分别通过应用启动和维护命令恢复，回滚遗留文件均清除，已提交附件和未标记的普通文件均保留。第二次维护各项清理计数归零。
- 另一次在真实 HTTP 上传中途与预览登记事务等待期间强制终止测试 API。通过调整测试文件时间模拟超过 15 分钟的宽限期。进程存活时保留全部暂存数据，退出后回收两份上传。登记锁释放后维护任务回收一个未登记目录，已登记的预览仍可读取。自动化用例另覆盖旧版目录、符号链接、近期文件和预览审计失败。

**大文件往返**

以 `node --max-old-space-size=384 dist/server.js` 启动测试 API。上传 50 MiB 私密文件并下载比对，
将共享并发上限设为 1 后验证第二个 ZIP 导出返回 429。取消首个下载后重试成功，导出期间首页聚合正常返回。
约 39 MiB 的 ZIP 重新导入后，附件引用有效，原件、下载件及导入件的 SHA-256 相同，上传暂存和预览目录均已清空。

**浏览器联动**

在本地运行前后台生产构建，管理操作通过测试 API 完成。以私密图片生成公开封面并发布 4 分书目，
保存 4.5 分工作稿后，访客详情仍显示初版标题、4 分和原短评，封面成功加载。再次发布后，
已打开的详情自动显示新版标题、4.5 分和新短评，封面地址一致，首页和搜索均能找到新版。
转为私密后，两个已打开标签页中的详情、首页统计和搜索结果同步更新，公开详情接口返回 404。
后台浏览器验证覆盖子域名构建入口和未登录时的路由跳转，登录后的编辑流由接口与 Mock 回归覆盖。

### 1.7 队列、模块化和部署回归（2026-12-26）

这次验收使用三个仓库的本地代码、独立测试库和合成内容。在 Windows 11 上运行 Node.js 24.18.0 和 PostgreSQL 16.14，备份、反代和服务单元另在 WSL2 Ubuntu 22.04 内核验。

| 范围 | 结果 |
| --- | --- |
| 后端 | `npm run typecheck`、`npm run build` 通过。`PG_REAL_INTEGRATION=1` 下 `npm run test:all` 通过 43 条单元和 109 条集成，0 跳过 |
| 并发套件 | 独立 PostgreSQL 运行 10/10，其余集成文件各用 PGlite。另以 PGlite 单连接复核并发套件，默认的 5 条通过 |
| 契约 | `npm run contracts:sync` 和 `npm run contracts:check` 通过。OpenAPI 3.1 覆盖 63 条路径、82 个业务操作、55 个组件 Schema |
| 前台 | ESLint 零警告，58 条回归和 70 条单元通过，生产构建通过 |
| 管理后台 | `pnpm lint:check`、`pnpm verify`、`pnpm build:admin:subdomain` 通过。292 项 Mock、32 项渲染和 32 项回归通过 |

**任务与中断恢复**

- 空库应用 7 个迁移，重复迁移跳过全部 7 个。临时改名 `archive_jobs` 再还原，`/readyz` 依次返回 200、503、200。
- 在真实 PostgreSQL 中锁住导入目标文章，独立任务进程等锁 64 秒。15 秒时开始续租，释放行锁后仍是首次执行，文章版本只增加 1，产生 1 条提交审计。
- 另一次在任务等锁时强制终止 API 并重新启动。约 61 秒后任务第二次认领完成，工作稿只更新 1 次，提交审计 1 条。单独取消等锁的提交，保持文章锁时后续导出成功，工作稿版本仍为 1，提交审计 0 条。
- 自动化回归覆盖选稿与附件校验、中文 ID、纯数字元数据、ZIP 导出与回灌、任务归属、释放和过期重领。排队期间删除目标并重用 ID 后，旧更新得到 `REVISION_CONFLICT`，新文章内容保持完整。

**后台浏览器和导入组件**

在内置浏览器打开管理后台子域名构建，用测试管理员登录本地服务。在书影音编辑页将 4 分改成 4.5 分并修改短评，保存后列表显示待发布，访客接口仍返回 4 分与旧短评。确认更新发布后访客接口返回 4.5 分和新短评，列表的待发布标记消失。打开 ID 为 `演练.001` 的笔记，从「更多」导出 ZIP，浏览器触发下载，服务端释放成品。导入页正常显示，随后退出登录。

另用 Vue 编译器载入导入页的实际逻辑，以内存模拟标签页存储和组件挂载，接入真实 HTTP 与独立 PostgreSQL。预检及提交时重新挂载均能按任务号恢复，重复点击只发出一次提交。下载模拟占用最后一个并发名额，首次请求返回 429，遵循等待时间重试同一成品后成功。回灌保留 `00123`、`3.14` 和数字标签，取消状态会清除待查任务号。

**部署与恢复**

- 增量部署脚本的产物预检接受本次完整构建。依次移除 0007、任务进程、任务执行模块、队列表操作模块、ZIP 子进程或资源解析模块，每种缺失均在停服步骤前报错。
- WSL2 PostgreSQL 16.16 分别对迁移到 0003、0006、0007 的数据库执行 `deploy/backup.sh` 并还原到独立空库。核对所有业务表、公开和私密附件及 SHA-256。0007 源库有 3 个不同状态的任务，恢复后任务表为零行，主键和 3 个索引齐全。未登记附件和暂存文件均未进入备份。
- 三个小样本分别耗时 317、380、398 毫秒，计时覆盖 `pg_restore` 和复制两份共 13 字节的附件。生产数据恢复目标按第 2 节单独核验。
- WSL2 隔离网络使用 Nginx 1.18.0、临时证书、静态样本与测试上游。`nginx -t` 和 58 项请求检查通过，覆盖双域名、IPv4/IPv6、HTTP/2、重定向、路由回退、私密路径与 SVG 阻断、静态缓存和反代。50 MiB 文件通过，超过 51 MiB 请求体上限返回 413，8 次代理请求复用同一上游连接。
- 5 个原始 systemd 单元通过静态验证。两个临时用户态定时器沿用原调度规则并执行空操作，均进入等待且有下次触发时间。

**受限资源并发**

Windows Job Object 把 API、PostgreSQL、队列和解压子进程合计限制在 2 个逻辑 CPU、2 GiB 提交内存内，API 老生代上限 384 MiB。两轮并发上传 50 MiB 私密附件和 40 MiB ZIP，解压后 53,785,113 字节，9 个资源均匹配。两次私密下载及压缩包内 10 个条目的校验和一致。

| 上传条件 | 私密上传 | ZIP 受理 | 预检完成 | 首页请求 | 首页 P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 不限速 | 719 ms | 653 ms | 1.617 s | 35/35 | 10.69 ms |
| 上传限速 14 MiB/s，确认与解压重叠 | 3.597 s | 449 ms | 1.615 s | 73/73 | 17.06 ms |

进程组峰值提交内存 444.71 MiB，采样 RSS 之和峰值 520.18 MiB，API 采样 RSS 峰值 174.36 MiB。

## 2. 目标服务器验收

1. 按 [恢复手册](../deploy/RESTORE.md) 在隔离环境还原生产规模快照，记录完整耗时并核对 4 小时恢复目标。
2. 核对目标服务器的 Nginx 配置、证书、CDN 限制和两个域名。验证公开文件缓存、私密文件与历史 SVG 阻断、真实 IP、后台根路径静态资源和安全会话 Cookie。
3. 在部署窗口复核数据库迁移、进程就绪和业务探测结果。查看维护和备份服务执行日志、文件访问权限、快照清单、校验和及两只定时器的下次执行时间。
4. 根据目标机器的存储与网络性能记录并发上传和解压时的内存、耗时及首页响应分位数。

## 3. 行为说明

- `publish-decisions.test.ts` 已覆盖三个资源决策、无效与重复决策的拒绝，以及 `copy-public`、`make-public` 发布后的正文改写、磁盘文件数量、引用和文件字节核对。
- `consistency.test.ts` 覆盖 ZIP 根目录、子目录和上级相对路径。预检和提交共用 `modules/imports/assets.ts` 的资源匹配与正文改写规则。
- 访客读取私密文件返回 404。两个域名都提供 `/uploads/public/`，均阻断 `/uploads/private/`。
- 切换文章可见性时先做 `action:"visibility"` 预检并使用生成的 `checkId`。
