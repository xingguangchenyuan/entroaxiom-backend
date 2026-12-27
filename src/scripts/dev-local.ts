import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { ConfigError, loadConfig, type AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { createPool, installTypeParsers } from "../db/index.js";
import { runMigrations } from "../db/migrator.js";
import { createMemberRecord } from "../modules/members/service.js";
import { createAdminUser } from "../modules/admin/users.js";

/**
 * 本地联调入口：不需要安装 PostgreSQL，用 PGlite 在进程内起一个 Postgres 兼容端口，
 * 跑完迁移后照常起 Fastify。前端站点（5199）与后台（5173）都直接连这里。
 *
 * 表结构与生产完全一致（同一批迁移），因此接口行为可直接当验收环境用；
 * 数据在内存里，进程退出即清空，每次启动都是干净的演示数据。
 */

const DEFAULT_DB_PORT = 5433;
const DEFAULT_HTTP_PORT = 8000;
/** 前端站点 dev server 默认地址；写接口的 Origin 必须命中允许列表。 */
const DEFAULT_SITE_ORIGIN = "http://127.0.0.1:5199";

const ADMIN_USERNAME = "admin";
const ADMIN_PASSWORD = "Admin-Pass-2026";
const DEMO_MEMBER_EMAIL = "demo@entroaxiom.test";
const DEMO_MEMBER_PASSWORD = "Demo-Pass-2026";

function readPort(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) && value > 0 && value < 65536 ? value : fallback;
}

/** 支持 tsx 直跑源码与从仓库根目录执行两种形态（与 scripts/migrate.ts 一致）。 */
function resolveMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../db/migrations"),
    path.resolve(here, "../../src/db/migrations"),
    path.resolve(process.cwd(), "src/db/migrations"),
    path.resolve(process.cwd(), "dist/db/migrations")
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0]!;
}

interface SeededContent {
  essays: string[];
  notes: string[];
  shelf: string[];
}

/**
 * 演示数据：2 篇随笔 + 1 篇笔记 + 1 条书影音，全部 published + public，
 * 字段与 0001_init.sql、modules/public/read.ts 的查询条件严格对应。
 * 文章同时写 published_article_snapshots：公开详情读的是快照里的 public_body。
 */
async function seedContent(db: Db, adminId: string): Promise<SeededContent> {
  const now = new Date();
  const today = "2026-11-14";

  const essays = [
    {
      id: "demo-essay-1",
      title: "序：把灯留给夜行的人",
      summary: "关于这个站点为什么存在的一点说明。",
      body: "# 把灯留给夜行的人\n\n写作是把灯留给夜行的人：不指路，只让人看见这里有人。\n\n这里放长一点的东西，关于代码、阅读和生活的判断。",
      category: "随笔",
      mood: "平静",
      place: "杭州"
    },
    {
      id: "demo-essay-2",
      title: "关于慢的一点观察",
      summary: "快不是目的，慢也不是；能停下来才算数。",
      body: "# 关于慢的一点观察\n\n大多数事情的价值不在完成速度，而在做完之后还剩下什么。\n\n所以我更愿意慢一点，把话说完。",
      category: "随笔",
      mood: "清醒",
      place: "上海"
    }
  ];

  const notes = [
    {
      id: "demo-note-1",
      title: "读《技术的本质》：组合与进化",
      summary: "技术不是科学的附庸，它有自己的进化节奏。",
      body: "# 读《技术的本质》\n\n- 技术是已有技术的组合\n- 组合的路径依赖决定了它看起来像生物进化\n- 理解这一点，就能理解为什么重构比新建更难",
      category: "阅读"
    }
  ];

  await db.transaction().execute(async trx => {
    for (const essay of essays) {
      await trx
        .insertInto("articles")
        .values({
          id: essay.id,
          resource_type: "essays",
          title: essay.title,
          body: essay.body,
          summary: essay.summary,
          category: essay.category,
          tags: ["演示"],
          date: today,
          updated: today,
          mood: essay.mood,
          place: essay.place,
          visibility: "public",
          status: "published",
          revision: 1,
          created_at: now,
          updated_at: now,
          published_at: now,
          published_revision: 1,
          published_content_revision: 1,
          created_by: adminId
        })
        .execute();
      await trx
        .insertInto("published_article_snapshots")
        .values({
          article_id: essay.id,
          published_revision: 1,
          public_title: essay.title,
          public_summary: essay.summary,
          public_body: essay.body,
          public_meta: JSON.stringify({
            category: essay.category,
            tags: ["演示"],
            date: today,
            updated: today,
            mood: essay.mood,
            place: essay.place
          }),
          published_at: now
        })
        .execute();
    }

    for (const note of notes) {
      await trx
        .insertInto("articles")
        .values({
          id: note.id,
          resource_type: "notes",
          title: note.title,
          body: note.body,
          summary: note.summary,
          category: note.category,
          tags: ["演示", "阅读"],
          date: today,
          updated: today,
          mood: null,
          place: null,
          visibility: "public",
          status: "published",
          revision: 1,
          created_at: now,
          updated_at: now,
          published_at: now,
          published_revision: 1,
          published_content_revision: 1,
          created_by: adminId
        })
        .execute();
      await trx
        .insertInto("published_article_snapshots")
        .values({
          article_id: note.id,
          published_revision: 1,
          public_title: note.title,
          public_summary: note.summary,
          public_body: note.body,
          public_meta: JSON.stringify({
            category: note.category,
            tags: ["演示", "阅读"],
            date: today,
            updated: today,
            mood: null,
            place: null
          }),
          published_at: now
        })
        .execute();
    }

    const shelf = await trx
      .insertInto("shelf_items")
      .values({
        id: "demo-shelf-1",
        kind: "book",
        title: "技术的本质",
        creator: "布莱恩·阿瑟",
        year: 2014,
        rating: "4.5",
        status: "done",
        date: today,
        tags: ["演示", "技术史"],
        quote: "技术是已有技术的组合。",
        review: "把技术当作一个会进化的系统来看，很多工程选择就说得通了。",
        cover: null,
        link: null,
        publication_status: "published",
        visibility: "public",
        cover_visibility: null,
        published_cover: null,
        revision: 1,
        created_at: now,
        updated_at: now,
        published_at: now,
        published_revision: 1,
        published_content_revision: 1,
        created_by: adminId
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("published_shelf_snapshots")
      .values({
        id: shelf.id,
        kind: shelf.kind,
        title: shelf.title,
        creator: shelf.creator,
        year: shelf.year,
        rating: shelf.rating,
        status: shelf.status,
        date: shelf.date,
        tags: shelf.tags,
        quote: shelf.quote,
        review: shelf.review,
        cover: null,
        link: shelf.link,
        published_at: now,
        published_revision: shelf.revision
      })
      .execute();
  });

  return {
    essays: essays.map(item => item.id),
    notes: notes.map(item => item.id),
    shelf: ["demo-shelf-1"]
  };
}

async function seed(db: Db, config: AppConfig): Promise<{ adminId: string; memberId: string; content: SeededContent }> {
  const adminId = await createAdminUser(db, {
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    nickname: "站长",
    memoryKib: 8192
  });
  const member = await createMemberRecord(db, config, {
    email: DEMO_MEMBER_EMAIL,
    password: DEMO_MEMBER_PASSWORD,
    nickname: "演示读者",
    avatar: "moon"
  });
  const content = await seedContent(db, adminId);
  return { adminId, memberId: member.id, content };
}

async function main(): Promise<void> {
  const dbPort = readPort(process.env.DEV_DB_PORT, DEFAULT_DB_PORT);
  const httpPort = readPort(process.env.PORT, DEFAULT_HTTP_PORT);

  // 先补齐本地联调需要的环境变量，再 loadConfig（生产环境仍需显式配置，这里的默认值只属于本脚本）
  process.env.NODE_ENV ??= "development";
  process.env.DATABASE_URL ??= `postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres`;
  process.env.PORT ??= String(httpPort);
  process.env.HOST ??= "127.0.0.1";
  process.env.PUBLIC_ORIGIN ??= DEFAULT_SITE_ORIGIN;
  // 前端可能用 127.0.0.1 或 localhost 访问（两者 Origin 不同），
  // 后台 dev server 默认 5173，也一并放行，免得本地写请求全被 403。
  process.env.ALLOWED_ORIGINS = [
    process.env.ALLOWED_ORIGINS,
    "http://127.0.0.1:5199",
    "http://localhost:5199",
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    `http://127.0.0.1:${httpPort}`
  ]
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .join(",");
  // 本地把 Argon2id 内存调小，注册/登录才不至于每次等几百毫秒
  process.env.PASSWORD_HASH_MEMORY_KIB ??= "8192";
  process.env.LOG_LEVEL ??= "info";
  // pglite-socket 只接受一条连接：连接池必须设为 1，否则并发请求会互相挤掉
  process.env.PG_POOL_MAX ??= "1";

  const pglite = await PGlite.create();
  const socketServer = new PGLiteSocketServer({ db: pglite, port: dbPort, host: "127.0.0.1" });
  await socketServer.start();
  process.stdout.write(`[dev:local] PGlite 已监听 127.0.0.1:${dbPort}（进程内 Postgres，数据在内存里）\n`);

  let app: FastifyInstance | null = null;
  try {
    installTypeParsers();
    const config = loadConfig();

    const migrationPool = createPool(config);
    try {
      const result = await runMigrations(migrationPool, resolveMigrationsDir());
      process.stdout.write(`[dev:local] 迁移完成：应用 ${result.applied.length} 个，跳过 ${result.skipped.length} 个\n`);
    } finally {
      await migrationPool.end();
    }

    app = await buildApp({ config });
    const seeded = await seed(app.ctx.db, config);
    await app.listen({ host: config.host, port: config.port });

    const base = `http://127.0.0.1:${config.port}`;
    process.stdout.write(`\ndev:local ready ${base}\n`);
    process.stdout.write(`  前台 Origin（写接口必须带）: ${config.publicOrigin}\n`);
    process.stdout.write(`  Postgres(PGlite): 127.0.0.1:${dbPort}\n`);
    process.stdout.write(`  管理员: ${ADMIN_USERNAME} / ${ADMIN_PASSWORD}\n`);
    process.stdout.write(`  演示会员: ${DEMO_MEMBER_EMAIL} / ${DEMO_MEMBER_PASSWORD}\n`);
    process.stdout.write(
      `  已发布内容: essays=${seeded.content.essays.join(",")} notes=${seeded.content.notes.join(",")} shelf=${seeded.content.shelf.join(",")}\n`
    );
    process.stdout.write(
      `  注册示例: curl -i -X POST ${base}/api/public/auth/register -H 'content-type: application/json' ` +
        `-H 'origin: ${base}' -H 'x-requested-with: entroaxiom' ` +
        `-d '{"email":"you@example.com","password":"Your-Pass-2026","nickname":"新读者"}'\n`
    );
    process.stdout.write("  Ctrl+C 退出（会关闭 Fastify、socket 与 PGlite）\n");

    let closing = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (closing) return;
      closing = true;
      process.stdout.write(`\n[dev:local] 收到 ${signal}，正在关闭…\n`);
      try {
        if (app) await app.close();
        await socketServer.stop();
        await pglite.close();
        process.exit(0);
      } catch (error) {
        process.stderr.write(
          `[dev:local] 关闭出错：${error instanceof Error ? error.message : String(error)}\n`
        );
        process.exit(1);
      }
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
  } catch (error) {
    if (app) await app.close().catch(() => undefined);
    await socketServer.stop().catch(() => undefined);
    await pglite.close().catch(() => undefined);
    throw error;
  }
}

main().catch(error => {
  if (error instanceof ConfigError) {
    process.stderr.write("配置校验失败，进程退出：\n");
    for (const problem of error.problems) process.stderr.write(` - ${problem}\n`);
  } else {
    process.stderr.write(
      `dev:local 启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
    );
  }
  process.exit(1);
});
